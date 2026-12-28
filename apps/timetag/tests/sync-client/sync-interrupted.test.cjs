const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const clientPath = path.join(appRoot, 'src', 'features', 'sync', 'client.ts');
const AT = '2026-12-27T00:00:00.000Z';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await predicate()) return;
    await tick();
  }
  assert.fail(message);
}
function snapshot() { return { formatVersion: 2, tasks: [], reminders: [], todos: [], workspaceEntries: [] }; }
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
function remoteTask(id) { return { entity: 'task', entityId: id, revision: 1, deleted: false, payload: { id, title: id, workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', reminders: [], createdAt: AT, updatedAt: AT } }; }
function response(request, changes, cursor) {
  return { protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor, changes, acknowledgements: [], conflicts: [], rejected: [] };
}

test('an interrupted needsResync pull waits for the final short page before projecting, and never sends blocked local todo data', async (t) => {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  const applied = [];
  const requests = [];
  const secondPage = deferred();
  const blockedTodo = { operationId: 'blocked-todo-delete', entity: 'todo', kind: 'delete', entityId: 'local-only', baseRevision: 4, occurredAt: AT };
  durable.set('account-a', {
    version: 1, uid: 'account-a', generation: 1, deviceId: 'resume-device', cursor: null, snapshot: snapshot(), revisions: { 'todo:local-only': 4 },
    pending: [blockedTodo], blockedOperationIds: [blockedTodo.operationId], conflicts: [], needsResync: true,
  });
  let page = 0;
  const make = () => createSyncCoordinator({
    deviceId: 'resume-device', load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, state) => { durable.set(uid, structuredClone(state)); },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      assert.equal(request.operations.some((operation) => operation.operationId === blockedTodo.operationId), false, 'blocked local-only todo work is never put on the wire during resync');
      page += 1;
      if (page === 1) return response(request, Array.from({ length: 1000 }, (_, index) => remoteTask(`page-one-${index}`)), 'cursor-one');
      if (page === 2) return secondPage.promise;
      return response(request, [remoteTask('later-live-reminder')], 'cursor-two');
    } },
  });

  const first = make();
  t.after(() => first.dispose());
  first.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => requests.length > 0, 'the restored resync state issues a pull-only request despite blocked local work');
  await eventually(() => durable.get('account-a')?.needsResync === true && durable.get('account-a')?.cursor === 'cursor-one', 'the full first page remains a fenced resumable pull');
  assert.equal(applied.length, 0, 'no incomplete account snapshot is exposed before the final short page');
  first.dispose();

  const resumed = make();
  t.after(() => resumed.dispose());
  resumed.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => applied.length === 1, 'a reload resumes and publishes only the complete projection');
  assert.equal(applied[0].tasks.some((entry) => entry.id === 'later-live-reminder'), true, 'the later-page live record is present in the first published projection');
  assert.equal(applied[0].tasks.length, 1001, 'the final projection contains both pages rather than a partial or reset snapshot');
  assert.notEqual(durable.get('account-a').needsResync, true, 'the final short page clears the resync fence');
  assert.equal(durable.get('account-a').pending.some((operation) => operation.operationId === blockedTodo.operationId), true, 'the blocked local-only deletion remains durable after unrelated reconciliation');
  assert.equal(requests.length >= 2, true, 'reload performs the second pull rather than publishing the interrupted first page');
});

test('an existing account keeps an edit made while a full refresh page is held, without publishing or deleting an unseen peer page', async (t) => {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const durable = new Map();
  const applied = [];
  const requests = [];
  const heldSecondPage = deferred();
  const cachedPeer = remoteTask('page-two-peer').payload;
  durable.set('account-a', {
    version: 1, uid: 'account-a', generation: 1, deviceId: 'refresh-device', cursor: 'cursor-before-refresh',
    snapshot: { ...snapshot(), tasks: [cachedPeer] }, revisions: { 'task:page-two-peer': 1 }, pending: [], conflicts: [],
  });
  let page = 0;
  const coordinator = createSyncCoordinator({
    deviceId: 'refresh-device', load: async (uid) => structuredClone(durable.get(uid) ?? null),
    save: async (uid, state) => { durable.set(uid, structuredClone(state)); },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      page += 1;
      if (page === 1) return response(request, Array.from({ length: 1000 }, (_, index) => remoteTask(`page-one-${index}`)), 'cursor-one');
      if (page === 2) return heldSecondPage.promise;
      return {
        ...response(request, [], 'cursor-three'),
        acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 3 })),
      };
    } },
  });
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => requests.length === 2 && durable.get('account-a')?.needsResync === true, 'the full first page must hold the account refresh open while page two is in flight');
  const publishedBeforeEdit = applied.length;
  const edit = remoteTask('edited-during-page-two').payload;
  edit.title = 'Durable edit during held page';
  const visibleBeforeEdit = structuredClone(applied.at(-1));
  assert.deepEqual(visibleBeforeEdit.tasks.map((entry) => entry.id), ['page-two-peer'], 'the edit starts from the last complete visible projection, not the unpublished first page');
  coordinator.observeLocalSnapshot({ ...visibleBeforeEdit, tasks: [...visibleBeforeEdit.tasks, edit] }, 'local');
  await eventually(() => durable.get('account-a')?.pending.some((operation) => operation.entityId === edit.id && operation.kind === 'upsert'), 'the edit during the held page must enter the durable outbox');
  const addedThenRemoved = remoteTask('added-then-removed-during-page-two').payload;
  coordinator.observeLocalSnapshot({ ...visibleBeforeEdit, tasks: [...visibleBeforeEdit.tasks, edit, addedThenRemoved] }, 'local');
  await eventually(() => durable.get('account-a')?.pending.some((operation) => operation.entityId === addedThenRemoved.id && operation.kind === 'upsert'), 'a second local addition is durably recorded before it is removed');
  coordinator.observeLocalSnapshot({ ...visibleBeforeEdit, tasks: [...visibleBeforeEdit.tasks, edit] }, 'local');
  let creationOperationId;
  await eventually(() => {
    creationOperationId = durable.get('account-a')?.pending.find((operation) => operation.entityId === addedThenRemoved.id && operation.kind === 'upsert')?.operationId;
    return Boolean(creationOperationId);
  }, 'the locally added item retains its unacknowledged creation operation');
  await eventually(() => durable.get('account-a')?.deferredDeletes?.some((deferred) => deferred.entityId === addedThenRemoved.id && deferred.creationOperationId === creationOperationId), 'the later local removal is durably deferred until its creation has a server revision');
  assert.equal(durable.get('account-a')?.pending.some((operation) => operation.entityId === addedThenRemoved.id && operation.kind === 'delete'), false, 'an unacknowledged creation never fabricates a wire delete without a server revision');
  assert.equal(durable.get('account-a')?.snapshot?.tasks.some((entry) => entry.id === addedThenRemoved.id), false, 'the removed second task is absent from durable projection while the page remains held');
  assert.equal(durable.get('account-a')?.snapshot?.tasks.some((entry) => entry.id === edit.id), true, 'the original intended edit remains in durable projection after the deferred delete');
  assert.equal(applied.length, publishedBeforeEdit, 'an incomplete refresh never publishes its partial projection');
  assert.equal(durable.get('account-a')?.pending.some((operation) => operation.entityId === 'page-two-peer' && operation.kind === 'delete'), false, 'the unchanged visible peer item is never inferred as a local delete');

  heldSecondPage.resolve(response(requests[1], [
    { ...remoteTask('page-two-peer'), revision: 2, payload: { ...cachedPeer, title: 'Fresher peer value' } },
    remoteTask('page-two-unseen'),
  ], 'cursor-two'));
  await eventually(() => applied.some((value) => value.tasks.some((entry) => entry.id === edit.id)), 'the final published projection retains the edit queued during page two');
  const finalProjection = applied.at(-1);
  assert.equal(finalProjection.tasks.find((entry) => entry.id === 'page-two-peer')?.title, 'Fresher peer value', 'the refresh retains a fresher unedited peer value');
  assert.equal(finalProjection.tasks.some((entry) => entry.id === 'page-two-unseen'), true, 'the final publication includes the otherwise unseen later-page item');
  assert.equal(finalProjection.tasks.some((entry) => entry.id === addedThenRemoved.id), false, 'the task removed during the held page is not resurrected by final publication');
  const uneditedIds = new Set(['page-two-peer', 'page-two-unseen', ...Array.from({ length: 1000 }, (_, index) => `page-one-${index}`)]);
  assert.equal(requests.some((request) => request.operations.some((operation) => uneditedIds.has(operation.entityId))), false, 'no outgoing upsert or delete is invented for any unedited visible, first-page, or later-page item');
});
