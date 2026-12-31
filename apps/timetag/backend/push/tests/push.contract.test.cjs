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
const { checkVersionContract, checkWithdrawnConsent } = require('./subscription-version-oracle.cjs');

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

function fixture(t, initialNow = Date.parse('2026-11-01T05:50:00.000Z'), { startWorker = true, sendPush } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-oracle-'));
  let now = initialNow;
  const deliveries = [];
  const service = createPushServiceForTest({
    dataDir: root,
    clock: () => now,
    sendPush: async (request) => {
      deliveries.push(structuredClone(request));
      if (sendPush) return sendPush(request, { advance(ms) { now += ms; }, now: () => now });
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

async function request(f, method, route, options = {}) {
  const {
    account = 'account-a', origin = ORIGIN, body, key: idempotencyKey, ifMatch,
  } = options;
  // `undefined` is a meaningful negative case for this security boundary.
  // Default only when callers did not supply the option at all.
  const initiatingAccount = Object.hasOwn(options, 'initiatingAccount') ? options.initiatingAccount : account;
  const headers = { origin, host: new URL(ORIGIN).host };
  if (account) headers['x-test-account'] = account;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  if (ifMatch !== undefined) headers['if-match'] = ifMatch;
  if (method !== 'GET' && initiatingAccount !== undefined) headers['x-timetag-account'] = encodeURIComponent(initiatingAccount);
  const response = await f.handler(new Request(`${ORIGIN}${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = response.status === 204 ? '' : await response.text();
  return { response, status: response.status, body: text ? JSON.parse(text) : null };
}

async function putSubscription(f, installationId = INSTALL_A, overrides = {}) {
  await f.ready;
  const { key: idempotencyKey, expectedVersion, ...bodyOverrides } = overrides;
  return request(f, 'PUT', `/api/account/push/subscriptions/${installationId}`, {
    body: { consent: true, subscription: subscription(), ...bodyOverrides },
    key: idempotencyKey ?? 'subscription-key-1',
    ifMatch: expectedVersion === undefined ? undefined : `"${expectedVersion}"`,
  });
}

async function readSubscriptionVersion(f, installationId = INSTALL_A) {
  const { body } = await request(f, 'GET', `/api/account/push/subscriptions/${installationId}`);
  assert.ok(Number.isSafeInteger(body.subscriptionVersion) && body.subscriptionVersion > 0);
  return body.subscriptionVersion;
}

function advanceTo(f, dueAt) {
  const due = Date.parse(dueAt);
  assert.ok(Number.isFinite(due) && due >= f.now(), `expected a due instant at or after the injected clock: ${dueAt}`);
  f.advance(due - f.now());
}

test('SQLite accepts only a strong current version for authenticated updates and isolates owners and receipts', async (t) => {
  const f = fixture(t, Date.parse('2026-12-26T12:00:00.000Z'));
  await f.ready;
  await checkVersionContract(t, { service: f.service, subscription: subscription(), heartbeat: () => f.service.heartbeat() });
});

test('SQLite keeps confirmed withdrawal when a held authenticated PUT arrives and only new consent resumes future work', async (t) => {
  const f = fixture(t, Date.parse('2026-12-26T12:00:00.000Z'));
  await f.ready;
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await checkWithdrawnConsent(t, {
    service: f.service, subscription: subscription(), heartbeat: () => f.service.heartbeat(),
    advanceTo: (at) => advanceTo(f, at), dispatch: () => worker.runOnce(), sent: f.deliveries,
  });
});

test('the shared local session verifier rejects missing and cross-origin subscription mutations', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-auth-'));
  const authDir = path.join(root, 'auth');
  const pushDir = path.join(root, 'push');
  fs.mkdirSync(authDir); fs.mkdirSync(pushDir);
  const origin = 'http://127.0.0.1:3158';
  const oldEnvironment = Object.fromEntries(['TIMETAG_AUTH_ORIGIN', 'TIMETAG_AUTH_DATA_DIR', 'TIMETAG_AUTH_PROVIDER', 'TIMETAG_PUSH_ADMISSION_MODE'].map((name) => [name, process.env[name]]));
  process.env.TIMETAG_AUTH_ORIGIN = origin;
  process.env.TIMETAG_AUTH_DATA_DIR = authDir;
  process.env.TIMETAG_PUSH_ADMISSION_MODE = 'disabled';
  delete process.env.TIMETAG_AUTH_PROVIDER;
  const service = createPushServiceForTest({ dataDir: pushDir, clock: () => Date.now(), sendPush: async () => ({ statusCode: 201 }) });
  const handler = createPushHttpHandler({ service });
  const worker = createPushWorker({ service, clock: () => Date.now() });
  await worker.runOnce();
  const account = createAuthService({ origin, dataDir: authDir });
  t.after(async () => {
    worker.stop(); account.close(); await closeCachedAuthService(); service.close();
    for (const [name, value] of Object.entries(oldEnvironment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const email = 'push-session@example.test';
  await account.register({ email, password: 'push-session-password', name: 'Push Session' });
  const link = new URL(account.readLocalOutbox()[0].verificationUrl);
  const token = new URLSearchParams(link.hash.substring(1)).get('token');
  assert.equal(account.verify({ email, token }).state, 'verified');
  const login = await account.login({ email, password: 'push-session-password' });
  const currentAccount = account.current(login.token).account;
  assert.ok(currentAccount, 'the authenticated session exposes the initiating account id');
  const body = { consent: true, subscription: subscription() };
  async function authenticated({ cookie, requestOrigin = origin, initiatingAccount } = {}) {
    const response = await handler(new Request(`${origin}/api/account/push/subscriptions/${INSTALL_A}`, {
      method: 'PUT', headers: { host: new URL(origin).host, origin: requestOrigin, 'content-type': 'application/json', 'idempotency-key': 'real-auth-key', ...(initiatingAccount === undefined ? {} : { 'x-timetag-account': encodeURIComponent(initiatingAccount) }), ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  }
  assert.deepEqual(await authenticated(), { status: 401, body: { error: 'unauthenticated' } });
  assert.deepEqual(await authenticated({ cookie: `timetag_auth_session=${encodeURIComponent(login.token)}`, requestOrigin: 'https://evil.example.test' }), { status: 403, body: { error: 'forbidden' } });
  assert.deepEqual(await authenticated({ cookie: `timetag_auth_session=${encodeURIComponent(login.token)}` }), { status: 403, body: { error: 'account-mismatch' } });
  assert.equal((await authenticated({ cookie: `timetag_auth_session=${encodeURIComponent(login.token)}`, initiatingAccount: currentAccount.id })).status, 200);
});

test('every push mutation binds the initiating account before accepting the session', async (t) => {
  const f = fixture(t);
  const operations = [
    ['PUT', `/api/account/push/subscriptions/${INSTALL_A}`, { consent: true, subscription: subscription() }, 'bound-put'],
    ['DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, undefined, 'bound-delete'],
    ['PUT', `/api/account/push/focus/${INSTALL_A}`, { quietUntil: null }, 'bound-focus'],
    ['POST', '/api/account/push/reminders/commands', {
      installationId: INSTALL_A, operation: 'create', reminderId: 'bound-reminder', taskId: 'bound-task',
      schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T09:00:00.000Z' },
    }, 'bound-command'],
    ['POST', '/api/account/push/reminders/fallback', {
      installationId: INSTALL_A, reminderId: 'bound-reminder', occurredAt: '2026-11-02T09:00:00.000Z',
    }, undefined],
  ];
  for (const [method, route, body, key] of operations) {
    const missing = await request(f, method, route, { body, key, initiatingAccount: undefined });
    assert.deepEqual([missing.status, missing.body], [403, { error: 'account-mismatch' }], `${method} ${route} rejects a missing initiating account`);
    const wrong = await request(f, method, route, { body, key: `${key}-wrong`, initiatingAccount: 'account-b' });
    assert.deepEqual([wrong.status, wrong.body], [403, { error: 'account-mismatch' }], `${method} ${route} rejects a session switched to another account`);
  }
  assert.deepEqual((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body,
    { state: 'missing', subscriptionVersion: null, expiresAt: null }, 'rejected mutations have no owner-visible side effect');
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
  const version = await readSubscriptionVersion(f);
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
    { state: 'inactive', subscriptionVersion: version + 1, expiresAt: null });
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

test('a valid later New York fall-back instant remains selected when the schedule is saved', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:00:00.000Z'));
  await putSubscription(f, INSTALL_A, { key: 'later-fold-subscription' });
  const schedule = { cadence: 'weekly', localDate: '2026-11-01', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-01T06:30:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'later-fold-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'later-fold-reminder', taskId: 'task-fold', schedule },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.nextOccurrenceAt, schedule.nextOccurrenceAt,
    'the server validates the selected later fold instead of rebuilding the earlier same-wall-clock instant');
});

test('the push API rejects a once schedule whose instant disagrees with its selected wall time', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:00:00.000Z'));
  await putSubscription(f, INSTALL_A, { key: 'incoherent-once-subscription' });
  const result = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'incoherent-once-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'incoherent-once-reminder', taskId: 'task-coherence',
      schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T10:00:00.000Z' },
    },
  });
  assert.equal(result.status, 422);
  assert.deepEqual(result.body, { kind: 'rejected', code: 'invalid-schedule' },
    'a syntactically future instant cannot replace the user-selected wall-clock occurrence');
});

test('an elapsed coherent daily schedule advances to its next selected local day', async (t) => {
  const f = fixture(t, Date.parse('2026-11-02T07:00:00.000Z'));
  await putSubscription(f, INSTALL_A, { key: 'elapsed-daily-subscription' });
  const result = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'elapsed-daily-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'elapsed-daily-reminder', taskId: 'task-daily',
      schedule: { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.nextOccurrenceAt, '2026-11-03T06:00:00.000Z',
    'the service retains the schedule meaning and advances only the already elapsed recurrence');
});

test('a cancellation fence blocks a delayed older create before it can schedule delivery', async (t) => {
  const f = fixture(t);
  await putSubscription(f, INSTALL_A, { key: 'fence-subscription' });
  const cancellation = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fence-cancel', body: { installationId: INSTALL_A, operation: 'cancel', reminderId: 'fenced-reminder', taskId: 'task-fence', intentSequence: 2 },
  });
  assert.equal(cancellation.status, 422, 'the local record may be absent while a durable cancellation fence is recorded');
  assert.deepEqual(cancellation.body, { kind: 'rejected', code: 'reminder_not_found' });
  const delayedCreate = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fence-delayed-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'fenced-reminder', taskId: 'task-fence', intentSequence: 1,
      schedule: { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T09:00:00.000Z' },
    },
  });
  assert.equal(delayedCreate.status, 422, 'an older create cannot arrive after a cancellation and revive delivery');
  assert.deepEqual(delayedCreate.body, { kind: 'rejected', code: 'stale_intent' });
  f.advance(2 * 24 * 60 * 60 * 1000);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 0, 'the rejected delayed create has no durable delivery row');
});

test('a reschedule invalidates an already leased previous occurrence before dispatch', async (t) => {
  const f = fixture(t);
  await putSubscription(f, INSTALL_A, { key: 'lease-update-subscription' });
  const first = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'lease-update-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'lease-update-reminder', taskId: 'task-lease',
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' },
    },
  });
  assert.equal(first.status, 200);
  advanceTo(f, first.body.nextOccurrenceAt);
  const [leased] = f.service.claimDueDeliveries();
  assert.ok(leased, 'the first occurrence is claimed before a concurrent explicit edit');
  const update = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'lease-update-reschedule', body: {
      installationId: INSTALL_A, operation: 'update', reminderId: 'lease-update-reminder', taskId: 'task-lease', expectedVersion: first.body.reminder.remote.version,
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:05', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:05:00.000Z' },
    },
  });
  assert.equal(update.status, 200);
  await f.service.recordDeliveryResult(leased);
  assert.equal(f.deliveries.length, 0, 'the invalidated lease cannot send the superseded occurrence');
  advanceTo(f, update.body.nextOccurrenceAt);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 1, 'only the updated occurrence remains deliverable');
});

test('dispatch claims work as capacity becomes available instead of letting later rows lose their lease', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:50:00.000Z'), {
    sendPush: async (_request, clock) => { clock.advance(61_000); return { statusCode: 201 }; },
  });
  await putSubscription(f, INSTALL_A, { key: 'capacity-subscription' });
  for (const reminderId of ['capacity-one', 'capacity-two']) {
    const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `capacity-${reminderId}`, body: {
        installationId: INSTALL_A, operation: 'create', reminderId, taskId: reminderId,
        schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' },
      },
    });
    assert.equal(created.status, 200);
  }
  f.advance(10 * 60 * 1000);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 2, 'a slow first provider call cannot expire an unstarted due delivery');
});

test('a transient retry delay starts when the provider attempt finishes', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:50:00.000Z'), {
    sendPush: async (_request, clock) => { clock.advance(15_000); return { statusCode: 503 }; },
  });
  await putSubscription(f, INSTALL_A, { key: 'retry-finish-subscription' });
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'retry-finish-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'retry-finish-reminder', taskId: 'task-retry-finish',
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' },
    },
  });
  assert.equal(created.status, 200);
  advanceTo(f, created.body.nextOccurrenceAt);
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1);
  f.advance(9_999);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 'retry remains delayed for ten seconds after the slow provider result');
  f.advance(1);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 2, 'retry begins only after the documented post-failure delay');
});

test('a renewed installation resumes future daily work after a 410 without replaying the expired occurrence', async (t) => {
  const f = fixture(t);
  await putSubscription(f, INSTALL_A, { key: 'renewal-initial-subscription' });
  const expired = f.addPeer(createPushServiceForTest({ dataDir: f.root, clock: f.now, sendPush: async () => ({ statusCode: 410 }) }));
  const expiredWorker = createPushWorker({ service: expired, clock: f.now });
  t.after(() => expiredWorker.stop());
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'renewal-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'renewal-reminder', taskId: 'task-renewal',
      schedule: { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' },
    },
  });
  assert.equal(created.status, 200);
  advanceTo(f, created.body.nextOccurrenceAt);
  await expiredWorker.runOnce();
  assert.equal((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body.state, 'inactive');
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'renewal-reenable-subscription', expectedVersion: await readSubscriptionVersion(f) })).status, 200);
  advanceTo(f, '2026-11-02T06:00:00.000Z');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 1, 'renewal keeps future recurrence deliverable on the same installation');
  assert.equal(f.deliveries[0].payload.reminderId, 'renewal-reminder');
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

test('transient retries consume only their occurrence and retain the installation for a later reminder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-retry-oracle-'));
  let now = Date.parse('2026-11-01T05:50:00.000Z');
  const attempts = [];
  const service = createPushServiceForTest({
    dataDir: root, clock: () => now,
    sendPush: async (input) => {
      attempts.push(structuredClone(input));
      const retryAttempts = attempts.filter((attempt) => attempt.payload.reminderId === 'retry-reminder').length;
      return input.payload.reminderId === 'retry-reminder' && retryAttempts <= 3 ? { statusCode: 503 } : { statusCode: 201 };
    },
  });
  const handler = createPushHttpHandler({ service, requireCurrentAccount: () => ({ accountId: 'account-a' }) });
  const worker = createPushWorker({ service, clock: () => now });
  t.after(() => { worker.stop(); service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const f = { handler, ready: worker.runOnce() };
  await putSubscription(f, INSTALL_A, { key: 'retry-subscription' });
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'retry-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'retry-reminder', taskId: 'task-r',
      schedule: { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' } },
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
  assert.equal((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body.state, 'active',
    'exhausting one transient occurrence must not revoke the device subscription');
  const later = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'retry-later-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'retry-later', taskId: 'task-r-later',
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:06', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:06:00.000Z' } },
  });
  assert.equal(later.status, 200, 'the retained installation accepts another reminder');
  now = Date.parse(later.body.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(attempts.length, 4, 'a later reminder still reaches the injected provider after the transient failure');
  assert.equal(attempts[3].payload.reminderId, 'retry-later');
  now = Date.parse('2026-11-02T06:00:00.000Z');
  await worker.runOnce();
  assert.equal(attempts.length, 5, 'the next daily occurrence remains deliverable after the exhausted transient occurrence');
  assert.equal(attempts[4].payload.reminderId, 'retry-reminder');
});

test('an explicit update can reassign and unlink a reminder without widening task lifecycle authority', async (t) => {
  const f = fixture(t);
  await putSubscription(f, INSTALL_A, { key: 'task-reassign-subscription' });
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'task-reassign-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'task-reassign-reminder', taskId: 'task-a',
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' } },
  });
  assert.equal(created.status, 200);
  const linked = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'task-reassign-link', body: { installationId: INSTALL_A, operation: 'update', reminderId: 'task-reassign-reminder', taskId: 'task-b',
      expectedVersion: created.body.reminder.remote.version,
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:05', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:05:00.000Z' } },
  });
  assert.equal(linked.status, 200, 'the editor may explicitly move a reminder to another task');
  assert.equal(linked.body.reminder.taskId, 'task-b');
  for (const operation of ['task-done', 'task-delete', 'task-undo-delete', 'task-reopen']) {
    const missingOwner = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `task-reassign-linked-missing-owner-${operation}`,
      body: { installationId: INSTALL_A, operation, reminderId: 'task-reassign-reminder', expectedVersion: linked.body.reminder.remote.version },
    });
    assert.equal(missingOwner.status, 422, `a linked reminder rejects ${operation} without its owning task id`);
    assert.deepEqual(missingOwner.body, { kind: 'rejected', code: 'task_owner_mismatch' });
  }
  const staleTask = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'task-reassign-stale-lifecycle', body: { installationId: INSTALL_A, operation: 'task-done', reminderId: 'task-reassign-reminder', taskId: 'task-a', expectedVersion: linked.body.reminder.remote.version },
  });
  assert.equal(staleTask.status, 422, 'the former task cannot cancel a reassigned reminder');
  const unlinked = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'task-reassign-unlink', body: { installationId: INSTALL_A, operation: 'update', reminderId: 'task-reassign-reminder',
      expectedVersion: linked.body.reminder.remote.version,
      schedule: { cadence: 'once', localDate: '2026-11-01', localTime: '06:10', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:10:00.000Z' } },
  });
  assert.equal(unlinked.status, 200, 'an explicit update may make the reminder standalone');
  assert.equal(unlinked.body.reminder.taskId, undefined);
  for (const operation of ['task-done', 'task-delete', 'task-undo-delete', 'task-reopen']) {
    const missingOwner = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `task-reassign-unlinked-missing-owner-${operation}`,
      body: { installationId: INSTALL_A, operation, reminderId: 'task-reassign-reminder', expectedVersion: unlinked.body.reminder.remote.version },
    });
    assert.equal(missingOwner.status, 422, `a standalone reminder rejects ${operation} without a task id`);
    assert.deepEqual(missingOwner.body, { kind: 'rejected', code: 'task_owner_mismatch' });
  }
  const formerLinkedTask = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'task-reassign-unlinked-lifecycle', body: { installationId: INSTALL_A, operation: 'task-done', reminderId: 'task-reassign-reminder', taskId: 'task-b', expectedVersion: unlinked.body.reminder.remote.version },
  });
  assert.equal(formerLinkedTask.status, 422, 'a standalone reminder is not mutable through its former task lifecycle');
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

test('an unchanged update keeps a claimed recurring occurrence deliverable exactly once', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'same-occurrence-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'same-occurrence-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'same-occurrence-reminder', taskId: 'task-same-occurrence', intentSequence: 1, schedule },
  });
  assert.equal(created.status, 200);
  advanceTo(f, schedule.nextOccurrenceAt);
  const [leased] = f.service.claimDueDeliveries();
  assert.ok(leased, 'the due occurrence is actively leased before the unchanged editor save');

  const updated = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'same-occurrence-update', body: {
      installationId: INSTALL_A, operation: 'update', reminderId: 'same-occurrence-reminder', taskId: 'task-same-occurrence',
      expectedVersion: created.body.reminder.remote.version, intentSequence: 2,
    },
  });
  assert.equal(updated.status, 200, 'an edit without a replacement schedule is accepted');
  assert.equal(updated.body.nextOccurrenceAt, schedule.nextOccurrenceAt, 'the saved occurrence remains the one already in flight');

  await f.service.recordDeliveryResult(leased);
  assert.equal(f.deliveries.length, 1, 'the in-flight sender still completes the preserved occurrence once');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 1, 'completion does not put the preserved occurrence back into the queue');

  advanceTo(f, '2026-11-02T06:00:00.000Z');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 2, 'completion advances the recurring schedule to its next occurrence');
});

test('new active schedules require an active subscription and stay bounded per account', async (t) => {
  const f = fixture(t);
  const schedule = { cadence: 'once', localDate: '2026-11-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T09:00:00.000Z' };
  const unavailable = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'inactive-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'inactive-reminder', taskId: 'task-inactive', schedule },
  });
  assert.deepEqual([unavailable.status, unavailable.body], [422, { kind: 'rejected', code: 'subscription_inactive' }]);

  assert.equal((await putSubscription(f, INSTALL_A, { key: 'admission-subscription' })).status, 200);
  let first;
  for (let index = 0; index < 256; index += 1) {
    const result = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `admission-create-${index}`, body: {
        installationId: INSTALL_A, operation: 'create', reminderId: `admission-${index}`, taskId: `task-admission-${index}`, schedule,
      },
    });
    assert.equal(result.status, 200, `active schedule ${index + 1} is admitted`);
    if (index === 0) first = result.body.reminder;
  }
  const overflow = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'admission-overflow', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'admission-overflow', taskId: 'task-admission-overflow', schedule },
  });
  assert.deepEqual([overflow.status, overflow.body], [429, { kind: 'rejected', code: 'reminder_limit' }]);

  const update = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'admission-update-existing', body: {
      installationId: INSTALL_A, operation: 'update', reminderId: 'admission-0', taskId: 'task-admission-0', expectedVersion: first.remote.version,
    },
  });
  assert.equal(update.status, 200, 'the account cap does not block editing an existing schedule');
  const cancelled = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'admission-cancel-existing', body: {
      installationId: INSTALL_A, operation: 'cancel', reminderId: 'admission-0', expectedVersion: update.body.reminder.remote.version,
    },
  });
  assert.equal(cancelled.status, 200, 'the account cap does not block cancellation');
});

test('revoking a full previous installation frees capacity without reviving inactive schedules', async (t) => {
  const f = fixture(t);
  const previousSchedule = { cadence: 'daily', localDate: '2026-11-02', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T09:00:00.000Z' };
  const replacementSchedule = { cadence: 'daily', localDate: '2026-11-03', localTime: '09:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-03T09:00:00.000Z' };
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'migration-previous-subscription' })).status, 200);
  for (let index = 0; index < 256; index += 1) {
    const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `migration-previous-create-${index}`,
      body: {
        installationId: INSTALL_A,
        operation: 'create',
        reminderId: `migration-previous-${index}`,
        taskId: `task-migration-previous-${index}`,
        schedule: previousSchedule,
      },
    });
    assert.equal(created.status, 200, `previous installation reminder ${index + 1} is admitted`);
  }

  assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'migration-previous-revoke' })).status, 204);
  advanceTo(f, previousSchedule.nextOccurrenceAt);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 0, 'revoked-installation schedules are inactive and cannot deliver while their old subscription is absent');

  assert.equal((await putSubscription(f, INSTALL_B, { key: 'migration-replacement-subscription' })).status, 200);
  const replacementReminders = [];
  for (let index = 0; index < 256; index += 1) {
    const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `migration-replacement-create-${index}`,
      body: {
        installationId: INSTALL_B,
        operation: 'create',
        reminderId: `migration-replacement-${index}`,
        taskId: `task-migration-replacement-${index}`,
        schedule: replacementSchedule,
      },
    });
    assert.equal(created.status, 200, `replacement installation reminder ${index + 1} is admitted after previous revocation`);
    replacementReminders.push(created.body.reminder);
  }

  const revokedVersion = await readSubscriptionVersion(f);
  const deniedEnable = await putSubscription(f, INSTALL_A, { key: 'migration-previous-reenable', expectedVersion: revokedVersion });
  assert.deepEqual([deniedEnable.status, deniedEnable.body], [429, { error: 'reminder_limit' }],
    're-enabling the previous device itself cannot exceed capacity already used by its replacement');
  assert.deepEqual((await request(f, 'GET', `/api/account/push/subscriptions/${INSTALL_A}`)).body,
    { state: 'inactive', subscriptionVersion: revokedVersion, expiresAt: null },
    'the rejected re-enable keeps the previous installation non-deliverable');

  for (let index = 0; index < replacementReminders.length; index += 1) {
    const freed = await request(f, 'POST', '/api/account/push/reminders/commands', {
      key: `migration-replacement-cancel-${index}`,
      body: {
        installationId: INSTALL_B,
        operation: 'cancel',
        reminderId: `migration-replacement-${index}`,
        taskId: `task-migration-replacement-${index}`,
        expectedVersion: replacementReminders[index].remote.version,
      },
    });
    assert.equal(freed.status, 200, `replacement reminder ${index + 1} releases capacity`);
  }
  const retried = await putSubscription(f, INSTALL_A, { key: 'migration-previous-reenable', expectedVersion: revokedVersion });
  assert.equal(retried.status, 200, 'the earlier capacity denial does not persist a receipt that poisons the retry after enough space is available');
});

test('fallback hands a due occurrence to the local device only after remote delivery becomes unavailable', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'fallback-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fallback-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fallback-reminder', taskId: 'task-fallback', schedule },
  });
  assert.equal(created.status, 200);
  assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'fallback-disable' })).status, 204);
  advanceTo(f, schedule.nextOccurrenceAt);

  const fallback = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-reminder', occurredAt: schedule.nextOccurrenceAt },
  });
  assert.deepEqual([fallback.status, fallback.body], [200, { state: 'local' }]);
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-reminder', occurredAt: schedule.nextOccurrenceAt },
  })).body.state, 'local', 'the local handoff is a durable idempotent outcome rather than another remote send');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 0, 'a locally handed-off occurrence never reaches the remote provider later');
  const unknownOccurrence = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-reminder', occurredAt: '2026-11-01T06:00:01.000Z' },
  });
  assert.deepEqual([unknownOccurrence.status, unknownOccurrence.body], [200, { state: 'remote' }],
    'a well-formed unknown instant never consumes an arbitrary occurrence or grants local delivery');
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-reminder', occurredAt: schedule.nextOccurrenceAt, title: 'private reminder text' },
  })).status, 400, 'the fallback protocol rejects reminder text instead of accepting it for server storage');
});

test('fallback leaves a healthy leased occurrence with the remote owner', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'fallback-pending-subscription' })).status, 200);
  const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fallback-pending-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fallback-pending', taskId: 'task-fallback-pending', schedule },
  })).status, 200);
  advanceTo(f, schedule.nextOccurrenceAt);
  const [leased] = f.service.claimDueDeliveries();
  assert.ok(leased, 'the due occurrence is leased to a healthy remote sender');
  const result = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-pending', occurredAt: schedule.nextOccurrenceAt },
  });
  assert.deepEqual([result.status, result.body], [200, { state: 'pending' }]);
  await f.service.recordDeliveryResult(leased);
  assert.equal(f.deliveries.length, 1, 'the fallback query did not steal a live remote lease');
});

test('fallback distinguishes failed and sent occurrences without leaking another account schedule', async (t) => {
  const f = fixture(t, Date.parse('2026-11-01T05:50:00.000Z'), {
    sendPush: async (request) => request.payload.reminderId === 'fallback-failed' ? { statusCode: 410 } : { statusCode: 201 },
  });
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'fallback-state-subscription' })).status, 200);
  const sentSchedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fallback-state-create-sent', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fallback-sent', taskId: 'fallback-sent', schedule: sentSchedule },
  })).status, 200);
  advanceTo(f, sentSchedule.nextOccurrenceAt);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  const failedSchedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:05', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:05:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fallback-state-create-failed', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fallback-failed', taskId: 'fallback-failed', schedule: failedSchedule },
  })).status, 200);
  advanceTo(f, failedSchedule.nextOccurrenceAt);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  const failed = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-failed', occurredAt: failedSchedule.nextOccurrenceAt },
  });
  const sent = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-sent', occurredAt: sentSchedule.nextOccurrenceAt },
  });
  const otherAccount = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    account: 'account-b', body: { installationId: INSTALL_A, reminderId: 'fallback-sent', occurredAt: sentSchedule.nextOccurrenceAt },
  });
  assert.deepEqual([failed.body, sent.body, otherAccount.body], [{ state: 'local' }, { state: 'remote' }, { state: 'remote' }],
    'a failed exact occurrence may be delivered locally, while sent and foreign records stay remote-owned');
});

test('a stale worker hands a due daily occurrence to local delivery and preserves its next recurrence', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'fallback-stale-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '08:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T08:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'fallback-stale-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'fallback-stale', taskId: 'task-fallback-stale', schedule },
  })).status, 200);
  f.advance(90_001);
  advanceTo(f, schedule.nextOccurrenceAt);
  const handoff = await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'fallback-stale', occurredAt: schedule.nextOccurrenceAt },
  });
  assert.deepEqual([handoff.status, handoff.body], [200, { state: 'local' }]);
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 0, 'the worker cannot send an occurrence that was handed to the local device');
  advanceTo(f, '2026-11-02T08:00:00.000Z');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 1, 'the next recurring occurrence remains remote-deliverable after local fallback');
});

test('re-enabling an installation before a future daily occurrence restores exactly one remote delivery', async (t) => {
  const f = fixture(t);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'renew-before-due-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-02', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-02T06:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'renew-before-due-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'renew-before-due', taskId: 'task-renew-before-due', schedule },
  })).status, 200);
  assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'renew-before-due-disable' })).status, 204);
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'renew-before-due-enable', expectedVersion: await readSubscriptionVersion(f) })).status, 200);

  advanceTo(f, schedule.nextOccurrenceAt);
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 'renewing before due restores the original remote occurrence');
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 'the restored occurrence cannot be delivered twice');

  advanceTo(f, '2026-11-03T06:00:00.000Z');
  await worker.runOnce();
  assert.equal(f.deliveries.length, 2, 'the following daily occurrence remains remote-deliverable');
});

test('re-enabling during a live daily lease preserves the next remote occurrence exactly once', async (t) => {
  let releaseFirstSend;
  const firstSendReleased = new Promise((resolve) => { releaseFirstSend = resolve; });
  let firstSendStarted;
  const firstSendStartedPromise = new Promise((resolve) => { firstSendStarted = resolve; });
  const f = fixture(t, Date.parse('2026-11-01T05:50:00.000Z'), {
    sendPush: async (_request) => {
      firstSendStarted();
      await firstSendReleased;
      return { statusCode: 201 };
    },
  });
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'renew-live-lease-subscription' })).status, 200);
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'renew-live-lease-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'renew-live-lease', taskId: 'task-renew-live-lease', schedule },
  })).status, 200);
  advanceTo(f, schedule.nextOccurrenceAt);
  const [leased] = f.service.claimDueDeliveries();
  assert.ok(leased, 'the current daily occurrence is leased before the device disables Push');
  const inFlight = f.service.recordDeliveryResult(leased);
  await firstSendStartedPromise;

  try {
    assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'renew-live-lease-disable' })).status, 204);
    // Advancing to the due instant ages the fixture heartbeat. A real worker
    // continues to report health while the user re-enables this device.
    f.service.heartbeat();
    assert.equal((await putSubscription(f, INSTALL_A, { key: 'renew-live-lease-enable', expectedVersion: await readSubscriptionVersion(f) })).status, 200);
  } finally {
    releaseFirstSend();
    await inFlight;
  }
  assert.equal(f.deliveries.length, 1, 'the already-started provider call is observed once and cannot be replayed after re-enable');

  advanceTo(f, '2026-11-02T06:00:00.000Z');
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await worker.runOnce();
  assert.equal(f.deliveries.length, 2, 'cancelling the live lease advances the daily series so the next occurrence remains remote-deliverable');
  await worker.runOnce();
  assert.equal(f.deliveries.length, 2, 'the next occurrence is not duplicated after the interrupted lease');
});

test('a locally consumed one-time occurrence stays consumed after an unchanged editor save', async (t) => {
  const f = fixture(t);
  const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'local-once-subscription' })).status, 200);
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'local-once-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'local-once', taskId: 'task-local-once', schedule },
  });
  assert.equal(created.status, 200);
  f.advance(90_001);
  advanceTo(f, schedule.nextOccurrenceAt);
  assert.deepEqual((await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'local-once', occurredAt: schedule.nextOccurrenceAt },
  })).body, { state: 'local' }, 'the stale remote worker atomically hands the exact once occurrence to local delivery');

  const updated = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'local-once-unchanged-update', body: {
      installationId: INSTALL_A, operation: 'update', reminderId: 'local-once', taskId: 'task-local-once',
      expectedVersion: created.body.reminder.remote.version,
    },
  });
  assert.equal(updated.status, 200, 'the unchanged editor save is still accepted after local consumption');
  await createPushWorker({ service: f.service, clock: f.now }).runOnce();
  assert.equal(f.deliveries.length, 0, 'the terminal local occurrence is never requeued as a duplicate remote notification');
});

test('fallback atomically owns a stale queued occurrence and an expired lease while a live lease stays pending', async (t) => {
  const stale = fixture(t);
  const staleSchedule = { cadence: 'once', localDate: '2026-11-01', localTime: '05:51', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T05:51:00.000Z' };
  assert.equal((await putSubscription(stale, INSTALL_A, { key: 'stale-before-due-subscription' })).status, 200);
  assert.equal((await request(stale, 'POST', '/api/account/push/reminders/commands', {
    key: 'stale-before-due-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'stale-before-due', taskId: 'task-stale-before-due', schedule: staleSchedule },
  })).status, 200);
  stale.advance(59_000);
  advanceTo(stale, staleSchedule.nextOccurrenceAt);
  assert.deepEqual((await request(stale, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'stale-before-due', occurredAt: staleSchedule.nextOccurrenceAt },
  })).body, { state: 'local' }, 'a worker heartbeat already stale immediately before due cannot retain the queued occurrence');

  const leased = fixture(t, Date.parse('2026-11-01T05:50:45.000Z'));
  const leaseSchedule = { cadence: 'once', localDate: '2026-11-01', localTime: '05:51', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T05:51:00.000Z' };
  assert.equal((await putSubscription(leased, INSTALL_A, { key: 'expired-lease-subscription' })).status, 200);
  assert.equal((await request(leased, 'POST', '/api/account/push/reminders/commands', {
    key: 'expired-lease-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'expired-lease', taskId: 'task-expired-lease', schedule: leaseSchedule },
  })).status, 200);
  advanceTo(leased, leaseSchedule.nextOccurrenceAt);
  const [liveLease] = leased.service.claimDueDeliveries();
  assert.ok(liveLease, 'the worker claims the due occurrence while its heartbeat is still healthy');
  assert.deepEqual((await request(leased, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'expired-lease', occurredAt: leaseSchedule.nextOccurrenceAt },
  })).body, { state: 'pending' }, 'a live lease remains exclusively remote-owned');
  leased.advance(60_001);
  const handoff = await request(leased, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'expired-lease', occurredAt: leaseSchedule.nextOccurrenceAt },
  });
  assert.deepEqual(handoff.body, { state: 'local' }, 'the expired lease is handed off atomically before the 75-second freshness window closes');
  assert.deepEqual((await request(leased, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'expired-lease', occurredAt: leaseSchedule.nextOccurrenceAt },
  })).body, { state: 'local' }, 'the local handoff remains idempotent after winning the expired lease');
  await leased.service.recordDeliveryResult(liveLease);
  assert.equal(leased.deliveries.length, 0, 'the abandoned sender cannot produce a second remote delivery after local handoff');
});

test('unknown installations cannot retain focus or cancellation fences', async (t) => {
  const f = fixture(t);
  const quietUntil = '2026-11-01T07:00:00.000Z';
  const unknownFocus = await request(f, 'PUT', `/api/account/push/focus/${INSTALL_A}`, {
    key: 'unknown-focus', body: { quietUntil },
  });
  assert.deepEqual([unknownFocus.status, unknownFocus.body], [422, { error: 'subscription_inactive' }]);
  const missingCancel = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'unknown-fence', body: { installationId: INSTALL_A, operation: 'cancel', reminderId: 'unknown-fence-reminder', taskId: 'task-unknown-fence', intentSequence: 2 },
  });
  assert.deepEqual([missingCancel.status, missingCancel.body], [422, { kind: 'rejected', code: 'reminder_not_found' }]);

  assert.equal((await putSubscription(f, INSTALL_A, { key: 'unknown-storage-subscription' })).status, 200);
  const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  const created = await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'unknown-fence-create', body: {
      installationId: INSTALL_A, operation: 'create', reminderId: 'unknown-fence-reminder', taskId: 'task-unknown-fence', intentSequence: 1, schedule,
    },
  });
  assert.equal(created.status, 200, 'the rejected missing-installation cancel did not leave a fence that rejects the first real create');
  assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'unknown-focus-revoke' })).status, 204);
  advanceTo(f, schedule.nextOccurrenceAt);
  assert.deepEqual((await request(f, 'POST', '/api/account/push/reminders/fallback', {
    body: { installationId: INSTALL_A, reminderId: 'unknown-fence-reminder', occurredAt: schedule.nextOccurrenceAt },
  })).body, { state: 'local' }, 'the rejected focus write left no quiet record that can suppress later fallback');
});

test('a delayed focus write cannot revive a revoked or expired subscription after it is re-enabled', async (t) => {
  const f = fixture(t);
  const quietUntil = '2026-11-01T08:00:00.000Z';
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'revoked-focus-subscription' })).status, 200);
  assert.equal((await request(f, 'DELETE', `/api/account/push/subscriptions/${INSTALL_A}`, { key: 'revoked-focus-delete' })).status, 204);
  const revokedFocus = await request(f, 'PUT', `/api/account/push/focus/${INSTALL_A}`, {
    key: 'revoked-focus-late-put', body: { quietUntil },
  });
  assert.deepEqual([revokedFocus.status, revokedFocus.body], [422, { error: 'subscription_inactive' }],
    'a delayed focus mutation cannot write against a revoked installation');
  assert.equal((await putSubscription(f, INSTALL_A, { key: 'revoked-focus-reenable', expectedVersion: await readSubscriptionVersion(f) })).status, 200);
  const revokedSchedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: '2026-11-01T06:00:00.000Z' };
  assert.equal((await request(f, 'POST', '/api/account/push/reminders/commands', {
    key: 'revoked-focus-create', body: { installationId: INSTALL_A, operation: 'create', reminderId: 'revoked-focus', taskId: 'task-revoked-focus', schedule: revokedSchedule },
  })).status, 200);
  const worker = createPushWorker({ service: f.service, clock: f.now });
  t.after(() => worker.stop());
  await worker.runOnce();
  advanceTo(f, revokedSchedule.nextOccurrenceAt);
  await worker.runOnce();
  assert.equal(f.deliveries.length, 1, 're-enabling cannot resurrect the rejected quiet focus and suppress the due reminder');

  const expiresAt = f.now() + 60_000;
  assert.equal((await putSubscription(f, INSTALL_B, {
    key: 'expired-focus-subscription', subscription: subscription(FCM_B, expiresAt),
  })).status, 200);
  f.advance(60_001);
  const expiredFocus = await request(f, 'PUT', `/api/account/push/focus/${INSTALL_B}`, {
    key: 'expired-focus-late-put', body: { quietUntil: new Date(f.now() + 60 * 60 * 1000).toISOString() },
  });
  assert.deepEqual([expiredFocus.status, expiredFocus.body], [422, { error: 'subscription_inactive' }],
    'an expired installation also rejects a delayed focus mutation');
});
