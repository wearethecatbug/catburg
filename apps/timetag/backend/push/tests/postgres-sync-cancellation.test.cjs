'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createSyncPostgresFixture } = require('../../sync/tests/postgres-fixture.cjs');

const postgresOnly = { skip: process.env.TIMETAG_SYNC_TEST_POSTGRES !== '1' };
const ORIGIN = 'https://timetag.example.test';
const START = '2026-12-26T12:00:00.000Z';
const ALICE = 'sync-cancellation-alice';
const BOB = 'sync-cancellation-bob';
const DEVICE_A = 'sync-device-a';
const DEVICE_B = 'sync-device-b';
const INSTALL_A = '11111111-1111-4111-8111-111111111111';
const INSTALL_B = '22222222-2222-4222-8222-222222222222';
const TASK_ID = 'shared-task-id';

function endpoint(token) {
  return `https://fcm.googleapis.com/fcm/send/${token.repeat(128)}`;
}

function at(minute) {
  return new Date(Date.parse(START) + minute * 60_000).toISOString();
}

function schedule(instant, cadence = 'once') {
  return {
    cadence,
    localDate: instant.slice(0, 10),
    localTime: instant.slice(11, 16),
    timeZone: 'UTC',
    nextOccurrenceAt: instant,
  };
}

function taskOperation(operationId, { id = TASK_ID, baseRevision = null, kind = 'upsert', occurredAt = START } = {}) {
  const operation = { operationId, entity: 'task', entityId: id, kind, baseRevision, occurredAt };
  if (kind === 'upsert') {
    operation.payload = {
      id, title: 'Task for sync cancellation', workspace: 'work', status: 'active', timerMode: 'duration',
      remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: occurredAt,
      pausedTimerRemainderMs: 0, timerStatus: 'paused',
      timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
      createdAt: START, updatedAt: occurredAt,
    };
  }
  return operation;
}

function acknowledgedRevision(result, operation) {
  assert.equal(result.status, 200, operation.operationId);
  const ack = result.body.acknowledgements.find((entry) => entry.operationId === operation.operationId);
  assert.equal(ack?.entityId, operation.entityId, `${operation.operationId} must confirm the expected entity`);
  assert.ok(Number.isSafeInteger(ack.revision) && ack.revision > 0);
  return ack.revision;
}

async function fixture(t, {
  wrapPushPool = (pool) => pool,
  onSend = async () => ({ statusCode: 201 }),
  beforePushMigration = async () => {},
} = {}) {
  const { clock, pool, service: syncService } = await createSyncPostgresFixture(t, { at: START });
  const { handleSyncRequest } = require('../../sync/http.cjs');
  const { createPushHttpHandler } = require('../http.cjs');
  const { createPostgresPushServiceForTest } = require('../service.cjs');
  const { createPushWorker } = require('../worker.cjs');
  const sent = [];
  const now = () => clock.now().getTime();
  const pushService = createPostgresPushServiceForTest({
    pool: wrapPushPool(pool), clock: now,
    sendPush: async ({ endpoint: target, payload }) => {
      sent.push({ endpoint: target, reminderId: payload.reminderId, occurrenceId: payload.occurrenceId });
      return onSend();
    },
  });
  const worker = createPushWorker({ service: pushService, clock: now });
  const keyPair = crypto.createECDH('prime256v1');
  keyPair.generateKeys();
  const keys = { p256dh: keyPair.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };

  // These identities enter at the verified-account seams. Both real handlers
  // still check account binding, parse the wire requests, and call real storage.
  function identity(request) {
    const uid = request.headers.get('x-test-account');
    return uid ? { uid, accountId: uid, verified: true } : null;
  }
  const handlePush = createPushHttpHandler({ service: pushService, requireCurrentAccount: identity });
  async function request(handler, uid, method, path, body, key, extraHeaders = {}) {
    const response = await handler(new Request(`${ORIGIN}/api/account${path}`, {
      method,
      headers: {
        origin: ORIGIN, host: new URL(ORIGIN).host, 'content-type': 'application/json',
        'x-test-account': uid, 'x-timetag-account': encodeURIComponent(uid),
        ...(key ? { 'idempotency-key': key } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  }

  function sync(uid, deviceId, requestId, operations = [], cursor = null) {
    return request((incoming) => handleSyncRequest(incoming, { service: syncService, requireVerifiedAccount: identity }),
      uid, 'POST', '/sync', { protocolVersion: 1, expectedUid: uid, deviceId, requestId, operations, cursor });
  }
  function moveTo(instant) {
    clock.advance(Date.parse(instant) - now());
  }
  const purge = () => syncService.purge();
  await beforePushMigration({ sync, moveTo, purge });
  await pushService.migrate();

  async function poll() {
    const result = await worker.runOnce();
    assert.notEqual(result.failed, true, 'the real worker must complete the poll');
    return result;
  }
  assert.equal((await poll()).claimed, 0, 'the fresh fixture starts with a healthy worker and empty queue');

  return {
    sent, pushService, poll, pool, moveTo, purge, sync,
    async subscribe(uid, installationId, token, expirationTime = null, version = null) {
      const result = await request(handlePush, uid, 'PUT', `/push/subscriptions/${installationId}`, {
        consent: true, subscription: { endpoint: endpoint(token), expirationTime, keys },
      }, `subscribe-${token}`, version === null ? {} : { 'if-match': `"${version}"` });
      assert.equal(result.status, 200, `installation ${token} accepts fixture consent`);
      assert.equal(result.body.state, 'active');
    },
    command(uid, key, body) {
      return request(handlePush, uid, 'POST', '/push/reminders/commands', body, key);
    },
    fallback(uid, body, headers) {
      return request(handlePush, uid, 'POST', '/push/reminders/fallback', body, undefined, headers);
    },
  };
}

function createCommand(installationId, reminderId, due, task, cadence) {
  return { installationId, operation: 'create', reminderId, schedule: schedule(due, cadence), ...task };
}

function assertScheduled(result, reminderId, due) {
  assert.equal(result.status, 200, `schedule ${reminderId}`);
  assert.equal(result.body.kind, 'success');
  assert.equal(result.body.reminder.id, reminderId);
  assert.equal(result.body.nextOccurrenceAt, due);
  const remote = result.body.reminder.remote;
  assert.equal(remote.state, 'active');
  assert.ok(remote.occurrenceId);
  assert.ok(Number.isSafeInteger(remote.version) && remote.version > 0);
  return remote;
}

function assertTaskNotConfirmed(result) {
  assert.equal(result.status, 422);
  assert.deepEqual(result.body, { kind: 'rejected', code: 'task_not_confirmed' });
}

test('Push admission after migration uses only the proven retained lifetime of an existing Sync task', postgresOnly, async (t) => {
  const day = 24 * 60;
  const migratedAt = 31 * day;
  for (const history of ['ordinary edit', 'delete and restore', 'unknown gap']) {
    await t.test(history, async (t) => {
      let revision = null;
      async function writeTask(f, label, occurredAt, kind = 'upsert') {
        const change = taskOperation(label, { baseRevision: revision, occurredAt, kind });
        if (change.payload) change.payload.title = label;
        const result = await f.sync(ALICE, DEVICE_A, label, [change]);
        revision = acknowledgedRevision(result, change);
        return revision;
      }

      const f = await fixture(t, {
        async beforePushMigration(syncOnly) {
          for (const expected of [1, 2, 3]) {
            assert.equal(await writeTask(syncOnly, `legacy-task-v${expected}`, START), expected);
          }
          if (history !== 'unknown gap') syncOnly.moveTo(at(migratedAt));
          assert.equal(await writeTask(syncOnly, 'device-b-last-confirmation', history === 'unknown gap' ? START : at(migratedAt)), 4);
          const read = await syncOnly.sync(ALICE, DEVICE_B, 'device-b-read-v4');
          assert.equal(read.status, 200);
          assert.deepEqual(read.body.changes.filter((change) => change.entityId === TASK_ID)
            .map(({ revision, deleted }) => ({ revision, deleted })), [{ revision: 4, deleted: false }]);

          syncOnly.moveTo(at(migratedAt));
          if (history === 'delete and restore') {
            assert.equal(await writeTask(syncOnly, 'legacy-delete', at(migratedAt), 'delete'), 5);
            assert.equal(await writeTask(syncOnly, 'legacy-restore', at(migratedAt)), 6);
          } else {
            assert.equal(await writeTask(syncOnly, 'legacy-ordinary-edit', at(migratedAt)), 5);
          }
          assert.equal((await syncOnly.purge()).changes, history === 'unknown gap' ? 4 : 3,
            'the migration fixture retains only the intended segment of Sync history');
        },
      });
      await f.subscribe(ALICE, INSTALL_B, 'B');

      const due = at(migratedAt + 1);
      const create = (name, taskRevision, instant = due) => f.command(ALICE, name, createCommand(INSTALL_B, name, instant, {
        taskId: TASK_ID, taskRevision,
      }));
      const current = assertScheduled(await create('current-proof-control', revision), 'current-proof-control', due);
      const stale = await create('device-b-proof', 4);
      const allowed = [delivery('B', 'current-proof-control', current)];
      if (history === 'ordinary edit') {
        assertTaskNotConfirmed(await create('unknown-prefix', 3));
        allowed.push(delivery('B', 'device-b-proof', assertScheduled(stale, 'device-b-proof', due)));
        assert.equal(await writeTask(f, 'ordinary-edit-after-migration', at(migratedAt)), 6);
        assertScheduled(await create('old-proof-after-edit', 4, at(migratedAt + 2)), 'old-proof-after-edit', at(migratedAt + 2));
      } else {
        assertTaskNotConfirmed(stale);
      }

      f.moveTo(due);
      assert.equal((await f.poll()).claimed, allowed.length);
      assert.deepEqual(f.sent.toSorted((a, b) => a.reminderId.localeCompare(b.reminderId)), allowed,
        'only proven receipts lead to a provider call at the occurrence time');

      if (history === 'ordinary edit') {
        const afterRetention = migratedAt + 31 * day;
        f.moveTo(at(afterRetention));
        assert.equal((await f.purge()).changes, 3, 'the per-task history that proved revision 4 has now expired');
        const futureDue = at(afterRetention + 1);
        assertScheduled(await create('old-proof-after-purge', 4, futureDue), 'old-proof-after-purge', futureDue);
      }
    });
  }
});

function assertSafeReplay(replayed, original) {
  if (replayed.status === 200) assert.deepEqual(replayed, original);
  else assertTaskNotConfirmed(replayed);
}

function delivery(token, reminderId, remote) {
  return { endpoint: endpoint(token), reminderId, occurrenceId: remote.occurrenceId };
}

function pendingTaskProof(task) {
  return {
    'X-TimeTag-Pending-Task': encodeURIComponent(task.taskId),
    'X-TimeTag-Task-Revision': String(task.taskRevision),
  };
}

function ownership(state) {
  return { status: 200, body: { state } };
}

function latch() {
  let release;
  const reached = new Promise((resolve) => { release = resolve; });
  return { reached, release };
}

async function within(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 5_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function deliveryState(client, occurrenceId) {
  const result = await client.query('SELECT state FROM timetag_push_deliveries WHERE uid=$1 AND occurrence_id=$2',
    [ALICE, occurrenceId]);
  assert.equal(result.rows.length, 1, 'the target occurrence exists exactly once');
  return result.rows[0].state;
}

function pauseCommittedDispatch(pool, target, committed, continueDispatch) {
  return {
    query: (...args) => pool.query(...args),
    async connect() {
      const client = await pool.connect();
      return {
        release: (...args) => client.release(...args),
        async query(...args) {
          const result = await client.query(...args);
          const occurrenceId = target();
          if (result.command === 'COMMIT' && occurrenceId && await deliveryState(client, occurrenceId) === 'in_flight') {
            const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
            committed.release(pid);
            await continueDispatch.reached;
          }
          return result;
        },
      };
    },
  };
}

async function observeDeleteBeforeSender(pool, dispatchPid, deleteAck) {
  let observing = true;
  async function waitForPostgresBlock() {
    while (observing) {
      const { rows: [{ blocked }] } = await pool.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND $1::integer=ANY(pg_blocking_pids(pid))
      ) AS blocked`, [dispatchPid]);
      if (blocked) return 'blocked';
      await delay(10);
    }
  }
  try {
    return await within(Promise.race([waitForPostgresBlock(), deleteAck.then(() => 'acknowledged')]),
      'PostgreSQL observed neither a delete blocked behind dispatch nor a delete ACK');
  } finally {
    observing = false;
  }
}

test('HTTP fallback can hand off an unadmitted linked Create using proof from a live task lifetime', postgresOnly, async (t) => {
  const f = await fixture(t);
  const due = at(1);
  await f.subscribe(ALICE, INSTALL_A, 'A');
  await f.subscribe(ALICE, INSTALL_B, 'B', Date.parse(at(0.5)));
  await f.subscribe(BOB, INSTALL_A, 'C');
  const create = taskOperation('fallback-live-task');
  const seeded = await f.sync(ALICE, DEVICE_A, 'fallback-seed', [create]);
  const task = { taskId: create.entityId, taskRevision: acknowledgedRevision(seeded, create) };
  const edit = taskOperation('fallback-edit-task', { baseRevision: task.taskRevision });
  edit.payload.title = 'Edited without replacing the task';
  const edited = await f.sync(ALICE, DEVICE_A, 'fallback-edit', [edit], seeded.body.cursor);
  assert.ok(acknowledgedRevision(edited, edit) > task.taskRevision);

  const input = { installationId: INSTALL_A, reminderId: 'create-still-in-flight', occurredAt: due };
  const proof = pendingTaskProof(task);
  const delayed = createCommand(input.installationId, input.reminderId, due, task);
  const control = assertScheduled(await f.command(ALICE, 'fallback-unrelated-control',
    createCommand(INSTALL_A, 'still-dispatches', at(2), task)), 'still-dispatches', at(2));

  assert.deepEqual(await f.fallback(ALICE, input, proof), ownership('pending'), 'a due time within the clock-skew allowance waits for the server clock');
  assert.deepEqual(await f.fallback(ALICE, { ...input, occurredAt: at(2) }, proof), ownership('remote'), 'a future occurrence outside the freshness window cannot hand off');
  f.moveTo(due);
  assert.deepEqual(await f.fallback(ALICE, input), ownership('remote'), 'the original three-field request does not prove a pending linked Create');
  for (const headers of [
    { 'X-TimeTag-Pending-Task': proof['X-TimeTag-Pending-Task'] },
    { 'X-TimeTag-Task-Revision': proof['X-TimeTag-Task-Revision'] },
    { ...proof, 'X-TimeTag-Pending-Task': '%ZZ' },
    { ...proof, 'X-TimeTag-Task-Revision': '1e0' },
  ]) {
    const result = await f.fallback(ALICE, input, headers);
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'invalid-fallback');
  }
  assert.deepEqual(await f.fallback(BOB, input, proof), ownership('remote'), 'an active installation on another account cannot use Alice’s task proof');
  assert.deepEqual(await f.fallback(ALICE, { ...input, installationId: INSTALL_B }, proof), ownership('remote'), 'expired consent blocks an unadmitted handoff');
  assert.deepEqual(await f.fallback(ALICE, input, pendingTaskProof({ ...task, taskRevision: 9999 })), ownership('pending'), 'proof ahead of the confirmed revision waits for Sync');
  assert.deepEqual(await f.fallback(ALICE, input, proof), ownership('local'), 'the acknowledged revision is valid across ordinary edits and no Create has been admitted');

  f.moveTo(new Date(Date.parse(due) + 1).toISOString());
  assert.deepEqual(await f.command(ALICE, 'delayed-linked-create', delayed), {
    status: 422, body: { kind: 'rejected', code: 'invalid-schedule' },
  });
  assert.equal((await f.poll()).claimed, 0);
  assert.deepEqual(f.sent, [], 'a late Create after the handoff cannot reach the sender');

  f.moveTo(at(2));
  await f.poll();
  assert.deepEqual(f.sent, [delivery('A', 'still-dispatches', control)]);
  f.moveTo(new Date(Date.parse(due) + 76_000).toISOString());
  assert.deepEqual(await f.fallback(ALICE, { ...input, reminderId: 'never-admitted-expired' }, proof), ownership('remote'), 'valid evidence cannot grant an expired occurrence');
});

for (const { day, skippedAt, nextAt, staleInstants } of [
  { day: 'D1', skippedAt: at(1), nextAt: at(1441), staleInstants: [] },
  { day: 'D2', skippedAt: at(1441), nextAt: at(2881), staleInstants: [at(1)] },
]) {
  test(`a daily linked Create held from D1 permits exact fallback on ${day} and schedules the following day`, postgresOnly, async (t) => {
    const f = await fixture(t);
    await f.subscribe(ALICE, INSTALL_A, 'A');
    const create = taskOperation('late-daily-task');
    const seeded = await f.sync(ALICE, DEVICE_A, 'late-daily-seed', [create]);
    const task = { taskId: create.entityId, taskRevision: acknowledgedRevision(seeded, create) };
    const reminderId = 'late-daily';
    const proof = pendingTaskProof(task);
    const input = { installationId: INSTALL_A, reminderId };
    const firstDue = at(1);
    const delayed = createCommand(INSTALL_A, reminderId, firstDue, task, 'daily');

    f.moveTo(firstDue);
    assert.equal((await f.poll()).claimed, 0, 'D1 has no remote work before the original Create is admitted');
    f.moveTo(new Date(Date.parse(skippedAt) + 10_000).toISOString());
    const remote = assertScheduled(await f.command(ALICE, 'late-daily-create', delayed), reminderId, nextAt);
    assert.deepEqual(await f.fallback(ALICE, { ...input, occurredAt: skippedAt }), ownership('remote'),
      'the skipped occurrence requires eligible pending Create proof');
    for (const occurredAt of [...staleInstants, new Date(Date.parse(skippedAt) + 1_000).toISOString()]) {
      assert.deepEqual(await f.fallback(ALICE, { ...input, occurredAt }, proof), ownership('remote'),
        `the exact grant excludes ${occurredAt}`);
    }
    assert.deepEqual(await f.fallback(ALICE, { ...input, occurredAt: skippedAt }, proof), ownership('local'),
      `only the exact skipped ${day} occurrence is eligible`);
    assert.equal((await f.poll()).claimed, 0, 'the worker has nothing to claim for the skipped occurrence');
    assert.deepEqual(f.sent, [], 'no skipped occurrence reaches the sender');

    f.moveTo(nextAt);
    await f.poll();
    assert.deepEqual(f.sent, [delivery('A', reminderId, remote)], 'the following day reaches the sender exactly once');
    assert.equal((await f.poll()).claimed, 0, 'another poll cannot replay the occurrence');
    assert.deepEqual(f.sent, [delivery('A', reminderId, remote)]);
  });
}

test('HTTP fallback proof preserves ownership of an admitted linked occurrence through queue, lease, and send', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_A, 'A');
  const create = taskOperation('fallback-admitted-task');
  const seeded = await f.sync(ALICE, DEVICE_A, 'fallback-admitted-seed', [create]);
  const task = { taskId: create.entityId, taskRevision: acknowledgedRevision(seeded, create) };
  const due = at(1);
  const input = { installationId: INSTALL_A, reminderId: 'admitted-before-due', occurredAt: due };
  const proof = pendingTaskProof(task);
  const remote = assertScheduled(await f.command(ALICE, 'create-before-due',
    createCommand(INSTALL_A, input.reminderId, due, task)), input.reminderId, due);

  f.moveTo(at(0.5));
  assert.equal((await f.poll()).claimed, 0, 'refresh the healthy heartbeat without claiming future work');
  f.moveTo(due);
  assert.deepEqual(await f.fallback(ALICE, input, proof), ownership('pending'), 'a committed healthy queue wins over the pending Create proof');
  const leases = await f.pushService.claimDueDeliveries(1);
  assert.deepEqual(leases.map((row) => row.occurrence_id), [remote.occurrenceId]);
  assert.deepEqual(await f.fallback(ALICE, input, proof), ownership('pending'), 'a live lease cannot transfer to local ownership');
  await f.pushService.recordDeliveryResult(leases[0]);
  assert.deepEqual(f.sent, [delivery('A', input.reminderId, remote)]);
  assert.deepEqual(await f.fallback(ALICE, input, proof), ownership('remote'), 'a sent occurrence cannot transfer to local ownership');
  assert.equal((await f.poll()).claimed, 0);
  assert.deepEqual(f.sent, [delivery('A', input.reminderId, remote)]);
});

test('confirmed sync deletion cancels queued and leased pushes across an account while preserving unrelated deliveries', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_A, 'A');
  await f.subscribe(ALICE, INSTALL_B, 'B');
  await f.subscribe(BOB, INSTALL_A, 'C');
  const aliceTask = taskOperation('alice-create-task');
  const unrelatedTask = taskOperation('alice-create-unrelated-task', { id: 'unrelated-task' });
  const bobTask = taskOperation('bob-create-task');
  const alice = await f.sync(ALICE, DEVICE_A, 'alice-create', [aliceTask, unrelatedTask]);
  const task = { taskId: TASK_ID, taskRevision: acknowledgedRevision(alice, aliceTask) };
  const otherTask = { taskId: unrelatedTask.entityId, taskRevision: acknowledgedRevision(alice, unrelatedTask) };
  const bob = await f.sync(BOB, DEVICE_A, 'bob-create', [bobTask]);
  const bobLink = { taskId: TASK_ID, taskRevision: acknowledgedRevision(bob, bobTask) };

  const leaseCommand = createCommand(INSTALL_B, 'same-reminder', at(1), task);
  const leasedRemote = assertScheduled(await f.command(ALICE, 'create-leased', leaseCommand), 'same-reminder', at(1));
  const queuedCommand = createCommand(INSTALL_A, 'same-reminder', at(2), task);
  const queued = await f.command(ALICE, 'create-queued', queuedCommand);
  const queuedRemote = assertScheduled(queued, 'same-reminder', at(2));
  const bobRemote = assertScheduled(await f.command(BOB, 'create-uid-control',
    createCommand(INSTALL_A, 'same-reminder', at(2), bobLink)), 'same-reminder', at(2));
  const standalone = assertScheduled(await f.command(ALICE, 'create-standalone-control',
    createCommand(INSTALL_B, 'standalone', at(2))), 'standalone', at(2));
  const unrelated = assertScheduled(await f.command(ALICE, 'create-unrelated-task-control',
    createCommand(INSTALL_A, 'unrelated', at(2), otherTask)), 'unrelated', at(2));

  f.moveTo(at(1));
  const leases = await f.pushService.claimDueDeliveries(1);
  assert.deepEqual(leases.map((row) => row.occurrence_id), [leasedRemote.occurrenceId], 'the closed installation has a real, undispatched lease');

  const remove = taskOperation('alice-delete-task', { kind: 'delete', baseRevision: task.taskRevision, occurredAt: at(1) });
  const deleted = await f.sync(ALICE, DEVICE_A, 'alice-delete', [remove], alice.body.cursor);
  const deletedRevision = acknowledgedRevision(deleted, remove);
  assert.ok(deletedRevision > task.taskRevision);
  await f.pushService.recordDeliveryResult(leases[0]);
  assert.deepEqual(f.sent, [], 'the previously claimed occurrence cannot cross the sender after the delete ACK');

  assertTaskNotConfirmed(await f.command(ALICE, 'delayed-create', createCommand(INSTALL_B, 'late-create', at(3), task)));
  assertTaskNotConfirmed(await f.command(ALICE, 'delayed-update', {
    ...queuedCommand, operation: 'update', expectedVersion: queuedRemote.version, scheduleId: queuedRemote.scheduleId,
    schedule: schedule(at(3)),
  }));
  assertSafeReplay(await f.command(ALICE, 'create-queued', queuedCommand), queued);

  f.moveTo(at(2));
  await f.poll();
  f.moveTo(at(3));
  await f.poll();
  const expected = [delivery('C', 'same-reminder', bobRemote), delivery('B', 'standalone', standalone), delivery('A', 'unrelated', unrelated)];
  const byReminder = (left, right) => left.reminderId.localeCompare(right.reminderId);
  assert.deepEqual([...f.sent].sort(byReminder), expected.sort(byReminder), 'only the three intact control occurrences reach the sender');
});

test('Sync delete cannot ACK between the in-flight COMMIT and actual sender entry', postgresOnly, async (t) => {
  const committed = latch();
  const continueDispatch = latch();
  const senderEntered = latch();
  const settleProvider = latch();
  const order = [];
  let targetOccurrence;
  const f = await fixture(t, {
    wrapPushPool: (pool) => pauseCommittedDispatch(pool, () => targetOccurrence, committed, continueDispatch),
    onSend: async () => {
      order.push('sender entry');
      senderEntered.release();
      await settleProvider.reached;
      return { statusCode: 201 };
    },
  });
  await f.subscribe(ALICE, INSTALL_A, 'A');
  const create = taskOperation('dispatch-order-task');
  const seeded = await f.sync(ALICE, DEVICE_A, 'dispatch-order-seed', [create]);
  const task = { taskId: create.entityId, taskRevision: acknowledgedRevision(seeded, create) };
  const reminderId = 'dispatch-order';
  const due = at(1);
  const remote = assertScheduled(await f.command(ALICE, 'dispatch-order-create',
    createCommand(INSTALL_A, reminderId, due, task)), reminderId, due);
  f.moveTo(due);
  const leases = await f.pushService.claimDueDeliveries(1);
  assert.deepEqual(leases.map((row) => row.occurrence_id), [remote.occurrenceId]);
  targetOccurrence = remote.occurrenceId;

  let dispatch;
  let deleteAck;
  try {
    dispatch = f.pushService.recordDeliveryResult(leases[0]);
    void dispatch.catch(() => {});
    const dispatchPid = await within(Promise.race([committed.reached, dispatch.then(() => {
      assert.fail('dispatch returned before the committed in-flight barrier');
    })]), 'the target in-flight transaction did not commit');
    assert.equal(await deliveryState(f.pool, remote.occurrenceId), 'in_flight', 'the marker is visible from another PostgreSQL session');
    assert.deepEqual(f.sent, [], 'the sender has not yet been invoked after the marker commit');

    const remove = taskOperation('dispatch-order-delete', { kind: 'delete', baseRevision: task.taskRevision, occurredAt: due });
    deleteAck = f.sync(ALICE, DEVICE_A, 'dispatch-order-remove', [remove], seeded.body.cursor).then((deleted) => {
      assert.ok(acknowledgedRevision(deleted, remove) > task.taskRevision);
      order.push('delete ACK');
    });
    assert.equal(await observeDeleteBeforeSender(f.pool, dispatchPid, deleteAck), 'blocked',
      'Sync delete ACK arrived before the actual sender invocation');
    assert.deepEqual(order, [], 'neither event can occur while the dispatch continuation is held');

    continueDispatch.release();
    await within(senderEntered.reached, 'dispatch did not enter the sender after the barrier released');
    await within(deleteAck, 'the Sync delete must ACK while the provider result is still held');
    assert.deepEqual(order, ['sender entry', 'delete ACK']);
    assert.deepEqual(f.sent, [delivery('A', reminderId, remote)]);
    assert.equal(await deliveryState(f.pool, remote.occurrenceId), 'in_flight', 'the delete preserves the started dispatch');
  } finally {
    targetOccurrence = undefined;
    continueDispatch.release();
    settleProvider.release();
    await Promise.allSettled([dispatch, deleteAck]);
  }

  await dispatch;
  assert.equal(await deliveryState(f.pool, remote.occurrenceId), 'sent', 'the provider result settles the original occurrence');
  assert.equal((await f.poll()).claimed, 0);
  assert.deepEqual(f.sent, [delivery('A', reminderId, remote)]);
});

for (const { deadline, before, after, expiresAfter, fallbackState } of [
  { deadline: '75-second occurrence freshness', before: 74_900, after: 75_100, expiresAfter: null, fallbackState: 'remote' },
  { deadline: 'subscription expiry', before: 10_000, after: 10_200, expiresAfter: 10_100, fallbackState: 'local' },
]) {
  test(`dispatch cannot start when ${deadline} elapses during COMMIT`, postgresOnly, async (t) => {
    const committed = latch();
    const continueDispatch = latch();
    let targetOccurrence;
    const f = await fixture(t, {
      wrapPushPool: (pool) => pauseCommittedDispatch(pool, () => targetOccurrence, committed, continueDispatch),
    });
    const due = at(1);
    const nextDue = at(1441);
    const dueMs = Date.parse(due);
    const reminderId = 'dispatch-deadline';
    await f.subscribe(ALICE, INSTALL_A, 'A', expiresAfter === null ? null : dueMs + expiresAfter);
    const create = taskOperation('dispatch-deadline-task');
    const seeded = await f.sync(ALICE, DEVICE_A, 'dispatch-deadline-seed', [create]);
    const task = { taskId: create.entityId, taskRevision: acknowledgedRevision(seeded, create) };
    const remote = assertScheduled(await f.command(ALICE, 'dispatch-deadline-create',
      createCommand(INSTALL_A, reminderId, due, task, 'daily')), reminderId, due);

    f.moveTo(new Date(dueMs + before).toISOString());
    const leases = await f.pushService.claimDueDeliveries(1);
    assert.deepEqual(leases.map((row) => row.occurrence_id), [remote.occurrenceId]);
    targetOccurrence = remote.occurrenceId;

    const dispatch = f.pushService.recordDeliveryResult(leases[0]);
    try {
      await within(Promise.race([committed.reached, dispatch.then(() => {
        assert.fail('dispatch returned before the committed in-flight barrier');
      })]), 'the target in-flight transaction did not commit');
      assert.equal(await deliveryState(f.pool, remote.occurrenceId), 'in_flight',
        'a different PostgreSQL session sees the committed marker');
      assert.deepEqual(f.sent, [], 'the sender has not started at the commit barrier');
      f.moveTo(new Date(dueMs + after).toISOString());
    } finally {
      targetOccurrence = undefined;
      continueDispatch.release();
      await dispatch;
    }

    assert.deepEqual(f.sent, [], 'an elapsed deadline before sender entry prevents any provider call');
    const settled = await deliveryState(f.pool, remote.occurrenceId);
    if (fallbackState === 'remote') {
      assert.equal(settled, 'missed', 'the stale occurrence is known never to have started');
    } else {
      assert.ok(!['in_flight', 'unknown'].includes(settled), `an expired subscription cannot leave an ambiguous send: ${settled}`);
    }
    const input = { installationId: INSTALL_A, reminderId, occurredAt: due };
    assert.deepEqual(await f.fallback(ALICE, input), ownership(fallbackState),
      'fallback distinguishes a missed occurrence from a fresh occurrence without an active subscription');
    assert.equal((await f.poll()).claimed, 0, 'no stale occurrence is claimable');

    const token = expiresAfter === null ? 'A' : 'R';
    if (expiresAfter !== null) {
      const subscription = await f.pushService.getSubscription(ALICE, INSTALL_A);
      assert.equal(subscription.state, 'inactive');
      assert.ok(Number.isSafeInteger(subscription.subscriptionVersion) && subscription.subscriptionVersion > 0);
      await f.subscribe(ALICE, INSTALL_A, token, null, subscription.subscriptionVersion);
    }
    await f.pushService.recordDeliveryResult(leases[0]);
    assert.equal((await f.poll()).claimed, 0, 'neither the old lease nor renewal can replay the skipped occurrence');
    assert.deepEqual(f.sent, []);

    f.moveTo(nextDue);
    assert.ok(remote.scheduleId, 'the recurrence retains its admitted schedule identity');
    const next = { occurrenceId: `${remote.scheduleId}:${nextDue}` };
    await f.poll();
    assert.deepEqual(f.sent, [delivery(token, reminderId, next)], 'only the following recurrence reaches the sender');
    assert.equal((await f.poll()).claimed, 0, 'the following recurrence cannot replay');
    assert.deepEqual(f.sent, [delivery(token, reminderId, next)]);
  });
}

test('a conflicting sync batch leaves the task and its scheduled push intact', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_B, 'B');
  const create = taskOperation('seed-live-task');
  const occupied = taskOperation('seed-occupied-task', { id: 'occupied' });
  const seeded = await f.sync(ALICE, DEVICE_A, 'seed-batch', [create, occupied]);
  const originalRevision = acknowledgedRevision(seeded, create);
  assert.ok(acknowledgedRevision(seeded, occupied));

  const edit = taskOperation('edit-live-task', { baseRevision: originalRevision });
  const edited = await f.sync(ALICE, DEVICE_A, 'edit-task', [edit], seeded.body.cursor);
  const editedRevision = acknowledgedRevision(edited, edit);
  assert.ok(editedRevision > originalRevision);
  const queued = assertScheduled(await f.command(ALICE, 'queue-after-task-edit', createCommand(INSTALL_B, 'retained', at(1), {
    taskId: TASK_ID, taskRevision: originalRevision,
  })), 'retained', at(1));

  const remove = taskOperation('rollback-delete', { kind: 'delete', baseRevision: editedRevision });
  const conflict = taskOperation('rollback-stale-sibling', { id: occupied.entityId });
  const rejected = await f.sync(ALICE, DEVICE_A, 'rejected-batch', [remove, conflict], edited.body.cursor);
  assert.equal(rejected.status, 409);
  assert.deepEqual(rejected.body.conflicts.map(({ operationId, entityId }) => ({ operationId, entityId })),
    [{ operationId: conflict.operationId, entityId: occupied.entityId }], 'only the second operation conflicts');

  const read = await f.sync(ALICE, DEVICE_B, 'read-after-conflict');
  assert.equal(read.status, 200);
  const liveTask = read.body.changes.find((record) => record.entityId === TASK_ID);
  assert.equal(liveTask?.revision, editedRevision);
  assert.equal(liveTask.deleted, false);
  f.moveTo(at(1));
  assert.deepEqual(await f.fallback(ALICE, {
    installationId: INSTALL_B, reminderId: 'unadmitted-after-rollback', occurredAt: at(1),
  }, pendingTaskProof({ taskId: TASK_ID, taskRevision: originalRevision })), ownership('local'), 'a rolled-back delete cannot invalidate pending Create proof');
  await f.poll();
  assert.deepEqual(f.sent, [delivery('B', 'retained', queued)], 'the uncommitted delete leaves the exact occurrence dispatchable');
});

test('unconfirmed and purged tasks cannot admit linked pushes, even on delayed commands or exact replay', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_B, 'B');
  const unconfirmed = createCommand(INSTALL_B, 'unconfirmed', at(1), { taskId: TASK_ID });
  assertTaskNotConfirmed(await f.command(ALICE, 'missing-first-confirmation', unconfirmed));
  assertTaskNotConfirmed(await f.command(ALICE, 'optimistic-first-revision', { ...unconfirmed, taskRevision: 1 }));
  f.moveTo(at(1));
  assert.equal((await f.poll()).claimed, 0);
  assert.deepEqual(f.sent, [], 'a real poll at the unconfirmed occurrence cannot send it');

  const original = taskOperation('first-task-confirmation', { occurredAt: at(1) });
  const seeded = await f.sync(ALICE, DEVICE_B, 'first-confirmation', [original]);
  const task = { taskId: TASK_ID, taskRevision: acknowledgedRevision(seeded, original) };
  const afterRetention = 31 * 24 * 60;
  const due = at(afterRetention + 1);
  const command = createCommand(INSTALL_B, 'old-receipt', due, task);
  const scheduled = await f.command(ALICE, 'old-receipt', command);
  const oldRemote = assertScheduled(scheduled, 'old-receipt', due);
  const remove = taskOperation('delete-before-purge', { kind: 'delete', baseRevision: task.taskRevision, occurredAt: at(1) });
  acknowledgedRevision(await f.sync(ALICE, DEVICE_A, 'delete-before-purge-request', [remove], seeded.body.cursor), remove);

  f.moveTo(at(afterRetention));
  assert.equal((await f.purge()).tombstones, 1, 'the fixture really purges the task tombstone');
  const read = await f.sync(ALICE, DEVICE_B, 'purged-bootstrap');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.changes, [], 'a new bootstrap exposes no live task and no tombstone');
  const syncReplay = await f.sync(ALICE, DEVICE_B, 'replay-pre-purge-sync-create', [original]);
  assert.equal(syncReplay.status, 409);
  assert.equal(syncReplay.body.code, 'RESYNC_REQUIRED');

  assertTaskNotConfirmed(await f.command(ALICE, 'create-after-purge', createCommand(INSTALL_B, 'late-after-purge', due, task)));
  assertTaskNotConfirmed(await f.command(ALICE, 'update-after-purge', {
    ...command, operation: 'update', expectedVersion: oldRemote.version, scheduleId: oldRemote.scheduleId,
    schedule: schedule(at(afterRetention + 2)),
  }));
  assertSafeReplay(await f.command(ALICE, 'old-receipt', command), scheduled);
  const control = assertScheduled(await f.command(ALICE, 'standalone-after-purge',
    createCommand(INSTALL_B, 'purge-control', due)), 'purge-control', due);
  f.moveTo(due);
  await f.poll();
  f.moveTo(at(afterRetention + 2));
  await f.poll();
  assert.deepEqual(f.sent, [delivery('B', 'purge-control', control)], 'the old occurrence is still in the future when replayed, yet only the standalone control sends');
});

test('sync undo needs a fresh linked intent and explicit push undo only requeues a future occurrence', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_B, 'B');
  const create = taskOperation('task-before-undo');
  const seeded = await f.sync(ALICE, DEVICE_A, 'seed-before-undo', [create]);
  const priorRevision = acknowledgedRevision(seeded, create);
  const task = { taskId: TASK_ID, taskRevision: priorRevision };
  const originalDue = at(1);
  const futureDue = at(24 * 60 + 1);
  const recurring = createCommand(INSTALL_B, 'restore-this-series', originalDue, task, 'daily');
  const original = assertScheduled(await f.command(ALICE, 'create-restore-target', { ...recurring, intentSequence: 1 }), recurring.reminderId, originalDue);
  const other = createCommand(INSTALL_B, 'keep-other-series-cancelled', originalDue, task, 'daily');
  assertScheduled(await f.command(ALICE, 'create-restore-control', other), other.reminderId, originalDue);
  const remove = taskOperation('delete-before-undo', { kind: 'delete', baseRevision: priorRevision });
  const deleted = await f.sync(ALICE, DEVICE_A, 'delete-task-before-undo', [remove], seeded.body.cursor);
  const deletedRevision = acknowledgedRevision(deleted, remove);

  f.moveTo(originalDue);
  await f.poll();
  assert.deepEqual(f.sent, [], 'the deleted task does not send its original occurrences');
  f.moveTo(at(2));
  const restore = taskOperation('explicit-task-restore', { baseRevision: deletedRevision, occurredAt: at(2) });
  const restored = await f.sync(ALICE, DEVICE_A, 'undo-task-delete', [restore], deleted.body.cursor);
  const restoredRevision = acknowledgedRevision(restored, restore);
  assert.ok(restoredRevision > deletedRevision);
  const pending = { installationId: INSTALL_B, reminderId: 'unadmitted-prior-lifetime', occurredAt: at(2) };
  assert.deepEqual(await f.fallback(ALICE, pending, pendingTaskProof(task)), ownership('remote'), 'restoration cannot revive proof from the former task lifetime');
  assert.deepEqual(await f.fallback(ALICE, pending, pendingTaskProof({ taskId: TASK_ID, taskRevision: restoredRevision })),
    ownership('local'), 'the same request can hand off with proof from the new lifetime');

  const undo = {
    installationId: INSTALL_B, operation: 'task-undo-delete', reminderId: recurring.reminderId, taskId: TASK_ID,
    taskRevision: priorRevision, expectedVersion: original.version, intentSequence: 2,
  };
  assertTaskNotConfirmed(await f.command(ALICE, 'undo-old-task-revision', undo));
  assertTaskNotConfirmed(await f.command(ALICE, 'create-old-task-revision', createCommand(INSTALL_B, 'stale-after-undo', futureDue, task)));

  const freshUndo = { ...undo, taskRevision: restoredRevision };
  let result = await f.command(ALICE, 'undo-current-task-revision', freshUndo);
  if (result.status === 409) {
    assert.equal(result.body.kind, 'conflict');
    assert.equal(result.body.current.id, recurring.reminderId);
    assert.equal(result.body.current.remote.state, 'cancelled');
    assert.ok(result.body.current.remote.version > original.version);
    result = await f.command(ALICE, 'undo-current-task-revision-rebased', {
      ...freshUndo, expectedVersion: result.body.current.remote.version, intentSequence: 3,
    });
  }
  const active = assertScheduled(result, recurring.reminderId, futureDue);
  assert.notEqual(active.occurrenceId, original.occurrenceId);
  await f.poll();
  assert.deepEqual(f.sent, [], 'restoring a series cannot send its elapsed occurrence');
  f.moveTo(futureDue);
  await f.poll();
  await f.poll();
  assert.deepEqual(f.sent, [delivery('B', recurring.reminderId, active)], 'only the explicitly restored series sends, exactly once and at its future occurrence');
});


for (const { label, createIntent, undoIntent, claimLocal } of [
  { label: 'failed history with undo sequence omitted', createIntent: { intentSequence: 1 }, undoIntent: {}, claimLocal: false },
  { label: 'local grant with undo sequence omitted', createIntent: { intentSequence: 1 }, undoIntent: {}, claimLocal: true },
  { label: 'original and undo sequences omitted', createIntent: {}, undoIntent: {}, claimLocal: false },
  { label: 'local grant with a fresh undo sequence', createIntent: { intentSequence: 1 }, undoIntent: { intentSequence: 2 }, claimLocal: true },
]) {
  test(`future-only Sync undo denies previous-lifetime Daily fallback: ${label}`, postgresOnly, async (t) => {
    let statusCode = 400;
    const f = await fixture(t, { onSend: async () => ({ statusCode }) });
    await f.subscribe(ALICE, INSTALL_A, 'A');
    const create = taskOperation('create-daily-task');
    const seeded = await f.sync(ALICE, DEVICE_A, 'daily-task-seed', [create]);
    const priorRevision = acknowledgedRevision(seeded, create);
    const task = { taskId: create.entityId, taskRevision: priorRevision };
    const due = at(1);
    const futureDue = at(24 * 60 + 1);
    const reminderId = 'daily-provider-refusal';
    const input = { installationId: INSTALL_A, reminderId, occurredAt: due };
    const original = assertScheduled(await f.command(ALICE, 'schedule-daily', {
      ...createCommand(INSTALL_A, reminderId, due, task, 'daily'), ...createIntent,
    }), reminderId, due);
    assert.equal(original.intentSequence ?? null, createIntent.intentSequence ?? null);

    f.moveTo(due);
    assert.equal((await f.poll()).claimed, 1);
    assert.deepEqual(f.sent, [delivery('A', reminderId, original)]);
    assert.equal(await deliveryState(f.pool, original.occurrenceId), 'failed', 'the provider refused the original occurrence');
    if (claimLocal) {
      assert.deepEqual(await f.fallback(ALICE, input), ownership('local'), 'the same live task lifetime can hand off the exact failure');
    }
    const originalState = await deliveryState(f.pool, original.occurrenceId);
    assert.ok(originalState === 'failed' || (claimLocal && originalState === 'local'));

    f.moveTo(at(1.25));
    const remove = taskOperation('delete-daily-task', { kind: 'delete', baseRevision: priorRevision, occurredAt: at(1.25) });
    const deleted = await f.sync(ALICE, DEVICE_A, 'daily-task-delete', [remove], seeded.body.cursor);
    const deletedRevision = acknowledgedRevision(deleted, remove);
    assert.ok(deletedRevision > priorRevision);
    f.moveTo(at(1.5));
    const restore = taskOperation('restore-daily-task', { baseRevision: deletedRevision, occurredAt: at(1.5) });
    const restored = await f.sync(ALICE, DEVICE_A, 'daily-task-restore', [restore], deleted.body.cursor);
    const restoredRevision = acknowledgedRevision(restored, restore);
    assert.ok(restoredRevision > deletedRevision);

    const { rows } = await f.pool.query(`SELECT active, version::int FROM timetag_push_reminders
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3`, [ALICE, INSTALL_A, reminderId]);
    assert.equal(rows.length, 1, 'Sync deletion retains the reminder for explicit undo');
    assert.equal(rows[0].active, false, 'Sync restore alone leaves the reminder inactive');
    const successor = assertScheduled(await f.command(ALICE, 'undo-daily-delete', {
      installationId: INSTALL_A, operation: 'task-undo-delete', reminderId, taskId: task.taskId,
      taskRevision: restoredRevision, expectedVersion: rows[0].version, ...undoIntent,
    }), reminderId, futureDue);
    assert.notEqual(successor.occurrenceId, original.occurrenceId);
    assert.equal(await deliveryState(f.pool, original.occurrenceId), originalState, 'undo preserves the settled delivery history');
    assert.deepEqual(await f.fallback(ALICE, input), ownership('remote'), 'the newly active series cannot grant local fallback for the still-fresh previous lifetime');
    assert.equal(await deliveryState(f.pool, original.occurrenceId), originalState, 'denied fallback leaves the original history intact');
    assert.equal((await f.poll()).claimed, 0, 'undo schedules only future work');
    assert.deepEqual(f.sent, [delivery('A', reminderId, original)]);

    statusCode = 201;
    f.moveTo(futureDue);
    assert.equal((await f.poll()).claimed, 1);
    assert.deepEqual(f.sent, [delivery('A', reminderId, original), delivery('A', reminderId, successor)]);
    assert.equal(await deliveryState(f.pool, successor.occurrenceId), 'sent');
    assert.equal((await f.poll()).claimed, 0, 'the successor sends only once');
  });
}

test('sync cancellation keeps terminal delivery history bounded without deleting unrelated or unknown work', postgresOnly, async (t) => {
  const f = await fixture(t);
  await f.subscribe(ALICE, INSTALL_A, 'A');
  const create = taskOperation('cap-create-task');
  const seeded = await f.sync(ALICE, DEVICE_A, 'cap-seed', [create]);
  const revision = acknowledgedRevision(seeded, create);
  const target = assertScheduled(await f.command(ALICE, 'cap-target', createCommand(INSTALL_A, 'cap-target', at(1), {
    taskId: TASK_ID, taskRevision: revision,
  })), 'cap-target', at(1));
  const unrelated = assertScheduled(await f.command(ALICE, 'cap-unrelated', createCommand(INSTALL_A, 'cap-unrelated', at(2))), 'cap-unrelated', at(2));

  // Old terminal history is a storage fixture, not a substitute for the Sync transition.
  await f.pool.query(`INSERT INTO timetag_push_deliveries(uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,attempt,next_attempt_at,state)
    SELECT $1,$2,'history-' || n,'old-' || n,'11111111-1111-4111-8111-111111111111',$3,1,0,$3,'sent' FROM generate_series(1,4096) n`,
  [ALICE, INSTALL_A, new Date('2026-10-01T00:00:00.000Z')]);
  await f.pool.query(`INSERT INTO timetag_push_deliveries(uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,attempt,next_attempt_at,state)
    VALUES ($1,$2,'unknown-control','unknown-control','11111111-1111-4111-8111-111111111111',$3,1,0,$3,'unknown'),
           ($4,$2,'other-account','other-account','11111111-1111-4111-8111-111111111111',$3,1,0,$3,'sent')`,
  [ALICE, INSTALL_A, new Date('2026-10-01T00:00:00.000Z'), BOB]);
  const before = await f.pool.query("SELECT state, count(*)::int AS n FROM timetag_push_deliveries WHERE uid=$1 GROUP BY state", [ALICE]);
  assert.equal(before.rows.find((row) => row.state === 'sent')?.n, 4096);
  assert.equal(before.rows.find((row) => row.state === 'queued')?.n, 2);
  assert.equal(before.rows.find((row) => row.state === 'unknown')?.n, 1);

  const remove = taskOperation('cap-delete-task', { kind: 'delete', baseRevision: revision });
  const deleted = await f.sync(ALICE, DEVICE_A, 'cap-delete', [remove], seeded.body.cursor);
  assert.ok(acknowledgedRevision(deleted, remove) > revision, 'the actual Sync deletion commits');
  const rows = await f.pool.query('SELECT uid, occurrence_id, state FROM timetag_push_deliveries WHERE uid IN ($1,$2)', [ALICE, BOB]);
  const aliceRows = rows.rows.filter((row) => row.uid === ALICE);
  assert.deepEqual(aliceRows.filter((row) => row.occurrence_id === target.occurrenceId).map((row) => row.state), ['cancelled']);
  assert.deepEqual(aliceRows.filter((row) => row.occurrence_id === unrelated.occurrenceId).map((row) => row.state), ['queued']);
  assert.deepEqual(aliceRows.filter((row) => row.occurrence_id === 'unknown-control').map((row) => row.state), ['unknown']);
  assert.deepEqual(rows.rows.filter((row) => row.uid === BOB).map(({ occurrence_id, state }) => ({ occurrence_id, state })),
    [{ occurrence_id: 'other-account', state: 'sent' }]);
  assert.ok(aliceRows.filter((row) => row.state === 'sent' || row.state === 'cancelled').length <= 4096,
    'committed cancellation must not exceed the per-account terminal delivery cap');
});
