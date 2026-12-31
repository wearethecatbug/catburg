'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAuthService } = require('../../auth/service.cjs');
const { createPushHttpHandler } = require('../http.cjs');

const ORIGIN = 'http://127.0.0.1:3158';
const INSTALLATION = '11111111-1111-4111-8111-111111111111';
const SUBSCRIPTION = `/api/account/push/subscriptions/${INSTALLATION}`;
const CONFLICT = { status: 412, body: { error: 'subscription-version-conflict' } };
const MISSING = { status: 200, body: { state: 'missing', subscriptionVersion: null, expiresAt: null } };

async function authenticatedClient(t, service) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-version-auth-'));
  let auth;
  t.after(() => {
    try {
      auth?.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  auth = createAuthService({ origin: ORIGIN, dataDir });
  const accounts = {};
  for (const name of ['owner', 'other']) {
    const email = `${name}@push-version.example.test`;
    const password = 'disposable-test-password';
    const previous = new Set(auth.readLocalOutbox().map(({ verificationUrl }) => verificationUrl));
    await auth.register({ email, password, name });
    const messages = auth.readLocalOutbox().filter(({ verificationUrl }) => !previous.has(verificationUrl));
    assert.equal(messages.length, 1, 'registration writes exactly one local verification message');
    const link = new URL(messages[0].verificationUrl);
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.equal(auth.verify({ email, token }).state, 'verified');
    const login = await auth.login({ email, password });
    const account = auth.current(login.token).account;
    assert.ok(account);
    accounts[name] = { id: account.id, token: login.token };
  }
  assert.notEqual(accounts.owner.id, accounts.other.id);

  const handler = createPushHttpHandler({
    service,
    requireCurrentAccount(request) {
      const cookie = request.headers.get('cookie');
      const match = /^timetag_auth_session=(.+)$/.exec(cookie ?? '');
      const account = match ? auth.current(decodeURIComponent(match[1])).account : null;
      return account ? { accountId: account.id } : null;
    },
  });
  return {
    owner: accounts.owner.id,
    async request(method, route, { actor = 'owner', key, ifMatch, pendingCreate, body } = {}) {
      const account = accounts[actor];
      const headers = { host: new URL(ORIGIN).host, origin: ORIGIN };
      if (account) {
        headers.cookie = `timetag_auth_session=${encodeURIComponent(account.token)}`;
        if (method !== 'GET') headers['x-timetag-account'] = encodeURIComponent(account.id);
      }
      if (key !== undefined) headers['idempotency-key'] = key;
      if (ifMatch !== undefined) headers['if-match'] = ifMatch;
      if (pendingCreate !== undefined) headers['x-timetag-pending-create'] = pendingCreate;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await handler(new Request(`${ORIGIN}${route}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      }));
      return { status: response.status, body: response.status === 204 ? null : await response.json() };
    },
  };
}

function etag(version) {
  assert.ok(Number.isSafeInteger(version) && version > 0, 'the public version is a positive safe integer');
  return `"${version}"`;
}

async function checkVersionContract(t, { service, subscription, heartbeat }) {
  await heartbeat();
  const { request } = await authenticatedClient(t, service);
  const body = { consent: true, subscription };
  const missing = { status: 200, body: { state: 'missing', subscriptionVersion: null, expiresAt: null } };
  assert.deepEqual(await request('GET', SUBSCRIPTION), missing);
  assert.deepEqual(await request('DELETE', SUBSCRIPTION, { key: 'missing-delete' }),
    { status: 404, body: { error: 'subscription-not-found' } });
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'versioned-missing', ifMatch: '"1"' }), CONFLICT);
  assert.deepEqual(await request('GET', SUBSCRIPTION), missing);

  const created = await request('PUT', SUBSCRIPTION, { body, key: 'create-only' });
  assert.equal(created.status, 200);
  const active = await request('GET', SUBSCRIPTION);
  const version = active.body.subscriptionVersion;
  const ifMatch = etag(version);
  assert.deepEqual(active, { status: 200, body: { state: 'active', subscriptionVersion: version, expiresAt: null } });

  const malformed = ['W/"1"', '*', '1', '"1", "2"', '""', '"0"', '"-1"', '"+1"', '"01"', '" 1"', '"1.0"', '"1e0"', '"9007199254740992"'];
  for (const [index, header] of malformed.entries()) {
    assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: `malformed-${index}`, ifMatch: header }),
      { status: 400, body: { error: 'invalid-subscription-version' } }, `reject If-Match ${JSON.stringify(header)}`);
  }
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'versionless-existing' }), CONFLICT);
  assert.deepEqual(await request('GET', SUBSCRIPTION, { actor: 'other' }), missing);
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'foreign-version', ifMatch, actor: 'other' }), CONFLICT);
  assert.deepEqual(await request('DELETE', SUBSCRIPTION, { key: 'foreign-delete', actor: 'other' }),
    { status: 404, body: { error: 'subscription-not-found' } });
  assert.deepEqual(await request('GET', SUBSCRIPTION), active, 'rejected writes leave the original owner generation intact');

  const updated = await request('PUT', SUBSCRIPTION, { body, key: 'explicit-refresh', ifMatch });
  assert.equal(updated.status, 200, 'an exact strong tag accepts the unchanged JSON consent payload');
  const afterRefresh = await request('GET', SUBSCRIPTION);
  const refreshedVersion = afterRefresh.body.subscriptionVersion;
  assert.ok(refreshedVersion > version, 'a newly accepted versioned PUT advances its generation');
  const refreshedTag = etag(refreshedVersion);
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'explicit-refresh', ifMatch }), updated);
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'explicit-refresh', ifMatch: refreshedTag }),
    { status: 409, body: { error: 'idempotency-key-reused' } });
  assert.deepEqual(await request('GET', SUBSCRIPTION), afterRefresh, 'replay and changed-version reuse never perform another mutation');
}

async function checkWithdrawnConsent(t, { service, subscription, heartbeat, advanceTo, dispatch, sent }) {
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const delayedService = Object.create(service);
  delayedService.putSubscription = async (...args) => {
    if (args[3] === 'delayed-reused-consent') {
      enter(args);
      await held;
    }
    return service.putSubscription(...args);
  };
  const { owner, request } = await authenticatedClient(t, delayedService);
  await heartbeat();
  const body = { consent: true, subscription };
  const first = await request('PUT', SUBSCRIPTION, { body, key: 'initial-consent' });
  assert.equal(first.status, 200);
  const active = await request('GET', SUBSCRIPTION);
  assert.equal(active.body.state, 'active');
  const oldVersion = active.body.subscriptionVersion;
  const oldTag = etag(oldVersion);
  const due = '2026-12-26T12:01:00.000Z';
  const future = '2026-12-27T12:02:00.000Z';
  for (const [reminderId, nextOccurrenceAt] of [['due-while-withdrawn', due], ['due-after-renewal', future]]) {
    const queued = await request('POST', '/api/account/push/reminders/commands', {
      key: reminderId,
      body: {
        installationId: INSTALLATION, operation: 'create', reminderId, taskId: `task-${reminderId}`,
        schedule: { cadence: 'once', localDate: nextOccurrenceAt.slice(0, 10), localTime: nextOccurrenceAt.slice(11, 16), timeZone: 'UTC', nextOccurrenceAt },
      },
    });
    assert.equal(queued.status, 200);
    assert.equal(queued.body.kind, 'success');
    assert.equal(queued.body.nextOccurrenceAt, nextOccurrenceAt);
  }

  const delayed = request('PUT', SUBSCRIPTION, { body, ifMatch: oldTag, key: 'delayed-reused-consent' });
  let withdrawn;
  let stale;
  try {
    const args = await Promise.race([entered, delayed.then((response) => {
      assert.fail(`PUT finished before the post-authentication hold: ${JSON.stringify(response)}`);
    })]);
    assert.deepEqual(args.slice(0, 4), [owner, INSTALLATION, body, 'delayed-reused-consent']);
    assert.deepEqual(await request('DELETE', SUBSCRIPTION, { key: 'confirmed-withdrawal' }), { status: 204, body: null });
    withdrawn = { status: 200, body: { state: 'inactive', subscriptionVersion: oldVersion + 1, expiresAt: null } };
    assert.deepEqual(await request('GET', SUBSCRIPTION), withdrawn, 'withdrawal is committed before the held request enters storage');
  } finally {
    release();
    stale = await delayed;
  }

  // No browser-side cleanup follows the late response. Let the queued occurrence reach its own due instant.
  advanceTo(due);
  await dispatch();
  assert.deepEqual({
    latePut: stale, subscription: await request('GET', SUBSCRIPTION), attempts: sent.length,
  }, { latePut: CONFLICT, subscription: withdrawn, attempts: 0 });
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'late-versionless-reuse' }), CONFLICT);
  assert.deepEqual(await request('PUT', SUBSCRIPTION, { body, key: 'initial-consent' }), first,
    'the original accepted receipt remains replayable after withdrawal');
  assert.deepEqual(await request('GET', SUBSCRIPTION), withdrawn, 'receipt replay does not restore consent');

  advanceTo('2026-12-27T12:01:00.000Z');
  await heartbeat();
  const renewed = await request('PUT', SUBSCRIPTION, {
    body, key: 'genuine-new-consent', ifMatch: etag(withdrawn.body.subscriptionVersion),
  });
  assert.equal(renewed.status, 200);
  const afterRenewal = await request('GET', SUBSCRIPTION);
  assert.equal(afterRenewal.body.state, 'active');
  assert.ok(afterRenewal.body.subscriptionVersion > withdrawn.body.subscriptionVersion);
  await dispatch();
  assert.deepEqual(sent.map(({ payload }) => payload.reminderId), [], 'renewal cannot send a day-old occurrence');
  advanceTo(future);
  await dispatch();
  await dispatch();
  assert.deepEqual(sent.map(({ payload }) => payload.reminderId), ['due-after-renewal']);

  await t.test('withdrawal fences a held first create on a missing installation', async (t) => {
    const installationId = '22222222-2222-4222-8222-222222222222';
    const route = `/api/account/push/subscriptions/${installationId}`;
    const delayedKey = 'held-first-create';
    let enter;
    let release;
    const entered = new Promise((resolve) => { enter = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    delayedService.putSubscription = async (...args) => {
      if (args[3] === delayedKey) {
        enter(args);
        await held;
      }
      return service.putSubscription(...args);
    };
    await heartbeat();
    assert.deepEqual(await request('GET', route), MISSING);
    assert.deepEqual(await request('DELETE', route, { key: 'ordinary-missing-delete' }),
      { status: 404, body: { error: 'subscription-not-found' } });
    for (const [index, pendingCreate] of ['', '0', 'true', '01', '1, 1'].entries()) {
      const result = await request('DELETE', route, { key: `invalid-pending-create-${index}`, pendingCreate });
      assert.equal(result.status, 400, `reject pending-create header ${JSON.stringify(pendingCreate)}`);
    }
    assert.deepEqual(await request('GET', route), MISSING, 'invalid flags and ordinary DELETE leave the installation absent');

    const delayed = request('PUT', route, { key: delayedKey, body });
    let withdrawn;
    let latePut;
    try {
      const args = await Promise.race([entered, delayed.then((response) => {
        assert.fail(`first PUT finished before the post-authentication hold: ${JSON.stringify(response)}`);
      })]);
      assert.deepEqual(args.slice(0, 5), [owner, installationId, body, delayedKey, undefined]);
      assert.deepEqual(await request('GET', route), MISSING, 'the authenticated create has yet to enter storage');
      assert.deepEqual(await request('DELETE', route, { key: 'withdraw-held-first-create', pendingCreate: '1' }),
        { status: 204, body: null });
      withdrawn = await request('GET', route);
      etag(withdrawn.body.subscriptionVersion);
      assert.deepEqual(withdrawn, {
        status: 200, body: { state: 'inactive', subscriptionVersion: withdrawn.body.subscriptionVersion, expiresAt: null },
      });
      assert.deepEqual(await request('GET', route, { actor: 'other' }), MISSING,
        'pending-create withdrawal affects only the authenticated account');
    } finally {
      release();
      latePut = await delayed;
    }

    const nextOccurrenceAt = '2026-12-27T12:03:00.000Z';
    const schedule = { cadence: 'once', localDate: '2026-12-27', localTime: '12:03', timeZone: 'UTC', nextOccurrenceAt };
    const commands = '/api/account/push/reminders/commands';
    const rejected = await request('POST', commands, {
      key: 'attempted-schedule-after-withdrawal',
      body: { installationId, operation: 'create', reminderId: 'withdrawn-first-create', taskId: 'task-withdrawn', schedule },
    });
    const control = await request('POST', commands, {
      key: 'schedule-on-active-installation',
      body: { installationId: INSTALLATION, operation: 'create', reminderId: 'active-control', taskId: 'task-control', schedule },
    });
    assert.equal(control.status, 200);
    assert.equal(control.body.kind, 'success');
    assert.equal(control.body.nextOccurrenceAt, nextOccurrenceAt);

    const previousAttempts = sent.length;
    advanceTo(nextOccurrenceAt);
    await dispatch();
    assert.deepEqual({
      latePut,
      subscription: await request('GET', route),
      schedule: rejected,
      attempts: sent.slice(previousAttempts).map(({ payload }) => payload.reminderId),
    }, {
      latePut: CONFLICT,
      subscription: withdrawn,
      schedule: { status: 422, body: { kind: 'rejected', code: 'subscription_inactive' } },
      attempts: ['active-control'],
    });
  });
}

module.exports = { checkVersionContract, checkWithdrawnConsent };
