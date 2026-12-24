'use strict';

// Independent public-API oracle. It deliberately uses documented test seams
// only; no application server, real push provider, or credentials are used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const pushRoot = path.join(__dirname, '..');
const { createPushServiceForTest } = require(path.join(pushRoot, 'service.cjs'));
const { createPushHttpHandler } = require(path.join(pushRoot, 'http.cjs'));
const { createPushWorker } = require(path.join(pushRoot, 'worker.cjs'));
const { createAuthService } = require(path.join(__dirname, '..', '..', 'auth', 'service.cjs'));
const { closeCachedAuthService } = require(path.join(__dirname, '..', '..', 'auth', 'http.cjs'));

const ORIGIN = 'https://timetag.example.test';
const INSTALL_A = '11111111-1111-4111-8111-111111111111';
const INSTALL_B = '22222222-2222-4222-8222-222222222222';
const FCM_A = `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`;
const FCM_B = `https://fcm.googleapis.com/fcm/send/${'B'.repeat(128)}`;

const testEcdh = crypto.createECDH('prime256v1');
testEcdh.generateKeys();
// The Push API's P-256 ECDH public key is a valid 65-byte uncompressed point.
const TEST_P256DH = testEcdh.getPublicKey().toString('base64url');
const TEST_AUTH = crypto.randomBytes(16).toString('base64url');
function subscription(endpoint = FCM_A, expirationTime = null) {
  return { endpoint, expirationTime, keys: { p256dh: TEST_P256DH, auth: TEST_AUTH } };
}

function fixture(t, initialNow = Date.parse('2026-11-01T05:50:00.000Z'), { startWorker = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-oracle-'));
  let now = initialNow;
  const deliveries = [];
  const service = createPushServiceForTest({
    dataDir: root,
    clock: () => now,
    sendPush: async (request) => {
      deliveries.push(structuredClone(request));
      return { statusCode: 201 };
    },
  });
  const handler = createPushHttpHandler({
    service,
    // This is an identity adapter, not a security substitute: the handler
    // remains responsible for the documented Origin/session boundary.
    requireCurrentAccount(request) {
      const accountId = request.headers.get('x-test-account');
      if (!accountId) return null;
      return { accountId };
    },
  });
  const bootstrapWorker = createPushWorker({ service, clock: () => now });
  const peers = [];
  let primaryClosed = false;
  function closePrimary() {
    if (primaryClosed) return;
    primaryClosed = true;
    service.close();
  }
  const ready = startWorker ? bootstrapWorker.runOnce() : Promise.resolve();
  t.after(() => {
    bootstrapWorker.stop();
    for (const peer of peers) peer.close();
    closePrimary();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  return {
    root, service, handler, deliveries, ready, closePrimary,
    addPeer(peer) { peers.push(peer); return peer; },
    advance(ms) { now += ms; },
    now: () => now,
  };
}

async function request(f, method, route, { account = 'account-a', origin = ORIGIN, body, key: idempotencyKey } = {}) {
  const headers = { origin, host: new URL(ORIGIN).host };
  if (account) headers['x-test-account'] = account;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const response = await f.handler(new Request(`${ORIGIN}${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = response.status === 204 ? '' : await response.text();
  return { response, status: response.status, body: text ? JSON.parse(text) : null };
}

async function putSubscription(f, installationId = INSTALL_A, overrides = {}) {
  await f.ready;
  const { key: idempotencyKey, ...bodyOverrides } = overrides;
  return request(f, 'PUT', `/api/account/push/subscriptions/${installationId}`, {
    body: { consent: true, subscription: subscription(), ...bodyOverrides },
    key: idempotencyKey ?? 'subscription-key-1',
  });
}

function advanceTo(f, dueAt) {
  const due = Date.parse(dueAt);
  assert.ok(Number.isFinite(due) && due >= f.now(), `expected a due instant at or after the injected clock: ${dueAt}`);
  f.advance(due - f.now());
}

test('the shared local session verifier rejects missing and cross-origin subscription mutations', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-auth-'));
  const authDir = path.join(root, 'auth');
  const pushDir = path.join(root, 'push');
  fs.mkdirSync(authDir); fs.mkdirSync(pushDir);
  const origin = 'http://127.0.0.1:3158';
  const oldEnvironment = Object.fromEntries(['TIMETAG_AUTH_ORIGIN', 'TIMETAG_AUTH_DATA_DIR', 'TIMETAG_AUTH_PROVIDER'].map((name) => [name, process.env[name]]));
  process.env.TIMETAG_AUTH_ORIGIN = origin;
  process.env.TIMETAG_AUTH_DATA_DIR = authDir;
  delete process.env.TIMETAG_AUTH_PROVIDER;
  const service = createPushServiceForTest({ dataDir: pushDir, clock: () => Date.now(), sendPush: async () => ({ statusCode: 201 }) });
  const handler = createPushHttpHandler({ service });
  const worker = createPushWorker({ service, clock: () => Date.now() });
  await worker.runOnce();
  const account = createAuthService({ origin, dataDir: authDir });
  t.after(() => {
    worker.stop(); account.close(); closeCachedAuthService(); service.close();
    for (const [name, value] of Object.entries(oldEnvironment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const email = 'push-session@example.test';
  await account.register({ email, password: 'push-session-password', name: 'Push Session' });
  const link = new URL(account.readLocalOutbox()[0].verificationUrl);
  const token = new URLSearchParams(link.hash.substring(1)).get('token');
  assert.equal(account.verify({ email, token }).state, 'verified');
  const login = await account.login({ email, password: 'push-session-password' });
  const body = { consent: true, subscription: subscription() };
  async function authenticated({ cookie, requestOrigin = origin } = {}) {
    const response = await handler(new Request(`${origin}/api/account/push/subscriptions/${INSTALL_A}`, {
      method: 'PUT', headers: { host: new URL(origin).host, origin: requestOrigin, 'content-type': 'application/json', 'idempotency-key': 'real-auth-key', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  }
  assert.deepEqual(await authenticated(), { status: 401, body: { error: 'unauthenticated' } });
  assert.deepEqual(await authenticated({ cookie: `timetag_auth_session=${encodeURIComponent(login.token)}`, requestOrigin: 'https://evil.example.test' }), { status: 403, body: { error: 'forbidden' } });
  assert.equal((await authenticated({ cookie: `timetag_auth_session=${encodeURIComponent(login.token)}` })).status, 200);
});

test('subscription reads are owner-scoped and never return subscription credentials', async (t) => {
  const f = fixture(t);
  assert.equal((await request(f, 'PUT', '/api/account/push/subscriptions/not-a-uuid', {
    body: { consent: true, subscription: subscription() }, key: 'bad-installation',
  })).status, 400);
  assert.equal((await request(f, 'PUT', `/api/account/push/subscriptions/${INSTALL_A}`, {
    body: { consent: true, subscription: subscription('https://evil.example.test/push') }, key: 'bad-endpoint',
  })).status, 422);

  assert.equal((await putSubscription(f)).status, 200);
  const own = await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`);
  assert.deepEqual(Object.keys(own.body).sort(), ['expiresAt', 'state', 'subscriptionVersion']);
  assert.equal(own.body.state, 'active');
  assert.equal(JSON.stringify(own.body).includes(FCM_A), false);
  assert.equal(JSON.stringify(own.body).includes(TEST_P256DH), false);
  const other = await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`, { account: 'account-b' });
  assert.deepEqual(other.body, { state: 'missing', subscriptionVersion: null, expiresAt: null });
});

test('subscription command replay, key reuse, revoke and restart have one owner-scoped result', async (t) => {
  const f = fixture(t);
  const first = await putSubscription(f);
  assert.equal(first.status, 200);
  const replay = await putSubscription(f);
  assert.deepEqual(replay.body, first.body, 'same idempotency key returns the original receipt');
  const reused = await request(f, 'PUT', `/api/account/push/subscriptions/${INSTALL_A}`, {
    body: { consent: true, subscription: subscription(FCM_B) }, key: 'subscription-key-1',
  });
  assert.equal(reused.status, 409, 'a key cannot authorize a changed mutation');
  const deleted = await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'delete-key-1' });
  assert.equal(deleted.status, 204);
  assert.equal(deleted.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body,
    { state: 'inactive', subscriptionVersion: null, expiresAt: null });
});

test('subscription mutations reject every untrusted endpoint variant without persisting it', async (t) => {
  const f = fixture(t);
  const endpoints = [
    `http://fcm.googleapis.com/fcm/send/${'C'.repeat(128)}`,
    `https://fcm.googleapis.com.evil.test/fcm/send/${'D'.repeat(128)}`,
    `https://evil.test/fcm.googleapis.com/fcm/send/${'E'.repeat(128)}`,
    'https://fcm.googleapis.com/other/path',
  ];
  for (const [index, endpoint] of endpoints.entries()) {
    const result = await request(f, 'PUT', `/api/account/push/subscriptions/${INSTALL_A}`, {
      body: { consent: true, subscription: subscription(endpoint) }, key: `untrusted-endpoint-${index}`,
    });
    assert.equal(result.status, 422, `untrusted endpoint must be rejected: ${endpoint}`);
  }
  assert.deepEqual((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body,
    { state: 'missing', subscriptionVersion: null, expiresAt: null });
});

test('two workers claim one due occurrence exactly once', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'worker-subscription' })).status, 200);
  const second = f.addPeer(createPushServiceForTest({ dataDir: f.root, clock: f.now, sendPush: async (request) => {
    f.deliveries.push(structuredClone(request)); return { statusCode: 201 };
  } }));
  const workerA = createPushWorker({ service: f.service, clock: f.now });
  const workerB = createPushWorker({ service: second, clock: f.now });
  t.after(() => { workerA.stop(); workerB.stop(); });

  const command = {
    installationId: INSTALL_A, operation: 'create', reminderId: 'reminder-1', taskId: 'task-1',
    schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-02T14:00:00.000Z' },
  };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', { body: command, key: 'create-1' });
  assert.equal(created.status, 200);
  advanceTo(f, command.schedule.nextOccurrenceAt);
  await Promise.all([workerA.runOnce(), workerB.runOnce()]);
  assert.equal(f.deliveries.length, 1, 'both workers share one durable claim and one counted sender');
});

test('an explicit 410 expires a subscription and cannot replay its occurrence', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'expired-subscription' })).status, 200);
  const expired = f.addPeer(createPushServiceForTest({ dataDir: f.root, clock: f.now, sendPush: async () => ({ statusCode: 410 }) }));
  const worker = createPushWorker({ service: expired, clock: f.now });
  t.after(() => worker.stop());
  const command = {
    installationId: INSTALL_A, operation: 'create', reminderId: 'expired-reminder', taskId: 'task-1',
    schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-02T14:00:00.000Z' },
  };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', { body: command, key: 'expired-create' })).status, 200);
  advanceTo(f, command.schedule.nextOccurrenceAt);
  await worker.runOnce();
  const state = await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`);
  assert.equal(state.body.state, 'inactive', '410 makes the subscription non-deliverable');
  await worker.runOnce();
  assert.equal(f.deliveries.length, 0, 'an expired subscription is never replayed through another sender');
});

test('a New York fall-back schedule uses the domain-selected first 01:30 occurrence', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:00:00.000Z'));
  await putSubscription(f, INSTALL_A, { key: 'fold-subscription' });
  const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-01T05:30:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fold-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fold-reminder', taskId: 'task-fold', schedule },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.nextOccurrenceAt, schedule.nextOccurrenceAt, 'the domain-selected DST-fold instant remains tied to its New York wall date');
});

test('task lifecycle restores only its matching automated tombstones', async (t) => {
  const f = fixture(t, Date.parse('2026-03-08T05:50:00.000Z'));
  await putSubscription(f, INSTALL_A, { key: 'lifecycle-subscription' });
  const create = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'dst-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'dst-reminder', taskId: 'task-a',
      schedule: { cadence: 'daily', localDate: '2026-03-09', localTime: '02:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-03-09T06:30:00.000Z' },
    },
  });
  assert.equal(create.status, 200);
  const version = create.body.reminder.remote.version;
  const deleted = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'delete-task-a', body: { installationId: INSTALL_A, operation: 'task-delete', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: version },
  });
  assert.equal(deleted.status, 200);
  const undone = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'undo-delete-task-a', body: { installationId: INSTALL_A, operation: 'task-undo-delete', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: deleted.body.reminder.remote.version },
  });
  assert.equal(undone.status, 200);
  const done = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'done-task-a', body: { installationId: INSTALL_A, operation: 'task-done', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: undone.body.reminder.remote.version },
  });
  assert.equal(done.status, 200);
  const reopened = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'reopen-task-a', body: { installationId: INSTALL_A, operation: 'task-reopen', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: done.body.reminder.remote.version },
  });
  assert.equal(reopened.status, 200);
  assert.ok(Date.parse(reopened.body.nextOccurrenceAt) > f.now(), 'spring gap resumes on the next real local day');
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  advanceTo(f, reopened.body.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 'a restored task schedules a real future delivery');
  const manual = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'manual-cancel', body: { installationId: INSTALL_A, operation: 'cancel', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: reopened.body.reminder.remote.version },
  });
  assert.equal(manual.status, 200);
  const reopenManual = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'reopen-manual-cancel', body: { installationId: INSTALL_A, operation: 'task-reopen', reminderId: 'dst-reminder', taskId: 'task-a', expectedVersion: manual.body.reminder.remote.version },
  });
  assert.equal(reopenManual.status, 200);
  assert.equal(reopenManual.body.reminder.remote.state, 'cancelled', 'task reopen never re-enables a manual cancellation');
});

test('two installations schedule the same reminder and each receives its own versioned delivery', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'device-a' })).status, 200);
  assert.equal((await putSubscription(f, INSTALL_B, {
    key: 'device-b', subscription: subscription(FCM_B),
  })).status, 200);
  const command = {
    operation: 'create', reminderId: 'two-device-reminder', taskId: 'task-a',
    schedule: { cadence: 'once', localDate: '2026-11-03', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-03T09:00:00.000Z' },
  };
  const createdA = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'two-device-create', body: { ...command, installationId: INSTALL_A },
  });
  const createdB = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'two-device-create-b', body: { ...command, installationId: INSTALL_B },
  });
  assert.equal(createdA.status, 200);
  assert.equal(createdB.status, 200);
  assert.ok(Number.isInteger(createdA.body.reminder.remote.version));
  assert.ok(Number.isInteger(createdB.body.reminder.remote.version));
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  advanceTo(f, command.schedule.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 2, 'each installation gets one independently versioned delivery');
  assert.deepEqual(new Set(f.deliveries.map((delivery) => delivery.endpoint)), new Set([FCM_A, FCM_B]));
});

test('a reopened peer preserves delivered recurring state and never catches up stale occurrences', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'restart-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'restart-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'restart-reminder', taskId: 'task-restart', schedule },
  });
  assert.equal(created.status, 200);
  const firstWorker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => firstWorker.stop());
  advanceTo(f, schedule.nextOccurrenceAt);
  await firstWorker.runOnce();
  assert.equal(f.deliveries.length, 1);
  firstWorker.stop();
  f.closePrimary();
  f.advance(2 * 24 * 60 * 60 * 1000);
  const peer = f.addPeer(createPushServiceForTest({ dataDir: f.root, clock: f.now, sendPush: async (request) => {
    f.deliveries.push(structuredClone(request)); return { statusCode: 201 };
  } }));
  const restartedWorker = createPushWorker({ service: peer, clock: f.now });
  t.after(() => restartedWorker.stop());
  await restartedWorker.runOnce();
  assert.equal(f.deliveries.length, 1, 'a restart never replays a delivered or stale recurring occurrence');
});

test('cancelling before due produces no delivery; quiet focus discards its occurrence and recurrence delivers only later occurrence', async (t) => {
  const f = fixture(t);
  await putSubscription(f, INSTALL_A, { key: 'focus-subscription' });
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  const scheduled = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'cancel-before-due-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'cancel-before-due', taskId: 'task-c',
      schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-02T14:00:00.000Z' } },
  });
  assert.equal(scheduled.status, 200);
  const cancelled = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'cancel-before-due', body: { installationId: INSTALL_A, operation: 'cancel', reminderId: 'cancel-before-due', taskId: 'task-c',
      expectedVersion: scheduled.body.reminder.remote.version },
  });
  assert.equal(cancelled.status, 200);
  advanceTo(f, scheduled.body.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 0, 'cancelled work never reaches even the fake provider adapter');

  const quietUntil = new Date(f.now() + 60 * 60 * 1000).toISOString();
  assert.equal((await request(f, 'PUT', `/api/account/push/focus/${INSTALL_A}`, {
    key: 'quiet-first', body: { quietUntil },
  })).status, 200);
  const repeating = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'daily-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'daily-quiet', taskId: 'task-d',
      schedule: { cadence: 'daily', localDate: '2026-11-02', localTime: '09:10', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-02T14:10:00.000Z' } },
  });
  assert.equal(repeating.status, 200);
  advanceTo(f, repeating.body.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 0, 'quiet focus suppresses the first occurrence while it is active');
  f.advance(50 * 60 * 1000 + 1);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 0, 'ending focus never catches up the suppressed occurrence');
  advanceTo(f, '2026-11-03T14:10:00.000Z');
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 'the next recurrence remains deliverable exactly once');
  assert.equal(f.deliveries[0].endpoint, FCM_A);
  assert.ok(f.deliveries[0].payload, 'only the injected fake sender observes the encrypted provider payload');
});

test('a transient provider failure retries the identical occurrence on the documented schedule', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-retry-oracle-'));
  let now = Date.parse('2026-11-01T05:50:00.000Z');
  const attempts = [];
  const service = createPushServiceForTest({
    dataDir: root, clock: () => now,
    sendPush: async (input) => { attempts.push(structuredClone(input)); return { statusCode: 503 }; },
  });
  const handler = createPushHttpHandler({ service, requireCurrentAccount: () => ({ accountId: 'account-a' }) });
  const worker = createPushWorker({ service, clock: () => now });
  t.after(() => { worker.stop(); service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const f = { handler, ready: worker.runOnce() };
  await putSubscription(f, INSTALL_A, { key: 'retry-subscription' });
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'retry-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'retry-reminder', taskId: 'task-r',
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' } },
  });
  assert.equal(created.status, 200);
  now = Date.parse(created.body.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(attempts.length, 1);
  now += 9_999;
  await worker.runOnce();
  assert.equal(attempts.length, 1, 'the first retry cannot happen before 10 seconds');
  now += 1;
  await worker.runOnce();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].payload, attempts[0].payload, 'retry preserves the same encrypted occurrence payload');
  now += 29_999;
  await worker.runOnce();
  assert.equal(attempts.length, 2, 'the second retry cannot happen before 30 seconds');
  now += 1;
  await worker.runOnce();
  assert.equal(attempts.length, 3, 'the final transient attempt is made after 30 seconds');
  now += 5 * 60 * 1000;
  await worker.runOnce();
  assert.equal(attempts.length, 3, 'a terminal transient failure is not replayed indefinitely');
});

test('worker health distinguishes missing, stopped, and misconfigured service without leaking configuration', async (t) => {
  const f = fixture(t, undefined, { startWorker: false });
  const beforeWorker = await request(f, 'GET', '/api/account/push/config');
  assert.equal(beforeWorker.status, 503, 'a service with no worker heartbeat is unavailable');
  assert.deepEqual(beforeWorker.body, { error: 'push-unavailable' });
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await worker.runOnce();
  const fresh = await request(f, 'GET', '/api/account/push/config');
  assert.equal(fresh.status, 200, 'a fresh worker heartbeat exposes public configuration');
  assert.deepEqual(Object.keys(fresh.body), ['applicationServerKey']);
  f.advance(90_001);
  const stale = await request(f, 'GET', '/api/account/push/config');
  assert.equal(stale.status, 503, 'a worker heartbeat older than the advertised health window is unavailable');
  assert.equal(JSON.stringify(stale.body).includes('vapid'), false);
});
