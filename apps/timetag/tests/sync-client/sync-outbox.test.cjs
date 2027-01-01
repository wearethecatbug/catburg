const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');

const clientPath = path.join(appRoot, 'src', 'features', 'sync', 'client.ts');
const storagePath = path.join(appRoot, 'src', 'features', 'sync', 'storage.ts');
const contractPath = path.join(appRoot, 'src', 'domain', 'sync-contract', 'index.cjs');
const timerPath = path.join(appRoot, 'src', 'domain', 'timer.logic.ts');
const { encodeSyncResponse } = loadTypeScriptModule(contractPath);
const AT = '2026-12-27T00:00:00.000Z';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await predicate()) return;
    await tick();
  }
  assert.fail(message);
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function task(id, title = id) {
  return { id, title, workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 60, originalDurationSec: 60, timerStatus: 'idle', reminders: [], createdAt: AT, updatedAt: AT };
}
function remoteTask(id, title = id) {
  const { reminders, ...payload } = task(id, title);
  void reminders;
  return payload;
}
function snapshot(tasks = []) {
  return { formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] };
}
function response(request, extra = {}) {
  return encodeSyncResponse({ protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: 'cursor-1', changes: [], acknowledgements: [], conflicts: [], rejected: [], ...extra });
}
function ack(request, revision = 1) {
  return response(request, { acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision })) });
}
function ackWithEcho(request, revision = 1) {
  return response(request, {
    acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision })),
    changes: request.operations.filter((operation) => operation.kind === 'upsert').map((operation) => ({ entity: operation.entity, entityId: operation.entityId, revision, deleted: false, payload: operation.payload })),
  });
}

// Measure time from completed HTTP attempts using the coordinator's public environment inputs.
const foreground = { visible: true, online: true };
const unavailable = { code: 'UNAVAILABLE', retryable: true };

function fakeSyncClock() {
  let now = 0;
  const timers = new Set();
  return {
    get now() { return now; },
    get pending() { return timers.size; },
    scheduler: {
      setTimeout(callback, delayMs) {
        const timer = { at: now + delayMs, callback };
        timers.add(timer);
        return () => timers.delete(timer);
      },
    },
    async advanceBy(ms) {
      const target = now + ms;
      for (let fired = 0; ; fired += 1) {
        const timer = [...timers].filter(({ at }) => at <= target).sort((a, b) => a.at - b.at)[0];
        if (!timer) break;
        assert.ok(fired < 50, 'automatic timers spun before the clock could advance');
        now = timer.at;
        timers.delete(timer);
        timer.callback();
        await tick();
      }
      now = target;
      await tick();
    },
  };
}

function syncHttpTrace(clock, readDurablePending) {
  const requests = [];
  let active = 0;
  let maxActive = 0;
  function markCompleted(request) {
    assert.equal(request.completedAt, null, 'each observed request receives exactly one fixture outcome');
    request.completedAt = clock.now;
    active -= 1;
  }
  return {
    requests,
    get maxActive() { return maxActive; },
    fetch(url, init) {
      const body = JSON.parse(init.body);
      const { promise, resolve, reject } = deferred();
      active += 1;
      maxActive = Math.max(active, maxActive);
      const durablePending = readDurablePending?.(body.expectedUid);
      requests.push({ url, init, body, durablePending, at: clock.now, completedAt: null, resolve, reject });
      return promise;
    },
    async reply(request, status, body) {
      markCompleted(request);
      request.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
      await tick();
    },
    async reject(request, error) {
      markCompleted(request);
      request.reject(error);
      await tick();
    },
    async close() {
      for (const request of requests.filter(({ completedAt }) => completedAt === null)) {
        await this.reply(request, 503, unavailable);
      }
    },
  };
}

function scheduledSync(t, clock, deviceId, environment = foreground, beforeSave) {
  const { createAccountSyncTransport, createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const uid = 'scheduled-account';
  const saved = new Map();
  const http = syncHttpTrace(clock, (account) => structuredClone(saved.get(account)?.pending ?? []));
  const projections = [];
  const coordinator = createSyncCoordinator({
    deviceId, scheduler: clock.scheduler, transport: createAccountSyncTransport(http.fetch),
    async load(account) { return saved.get(account) ?? null; },
    async save(account, state) {
      if (beforeSave) await beforeSave(state);
      saved.set(account, structuredClone(state));
    },
    applyRemote(value) { projections.push(structuredClone(value)); },
    clearRemote() { projections.push(null); },
    now: () => new Date(Date.parse(AT) + clock.now).toISOString(),
  });
  t.after(async () => {
    coordinator.dispose();
    await http.close();
    for (const { url, init, body } of http.requests) {
      assert.deepEqual([url, init.method, init.credentials, init.headers['x-timetag-account'], init.headers['x-timetag-task-lifetime'], body.deviceId],
        ['/api/account/sync', 'POST', 'same-origin', encodeURIComponent(body.expectedUid), '1', deviceId]);
    }
  });
  // Baseline clients can reach the cadence assertions before the environment binding exists.
  coordinator.observeEnvironment?.(environment);
  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  return { coordinator, http, saved, projections, uid };
}

function assertRequestTimes(http, times, message = 'sync starts at the permitted times') {
  assert.deepEqual(http.requests.map(({ at }) => at), times, message);
}

function assertSingleFlight(http) {
  assert.equal(http.maxActive, 1, 'at most one observed HTTP request may be active');
}

function assertNoDeliveryAfterAck(http, accepted, operationId) {
  const ackIndex = http.requests.indexOf(accepted);
  assert.notEqual(ackIndex, -1, 'the transport observed the acknowledged attempt');
  assert.ok(accepted.completedAt !== null && http.requests.length > ackIndex + 1, 'observe both the ACK and later traffic');
  assert.deepEqual(accepted.body.operations.map((operation) => operation.operationId), [operationId]);
  const later = http.requests.slice(ackIndex + 1).flatMap(({ body }) => body.operations);
  assert.ok(!later.some((operation) => operation.operationId === operationId), 'an acknowledged operation must never be delivered again');
}

async function settleInitialPull(fixture, changes = []) {
  const { coordinator, http, uid } = fixture;
  await eventually(() => http.requests.length > 0, 'the real transport must reach the first account pull');
  const first = http.requests[0];
  assert.deepEqual([first.body.expectedUid, first.body.operations], [uid, []]);
  await http.reply(first, 200, response(first.body, { changes }));
  assert.equal(coordinator.getStatus().kind, 'idle', 'the first pull must complete successfully');
}

test('automatic sync exchanges peer edits at the 30-second completion boundary', async (t) => {
  const clock = fakeSyncClock();
  const reader = scheduledSync(t, clock, 'device-reader');
  const writer = scheduledSync(t, clock, 'device-writer');
  await tick();
  assertRequestTimes(reader.http, [0]);
  assertRequestTimes(writer.http, [0]);
  await clock.advanceBy(700);
  const original = { entity: 'task', entityId: 'peer-task', revision: 1, deleted: false, payload: remoteTask('peer-task', 'Before peer edit') };
  await settleInitialPull(reader, [original]);
  await clock.advanceBy(300);
  await settleInitialPull(writer, [original]);
  assert.equal(reader.projections.at(-1).tasks[0].title, 'Before peer edit');

  writer.coordinator.observeLocalSnapshot(snapshot([task('peer-task', 'Edited on writer')]), 'local');
  await tick();
  assertRequestTimes(writer.http, [0, 1000]);
  const edit = writer.http.requests[1];
  assertTaskCommand(edit.body.operations[0], 'peer-task', 1, { title: 'Edited on writer' });
  assert.equal(edit.body.operations.length, 1);
  await writer.http.reply(edit, 200, ackWithEcho(edit.body, 2));
  assert.deepEqual(writer.saved.get(writer.uid).pending, []);

  await clock.advanceBy(29_699);
  assertRequestTimes(reader.http, [0], 'reader must not pull before 30 seconds after its bootstrap response');
  await clock.advanceBy(1);
  assertRequestTimes(reader.http, [0, 30_700], 'reader must pull exactly 30 seconds after its bootstrap response');
  const pull = reader.http.requests[1];
  assert.deepEqual(pull.body.operations, []);
  assert.equal(reader.projections.at(-1).tasks[0].title, 'Before peer edit');
  await clock.advanceBy(200);
  await reader.http.reply(pull, 200, response(pull.body, { changes: [{ ...original, revision: 2, payload: edit.body.operations[0].payload }] }));
  assert.equal(reader.projections.at(-1).tasks[0].title, 'Edited on writer');
  assert.equal(reader.coordinator.getStatus().kind, 'idle');

  reader.coordinator.observeLocalSnapshot(snapshot([task('peer-task', 'Edited back on reader')]), 'local');
  await tick();
  assertRequestTimes(reader.http, [0, 30_700, 30_900]);
  const replyEdit = reader.http.requests.at(-1);
  assertTaskCommand(replyEdit.body.operations[0], 'peer-task', 2, { title: 'Edited back on reader' });
  assert.equal(replyEdit.body.operations.length, 1);
  await reader.http.reply(replyEdit, 200, ackWithEcho(replyEdit.body, 3));
  await clock.advanceBy(99);
  assertRequestTimes(writer.http, [0, 1000]);
  await clock.advanceBy(1);
  assertRequestTimes(writer.http, [0, 1000, 31_000]);
  const returnPull = writer.http.requests.at(-1);
  assert.deepEqual(returnPull.body.operations, []);
  assert.equal(writer.projections.at(-1).tasks[0].title, 'Edited on writer');
  await writer.http.reply(returnPull, 200, response(returnPull.body, { changes: [{ ...original, revision: 3, payload: replyEdit.body.operations[0].payload }] }));
  assert.equal(writer.projections.at(-1).tasks[0].title, 'Edited back on reader');
  assertSingleFlight(reader.http);
  assertSingleFlight(writer.http);
});

test('automatic sync defers one durable edit at every HTTP 503 backoff boundary and resets after ACK', async (t) => {
  await exerciseTemporaryOutage(t, (http, attempt) => http.reply(attempt, 503, unavailable));
});

test('automatic sync backs off after a rejected browser fetch and resumes healthy pulls after ACK', async (t) => {
  await exerciseTemporaryOutage(t, (http, attempt) => http.reject(attempt, new TypeError('Failed to fetch')));
});

async function exerciseTemporaryOutage(t, failAttempt) {
  const clock = fakeSyncClock();
  const fixture = scheduledSync(t, clock, 'device-backoff');
  const { coordinator, http, saved, uid } = fixture;
  await settleInitialPull(fixture);
  coordinator.observeLocalSnapshot(snapshot([task('retry-edit', 'Keep this offline edit')]), 'local');
  await tick();
  const starts = [0, 0];
  assertRequestTimes(http, starts);
  let attempt = http.requests.at(-1);
  const [operation] = attempt.body.operations;
  assertTaskCommand(operation, 'retry-edit', null, { title: 'Keep this offline edit' });
  assert.ok(operation.operationId, 'the pending edit has an operation identity');
  for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
    if (delay === 10_000) {
      coordinator.observeEnvironment({ visible: false, online: false });
      coordinator.observeEnvironment(foreground);
      coordinator.refresh();
    }
    // Network wait is deliberately nonzero so scheduling from attempt start fails.
    await clock.advanceBy(317);
    assertRequestTimes(http, starts, 'a held request cannot start an overlapping retry');
    await failAttempt(http, attempt);
    assert.equal(coordinator.getStatus().kind, 'offline');
    assert.deepEqual(saved.get(uid).pending, [operation], 'the original edit stays durable until acknowledgement');
    if (delay === 10_000) coordinator.refresh();
    await clock.advanceBy(delay - 1);
    assertRequestTimes(http, starts, `no automatic retry before the ${delay} ms boundary`);
    await clock.advanceBy(1);
    starts.push(attempt.completedAt + delay);
    assertRequestTimes(http, starts, `exactly one automatic retry at the ${delay} ms boundary`);
    attempt = http.requests.at(-1);
    assert.deepEqual(attempt.body.operations, [operation], 'every retry carries the original edit unchanged');
    assert.deepEqual(attempt.durablePending, [operation], 'the retry starts only after the unchanged edit is durable');
  }

  await http.reply(attempt, 200, ackWithEcho(attempt.body));
  assert.equal(coordinator.getStatus().kind, 'idle');
  assert.deepEqual(saved.get(uid).pending, []);
  assert.equal(fixture.projections.at(-1).tasks[0].title, 'Keep this offline edit');
  await clock.advanceBy(29_999);
  assertRequestTimes(http, starts, 'successful ACK ends backoff without an immediate extra pull');
  await clock.advanceBy(1);
  starts.push(attempt.completedAt + 30_000);
  assertRequestTimes(http, starts);
  const healthyPull = http.requests.at(-1);
  assert.deepEqual(healthyPull.body.operations, []);
  assertNoDeliveryAfterAck(http, attempt, operation.operationId);
  await failAttempt(http, healthyPull);
  await clock.advanceBy(4_999);
  assertRequestTimes(http, starts);
  await clock.advanceBy(1);
  starts.push(healthyPull.completedAt + 5_000);
  assertRequestTimes(http, starts, 'the next temporary failure starts a new five-second backoff');
  const retryPull = http.requests.at(-1);
  assert.deepEqual(retryPull.body.operations, []);
  const peer = { entity: 'task', entityId: 'peer-after-outage', revision: 2, deleted: false, payload: remoteTask('peer-after-outage') };
  await http.reply(retryPull, 200, response(retryPull.body, { changes: [peer] }));
  assert.equal(fixture.projections.at(-1).tasks.find(({ id }) => id === peer.entityId)?.title, peer.payload.title);
  assert.equal(coordinator.getStatus().kind, 'idle');
  assertSingleFlight(http);
}

test('a rejected browser fetch on an empty pull retries and applies the peer change', async (t) => {
  const clock = fakeSyncClock();
  const fixture = scheduledSync(t, clock, 'device-pull-network-error');
  const { coordinator, http, saved, uid } = fixture;
  await settleInitialPull(fixture);
  await clock.advanceBy(30_000);
  assertRequestTimes(http, [0, 30_000]);
  const pull = http.requests[1];
  assert.deepEqual(pull.body.operations, []);
  await clock.advanceBy(317);
  await http.reject(pull, new TypeError('Load failed'));
  assert.equal(coordinator.getStatus().kind, 'offline');
  await clock.advanceBy(4_999);
  assertRequestTimes(http, [0, 30_000]);
  await clock.advanceBy(1);
  assertRequestTimes(http, [0, 30_000, 35_317], 'an empty pull gets the same retry delay');
  const retry = http.requests[2];
  assert.deepEqual(retry.body.operations, []);
  const peer = { entity: 'task', entityId: 'peer-on-empty-pull', revision: 1, deleted: false, payload: remoteTask('peer-on-empty-pull', 'Peer edit during outage') };
  await http.reply(retry, 200, response(retry.body, { changes: [peer] }));
  assert.equal(fixture.projections.at(-1).tasks.find(({ id }) => id === peer.entityId)?.title, peer.payload.title);
  assert.deepEqual(saved.get(uid).pending, []);
  assert.equal(coordinator.getStatus().kind, 'idle');
  assertSingleFlight(http);
});

test('an unrelated rejected fetch error does not start automatic retry', async (t) => {
  const clock = fakeSyncClock();
  const fixture = scheduledSync(t, clock, 'device-unrelated-error');
  const { coordinator, http, saved, uid } = fixture;
  await settleInitialPull(fixture);
  coordinator.observeLocalSnapshot(snapshot([task('unrelated-error-edit')]), 'local');
  await tick();
  assertRequestTimes(http, [0, 0]);
  const edit = http.requests[1];
  const [operation] = edit.body.operations;
  assertTaskCommand(operation, 'unrelated-error-edit', null, { title: 'unrelated-error-edit' });
  assert.equal(edit.body.operations.length, 1);
  await http.reject(edit, new Error('Unexpected adapter error'));
  await clock.advanceBy(120_000);
  assertRequestTimes(http, [0, 0], 'only an eligible transient failure should start a retry timer');
  assert.deepEqual(saved.get(uid).pending, [operation]);
  assertSingleFlight(http);
});

test('account transport preserves local validation errors and synchronous fetch adapter exceptions', async () => {
  const { createAccountSyncTransport } = loadTypeScriptModule(clientPath);
  const programmingError = new TypeError('Broken synchronous adapter');
  let fetchCalls = 0;
  const transport = createAccountSyncTransport(() => {
    fetchCalls += 1;
    throw programmingError;
  });
  const request = {
    protocolVersion: 1, requestId: 'local-error', expectedUid: 'scheduled-account', deviceId: 'device-local-error', cursor: null, operations: [],
  };
  await assert.rejects(transport.sync({ ...request, expectedUid: '' }), { code: 'INVALID_FIELD' });
  assert.equal(fetchCalls, 0, 'local validation fails before starting fetch');
  await assert.rejects(transport.sync(request), (error) => error === programmingError);
  assert.equal(fetchCalls, 1, 'the valid request reaches the synchronous adapter');
});

for (const { status, storageDelay } of [
  { status: 200, storageDelay: 0 },
  { status: 503, storageDelay: 0 },
  { status: 503, storageDelay: 3_000 },
  { status: 503, storageDelay: 7_000 },
]) {
  const lateSave = storageDelay > 0 ? ` with a ${storageDelay} ms storage delay` : '';
  test(`storage recovery during a held foreground pull preserves delivery and status after HTTP ${status}${lateSave}`, async (t) => {
    const clock = fakeSyncClock();
    const allowSave = deferred();
    let failNextSave = false;
    let failedSave;
    let heldSave;
    const fixture = scheduledSync(t, clock, `device-busy-storage-${status}`, foreground, async ({ pending }) => {
      if (failNextSave) {
        failNextSave = false;
        failedSave = structuredClone(pending);
        throw new Error('Synthetic storage write failure');
      }
      if (storageDelay > 0 && pending.length > 0 && !heldSave) {
        heldSave = structuredClone(pending);
        await allowSave.promise;
      }
    });
    t.after(() => allowSave.resolve());
    const { coordinator, http, saved, uid, projections } = fixture;
    const original = task('busy-storage-edit', 'Before the edit');
    const edited = { ...original, title: 'Edit recovered during the pull' };
    await settleInitialPull(fixture, [taskChange(original, 1)]);
    await clock.advanceBy(30_000);
    const starts = [0, 30_000];
    assertRequestTimes(http, starts);
    const pull = http.requests[1];
    assert.deepEqual(pull.body.operations, []);

    failNextSave = true;
    coordinator.observeLocalSnapshot(snapshot([edited]), 'local');
    await tick();
    assert.equal(failedSave?.length, 1, 'the edit must reach the failing save');
    const [operation] = failedSave;
    assertTaskCommand(operation, edited.id, 1, { title: edited.title });
    assert.ok(operation.operationId);
    assert.deepEqual(saved.get(uid).pending, [], 'the failed save leaves the edit undurable');

    coordinator.retryStorage();
    coordinator.retryStorage();
    await clock.advanceBy(317);
    assertRequestTimes(http, starts, 'storage recovery signals cannot overlap the held pull');

    const backoff = status === 503;
    const showsRetry = () => coordinator.getStatus().retryingAccountChanges ?? false;
    await http.reply(pull, status, backoff ? unavailable : response(pull.body));
    if (storageDelay > 0) {
      assert.deepEqual(heldSave, [operation], 'the recovered edit reaches the pending storage write');
      await clock.advanceBy(storageDelay);
      assert.deepEqual(saved.get(uid).pending, [], 'the unfinished recovery write leaves the edit undurable');
      assertRequestTimes(http, starts, 'no retry may start while the recovery save is held');
      allowSave.resolve();
      await tick();
      await clock.advanceBy(0);
    }
    assert.deepEqual(saved.get(uid).pending, [operation], 'the recovered save durably retains the original edit');
    const observedRetry = { afterSave: showsRetry() };
    const waitsAfterSave = backoff && storageDelay < 5_000;
    if (waitsAfterSave) {
      assert.equal(coordinator.getStatus().kind, 'offline');
      await clock.advanceBy(4_999 - storageDelay);
      assertRequestTimes(http, starts, 'no delivery before five seconds from the 503 response');
      observedRetry.beforeDeadline = showsRetry();
      await clock.advanceBy(1);
    }
    starts.push(pull.completedAt + (backoff ? Math.max(5_000, storageDelay) : 0));
    assertRequestTimes(http, starts, 'one delivery starts at the 503 deadline or when the late save commits');
    const delivery = http.requests[2];
    assert.equal(delivery.body.expectedUid, uid);
    assert.deepEqual(delivery.body.operations, [operation], 'delivery carries only the original operation');
    assert.deepEqual(delivery.durablePending, [operation], 'the edit is already durable when the transport starts');
    observedRetry.deliveryStarted = showsRetry();

    await clock.advanceBy(10_000);
    assertRequestTimes(http, starts, 'the held delivery cannot trigger another sync');
    assert.deepEqual(saved.get(uid).pending, [operation], 'the edit stays durable until acknowledgement');
    observedRetry.beforeAck = showsRetry();
    await http.reply(delivery, 200, ackWithEcho(delivery.body, 2));
    observedRetry.afterAck = showsRetry();
    assert.equal(coordinator.getStatus().kind, 'idle');
    assert.deepEqual(saved.get(uid).pending, []);
    assert.equal(projections.at(-1).tasks.find(({ id }) => id === edited.id)?.title, edited.title);

    await clock.advanceBy(29_999);
    assertRequestTimes(http, starts);
    await clock.advanceBy(1);
    starts.push(delivery.completedAt + 30_000);
    assertRequestTimes(http, starts, 'the ACK restarts the healthy pull interval');
    const healthyPull = http.requests[3];
    assert.deepEqual(healthyPull.body.operations, []);
    assertNoDeliveryAfterAck(http, delivery, operation.operationId);
    await http.reply(healthyPull, 200, response(healthyPull.body));
    assertSingleFlight(http);

    // Check the captured status after proving delivery even when the status is missing.
    assert.deepEqual(observedRetry, {
      afterSave: backoff,
      ...(waitsAfterSave ? { beforeDeadline: true } : {}),
      deliveryStarted: backoff,
      beforeAck: backoff,
      afterAck: false,
    }, 'retry status tracks newly durable work through backoff and clears on its ACK');
  });
}

test('a recovered ACK after a 503 retry clears backoff and starts the healthy pull interval', async (t) => {
  const clock = fakeSyncClock();
  const original = task('ack-storage-edit', 'Before ACK recovery');
  const edited = { ...original, title: 'Acknowledged despite the failed local save' };
  const taskKey = `task:${original.id}`;
  let failAckSave = false;
  let rejectedAckSave = false;
  const fixture = scheduledSync(t, clock, 'device-ack-storage', foreground, ({ pending, revisions }) => {
    if (failAckSave && pending.length === 0 && revisions[taskKey] === 2) {
      failAckSave = false;
      rejectedAckSave = true;
      throw new Error('Synthetic ACK storage write failure');
    }
  });
  const { coordinator, http, saved, uid } = fixture;
  await settleInitialPull(fixture, [taskChange(original, 1)]);
  coordinator.observeLocalSnapshot(snapshot([edited]), 'local');
  await tick();
  const starts = [0, 0];
  assertRequestTimes(http, starts);
  const attempt = http.requests[1];
  const [operation] = attempt.body.operations;
  assertTaskCommand(operation, edited.id, 1, { title: edited.title });
  assert.ok(operation.operationId);
  assert.deepEqual(attempt.durablePending, [operation]);

  await clock.advanceBy(317);
  await http.reply(attempt, 503, unavailable);
  assert.equal(coordinator.getStatus().kind, 'offline');
  assert.equal(coordinator.getStatus().retryingAccountChanges, true);
  await clock.advanceBy(4_999);
  assertRequestTimes(http, starts, 'the first network failure starts a five-second backoff');
  await clock.advanceBy(1);
  starts.push(attempt.completedAt + 5_000);
  assertRequestTimes(http, starts);
  const retry = http.requests[2];
  assert.equal(retry.body.expectedUid, uid);
  assert.deepEqual(retry.body.operations, [operation], 'the retry carries the original operation unchanged');

  await clock.advanceBy(211);
  failAckSave = true;
  await http.reply(retry, 200, ackWithEcho(retry.body, 2));
  assert.equal(rejectedAckSave, true, 'the matching ACK reached the failing save of revision 2 and the drained queue');
  assert.deepEqual(saved.get(uid).pending, [operation], 'the failed ACK save leaves the old queue durable');
  assert.equal(saved.get(uid).revisions[taskKey], 1);
  await clock.advanceBy(7_000);
  assertRequestTimes(http, starts, 'no request starts while ACK persistence needs recovery');

  coordinator.retryStorage();
  await clock.advanceBy(0);
  const settledAt = clock.now;
  const recovered = saved.get(uid);
  assert.deepEqual(recovered.pending, [], 'storage recovery durably drains the acknowledged operation');
  assert.equal(recovered.revisions[taskKey], 2);
  assert.deepEqual(recovered.projectionAcknowledgements?.filter(({ operationId }) => operationId === operation.operationId), [{
    operationId: operation.operationId, entity: 'task', entityId: edited.id, kind: 'upsert', revision: 2,
  }], 'storage recovery persists the matching ACK exactly once');
  const { kind, reason, retryingAccountChanges } = coordinator.getStatus();
  await clock.advanceBy(29_999);
  const startsBeforeBoundary = http.requests.map(({ at }) => at);
  await clock.advanceBy(1);
  assert.deepEqual({
    kind, reason, retrying: retryingAccountChanges ?? false,
    startsBeforeBoundary, startsAtBoundary: http.requests.map(({ at }) => at),
  }, {
    kind: 'idle', reason: undefined, retrying: false,
    startsBeforeBoundary: starts, startsAtBoundary: [...starts, settledAt + 30_000],
  }, 'a durable ACK clears the stale failure and sends exactly one healthy pull after 30 seconds');
  const healthyPull = http.requests[3];
  assert.equal(healthyPull.body.expectedUid, uid);
  assert.deepEqual(healthyPull.body.operations, []);
  assertNoDeliveryAfterAck(http, retry, operation.operationId);
  await http.reply(healthyPull, 200, response(healthyPull.body));
  assert.equal(coordinator.getStatus().kind, 'idle');
  assertSingleFlight(http);
});

for (const ineligible of [{ visible: false, online: true }, { visible: true, online: false }]) {
  const label = ineligible.visible ? 'offline' : 'hidden';
  test(`automatic sync stops while ${label} and coalesces focus and resume events during a request`, async (t) => {
    const clock = fakeSyncClock();
    const fixture = scheduledSync(t, clock, `device-${label}`, ineligible);
    const { coordinator, http } = fixture;
    assert.equal(typeof coordinator.observeEnvironment, 'function', 'public environment observation must be available');
    await tick();
    assertRequestTimes(http, [], `${label} blocks an automatic bootstrap request`);
    coordinator.observeEnvironment(foreground);
    await settleInitialPull(fixture);
    await clock.advanceBy(29_999);
    assert.ok(clock.pending > 0, 'observe the scheduled healthy timer before cancellation');
    coordinator.observeEnvironment(ineligible);
    assert.equal(clock.pending, 0, `${label} cancels the healthy timer immediately`);
    coordinator.refresh();
    await clock.advanceBy(60_001);
    assertRequestTimes(http, [0], `${label} prevents the existing healthy timer and automatic focus refresh`);

    coordinator.observeEnvironment(foreground);
    await tick();
    assertRequestTimes(http, [0, 90_000], 'eligible idle transition resumes without moving the clock');
    await http.reply(http.requests.at(-1), 503, unavailable);
    assert.equal(coordinator.getStatus().kind, 'offline');
    await clock.advanceBy(4_999);
    assert.ok(clock.pending > 0, 'observe the scheduled backoff timer before cancellation');
    coordinator.observeEnvironment(ineligible);
    assert.equal(clock.pending, 0, `${label} cancels the backoff timer immediately`);
    coordinator.refresh();
    await clock.advanceBy(1);
    assertRequestTimes(http, [0, 90_000], `${label} prevents the existing backoff timer`);

    coordinator.observeEnvironment(foreground);
    await tick();
    const starts = [0, 90_000, 95_000];
    assertRequestTimes(http, starts, 'eligible idle transition immediately recovers the retry');
    const held = http.requests.at(-1);
    // These events occur while the retry owns the flight and at the old timer's boundary.
    coordinator.observeEnvironment({ visible: false, online: false });
    coordinator.observeEnvironment({ visible: true, online: false });
    coordinator.refresh();
    coordinator.observeEnvironment(foreground);
    coordinator.observeEnvironment(foreground);
    coordinator.refresh();
    await clock.advanceBy(120_000);
    assertRequestTimes(http, starts, 'a slow flight must not accumulate parallel requests');
    await http.reply(held, 200, response(held.body));
    starts.push(held.completedAt);
    assertRequestTimes(http, starts, 'busy eligibility edges yield one deferred resume after completion');
    const resumed = http.requests.at(-1);
    await http.reply(resumed, 503, unavailable);
    assert.equal(coordinator.getStatus().kind, 'offline');
    await clock.advanceBy(4_999);
    assertRequestTimes(http, starts, 'no accumulated burst after the deferred resume fails');
    await clock.advanceBy(1);
    starts.push(resumed.completedAt + 5_000);
    assertRequestTimes(http, starts, 'a failure after the successful flight starts a fresh retry interval');
    const finishedWhileIneligible = http.requests.at(-1);
    coordinator.observeEnvironment(ineligible);
    await http.reply(finishedWhileIneligible, 200, response(finishedWhileIneligible.body));
    assert.equal(coordinator.getStatus().kind, 'idle', 'the current identity may consume its in-flight response');
    assert.equal(clock.pending, 0, 'a response while ineligible must not schedule a follow-up');
    await clock.advanceBy(60_000);
    assertRequestTimes(http, starts);
    assertSingleFlight(http);
  });
}

for (const [label, environment] of Object.entries({
  foreground,
  hidden: { visible: false, online: true },
  offline: { visible: true, online: false },
})) {
  test(`automatic sync resumes after a later durable save while ${label}`, async (t) => {
    const clock = fakeSyncClock();
    const allowSave = deferred();
    let storage = 'ready';
    let rejected;
    let held;
    const fixture = scheduledSync(t, clock, `device-storage-${label}`, foreground, async ({ pending }) => {
      if (storage === 'reject') {
        rejected = structuredClone(pending);
        throw new Error('Synthetic storage write failure');
      }
      if (storage === 'hold') {
        held = structuredClone(pending);
        await allowSave.promise;
      }
    });
    t.after(() => allowSave.resolve());
    const { coordinator, http, saved, uid } = fixture;
    const first = task('first-edit', 'First account task');
    const second = task('later-edit', 'Second account task');
    await settleInitialPull(fixture, [first, second].map(({ id, title }) => ({
      entity: 'task', entityId: id, revision: 1, deleted: false, payload: remoteTask(id, title),
    })));
    assert.deepEqual(saved.get(uid).pending, []);

    const firstEdit = { ...first, title: 'Edit from the failed save' };
    storage = 'reject';
    coordinator.observeLocalSnapshot(snapshot([firstEdit, second]), 'local');
    await tick();
    assert.equal(rejected?.length, 1, 'the first edit must reach the failing storage boundary');
    assertTaskCommand(rejected[0], first.id, 1, { title: firstEdit.title });
    assert.deepEqual(saved.get(uid).pending, [], 'the failed edit is still undurable');
    assertRequestTimes(http, [0], 'the failed edit cannot reach the transport');

    if (environment !== foreground) coordinator.observeEnvironment(environment);
    const laterEdit = { ...second, title: 'Edit from the successful save' };
    storage = 'hold';
    coordinator.observeLocalSnapshot(snapshot([firstEdit, laterEdit]), 'local');
    await tick();
    assert.equal(held?.length, 2, 'the distinct later edit must try to save both operations');
    const [retained, added] = held;
    assert.deepEqual(retained, rejected[0], 'the first edit retains its original operation identity and payload');
    assertTaskCommand(added, second.id, 1, { title: laterEdit.title });
    assert.ok(retained.operationId && added.operationId && retained.operationId !== added.operationId);
    assert.deepEqual(saved.get(uid).pending, []);
    assertRequestTimes(http, [0], 'an unfinished save cannot authorize a send');

    storage = 'ready';
    allowSave.resolve();
    await tick();
    assert.deepEqual(saved.get(uid).pending, held, 'both edits are now durable');
    if (environment !== foreground) {
      await clock.advanceBy(60_000);
      assertRequestTimes(http, [0], `${label} still blocks sending the saved edits`);
      coordinator.observeEnvironment(foreground);
      await tick();
    }
    assertRequestTimes(http, [0, clock.now], 'both durable edits resume as soon as the account is eligible');
    const delivery = http.requests[1];
    assert.equal(delivery.body.expectedUid, uid);
    assert.deepEqual(delivery.body.operations, held);
    await http.reply(delivery, 200, ackWithEcho(delivery.body, 2));
    assert.deepEqual(saved.get(uid).pending, [], 'the matching ACKs drain both operations');
    assert.equal(coordinator.getStatus().kind, 'idle');
    assertSingleFlight(http);
  });
}

for (const terminal of ['conflict', 'paused']) {
  test(`automatic sync preserves pending work in ${terminal} state`, async (t) => {
    const clock = fakeSyncClock();
    const fixture = scheduledSync(t, clock, `device-${terminal}`);
    const { coordinator, http, saved, uid } = fixture;
    const existing = { entity: 'task', entityId: 'terminal-edit', revision: 1, deleted: false, payload: remoteTask('terminal-edit', 'Server title') };
    await settleInitialPull(fixture, [existing]);
    coordinator.observeLocalSnapshot(snapshot([task('terminal-edit', 'Retain this edit')]), 'local');
    await tick();
    assertRequestTimes(http, [0, 0]);
    const edit = http.requests[1];
    const [operation] = edit.body.operations;
    assertTaskCommand(operation, 'terminal-edit', 1, { title: 'Retain this edit' });
    if (terminal === 'conflict') {
      await http.reply(edit, 409, response(edit.body, { conflicts: [{ operationId: operation.operationId, entityId: operation.entityId, baseRevision: 1, serverRecord: { ...existing, revision: 2 } }] }));
    } else {
      await http.reply(edit, 400, { code: 'INVALID_ENVELOPE', retryable: false });
    }
    assert.equal(coordinator.getStatus().kind, terminal);
    assert.deepEqual(saved.get(uid).pending.map(({ operationId }) => operationId), [operation.operationId]);
    if (terminal === 'paused') {
      const later = task('paused-later-edit', 'Save locally during a server pause');
      coordinator.observeLocalSnapshot(snapshot([task('terminal-edit', 'Retain this edit'), later]), 'local');
      await tick();
      const pending = saved.get(uid).pending;
      assert.equal(pending.length, 2, 'a new edit still saves locally after a nonretryable response');
      assert.deepEqual(pending[0], operation);
      assertTaskCommand(pending[1], later.id, null, { title: later.title });
      assertRequestTimes(http, [0, 0], 'a successful local save must preserve a nonretryable server pause');
      assert.equal(coordinator.getStatus().kind, terminal);
    }
    coordinator.observeEnvironment({ visible: false, online: false });
    coordinator.observeEnvironment(foreground);
    coordinator.refresh();
    await clock.advanceBy(120_000);
    assertRequestTimes(http, [0, 0]);
    assert.equal(coordinator.getStatus().kind, terminal);
  });
}

for (const exit of ['sign-out', 'account switch', 'dispose']) {
  test(`automatic sync abandons a queued resume and fences a late response after ${exit}`, async (t) => {
    const clock = fakeSyncClock();
    const fixture = scheduledSync(t, clock, 'device-exit');
    const { coordinator, http, projections, saved, uid } = fixture;
    await settleInitialPull(fixture);
    await clock.advanceBy(30_000);
    assertRequestTimes(http, [0, 30_000]);
    const oldPull = http.requests[1];
    coordinator.observeEnvironment({ visible: false, online: true });
    coordinator.observeEnvironment(foreground);
    await tick();
    assertRequestTimes(http, [0, 30_000], 'the old identity still owns a held request');

    const nextUid = 'new-scheduled-account';
    if (exit === 'dispose') coordinator.dispose();
    else coordinator.observeIdentity({ uid: exit === 'account switch' ? nextUid : null, generation: 2, verified: exit === 'account switch' });

    if (exit === 'account switch') {
      await tick();
      assert.deepEqual(http.requests.map(({ body }) => body.expectedUid), [uid, uid, nextUid], 'an unresolved old request must not block the new identity');
      const newPull = http.requests.at(-1);
      const own = { entity: 'task', entityId: 'new-only', revision: 1, deleted: false, payload: remoteTask('new-only') };
      await http.reply(newPull, 200, response(newPull.body, { changes: [own] }));
      assert.deepEqual(projections.at(-1).tasks.map(({ id }) => id), ['new-only']);
      await clock.advanceBy(11);
    }
    const oldSaved = structuredClone(saved.get(uid));
    const projectionCount = projections.length;
    const late = { entity: 'task', entityId: 'old-only', revision: 1, deleted: false, payload: remoteTask('old-only') };
    await http.reply(oldPull, 200, response(oldPull.body, { changes: [late] }));
    assert.deepEqual(saved.get(uid), oldSaved, 'late reply must not persist superseded work');
    assert.equal(projections.length, projectionCount, 'the stale response cannot publish a projection');

    if (exit === 'account switch') {
      assert.deepEqual(coordinator.getStatus(), { kind: 'idle', uid: nextUid, generation: 2 });
      await clock.advanceBy(29_988);
      assertRequestTimes(http, [0, 30_000, 30_000]);
      await clock.advanceBy(1);
      assertRequestTimes(http, [0, 30_000, 30_000, 60_000], 'a late old response must not replace the new identity timer');
      assert.deepEqual(http.requests.map(({ body }) => body.expectedUid), [uid, uid, nextUid, nextUid]);
    } else {
      await clock.advanceBy(120_000);
      assertRequestTimes(http, [0, 30_000]);
      assert.equal(projections.length, projectionCount);
      if (exit === 'sign-out') assert.deepEqual(coordinator.getStatus(), { kind: 'idle', uid: null, generation: 2 });
    }
  });
}

test('automatic sync transport monitors reject a retry spin, overlapping flights and post-ACK delivery', async () => {
  const clock = fakeSyncClock();
  const http = syncHttpTrace(clock);
  const operationId = 'positive-ack';
  const init = { body: JSON.stringify({ operations: [{ operationId }] }) };
  try {
    void http.fetch('/api/account/sync', init);
    await http.reply(http.requests[0], 503, unavailable);
    void http.fetch('/api/account/sync', init);
    assert.throws(() => assertRequestTimes(http, [0]), /sync starts at the permitted times/);
    void http.fetch('/api/account/sync', init);
    assert.throws(() => assertSingleFlight(http), /at most one observed HTTP request/);
    await http.reply(http.requests[2], 200, {});
    void http.fetch('/api/account/sync', init);
    assert.throws(() => assertNoDeliveryAfterAck(http, http.requests[2], operationId), /never be delivered again/);
  } finally {
    await http.close();
  }
});

test('automatic sync teardown cancels a scheduled healthy pull immediately', async (t) => {
  const clock = fakeSyncClock();
  const fixture = scheduledSync(t, clock, 'device-dispose-timer');
  await settleInitialPull(fixture);
  assert.ok(clock.pending > 0, 'observe a live timer before teardown');
  fixture.coordinator.dispose();
  assert.equal(clock.pending, 0);
  await clock.advanceBy(120_000);
  assertRequestTimes(fixture.http, [0]);
});

function runningTask(id) {
  return { ...task(id), timerStatus: 'running', lastTimerUpdateAt: AT };
}

function taskChange(value, revision) {
  const { reminders, ...payload } = value;
  return { entity: 'task', entityId: value.id, revision, deleted: false, payload };
}

function timerOutbox(t, initialTasks) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const requests = [];
  let changes = initialTasks.map((value) => taskChange(value, 1));
  let savedJson = null;
  let projection = null;
  let online = true;
  const start = (generation) => {
    const coordinator = createSyncCoordinator({
      deviceId: 'timer-fixture-device', now: () => '2026-12-27T00:00:10.000Z',
      async load() { return JSON.parse(savedJson); },
      async save(_uid, state) { savedJson = JSON.stringify(state); },
      clearRemote() {},
      applyRemote(value) { projection = structuredClone(value); },
      transport: { async sync(request) {
        requests.push(structuredClone(request));
        if (!online) throw Object.assign(new Error('offline fixture'), { code: 'UNAVAILABLE' });
        if (request.operations.length) return ackWithEcho(request, 3);
        const pulled = changes;
        changes = [];
        return response(request, { changes: pulled });
      } },
    });
    t.after(() => coordinator.dispose());
    coordinator.observeIdentity({ uid: 'timer-fixture-account', generation, verified: true });
    return coordinator;
  };
  return {
    requests, start,
    setOnline(value) { online = value; },
    queuePull(...value) { changes = value; },
    projected(id) { return projection?.tasks.find((value) => value.id === id); },
    saved() { return JSON.parse(savedJson); },
  };
}

function sentOperations(fixture, from) {
  return fixture.requests.slice(from).flatMap((request) => request.operations);
}

function assertTaskCommand(operation, id, baseRevision, fields) {
  assert.ok(operation, `reached the outbound command for ${id}`);
  assert.deepEqual([operation.entity, operation.kind, operation.entityId, operation.baseRevision], ['task', 'upsert', id, baseRevision]);
  for (const [field, value] of Object.entries(fields)) {
    assert.deepEqual(operation.payload[field], value, `${id} wire payload ${field}`);
  }
}

test('rename sends only B with or without a real unrelated 60→50 tick', async (t) => {
  for (const tickA of [false, true]) {
    await t.test(tickA ? 'real tick before rename' : 'rename alone control', async (t) => {
      const a = runningTask('timer-a');
      const b = task('rename-b');
      const fixture = timerOutbox(t, [a, b]);
      const coordinator = fixture.start(1);
      await eventually(() => coordinator.getStatus().kind === 'idle' && fixture.projected(a.id)?.remainingSec === 60
        && fixture.projected(b.id)?.title === b.title, 'bootstrap projects both account tasks from the transport');
      const from = fixture.requests.length;
      let localA = a;
      if (tickA) {
        const { tickTimer } = loadTypeScriptModule(timerPath);
        localA = { ...a, ...tickTimer(a, '2026-12-27T00:00:10.000Z') };
        assert.equal(localA.remainingSec, 50, 'the real timer step changes A from 60 to 50 seconds');
        assert.equal(localA.timerStatus, 'running');
        coordinator.observeLocalSnapshot(snapshot([localA, b]), 'timer');
        await coordinator.retry();
        assert.ok(fixture.requests.length > from, 'the tick-only observation reached a transport barrier');
        assert.deepEqual(sentOperations(fixture, from), [], 'only the remaining time advanced before the rename');
      }

      const title = 'B renamed';
      coordinator.observeLocalSnapshot(snapshot([localA, { ...b, title }]), 'local');
      await eventually(() => fixture.saved()?.revisions[`task:${b.id}`] === 3
        && coordinator.getStatus().kind === 'idle', 'the B rename reaches the transport, receives its server echo and settles');
      await coordinator.retry();
      const operations = sentOperations(fixture, from);
      assertTaskCommand(operations.find((operation) => operation.entityId === b.id), b.id, 1, { id: b.id, title, remainingSec: 60, timerStatus: 'idle' });
      assert.deepEqual(operations.map((operation) => [operation.entity, operation.kind, operation.entityId]), [['task', 'upsert', b.id]],
        'the recorded transport must contain exactly the B rename, including after the following pull');
    });
  }
});

test('pause, mixed tick/reset and Pomodoro transition survive offline retry and reload', async (t) => {
  const { resetTimerState, tickTimer, toggleTimerState } = loadTypeScriptModule(timerPath);
  const now = '2026-12-27T00:00:10.000Z';
  const a = runningTask('timer-a');
  const pomodoro = {
    cycles: 2, currentCycle: 0, isBreak: false, workDurationMin: 1, shortBreakMin: 2, longBreakMin: 3,
    autoStartBreakAfterFocus: false, autoStartFocusAfterBreak: false,
  };
  const focus = { ...a, timerMode: 'pomodoro', remainingSec: 10, pomodoro };
  const otherTimer = runningTask('timer-other');
  for (const { name, initial, makePatch, expected, mixedTick } of [
    { name: 'explicit pause', initial: a, makePatch: toggleTimerState, expected: { timerStatus: 'paused', remainingSec: 50, lastTimerUpdateAt: undefined } },
    { name: 'explicit reset mixed with a derived tick', initial: a, makePatch: resetTimerState, mixedTick: true,
      expected: { timerStatus: 'idle', remainingSec: 60, lastTimerUpdateAt: undefined } },
    { name: 'Pomodoro work-to-break transition', initial: focus, makePatch: tickTimer,
      expected: { timerStatus: 'paused', remainingSec: 120, originalDurationSec: 120, lastTimerUpdateAt: undefined,
        pomodoro: { ...pomodoro, currentCycle: 1, isBreak: true } } },
  ]) {
    await t.test(name, async (t) => {
      const initialTasks = mixedTick ? [initial, otherTimer] : [initial];
      const fixture = timerOutbox(t, initialTasks);
      const coordinator = fixture.start(1);
      await eventually(() => coordinator.getStatus().kind === 'idle' && fixture.projected(initial.id)?.timerStatus === 'running'
        && (!mixedTick || fixture.projected(otherTimer.id)?.remainingSec === 60), 'bootstrap projects the running account timer(s)');
      const from = fixture.requests.length;
      const before = mixedTick ? { ...initial, ...tickTimer(initial, now) } : initial;
      const peers = mixedTick ? [{ ...otherTimer, ...tickTimer(otherTimer, now) }] : [];
      if (mixedTick) {
        assert.equal(before.remainingSec, 50, 'A ticks before the explicit reset');
        assert.equal(peers[0].remainingSec, 50, 'the other timer advances too');
        coordinator.observeLocalSnapshot(snapshot([before, ...peers]), 'timer');
      }
      const command = { ...before, ...makePatch(before, now) };
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map((field) => [field, command[field]])), expected, 'the timer action reaches its expected local state');
      fixture.setOnline(false);
      // A Pomodoro phase change is a semantic observation at the coordinator boundary.
      coordinator.observeLocalSnapshot(snapshot([command, ...peers]), 'local');
      await eventually(() => coordinator.getStatus().kind === 'offline'
        && sentOperations(fixture, from).some((operation) => operation.entityId === initial.id), 'the command reaches an offline transport attempt');
      const attempted = sentOperations(fixture, from);
      const original = attempted.find((operation) => operation.entityId === initial.id);
      assertTaskCommand(original, initial.id, 1, { id: initial.id, ...expected });
      assert.deepEqual(fixture.saved().pending, attempted, 'the failed flight remains durably queued');

      await coordinator.retry();
      assert.equal(coordinator.getStatus().kind, 'offline');
      assert.deepEqual(sentOperations(fixture, from), [...attempted, ...attempted], 'manual retry sends exactly the same stored commands');
      coordinator.dispose();
      fixture.setOnline(true);
      const afterReload = fixture.requests.length;
      const restarted = fixture.start(2);
      await eventually(() => restarted.getStatus().kind === 'idle' && fixture.saved()?.revisions[`task:${initial.id}`] === 3
        && fixture.saved().pending.length === 0, 'a fresh coordinator reloads and acknowledges the durable command');
      assert.deepEqual(sentOperations(fixture, afterReload), attempted, 'reload sends exactly the persisted commands, with their operation IDs intact');
      assert.equal(fixture.projected(initial.id)?.timerStatus, expected.timerStatus, 'the ACK projects the same timer state after reload');
      assert.equal(fixture.projected(initial.id)?.remainingSec, expected.remainingSec);
      assert.deepEqual(attempted, [original], 'only the semantic command for A is present, even when another timer ticked');
    });
  }
});

test('reordered keys and unchanged pulls do not create upserts', async (t) => {
  const reverseKeys = (value) => Object.fromEntries(Object.entries(value).reverse());
  const b = { ...task('rename-b'), timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false } };
  for (const [name, reordered] of [
    ['top-level keys and unchanged pull', reverseKeys(b)],
    ['nested timer-control keys and unchanged pull', { ...b, timerControls: reverseKeys(b.timerControls) }],
  ]) {
    await t.test(name, async (t) => {
      const fixture = timerOutbox(t, [b]);
      const coordinator = fixture.start(1);
      await eventually(() => coordinator.getStatus().kind === 'idle' && fixture.projected(b.id)?.title === b.title, 'the account bootstrap reaches the task');
      const from = fixture.requests.length;
      assert.notEqual(JSON.stringify(b), JSON.stringify(reordered), 'the equivalent fixture has a different key insertion order');
      coordinator.observeLocalSnapshot(snapshot([reordered]), 'local');
      fixture.queuePull(taskChange(b, 1));
      await coordinator.retry();
      assert.ok(fixture.requests.length > from, 'the observer reaches a transport barrier');
      assert.deepEqual(sentOperations(fixture, from), [], 'neither reordered keys nor the unchanged pull produces any wire operation');
    });
  }
});

test('a peer pause survives a derived local tick and unrelated rename', async (t) => {
  const { tickTimer } = loadTypeScriptModule(timerPath);
  const a = runningTask('timer-a');
  const b = task('rename-b');
  const fixture = timerOutbox(t, [a, b]);
  const coordinator = fixture.start(1);
  await eventually(() => coordinator.getStatus().kind === 'idle' && fixture.projected(a.id)?.timerStatus === 'running', 'the account bootstrap reaches the running timer');
  const from = fixture.requests.length;
  const drift = { ...a, ...tickTimer(a, '2026-12-27T00:00:10.000Z') };
  assert.equal(drift.remainingSec, 50);
  coordinator.observeLocalSnapshot(snapshot([drift, b]), 'timer');
  coordinator.observeLocalSnapshot(snapshot([drift, { ...b, title: 'B during peer pause' }]), 'local');
  const paused = { ...a, timerStatus: 'paused', remainingSec: 37, lastTimerUpdateAt: undefined };
  fixture.queuePull(taskChange(paused, 2));
  await eventually(() => fixture.saved()?.revisions[`task:${b.id}`] === 3 && coordinator.getStatus().kind === 'idle', 'the unrelated rename supplies a positive wire control');
  await coordinator.retry();
  assert.ok(fixture.requests.slice(from).some((request) => request.operations.length === 0), 'the peer pause reached a subsequent pull-only transport flight');
  const projected = fixture.projected(a.id);
  assert.deepEqual([projected?.timerStatus, projected?.remainingSec], ['paused', 37], 'the authoritative peer pause replaces the local running display state');
  assert.equal(tickTimer(projected, '2026-12-27T00:00:30.000Z'), null, 'advancing the clock after peer pause does not resume A');
  assert.equal(fixture.saved().revisions[`task:${a.id}`], 2, 'A retains the peer revision');
  const operations = sentOperations(fixture, from);
  assertTaskCommand(operations.find((operation) => operation.entityId === b.id), b.id, 1, { title: 'B during peer pause' });
  assert.deepEqual(operations.map((operation) => operation.entityId), [b.id], 'the local drift is never published against the peer timer');
});

test('an undone pre-ACK create never becomes a later delete, while a retained deletion is delivered', async (t) => {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const flights = [];
  const created = deferred();
  let bootstrapped = false;
  let delayedFirstDraftCreate = false;
  const coordinator = createSyncCoordinator({
    deviceId: 'undo-device', load: async () => null, save: async () => {}, clearRemote: () => {}, applyRemote: () => {}, now: () => AT,
    transport: { sync(request) {
      flights.push(structuredClone(request));
      if (request.operations.length === 0 && !bootstrapped) {
        bootstrapped = true;
        return Promise.resolve(response(request, { changes: [{ entity: 'task', entityId: 'retained', revision: 5, deleted: false, payload: remoteTask('retained', 'Retained deletion') }] }));
      }
      if (request.operations.length === 0) return Promise.resolve(response(request));
      if (!delayedFirstDraftCreate && request.operations[0].kind === 'upsert' && request.operations[0].entityId === 'draft') {
        delayedFirstDraftCreate = true;
        return created.promise;
      }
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
  await eventually(() => coordinator.getStatus().kind === 'idle' && coordinator.getDurableState()?.pending.length === 0, 'after the retained delete ACK, delivery settles with no paused state or queued operation');
});

test('a deferred delete replay identifies only its own canonical tombstone', async (t) => {
  const cases = [
    { name: 'exact materialized delete' },
    { name: 'newer tombstone of the same key', newerPeerTombstone: true },
    { name: 'exact materialized delete with create ACK first', releaseFirst: true },
    { name: 'newer tombstone with create ACK first', releaseFirst: true, newerPeerTombstone: true },
    { name: 'newer live peer task with create ACK first', releaseFirst: true, newerPeerLive: true },
    { name: 'create ACK while the canonical delete is queued', releaseFirst: true, holdPeerDelete: true },
  ];
  for (const { name, newerPeerTombstone, newerPeerLive, releaseFirst, holdPeerDelete } of cases) {
    await t.test(name, async (t) => {
      const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
      const { readSyncState, writeSyncState } = loadTypeScriptModule(storagePath);
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
      const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      const cells = new Map();
      let lockTail = Promise.resolve();
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
        getItem: (key) => cells.get(key) ?? null,
        setItem: (key, value) => cells.set(key, String(value)),
        removeItem: (key) => cells.delete(key),
      } } });
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request(_name, callback) {
        const write = lockTail.then(callback);
        lockTail = write.then(() => undefined, () => undefined);
        return write;
      } } } });

      const uid = 'deferred-delete-account';
      const deviceId = 'deferred-delete-device';
      const draft = task('deferred-draft');
      const companion = task('deferred-companion');
      const taskKey = `task:${draft.id}`;
      const identity = { uid, generation: 1, verified: true };
      const tombstone = { entity: 'task', entityId: draft.id, deleted: true };
      const held = deferred();
      const deletion = deferred();
      const flights = [];
      const originProjections = [];
      let nextPeerChange;
      let pullCanonicalDelete = false;
      const makeTab = (tab) => createSyncCoordinator({
        deviceId, load: readSyncState, save: writeSyncState, clearRemote() {}, now: () => AT,
        applyRemote(snapshot, evidence) { if (tab === 'A') originProjections.push({ snapshot, evidence }); },
        transport: { async sync(request) {
          flights.push({ tab, request });
          const [operation] = request.operations;
          if (!operation) {
            if (request.cursor === null) return response(request, { changes: [taskChange(companion, 1)] });
            if (tab === 'A' && pullCanonicalDelete) {
              pullCanonicalDelete = false;
              return response(request, { changes: [{ ...tombstone, revision: 6 }] });
            }
            const changes = tab === 'B' && nextPeerChange ? [nextPeerChange] : [];
            if (tab === 'B') nextPeerChange = undefined;
            return response(request, { changes });
          }
          if (operation.entityId === companion.id) return ackWithEcho(request, 8);
          if (operation.kind === 'delete') {
            if (holdPeerDelete) await deletion.promise;
            return response(request, {
              acknowledgements: [{ operationId: operation.operationId, entityId: draft.id, revision: 6 }],
              changes: [{ ...tombstone, revision: 6 }],
            });
          }
          return tab === 'A' ? held.promise : ackWithEcho(request, 5);
        } },
      });
      const a = makeTab('A');
      const b = makeTab('B');
      t.after(async () => {
        a.dispose(); b.dispose(); held.resolve(); deletion.resolve();
        await lockTail;
        for (const [name, original] of [['window', originalWindow], ['navigator', originalNavigator]]) {
          if (original) Object.defineProperty(globalThis, name, original);
          else delete globalThis[name];
        }
      });

      a.observeIdentity(identity);
      await eventually(() => a.getStatus().kind === 'idle' && originProjections.some(({ snapshot }) => (
        snapshot.tasks.some(({ id }) => id === companion.id))), 'A receives the initial account projection');
      const originFlight = () => flights.find(({ tab, request }) => tab === 'A' && request.operations.length > 0)?.request;
      a.observeLocalSnapshot(snapshot([companion, draft]), 'local');
      await eventually(() => originFlight(), 'A sends the create while its response is held');
      const [create] = originFlight().operations;
      assertTaskCommand(create, draft.id, null, { title: draft.title });
      a.observeLocalSnapshot(snapshot([companion]), 'local');
      await eventually(async () => (await readSyncState(uid))?.deferredDeletes?.some((entry) => (
        entry.entityId === draft.id && entry.creationOperationId === create.operationId)), 'A persists the delete intent against the pending create');

      b.observeIdentity(identity);
      const bWrites = () => flights.filter(({ tab, request }) => tab === 'B' && request.operations.length > 0).map(({ request }) => request.operations);
      const awaitConfirmedDelete = () => eventually(async () => b.getStatus().kind === 'idle' && (await readSyncState(uid))?.revisions[taskKey] === 6,
        'B bootstraps from shared storage and confirms the materialized deletion');
      if (holdPeerDelete) await eventually(() => bWrites().length === 2, 'B sends the materialized delete and its response is held');
      else await awaitConfirmedDelete();
      const replay = bWrites();
      assert.equal(replay.length, 2);
      assert.deepEqual(replay[0], [create]);
      const [deleteOperation] = replay[1];
      assert.equal(replay[1].length, 1);
      assert.deepEqual([deleteOperation.kind, deleteOperation.entity, deleteOperation.entityId, deleteOperation.baseRevision], ['delete', 'task', draft.id, 5]);
      assert.notEqual(deleteOperation.operationId, create.operationId);
      const releaseCreateAck = () => held.resolve(ackWithEcho(originFlight(), 5));
      if (holdPeerDelete) {
        const queued = await readSyncState(uid);
        assert.equal(queued.revisions[taskKey], 5, 'only the creation is confirmed before A’s create ACK');
        assert.deepEqual(queued.pending, [deleteOperation], 'B has queued the canonical delete while A’s create response is held');
        releaseCreateAck();
        await eventually(() => a.getDurableState()?.creationAcknowledgements.some(({ operationId }) => operationId === create.operationId)
          && !a.getDurableState().pending.some(({ operationId }) => operationId === create.operationId),
        'A consumes its create ACK while B’s delete response is still held');
        assert.equal((await readSyncState(uid)).revisions[taskKey], 5, 'the two create ACKs overlap before the delete is confirmed');
        deletion.resolve();
        await awaitConfirmedDelete();
        if (!originProjections.some(({ evidence }) => evidence.revisions[taskKey] === 6)) {
          pullCanonicalDelete = true;
          await a.retry();
        }
      }

      const confirmedDelete = await readSyncState(uid);
      assert.equal(confirmedDelete.creationAcknowledgements.find(({ operationId }) => operationId === create.operationId)?.materializedDeleteOperationId,
        deleteOperation.operationId);
      assert.deepEqual(confirmedDelete.projectionAcknowledgements.find(({ entityId }) => entityId === draft.id), {
        operationId: deleteOperation.operationId, entity: 'task', entityId: draft.id, kind: 'delete', revision: 6,
      });

      const newerPeer = newerPeerTombstone || newerPeerLive;
      const revision = newerPeer ? 7 : 6;
      const peerTitle = 'Newer task restored by a peer';
      if (newerPeer) {
        nextPeerChange = newerPeerLive ? taskChange({ ...draft, title: peerTitle }, revision) : { ...tombstone, revision };
        await b.retry();
        await eventually(async () => (await readSyncState(uid))?.revisions[taskKey] === revision, 'B commits the newer peer revision');
        if (newerPeerTombstone) {
          assert.deepEqual((await readSyncState(uid)).snapshot, confirmedDelete.snapshot,
            'the newer peer tombstone leaves the visible data identical');
        } else {
          assert.equal((await readSyncState(uid)).snapshot.tasks.find(({ id }) => id === draft.id)?.title, peerTitle);
        }
      }

      if (releaseFirst && !holdPeerDelete) {
        assert.equal(originProjections.some(({ evidence }) => evidence.revisions[taskKey] === revision), false,
          'A has not published the tombstone when its held create ACK is released');
        releaseCreateAck();
      } else if (!releaseFirst) {
        a.observeLocalSnapshot(snapshot([{ ...companion, title: 'Independent edit in A' }]), 'local');
      }
      await eventually(() => originProjections.some(({ evidence }) => evidence.revisions[taskKey] === revision), releaseFirst
        ? 'the late create ACK publishes the current tombstone in A without an unrelated save'
        : 'saving the unrelated edit publishes the current tombstone in A before releasing its response');
      const projection = originProjections.find(({ evidence }) => evidence.revisions[taskKey] === revision);
      if (!releaseFirst) {
        assert.deepEqual(flights.filter(({ tab, request }) => tab === 'A' && request.operations.length > 0).map(({ request }) => request.operations), [[create]],
          'A has received no direct response for the delete and its unrelated write is still queued');
      }
      assert.ok(flights.every(({ request }) => request.expectedUid === uid && request.deviceId === deviceId));
      const localAck = projection.evidence.localAcknowledgements.get(taskKey);
      if (!releaseFirst) releaseCreateAck();
      await eventually(() => a.getStatus().kind === 'idle' && a.getDurableState()?.pending.length === 0,
        'A processes the delayed create response and settles any pending writes');
      const originWrites = flights.filter(({ tab }) => tab === 'A').flatMap(({ request }) => request.operations);
      assert.deepEqual(originWrites.filter(({ kind }) => !releaseFirst || kind !== 'delete').map(({ entityId, kind }) => [entityId, kind]),
        releaseFirst ? [[draft.id, 'upsert']] : [[draft.id, 'upsert'], [companion.id, 'upsert']],
        'processing the late create response emits no duplicate delete or restore');
      const deleteFlights = flights.flatMap(({ tab, request }) => request.operations.filter(({ kind }) => kind === 'delete')
        .map((operation) => ({ tab, operation })));
      const deleteCommands = new Map(deleteFlights.map(({ operation }) => [operation.operationId, operation]));
      const projectedTask = projection.snapshot.tasks.find(({ id }) => id === draft.id);
      t.diagnostic(`A published r${revision}, task ${projectedTask?.title ?? 'absent'}, local ACK ${JSON.stringify(localAck) ?? 'absent'}. Delete IDs by tab: ${JSON.stringify(deleteFlights.map(({ tab, operation }) => [tab, operation.operationId]))}.`);
      assert.equal(a.getDurableState().revisions[taskKey], revision, 'the late create response cannot roll back the canonical revision');
      if (newerPeerLive) {
        assert.equal(projectedTask?.title, peerTitle, 'the first publication of the newer revision includes the live peer task');
        assert.ok(originProjections.slice(originProjections.indexOf(projection)).every(({ snapshot }) => (
          snapshot.tasks.find(({ id }) => id === draft.id)?.title === peerTitle)), 'the stale delete never hides the newer live task');
      } else {
        assert.equal(projection.snapshot.tasks.some(({ id }) => id === draft.id), false);
      }
      if (newerPeer) {
        assert.notEqual(localAck?.revision, revision, 'the original deferred intent cannot prove ownership of a newer peer revision');
      } else if (!releaseFirst) {
        assert.deepEqual(localAck, { kind: 'delete', revision }, 'A identifies the exact materialized tombstone as its own local delete');
      }
      assert.deepEqual({ deleteCommands: [...deleteCommands.values()], ...(newerPeer ? {} : { localAck }) },
        { deleteCommands: [deleteOperation], ...(newerPeer ? {} : { localAck: { kind: 'delete', revision } }) },
        'both tabs use exactly one materialized delete and A owns only its exact acknowledgement');
    });
  }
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

test('a fresh lower-generation coordinator bootstraps and acknowledges persisted work without a stale tab changing it', async (t) => {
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
  const staleAck = deferred();
  const flights = [];
  const makeTab = (tab) => createSyncCoordinator({
    deviceId: 'generation-shared-device', load: readSyncState, save: writeSyncState,
    clearRemote: () => {}, applyRemote: () => {}, now: () => AT,
    transport: { sync(request) {
      const flight = { tab, request: structuredClone(request) };
      flights.push(flight);
      if (tab === 'generation-3' && request.operations.length > 0) return staleAck.promise;
      if (tab === 'generation-1') return Promise.resolve(ackWithEcho(request, request.operations.some((operation) => operation.entityId === 'edited') ? 13 : 12));
      return Promise.resolve(ack(request, 11));
    } },
  });
  const generation3 = makeTab('generation-3');
  const generation1 = makeTab('generation-1');
  t.after(() => { generation3.dispose(); generation1.dispose(); });

  generation3.observeIdentity({ uid: 'account-a', generation: 3, verified: true });
  await eventually(() => generation3.getStatus().kind === 'idle', 'the prior verified identity establishes and persists its account baseline');
  generation3.observeLocalSnapshot(snapshot([task('persisted', 'Persisted before refresh')]), 'local');
  await eventually(() => flights.some((flight) => flight.tab === 'generation-3' && flight.request.operations.some((operation) => operation.entityId === 'persisted')), 'the generation-3 tab has a genuinely pending persisted operation');
  await eventually(async () => (await readSyncState('account-a'))?.pending.some((operation) => operation.entityId === 'persisted'), 'the pending operation is stored through the production storage and Web Locks seam');

  generation1.observeIdentity({ uid: 'account-a', generation: 1, verified: true });
  await eventually(() => flights.some((flight) => flight.tab === 'generation-1' && flight.request.operations.some((operation) => operation.entityId === 'persisted')), 'a fresh lower-generation identity performs a real bootstrap/transport rather than trusting the stale stored identity');
  await eventually(async () => (await readSyncState('account-a'))?.pending.length === 0 && generation1.getStatus().kind === 'idle', 'the fresh coordinator receives a real ACK and clears the carried pending operation');
  assert.equal(generation1.getStatus().uid, 'account-a', 'the fresh coordinator stays bound to the verified account');
  assert.equal(generation1.getStatus().generation, 1, 'the fresh coordinator keeps its verified generation rather than inheriting persisted generation 3');

  staleAck.resolve(ackWithEcho(flights.find((flight) => flight.tab === 'generation-3' && flight.request.operations.some((operation) => operation.entityId === 'persisted')).request, 12));
  await eventually(async () => (await readSyncState('account-a'))?.pending.length === 0 && generation3.getStatus().kind === 'idle', 'the delayed generation-3 acknowledgement settles without resurrecting work generation 1 already acknowledged');

  generation1.observeLocalSnapshot(snapshot([task('persisted', 'Persisted before refresh'), task('edited', 'Edited after bootstrap')]), 'local');
  await eventually(() => flights.some((flight) => flight.tab === 'generation-1' && flight.request.operations.some((operation) => operation.entityId === 'edited')), 'the fresh coordinator sends an edited operation after bootstrap');
  const postBootstrapEdit = flights.find((flight) => flight.tab === 'generation-1' && flight.request.operations.some((operation) => operation.entityId === 'edited')).request;
  assert.deepEqual(postBootstrapEdit.operations.map((operation) => [operation.entity, operation.kind, operation.entityId, operation.baseRevision]), [['task', 'upsert', 'edited', null]], 'the only post-bootstrap wire operation is newly added task B at its initial revision');
  await eventually(async () => (await readSyncState('account-a'))?.pending.length === 0 && generation1.getStatus().kind === 'idle', 'the post-bootstrap edit is genuinely acknowledged and settles');
  assert.equal(generation1.getDurableState().revisions['task:persisted'], 12, 'server echo fixes task A at its acknowledged revision without scheduling an unrelated replacement');
  assert.equal(generation1.getDurableState().revisions['task:edited'], 13, 'only task B receives the subsequent acknowledged revision');
  assert.ok(lockCalls.length > 0, 'all cross-generation durable writes use the production Web Locks seam');
  assert.equal(flights.filter((flight) => flight.tab === 'generation-1' && flight.request.operations.some((operation) => operation.entityId === 'persisted' || operation.entityId === 'edited')).every((flight) => flight.request.expectedUid === 'account-a' && flight.request.deviceId === 'generation-shared-device'), true, 'only account-matching transport requests count as bootstrap and acknowledgement evidence');

  const persistedEdit = await readSyncState('account-a');
  assert.deepEqual(persistedEdit.projectionAcknowledgements?.find((receipt) => receipt.entityId === 'edited'), {
    operationId: postBootstrapEdit.operations[0].operationId, entity: 'task', entityId: 'edited', kind: 'upsert', revision: 13,
  }, 'the correlated ACK survives storage with its exact revision and no task payload');
});

test('optional projection ACK evidence preserves the outbox and a newer receipt across stale saves', async (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const cells = new Map();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
    getItem(key) { return cells.get(key) ?? null; },
    setItem(key, value) { cells.set(key, String(value)); },
  } } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: {
    async request(_name, callback) { return callback(); },
  } } });
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window; else Object.defineProperty(globalThis, 'window', savedWindow);
    if (savedNavigator === undefined) delete globalThis.navigator; else Object.defineProperty(globalThis, 'navigator', savedNavigator);
  });

  const { readSyncState, writeSyncState } = loadTypeScriptModule(storagePath);
  const uid = 'ack-storage-fixture-account';
  const storageKey = 'timetag-sync-v1:ack-storage-fixture-account';
  const queued = {
    operationId: 'queued-edit', entity: 'task', entityId: 'queued-task', kind: 'upsert',
    baseRevision: null, occurredAt: AT, payload: remoteTask('queued-task', 'Keep queued'),
  };
  const older = { operationId: 'earlier-ack', entity: 'task', entityId: 'edited-task', kind: 'upsert', revision: 5 };
  const newer = { ...older, operationId: 'later-ack', revision: 9 };
  const todoDelete = { operationId: 'todo-delete-ack', entity: 'todo', entityId: 'removed-todo', kind: 'delete', revision: 8 };
  const legacy = {
    version: 1, uid, generation: 1, deviceId: 'ack-storage-fixture-device', cursor: 'cursor-5',
    snapshot: snapshot([task(older.entityId)]), revisions: { 'task:edited-task': 5 },
    pending: [queued], conflicts: [], settledOperationIds: [older.operationId],
  };

  cells.set(storageKey, JSON.stringify(legacy));
  const legacyRead = await readSyncState(uid);
  assert.deepEqual(legacyRead.pending, [queued], 'an old envelope still restores the exact queued command');
  assert.deepEqual(legacyRead.projectionAcknowledgements ?? [], [], 'a settled operation ID alone is not projection proof');

  for (const [name, evidence] of [
    ['non-array field', older],
    ['wrong target type', [{ ...older, entity: 'workspace' }]],
    ['wrong command kind', [{ ...older, kind: 'merge' }]],
    ['non-positive revision', [{ ...older, revision: 0 }]],
    ['task content', [{ ...older, payload: queued.payload }]],
  ]) {
    cells.set(storageKey, JSON.stringify({ ...legacy, projectionAcknowledgements: evidence }));
    const restored = await readSyncState(uid);
    assert.deepEqual(restored.pending, [queued], `${name} leaves the exact queued command readable`);
    assert.deepEqual(restored.projectionAcknowledgements ?? [], [], `${name} supplies no projection proof`);
  }

  const oversized = Array.from({ length: 501 }, (_, index) => ({
    ...older, entityId: `history-target-${index}`, operationId: `history-ack-${index}`,
  }));
  cells.set(storageKey, JSON.stringify({ ...legacy, projectionAcknowledgements: oversized }));
  const oversizedRead = await readSyncState(uid);
  assert.deepEqual(oversizedRead.pending, [queued], 'oversized evidence leaves the exact queued command readable');
  assert.ok((oversizedRead.projectionAcknowledgements ?? []).length <= 500, 'over-limit evidence cannot restore more than 500 receipts');

  cells.set(storageKey, JSON.stringify(legacy));
  await writeSyncState(uid, { ...legacy, projectionAcknowledgements: [older] }, legacyRead);
  const staleBase = await readSyncState(uid);
  assert.deepEqual(staleBase.projectionAcknowledgements, [older], 'a valid receipt survives a save and re-read');

  await writeSyncState(uid, {
    ...staleBase, cursor: 'cursor-9', revisions: { 'task:edited-task': 9, 'todo:removed-todo': 8 },
    projectionAcknowledgements: [newer, todoDelete],
  }, staleBase);
  const advanced = await readSyncState(uid);
  assert.equal(advanced.revisions['task:edited-task'], newer.revision);
  assert.deepEqual(new Set(advanced.projectionAcknowledgements), new Set([newer, todoDelete]), 'both valid receipt types survive a save and re-read');

  const unrelated = { ...queued, operationId: 'stale-tab-edit', entityId: 'unrelated-task', payload: remoteTask('unrelated-task') };
  await writeSyncState(uid, { ...staleBase, pending: [queued, unrelated] }, staleBase);
  const merged = await readSyncState(uid);
  assert.deepEqual(new Set(merged.pending), new Set([queued, unrelated]), 'the stale save merges independent queued work');
  assert.equal(merged.revisions['task:edited-task'], newer.revision, 'the target keeps its canonical revision');
  assert.deepEqual(new Set(merged.projectionAcknowledgements), new Set([newer, todoDelete]),
    'the stale save cannot substitute the older ACK for the newer target revision or lose independent evidence');
});
