'use strict';

// PostgreSQL-only independent delivery oracle. It never starts a
// database and never opens a provider connection: execution is opt-in through
// the disposable loopback fixture guard below.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { createPushHttpHandler } = require('../http.cjs');
const { checkVersionContract, checkWithdrawnConsent } = require('./subscription-version-oracle.cjs');
const { Pool } = require('pg');
const {
  createDeterministicClock,
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
} = require('../../sync/tests/fixture-isolation.cjs');

const INSTALL_A = '11111111-1111-4111-8111-111111111111';
const INSTALL_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_A = 'account-a';
const FCM = `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`;
const APPLE = `https://web.push.apple.com/${'a'.repeat(48)}`;
const MOZILLA_V1 = `https://updates.push.services.mozilla.com/wpush/v1/${'b'.repeat(48)}`;
const MOZILLA_V2 = `https://updates.push.services.mozilla.com/wpush/v2/${'c'.repeat(48)}`;

const ecdh = crypto.createECDH('prime256v1');
ecdh.generateKeys();
const P256DH = ecdh.getPublicKey().toString('base64url');
const AUTH = crypto.randomBytes(16).toString('base64url');
const POSTGRES_ENABLED = process.env.TIMETAG_SYNC_TEST_POSTGRES === '1';
function subscription(endpoint = FCM) {
  return { endpoint, expirationTime: null, keys: { p256dh: P256DH, auth: AUTH } };
}
function schedule(at = '2026-12-26T12:01:00.000Z') {
  return { cadence: 'once', localDate: '2026-12-26', localTime: '12:01', timeZone: 'UTC', nextOccurrenceAt: at };
}

async function fixture(t, { at = '2026-12-26T12:00:00.000Z', sendPush } = {}) {
  const config = requireDisposablePostgres();
  const schema = createFixtureSchemaName();
  const quoted = quoteFixtureSchema(schema);
  const admin = new Pool(config);
  const clock = createDeterministicClock(at);
  let pool;
  let created = false;
  try {
    await admin.query(`CREATE SCHEMA ${quoted}`);
    created = true;
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    // The factory is a public, production-owned test seam.  Loading it here,
    // after the opt-in guard, prevents accidental database access at discovery.
    const { createPostgresPushServiceForTest } = require('../service.cjs');
    assert.equal(typeof createPostgresPushServiceForTest, 'function',
      'PostgreSQL delivery must expose the approved test factory');
    const sent = [];
    const service = await createPostgresPushServiceForTest({
      pool,
      clock: () => clock.now().getTime(),
      sendPush: async (request) => {
        sent.push(structuredClone(request));
        return sendPush ? sendPush(request) : { statusCode: 201 };
      },
    });
    await service.migrate();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${quoted} CASCADE`);
      await admin.end();
    });
    return { clock, pool, schema, sent, service };
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
    throw error;
  }
}

async function enable(service, installationId = INSTALL_A, endpoint = FCM, key = `sub-${installationId}`, expectedVersion) {
  return service.putSubscription(ACCOUNT_A, installationId, { consent: true, subscription: subscription(endpoint) }, key, expectedVersion);
}
async function queueOnce(service, installationId = INSTALL_A, reminderId = 'reminder-a', dueAt) {
  const result = await service.executeReminderCommand(ACCOUNT_A, {
    installationId, operation: 'create', reminderId, taskId: 'private-task-title', schedule: schedule(dueAt),
  }, `create-${reminderId}`);
  assert.equal(result.status, 200, 'a valid public create command is accepted');
  assert.equal(result.body.kind, 'success');
  assert.equal(result.body.reminder.taskId, 'private-task-title');
  assert.equal(result.body.nextOccurrenceAt, schedule(dueAt).nextOccurrenceAt);
  assert.match(result.body.reminder.remote.scheduleId, /^[0-9a-f-]{36}$/i);
  return result;
}
async function runDue(f) {
  await f.service.heartbeat();
  const claimed = await f.service.claimDueDeliveries(10);
  for (const row of claimed) await f.service.recordDeliveryResult(row);
  return claimed;
}
async function subscriptionRequest(service, method, installationId, body, key, expectedVersion) {
  const handler = createPushHttpHandler({
    service,
    requireCurrentAccount: async () => ({ accountId: ACCOUNT_A }),
  });
  const response = await handler(new Request(`https://timetag.example.test/api/account/push/subscriptions/${installationId}`, {
    method,
    headers: {
      origin: 'https://timetag.example.test', host: 'timetag.example.test',
      'x-timetag-account': encodeURIComponent(ACCOUNT_A), 'idempotency-key': key,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(expectedVersion === undefined ? {} : { 'if-match': `"${expectedVersion}"` }),
    },
    body: body ? JSON.stringify(body) : undefined,
  }));
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

test('PostgreSQL accepts only a strong current version for authenticated updates and isolates owners and receipts', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t);
  await checkVersionContract(t, { service: f.service, subscription: subscription(), heartbeat: () => f.service.heartbeat() });
});

test('PostgreSQL keeps confirmed withdrawal when a held authenticated PUT arrives and only new consent resumes future work', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t);
  await checkWithdrawnConsent(t, {
    service: f.service, subscription: subscription(), heartbeat: () => f.service.heartbeat(),
    advanceTo: (at) => f.clock.advance(Date.parse(at) - f.clock.now().getTime()),
    dispatch: () => runDue(f), sent: f.sent,
  });
});

test('PostgreSQL subscription allowlist accepts only the documented HTTPS provider forms', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t);
  for (const [index, endpoint] of [FCM, APPLE, MOZILLA_V1, MOZILLA_V2].entries()) {
    const installationId = index === 0 ? INSTALL_A : INSTALL_B;
    const { subscriptionVersion } = await f.service.getSubscription(ACCOUNT_A, installationId);
    const result = await enable(f.service, installationId, endpoint, `allow-${index}`, subscriptionVersion ?? undefined);
    assert.equal(result.status, 200, endpoint);
  }
  const invalid = [
    `http://fcm.googleapis.com/fcm/send/${'D'.repeat(128)}`,
    `https://fcm.googleapis.com.evil.test/fcm/send/${'E'.repeat(128)}`,
    `https://user:password@fcm.googleapis.com/fcm/send/${'E'.repeat(128)}`,
    `https://fcm.googleapis.com:443/fcm/send/${'E'.repeat(128)}`,
    `https://fcm.googleapis.com/fcm/other/../send/${'E'.repeat(128)}`,
    `https://fcm.googleapis.com/fcm/send/%45${'E'.repeat(127)}`,
    `https://fcm.googleapis.com/fcm/send//${'E'.repeat(128)}`,
    `https://updates.push.services.mozilla.com/wpush/v3/${'F'.repeat(48)}`,
    `https://web.push.apple.com/`,
    `https://evil.example.test/${'G'.repeat(48)}`,
  ];
  const { subscriptionVersion } = await f.service.getSubscription(ACCOUNT_A, INSTALL_A);
  for (const endpoint of invalid) {
    const result = await f.service.putSubscription(ACCOUNT_A, INSTALL_A, { consent: true, subscription: subscription(endpoint) }, `deny-${crypto.randomUUID()}`, subscriptionVersion);
    assert.deepEqual(result, { status: 422, body: { error: 'unsupported-endpoint' } }, endpoint);
  }
  const malformedKeys = await f.service.putSubscription(ACCOUNT_A, INSTALL_A, {
    consent: true, subscription: { ...subscription(), keys: { auth: 'short', p256dh: 'not-a-p256-key' } },
  }, 'deny-keys', subscriptionVersion);
  assert.deepEqual(malformedKeys, { status: 422, body: { error: 'invalid-subscription' } });
});

test('accepted dispatch sends a generic payload and never exposes task or subscription secrets', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t);
  assert.equal((await enable(f.service)).status, 200);
  const created = await queueOnce(f.service);
  f.clock.advance(60_000);
  await runDue(f);
  assert.equal(f.sent.length, 1);
  // The transport necessarily receives its endpoint and keys.  The assertion
  // is deliberately limited to the lock-screen payload it receives.
  const observedPayload = JSON.stringify(f.sent[0].payload);
  assert.equal(observedPayload.includes('private-task-title'), false, 'lock-screen payload must be generic');
  assert.deepEqual(f.sent[0].payload, {
    v: 1, occurrenceId: created.body.reminder.remote.occurrenceId, scheduleId: created.body.reminder.remote.scheduleId, reminderId: 'reminder-a',
    route: '/', title: 'Reminder', body: 'You have a reminder', tag: `timetag:${created.body.reminder.remote.occurrenceId}`,
  });
  const publicSubscription = await f.service.getSubscription(ACCOUNT_A, INSTALL_A);
  const publicHealth = await f.service.health();
  assert.equal(JSON.stringify(publicSubscription).includes(FCM), false);
  assert.equal(JSON.stringify(publicSubscription).includes(P256DH), false);
  assert.equal(JSON.stringify(publicSubscription).includes(AUTH), false);
  assert.equal(JSON.stringify(publicHealth).includes(FCM), false);
  assert.equal(JSON.stringify(publicHealth).includes(P256DH), false);
  assert.equal(JSON.stringify(publicHealth).includes(AUTH), false);
});

test('health reports missing, active, stale and redacted queue diagnostics; stale health cannot enable but can revoke', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.service.health(), { healthy: false, heartbeatAt: null, oldestQueuedAgeMs: null, unknownCount: 0, lastError: null });
  await f.service.heartbeat();
  const active = await f.service.health();
  assert.equal(active.healthy, true);
  assert.equal(active.oldestQueuedAgeMs, null);
  assert.equal(active.unknownCount, 0);
  assert.equal(active.lastError, null);
  assert.equal((await enable(f.service)).status, 200);
  assert.equal((await enable(f.service, INSTALL_B, FCM, 'sub-b-active')).status, 200);
  assert.equal((await queueOnce(f.service)).status, 200);
  await queueOnce(f.service, INSTALL_B, 'still-active-queued');
  f.clock.advance(45_001);
  const stale = await f.service.health();
  assert.equal(stale.healthy, false);
  assert.equal(stale.oldestQueuedAgeMs, 0, 'a queued occurrence is not overdue before its due instant');
  const { subscriptionVersion } = await f.service.getSubscription(ACCOUNT_A, INSTALL_B);
  assert.equal((await subscriptionRequest(f.service, 'PUT', INSTALL_B, { consent: true, subscription: subscription() }, 'stale-enable', subscriptionVersion)).status, 503,
    'unhealthy worker cannot accept a new subscription');
  assert.equal((await subscriptionRequest(f.service, 'DELETE', INSTALL_A, undefined, 'stale-revoke')).status, 204,
    'revocation remains available while health is stale');
  assert.equal((await f.service.getSubscription(ACCOUNT_A, INSTALL_B)).state, 'active',
    'the queued health control remains subscribed after the other installation is revoked');
  f.clock.advance(15_000);
  assert.equal((await f.service.health()).oldestQueuedAgeMs, 1,
    'queue health reports the overdue active control occurrence, independent of the revoked subscription');
});

test('permanent, retryable, timeout, reset and malformed outcomes have distinct durable states', { skip: !POSTGRES_ENABLED }, async (t) => {
  const outcomes = [
    [{ statusCode: 201 }, 'accepted'],
    [Object.assign(new Error('gone'), { statusCode: 410 }), 'permanent'],
    [Object.assign(new Error('throttled'), { statusCode: 429 }), 'retry'],
    [Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), 'unknown'],
    [Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }), 'unknown'],
    [new Error('malformed provider reply'), 'unknown'],
  ];
  for (const [outcome, kind] of outcomes) {
    await t.test(`outcome ${kind}`, async (t) => {
      const f = await fixture(t, { sendPush: async () => { if (outcome instanceof Error) throw outcome; return outcome; } });
      assert.equal((await enable(f.service)).status, 200);
      const created = await queueOnce(f.service);
      f.clock.advance(60_000);
      await runDue(f);
      assert.equal(f.sent.length, 1, 'the first provider attempt is observed exactly once');
      if (kind === 'permanent') {
        assert.equal((await f.service.getSubscription(ACCOUNT_A, INSTALL_A)).state, 'inactive');
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0);
      } else if (kind === 'retry') {
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0, 'retry is delayed rather than immediately replayed');
        f.clock.advance(10_000);
        await runDue(f);
        assert.equal(f.sent.length, 2, 'the first explicit 429 retry waits ten seconds');
        f.clock.advance(29_999);
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0, 'the second retry is not early');
        f.clock.advance(1);
        await runDue(f);
        assert.equal(f.sent.length, 3, 'the second explicit 429 retry waits thirty seconds');
        await f.service.heartbeat();
        const health = await f.service.health();
        assert.equal(health.unknownCount, 0, 'a terminal 429 failure is not an ambiguous provider outcome');
        assert.equal(health.lastError, 'PUSH_DELIVERY_FAILED');
        const delivery = await f.pool.query(
          'SELECT state FROM timetag_push_deliveries WHERE occurrence_id=$1',
          [created.body.reminder.remote.occurrenceId],
        );
        assert.equal(delivery.rows.length, 1, 'the dispatched occurrence remains durably recorded');
        assert.equal(delivery.rows[0].state, 'failed', 'three explicit 429 responses leave the occurrence failed');
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0, 'an exhausted 429 must not send again or remain ambiguous');
      } else if (kind === 'unknown') {
        await f.service.heartbeat();
        const health = await f.service.health();
        assert.equal(health.unknownCount, 1);
        assert.equal(health.lastError, 'PUSH_DELIVERY_FAILED');
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0, 'unknown must never be blindly replayed');
      } else {
        assert.equal((await f.service.claimDueDeliveries(1)).length, 0, 'accepted delivery is terminal');
      }
    });
  }
});

test('a 410 from a dispatched old generation cannot deactivate its rotated successor', { skip: !POSTGRES_ENABLED }, async (t) => {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let started;
  const dispatchStarted = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, {
    sendPush: async () => {
      started();
      await released;
      throw Object.assign(new Error('gone'), { statusCode: 410 });
    },
  });
  assert.equal((await enable(f.service)).status, 200);
  await queueOnce(f.service);
  f.clock.advance(60_000);
  await f.service.heartbeat();
  const [row] = await f.service.claimDueDeliveries(1);
  assert.ok(row, 'the due occurrence is leased before dispatch');
  const completing = f.service.recordDeliveryResult(row);
  await dispatchStarted;
  const { subscriptionVersion } = await f.service.getSubscription(ACCOUNT_A, INSTALL_A);
  const rotated = await enable(f.service, INSTALL_A, APPLE, 'rotate-during-410', subscriptionVersion);
  assert.deepEqual(rotated, { status: 200, body: { state: 'active', subscriptionVersion: 2, expiresAt: null } });
  release();
  await completing;
  assert.deepEqual(await f.service.getSubscription(ACCOUNT_A, INSTALL_A),
    { state: 'active', subscriptionVersion: 2, expiresAt: null },
    'only the generation that received 410 may be deactivated');
});

test('unknown result survives restart without replay, falls back as pending, and cannot block another occurrence', { skip: !POSTGRES_ENABLED }, async (t) => {
  const f = await fixture(t, { sendPush: async (request) => request.payload.reminderId === 'unknown-a' ? { nonsense: true } : { statusCode: 201 } });
  assert.equal((await enable(f.service, INSTALL_A)).status, 200);
  assert.equal((await enable(f.service, INSTALL_B, FCM, 'sub-b')).status, 200);
  await queueOnce(f.service, INSTALL_A, 'unknown-a');
  await queueOnce(f.service, INSTALL_B, 'independent-b');
  f.clock.advance(60_000);
  await runDue(f);
  assert.equal(f.sent.length, 2);
  await f.service.heartbeat();
  assert.equal((await f.service.health()).unknownCount, 1, 'one uncertain occurrence does not suppress the accepted peer');
  const fallback = await f.service.fallbackForLocalDelivery(ACCOUNT_A, {
    installationId: INSTALL_A, reminderId: 'unknown-a', occurredAt: '2026-12-26T12:01:00.000Z',
  });
  assert.deepEqual(fallback, { status: 200, body: { state: 'pending' } });
  // A freshly constructed worker against the same durable schema represents a
  // restart after possible provider acceptance. It must not replay unknown.
  const { createPostgresPushServiceForTest } = require('../service.cjs');
  const afterRestart = [];
  const restarted = await createPostgresPushServiceForTest({
    pool: f.pool, clock: () => f.clock.now().getTime(),
    sendPush: async (request) => { afterRestart.push(structuredClone(request)); return { statusCode: 201 }; },
  });
  const again = await restarted.claimDueDeliveries(10);
  assert.equal(again.length, 0);
  assert.equal(afterRestart.length, 0);
});

test('a restart cannot replay a controlled in-flight provider call with ambiguous acceptance', { skip: !POSTGRES_ENABLED }, async (t) => {
  let release;
  const releaseSender = new Promise((resolve) => { release = resolve; });
  let started;
  const senderStarted = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, {
    sendPush: async () => { started(); await releaseSender; return { statusCode: 201 }; },
  });
  assert.equal((await enable(f.service)).status, 200);
  await queueOnce(f.service);
  f.clock.advance(60_000);
  await f.service.heartbeat();
  const [row] = await f.service.claimDueDeliveries(1);
  assert.ok(row, 'the due occurrence is claimed before calling the sender');
  const inFlight = f.service.recordDeliveryResult(row);
  await senderStarted;
  const { createPostgresPushServiceForTest } = require('../service.cjs');
  const replayed = [];
  const restarted = await createPostgresPushServiceForTest({
    pool: f.pool, clock: () => f.clock.now().getTime(),
    sendPush: async (request) => { replayed.push(request); return { statusCode: 201 }; },
  });
  assert.equal((await restarted.claimDueDeliveries(1)).length, 0,
    'the durable in-flight marker fences a restarted worker before provider acceptance is known');
  assert.equal(replayed.length, 0);
  release();
  await inFlight;
});
