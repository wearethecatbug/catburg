'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const {
  createDeterministicClock,
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
} = require('../../sync/tests/fixture-isolation.cjs');

const postgresOnly = { skip: process.env.TIMETAG_SYNC_TEST_POSTGRES !== '1' };
const installationId = '11111111-1111-4111-8111-111111111111';
const reminderId = 'dispatch-regression';
const occurredAt = '2026-12-26T12:01:00.000Z';
const endpoint = `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`;
// The public P-256 generator point and a synthetic auth secret are fixture data.
const keys = {
  p256dh: Buffer.from(
    '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
    '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5', 'hex',
  ).toString('base64url'),
  auth: Buffer.alloc(16, 1).toString('base64url'),
};

async function fixture(t, sendPush = async () => ({ statusCode: 201 })) {
  const config = { ...requireDisposablePostgres(), connectionTimeoutMillis: 5_000, statement_timeout: 10_000 };
  const { Pool } = require('pg');
  const { createPostgresPushServiceForTest } = require('../service.cjs');
  const schema = createFixtureSchemaName();
  const quoted = quoteFixtureSchema(schema);
  const admin = new Pool(config);
  let created = false;
  let pool;
  t.after(async () => {
    try {
      if (pool) await pool.end();
    } finally {
      try {
        if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  await admin.query(`CREATE SCHEMA ${quoted}`);
  created = true;
  pool = new Pool({ ...config, application_name: schema, options: `-c search_path=${schema}` });
  const clock = createDeterministicClock('2026-12-26T12:00:00.000Z');
  const now = () => clock.now().valueOf();
  const sent = [];
  const service = await createPostgresPushServiceForTest({
    pool, clock: now,
    sendPush: async (request) => {
      sent.push({ endpoint: request.endpoint, occurrenceId: request.payload.occurrenceId });
      return sendPush();
    },
  });
  await service.migrate();
  return { admin, clock, now, pool, schema, sent, service, uid: schema };
}

async function queueAndClaim(f) {
  await f.service.heartbeat();
  const enabled = await f.service.putSubscription(f.uid, installationId, {
    consent: true, subscription: { endpoint, expirationTime: null, keys },
  }, 'subscribe');
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.state, 'active');
  const created = await f.service.executeReminderCommand(f.uid, {
    installationId, operation: 'create', reminderId, taskId: 'task',
    schedule: { cadence: 'once', localDate: '2026-12-26', localTime: '12:01', timeZone: 'UTC', nextOccurrenceAt: occurredAt },
  }, 'create');
  assert.equal(created.status, 200);
  const occurrenceId = created.body.reminder.remote.occurrenceId;
  assert.ok(occurrenceId);
  f.clock.advance(60_000);
  await f.service.heartbeat();
  const rows = await f.service.claimDueDeliveries(1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].occurrence_id, occurrenceId);
  return { row: rows[0], occurrenceId, subscription: enabled.body };
}

test('explicit HTTP 400/403/413 rejection permits timely local delivery on the same active subscription', postgresOnly, async (t) => {
  for (const statusCode of [400, 403, 413]) {
    for (const thrown of [false, true]) {
      await t.test(`${statusCode} ${thrown ? 'thrown' : 'returned'}`, async (t) => {
        const f = await fixture(t, async () => {
          if (thrown) throw Object.assign(new Error('fixture provider rejected the request'), { statusCode });
          return { statusCode };
        });
        const { row, occurrenceId, subscription } = await queueAndClaim(f);
        const input = { installationId, reminderId, occurredAt };
        assert.deepEqual(await f.service.fallbackForLocalDelivery(f.uid, input), {
          status: 200, body: { state: 'pending' },
        }, 'the live lease owns delivery before the provider result');
        await f.service.recordDeliveryResult(row);
        assert.deepEqual(f.sent, [{ endpoint, occurrenceId }]);
        const delivery = await f.pool.query('SELECT state FROM timetag_push_deliveries WHERE occurrence_id=$1', [occurrenceId]);
        assert.deepEqual(delivery.rows, [{ state: 'failed' }]);
        assert.deepEqual(await f.service.getSubscription(f.uid, installationId), subscription);
        assert.deepEqual(await f.service.fallbackForLocalDelivery(f.uid, input), {
          status: 200, body: { state: 'local' },
        });
        assert.deepEqual(await f.service.claimDueDeliveries(1), [], 'a rejected occurrence is never replayed remotely');
      });
    }
  }
});

async function waitForAdvisoryBlock(f, holderPid) {
  const deadline = performance.now() + 5_000;
  do {
    const { rows } = await f.admin.query(`SELECT pid FROM pg_stat_activity
      WHERE application_name=$1 AND wait_event_type='Lock' AND wait_event='advisory'
        AND $2::integer=ANY(pg_blocking_pids(pid))`, [f.schema, holderPid]);
    if (rows.length === 1) return;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail('PostgreSQL did not observe dispatch waiting on the held UID advisory lock');
}

test('dispatch waiting for the UID lock rechecks lease and freshness before sending', postgresOnly, async (t) => {
  const f = await fixture(t);
  const { row } = await queueAndClaim(f);
  const holder = await f.admin.connect();
  let dispatched;
  try {
    await holder.query('BEGIN');
    const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [f.uid]);
    dispatched = f.service.recordDeliveryResult(row);
    // Observe rejection immediately even if the lock check times out first.
    void dispatched.catch(() => {});
    await waitForAdvisoryBlock(f, pid);
    assert.deepEqual(f.sent, [], 'the transport is untouched while dispatch is blocked');
    f.clock.advance(120_000);
  } finally {
    try {
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
      if (dispatched) await dispatched;
    }
  }
  assert.deepEqual(f.sent, [], 'a lease and reminder that expired while waiting cannot reach the transport');
});

test('repeated failing worker polls publish redacted unhealthy status until a successful poll', postgresOnly, async (t) => {
  const f = await fixture(t);
  const { createPushWorker } = require('../worker.cjs');
  const { operationalErrorCode } = require('../runtime.cjs');
  const intervalMs = 15_000;
  const failure = new Error('private-fixture-connection-details');
  const reports = [];
  const snapshots = [];
  let failClaim = false;
  let failedClaims = 0;
  const worker = createPushWorker({
    service: {
      ...f.service,
      async claimDueDeliveries(limit) {
        if (!failClaim) return f.service.claimDueDeliveries(limit);
        failedClaims += 1;
        throw failure;
      },
    },
    clock: f.now, intervalMs, onError: (error) => reports.push(operationalErrorCode(error)),
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    assert.equal((await worker.runOnce()).claimed, 0);
    assert.equal((await worker.start()).claimed, 0);
    const initial = await f.service.health();
    assert.equal(initial.healthy, true);
    assert.equal(initial.lastError, null);
    failClaim = true;
    for (let poll = 0; poll < 4; poll += 1) {
      f.clock.advance(intervalMs);
      t.mock.timers.tick(intervalMs);
      // start() is idempotent and joins the active supervised poll.
      assert.equal((await worker.start()).failed, true);
      snapshots.push(await f.service.health());
    }
    failClaim = false;
    f.clock.advance(intervalMs);
    t.mock.timers.tick(intervalMs);
    assert.equal((await worker.start()).claimed, 0);
    const recovered = await f.service.health();
    assert.equal(recovered.healthy, true);
    assert.equal(recovered.lastError, null);
    assert.equal(failedClaims, 4);
    assert.deepEqual(reports, Array(4).fill('PUSH_RUNTIME_UNAVAILABLE'));
    for (const health of snapshots) {
      assert.equal(health.healthy, false, 'failed polls must not continually renew healthy status');
      assert.match(health.lastError, /^PUSH_[A-Z_]+$/, 'health must persist a redacted failure code');
    }
    assert.deepEqual(f.sent, []);
  } finally {
    await worker.stop();
  }
});
