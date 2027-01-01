const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const syncSource = path.join(appRoot, 'src', 'features', 'sync');
const { createAccountSyncTransport, createSyncCoordinator, expiredRecordChoice } = loadTypeScriptModule(path.join(syncSource, 'client.ts'));
const { readSyncState, writeSyncState } = loadTypeScriptModule(path.join(syncSource, 'storage.ts'));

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

const recoveryUid = 'recovery-account-a';
const retainedAt = '2026-12-26T00:00:00.000Z';
const resumedAt = '2027-02-01T00:00:00.000Z';
const destination = { id: 'existing-destination', label: 'Existing destination' };
const expiredWorkspace = { id: 'expired-workspace', label: 'Local workspace title' };
const toDo = (id, title) => ({ id, title, createdAt: retainedAt, updatedAt: retainedAt, completedAt: null });
const reminder = {
  id: 'expired-reminder', title: 'Local reminder title', taskId: 'unrelated-task',
  kind: 'scheduled', enabled: true,
  schedule: { cadence: 'daily', localDate: '2027-02-03', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2027-02-03T09:00:00.000Z' },
  remote: { state: 'active' },
};
const recoveryCases = [
  { entity: 'todo', collection: 'todos', payload: toDo('expired-todo', 'Local To-do title') },
  { entity: 'reminder', collection: 'reminders', payload: reminder },
  { entity: 'workspace', collection: 'workspaceEntries', payload: expiredWorkspace },
];

function wireTask(id, title, workspace) {
  const { reminders, ...payload } = task(id, title);
  return {
    ...payload, workspace,
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
  };
}

async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function recoveryHarness(t, { withLinks = false, withDeletion = false, revisionAware = false, additionalWorkspaces = [] } = {}) {
  const storage = new Map();
  const coordinators = [];
  t.after(() => coordinators.forEach((coordinator) => coordinator.dispose()));
  const lockTails = new Map();
  let durableWrites = 0;
  const window = { localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem(key, value) { durableWrites += 1; storage.set(key, value); },
  } };
  const navigator = { locks: { request(name, callback) {
    const work = (lockTails.get(name) ?? Promise.resolve()).then(callback);
    lockTails.set(name, work.catch(() => {}));
    return work;
  } } };
  for (const [name, value] of Object.entries({ window, navigator })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }

  const linked = withLinks ? [
    wireTask('linked-a', 'First linked task', expiredWorkspace.id),
    wireTask('linked-b', 'Second linked task', expiredWorkspace.id),
  ] : [];
  const unrelated = wireTask('unrelated-task', 'Do not change this task', destination.id);
  const protectedTodo = toDo('protected-todo', 'Untouched account To-do');
  const rows = [
    ['workspace', destination], ['task', unrelated], ['todo', protectedTodo],
    ...additionalWorkspaces.map((payload) => ['workspace', payload]),
    ...linked.map((payload) => ['task', payload]),
  ];
  const otherUid = 'recovery-account-b';
  const aRows = new Map(rows.map(([entity, payload], index) => [
    `${entity}:${payload.id}`, { entity, entityId: payload.id, revision: index + 1, deleted: false, payload },
  ]));
  const accounts = new Map([[recoveryUid, aRows], [otherUid, new Map()]]);
  const requests = [];
  const conflictReplies = [];
  const receipts = new Map();
  let otherDeviceChanges = [];
  let online = true;
  let now = retainedAt;
  let revision = 20;
  let nextRequestId = 0;
  let loseAck = false;
  let delayedRequest;
  let delayedAck;
  const lostAcknowledgements = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetcher = async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    if (delayedRequest && request.operations.some(delayedRequest.matches)) {
      const flight = delayedRequest;
      delayedRequest = undefined;
      flight.request = request;
      await flight.gate.promise;
    }
    const account = accounts.get(request.expectedUid);
    if (!online || requests.length > 32) return json({ code: 'UNAVAILABLE', retryable: true }, 503);
    assert.ok(account, 'every request must belong to a known synthetic account');
    const isExpired = (operation) => operation.baseRevision === null && operation.occurredAt < '2027-01-01T00:00:00.000Z';
    const isRefusedDeletion = (operation) => withDeletion && operation.entityId === protectedTodo.id && operation.kind === 'delete';
    if (request.operations.some((operation) => isExpired(operation) || isRefusedDeletion(operation))) {
      return json({ code: 'RESYNC_REQUIRED', retryable: false }, 409);
    }
    const receiptKeyFor = (operation) => request.expectedUid + ':' + operation.operationId;
    if (revisionAware) {
      const conflicts = request.operations.flatMap((operation) => {
        const { operationId, entity, entityId, baseRevision } = operation;
        const serverRecord = account.get(entity + ':' + entityId);
        if (entity !== 'task' || !serverRecord || serverRecord.revision === baseRevision
          || receipts.has(receiptKeyFor(operation))) return [];
        const { firstLiveRevision, ...record } = serverRecord;
        return [{ operationId, entityId, baseRevision, serverRecord: record }];
      });
      if (conflicts.length) {
        const body = responseFor(request, { cursor: request.cursor, conflicts });
        conflictReplies.push({ request, body, status: 409 });
        return json(body, 409);
      }
    }
    const changes = request.cursor === null ? [...account.values()]
      : revisionAware && request.expectedUid === recoveryUid
        ? otherDeviceChanges.filter((row) => row.revision > Number(request.cursor))
          .map(({ firstLiveRevision, ...row }) => row) : [];
    const acknowledgements = request.operations.map((operation) => {
      const receiptKey = receiptKeyFor(operation);
      const previous = receipts.get(receiptKey);
      if (previous) {
        assert.deepEqual(operation, previous.operation, 'a replay must reuse the immutable operation');
        return previous.ack;
      }
      const { entity, entityId, payload, kind } = operation;
      const row = { entity, entityId, revision: ++revision, deleted: kind === 'delete' };
      const key = `${entity}:${entityId}`;
      if (row.deleted) account.delete(key);
      else account.set(key, { ...row, payload });
      const ack = { operationId: operation.operationId, entityId, revision: row.revision };
      receipts.set(receiptKey, { operation, ack });
      return ack;
    });
    if (loseAck && acknowledgements.length) {
      loseAck = false;
      lostAcknowledgements.push(...request.operations);
      return json({ code: 'UNAVAILABLE', retryable: true }, 503);
    }
    const response = json(responseFor(request, {
      cursor: revisionAware ? String(revision) : 'synthetic-current', changes, acknowledgements,
      ...(request.transferId ? { transferId: request.transferId } : {}),
    }));
    if (delayedAck && acknowledgements.length) {
      const flight = delayedAck;
      delayedAck = undefined;
      flight.request = request;
      flight.acknowledgements = acknowledgements;
      flight.changes = changes;
      await flight.gate.promise;
    }
    return response;
  };

  function updateTaskFromOtherDevice(taskId, changes) {
    assert.ok(revisionAware, 'the synthetic account update requires revision-aware transport');
    const key = 'task:' + taskId;
    const previous = aRows.get(key);
    assert.ok(previous, 'another device can update only an existing account task');
    const row = { ...previous, revision: ++revision, payload: { ...previous.payload, ...changes } };
    aRows.set(key, row);
    otherDeviceChanges.push(row);
    return structuredClone(row);
  }

  function createTaskFromOtherDevice(payload) {
    const key = 'task:' + payload.id;
    assert.equal(aRows.has(key), false, 'another device must create a new account task');
    const row = { entity: 'task', entityId: payload.id, revision: ++revision, deleted: false, payload };
    aRows.set(key, row);
    otherDeviceChanges.push(row);
    return structuredClone(row);
  }

  function purgeTaskFromAccount(taskId) {
    const key = 'task:' + taskId;
    assert.equal(aRows.get(key)?.deleted, true, 'only a deleted task can be purged');
    aRows.delete(key);
    otherDeviceChanges = otherDeviceChanges.filter((row) => row.entityId !== taskId);
  }

  function deleteTaskFromOtherDevice(taskId) {
    const key = 'task:' + taskId;
    assert.equal(aRows.get(key)?.deleted, false, 'another device deletes a live task');
    const row = { entity: 'task', entityId: taskId, revision: ++revision, deleted: true };
    aRows.set(key, row);
    otherDeviceChanges.push(row);
    return structuredClone(row);
  }

  function restoreTaskFromOtherDevice(payload) {
    const key = 'task:' + payload.id;
    assert.equal(aRows.get(key)?.deleted, true, 'the restored task starts from a tombstone');
    const row = { entity: 'task', entityId: payload.id, revision: ++revision, deleted: false, firstLiveRevision: revision, payload };
    aRows.set(key, row);
    otherDeviceChanges.push(row);
    return structuredClone(row);
  }

  return {
    start(generation, uid = recoveryUid, applyRemote = () => {}) {
      const coordinator = createSyncCoordinator({
        transport: createAccountSyncTransport(fetcher), deviceId: 'recovery-device',
        load: readSyncState, save: writeSyncState, applyRemote, clearRemote: () => {},
        now: () => now, requestId: () => `recovery-request-${++nextRequestId}`,
      });
      coordinators.push(coordinator);
      coordinator.observeIdentity({ uid, generation, verified: true });
      return coordinator;
    },
    setOnline(value) { online = value; if (value) now = resumedAt; },
    advanceClock() { now = resumedAt; },
    loseNextAck() { loseAck = true; },
    delayNextRequest(matches) {
      assert.equal(delayedRequest, undefined);
      const flight = { matches, gate: deferred() };
      delayedRequest = flight;
      t.after(() => flight.gate.resolve());
      return flight;
    },
    delayNextAck() {
      assert.equal(delayedAck, undefined);
      const flight = { gate: deferred() };
      delayedAck = flight;
      t.after(() => flight.gate.resolve());
      return flight;
    },
    durableWrites: () => durableWrites,
    createTaskFromOtherDevice,
    deleteTaskFromOtherDevice,
    purgeTaskFromAccount,
    restoreTaskFromOtherDevice,
    updateTaskFromOtherDevice,
    updateTaskTitleFromOtherDevice(taskId, title) {
      return updateTaskFromOtherDevice(taskId, { title });
    },
    read: () => readSyncState(recoveryUid),
    requests,
    conflictReplies,
    lostAcknowledgements,
    writes: (from = 0) => requests.slice(from).flatMap((request) => request.operations),
    account: (uid = recoveryUid) => [...accounts.get(uid).values()].map((row) => structuredClone(row)),
    linked,
    protectedTodo,
    otherUid,
  };
}

async function expireOfflineRecord(harness, coordinator, { entity, collection, payload }, {
  withDeletion = false, editLinkedTask = false, whileOffline, additionalLinkedTaskIds = [], deletedLinkedTaskId,
} = {}) {
  await eventually(() => coordinator.getStatus().kind === 'idle', 'the initial account pull must complete');
  const before = await harness.read();
  const beforeAccount = harness.account();
  assert.ok(before.snapshot.workspaceEntries.some((row) => row.id === destination.id), 'baseline has the existing destination');
  assert.ok(beforeAccount.some((row) => row.entityId === harness.protectedTodo.id), 'baseline has the protected account record');
  assert.equal(beforeAccount.some((row) => row.entityId === payload.id), false, 'the stale offline creation has no server copy');

  harness.setOnline(false);
  const edit = { ...before.snapshot, [collection]: [...before.snapshot[collection], payload] };
  if (withDeletion) edit.todos = edit.todos.filter((entry) => entry.id !== harness.protectedTodo.id);
  if (editLinkedTask) {
    edit.tasks = edit.tasks.map((row) => row.id === harness.linked[0].id ? { ...row, title: 'Edited linked task offline' } : row);
  }
  coordinator.observeLocalSnapshot(edit, 'local');
  await eventually(() => coordinator.getStatus().kind === 'offline', 'the offline edit must first be durable through a refused transport attempt');
  const offline = await harness.read();
  const original = offline.pending.find((operation) => operation.entityId === payload.id);
  assert.ok(original, 'the public local edit must enter the real durable outbox');
  assert.equal(original.occurredAt, retainedAt);
  assert.equal(original.baseRevision, null);

  await whileOffline?.(offline);
  const accountBeforeReconnect = whileOffline ? harness.account() : beforeAccount;
  const reconnectIndex = harness.requests.length;
  harness.setOnline(true);
  await coordinator.retry();
  await eventually(() => coordinator.getStatus().kind === 'conflict', 'historical refusal after full resync must be actionable');
  const attempts = harness.requests.slice(reconnectIndex);
  const attemptIndexes = attempts.flatMap((request, index) => request.operations.some((op) => op.operationId === original.operationId) ? [index] : []);
  assert.equal(attemptIndexes.length, 2, 'the historical write gets its initial attempt and exactly one retry');
  assert.deepEqual(attempts[attemptIndexes[1]].operations.find((operation) => operation.operationId === original.operationId), original, 'the retry remains immutable');
  const pullIndex = attempts.findIndex((request, index) => index > attemptIndexes[0] && request.cursor === null && request.operations.length === 0);
  assert.ok(pullIndex > attemptIndexes[0] && pullIndex < attemptIndexes[1], 'a clean account pull fences historical replay');
  assert.equal(attempts.slice(attemptIndexes[0] + 1, attemptIndexes[1]).filter((request) => request.cursor === null && request.operations.length === 0).length, 1, 'exactly one clean account pull precedes the retry');
  if (editLinkedTask) {
    const [first, second] = attempts[attemptIndexes[0]].operations;
    assert.equal(first.entityId, harness.linked[0].id, 'the historical mixed flight lists the dependent task first');
    assert.ok(first.baseRevision > 0, 'the linked task already exists in the account');
    assert.equal(second.operationId, original.operationId, 'the expired workspace is also in the wholly rejected batch');
    assert.equal(attempts.slice(pullIndex + 1).flatMap((request) => request.operations)
      .some((operation) => operation.entityId === first.entityId), false, 'a dependent placement cannot replay after clean resync before consent');
  }
  const blocked = await harness.read();
  assert.ok(blocked.blockedOperationIds.includes(original.operationId), 'the exhausted operation is durably blocked');
  assert.deepEqual(blocked.snapshot[collection].find((row) => row.id === payload.id), payload, 'the original local data survives the clean pull and exhausted retry');
  assert.deepEqual(harness.account(), accountBeforeReconnect, 'the historical replay does not commit any account writes');
  if (entity === 'workspace') {
    const survivingLinks = (id) => id !== deletedLinkedTaskId;
    assert.deepEqual(blocked.snapshot.tasks.filter((row) => row.workspace === payload.id).map((row) => row.id).filter(survivingLinks).sort(),
      [...harness.linked.map((row) => row.id), ...additionalLinkedTaskIds].filter(survivingLinks).sort(),
      'the original local workspace still groups the surviving linked tasks');
  }
  return original;
}

for (const scenario of recoveryCases) {
  test(`an expired ${scenario.entity} remains local on deferral and reload while independent work continues`, async (t) => {
    const harness = recoveryHarness(t, { withLinks: scenario.entity === 'workspace' });
    const originalCoordinator = harness.start(1);
    const original = await expireOfflineRecord(harness, originalCoordinator, scenario);
    const before = await harness.read();
    const accountBefore = harness.account();
    const beforeDeferral = harness.requests.length;
    // Later leaves the operation unresolved at the coordinator boundary. The
    // corresponding real dialog action is exercised by the browser suite.
    await originalCoordinator.retry();
    originalCoordinator.dispose();
    const reloaded = harness.start(2);
    await eventually(() => reloaded.getStatus().kind === 'conflict', 'a reload must reopen the retained decision without resending it');
    const retained = await harness.read();
    assert.deepEqual(retained.snapshot, before.snapshot, 'deferral and reload retain local records and links');
    assert.deepEqual(retained.pending, [original]);
    assert.deepEqual(harness.writes(beforeDeferral), [], 'retry and reload without consent cannot write to the account');
    assert.deepEqual(harness.account(), accountBefore);

    const independent = toDo('independent-edit', 'Independent edit after deferral');
    reloaded.observeLocalSnapshot({ ...retained.snapshot, todos: [...retained.snapshot.todos, independent] }, 'local');
    await eventually(() => harness.account().some((row) => row.entityId === independent.id)
      && reloaded.getStatus().kind === 'conflict', 'independent work must commit while the original stays unresolved');
    assert.deepEqual(harness.writes(beforeDeferral).map(({ kind, entityId }) => [kind, entityId]), [['upsert', independent.id]]);
    assert.deepEqual((await harness.read()).pending, [original], 'the independent acknowledgement leaves the expired edit intact');
  });
}

test('a rejected historical workspace batch holds the dependent task but advances an independent edit', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true });
  const coordinator = harness.start(1);
  const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], { editLinkedTask: true });
  const retained = await harness.read();
  const linked = retained.snapshot.tasks.find((row) => row.id === harness.linked[0].id);
  assert.equal(linked.title, 'Edited linked task offline', 'the dependent offline edit stays on the device');
  assert.equal(linked.workspace, expiredWorkspace.id, 'its original placement survives without consent');
  const newTodo = toDo('independent-mixed-todo', 'Independent mixed-flight edit');
  const mark = harness.requests.length;
  coordinator.observeLocalSnapshot({ ...retained.snapshot, todos: [...retained.snapshot.todos, newTodo] }, 'local');
  await eventually(() => harness.account().some((row) => row.entityId === newTodo.id)
    && coordinator.getStatus().kind === 'conflict', 'an independent write must not wait for the workspace choice');
  assert.deepEqual(harness.writes(mark).map(({ kind, entityId }) => [kind, entityId]), [['upsert', newTodo.id]]);
  assert.ok((await harness.read()).pending.some((operation) => operation.operationId === original.operationId));
});

function resolveExpired(coordinator, input) {
  assert.equal(typeof coordinator.resolveExpiredRecord, 'function', 'the coordinator must expose an explicit expired-record action');
  return coordinator.resolveExpiredRecord(input);
}

function containsRetainedValue(value, matches) {
  if (!value || typeof value !== 'object') return false;
  return matches(value) || Object.values(value).some((child) => containsRetainedValue(child, matches));
}

function assertRetainedOriginal(state, original, entity) {
  assert.ok(containsRetainedValue(state, (record) => {
    if (entity !== 'reminder' || !Object.hasOwn(record, 'state')) return isDeepStrictEqual(record, original);
    const { state, ...payload } = record;
    return isDeepStrictEqual({ ...payload, remote: { state } }, original);
  }), 'the original historical business record remains on the device after the explicit resolution');
}

for (const scenario of recoveryCases.slice(0, 2)) {
  test(`one explicit ${scenario.entity} copy survives a lost ACK, reload and repeated confirmation`, async (t) => {
    const { entity, collection, payload } = scenario;
    const harness = recoveryHarness(t);
    const coordinator = harness.start(1);
    const original = await expireOfflineRecord(harness, coordinator, scenario);
    const initial = await harness.read();
    const originalInput = { operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: payload };
    const latest = { ...payload, title: `${payload.title} – later local edit` };
    const accountBefore = harness.account();
    const mark = harness.requests.length;
    coordinator.observeLocalSnapshot({ ...initial.snapshot, [collection]: initial.snapshot[collection].map((row) => row.id === payload.id ? latest : row) }, 'local');
    await eventually(async () => isDeepStrictEqual((await harness.read()).snapshot[collection].find((row) => row.id === payload.id), latest),
      'the old open choice has a newer durable local edit');

    await assert.rejects(() => resolveExpired(coordinator, { ...originalInput, uid: harness.otherUid }), { code: 'ACTOR_MISMATCH' });
    await assert.rejects(() => resolveExpired(coordinator, { ...originalInput, generation: 0 }), { code: 'ACTOR_MISMATCH' });
    await assert.rejects(() => resolveExpired(coordinator, originalInput), { code: 'RESYNC_REQUIRED' });
    assert.deepEqual(harness.writes(mark), [], 'a stale identity or choice cannot post a copy or delete');
    assert.deepEqual(harness.account(), accountBefore, 'no account write occurs before current explicit consent');

    const freshInput = { ...originalInput, expectedPayload: latest };
    harness.loseNextAck();
    await resolveExpired(coordinator, freshInput);
    await eventually(() => coordinator.getStatus().kind === 'offline', 'the first committed copy ACK must get lost');
    const sent = harness.writes(mark);
    assert.equal(sent.length, 1, 'one explicit choice initially submits one operation');
    const [copy] = sent;
    assert.equal(copy.entity, entity);
    assert.equal(copy.kind, 'upsert');
    assert.equal(copy.baseRevision, null);
    assert.notEqual(copy.entityId, payload.id);
    assert.equal(copy.payload.id, copy.entityId);
    assert.equal(copy.payload.title, latest.title, 'the copy uses the current local edit');
    if (entity === 'reminder') {
      assert.equal(copy.payload.enabled, false);
      assert.deepEqual(copy.payload.schedule, latest.schedule);
      assert.equal(copy.payload.taskId, latest.taskId);
    } else {
      assert.deepEqual(copy.payload, { ...latest, id: copy.entityId });
    }

    coordinator.dispose();
    const reloaded = harness.start(2);
    await eventually(() => reloaded.getStatus().kind === 'idle', 'reload must acknowledge the same committed copy, not make another');
    await assert.rejects(() => resolveExpired(reloaded, freshInput), { code: 'ACTOR_MISMATCH' });
    await replayConfirmation(reloaded, { ...freshInput, generation: 2 });
    await reloaded.retry();
    assert.deepEqual(harness.writes(mark), [copy, copy], 'the only replay reuses the original copy operation and fresh entity ID');
    const copies = harness.account().filter((row) => row.entity === entity && row.entityId === copy.entityId);
    assert.equal(copies.length, 1, 'the account contains exactly one committed copy');
    assert.deepEqual(copies[0].payload, copy.payload);
    assert.deepEqual(harness.account().filter((row) => row.entityId !== copy.entityId), accountBefore, 'other account records stay unchanged and the old ID is never resurrected');
    const resolved = await harness.read();
    assert.deepEqual(resolved.pending, [], 'the replay ACK durably settles the copy');
    assertRetainedOriginal(resolved, latest, entity);

    reloaded.observeIdentity({ uid: harness.otherUid, generation: 3, verified: true });
    await eventually(() => reloaded.getStatus().uid === harness.otherUid && reloaded.getStatus().kind === 'idle',
      'the second account must complete its own baseline');
    const afterSwitch = harness.requests.length;
    await assert.rejects(() => resolveExpired(reloaded, { ...freshInput, generation: 3 }), { code: 'ACTOR_MISMATCH' });
    assert.deepEqual(harness.writes(afterSwitch), [], 'an old account action cannot post into the active account');
    assert.deepEqual(harness.account(harness.otherUid), []);
  });
}

async function replayConfirmation(coordinator, input) {
  try {
    await resolveExpired(coordinator, input);
  } catch (error) {
    assert.equal(error.code, 'RESYNC_REQUIRED', 'an already settled action may report that it is stale');
  }
}

test('workspace confirmation changes only linked task placements and retains the local originals', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true, withDeletion: true });
  const coordinator = harness.start(1);
  const scenario = recoveryCases[2];
  const original = await expireOfflineRecord(harness, coordinator, scenario, { withDeletion: true });
  const retained = await harness.read();
  const deletion = retained.pending.find((operation) => operation.entityId === harness.protectedTodo.id);
  assert.equal(deletion?.kind, 'delete', 'the refused destructive intent has not been recast as an upsert');
  assert.ok(retained.blockedOperationIds.includes(deletion.operationId));
  const expectedLinkedTasks = harness.linked.map((payload) => ({ id: payload.id, payload })).reverse();
  const confirmation = { operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload, expectedLinkedTasks };
  const beforeChoice = harness.account();
  const mark = harness.requests.length;

  await assert.rejects(() => resolveExpired(coordinator, confirmation), { code: 'RESYNC_REQUIRED' });
  await assert.rejects(() => resolveExpired(coordinator, { ...confirmation, destinationWorkspaceId: 'missing-list' }), { code: 'RESYNC_REQUIRED' });
  await assert.rejects(() => resolveExpired(coordinator, { ...confirmation, destinationWorkspaceId: destination.id, expectedLinkedTasks: expectedLinkedTasks.slice(1) }), { code: 'RESYNC_REQUIRED' });
  await assert.rejects(() => resolveExpired(coordinator, { ...confirmation, operationId: deletion.operationId, expectedPayload: harness.protectedTodo }), { code: 'RESYNC_REQUIRED' });
  assert.deepEqual(harness.writes(mark), [], 'absent or invalid destination, stale links, and refused deletion cannot mutate the account');
  assert.deepEqual(harness.account(), beforeChoice);
  const afterInvalid = await harness.read();
  assert.deepEqual(afterInvalid.snapshot, retained.snapshot, 'invalid confirmations do not remove or change the originals');
  assert.deepEqual(afterInvalid.pending, retained.pending);

  const confirmed = { ...confirmation, destinationWorkspaceId: destination.id };
  harness.loseNextAck();
  await resolveExpired(coordinator, confirmed);
  await eventually(() => coordinator.getStatus().kind === 'offline', 'the placement write commits before its ACK is lost');
  coordinator.dispose();
  const reloaded = harness.start(2);
  await eventually(() => reloaded.getStatus().kind === 'conflict'
    && reloaded.getDurableState()?.pending.every((operation) => operation.operationId === deletion.operationId),
    'reload retries the placements but leaves the refused deletion blocked');
  await replayConfirmation(reloaded, { ...confirmed, generation: 2 });
  await reloaded.retry();

  const sent = harness.writes(mark);
  const lostIds = new Set(harness.lostAcknowledgements.map((operation) => operation.operationId));
  assert.ok(lostIds.size > 0, 'the synthetic transport must lose a real placement ACK');
  assert.equal(sent.length, harness.linked.length + lostIds.size, 'only the confirmed placements and their immutable ACK replays may be sent');
  for (const task of harness.linked) {
    const deliveries = sent.filter((operation) => operation.entityId === task.id);
    assert.ok(deliveries.length > 0, 'every linked task gets its placement');
    const [move] = deliveries;
    assert.deepEqual(deliveries, lostIds.has(move.operationId) ? [move, move] : [move], 'only the unacknowledged placement is replayed');
    assert.equal(move.kind, 'upsert');
    assert.equal(move.entity, 'task');
    const before = beforeChoice.find((row) => row.entityId === task.id);
    assert.equal(move.baseRevision, before.revision, 'moving a linked task uses its confirmed server revision');
    assert.deepEqual(move.payload, { ...task, workspace: destination.id });
    assert.deepEqual(harness.account().find((row) => row.entityId === task.id).payload, move.payload);
  }
  const linkedIds = new Set(harness.linked.map((task) => task.id));
  assert.deepEqual(harness.account().filter((row) => !linkedIds.has(row.entityId)), beforeChoice.filter((row) => !linkedIds.has(row.entityId)),
    'the destination, protected To-do and unrelated tasks are unchanged, and no workspace is created');
  const resolved = await harness.read();
  assertRetainedOriginal(resolved, scenario.payload, 'workspace');
  for (const linked of harness.linked) {
    assert.ok(containsRetainedValue(resolved, (record) => record.id === linked.id
      && record.title === linked.title && record.workspace === expiredWorkspace.id), 'each original task-to-workspace link remains available locally');
  }
  assert.deepEqual(resolved.pending, [deletion], 'the blocked deletion stays local as a destructive intent without replay');
});

test('simultaneous confirmations from two coordinators create one expired To-do copy', async (t) => {
  const harness = recoveryHarness(t);
  const scenario = recoveryCases[0];
  const first = harness.start(1);
  const original = await expireOfflineRecord(harness, first, scenario);
  const second = harness.start(2);
  await eventually(() => second.getStatus().kind === 'conflict', 'both coordinators must have the unresolved To-do');

  const input = { operationId: original.operationId, uid: recoveryUid, expectedPayload: scenario.payload };
  const beforeConfirmation = harness.account();
  const mark = harness.requests.length;
  await Promise.all([
    replayConfirmation(first, { ...input, generation: 1 }),
    replayConfirmation(second, { ...input, generation: 2 }),
  ]);
  await eventually(async () => (await harness.read()).pending.length === 0
    && harness.account().length > beforeConfirmation.length, 'the confirmed copy must be durably acknowledged');

  const sent = harness.writes(mark);
  const [copy] = sent;
  assert.ok(copy, 'confirmation must submit a copy');
  assert.deepEqual([copy.entity, copy.kind, copy.baseRevision], ['todo', 'upsert', null]);
  assert.notEqual(copy.entityId, scenario.payload.id);
  assert.ok(sent.every((operation) => isDeepStrictEqual(operation, copy)), 'either coordinator may replay only the same copy operation');
  const account = harness.account();
  const copies = account.filter((row) => row.entity === 'todo' && row.entityId === copy.entityId);
  assert.deepEqual(copies.map((row) => row.payload), [{ ...scenario.payload, id: copy.entityId }]);
  assert.deepEqual(account.filter((row) => !copies.includes(row)), beforeConfirmation);
  assertRetainedOriginal(await harness.read(), scenario.payload, scenario.entity);
});

test('a confirmation opened in one coordinator cannot overwrite a peer’s newer expired To-do edit', async (t) => {
  const harness = recoveryHarness(t);
  const scenario = recoveryCases[0];
  const first = harness.start(1);
  const original = await expireOfflineRecord(harness, first, scenario);
  const staleInput = { operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload };
  const peer = harness.start(2);
  await eventually(() => peer.getStatus().kind === 'conflict', 'the peer must load the held To-do before editing it');

  const beforeEdit = await harness.read();
  const accountBefore = harness.account();
  const mark = harness.requests.length;
  const latest = { ...scenario.payload, title: 'To-do edited by the other coordinator' };
  peer.observeLocalSnapshot({ ...beforeEdit.snapshot,
    todos: beforeEdit.snapshot.todos.map((row) => row.id === latest.id ? latest : row),
  }, 'local');
  await eventually(async () => isDeepStrictEqual((await harness.read()).snapshot.todos.find((row) => row.id === latest.id), latest),
    'the peer must durably save the newer To-do before the stale confirmation');
  const savedByPeer = await harness.read();
  assert.ok(savedByPeer.pending.some((operation) => operation.entity === 'todo' && operation.entityId === latest.id),
    'the current offline edit must remain held for confirmation');

  await assert.rejects(() => resolveExpired(first, staleInput), { code: 'RESYNC_REQUIRED' });
  const afterStaleChoice = await harness.read();
  assert.deepEqual(afterStaleChoice.snapshot, savedByPeer.snapshot, 'the earlier choice must preserve the peer’s local edit');
  assert.deepEqual(afterStaleChoice.pending, savedByPeer.pending, 'the peer’s held work must stay pending');
  assert.deepEqual(harness.writes(mark), [], 'the earlier choice cannot submit any account operation');
  assert.deepEqual(harness.account(), accountBefore);
});

test('confirming a workspace destination releases the held placement with its offline edit', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true });
  const coordinator = harness.start(1);
  const scenario = recoveryCases[2];
  const original = await expireOfflineRecord(harness, coordinator, scenario, { editLinkedTask: true });
  const [edited, other] = harness.linked;
  const linked = [{ ...edited, title: 'Edited linked task offline' }, other];
  const accountBefore = harness.account();
  const mark = harness.requests.length;

  await resolveExpired(coordinator, {
    operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload,
    destinationWorkspaceId: destination.id, expectedLinkedTasks: linked.map((payload) => ({ id: payload.id, payload })),
  });
  await eventually(async () => coordinator.getStatus().kind === 'idle' && (await harness.read()).pending.length === 0,
    'both placements must be acknowledged and the hold cleared');

  const sent = harness.writes(mark).sort((a, b) => a.entityId.localeCompare(b.entityId));
  assert.deepEqual(sent.map(({ entity, kind, entityId, baseRevision, payload }) => ({ entity, kind, entityId, baseRevision, payload })),
    linked.map((task) => ({
      entity: 'task', kind: 'upsert', entityId: task.id,
      baseRevision: accountBefore.find((row) => row.entity === 'task' && row.entityId === task.id).revision,
      payload: { ...task, workspace: destination.id },
    })), 'only linked placements may be sent, carrying the offline edit and the confirmed revisions');
  const account = harness.account();
  const isLinkedTask = (row) => row.entity === 'task' && linked.some((task) => task.id === row.entityId);
  assert.deepEqual(account.filter(isLinkedTask).map((row) => row.payload), linked.map((task) => ({ ...task, workspace: destination.id })));
  assert.deepEqual(account.filter((row) => !isLinkedTask(row)), accountBefore.filter((row) => !isLinkedTask(row)));
  const resolved = await harness.read();
  assertRetainedOriginal(resolved, scenario.payload, scenario.entity);
  assert.ok(containsRetainedValue(resolved, (record) => record.id === edited.id
    && record.title === linked[0].title && record.workspace === expiredWorkspace.id),
  'the edited task and its original link remain available locally');
});

for (const { name, movesToAnotherList } of [
  { name: 'a peer title edit cannot undo a confirmed workspace move after a lost ACK', movesToAnotherList: false },
  { name: 'a peer can deliberately move the task to another existing list after a lost ACK', movesToAnotherList: true },
]) {
  test(name, async (t) => {
    const harness = recoveryHarness(t, { withLinks: true });
    const first = harness.start(1);
    const scenario = recoveryCases[2];
    const original = await expireOfflineRecord(harness, first, scenario);

    const alternate = { id: 'another-existing-list', label: 'Another existing list' };
    const retained = await harness.read();
    first.observeLocalSnapshot({
      ...retained.snapshot,
      workspaceEntries: [...retained.snapshot.workspaceEntries, alternate],
    }, 'local');
    await eventually(() => harness.account().some((row) => row.entity === 'workspace' && row.entityId === alternate.id)
      && first.getStatus().kind === 'conflict', 'the alternate list must already be in the account');

    const peer = harness.start(2);
    await eventually(() => peer.getStatus().kind === 'conflict', 'the peer must know the expired workspace before confirmation');
    const stale = peer.getDurableState().snapshot;
    assert.ok(stale.workspaceEntries.some((row) => row.id === alternate.id), 'the alternate list is available on the peer');
    assert.deepEqual(stale.tasks.filter((row) => row.workspace === expiredWorkspace.id).map((row) => row.id).sort(),
      harness.linked.map((row) => row.id).sort(), 'the peer still shows both tasks in the expired workspace');

    const before = harness.account();
    const mark = harness.requests.length;
    harness.loseNextAck();
    await resolveExpired(first, {
      operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload,
      destinationWorkspaceId: destination.id, expectedLinkedTasks: harness.linked.map((payload) => ({ id: payload.id, payload })),
    });
    await eventually(() => first.getStatus().kind === 'offline', 'the first coordinator must lose a committed placement ACK');

    const lost = harness.lostAcknowledgements;
    assert.ok(lost.length > 0, 'the transport must actually lose a placement ACK');
    for (const move of lost) {
      const task = harness.linked.find((row) => row.id === move.entityId);
      assert.ok(task, 'the lost flight must contain only linked tasks');
      assert.deepEqual([move.entity, move.kind, move.payload], ['task', 'upsert', { ...task, workspace: destination.id }]);
      const committed = harness.account().find((row) => row.entity === 'task' && row.entityId === task.id);
      assert.deepEqual(committed?.payload, move.payload, 'the placement must commit before the peer edits');
      assert.ok(committed.revision > before.find((row) => row.entityId === task.id).revision);
    }

    const edited = harness.linked.find((row) => row.id === lost[0].entityId);
    const peerBeforeEdit = peer.getDurableState().snapshot;
    assert.deepEqual(peerBeforeEdit, stale, 'the peer must not have imported the move yet');
    const title = 'Title edited by the stale peer after confirmation';
    const expectedWorkspace = movesToAnotherList ? alternate.id : destination.id;
    peer.observeLocalSnapshot({
      ...peerBeforeEdit,
      tasks: peerBeforeEdit.tasks.map((row) => row.id === edited.id
        ? { ...row, title, ...(movesToAnotherList ? { workspace: alternate.id } : {}) }
        : row),
    }, 'local');
    await peer.retry();
    await eventually(async () => {
      const state = await harness.read();
      return ['idle', 'conflict'].includes(peer.getStatus().kind)
        && lost.every((move) => state.pending.every((op) => op.operationId !== move.operationId));
    }, 'the peer must settle the lost placement ACKs');

    const linkedIds = new Set(harness.linked.map((row) => row.id));
    const account = harness.account();
    const persistedTask = account.find((row) => row.entity === 'task' && row.entityId === edited.id);
    assert.equal(persistedTask?.payload.workspace, expectedWorkspace, 'the late edit must keep the intended account placement');
    assert.deepEqual(account.filter((row) => !linkedIds.has(row.entityId)), before.filter((row) => !linkedIds.has(row.entityId)),
      'recovery and the late edit must leave all unrelated records unchanged and create no workspace');

    const sent = harness.writes(mark);
    assert.ok(sent.every((op) => op.entity === 'task' && op.kind === 'upsert' && linkedIds.has(op.entityId)),
      'only linked task upserts may be sent');
    for (const task of harness.linked) {
      const deliveries = sent.filter((op) => op.entityId === task.id);
      const [placement] = deliveries;
      assert.deepEqual(placement?.payload, { ...task, workspace: destination.id });
      const attempts = deliveries.filter((op) => op.payload.title === task.title);
      assert.deepEqual(attempts, lost.some((op) => op.operationId === placement.operationId) ? [placement, placement] : [placement],
        'only an identical replay can settle a lost placement ACK');
      if (task.id !== edited.id) {
        assert.deepEqual(deliveries, attempts, 'the other linked task receives only its confirmed placement');
        assert.deepEqual(account.find((row) => row.entity === 'task' && row.entityId === task.id)?.payload, placement.payload);
      }
    }
    const titleWrites = sent.filter((op) => op.entityId === edited.id && op.payload.title === title);
    assert.ok(titleWrites.every((op) => op.payload.workspace === expectedWorkspace),
      'a late title write must never send the expired placement');
    assert.ok(titleWrites.every((op) => lost.every((move) => move.operationId !== op.operationId)),
      'the peer edit must have its own operation identity');

    const state = await harness.read();
    const hasPeerTitle = (record) => record.id === edited.id && record.title === title;
    const titleHeld = state.pending.some((op) => op.entity === 'task' && op.entityId === edited.id && hasPeerTitle(op.payload ?? {}))
      || containsRetainedValue(state.conflicts, hasPeerTitle);
    if (movesToAnotherList) {
      assert.ok(titleWrites.length > 0, 'the deliberate move and its title must be submitted');
      assert.equal(persistedTask.payload.title, title, 'the deliberately moved account task must carry the peer title');
    } else {
      assert.ok(persistedTask.payload.title === title || titleHeld,
        'the new title must reach the confirmed destination or remain pending or in conflict on this device');
    }
    assertRetainedOriginal(state, expiredWorkspace, 'workspace');
  });
}

const accountTask = (harness, id) => harness.account().find((row) => row.entity === 'task' && row.entityId === id);
const snapshotTask = (state, id) => state.snapshot.tasks.find((row) => row.id === id);

test('an ordinary stale task revision is rejected with the newer account version available for a choice', async (t) => {
  const harness = recoveryHarness(t, { revisionAware: true });
  const coordinator = harness.start(1);
  await eventually(() => coordinator.getStatus().kind === 'idle', 'the initial account pull must complete');
  const before = coordinator.getDurableState();
  const original = before.snapshot.tasks[0];
  assert.ok(original, 'the initial pull must contain the task to be edited');
  const originalRevision = before.revisions['task:' + original.id];
  const newer = harness.updateTaskTitleFromOtherDevice(original.id, 'Title edited on another device');
  assert.ok(newer.revision > originalRevision);

  const title = 'Title edited before seeing the account update';
  const mark = harness.requests.length;
  coordinator.observeLocalSnapshot({
    ...before.snapshot, tasks: before.snapshot.tasks.map((row) => row.id === original.id ? { ...row, title } : row),
  }, 'local');
  await coordinator.retry();
  await eventually(() => coordinator.getStatus().kind === 'conflict', 'the stale revision must reach the normal conflict flow');

  const state = await harness.read();
  const [conflict] = state.conflicts;
  assert.equal(state.conflicts.length, 1);
  assert.deepEqual(conflict.serverRecord, newer);
  assert.equal(conflict.operation.payload.title, title);
  assert.equal(conflict.operation.baseRevision, originalRevision);
  assert.ok(harness.writes(mark).some((op) => isDeepStrictEqual(op, conflict.operation)),
    'the stale edit must actually be sent to the revision-aware transport');
  assert.deepEqual(accountTask(harness, original.id), newer, 'the rejected mutation must leave the account row intact');

  await coordinator.resolveConflict({
    operationId: conflict.operation.operationId, strategy: 'local', uid: recoveryUid, generation: 1, serverRevision: newer.revision,
  });
  await eventually(() => coordinator.getStatus().kind === 'idle' && accountTask(harness, original.id)?.revision > newer.revision,
    'choosing the device title must commit against the newer revision');
  assert.deepEqual(accountTask(harness, original.id).payload, { ...newer.payload, title });
});

async function reachWorkspaceRecoveryConflict(t) {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  const coordinator = harness.start(1);
  const scenario = recoveryCases[2];
  const [edited, other] = harness.linked;
  const deviceEdit = { ...edited, title: 'Edited linked task offline' };
  let newer;
  const original = await expireOfflineRecord(harness, coordinator, scenario, {
    editLinkedTask: true,
    whileOffline(state) {
      const account = accountTask(harness, edited.id);
      const pending = state.pending.find((op) => op.entity === 'task' && op.entityId === edited.id);
      assert.deepEqual(account?.payload, edited, 'the task exists in the account before the independent title edit');
      assert.deepEqual(pending?.payload, deviceEdit, 'the device edit is already durable before the account title changes');
      assert.equal(pending.baseRevision, account.revision, 'the offline operation was authored against the original account revision');
      newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'Account title changed before full resync');
      assert.ok(newer.revision > pending.baseRevision, 'the subsequent full pull will see a newer account revision');
    },
  });

  const beforeConfirmation = await harness.read();
  assert.deepEqual(snapshotTask(beforeConfirmation, edited.id)?.title, deviceEdit.title,
    'the offline title survives the clean pull and exhausted retry');
  assert.deepEqual(accountTask(harness, edited.id), newer,
    'the independent account edit survives the historical attempts');
  const accountBeforeChoice = harness.account();
  const mark = harness.requests.length;
  await resolveExpired(coordinator, {
    operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload,
    destinationWorkspaceId: destination.id,
    expectedLinkedTasks: [deviceEdit, other].map((payload) => ({ id: payload.id, payload })),
  });
  await eventually(async () => {
    const state = await harness.read();
    return (coordinator.getStatus().kind === 'idle' && state.pending.length === 0)
      || (coordinator.getStatus().kind === 'conflict' && state.conflicts.some((entry) => entry.operation.entityId === edited.id));
  }, 'workspace confirmation must settle or expose a version choice for the linked task');

  assert.equal(accountTask(harness, edited.id)?.payload.title, newer.payload.title,
    'confirming the destination alone cannot replace the newer account title');
  const state = await harness.read();
  const conflicts = state.conflicts.filter((entry) => entry.operation.entity === 'task' && entry.operation.entityId === edited.id);
  assert.equal(conflicts.length, 1, 'divergent titles require one explicit version choice');
  const [conflict] = conflicts;
  assert.equal(conflict.serverRecord.payload.title, newer.payload.title, 'the account version is available for the choice');
  const local = state.pending.find((op) => op.entity === 'task' && op.entityId === edited.id && op.payload?.title === deviceEdit.title);
  assert.equal((local ?? conflict.operation).payload?.title, deviceEdit.title, 'the device version is also available for the choice');
  assert.ok(harness.writes(mark).some((op) => op.operationId === conflict.operation.operationId),
    'the divergent task actually reached the revision-aware transport');
  return { harness, coordinator, scenario, edited, other, deviceEdit, newer, accountBeforeChoice, mark, conflict, local, generation: 1 };
}

test('a divergent account title from before full resync survives workspace confirmation until a version choice', async (t) => {
  const { harness, coordinator, scenario, edited, other, deviceEdit, accountBeforeChoice, mark, conflict, local } =
    await reachWorkspaceRecoveryConflict(t);

  await coordinator.resolveConflict({
    operationId: conflict.operation.operationId, latestOperationId: local?.operationId,
    uid: recoveryUid, generation: 1, serverRevision: conflict.serverRecord.revision, strategy: 'local',
    entity: 'task', entityId: edited.id,
  });
  await eventually(async () => {
    const resolved = await harness.read();
    return coordinator.getStatus().kind === 'idle' && resolved.conflicts.length === 0 && resolved.pending.length === 0;
  }, 'the explicit device version choice must settle');
  assert.deepEqual(accountTask(harness, edited.id)?.payload, { ...deviceEdit, workspace: destination.id },
    'the chosen title arrives on the confirmed destination');
  assert.deepEqual(accountTask(harness, other.id)?.payload, { ...other, workspace: destination.id },
    'the other linked task reaches the destination with its unchanged title');

  const linkedIds = new Set([edited.id, other.id]);
  const writes = harness.writes(mark);
  assert.deepEqual([...new Set(writes.map((op) => op.entityId))].sort(), [...linkedIds].sort(),
    'the synthetic transport observed writes for both linked tasks');
  assert.ok(writes.every((op) => op.entity === 'task' && op.kind === 'upsert' && linkedIds.has(op.entityId)),
    'confirmation and version choice may only submit linked task upserts');
  const unrelated = (row) => row.entity !== 'task' || !linkedIds.has(row.entityId);
  assert.deepEqual(harness.account().filter(unrelated), accountBeforeChoice.filter(unrelated),
    'the existing workspaces and unrelated account rows stay intact');
  assertRetainedOriginal(await harness.read(), scenario.payload, scenario.entity);
});

test('an unresolved workspace recovery conflict does not delay a new independent To-do ACK', async (t) => {
  const { harness, coordinator, edited, deviceEdit, newer, conflict } = await reachWorkspaceRecoveryConflict(t);
  const before = await harness.read();
  const mark = harness.requests.length;
  // Closing the chooser makes no coordinator resolution call. Keep the same
  // conflict pending while the user creates a To-do and retries sync.
  const independent = toDo('todo-during-recovery-conflict', 'To-do added while the choice is deferred');
  coordinator.observeLocalSnapshot({ ...before.snapshot, todos: [...before.snapshot.todos, independent] }, 'local');
  await eventually(async () => (await harness.read()).snapshot.todos.some((row) => row.id === independent.id),
    'the new To-do must be durably recorded while the task conflict is unresolved');
  await coordinator.retry();
  const taskWrites = () => harness.writes(mark).filter((op) => op.entity === 'task' && op.entityId === edited.id);
  assert.deepEqual(taskWrites(), [], 'sync cannot resubmit the conflicted task before the user chooses a version');
  await eventually(async () => {
    const persisted = await harness.read();
    const account = harness.account().find((row) => row.entity === 'todo' && row.entityId === independent.id);
    return account && persisted.revisions['todo:' + independent.id] === account.revision
      && !persisted.pending.some((op) => op.entity === 'todo' && op.entityId === independent.id);
  }, 'the new independent To-do must reach a durable account ACK before the task conflict is resolved');

  const writes = harness.writes(mark).filter((op) => op.entity === 'todo' && op.entityId === independent.id);
  assert.equal(writes.length, 1, 'the transport observed one independent To-do write');
  assert.deepEqual([writes[0].kind, writes[0].baseRevision, writes[0].payload], ['upsert', null, independent]);
  assert.deepEqual(harness.account().find((row) => row.entity === 'todo' && row.entityId === independent.id)?.payload, independent);
  assert.deepEqual(taskWrites(), [], 'the successful ACK cannot release a retry of the task under conflict');
  assert.deepEqual(accountTask(harness, edited.id), newer);
  const after = await harness.read();
  assert.deepEqual(after.conflicts.filter((entry) => entry.operation.entityId === edited.id), [conflict]);
  assert.ok(containsRetainedValue(after, (row) => row.id === edited.id && row.title === deviceEdit.title),
    'the distinct local task edit survives the independent ACK');
});

async function reachPlacementPeerConflict(t) {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  const first = harness.start(1);
  const scenario = recoveryCases[2];
  const original = await expireOfflineRecord(harness, first, scenario);
  const [edited] = harness.linked;
  let peerView;
  const peer = harness.start(2, recoveryUid, (projection) => { peerView = projection; });
  await eventually(() => peer.getStatus().kind === 'conflict', 'the peer must see the unresolved historical workspace');
  const stale = peer.getDurableState();
  const staleTask = snapshotTask(stale, edited.id);
  assert.deepEqual([staleTask?.title, staleTask?.workspace], [edited.title, edited.workspace]);

  await resolveExpired(first, {
    operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload,
    destinationWorkspaceId: destination.id, expectedLinkedTasks: harness.linked.map((payload) => ({ id: payload.id, payload })),
  });
  await eventually(async () => {
    const state = await harness.read();
    return first.getStatus().kind === 'idle' && state.pending.length === 0 && state.conflicts.length === 0;
  }, 'the explicit move must fully settle before the independent title edit');
  for (const task of harness.linked) {
    assert.deepEqual(accountTask(harness, task.id)?.payload, { ...task, workspace: destination.id },
      'each linked placement must commit before the titles diverge');
  }

  const moved = accountTask(harness, edited.id);
  const newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'New title from another device');
  assert.ok(newer.revision > moved.revision);
  await first.retry();
  await eventually(() => {
    const state = first.getDurableState();
    const row = snapshotTask(state, edited.id);
    return first.getStatus().kind === 'idle' && state.revisions['task:' + edited.id] === newer.revision
      && row?.title === newer.payload.title && row.workspace === destination.id;
  }, 'the first tab must import the newer title on the confirmed list before the peer edits');
  assert.deepEqual(peer.getDurableState().snapshot, stale.snapshot, 'the peer must still edit from its original snapshot');
  const visible = peerView.tasks.find((row) => row.id === edited.id);
  assert.deepEqual([visible?.title, visible?.workspace], [edited.title, edited.workspace],
    'the peer still sees the original title and list');

  const beforeChoice = harness.account();
  const title = 'Different title from the stale tab';
  peer.observeLocalSnapshot({
    ...stale.snapshot, tasks: stale.snapshot.tasks.map((row) => row.id === edited.id ? { ...row, title } : row),
  }, 'local');
  await peer.retry();
  await eventually(() => ['idle', 'conflict'].includes(peer.getStatus().kind), 'the peer edit must settle or require a choice');

  assert.equal(accountTask(harness, edited.id)?.payload.title, newer.payload.title,
    'the newer account title must survive until an explicit conflict choice');
  assert.deepEqual(harness.account(), beforeChoice, 'neither title nor confirmed placements may be changed in the account before a choice');
  assert.equal(peer.getStatus().kind, 'conflict', 'two changed titles require the normal conflict flow');
  const state = await harness.read();
  assert.equal(state.conflicts.length, 1);
  const [conflict] = state.conflicts;
  assert.deepEqual([conflict.operation.entity, conflict.operation.entityId], ['task', edited.id]);
  assert.deepEqual(conflict.serverRecord, newer, 'the conflict must offer the newer account title on its confirmed list');
  const local = state.pending.find((op) => op.entity === 'task' && op.entityId === edited.id && op.payload?.title === title);
  assert.ok(local, 'the conflict must retain the distinct device title as an actionable choice');
  return { harness, coordinator: peer, first, edited, newer, title, beforeChoice, conflict, local, generation: 2 };
}

test('divergent titles after a confirmed workspace move require an explicit version choice', async (t) => {
  const { harness, coordinator: peer, edited, newer, title, beforeChoice, conflict, local } =
    await reachPlacementPeerConflict(t);

  await peer.resolveConflict({
    operationId: conflict.operation.operationId, latestOperationId: local.operationId,
    uid: recoveryUid, generation: 2, serverRevision: conflict.serverRecord.revision, strategy: 'local',
    entity: 'task', entityId: edited.id,
  });
  await eventually(async () => {
    const resolved = await harness.read();
    return peer.getStatus().kind === 'idle' && resolved.conflicts.length === 0 && resolved.pending.length === 0;
  }, 'the explicit device choice must settle the normal conflict');
  const resolved = accountTask(harness, edited.id);
  assert.ok(resolved.revision > newer.revision, 'the explicit choice must commit');
  assert.deepEqual(resolved.payload, { ...newer.payload, title },
    'the chosen title must sync with the workspace destination already confirmed');
  assert.deepEqual(harness.account().filter((row) => row.entity !== 'task' || row.entityId !== edited.id),
    beforeChoice.filter((row) => row.entity !== 'task' || row.entityId !== edited.id), 'the choice must leave the other account records intact');
});

for (const [origin, reachConflict] of [
  ['linked reassignment', reachWorkspaceRecoveryConflict],
  ['placement peer', reachPlacementPeerConflict],
]) {
  for (const deleted of [false, true]) {
    test(`a deferred ${origin} choice follows a newer Account ${deleted ? 'tombstone' : 'edit'} pulled by a To-do ACK`, async (t) => {
      const { harness, coordinator, first, edited, conflict, generation } = await reachConflict(t);
      const currentAccount = deleted
        ? harness.deleteTaskFromOtherDevice(edited.id)
        : harness.updateTaskTitleFromOtherDevice(edited.id, 'Account title changed again while the choice was deferred');
      assert.ok(currentAccount.revision > conflict.serverRecord.revision);
      const previous = await harness.read();
      const pending = previous.pending.filter((operation) => operation.entity === 'task' && operation.entityId === edited.id);
      assert.ok(pending.some((operation) => isDeepStrictEqual(operation, conflict.operation)));
      const local = pending.at(-1);
      assert.equal(local.kind, 'upsert');

      const independent = toDo('todo-pulling-recovery-delta', 'Independent To-do during the deferred choice');
      const mark = harness.requests.length;
      const flight = harness.delayNextAck();
      coordinator.observeLocalSnapshot({
        ...previous.snapshot, todos: [...previous.snapshot.todos, independent],
      }, 'local', { previous: previous.snapshot });
      await eventually(() => flight.request, 'the independent To-do must reach the transport while the task choice remains deferred');
      const [todoWrite] = flight.request.operations;
      assert.notEqual(flight.request.cursor, null, 'the To-do request must pull an incremental delta');
      assert.deepEqual(flight.request.operations.map(({ entity, kind, baseRevision, payload }) =>
        [entity, kind, baseRevision, payload]), [['todo', 'upsert', null, independent]]);
      assert.deepEqual(flight.changes.filter(({ entityId }) => entityId === edited.id).at(-1), currentAccount,
        'the To-do ACK response carries the newer version of the disputed Account task');
      const [ack] = flight.acknowledgements;
      assert.deepEqual([ack.operationId, ack.entityId], [todoWrite.operationId, independent.id]);
      flight.gate.resolve();

      await eventually(async () => {
        const state = await harness.read();
        return coordinator.getStatus().kind === 'conflict'
          && state.revisions['todo:' + independent.id] === ack.revision
          && !state.pending.some(({ operationId }) => operationId === todoWrite.operationId);
      }, 'the independent To-do must receive a durable ACK while the task choice remains deferred');
      const afterAck = await harness.read();
      assert.equal(afterAck.revisions['task:' + edited.id], currentAccount.revision, 'the newer task delta was consumed');
      assert.deepEqual(harness.writes(mark), [todoWrite], 'the ACK must not release the disputed task for retry');
      assert.deepEqual(afterAck.pending, pending, 'the exact local operation chain survives the ACK');

      const accountBeforeConsent = harness.account();
      const consent = {
        uid: recoveryUid, generation, entity: 'task', entityId: edited.id, strategy: 'both',
        operationId: conflict.operation.operationId, latestOperationId: local.operationId,
        serverRevision: conflict.serverRecord.revision,
      };
      const staleMark = harness.requests.length;
      const savesBeforeStale = harness.durableWrites();
      await assert.rejects(() => coordinator.resolveConflict(consent), { code: 'CONFLICT' });
      assert.equal(harness.durableWrites(), savesBeforeStale, 'stale consent must not change durable storage');
      assert.deepEqual(harness.writes(staleMark), [], 'stale consent must send zero writes');
      assert.deepEqual(harness.account(), accountBeforeConsent);

      first?.dispose();
      coordinator.dispose();
      let view;
      const reloaded = harness.start(3, recoveryUid, (projection) => { view = projection; });
      await eventually(() => view && reloaded.getStatus().kind === 'conflict',
        'reload must present the still-deferred conflict');
      const state = reloaded.getDurableState();
      assert.deepEqual(state.pending, pending, 'reload preserves the exact disputed local operations');
      assert.deepEqual(view.todos.find(({ id }) => id === independent.id), independent, 'the ACK survives reload');
      assert.deepEqual(harness.writes(staleMark), [], 'reload must not replay the disputed edit');
      const refreshed = { ...conflict, serverRecord: currentAccount };
      assert.deepEqual([afterAck.conflicts, state.conflicts], [[refreshed], [refreshed]],
        'the durable chooser must expose the newer Account version immediately and after reload');

      const currentMark = harness.requests.length;
      await reloaded.resolveConflict({
        ...consent, generation: 3, serverRevision: state.conflicts[0].serverRecord.revision,
        strategy: deleted ? 'server' : 'local',
      });
      await eventually(async () => {
        const settled = await harness.read();
        return reloaded.getStatus().kind === 'idle' && settled.pending.length === 0 && settled.conflicts.length === 0;
      }, 'the current choice must settle after reload');
      const settled = await harness.read();
      const account = accountTask(harness, edited.id);
      if (deleted) {
        assert.deepEqual(harness.writes(currentMark), [], 'Keep Account must neither restore nor delete a task again');
        assert.deepEqual(harness.account(), accountBeforeConsent);
        assert.deepEqual(account, currentAccount);
        assert.equal(snapshotTask(settled, edited.id), undefined, 'the deletion stays absent in durable state');
        assert.equal(view.tasks.find(({ id }) => id === edited.id), undefined, 'the deletion stays absent from Account');
      } else {
        assert.deepEqual(harness.writes(currentMark).map(({ entity, entityId, kind, baseRevision, payload }) =>
          [entity, entityId, kind, baseRevision, payload]), [['task', edited.id, 'upsert', currentAccount.revision, local.payload]]);
        assert.deepEqual(account?.payload, local.payload, 'the chosen Device version receives the Account ACK');
        assert.ok(account.revision > currentAccount.revision);
        assert.equal(settled.revisions['task:' + edited.id], account.revision);
        assert.deepEqual(harness.account().filter(({ entityId }) => entityId !== edited.id),
          accountBeforeConsent.filter(({ entityId }) => entityId !== edited.id));
      }
    });
  }
}

async function withLinkedTaskDeviceChoice(t, run) {
  const context = await reachWorkspaceRecoveryConflict(t);
  const { harness, other } = context;
  await eventually(async () => {
    const state = await harness.read();
    return !state.pending.some(({ entityId }) => entityId === other.id)
      && accountTask(harness, other.id)?.payload.workspace === destination.id;
  }, 'the other placement must settle before resolving the disputed task');
  await run(context);
}

function withRestoredTaskDeviceChoice(t, run) {
  return pinBeforePeerSeesWorkspaceReceipt(t, true, { discovery: 'conflict', async checkDeferredChoice({
    harness, owner, peer, edited, earlier, conflict, effectiveDraft, getPeerView,
  }) {
    owner.dispose();
    await run({
      harness, coordinator: peer, edited, conflict, local: conflict.operation, generation: 1, getPeerView,
      assertRetainedDraft: (state) => assert.deepEqual(effectiveDraft(state), earlier),
    });
  } });
}

async function reachDeviceChoiceSuccessor({ harness, coordinator, edited, conflict, local, generation }, attempts) {
  const isDisputedTask = ({ entity, entityId }) => entity === 'task' && entityId === edited.id;
  let choice = conflict;
  let pending = local;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    assert.ok(pending, 'the Device version must be pending before consent');
    const mark = harness.requests.length;
    const replyMark = harness.conflictReplies.length;
    const flight = harness.delayNextRequest(isDisputedTask);
    let replacement;
    let currentAccount;
    let remainingAccount;
    try {
      await coordinator.resolveConflict({
        ...keepBothInput(choice, generation), latestOperationId: pending.operationId, strategy: 'local',
      });
      await eventually(() => flight.request, 'the explicit Device choice must submit a replacement');
      assert.equal(flight.request.expectedUid, recoveryUid);
      assert.equal(flight.request.operations.length, 1);
      [replacement] = flight.request.operations;
      assert.deepEqual([replacement.entity, replacement.entityId, replacement.kind, replacement.baseRevision, replacement.payload],
        ['task', edited.id, 'upsert', choice.serverRecord.revision, pending.payload]);
      assert.notEqual(replacement.operationId, pending.operationId);
      const { firstLiveRevision: _beforeLifetime, ...accountBefore } = accountTask(harness, edited.id);
      assert.deepEqual(accountBefore, choice.serverRecord, 'the replacement is held before the account can accept it');
      const { firstLiveRevision: _currentLifetime, ...peerChange } =
        harness.updateTaskTitleFromOtherDevice(edited.id, 'Account title changed during Device write ' + attempt);
      currentAccount = peerChange;
      assert.ok(currentAccount.revision > replacement.baseRevision);
      remainingAccount = harness.account();
    } finally {
      flight.gate.resolve();
    }

    await eventually(async () => coordinator.getStatus().kind === 'conflict'
      && (await harness.read()).conflicts.some(({ operation }) => operation.operationId === replacement.operationId),
    'the rejected replacement must become an actionable successor conflict');
    assert.deepEqual(harness.writes(mark), [replacement], 'only the explicit replacement reaches the account');
    const replies = harness.conflictReplies.slice(replyMark);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].request.requestId, flight.request.requestId);
    assert.equal(replies[0].status, 409);
    assert.deepEqual(replies[0].body.conflicts, [{
      operationId: replacement.operationId, entityId: edited.id, baseRevision: replacement.baseRevision, serverRecord: currentAccount,
    }]);
    const state = await harness.read();
    assert.deepEqual(state.pending.filter(isDisputedTask), [replacement], 'the previous choice retires the old task chain');
    assert.equal(state.conflicts.length, 1);
    [choice] = state.conflicts;
    assert.deepEqual([choice.operation, choice.serverRecord], [replacement, currentAccount]);
    assert.deepEqual(harness.account(), remainingAccount, 'a refused replacement cannot alter the account');
    pending = replacement;
  }
  return { successor: choice, replacement: pending };
}

async function reloadDeferredDeviceChoice(context, attempts) {
  const { harness, coordinator } = context;
  const { successor, replacement } = await reachDeviceChoiceSuccessor(context, attempts);
  const viewBeforeReload = context.getPeerView?.();
  const mark = harness.requests.length;
  const accountBeforeTodo = harness.account();
  coordinator.dispose();

  let view;
  const reloaded = harness.start(2, recoveryUid, (projection) => { view = projection; });
  await eventually(() => view && reloaded.getStatus().kind === 'conflict', 'reload must present the deferred successor');
  const before = reloaded.getDurableState();
  assert.deepEqual(before.conflicts, [successor]);
  assert.deepEqual(before.pending.filter(({ entityId }) => entityId === replacement.entityId), [replacement]);
  assert.deepEqual(harness.writes(mark), [], 'reload must not submit either version');
  assert.deepEqual(harness.account(), accountBeforeTodo);
  context.assertRetainedDraft?.(before);
  return { successor, replacement, viewBeforeReload, mark, accountBeforeTodo, view, reloaded, before };
}

test('a restored-task Device-choice successor keeps the live Account projection distinct through reload',
  (t) => withRestoredTaskDeviceChoice(t, async (context) => {
    const { successor, replacement, viewBeforeReload, view } = await reloadDeferredDeviceChoice(context, 1);
    const { entityId, payload } = successor.serverRecord;
    assert.equal(replacement.payload.pinned, true);
    assert.notEqual(replacement.payload.title, payload.title);
    assert.ok(viewBeforeReload);
    const projectedTask = (projection) => {
      const row = projection.tasks.find(({ id }) => id === entityId);
      return [row?.title, row?.pinned];
    };
    assert.deepEqual({ immediately: projectedTask(viewBeforeReload), reloaded: projectedTask(view) },
      { immediately: [payload.title, false], reloaded: [payload.title, false] },
      'the Account view must show the new unpinned server task while the pinned Device version remains in the chooser');
  }));

for (const [scenario, fixture, attempts] of [
  ['the linked-task Device-choice successor', withLinkedTaskDeviceChoice, 1],
  ['a repeated linked-task Device-choice successor', withLinkedTaskDeviceChoice, 2],
  ['the restored-task Device-choice successor', withRestoredTaskDeviceChoice, 1],
]) {
  test(scenario + ' survives reload and allows one independent To-do ACK', (t) => fixture(t, async (context) => {
    const { harness, assertRetainedDraft } = context;
    const { successor, replacement, mark, accountBeforeTodo, view, reloaded, before } =
      await reloadDeferredDeviceChoice(context, attempts);

    const independent = toDo('todo-during-device-successor', 'Independent To-do while Device choice is deferred');
    const ackFlight = harness.delayNextAck();
    reloaded.observeLocalSnapshot({ ...view, todos: [...view.todos, independent] }, 'local', { previous: view });
    await eventually(async () => (await harness.read()).pending.some(({ entity, entityId }) =>
      entity === 'todo' && entityId === independent.id), 'the To-do must be durably queued before its ACK');
    const retry = reloaded.retry();
    let todoWrite;
    let ack;
    try {
      await eventually(() => ackFlight.request, 'the independent To-do must reach transport while the successor is deferred');
      assert.equal(ackFlight.request.expectedUid, recoveryUid);
      assert.equal(ackFlight.request.operations.length, 1);
      assert.equal(ackFlight.acknowledgements.length, 1);
      [todoWrite] = ackFlight.request.operations;
      [ack] = ackFlight.acknowledgements;
      assert.deepEqual([todoWrite.entity, todoWrite.entityId, todoWrite.kind, todoWrite.baseRevision, todoWrite.payload],
        ['todo', independent.id, 'upsert', null, independent]);
      assert.deepEqual([ack.operationId, ack.entityId], [todoWrite.operationId, independent.id]);
    } finally {
      ackFlight.gate.resolve();
      await retry;
      const writes = harness.writes(mark);
      t.diagnostic('Independent To-do transport submissions: ' + writes.filter(({ entityId }) => entityId === independent.id).length
        + '; disputed task submissions: ' + writes.filter(({ entityId }) => entityId === replacement.entityId).length + '.');
    }
    await eventually(async () => {
      const state = await harness.read();
      return state.revisions['todo:' + independent.id] === ack.revision
        && !state.pending.some(({ operationId }) => operationId === todoWrite.operationId);
    }, 'the To-do ACK must persist while the task remains in conflict');
    assert.equal(reloaded.getStatus().kind, 'conflict');
    assert.deepEqual(harness.writes(mark), [todoWrite], 'no disputed task replay and no duplicate To-do submission');
    const after = await harness.read();
    assert.deepEqual(after.conflicts, [successor]);
    assert.deepEqual(after.pending, before.pending);
    assertRetainedDraft?.(after);
    const account = harness.account();
    const [todoRow] = account.filter(({ entity, entityId }) => entity === 'todo' && entityId === independent.id);
    assert.deepEqual(todoRow, { entity: 'todo', entityId: independent.id, revision: ack.revision, deleted: false, payload: independent });
    assert.deepEqual(account.filter((row) => row !== todoRow), accountBeforeTodo);
  }));
}

test('the same Device-choice successor allows one Keep Both copy across two tabs', (t) => withLinkedTaskDeviceChoice(t, async (context) => {
  const { harness, coordinator, edited, generation } = context;
  const { successor, replacement } = await reachDeviceChoiceSuccessor(context, 1);
  const staleTab = harness.start(generation);
  await eventually(() => staleTab.getStatus().kind === 'conflict', 'both tabs must hold the same successor before either chooses');
  assert.deepEqual(coordinator.getDurableState().conflicts, [successor]);
  assert.deepEqual(staleTab.getDurableState().conflicts, [successor]);
  assert.deepEqual(staleTab.getDurableState().pending.filter(({ entityId }) => entityId === edited.id), [replacement]);

  const input = keepBothInput(successor, generation);
  const taskConflicts = (state) => state.conflicts.filter(({ operation }) => operation.entityId === edited.id);
  const accountBeforeChoice = harness.account();
  const { copy, copiedRow } = await confirmOneRestoredTaskCopy(harness, coordinator, input, replacement.payload, taskConflicts);
  const mark = harness.requests.length;
  const accountAfterFirstChoice = harness.account();
  const savedAfterFirstChoice = await harness.read();
  const saves = harness.durableWrites();
  assert.deepEqual(staleTab.getDurableState().conflicts, [successor], 'the second tab must still offer the same successor');

  const [stale] = await Promise.allSettled([staleTab.resolveConflict(input)]);
  await eventually(() => ['idle', 'conflict'].includes(staleTab.getStatus().kind),
    'the second choice must finish any started sync');
  const accountAfterStaleChoice = harness.account();
  assert.deepEqual({
    staleResult: stale.status,
    staleCode: stale.reason?.code ?? null,
    staleSubmissions: harness.writes(mark).length,
    staleDurableWrites: harness.durableWrites() - saves,
    copies: accountAfterStaleChoice.filter(({ entity, entityId }) =>
      entity === 'task' && !accountBeforeChoice.some((row) => row.entityId === entityId)).length,
  }, { staleResult: 'rejected', staleCode: 'CONFLICT', staleSubmissions: 0, staleDurableWrites: 0, copies: 1 },
  'only the first confirmation may write to the account or shared storage');
  assert.deepEqual(await harness.read(), savedAfterFirstChoice);
  assert.deepEqual(accountAfterStaleChoice, accountAfterFirstChoice);
  assert.deepEqual(accountTask(harness, edited.id), successor.serverRecord);
  assert.deepEqual(accountTask(harness, copy.entityId), copiedRow);
}));

for (const { name, movesToDestination } of [
  { name: 'a peer title-only edit preserves the newer account placement after workspace recovery', movesToDestination: false },
  { name: 'a stale peer move to the previously confirmed list requires a choice against a newer account move', movesToDestination: true },
]) {
  test(name, async (t) => {
    const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
    const first = harness.start(1);
    const scenario = recoveryCases[2];
    const original = await expireOfflineRecord(harness, first, scenario);
    const [edited] = harness.linked;
    const accountList = { id: 'newer-account-list', label: 'Newer account list' };
    const retained = await harness.read();
    first.observeLocalSnapshot({
      ...retained.snapshot, workspaceEntries: [...retained.snapshot.workspaceEntries, accountList],
    }, 'local');
    await eventually(() => first.getStatus().kind === 'conflict'
      && harness.account().some((row) => row.entity === 'workspace' && row.entityId === accountList.id),
    'the newer destination must already be a live account list');

    let peerView;
    const peer = harness.start(2, recoveryUid, (projection) => { peerView = projection; });
    await eventually(() => peerView && peer.getStatus().kind === 'conflict', 'the peer must see the original historical workspace');
    const stale = peer.getDurableState();
    const visible = peerView.tasks.find((row) => row.id === edited.id);
    assert.deepEqual([visible?.title, visible?.workspace], [edited.title, expiredWorkspace.id]);
    assert.ok(peerView.workspaceEntries.some((row) => row.id === destination.id), 'the confirmed destination is available for the later peer move');

    await resolveExpired(first, {
      operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: scenario.payload,
      destinationWorkspaceId: destination.id, expectedLinkedTasks: harness.linked.map((payload) => ({ id: payload.id, payload })),
    });
    await eventually(async () => {
      const state = await harness.read();
      return first.getStatus().kind === 'idle' && state.pending.length === 0 && state.conflicts.length === 0;
    }, 'the historical move must settle before the independent account move');
    const moved = accountTask(harness, edited.id);
    assert.deepEqual(moved?.payload, { ...edited, workspace: destination.id });

    const newer = harness.updateTaskFromOtherDevice(edited.id, { workspace: accountList.id });
    assert.ok(newer.revision > moved.revision);
    await first.retry();
    await eventually(() => {
      const imported = first.getDurableState();
      return first.getStatus().kind === 'idle' && imported.revisions['task:' + edited.id] === newer.revision
        && snapshotTask(imported, edited.id)?.workspace === accountList.id;
    }, 'the first tab must import the independent account move before the stale peer edits');
    assert.deepEqual(peer.getDurableState().snapshot, stale.snapshot, 'the peer still edits from its original snapshot');
    assert.equal(peerView.tasks.find((row) => row.id === edited.id)?.workspace, expiredWorkspace.id);

    const beforeChoice = harness.account();
    const title = 'Title edited without moving the task';
    const change = movesToDestination ? { workspace: destination.id } : { title };
    const mark = harness.requests.length;
    peer.observeLocalSnapshot({
      ...peerView, tasks: peerView.tasks.map((row) => row.id === edited.id ? { ...row, ...change } : row),
    }, 'local');
    await peer.retry();
    await eventually(async () => {
      const state = await harness.read();
      return (peer.getStatus().kind === 'conflict' && state.conflicts.some((entry) => entry.operation.entityId === edited.id))
        || (peer.getStatus().kind === 'idle' && state.pending.length === 0);
    }, 'the peer edit must settle or become an actionable conflict for this task');

    const state = await harness.read();
    if (movesToDestination) {
      const writes = harness.writes(mark).filter((op) => op.entity === 'task' && op.entityId === edited.id);
      const delivered = writes.map((op) => op.payload?.workspace).join(', ') || 'none';
      assert.equal(peer.getStatus().kind, 'conflict',
        'the explicit peer move requires a version choice against the newer account move. Submitted lists were ' + delivered);
      assert.deepEqual(harness.account(), beforeChoice, 'both account lists and the current task version must survive until a choice');
      assert.equal(state.conflicts.length, 1);
      const [conflict] = state.conflicts;
      assert.deepEqual([conflict.operation.entity, conflict.operation.entityId], ['task', edited.id]);
      assert.deepEqual(conflict.serverRecord, newer, 'the account choice offers the task on the newer list');
      const local = state.pending.find((op) => op.entity === 'task' && op.entityId === edited.id
        && op.kind === 'upsert' && op.payload?.workspace === destination.id);
      assert.ok(local, 'the device choice retains the deliberate move to the previously confirmed list');

      await peer.resolveConflict({
        operationId: conflict.operation.operationId, latestOperationId: local.operationId, strategy: 'local',
        uid: recoveryUid, generation: 2, serverRevision: newer.revision, entity: 'task', entityId: edited.id,
      });
      await eventually(async () => {
        const resolved = await harness.read();
        return peer.getStatus().kind === 'idle' && resolved.pending.length === 0 && resolved.conflicts.length === 0;
      }, 'the explicit device placement choice must settle');
      assert.deepEqual(accountTask(harness, edited.id)?.payload, { ...newer.payload, workspace: destination.id });
    } else {
      assert.equal(peer.getStatus().kind, 'idle', 'a title-only edit can sync without a placement choice');
      assert.deepEqual(state.conflicts, []);
      assert.deepEqual(accountTask(harness, edited.id)?.payload, { ...newer.payload, title },
        'the account receives the title while keeping its newer placement');
    }

    const isEditedTask = (row) => row.entity === 'task' && row.entityId === edited.id;
    assert.deepEqual(harness.account().filter((row) => !isEditedTask(row)), beforeChoice.filter((row) => !isEditedTask(row)),
      'the peer edit leaves both live lists and all other account rows intact');
  });
}

function confirmHeldWorkspace(coordinator, original, state, generation = 1) {
  const choice = expiredRecordChoice(state, original);
  assert.equal(choice?.entity, 'workspace', 'the retained view must offer a workspace recovery choice');
  assert.ok(choice.destinations.some((row) => row.id === destination.id), 'the intended account list must be offered');
  assert.deepEqual(choice.linkedTasks.map((row) => row.id).sort(),
    state.snapshot.tasks.filter((row) => row.workspace === expiredWorkspace.id).map((row) => row.id).sort(),
    'confirmation must explicitly name linked tasks from the retained view');
  return resolveExpired(coordinator, {
    operationId: original.operationId, uid: recoveryUid, generation, expectedPayload: choice.payload,
    destinationWorkspaceId: destination.id, expectedLinkedTasks: choice.linkedTasks,
  });
}

function heldTaskEdit(state, id, title) {
  return state.pending.find((op) => op.entity === 'task' && op.entityId === id
    && op.kind === 'upsert' && op.payload?.title === title);
}

test('an original ACK delayed across a peer clean pull cannot authorize an overwrite', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  const first = harness.start(1);
  await eventually(() => first.getStatus().kind === 'idle', 'the first tab must import the account');
  const peer = harness.start(2);
  await eventually(() => peer.getStatus().kind === 'idle', 'the peer must import the account before the delayed ACK');
  const [edited] = harness.linked;
  const title = 'Original device title with an ACK still in flight';
  const firstView = first.getDurableState().snapshot;
  const ack = harness.delayNextAck();
  first.observeLocalSnapshot({
    ...firstView, tasks: firstView.tasks.map((row) => row.id === edited.id ? { ...row, title } : row),
  }, 'local');
  await eventually(() => ack.request, 'the original edit must reach the server and withhold its ACK');
  const [firstEdit] = ack.request.operations;
  assert.deepEqual(firstEdit?.payload, { ...edited, title });
  assert.equal(ack.acknowledgements.length, 1);
  assert.equal(ack.acknowledgements[0].operationId, firstEdit.operationId);
  const committed = accountTask(harness, edited.id);
  assert.equal(committed.revision, ack.acknowledgements[0].revision);
  let newer;
  const original = await expireOfflineRecord(harness, peer, recoveryCases[2], {
    whileOffline() { newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'Newer title after the original commit'); },
  });
  const pulled = await harness.read();
  assert.ok(newer.revision > committed.revision);
  assert.equal(pulled.revisions['task:' + edited.id], newer.revision, 'the peer must durably import the revision newer than the delayed ACK');
  assert.equal(heldTaskEdit(pulled, edited.id, title)?.operationId, firstEdit.operationId,
    'the peer must hold the operation whose original ACK is still in flight');
  assert.equal(snapshotTask(pulled, edited.id)?.title, title);

  const savesBeforeAck = harness.durableWrites();
  ack.gate.resolve();
  await eventually(() => harness.durableWrites() > savesBeforeAck,
    'the original ACK must reach the actual shared storage write after the peer pull');
  const merged = await harness.read();
  assert.equal(merged.revisions['task:' + edited.id], newer.revision, 'the delayed ACK must not replace the newer account revision');
  assert.deepEqual(accountTask(harness, edited.id), newer);
  assert.equal(snapshotTask(merged, edited.id)?.title, title, 'the pending device version must survive the locked write');

  await peer.retry();
  const current = await harness.read();
  await confirmHeldWorkspace(peer, original, current, 2);
  await eventually(async () => {
    const state = await harness.read();
    return state.conflicts.some((entry) => entry.operation.entityId === edited.id)
      || (peer.getStatus().kind === 'idle' && state.pending.length === 0);
  }, 'workspace confirmation must settle or present the account and device revisions for an explicit choice');
  assert.deepEqual(accountTask(harness, edited.id), newer, 'workspace consent cannot restore the original ACKed title over the newer account edit');
  const after = await harness.read();
  const conflict = after.conflicts.find((entry) => entry.operation.entityId === edited.id);
  assert.deepEqual(conflict?.serverRecord, newer);
  assert.deepEqual((heldTaskEdit(after, edited.id, title) ?? conflict.operation).payload,
    { ...edited, title, workspace: destination.id }, 'the distinct device version remains available on the confirmed list');
});

test('a second held edit after a clean pull still requires a choice against the account title', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  const coordinator = harness.start(1);
  const [edited, other] = harness.linked;
  let newer;
  const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], {
    editLinkedTask: true,
    whileOffline() {
      newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'Account title while the device was offline');
    },
  });
  const pulled = await harness.read();
  const firstEdit = heldTaskEdit(pulled, edited.id, 'Edited linked task offline');
  assert.ok(firstEdit, 'the clean pull retained the first device edit');
  assert.ok(newer.revision > firstEdit.baseRevision, 'the newer account revision differs from the first edit base');
  assert.equal(pulled.revisions['task:' + edited.id], newer.revision, 'the device already imported the newer revision before editing again');
  const accountBefore = harness.account();
  const mark = harness.requests.length;

  harness.setOnline(false);
  const title = 'Second offline title, written after the clean pull';
  coordinator.observeLocalSnapshot({
    ...pulled.snapshot, tasks: pulled.snapshot.tasks.map((row) => row.id === edited.id ? { ...row, title } : row),
  }, 'local');
  await eventually(async () => heldTaskEdit(await harness.read(), edited.id, title)
    && heldTaskEdit(coordinator.getDurableState(), edited.id, title), 'the second edit must be durable and current before confirmation');
  const revised = await harness.read();
  assert.equal(snapshotTask(revised, edited.id)?.title, title);
  assert.deepEqual(harness.writes(mark), [], 'the held edits may not be sent before confirming the list');
  assert.deepEqual(harness.account(), accountBefore);

  harness.setOnline(true);
  await confirmHeldWorkspace(coordinator, original, revised);
  await eventually(async () => {
    const state = await harness.read();
    return state.conflicts.some((entry) => entry.operation.entityId === edited.id)
      || (coordinator.getStatus().kind === 'idle' && state.pending.length === 0);
  }, 'confirmation must settle or present a version choice');
  assert.deepEqual(accountTask(harness, edited.id), newer, 'workspace consent alone cannot commit the second offline title');
  const state = await harness.read();
  const conflicts = state.conflicts.filter((entry) => entry.operation.entity === 'task' && entry.operation.entityId === edited.id);
  assert.equal(conflicts.length, 1, 'the two distinct titles must be offered as a single choice');
  const [conflict] = conflicts;
  assert.deepEqual(conflict.serverRecord, newer);
  const local = heldTaskEdit(state, edited.id, title);
  assert.deepEqual((local ?? conflict.operation).payload, { ...edited, title, workspace: destination.id },
    'the available device version includes the last offline edit and confirmed destination');

  await coordinator.resolveConflict({
    operationId: conflict.operation.operationId, latestOperationId: local?.operationId, uid: recoveryUid, generation: 1,
    serverRevision: newer.revision, entity: 'task', entityId: edited.id, strategy: 'local',
  });
  await eventually(async () => {
    const resolved = await harness.read();
    return coordinator.getStatus().kind === 'idle' && resolved.conflicts.length === 0 && resolved.pending.length === 0;
  }, 'the explicit version choice and the independent placement must settle');
  assert.deepEqual(accountTask(harness, edited.id)?.payload, { ...edited, title, workspace: destination.id });
  assert.deepEqual(accountTask(harness, other.id)?.payload, { ...other, workspace: destination.id });
  const unaffected = (row) => row.entity !== 'task' || ![edited.id, other.id].includes(row.entityId);
  assert.deepEqual(harness.account().filter(unaffected), accountBefore.filter(unaffected));
});

for (const purged of [false, true]) {
  test(purged ? 'workspace confirmation cannot revive a task create after its history was purged'
    : 'workspace confirmation cannot replace a live account task with a same-ID local create', async (t) => {
    const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
    const coordinator = harness.start(1);
    const created = wireTask('held-create', 'Local task with an independent identity history', expiredWorkspace.id);
    const accountPayload = wireTask(created.id, 'Account task with the same ID', destination.id);
    let accountRow;
    const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], {
      additionalLinkedTaskIds: [created.id],
      async whileOffline(offline) {
        if (!purged) harness.advanceClock();
        coordinator.observeLocalSnapshot({ ...offline.snapshot, tasks: [...offline.snapshot.tasks, created] }, 'local');
        await eventually(async () => heldTaskEdit(await harness.read(), created.id, created.title),
          'the same-ID create must be authored while there is still no account task at that ID');
        const pending = heldTaskEdit(await harness.read(), created.id, created.title);
        assert.equal(pending.baseRevision, null, 'the held task began as a create, independent of the account task');
        assert.equal(pending.occurredAt, purged ? retainedAt : resumedAt);
        assert.equal(accountTask(harness, created.id), undefined);

        accountRow = harness.createTaskFromOtherDevice(accountPayload);
        assert.deepEqual(accountTask(harness, created.id), accountRow);
        if (purged) {
          harness.deleteTaskFromOtherDevice(created.id);
          harness.purgeTaskFromAccount(created.id);
        }
      },
    });
    const pulled = await harness.read();
    assert.deepEqual(snapshotTask(pulled, created.id), { ...created, reminders: [] },
      'the linked create must remain available locally after the full pull');
    assert.equal(pulled.revisions['task:' + created.id], purged ? undefined : accountRow.revision,
      'the full pull must see the actual account state at the held task ID');
    const [control] = harness.linked;
    const accountBefore = harness.account();
    const mark = harness.requests.length;
    await confirmHeldWorkspace(coordinator, original, pulled);
    await eventually(async () => {
      const state = await harness.read();
      return state.conflicts.some((entry) => entry.operation.entityId === created.id)
        || (['idle', 'conflict'].includes(coordinator.getStatus().kind) && accountTask(harness, control.id)?.payload.workspace === destination.id);
    }, 'the confirmation must reach the account or expose the same-ID conflict');

    const state = await harness.read();
    assert.deepEqual(accountTask(harness, created.id), purged ? undefined : accountRow,
      purged ? 'workspace consent cannot republish a create from before the history cutoff'
        : 'workspace consent cannot overwrite the independent account task before a version choice');
    if (purged) {
      assert.ok(containsRetainedValue(state, (row) => row.id === created.id && row.title === created.title),
        'the device keeps the original task for a separate explicit recovery decision');
    } else {
      const conflict = state.conflicts.find((entry) => entry.operation.entity === 'task' && entry.operation.entityId === created.id);
      assert.ok(conflict, 'the account task and local create require a version choice');
      assert.deepEqual(conflict.serverRecord, accountRow);
      const local = heldTaskEdit(state, created.id, created.title);
      assert.deepEqual((local ?? conflict.operation).payload,
        { ...created, workspace: destination.id }, 'the conflicting create remains available at the chosen destination');
      await coordinator.resolveConflict({
        operationId: conflict.operation.operationId, latestOperationId: local?.operationId, uid: recoveryUid, generation: 1,
        serverRevision: accountRow.revision, entity: 'task', entityId: created.id, strategy: 'local',
      });
      await eventually(() => coordinator.getStatus().kind === 'idle'
        && accountTask(harness, control.id)?.payload.workspace === destination.id, 'the placement must settle after the explicit choice');
      assert.deepEqual(accountTask(harness, created.id)?.payload, { ...created, workspace: destination.id });
    }
    const sent = harness.writes(mark);
    assert.ok(sent.some((op) => op.entity === 'task' && op.entityId === control.id && op.payload?.workspace === destination.id),
      'the transport must observe an independent eligible placement');
    const linkedIds = new Set([...harness.linked, created].map((row) => row.id));
    assert.ok(sent.every((op) => op.entity === 'task' && op.kind === 'upsert' && linkedIds.has(op.entityId)),
      'confirmation and choice may only submit linked task upserts');
    const unaffected = (row) => row.entity !== 'task' || !linkedIds.has(row.entityId);
    assert.deepEqual(harness.account().filter(unaffected), accountBefore.filter(unaffected));
  });
}

for (const createdLocally of [false, true]) {
  test(createdLocally ? 'workspace confirmation cannot send a held local create removed before consent'
    : 'workspace confirmation cannot send a held edit to a task deleted locally before consent', async (t) => {
    const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
    const coordinator = harness.start(1);
    const [edited] = harness.linked;
    const removed = createdLocally
      ? wireTask('removed-held-create', 'Recent local task deleted before consent', expiredWorkspace.id)
      : { ...edited, title: 'Edited linked task offline' };
    const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], { editLinkedTask: !createdLocally });
    const accountBefore = harness.account();
    const persistedTask = accountTask(harness, removed.id);
    harness.setOnline(false);
    if (createdLocally) {
      const state = await harness.read();
      assert.equal(persistedTask, undefined, 'the recent local task has never existed in the account');
      coordinator.observeLocalSnapshot({ ...state.snapshot, tasks: [...state.snapshot.tasks, removed] }, 'local');
      await eventually(async () => heldTaskEdit(await harness.read(), removed.id, removed.title),
        'the recent create must be persisted in the held workspace before removal');
    } else {
      assert.deepEqual(persistedTask?.payload, edited, 'the account still has the task from before the held device edit');
    }
    const held = await harness.read();
    const upsert = heldTaskEdit(held, removed.id, removed.title);
    assert.deepEqual(upsert?.payload, removed, 'the obsolete upsert was durably held before the user deleted it');
    assert.equal(upsert.baseRevision, persistedTask?.revision ?? null);
    if (createdLocally) assert.equal(upsert.occurredAt, resumedAt, 'ordinary retention does not block the recent create');

    const mark = harness.requests.length;
    coordinator.observeLocalSnapshot({ ...held.snapshot, tasks: held.snapshot.tasks.filter((row) => row.id !== removed.id) }, 'local');
    await eventually(async () => !snapshotTask(await harness.read(), removed.id), 'the deletion must remove the task from the retained projection');
    const deleted = await harness.read();
    const deleteOp = deleted.pending.find((op) => op.entity === 'task' && op.entityId === removed.id && op.kind === 'delete');
    if (createdLocally) {
      assert.equal(deleteOp, undefined, 'a never-acknowledged create has no server revision to delete');
      const deferred = deleted.deferredDeletes?.find((entry) => entry.entity === 'task' && entry.entityId === removed.id);
      if (deferred) {
        assert.deepEqual(deferred, { entity: 'task', entityId: removed.id, creationOperationId: upsert.operationId, occurredAt: resumedAt });
      } else {
        assert.ok(!deleted.pending.some((op) => op.operationId === upsert.operationId),
          'dropping the deferred delete is safe only if the obsolete create is cancelled as well');
      }
    } else {
      assert.ok(deleteOp, 'the previously confirmed task must have a durable delete');
      assert.equal(deleteOp.baseRevision, persistedTask.revision, 'the delete is based on the confirmed task revision');
      assert.equal(deleteOp.occurredAt, resumedAt);
    }
    const remaining = harness.linked.filter((row) => row.id !== removed.id);
    assert.ok(remaining.length > 0);
    const choice = expiredRecordChoice(deleted, original);
    assert.deepEqual(choice?.linkedTasks.map((row) => row.id).sort(), remaining.map((row) => row.id).sort(),
      'the current confirmation includes every remaining task and excludes the local deletion');
    assert.deepEqual(harness.account(), accountBefore, 'the account is unchanged before consent');

    harness.setOnline(true);
    await confirmHeldWorkspace(coordinator, original, deleted);
    await eventually(async () => {
      const state = await harness.read();
      return remaining.every((row) => accountTask(harness, row.id)?.payload.workspace === destination.id
        && !state.pending.some((op) => op.entity === 'task' && op.entityId === row.id));
    }, 'confirmation must move and acknowledge the remaining linked tasks');
    const writes = harness.writes(mark);
    const removedWrites = writes.filter((op) => op.entity === 'task' && op.entityId === removed.id);
    for (const row of remaining) {
      const placement = writes.find((op) => op.entity === 'task' && op.entityId === row.id);
      assert.deepEqual(placement?.payload, { ...row, workspace: destination.id });
      assert.deepEqual(accountTask(harness, row.id)?.payload, placement.payload);
    }
    assert.deepEqual(removedWrites.filter((op) => op.kind === 'upsert').map((op) => op.payload), [],
      'the transport cannot observe an obsolete upsert for the locally deleted task');
    if (createdLocally) {
      assert.deepEqual(removedWrites, [], 'an unacknowledged create cannot authorize an account delete');
    } else {
      await eventually(async () => (await harness.read()).projectionAcknowledgements?.some((entry) => entry.operationId === deleteOp.operationId),
        'the original deletion must be durably acknowledged');
      assert.deepEqual(harness.writes(mark).filter((op) => op.entity === 'task' && op.entityId === removed.id), [deleteOp],
        'the wire delete preserves the original deletion identity, timestamp and revision');
      const state = await harness.read();
      const proof = state.projectionAcknowledgements.find((entry) => entry.operationId === deleteOp.operationId);
      assert.deepEqual([proof.entity, proof.entityId, proof.kind, proof.revision],
        ['task', removed.id, 'delete', state.revisions['task:' + removed.id]]);
      assert.ok(proof.revision > deleteOp.baseRevision);
    }
    assert.equal(accountTask(harness, removed.id), undefined);
    assert.equal(snapshotTask(await harness.read(), removed.id), undefined, 'the removed task stays absent on the device');
    const affectedIds = new Set([...remaining.map((row) => row.id), removed.id]);
    const unaffected = (row) => row.entity !== 'task' || !affectedIds.has(row.entityId);
    assert.deepEqual(harness.account().filter(unaffected), accountBefore.filter(unaffected));
    assert.ok(harness.writes(mark).every((op) => op.entity === 'task' && affectedIds.has(op.entityId)),
      'confirmation cannot create a workspace or write any unrelated record');
  });
}

for (const restored of [false, true]) {
  test(restored ? 'workspace consent cannot apply an offline edit to a restored task lifetime'
    : 'workspace consent cannot send an offline edit to a deleted account task', async (t) => {
    const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
    const coordinator = harness.start(1);
    const [edited, other] = harness.linked;
    const title = 'Edited linked task offline';
    let beforeDelete;
    let tombstone;
    let accountRow;
    const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], {
      editLinkedTask: true,
      deletedLinkedTaskId: restored ? undefined : edited.id,
      whileOffline(state) {
        beforeDelete = heldTaskEdit(state, edited.id, title);
        assert.equal(beforeDelete?.baseRevision, accountTask(harness, edited.id).revision,
          'the device edit must already be pending on the original lifetime');
        tombstone = harness.deleteTaskFromOtherDevice(edited.id);
        assert.ok(tombstone.revision > beforeDelete.baseRevision);
        accountRow = restored ? harness.restoreTaskFromOtherDevice({
          ...edited, title: 'Same ID restored on another device', workspace: destination.id,
        }) : tombstone;
      },
    });
    const state = await harness.read();
    assert.equal(state.revisions['task:' + edited.id], accountRow.revision, 'the full pull must observe the new account revision');
    assert.ok(coordinator.isTaskRevisionSuperseded(recoveryUid, edited.id, beforeDelete.baseRevision),
      'the coordinator must recognize the original edit’s revision as obsolete');
    if (restored) {
      assert.ok(accountRow.firstLiveRevision > tombstone.revision);
    }
    const retainsObsoleteEdit = (row) => row.id === edited.id && row.title === title && row.workspace === expiredWorkspace.id;
    assert.ok(containsRetainedValue(state, retainsObsoleteEdit), 'the offline edit must survive the lifetime-changing pull');

    const mark = harness.requests.length;
    const accountBefore = harness.account();
    const choice = expiredRecordChoice(state, original);
    assert.equal(choice?.entity, 'workspace', 'the current chooser must still offer workspace recovery');
    assert.ok(choice.destinations.some((row) => row.id === destination.id));
    assert.deepEqual(choice.linkedTasks.find((row) => row.id === other.id)?.payload, other,
      'the current workspace choice must offer the independent eligible task');
    await assert.doesNotReject(() => resolveExpired(coordinator, {
      operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: choice.payload,
      destinationWorkspaceId: destination.id, expectedLinkedTasks: [{ id: other.id, payload: other }],
    }), 'the obsolete lifetime cannot make the current safe-only confirmation stale');
    await eventually(async () => {
      const settled = await harness.read();
      return accountTask(harness, other.id)?.payload.workspace === destination.id
        && !settled.pending.some((op) => op.entity === 'task' && op.entityId === other.id);
    }, 'the explicitly confirmed eligible task must be durably acknowledged on the destination list');
    assert.deepEqual(accountTask(harness, edited.id), accountRow, 'confirmation cannot modify the deleted or restored account task');
    const writes = harness.writes(mark);
    assert.equal(writes.length, 1, 'the observed transport receives only the eligible placement');
    assert.deepEqual([writes[0].entity, writes[0].entityId, writes[0].kind, writes[0].payload],
      ['task', other.id, 'upsert', { ...other, workspace: destination.id }]);
    assert.ok(containsRetainedValue(await harness.read(), retainsObsoleteEdit),
      'the obsolete offline edit stays on the device after the safe task moves');
    const unaffected = (row) => row.entity !== 'task' || row.entityId !== other.id;
    assert.deepEqual(harness.account().filter(unaffected), accountBefore.filter(unaffected));
  });
}

test('a detached workspace delete allows explicit unrelated guest transfer and preserves the live peer update', async (t) => {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  let view;
  const coordinator = harness.start(1, recoveryUid, (projection) => { view = projection; });
  const [edited, eligible] = harness.linked;
  const draft = { ...edited, title: 'Edited linked task offline' };
  let restored;
  const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], {
    editLinkedTask: true,
    whileOffline() {
      harness.deleteTaskFromOtherDevice(edited.id);
      restored = harness.restoreTaskFromOtherDevice({ ...edited, title: 'Restored on another device', workspace: destination.id });
    },
  });
  const held = await harness.read();
  const upsert = heldTaskEdit(held, edited.id, draft.title);
  assert.deepEqual(upsert?.payload, draft);
  assert.ok(upsert.baseRevision < restored.firstLiveRevision);
  assert.equal(view.tasks.find(({ id }) => id === edited.id)?.title, draft.title, 'the user is deleting the old Device draft');
  const beforeDelete = harness.requests.length;
  coordinator.observeLocalSnapshot({ ...view, tasks: view.tasks.filter(({ id }) => id !== edited.id) }, 'local', { previous: view });
  const findDelete = (state) => state.pending.find((operation) => operation.entity === 'task' && operation.entityId === edited.id && operation.kind === 'delete');
  await eventually(async () => findDelete(await harness.read()), 'the Device deletion must enter the real durable outbox');
  const deleted = await harness.read();
  const deleteOp = findDelete(deleted);
  assert.equal(deleteOp.baseRevision, upsert.baseRevision, 'the deletion belongs to the superseded lifetime');
  const guest = snapshot([task('unrelated-guest', 'Unrelated guest task')]);
  const consent = { uid: recoveryUid, generation: 1, transferId: 'unrelated-guest-consent', initialOnly: true };
  await assert.rejects(coordinator.transferGuestSnapshot(guest, consent), { code: 'RESYNC_REQUIRED' },
    'account-side recovery still holds the transfer before workspace consent');
  assert.deepEqual(harness.writes(beforeDelete), [], 'the old Device edit and deletion must stay off the wire');

  const choice = expiredRecordChoice(deleted, original);
  assert.deepEqual(choice?.linkedTasks, [{ id: eligible.id, payload: eligible }]);
  assert.deepEqual(choice.retainedTasks, [{ id: edited.id, payload: draft }]);
  await confirmHeldWorkspace(coordinator, original, deleted);
  await eventually(async () => coordinator.getStatus().kind === 'idle'
    && (await harness.read()).pending.length === 1, 'only the device-local deletion may remain after recovery and placement ACK');
  const detached = await harness.read();
  assert.deepEqual(detached.pending, [deleteOp]);
  assert.deepEqual(detached.detachedWorkspaceTaskOperationIds, [deleteOp.operationId]);
  assert.ok(detached.blockedOperationIds.includes(deleteOp.operationId));
  assert.deepEqual(accountTask(harness, edited.id), restored);
  assert.equal(view.tasks.find(({ id }) => id === edited.id)?.title, restored.payload.title);
  assert.equal(harness.writes(beforeDelete).some(({ operationId }) => operationId === deleteOp.operationId), false);

  const beforeTransfer = harness.requests.length;
  await assert.rejects(coordinator.transferGuestSnapshot(guest, { ...consent, uid: harness.otherUid }), { code: 'RESYNC_REQUIRED' });
  await assert.rejects(coordinator.transferGuestSnapshot(guest, { ...consent, generation: 2 }), { code: 'RESYNC_REQUIRED' });
  await assert.rejects(coordinator.transferGuestSnapshot(snapshot([task(edited.id, 'Overlapping guest task')]),
    { ...consent, transferId: 'overlapping-guest-consent' }), { code: 'RESYNC_REQUIRED' }, 'a guest record sharing the retained deletion key still requires a decision');
  assert.equal(harness.requests.length, beforeTransfer, 'a stale actor or overlapping record must never reach the transport');
  assert.equal(accountTask(harness, 'unrelated-guest'), undefined, 'the guest task has no account copy before valid consent');
  const peerChange = harness.updateTaskTitleFromOtherDevice(edited.id, 'New peer title during guest transfer');
  const flight = harness.delayNextAck();
  const transfer = assert.doesNotReject(() => coordinator.transferGuestSnapshot(guest, consent),
    'the detached Device tombstone must not block valid consent for an unrelated guest task');
  await Promise.all([
    transfer,
    (async () => {
      await eventually(() => flight.request, 'the real transfer must reach the synthetic server');
      try {
        assert.deepEqual(flight.changes, [{ entity: 'task', entityId: edited.id, deleted: false,
          revision: peerChange.revision, payload: peerChange.payload }], 'the peer change is in the guest ACK itself');
      } finally {
        flight.gate.resolve();
      }
    })(),
  ]);
  const attempts = harness.requests.slice(beforeTransfer);
  const transfers = attempts.filter(({ transferId }) => transferId);
  assert.equal(transfers.length, 1, 'one explicitly consented transfer batch was delivered');
  assert.equal(transfers[0].expectedUid, recoveryUid);
  const [moved] = transfers[0].operations;
  assert.deepEqual(harness.writes(beforeTransfer), [moved], 'no recovery deletion or other account edit reaches the wire');
  const uploaded = accountTask(harness, 'unrelated-guest');
  assert.deepEqual([moved.entity, moved.kind, moved.entityId, moved.baseRevision, moved.payload],
    ['task', 'upsert', 'unrelated-guest', null, uploaded?.payload]);
  assert.equal(uploaded.payload.title, guest.tasks[0].title);
  const settled = await harness.read();
  assert.deepEqual(settled.pending, detached.pending);
  assert.deepEqual(settled.detachedWorkspaceTaskOperationIds, detached.detachedWorkspaceTaskOperationIds);
  assert.deepEqual(settled.blockedOperationIds, detached.blockedOperationIds);
  assert.ok(settled.completedTransferIds?.includes(consent.transferId), 'the server ACK completes the same durable consent');
  assert.deepEqual(harness.account(harness.otherUid), [], 'the other account receives nothing');
  assert.equal(Number(settled.cursor), uploaded.revision, 'the transfer ACK advanced the durable cursor');
  assert.equal(settled.revisions['task:' + edited.id], peerChange.revision);
  assert.equal(settled.snapshot.tasks.find(({ id }) => id === edited.id)?.title, peerChange.payload.title);
  assert.equal(view.tasks.find(({ id }) => id === edited.id)?.title, peerChange.payload.title,
    'advancing the cursor must project the peer update to the live Account task');
});

for (const [name, moveBeforeConfirmation, pinFromStalePeer] of [
  ['workspace recovery keeps an obsolete device edit through a newer pull and reload, including any available pin', false],
  ['workspace recovery retains the latest held edit to a valid list through a newer pull and reload', true],
  ['workspace recovery preserves an obsolete pin from a stale coordinator and rejects its Copy through pull and reload', false, true],
]) {
  test(name, async (t) => {
    const alternate = { id: 'alternate-live-list', label: 'Alternate live list' };
    const harness = recoveryHarness(t, { withLinks: true, revisionAware: true, additionalWorkspaces: [alternate] });
    let view;
    const coordinator = harness.start(1, recoveryUid, (projection) => { view = projection; });
    const [edited, eligible] = harness.linked;
    const earlier = { ...edited, title: 'Edited linked task offline' };
    let restored;
    const original = await expireOfflineRecord(harness, coordinator, recoveryCases[2], {
      editLinkedTask: true,
      whileOffline(state) {
        const prior = accountTask(harness, edited.id);
        assert.deepEqual(heldTaskEdit(state, edited.id, earlier.title)?.payload, earlier);
        assert.equal(heldTaskEdit(state, edited.id, earlier.title).baseRevision, prior.revision);
        harness.deleteTaskFromOtherDevice(edited.id);
        restored = harness.restoreTaskFromOtherDevice({
          ...edited, title: 'Restored account version', workspace: destination.id, pinned: false,
        });
      },
    });

    const held = await harness.read();
    const earlierOp = heldTaskEdit(held, edited.id, earlier.title);
    assert.deepEqual(earlierOp?.payload, earlier);
    assert.equal(held.revisions['task:' + edited.id], restored.revision);
    assert.ok(coordinator.isTaskRevisionSuperseded(recoveryUid, edited.id, earlierOp.baseRevision));
    let peer;
    let peerView;
    if (pinFromStalePeer) {
      peer = harness.start(1, recoveryUid, (projection) => { peerView = projection; });
      await eventually(() => peer.getStatus().kind === 'conflict'
        && peerView?.tasks.some((row) => row.id === edited.id && row.title === earlier.title),
      'the second coordinator must render the obsolete edit before the first coordinator confirms');
    }
    const beforeConfirmation = harness.requests.length;
    let latest = earlier;
    if (moveBeforeConfirmation) {
      const list = harness.account().find((row) => row.entity === 'workspace' && row.entityId === alternate.id);
      assert.deepEqual(list?.payload, alternate, 'the second edit deliberately moves to an existing account list');
      latest = { ...earlier, title: 'Latest held edit on a valid list', workspace: alternate.id };
      coordinator.observeLocalSnapshot({
        ...held.snapshot, tasks: held.snapshot.tasks.map((row) => row.id === edited.id ? { ...row, ...latest } : row),
      }, 'local');
      await eventually(async () => heldTaskEdit(await harness.read(), edited.id, latest.title),
        'the later edit must enter durable recovery before confirming the other task');
      const revised = await harness.read();
      const latestOp = heldTaskEdit(revised, edited.id, latest.title);
      assert.deepEqual(latestOp.payload, latest);
      assert.notEqual(latestOp.operationId, earlierOp.operationId);
      assert.equal(heldTaskEdit(revised, edited.id, earlier.title)?.operationId, earlierOp.operationId,
        'the later edit follows the earlier expired-list upsert');
    }
    assert.deepEqual(harness.writes(beforeConfirmation), [], 'held edits must stay off the wire before consent');
    assert.deepEqual(accountTask(harness, edited.id), restored);
    const beforeChoice = harness.account();

    const choice = expiredRecordChoice(await harness.read(), original);
    assert.equal(choice?.entity, 'workspace');
    assert.ok(choice.destinations.some((row) => row.id === destination.id));
    assert.deepEqual(choice.linkedTasks, [{ id: eligible.id, payload: eligible }]);
    assert.deepEqual(choice.retainedTasks.map(({ id }) => id), [edited.id]);
    await resolveExpired(coordinator, {
      operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: choice.payload,
      destinationWorkspaceId: destination.id, expectedLinkedTasks: choice.linkedTasks, expectedRetainedTasks: choice.retainedTasks,
    });
    const relocated = { ...eligible, workspace: destination.id };
    await eventually(async () => isDeepStrictEqual(accountTask(harness, eligible.id)?.payload, relocated)
      && !(await harness.read()).pending.some((op) => op.entity === 'task' && op.entityId === eligible.id),
    'the independent eligible placement must be acknowledged');
    const confirmedWrites = harness.writes(beforeConfirmation);
    assert.equal(confirmedWrites.length, 1, 'only the explicitly eligible placement can reach the transport');
    const [placement] = confirmedWrites;
    assert.deepEqual([placement.entity, placement.entityId, placement.kind, placement.payload],
      ['task', eligible.id, 'upsert', relocated]);

    const withoutEligible = (row) => row.entity !== 'task' || row.entityId !== eligible.id;
    assert.deepEqual(harness.account().filter(withoutEligible), beforeChoice.filter(withoutEligible));
    const afterConfirmation = harness.requests.length;
    assert.ok(view, 'the coordinator must publish the editable task projection');
    const obsolete = view.tasks.find((row) => row.id === edited.id && row.title === earlier.title);
    const keepsLatest = (state) => containsRetainedValue(state, (row) =>
      Object.entries(latest).every(([field, value]) => isDeepStrictEqual(row[field], value)));
    let staleCopy;
    if (peer) {
      const staleView = peerView;
      const staleTask = staleView.tasks.find((row) => row.id === edited.id);
      assert.equal(staleTask?.title, earlier.title, 'the peer still renders the obsolete task after partial confirmation');
      assert.equal(staleTask.status, 'active');
      assert.notEqual(staleTask.pinned, true);
      latest = { ...earlier, pinned: true };
      peer.observeLocalSnapshot({
        ...staleView, tasks: staleView.tasks.map((row) => row.id === edited.id ? { ...row, pinned: true } : row),
      }, 'local', { previous: staleView });
      await eventually(async () => keepsLatest(await harness.read()) && keepsLatest(peer.getDurableState())
        && ['idle', 'conflict'].includes(peer.getStatus().kind),
      'the stale peer pin must survive reconciliation into shared durable storage');

      const beforeCopy = await harness.read();
      const exposedPin = beforeCopy.pending.find((op) => op.entity === 'task' && op.entityId === edited.id
        && op.kind === 'upsert' && op.payload.pinned === true);
      // Reject the exact exposed operation, or the original stale action if
      // the pin is already stored without an actionable pending operation.
      const operationId = exposedPin?.operationId ?? earlierOp.operationId;
      const code = await peer.resolveExpiredTask({ operationId, uid: recoveryUid, generation: 1 })
        .then(() => 'resolved', (error) => error.code);
      staleCopy = {
        code,
        healthy: ['idle', 'conflict'].includes(peer.getStatus().kind),
        keptStorage: isDeepStrictEqual(await harness.read(), beforeCopy),
      };
      t.diagnostic(`Exact stale Copy returned ${code}; coordinator remained usable: ${staleCopy.healthy}.`);
      peer.dispose();
    } else if (!moveBeforeConfirmation && obsolete?.status === 'active') {
      const settled = await harness.read();
      assert.notEqual(snapshotTask(settled, edited.id)?.pinned, true, 'the device task starts unpinned');
      latest = { ...earlier, pinned: true };
      coordinator.observeLocalSnapshot({
        ...settled.snapshot, tasks: settled.snapshot.tasks.map((row) => row.id === obsolete.id ? { ...row, pinned: true } : row),
      }, 'local');
      await eventually(async () => keepsLatest(await harness.read()),
        'pinning the exposed obsolete task must first reach durable local storage');
      t.diagnostic('The exposed obsolete task was pinned and the pin reached durable storage before the later pull.');
    }

    const newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'Newer authoritative title after confirmation');
    const accountAfterPeerEdit = harness.account();
    const pullMark = harness.requests.length;
    await coordinator.retry();
    await eventually(async () => (await harness.read()).revisions['task:' + edited.id] === newer.revision,
      'the later account revision must reach durable local storage through the real coordinator pull');
    assert.ok(harness.requests.slice(pullMark).some(({ operations }) => operations.length === 0),
      'the transport must observe a read-only pull');
    const pulled = await harness.read();
    coordinator.dispose();

    let reloadedView;
    const reloaded = harness.start(2, recoveryUid, (projection) => { reloadedView = projection; });
    await eventually(async () => reloadedView && (await harness.read()).generation === 2
      && ['idle', 'conflict'].includes(reloaded.getStatus().kind), 'a fresh coordinator must hydrate the saved state');
    const reloadedState = await harness.read();
    assert.equal(reloadedState.revisions['task:' + edited.id], newer.revision);
    assert.ok(reloadedView.tasks.some((row) => row.id === edited.id
      && row.title === newer.payload.title && row.workspace === newer.payload.workspace && row.pinned !== true),
    'the restored account lifetime must remain usable as an independent, unpinned live task');
    assert.deepEqual(harness.writes(afterConfirmation), [], 'pull and reload cannot send the unconfirmed local edit');
    assert.deepEqual(harness.account(), accountAfterPeerEdit);
    assert.deepEqual({ afterPull: keepsLatest(pulled), afterReload: keepsLatest(reloadedState) },
      { afterPull: true, afterReload: true }, 'the latest device edit must survive alongside the newer account row');

    const liveTitle = 'Explicit edit of the restored account task';
    const liveMark = harness.requests.length;
    reloaded.observeLocalSnapshot({
      ...reloadedView,
      tasks: reloadedView.tasks.map((row) =>
        row.id === edited.id && row.title === newer.payload.title ? { ...row, title: liveTitle } : row),
    }, 'local');
    await eventually(async () => {
      const account = accountTask(harness, edited.id);
      const saved = await harness.read();
      return account?.payload.title === liveTitle && saved.revisions['task:' + edited.id] === account.revision
        && !heldTaskEdit(saved, edited.id, liveTitle);
    }, 'an edit of the authoritative task must reach the account and be acknowledged');
    const liveWrites = harness.writes(liveMark);
    assert.equal(liveWrites.length, 1, 'only the explicit live edit can reach the transport');
    const [liveEdit] = liveWrites;
    assert.deepEqual([liveEdit.entity, liveEdit.entityId, liveEdit.kind, liveEdit.baseRevision, liveEdit.payload],
      ['task', edited.id, 'upsert', newer.revision, { ...newer.payload, title: liveTitle }]);
    if (peer) {
      assert.ok(keepsLatest(await harness.read()), 'the healthy live ACK preserves the latest device-only draft');
      assert.deepEqual(staleCopy, { code: 'RESYNC_REQUIRED', healthy: true, keptStorage: true },
        'the exact stale Copy must be rejected while the coordinator and its stored state remain usable');
    }
  });
}

async function preparePeerOnRestoredTask(t) {
  const harness = recoveryHarness(t, { withLinks: true, revisionAware: true });
  const [edited, eligible] = harness.linked;
  let ownerView;
  let peerView;
  const owner = harness.start(1, recoveryUid, (view) => { ownerView = view; });
  const original = await expireOfflineRecord(harness, owner, recoveryCases[2]);
  const peer = harness.start(1, recoveryUid, (view) => { peerView = view; });
  await eventually(() => peerView && peer.getStatus().kind === 'conflict',
    'the peer must open with the expired workspace still awaiting a choice');
  const wasPendingInPeer = () => peer.getDurableState().pending.some((op) => op.operationId === original.operationId);
  const workspaceReceipt = (state) => state.expiredRecordResolutions?.find((entry) =>
    entry.original.operationId === original.operationId);
  assert.ok(wasPendingInPeer());
  const oldView = ownerView;
  const oldTask = oldView.tasks.find((row) => row.id === edited.id);
  const oldRevision = accountTask(harness, edited.id).revision;
  assert.deepEqual([oldTask?.status, oldTask?.title, oldTask?.workspace], ['active', edited.title, expiredWorkspace.id]);

  const tombstone = harness.deleteTaskFromOtherDevice(edited.id);
  const restored = harness.restoreTaskFromOtherDevice({
    ...edited, title: 'Restored live task in the existing list', workspace: destination.id, pinned: false,
  });
  assert.ok(oldRevision < tombstone.revision && tombstone.revision < restored.revision);
  // An independent edit can fetch the newer account rows while workspace recovery is blocked.
  const todo = toDo('peer-independent-todo', 'Independent peer To-do');
  const beforePull = harness.requests.length;
  peer.observeLocalSnapshot({ ...peerView, todos: [...peerView.todos, todo] }, 'local', { previous: peerView });
  await eventually(() => peerView.tasks.some((row) => row.id === edited.id && row.title === restored.payload.title)
    && peer.getConfirmedTaskRevision(recoveryUid, edited.id) === restored.revision,
  'the peer must observe a confirmed task on the restored lifetime');
  const [todoWrite] = harness.writes(beforePull);
  assert.equal(harness.writes(beforePull).length, 1);
  assert.deepEqual([todoWrite.entity, todoWrite.entityId, todoWrite.kind, todoWrite.payload], ['todo', todo.id, 'upsert', todo]);
  assert.ok(wasPendingInPeer(), 'the live view still shares the unresolved workspace operation');
  assert.equal(workspaceReceipt(peer.getDurableState()), undefined);
  assert.equal((await harness.read()).pending.some((op) => op.entity === 'task' && op.entityId === edited.id), false,
    'the obsolete edit has not reached shared storage');
  assert.strictEqual(ownerView, oldView, 'the owner still has its previous task projection');

  const earlier = { ...edited, title: 'Obsolete edit from the owner’s original task' };
  const beforeConfirmation = harness.requests.length;
  owner.observeLocalSnapshot({
    ...oldView, tasks: oldView.tasks.map((row) => row.id === edited.id ? { ...row, title: earlier.title } : row),
  }, 'local', { previous: oldView });
  await eventually(async () => heldTaskEdit(await harness.read(), edited.id, earlier.title),
    'the obsolete edit must appear in the shared outbox after the peer has seen the live task');
  const held = await harness.read();
  const obsoleteEdit = heldTaskEdit(held, edited.id, earlier.title);
  assert.deepEqual([obsoleteEdit.baseRevision, obsoleteEdit.payload], [oldRevision, earlier]);
  assert.ok(owner.isTaskRevisionSuperseded(recoveryUid, edited.id, oldRevision));
  assert.deepEqual(harness.writes(beforeConfirmation), [], 'the obsolete edit must stay off the wire');
  const effectiveDraft = (state) => state.savedWorkspaceTaskDrafts?.find((draft) =>
    draft.sourceOperationId === original.operationId && draft.id === edited.id)?.payload
    ?? workspaceReceipt(state)?.reassignment.retainedTasks.find((draft) => draft.id === edited.id)?.payload;
  return { harness, edited, eligible, owner, peer, original, earlier, held, restored, beforeConfirmation,
    getOwnerView: () => ownerView, getPeerView: () => peerView, wasPendingInPeer, workspaceReceipt, effectiveDraft };
}

async function pinBeforePeerSeesWorkspaceReceipt(t, restoreAgain, { discovery = 'pull', beforeSecondRestore, checkDeferredChoice } = {}) {
  const { harness, edited, eligible, owner, peer, original, earlier, held, restored, beforeConfirmation,
    getOwnerView, getPeerView, wasPendingInPeer, workspaceReceipt, effectiveDraft } = await preparePeerOnRestoredTask(t);
  const choice = expiredRecordChoice(held, original);
  assert.equal(choice?.entity, 'workspace');
  assert.ok(choice.destinations.some((row) => row.id === destination.id));
  assert.deepEqual(choice.linkedTasks, [{ id: eligible.id, payload: eligible }]);
  assert.deepEqual(choice.retainedTasks, [{ id: edited.id, payload: earlier }]);
  await resolveExpired(owner, {
    operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: choice.payload,
    destinationWorkspaceId: destination.id, expectedLinkedTasks: choice.linkedTasks, expectedRetainedTasks: choice.retainedTasks,
  });
  const relocated = { ...eligible, workspace: destination.id };
  await eventually(async () => isDeepStrictEqual(accountTask(harness, eligible.id)?.payload, relocated)
    && !(await harness.read()).pending.some((op) => op.entity === 'task' && op.entityId === eligible.id),
  'the confirmed placement must be durably acknowledged before the peer pin');
  const placementWrites = harness.writes(beforeConfirmation);
  assert.deepEqual(placementWrites.map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload]),
    [['task', eligible.id, 'upsert', relocated]]);
  const beforePin = await harness.read();
  assert.deepEqual(effectiveDraft(beforePin), earlier, 'the owner’s retained payload must be durable before the peer pin');
  assert.deepEqual(accountTask(harness, edited.id), restored);
  assert.ok(wasPendingInPeer());
  assert.equal(workspaceReceipt(peer.getDurableState()), undefined, 'the peer has yet to observe the owner’s receipt');
  assert.equal(peer.getConfirmedTaskRevision(recoveryUid, edited.id), restored.revision);
  const liveView = getPeerView();
  const liveTask = liveView.tasks.find((row) => row.id === edited.id);
  assert.deepEqual([liveTask?.status, liveTask?.title, liveTask?.workspace, liveTask?.pinned],
    ['active', restored.payload.title, destination.id, false]);

  let newest;
  if (restoreAgain) {
    if (beforeSecondRestore) await beforeSecondRestore({ harness, edited, restored });
    const secondTombstone = harness.deleteTaskFromOtherDevice(edited.id);
    newest = harness.restoreTaskFromOtherDevice({ ...restored.payload, title: 'Task after the second restore' });
    assert.ok(restored.revision < secondTombstone.revision && secondTombstone.revision < newest.revision);
    if (discovery === 'pull') {
      const secondPull = harness.requests.length;
      await owner.retry();
      await eventually(async () => (await harness.read()).revisions['task:' + edited.id] === newest.revision
        && owner.getConfirmedTaskRevision(recoveryUid, edited.id) === newest.revision
        && getOwnerView().tasks.some((row) => row.id === edited.id && row.title === newest.payload.title),
      'the owner must publish the second restored task before the peer pins the first');
      assert.ok(owner.isTaskRevisionSuperseded(recoveryUid, edited.id, restored.revision),
        'the owner must have observed a deletion after the first restore');
      assert.ok(harness.requests.length > secondPull, 'the transport must observe the owner’s pull');
      assert.deepEqual(harness.writes(secondPull), [], 'the owner’s pull must be read-only');
    } else {
      assert.equal((await harness.read()).revisions['task:' + edited.id], restored.revision);
      assert.ok(getOwnerView().tasks.every((row) => row.id !== edited.id || row.title !== newest.payload.title),
        'the owner has yet to publish the second restore');
    }
    assert.deepEqual(effectiveDraft(await harness.read()), earlier, 'the second restore leaves the original draft intact');
    assert.strictEqual(getPeerView(), liveView, 'the peer still displays the first restored version');
    assert.ok(wasPendingInPeer());
    assert.equal(workspaceReceipt(peer.getDurableState()), undefined);
    assert.equal(peer.getConfirmedTaskRevision(recoveryUid, edited.id), restored.revision);
  }

  const accountBeforePin = harness.account();
  const beforeLivePin = harness.requests.length;
  peer.observeLocalSnapshot({
    ...liveView, tasks: liveView.tasks.map((row) => row.id === edited.id ? { ...row, pinned: true } : row),
  }, 'local', { previous: liveView });
  const pinned = { ...restored.payload, pinned: true };
  if (restoreAgain) {
    const taskConflicts = (state) => state.conflicts.filter(({ operation }) =>
      operation.entity === 'task' && operation.entityId === edited.id);
    await eventually(async () => {
      const state = await harness.read();
      return ['idle', 'conflict'].includes(peer.getStatus().kind)
        && workspaceReceipt(peer.getDurableState())
        && (taskConflicts(state).length || !isDeepStrictEqual(effectiveDraft(state), earlier)
          || !isDeepStrictEqual(harness.account(), accountBeforePin));
    }, 'the stale peer pin must reach a settled durable outcome');
    const afterPin = await harness.read();
    const conflicts = taskConflicts(afterPin);
    const attempts = harness.writes(beforeLivePin);
    t.diagnostic(`First restore r${restored.revision}, second restore r${newest.revision}; pin attempts: ${attempts.length}; task conflicts: ${conflicts.length}; newest account pinned: ${accountTask(harness, edited.id)?.payload.pinned}; original draft pinned: ${effectiveDraft(afterPin)?.pinned}.`);
    assert.deepEqual(harness.account(), accountBeforePin, 'the pin cannot change any account record before a version choice');
    for (const { entity, entityId, kind, baseRevision, payload } of attempts) {
      assert.deepEqual([entity, entityId, kind, baseRevision, payload], ['task', edited.id, 'upsert', restored.revision, pinned],
        'any attempt before choice must be conditional on the version the peer edited');
    }
    const [conflict] = conflicts;
    const { firstLiveRevision, ...newestRecord } = newest;
    assert.deepEqual({
      draft: effectiveDraft(afterPin),
      conflictCount: conflicts.length,
      local: conflict?.operation.payload,
      server: conflict?.serverRecord,
    }, { draft: earlier, conflictCount: 1, local: pinned, server: newestRecord },
    'the pin must remain a distinct version choice and leave the original draft unchanged');
    assert.equal(peer.getStatus().kind, 'conflict');

    if (checkDeferredChoice) {
      const reply = harness.conflictReplies.find(({ body }) => body.conflicts.some(({ operationId }) =>
        operationId === conflict.operation.operationId));
      assert.equal(reply?.status, 409, 'the independent fixture must return a real conflict response');
      assert.deepEqual(reply.body.changes, [], 'the current server row is supplied only as a conflict version');
      assert.deepEqual(reply.body.conflicts.map(({ serverRecord }) => serverRecord), [newestRecord]);
      if (discovery === 'conflict') {
        assert.equal(harness.requests[beforeLivePin], reply.request,
          'the first request after the second restore is the conditional pin, with no intervening pull');
      }
      await checkDeferredChoice({ harness, owner, peer, edited, earlier, restored, newest, conflict, getPeerView,
        taskConflicts, effectiveDraft });
      return;
    }

    const choice = { operationId: conflict.operation.operationId, uid: recoveryUid, generation: 1, strategy: 'both' };
    const beforeChoice = harness.requests.length;
    await assert.rejects(() => peer.resolveConflict({ ...choice, serverRevision: restored.revision }), { code: 'CONFLICT' });
    assert.deepEqual(harness.writes(beforeChoice), [], 'a choice against the previous revision cannot write');
    assert.deepEqual(await harness.read(), afterPin, 'a stale choice leaves both versions and the draft intact');
    await peer.resolveConflict({ ...choice, serverRevision: newest.revision });
    await eventually(async () => peer.getStatus().kind === 'idle' && taskConflicts(await harness.read()).length === 0,
      'the explicit current choice must be durably settled');
    const writes = harness.writes(beforeChoice);
    assert.equal(writes.length, 1, 'keeping both versions sends exactly one copy');
    const [copy] = writes;
    assert.ok(!accountBeforePin.some((row) => row.entityId === copy.entityId), 'the pinned version must receive a fresh ID');
    assert.deepEqual([copy.entity, copy.kind, copy.baseRevision, copy.payload],
      ['task', 'upsert', null, { ...pinned, id: copy.entityId }]);
    assert.deepEqual(harness.account().filter((row) => row.entity !== 'task' || row.entityId !== copy.entityId), accountBeforePin);
    const copiedRow = accountTask(harness, copy.entityId);
    const resolved = await harness.read();
    assert.deepEqual(copiedRow?.payload, copy.payload);
    assert.equal(resolved.revisions['task:' + copy.entityId], copiedRow.revision);
    assert.equal(resolved.pending.some(({ operationId }) => operationId === copy.operationId), false);
    assert.deepEqual(effectiveDraft(resolved), earlier);
    return;
  }

  const pinAck = (state) => state.projectionAcknowledgements?.find((ack) =>
    ack.entity === 'task' && ack.entityId === edited.id && ack.kind === 'upsert' && ack.revision > restored.revision);
  await eventually(async () => {
    const state = await harness.read();
    return pinAck(state) || !isDeepStrictEqual(effectiveDraft(state), earlier);
  }, 'the peer pin must produce a durable outcome');
  const afterPin = await harness.read();
  const finalAccountRow = accountTask(harness, edited.id);
  const liveWrites = harness.writes(beforeLivePin);
  t.diagnostic(`Live pin writes: ${liveWrites.length}; durable ACK: ${Boolean(pinAck(afterPin))}; account pinned: ${finalAccountRow?.payload.pinned}; earlier draft pinned: ${effectiveDraft(afterPin)?.pinned}.`);
  assert.deepEqual({
    writes: liveWrites.map(({ entity, entityId, kind, baseRevision, payload }) => [entity, entityId, kind, baseRevision, payload]),
    acknowledged: Boolean(pinAck(afterPin) && pinAck(afterPin).operationId === liveWrites[0]?.operationId
      && pinAck(afterPin).revision === finalAccountRow?.revision
      && !afterPin.pending.some((op) => op.operationId === liveWrites[0]?.operationId)),
    account: finalAccountRow?.payload,
    draft: effectiveDraft(afterPin),
  }, {
    writes: [['task', edited.id, 'upsert', restored.revision, pinned]],
    acknowledged: true,
    account: pinned,
    draft: earlier,
  }, 'the live pin must commit on the restored revision and leave the obsolete device draft unchanged');
}

test('a peer pins the restored live task before seeing the obsolete draft receipt',
  (t) => pinBeforePeerSeesWorkspaceReceipt(t, false));

test('a peer pin from the first restored lifetime stays a separate choice after a second restore',
  (t) => pinBeforePeerSeesWorkspaceReceipt(t, true));

test('workspace confirmation preserves an old draft and a restored-task pin already queued by a peer', async (t) => {
  const { harness, owner, peer, original, edited, eligible, earlier, restored, getPeerView, effectiveDraft } =
    await preparePeerOnRestoredTask(t);
  const liveView = getPeerView();
  const liveTask = liveView.tasks.find((row) => row.id === edited.id);
  assert.deepEqual([liveTask?.title, liveTask?.workspace, liveTask?.pinned],
    [restored.payload.title, restored.payload.workspace, false]);
  assert.equal(peer.getConfirmedTaskRevision(recoveryUid, edited.id), restored.revision);
  const pinned = { ...restored.payload, pinned: true };
  const mark = harness.requests.length;
  peer.observeLocalSnapshot({
    ...liveView, tasks: liveView.tasks.map((row) => row.id === edited.id ? { ...row, pinned: true } : row),
  }, 'local', { previous: liveView });
  await eventually(async () => {
    const state = await harness.read();
    return heldTaskEdit(state, edited.id, pinned.title) || isDeepStrictEqual(accountTask(harness, edited.id)?.payload, pinned);
  }, 'the restored-version pin must enter the shared outbox or receive its own ACK before confirmation');

  const mixed = await harness.read();
  assert.deepEqual(heldTaskEdit(mixed, edited.id, earlier.title)?.payload, earlier,
    'the original device edit is present when the newer edit arrives');
  const pendingPin = heldTaskEdit(mixed, edited.id, pinned.title);
  if (pendingPin) assert.deepEqual([pendingPin.baseRevision, pendingPin.payload], [restored.revision, pinned]);
  assert.ok(mixed.pending.some((op) => op.operationId === original.operationId));
  t.diagnostic(`Before confirmation, original and live edits in shared outbox: true/${Boolean(pendingPin)}.`);
  owner.dispose();
  peer.dispose();

  const confirmer = harness.start(1);
  await eventually(() => confirmer.getStatus().kind === 'conflict',
    'the confirmation tab must reread shared storage with the workspace choice pending');
  const choice = expiredRecordChoice(confirmer.getDurableState(), original);
  assert.equal(choice?.entity, 'workspace');
  assert.ok(choice.destinations.some((row) => row.id === destination.id));
  assert.deepEqual(choice.linkedTasks, [{ id: eligible.id, payload: eligible }]);
  const readyToConfirm = harness.requests.length;
  assert.deepEqual(harness.writes(mark).filter((op) => op.entity !== 'task' || op.entityId !== edited.id), [],
    'rereading the workspace choice cannot send the proposed move or mutate another record');
  await resolveExpired(confirmer, {
    operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: choice.payload,
    destinationWorkspaceId: destination.id, expectedLinkedTasks: choice.linkedTasks, expectedRetainedTasks: choice.retainedTasks,
  });
  const relocated = { ...eligible, workspace: destination.id };
  await eventually(async () => {
    const state = await harness.read();
    const row = accountTask(harness, eligible.id);
    return isDeepStrictEqual(row?.payload, relocated) && state.revisions['task:' + eligible.id] === row.revision
      && !state.pending.some((op) => op.entity === 'task' && op.entityId === eligible.id);
  }, 'the explicit destination move for the other linked task must be durably acknowledged');
  await confirmer.retry();
  const confirmed = await harness.read();
  const afterConfirmation = harness.requests.length;
  confirmer.dispose();

  let reloadedView;
  const reloaded = harness.start(2, recoveryUid, (view) => { reloadedView = view; });
  await eventually(async () => reloadedView && (await harness.read()).generation === 2
    && ['idle', 'conflict'].includes(reloaded.getStatus().kind), 'a reload must publish the saved account view');
  const reloadedState = await harness.read();
  const restoredRow = accountTask(harness, edited.id);
  const liveWrites = harness.writes(mark).filter((op) => op.entity === 'task' && op.entityId === edited.id);
  assert.deepEqual(harness.writes(readyToConfirm).filter((op) => op.entityId !== edited.id)
    .map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload]),
  [['task', eligible.id, 'upsert', relocated]], 'only the eligible linked task may be moved by consent');
  assert.deepEqual(harness.writes(afterConfirmation), [], 'reload cannot replay either task edit');
  const liveAck = (state) => state.projectionAcknowledgements?.some((ack) =>
    ack.operationId === liveWrites[0]?.operationId && ack.revision === restoredRow.revision)
    && !state.pending.some((op) => op.operationId === liveWrites[0]?.operationId);
  const visible = reloadedView.tasks.filter((row) => row.id === edited.id).map(({ title, workspace, pinned }) =>
    [title, workspace, pinned]);
  assert.deepEqual({
    shownDrafts: choice.retainedTasks,
    liveWrites: liveWrites.map(({ kind, baseRevision, payload }) => [kind, baseRevision, payload]),
    accountTask: restoredRow.payload,
    durablePinAck: [Boolean(liveAck(confirmed)), Boolean(liveAck(reloadedState))],
    originalDrafts: [effectiveDraft(confirmed), effectiveDraft(reloadedState)],
    visible,
  }, {
    shownDrafts: [{ id: edited.id, payload: earlier }],
    liveWrites: [['upsert', restored.revision, pinned]],
    accountTask: pinned,
    durablePinAck: [true, true],
    originalDrafts: [earlier, earlier],
    visible: [[pinned.title, pinned.workspace, true]],
  }, 'confirmation and reload must keep the original draft separate from the acknowledged live pin');
});

test('the Account view shows the second restore learned from a 409 before a choice and after reload', (t) =>
  pinBeforePeerSeesWorkspaceReceipt(t, true, { discovery: 'conflict', async checkDeferredChoice({
    harness, owner, peer, edited, earlier, newest, conflict, getPeerView, taskConflicts, effectiveDraft,
  }) {
    const projected = (view) => view.tasks.filter((row) => row.id === edited.id).map(({ title, workspace, pinned }) =>
      [title, workspace, pinned]);
    const beforeReload = projected(getPeerView());
    const mark = harness.requests.length;
    owner.dispose();
    peer.dispose();
    let reloadedView;
    const reloaded = harness.start(2, recoveryUid, (view) => { reloadedView = view; });
    await eventually(async () => reloadedView && (await harness.read()).generation === 2
      && reloaded.getStatus().kind === 'conflict', 'reload must keep the offer actionable for the same account');
    const persisted = await harness.read();
    const accountVersion = [[newest.payload.title, newest.payload.workspace, false]];
    assert.deepEqual(taskConflicts(persisted), [conflict], 'reload preserves both conflict versions and their revisions');
    assert.deepEqual(effectiveDraft(persisted), earlier, 'reload preserves the separate original device draft');
    assert.deepEqual(accountTask(harness, edited.id), newest, 'reload cannot change the account before consent');
    assert.deepEqual(harness.writes(mark), [], 'reload cannot submit the deferred pin');
    assert.deepEqual({ beforeReload, afterReload: projected(reloadedView) },
      { beforeReload: accountVersion, afterReload: accountVersion },
      'the Account task always shows the newest confirmed version while the pin remains a separate choice');
  } }));

for (const discovery of ['pull', 'conflict']) {
  const timing = discovery === 'pull' ? 'known deletion' : 'current record learned from 409';
  test(`a deferred restored-task pin allows an independent To-do ACK (${timing})`, (t) =>
    pinBeforePeerSeesWorkspaceReceipt(t, true, { discovery, async checkDeferredChoice({
      harness, peer, edited, earlier, newest, conflict, getPeerView, taskConflicts, effectiveDraft,
    }) {
      const mark = harness.requests.length;
      const independent = toDo('todo-during-restored-pin-choice', 'Independent To-do while the pin choice is deferred');
      const view = getPeerView();
      // Closing the chooser leaves exactly the same conflict in the coordinator.
      peer.observeLocalSnapshot({ ...view, todos: [...view.todos, independent] }, 'local', { previous: view });
      await eventually(async () => (await harness.read()).snapshot.todos.some((row) => row.id === independent.id),
        'the independent edit must first reach durable local storage');
      await peer.retry();
      const taskWrites = () => harness.writes(mark).filter((op) => op.entity === 'task' && op.entityId === edited.id);
      assert.deepEqual(taskWrites(), [], 'retry cannot send the conflicted pin before the user chooses');
      assert.deepEqual(taskConflicts(await harness.read()), [conflict]);
      assert.deepEqual(effectiveDraft(await harness.read()), earlier);
      t.diagnostic(`Independent To-do is durable locally; transport attempts after retry: ${harness.writes(mark).length}.`);
      await eventually(async () => {
        const state = await harness.read();
        const row = harness.account().find(({ entity, entityId }) => entity === 'todo' && entityId === independent.id);
        return row && state.revisions['todo:' + independent.id] === row.revision
          && !state.pending.some((op) => op.entity === 'todo' && op.entityId === independent.id);
      }, 'the independent To-do must receive a durable account ACK with the pin choice still deferred');
      assert.deepEqual(harness.writes(mark).map(({ entity, entityId, kind, baseRevision, payload }) =>
        [entity, entityId, kind, baseRevision, payload]), [['todo', independent.id, 'upsert', null, independent]]);
      assert.deepEqual(harness.account().find((row) => row.entity === 'todo' && row.entityId === independent.id)?.payload, independent);
      assert.deepEqual(accountTask(harness, edited.id), newest);
      assert.deepEqual(taskConflicts(await harness.read()), [conflict]);
      assert.deepEqual(effectiveDraft(await harness.read()), earlier);

      const reloadMark = harness.requests.length;
      peer.dispose();
      const { tab, view: reloaded, state } = await reloadRestoredTaskChoice(harness);
      assert.deepEqual(taskConflicts(state), [conflict], 'reload must preserve the deferred choice before the next edit');
      assert.ok(reloaded.todos.some(({ id }) => id === independent.id), 'the first independent ACK survived reload');
      assert.deepEqual(harness.writes(reloadMark), [], 'reload cannot replay the deferred task or the first To-do');
      const afterReload = toDo('todo-after-deferred-choice-reload', 'Independent To-do after reloading the deferred choice');
      const nextMark = harness.requests.length;
      tab.observeLocalSnapshot({ ...reloaded, todos: [...reloaded.todos, afterReload] }, 'local', { previous: reloaded });
      await eventually(async () => {
        const current = await harness.read();
        const row = harness.account().find(({ entity, entityId }) => entity === 'todo' && entityId === afterReload.id);
        return row && current.revisions['todo:' + afterReload.id] === row.revision
          && !current.pending.some(({ entityId }) => entityId === afterReload.id);
      }, 'a second independent To-do must receive a durable ACK after reloading the deferred conflict');
      assert.deepEqual(harness.writes(nextMark).map(({ entity, kind, baseRevision, payload }) =>
        [entity, kind, baseRevision, payload]), [['todo', 'upsert', null, afterReload]],
      'post-reload sync sends only the new To-do and does not replay the deferred task');
      assert.deepEqual(accountTask(harness, edited.id), newest);
      assert.deepEqual(taskConflicts(await harness.read()), [conflict]);
      assert.deepEqual(effectiveDraft(await harness.read()), earlier);
    } }));
}

function keepBothInput(conflict, generation = 1) {
  const { operation, serverRecord } = conflict;
  return {
    uid: recoveryUid, generation, strategy: 'both', operationId: operation.operationId,
    latestOperationId: operation.operationId, entity: operation.entity, entityId: operation.entityId,
    serverRevision: serverRecord.revision,
  };
}

async function openRestoredTaskChoice(harness, taskConflicts, conflict) {
  let view;
  const tab = harness.start(1, recoveryUid, (next) => { view = next; });
  await eventually(() => view && tab.getStatus().kind === 'conflict',
    'the second tab must open the same durable conflict');
  assert.deepEqual(taskConflicts(tab.getDurableState()), [conflict]);
  assert.equal(snapshotTask({ snapshot: view }, conflict.operation.entityId)?.title, conflict.serverRecord.payload.title);
  return { tab, getView: () => view };
}

async function confirmOneRestoredTaskCopy(harness, tab, input, localPayload, taskConflicts) {
  const before = harness.account();
  const mark = harness.requests.length;
  await tab.resolveConflict(input);
  await eventually(async () => tab.getStatus().kind === 'idle' && taskConflicts(await harness.read()).length === 0,
    'the current Keep Both choice must settle before checking the copy ACK');
  const writes = harness.writes(mark);
  assert.equal(writes.length, 1, 'one explicit current choice sends exactly one operation');
  const [copy] = writes;
  assert.ok(!before.some(({ entityId }) => entityId === copy.entityId), 'the copy must have a fresh task ID');
  assert.deepEqual([copy.entity, copy.kind, copy.baseRevision, copy.payload],
    ['task', 'upsert', null, { ...localPayload, id: copy.entityId }]);
  const copiedRow = accountTask(harness, copy.entityId);
  assert.deepEqual(copiedRow?.payload, copy.payload);
  assert.deepEqual(harness.account().filter((row) => row.entityId !== copy.entityId), before);
  assertDurableTaskAck(await harness.read(), copy, copiedRow);
  return { copy, copiedRow };
}

function assertDurableTaskAck(state, operation, accountRow) {
  assert.equal(state.revisions['task:' + operation.entityId], accountRow.revision);
  assert.ok(state.projectionAcknowledgements?.some((ack) =>
    ack.operationId === operation.operationId && ack.entity === 'task' && ack.entityId === operation.entityId
    && ack.revision === accountRow.revision),
  'the exact task operation has a durable ACK');
  assert.equal(state.pending.some((entry) => entry.operationId === operation.operationId), false);
  assert.equal(snapshotTask(state, operation.entityId)?.pinned, operation.payload.pinned);
}

async function reloadRestoredTaskChoice(harness) {
  let view;
  const tab = harness.start(2, recoveryUid, (next) => { view = next; });
  await eventually(async () => view && (await harness.read()).generation === 2
    && ['idle', 'conflict'].includes(tab.getStatus().kind), 'reload must publish the saved Account view');
  return { tab, view, state: await harness.read() };
}

test('a stale Keep Both from a second tab cannot duplicate an already acknowledged copy', (t) =>
  pinBeforePeerSeesWorkspaceReceipt(t, true, { discovery: 'conflict', async checkDeferredChoice({
    harness, owner, peer, edited, earlier, newest, conflict, taskConflicts, effectiveDraft,
  }) {
    const { tab: staleTab } = await openRestoredTaskChoice(harness, taskConflicts, conflict);
    const input = keepBothInput(conflict);
    const { copy, copiedRow } = await confirmOneRestoredTaskCopy(harness, peer, input, conflict.operation.payload, taskConflicts);
    const accountAfterFirst = harness.account();
    const savedAfterFirst = await harness.read();
    assert.deepEqual(taskConflicts(staleTab.getDurableState()), [conflict], 'the second tab still offers the original choice');
    assert.deepEqual(taskConflicts(savedAfterFirst), [], 'the first choice already settled the conflict in shared storage');
    assert.equal(savedAfterFirst.pending.some(({ operationId }) => operationId === input.operationId), false);

    const mark = harness.requests.length;
    const [result] = await Promise.allSettled([staleTab.resolveConflict(input)]);
    await staleTab.retry();
    await tick();
    const afterStale = await harness.read();
    owner.dispose();
    peer.dispose();
    staleTab.dispose();
    const { view, state } = await reloadRestoredTaskChoice(harness);

    assert.deepEqual(harness.writes(mark), [], 'the stale tab and reload must send zero writes after the first copy ACK');
    assert.deepEqual(harness.account(), accountAfterFirst, 'the original account row and its one copy are unchanged');
    assert.deepEqual(accountTask(harness, edited.id), newest);
    assert.deepEqual([afterStale.pending, state.pending], [savedAfterFirst.pending, savedAfterFirst.pending]);
    assert.deepEqual([taskConflicts(afterStale), taskConflicts(state)], [[], []]);
    assert.deepEqual([effectiveDraft(afterStale), effectiveDraft(state)], [earlier, earlier]);
    assertDurableTaskAck(state, copy, copiedRow);
    assert.deepEqual(view.tasks.filter(({ id }) => id === edited.id || id === copy.entityId)
      .map(({ id, title, pinned }) => [id, title, pinned]).sort(),
    [[edited.id, newest.payload.title, false], [copy.entityId, copy.payload.title, true]].sort());
    if (result.status === 'rejected') assert.equal(result.reason?.code, 'CONFLICT');
  } }));

test('Keep Both against a displayed server version cannot retire the newer version saved by another tab', (t) =>
  pinBeforePeerSeesWorkspaceReceipt(t, true, { discovery: 'conflict', async checkDeferredChoice({
    harness, owner, peer, edited, earlier, conflict, taskConflicts, effectiveDraft,
  }) {
    const input = keepBothInput(conflict);
    const { tab: updater, getView } = await openRestoredTaskChoice(harness, taskConflicts, conflict);
    const newer = harness.updateTaskTitleFromOtherDevice(edited.id, 'Task changed while the other tab still shows the choice');
    assert.ok(newer.revision > input.serverRevision);
    const independent = toDo('todo-that-pulls-newer-conflict', 'Independent To-do pulls the newer task');
    const beforePull = harness.requests.length;
    const previous = getView();
    updater.observeLocalSnapshot({ ...previous, todos: [...previous.todos, independent] }, 'local', { previous });
    const { firstLiveRevision, ...serverRecord } = newer;
    const currentConflict = { ...conflict, serverRecord };
    await eventually(async () => updater.getStatus().kind === 'conflict'
      && isDeepStrictEqual(taskConflicts(await harness.read()), [currentConflict]),
    'the updating tab must persist the newer server version for the same local conflict before the stale choice');
    assert.deepEqual(harness.writes(beforePull).map(({ entity, kind, payload }) => [entity, kind, payload]),
      [['todo', 'upsert', independent]], 'only the independent To-do can write before consent');
    const beforeStale = await harness.read();
    assert.deepEqual(taskConflicts(peer.getDurableState()), [conflict], 'the stale tab still presents the old server version');
    assert.ok(beforeStale.pending.some((operation) => isDeepStrictEqual(operation, conflict.operation)));
    assert.deepEqual(effectiveDraft(beforeStale), earlier);
    const accountBeforeStale = harness.account();

    const mark = harness.requests.length;
    const [result] = await Promise.allSettled([peer.resolveConflict(input)]);
    await peer.retry();
    await tick();
    const afterStale = await harness.read();
    owner.dispose();
    peer.dispose();
    updater.dispose();
    const { tab, view, state } = await reloadRestoredTaskChoice(harness);

    assert.deepEqual(harness.writes(mark), [], 'the stale version must send no copy or replacement, even after reload');
    assert.deepEqual(harness.account(), accountBeforeStale);
    assert.deepEqual([afterStale.pending, state.pending], [beforeStale.pending, beforeStale.pending],
      'the older choice cannot retire the disputed local edit');
    assert.deepEqual([taskConflicts(afterStale), taskConflicts(state)], [[currentConflict], [currentConflict]]);
    assert.deepEqual([effectiveDraft(afterStale), effectiveDraft(state)], [earlier, earlier]);
    assert.equal(snapshotTask({ snapshot: view }, edited.id)?.title, newer.payload.title);
    if (result.status === 'rejected') assert.equal(result.reason?.code, 'CONFLICT');

    await confirmOneRestoredTaskCopy(harness, tab, keepBothInput(currentConflict, 2), conflict.operation.payload, taskConflicts);
    assert.deepEqual(accountTask(harness, edited.id), newer, 'fresh consent keeps the newer server row and creates the local copy');
    assert.deepEqual(effectiveDraft(await harness.read()), earlier);
  } }));

test('workspace confirmation preserves the live pin while its ACK is still in flight', async (t) => {
  const { harness, owner, peer, original, edited, eligible, earlier, restored, getPeerView, effectiveDraft } =
    await preparePeerOnRestoredTask(t);
  const view = getPeerView();
  const pinned = { ...restored.payload, pinned: true };
  const pinFlight = harness.delayNextAck();
  const mark = harness.requests.length;
  peer.observeLocalSnapshot({
    ...view, tasks: view.tasks.map((row) => row.id === edited.id ? { ...row, pinned: true } : row),
  }, 'local', { previous: view });
  try {
    await eventually(() => pinFlight.request, 'the transport must hold the ACK for the restored task pin');
    assert.deepEqual(pinFlight.request.operations.map(({ entity, entityId, baseRevision, payload }) =>
      [entity, entityId, baseRevision, payload]), [['task', edited.id, restored.revision, pinned]]);
    const [pin] = pinFlight.request.operations;
    const mixed = await harness.read();
    assert.deepEqual(heldTaskEdit(mixed, edited.id, earlier.title)?.payload, earlier);
    assert.ok(mixed.pending.some((operation) => isDeepStrictEqual(operation, pin)),
      'both lifetimes must still be pending when the workspace is confirmed');
    assert.equal(mixed.projectionAcknowledgements?.some(({ operationId }) => operationId === pin.operationId) ?? false, false);
    const choice = expiredRecordChoice(peer.getDurableState(), original);
    assert.equal(choice?.entity, 'workspace');
    assert.ok(choice.destinations.some(({ id }) => id === destination.id));
    assert.deepEqual(choice.linkedTasks, [{ id: eligible.id, payload: eligible }]);
    assert.deepEqual(choice.retainedTasks, [{ id: edited.id, payload: earlier }]);

    await resolveExpired(peer, {
      operationId: original.operationId, uid: recoveryUid, generation: 1, expectedPayload: choice.payload,
      destinationWorkspaceId: destination.id, expectedLinkedTasks: choice.linkedTasks, expectedRetainedTasks: choice.retainedTasks,
    });
    const confirmed = await harness.read();
    assert.deepEqual(effectiveDraft(confirmed), earlier);
    assert.equal(heldTaskEdit(confirmed, edited.id, earlier.title), undefined);
    assert.ok(confirmed.pending.some((operation) => isDeepStrictEqual(operation, pin)),
      'the workspace choice must leave the unacknowledged live pin at its original base');
    assert.equal(confirmed.projectionAcknowledgements?.some(({ operationId }) => operationId === pin.operationId) ?? false, false);
    pinFlight.gate.resolve();

    const relocated = { ...eligible, workspace: destination.id };
    await eventually(async () => {
      const state = await harness.read();
      const row = accountTask(harness, eligible.id);
      return peer.getStatus().kind === 'idle' && state.pending.length === 0 && isDeepStrictEqual(row?.payload, relocated);
    }, 'the pin ACK and the independent confirmed placement must both settle');
    owner.dispose();
    peer.dispose();
    const reloadMark = harness.requests.length;
    const { state, view: reloaded } = await reloadRestoredTaskChoice(harness);
    assert.deepEqual(harness.writes(mark).map(({ entity, entityId, kind, payload }) => [entity, entityId, kind, payload]),
      [['task', edited.id, 'upsert', pinned], ['task', eligible.id, 'upsert', relocated]]);
    assert.deepEqual(harness.writes(reloadMark), []);
    assert.deepEqual(accountTask(harness, edited.id)?.payload, pinned);
    assert.equal(snapshotTask({ snapshot: reloaded }, edited.id)?.pinned, true);
    assertDurableTaskAck(state, pin, accountTask(harness, edited.id));
    assert.deepEqual(effectiveDraft(state), earlier);
  } finally {
    pinFlight.gate.resolve();
  }
});

test('Keep Both from another tab cannot retire a newer local edit in the same conflict', async (t) => {
  let editor;
  let editorView;
  await pinBeforePeerSeesWorkspaceReceipt(t, true, {
    discovery: 'conflict',
    async beforeSecondRestore({ harness, edited, restored }) {
      editor = harness.start(1, recoveryUid, (view) => { editorView = view; });
      await eventually(() => editorView && editor.getStatus().kind === 'idle'
        && editor.getConfirmedTaskRevision(recoveryUid, edited.id) === restored.revision,
      'the editing tab must still hold the confirmed version from the first restore');
    },
    async checkDeferredChoice({ harness, owner, peer, edited, earlier, restored, conflict, taskConflicts, effectiveDraft }) {
      const input = keepBothInput(conflict);
      const retainedView = editorView;
      const latestPayload = { ...restored.payload, title: 'Later edit from the tab still showing the first restore' };
      assert.equal(snapshotTask({ snapshot: retainedView }, edited.id)?.title, restored.payload.title);
      const beforeEdit = harness.requests.length;
      editor.observeLocalSnapshot({
        ...retainedView, tasks: retainedView.tasks.map((row) => row.id === edited.id ? { ...row, title: latestPayload.title } : row),
      }, 'local', { previous: retainedView });
      await eventually(async () => editor.getStatus().kind === 'conflict'
        && heldTaskEdit(await harness.read(), edited.id, latestPayload.title),
      'the editing tab must persist its newer local edit without resolving the existing conflict');
      const beforeStale = await harness.read();
      const latest = heldTaskEdit(beforeStale, edited.id, latestPayload.title);
      assert.deepEqual([latest.baseRevision, latest.payload], [conflict.operation.baseRevision, latestPayload]);
      assert.deepEqual(beforeStale.pending.filter(({ entityId }) => entityId === edited.id), [conflict.operation, latest],
        'shared storage must hold the two consecutive operations against the same server base');
      assert.deepEqual(taskConflicts(beforeStale), [conflict]);
      assert.deepEqual(peer.getDurableState().pending.filter(({ entityId }) => entityId === edited.id), [conflict.operation],
        'the tab offering Keep Both has seen only the first local edit');
      assert.deepEqual(harness.writes(beforeEdit), []);
      const accountBeforeStale = harness.account();

      const mark = harness.requests.length;
      const [result] = await Promise.allSettled([peer.resolveConflict(input)]);
      await peer.retry();
      await tick();
      owner.dispose();
      peer.dispose();
      editor.dispose();
      const { tab, state } = await reloadRestoredTaskChoice(harness);

      assert.deepEqual(harness.writes(mark), [], 'consent for an older local edit cannot write against the newer chain');
      assert.deepEqual(harness.account(), accountBeforeStale);
      assert.deepEqual(state.pending, beforeStale.pending, 'both local edits must remain available after reload');
      assert.deepEqual(taskConflicts(state), [conflict]);
      assert.deepEqual(effectiveDraft(state), earlier);
      if (result.status === 'rejected') assert.equal(result.reason?.code, 'CONFLICT');

      await confirmOneRestoredTaskCopy(harness, tab, {
        ...keepBothInput(conflict, 2), latestOperationId: latest.operationId,
      }, latestPayload, taskConflicts);
      assert.deepEqual(effectiveDraft(await harness.read()), earlier);
    },
  });
});
