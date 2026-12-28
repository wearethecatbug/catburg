const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const { createSyncCoordinator } = loadTypeScriptModule(path.join(appRoot, 'src', 'features', 'sync', 'client.ts'));

const tick = () => new Promise((resolve) => setImmediate(resolve));
const task = (id, title) => ({
  id, title, workspace: 'work', status: 'active', timerMode: 'duration',
  remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', reminders: [],
  createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z',
});
const snapshot = (tasks = []) => ({ formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] });
const responseFor = (request, extra = {}) => ({
  protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
  deviceId: request.deviceId, cursor: null, changes: [], acknowledgements: [], conflicts: [], rejected: [], ...extra,
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test('a blocked first account pull never transfers later guest edits', async () => {
  const first = deferred();
  const requests = [];
  const coordinator = createSyncCoordinator({
    transport: { sync(request) { requests.push(request); return first.promise; } },
    deviceId: 'device-1', load: async () => null, save: async () => {}, applyRemote: () => {}, clearRemote: () => {}, requestId: () => 'r-1',
  });

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await tick();
  coordinator.observeIdentity({ uid: null, generation: 2, verified: false });
  coordinator.observeLocalSnapshot(snapshot([task('guest-only', 'Guest edit')]), 'local');
  first.resolve(responseFor(requests[0]));
  await tick(); await tick();

  assert.deepEqual(requests.map((request) => [request.expectedUid, request.operations]), [['account-a', []]]);
  assert.equal(coordinator.getDurableState(), null);
});

test('a rejected durable save retains the edit and pauses unsafe delivery', async () => {
  const requests = [];
  let saveCount = 0;
  const coordinator = createSyncCoordinator({
    transport: { async sync(request) { requests.push(request); return responseFor(request); } },
    deviceId: 'device-1', load: async () => null,
    save: async () => { saveCount += 1; if (saveCount >= 2) throw Object.assign(new Error('unavailable'), { code: 'UNAVAILABLE' }); },
    applyRemote: () => {}, clearRemote: () => {}, requestId: () => `r-${requests.length + 1}`,
  });

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await tick(); await tick();
  coordinator.observeLocalSnapshot(snapshot([task('kept', 'Must survive')]), 'local');
  await tick(); await tick();

  assert.ok(['paused', 'offline'].includes(coordinator.getStatus().kind));
  assert.equal(coordinator.getDurableState().pending[0].entityId, 'kept');
  assert.equal(requests.length, 1, 'must not send an edit whose durable checkpoint failed');
});

test('an ACK arriving after A to B transition cannot apply A data to B', async () => {
  const pending = [];
  const applied = [];
  const coordinator = createSyncCoordinator({
    transport: { sync(request) { const gate = deferred(); pending.push({ request, gate }); return gate.promise; } },
    deviceId: 'device-1', load: async () => null, save: async () => {}, applyRemote: (value) => applied.push(value), clearRemote: () => {},
    requestId: () => `r-${pending.length + 1}`,
  });

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await tick();
  pending[0].gate.resolve(responseFor(pending[0].request));
  await tick(); await tick();
  coordinator.observeLocalSnapshot(snapshot([task('a-task', 'A only')]), 'local');
  await tick();
  const aSave = pending[1];
  coordinator.observeIdentity({ uid: 'account-b', generation: 2, verified: true });
  await tick();
  const bBootstrap = pending[2];
  aSave.gate.resolve(responseFor(aSave.request, { changes: [{ entity: 'task', entityId: 'a-task', revision: 1, deleted: false, payload: task('a-task', 'A only') }] }));
  bBootstrap.gate.resolve(responseFor(bBootstrap.request));
  await tick(); await tick();

  assert.equal(coordinator.getStatus().uid, 'account-b');
  assert.equal(applied.some((value) => value.tasks.some((item) => item.id === 'a-task')), false);
});

test('a later edit keeps its own operation and inherits the ACK revision', async () => {
  const pending = [];
  const coordinator = createSyncCoordinator({
    transport: { sync(request) { const gate = deferred(); pending.push({ request, gate }); return gate.promise; } },
    deviceId: 'device-1', load: async () => null, save: async () => {}, applyRemote: () => {}, clearRemote: () => {}, requestId: () => `r-${pending.length + 1}`,
  });

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await tick(); pending[0].gate.resolve(responseFor(pending[0].request)); await tick(); await tick();
  coordinator.observeLocalSnapshot(snapshot([task('same', 'First')]), 'local');
  await tick();
  const firstEdit = pending[1];
  coordinator.observeLocalSnapshot(snapshot([task('same', 'Second')]), 'local');
  firstEdit.gate.resolve(responseFor(firstEdit.request, { acknowledgements: [{ operationId: firstEdit.request.operations[0].operationId, entityId: 'same', revision: 7 }] }));
  await tick(); await tick();

  assert.equal(pending[2].request.operations.length, 1);
  assert.equal(pending[2].request.operations[0].payload.title, 'Second');
  assert.equal(pending[2].request.operations[0].baseRevision, 7);
});

test('a tombstone remains pending while bounded resync pulls without replay', async () => {
  const pending = [];
  const starting = task('deleted', 'Before delete');
  const coordinator = createSyncCoordinator({
    transport: { sync(request) { const gate = deferred(); pending.push({ request, gate }); return gate.promise; } },
    deviceId: 'device-1',
    load: async () => ({ version: 1, uid: 'account-a', generation: 1, deviceId: 'device-1', cursor: null, snapshot: snapshot([starting]), revisions: { 'task:deleted': 3 }, pending: [], conflicts: [] }),
    save: async () => {}, applyRemote: () => {}, clearRemote: () => {}, requestId: () => `r-${pending.length + 1}`,
  });

  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await tick(); pending[0].gate.resolve(responseFor(pending[0].request)); await tick(); await tick();
  coordinator.observeLocalSnapshot(snapshot([]), 'local');
  await tick();
  const deletion = pending[1];
  assert.equal(deletion.request.operations[0].kind, 'delete');
  deletion.gate.resolve(responseFor(deletion.request, { rejected: [{ operationId: deletion.request.operations[0].operationId, code: 'RESYNC_REQUIRED', retryable: true }] }));
  await tick(); await tick();

  assert.deepEqual(pending[2].request.operations, []);
  assert.equal(coordinator.getDurableState().pending[0].kind, 'delete');
});
