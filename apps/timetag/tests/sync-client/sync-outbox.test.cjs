const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const clientPath = path.join(appRoot, 'src', 'features', 'sync', 'client.ts');
const storagePath = path.join(appRoot, 'src', 'features', 'sync', 'storage.ts');
const AT = '2026-12-27T00:00:00.000Z';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function task(id, title = id) {
  return { id, title, workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', reminders: [], createdAt: AT, updatedAt: AT };
}
function snapshot(tasks = []) {
  return { formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] };
}
function response(request, extra = {}) {
  return { protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: 'cursor-1', changes: [], acknowledgements: [], conflicts: [], rejected: [], ...extra };
}
function ack(request, revision = 1) {
  return response(request, { acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision })) });
}

test('an undone pre-ACK create never becomes a later delete, while a retained deletion is delivered', async (t) => {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const flights = [];
  const created = deferred();
  let bootstrapped = false;
  const coordinator = createSyncCoordinator({
    deviceId: 'undo-device', load: async () => null, save: async () => {}, clearRemote: () => {}, applyRemote: () => {}, now: () => AT,
    transport: { sync(request) {
      flights.push(structuredClone(request));
      if (request.operations.length === 0 && !bootstrapped) {
        bootstrapped = true;
        return Promise.resolve(response(request, { changes: [{ entity: 'task', entityId: 'retained', revision: 5, deleted: false, payload: task('retained', 'Retained deletion') }] }));
      }
      if (request.operations.length === 0) return Promise.resolve(response(request));
      if (request.operations[0].kind === 'upsert' && request.operations[0].entityId === 'draft') return created.promise;
      return Promise.resolve(ack(request, 7));
    } },
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === 'idle', 'an empty verified account establishes its baseline');

  coordinator.observeLocalSnapshot(snapshot([task('retained', 'Retained deletion'), task('draft', 'Undo me')]), 'local');
  await eventually(() => flights.some((request) => request.operations[0]?.entityId === 'draft'), 'the create starts before its acknowledgement');
  const create = flights.find((request) => request.operations[0]?.entityId === 'draft');

  coordinator.observeLocalSnapshot(snapshot([task('retained', 'Retained deletion')]), 'local');
  await eventually(() => coordinator.getDurableState()?.deferredDeletes?.some((entry) => entry.entityId === 'draft'), 'a pre-ACK delete is durable rather than silently lost');
  coordinator.observeLocalSnapshot(snapshot([task('retained', 'Retained deletion'), task('draft', 'Undo me')]), 'local');

  created.resolve(ack(create, 6));
  await coordinator.retry();
  assert.equal(flights.some((request) => request.operations.some((operation) => operation.kind === 'delete' && operation.entityId === 'draft')), false, 'Undo before the create ACK cancels the deferred delete; the restored task must not be deleted later');

  coordinator.observeLocalSnapshot(snapshot([]), 'local');
  await coordinator.retry();
  await eventually(() => flights.some((request) => request.operations.some((operation) => operation.kind === 'delete' && operation.entityId === 'retained')), 'a deletion retained after the ACK is still delivered');
});

test('two offline tabs preserve both durable outbox entries across stale writes and a delayed acknowledgement', async (t) => {
  const savedWindow = globalThis.window;
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const cells = new Map();
  const lockCalls = [];
  globalThis.window = { localStorage: {
    getItem(key) { return cells.has(key) ? cells.get(key) : null; },
    setItem(key, value) { cells.set(key, String(value)); },
    removeItem(key) { cells.delete(key); },
  } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { async request(name, callback) { lockCalls.push(name); return callback(); } } } });
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
    if (savedNavigator === undefined) delete globalThis.navigator; else Object.defineProperty(globalThis, 'navigator', savedNavigator);
  });

  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const { readSyncState, writeSyncState } = loadTypeScriptModule(storagePath);
  let online = true;
  const firstSave = deferred();
  const delayedAck = deferred();
  let holdFirstSave = false;
  const requests = [];
  const onlineRequests = [];
  let delayedFlight = null;
  const makeTab = (tab) => createSyncCoordinator({
    deviceId: 'shared-browser-device', load: readSyncState,
    save: async (uid, state, base) => {
      if (holdFirstSave && tab === 'tab-a') await firstSave.promise;
      return writeSyncState(uid, state, base);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { async sync(request) {
      requests.push({ tab, request: structuredClone(request) });
      if (!online) throw Object.assign(new Error('offline'), { code: 'UNAVAILABLE' });
      const entry = { tab, request: structuredClone(request) };
      onlineRequests.push(entry);
      if (tab === 'tab-a' && request.operations.length) {
        delayedFlight = entry.request;
        return delayedAck.promise;
      }
      return ack(request, 3);
    } },
  });
  const a = makeTab('tab-a');
  const b = makeTab('tab-b');
  t.after(() => { a.dispose(); b.dispose(); });
  a.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  b.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => a.getStatus().kind === 'idle' && b.getStatus().kind === 'idle', 'both tabs load the same authenticated account baseline');

  online = false;
  holdFirstSave = true;
  a.observeLocalSnapshot(snapshot([task('task-a', 'A offline')]), 'local');
  await tick();
  b.observeLocalSnapshot(snapshot([task('task-b', 'B offline')]), 'local');
  await eventually(() => b.getDurableState()?.pending.some((operation) => operation.entityId === 'task-b'), 'tab B persists its offline operation while tab A has a stale save in flight');
  firstSave.resolve();
  await eventually(() => {
    const persisted = cells.get('timetag-sync-v1:account-a');
    return persisted && JSON.parse(persisted).pending?.some((operation) => operation.entityId === 'task-a');
  }, 'tab A eventually completes its delayed write');
  await eventually(() => a.getStatus().kind === 'offline' && b.getStatus().kind === 'offline', 'both offline writes and their rejected requests settle before retry');

  const afterStaleWrite = await readSyncState('account-a');
  assert.deepEqual(new Set(afterStaleWrite.pending.map((operation) => operation.entityId)), new Set(['task-a', 'task-b']), 'a delayed stale write cannot discard the peer tab outbox entry');
  assert.ok(lockCalls.length > 0, 'shared durable outbox mutations coordinate through the browser Web Locks seam');

  online = true;
  void a.retry();
  await eventually(() => delayedFlight !== null, 'tab A begins the actual online delayed acknowledgement after both operations are durable');
  const aFlight = delayedFlight;
  const aAcknowledged = new Set(aFlight.operations.map((operation) => operation.entityId));
  delayedAck.resolve(ack(aFlight, 8));
  await eventually(() => {
    const persisted = cells.get('timetag-sync-v1:account-a');
    const pending = persisted && JSON.parse(persisted).pending;
    return pending && !pending.some((operation) => operation.entityId === 'task-a') && (aAcknowledged.has('task-b') || pending.some((operation) => operation.entityId === 'task-b'));
  }, 'tab A acknowledgement removes only operations it acknowledged and retains any unacknowledged tab B work');

  const afterAck = await readSyncState('account-a');
  assert.equal(afterAck.pending.some((operation) => operation.entityId === 'task-a'), false, 'a delayed acknowledgement cannot resurrect its own acknowledged operation');
  assert.equal(afterAck.pending.some((operation) => operation.entityId === 'task-b'), !aAcknowledged.has('task-b'), 'tab B work remains until, and only until, it is acknowledged');
  void b.retry();
  if (!aAcknowledged.has('task-b')) await eventually(() => onlineRequests.some((entry) => entry.tab === 'tab-b' && entry.request.operations.length > 0), 'a stale peer tab retries its still-pending operation after tab A acknowledgement');
  await eventually(() => b.getStatus().kind === 'idle' && JSON.parse(cells.get('timetag-sync-v1:account-a')).pending.length === 0, 'the stale peer acknowledgement preserves the already-acknowledged empty outbox');
  const beforeReload = onlineRequests.length;
  const reloaded = makeTab('tab-reload');
  t.after(() => reloaded.dispose());
  reloaded.observeIdentity({ uid: 'account-a', generation: 2, verified: true });
  await eventually(() => reloaded.getStatus().kind === 'idle', 'a refresh reads the reconciled shared durable state');
  assert.equal(onlineRequests.slice(beforeReload).some((entry) => entry.request.operations.length > 0), false, 'a refresh after acknowledged peer work does not replay it');
});
