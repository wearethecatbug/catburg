const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const enabled = process.env.TIMETAG_FIREBASE_INTEGRATION_TEST === '1';
const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const expectedEmulatorHost = '127.0.0.1:19099';
const projectId = 'demo-timetag-auth';
const origin = 'http://127.0.0.1:43196';

function randomEmail(label) {
  return `${label}-${crypto.randomUUID()}@example.test`;
}

function randomPassword() {
  return crypto.randomBytes(24).toString('base64url');
}

function containsForbiddenValue(value, forbidden) {
  if (typeof value === 'string') return forbidden.some((item) => value.includes(item));
  if (Array.isArray(value)) return value.some((item) => containsForbiddenValue(item, forbidden));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => /^(?:token|idToken|refreshToken|password|oobCode|verificationUrl|resetUrl)$/iu.test(key) || containsForbiddenValue(item, forbidden));
}

async function fetchOobCodes(email) {
  const response = await fetch(`http://${expectedEmulatorHost}/emulator/v1/projects/${projectId}/oobCodes`);
  assert.equal(response.status, 200, 'the isolated emulator exposes its private test-only OOB fixture');
  const result = await response.json();
  return Array.isArray(result.oobCodes) ? result.oobCodes.filter((entry) => entry.email === email) : [];
}

function expectedCookie(value) {
  assert.match(value ?? '', /^timetag_firebase_dev_session=[^;]+;/, 'Firebase mode issues its own opaque app-session cookie');
  assert.match(value ?? '', /; Path=\/api\/account;/);
  assert.match(value ?? '', /; HttpOnly;/);
  assert.match(value ?? '', /; SameSite=Strict;/);
  const maxAge = /; Max-Age=(\d+)(?:;|$)/.exec(value ?? '');
  assert.ok(maxAge, 'the cloud session advertises a bounded lifetime');
  assert.ok(Number(maxAge[1]) > 0 && Number(maxAge[1]) <= 3600, 'the cloud session cannot outlive its Firebase ID token');
  assert.doesNotMatch(value ?? '', /idToken|refreshToken|oobCode/i);
}

async function applyVerification(oobCode) {
  const response = await fetch(`http://${expectedEmulatorHost}/identitytoolkit.googleapis.com/v1/accounts:update?key=emulator-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ oobCode }),
  });
  assert.equal(response.status, 200, 'the emulator accepts the generated verification code');
}

function firebaseIdToken({ projectId, accountId, nowMilliseconds }) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const nowSeconds = Math.floor(nowMilliseconds / 1000);
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: accountId,
    user_id: accountId,
    auth_time: nowSeconds,
    exp: nowSeconds + 1800,
  })}.signature`;
}

test('Firebase Dev HTTP adapter retains a bounded legacy label and only resends for the confirmed account', async () => {
  const authOrigin = 'http://127.0.0.1:43197';
  const authProjectId = 'timetag-contract';
  const accountId = 'firebase-existing-account';
  const timestamp = Date.now();
  const email = 'existing@example.test';
  const providerDisplayName = ` ${'A'.repeat(79)}😀 legacy provider value `;
  const expectedDisplayName = `${'A'.repeat(79)}😀`;
  const idToken = firebaseIdToken({ projectId: authProjectId, accountId, nowMilliseconds: timestamp });
  const originalFetch = globalThis.fetch;
  const originalEnvironment = {};
  const environmentKeys = [
    'TIMETAG_AUTH_PROVIDER',
    'TIMETAG_AUTH_ORIGIN',
    'TIMETAG_AUTH_DATA_DIR',
    'TIMETAG_FIREBASE_PROJECT_ID',
    'TIMETAG_FIREBASE_WEB_API_KEY',
    'FIREBASE_AUTH_EMULATOR_HOST',
  ];
  for (const key of environmentKeys) originalEnvironment[key] = process.env[key];

  let verificationDeliveries = 0;
  globalThis.fetch = async (input, init) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1);
    const payload = JSON.parse(init.body);
    if (operation === 'accounts:signInWithPassword') {
      assert.deepEqual(payload, { email, password: 'provider-valid', returnSecureToken: true }, 'the normal existing-account login reaches Firebase with the normalized credentials');
      return new Response(JSON.stringify({ idToken }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (operation === 'accounts:lookup') {
      assert.deepEqual(payload, { idToken }, 'all account observations use the authenticated Firebase token');
      return new Response(JSON.stringify({ users: [{
        localId: accountId,
        email,
        emailVerified: false,
        displayName: providerDisplayName,
        createdAt: String(timestamp - 10_000),
        passwordUpdatedAt: String(timestamp - 10_000),
      }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (operation === 'accounts:sendOobCode') {
      assert.deepEqual(payload, { requestType: 'VERIFY_EMAIL', idToken }, 'only the authenticated account can request its verification email');
      verificationDeliveries += 1;
      return new Response(JSON.stringify({ email }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.fail(`unexpected mocked Firebase operation: ${operation}`);
  };

  Object.assign(process.env, {
    TIMETAG_AUTH_PROVIDER: 'firebase-dev',
    TIMETAG_AUTH_ORIGIN: authOrigin,
    TIMETAG_FIREBASE_PROJECT_ID: authProjectId,
    TIMETAG_FIREBASE_WEB_API_KEY: 'test-web-api-key',
  });
  delete process.env.TIMETAG_AUTH_DATA_DIR;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;

  const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
  const request = async (route, payload, cookie) => {
    const headers = { host: new URL(authOrigin).host };
    if (payload !== undefined) {
      headers.origin = authOrigin;
      headers['content-type'] = 'application/json';
    }
    if (cookie) headers.cookie = cookie;
    const response = await handleAccountRequest(new Request(`${authOrigin}${route}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }));
    const text = response.status === 204 ? '' : await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie') };
  };

  try {
    closeCachedAuthService();
    const login = await request('/api/account/login', { email, password: 'provider-valid' });
    assert.equal(login.status, 204, 'a pre-existing Firebase account can start a TimeTag session');
    expectedCookie(login.cookie);

    const current = await request('/api/account/current', undefined, login.cookie);
    assert.equal(current.status, 200);
    assert.equal(current.json.account.id, accountId);
    assert.equal(current.json.account.name, expectedDisplayName, 'a legacy provider display name is safely trimmed to the public 80-code-point limit instead of rejecting login');
    assert.equal(Array.from(current.json.account.name).length, 80, 'the public account label has a stable bounded length');

    const absentSubject = await request('/api/account/verification/request', {}, login.cookie);
    const staleSubject = await request('/api/account/verification/request', { expectedAccountId: 'firebase-old-account' }, login.cookie);
    assert.deepEqual({ status: absentSubject.status, json: absentSubject.json, cookie: absentSubject.cookie }, { status: 401, json: { error: 'unauthenticated' }, cookie: null }, 'a resend without a current UI subject is rejected without modifying the browser cookie');
    assert.deepEqual({ status: staleSubject.status, json: staleSubject.json, cookie: staleSubject.cookie }, { status: 401, json: { error: 'unauthenticated' }, cookie: null }, 'a resend for an older account is rejected without modifying the browser cookie');
    assert.equal(verificationDeliveries, 0, 'unconfirmed subjects never dispatch a Firebase verification email');

    const confirmedSubject = await request('/api/account/verification/request', { expectedAccountId: accountId }, login.cookie);
    assert.deepEqual({ status: confirmedSubject.status, json: confirmedSubject.json }, { status: 202, json: { state: 'accepted' } }, 'the current account may request its own pending verification email');
    assert.equal(verificationDeliveries, 1, 'the matched current subject dispatches exactly one Firebase verification email');
  } finally {
    closeCachedAuthService();
    globalThis.fetch = originalFetch;
    for (const key of environmentKeys) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  }
});

test('Firebase Dev HTTP adapter registers a new account through the provider and issues an opaque session', async () => {
  const authOrigin = 'http://127.0.0.1:43198';
  const authProjectId = 'timetag-register';
  const accountId = 'firebase-new-account';
  const timestamp = Date.now();
  const email = 'new@example.test';
  const password = 'new-account-password';
  const name = 'New User';
  const idToken = firebaseIdToken({ projectId: authProjectId, accountId, nowMilliseconds: timestamp });
  const originalFetch = globalThis.fetch;
  const originalEnvironment = {};
  const environmentKeys = [
    'TIMETAG_AUTH_PROVIDER',
    'TIMETAG_AUTH_ORIGIN',
    'TIMETAG_AUTH_DATA_DIR',
    'TIMETAG_FIREBASE_PROJECT_ID',
    'TIMETAG_FIREBASE_WEB_API_KEY',
    'FIREBASE_AUTH_EMULATOR_HOST',
  ];
  for (const key of environmentKeys) originalEnvironment[key] = process.env[key];

  let signUpCalls = 0;
  let verificationDeliveries = 0;
  globalThis.fetch = async (input, init) => {
    const operation = new URL(String(input)).pathname.split('/').at(-1);
    const payload = JSON.parse(init.body);
    if (operation === 'accounts:signUp') {
      signUpCalls += 1;
      assert.deepEqual(payload, { email, password, displayName: name, returnSecureToken: true }, 'a normal TimeTag registration creates the requested Firebase account');
      return new Response(JSON.stringify({ idToken }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (operation === 'accounts:lookup') {
      assert.deepEqual(payload, { idToken }, 'the new account session is derived from Firebase lookup data');
      return new Response(JSON.stringify({ users: [{
        localId: accountId,
        email,
        emailVerified: false,
        displayName: name,
        createdAt: String(timestamp - 10_000),
        passwordUpdatedAt: String(timestamp - 10_000),
      }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (operation === 'accounts:sendOobCode') {
      verificationDeliveries += 1;
      assert.deepEqual(payload, { requestType: 'VERIFY_EMAIL', idToken }, 'normal registration requests verification for its new Firebase identity');
      return new Response(JSON.stringify({ email }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.fail(`unexpected mocked Firebase operation: ${operation}`);
  };

  Object.assign(process.env, {
    TIMETAG_AUTH_PROVIDER: 'firebase-dev',
    TIMETAG_AUTH_ORIGIN: authOrigin,
    TIMETAG_FIREBASE_PROJECT_ID: authProjectId,
    TIMETAG_FIREBASE_WEB_API_KEY: 'test-web-api-key',
  });
  delete process.env.TIMETAG_AUTH_DATA_DIR;
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;

  const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
  try {
    closeCachedAuthService();
    const response = await handleAccountRequest(new Request(`${authOrigin}/api/account/register`, {
      method: 'POST',
      headers: {
        host: new URL(authOrigin).host,
        origin: authOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: ' New@Example.Test ', password, name: ' New User ' }),
    }));
    const body = await response.json();
    assert.equal(response.status, 201, 'a provider-accepted normal registration creates a TimeTag session');
    assert.deepEqual(body, { state: 'verification-requested' }, 'registration exposes only its public delivery state');
    expectedCookie(response.headers.get('set-cookie'));
    assert.equal(signUpCalls, 1, 'registration reaches Firebase signUp exactly once');
    assert.equal(verificationDeliveries, 1, 'registration sends verification exactly once for the new account');
  } finally {
    closeCachedAuthService();
    globalThis.fetch = originalFetch;
    for (const key of environmentKeys) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  }
});

if (!enabled) {
  test.skip('Firebase Dev account contract requires explicit isolated-emulator opt-in', () => {});
} else {
  test('Firebase Dev account HTTP contract uses opaque sessions, neutral recovery and emulator-only email actions', async () => {
    assert.equal(emulatorHost, expectedEmulatorHost, 'this suite can only target the dedicated loopback Firebase Auth Emulator');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-firebase-auth-'));
    const originalEnvironment = {};
    const environmentKeys = [
      'TIMETAG_AUTH_PROVIDER',
      'TIMETAG_AUTH_ORIGIN',
      'TIMETAG_AUTH_DATA_DIR',
      'TIMETAG_FIREBASE_PROJECT_ID',
      'TIMETAG_FIREBASE_WEB_API_KEY',
      'FIREBASE_AUTH_EMULATOR_HOST',
    ];
    for (const key of environmentKeys) originalEnvironment[key] = process.env[key];
    Object.assign(process.env, {
      TIMETAG_AUTH_PROVIDER: 'firebase-dev',
      TIMETAG_AUTH_ORIGIN: origin,
      TIMETAG_AUTH_DATA_DIR: root,
      TIMETAG_FIREBASE_PROJECT_ID: projectId,
      TIMETAG_FIREBASE_WEB_API_KEY: 'emulator-key',
      FIREBASE_AUTH_EMULATOR_HOST: expectedEmulatorHost,
    });

    // The HTTP adapter is the public subject. No Firebase provider internals are imported.
    const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
    const requests = [];
    const request = async (route, payload, cookie, options = {}) => {
      const headers = { host: options.host ?? new URL(origin).host };
      if (payload !== undefined) {
        headers.origin = options.requestOrigin ?? origin;
        headers['content-type'] = 'application/json';
      }
      if (cookie) headers.cookie = cookie;
      const response = await handleAccountRequest(new Request(`${origin}${route}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }));
      const text = response.status === 204 ? '' : await response.text();
      const json = text ? JSON.parse(text) : null;
      requests.push({ route, status: response.status, json, cookie: response.headers.get('set-cookie') });
      return requests.at(-1);
    };

    const email = randomEmail('firebase-dev');
    const unknown = randomEmail('unknown');
    const password = randomPassword();
    try {
      closeCachedAuthService();

      const localControl = await request('/api/account/current');
      assert.equal(localControl.status, 200);
      assert.equal(localControl.json.account, null);
      assert.deepEqual(localControl.json.capabilities, { passwordReset: true });

      const deniedOrigin = await request('/api/account/register', { email: randomEmail('denied'), password, name: 'Denied' }, undefined, { requestOrigin: 'http://127.0.0.1:43195' });
      assert.equal(deniedOrigin.status, 403, 'cross-origin registration does not contact Firebase');

      const registered = await request('/api/account/register', { email, password, name: ' Test Person ' });
      assert.equal(registered.status, 201, 'new Firebase account establishes an app session');
      assert.ok(['verification-requested', 'verification-unavailable'].includes(registered.json.state));
      expectedCookie(registered.cookie);
      assert.equal(containsForbiddenValue(registered.json, [password]), false, 'registration response has no credential or upstream value');

      const duplicate = await request('/api/account/register', { email, password, name: 'Changed name' });
      assert.equal(duplicate.status, 202, 'duplicate registration remains neutral');
      assert.equal(duplicate.cookie, null, 'duplicate registration does not authenticate a caller');

      const pending = await request('/api/account/current', undefined, registered.cookie);
      assert.equal(pending.status, 200);
      assert.equal(pending.json.account.email, email);
      assert.equal(pending.json.account.name, 'Test Person');
      assert.equal(pending.json.account.emailVerified, false);
      assert.deepEqual(pending.json.capabilities, { passwordReset: true });

      const staleCookie = `timetag_firebase_dev_session=${crypto.randomBytes(32).toString('base64url')}`;
      const stale = await request('/api/account/current', undefined, staleCookie);
      assert.equal(stale.status, 200);
      assert.equal(stale.json.account, null, 'an unknown Firebase session never selects an account');
      assert.equal(Object.prototype.hasOwnProperty.call(stale.json, 'clear'), false, 'the public body does not expose a private session-store outcome');
      assert.equal(stale.cookie, null, 'an unknown Firebase session does not delete a newer Firebase cookie through a delayed response');

      const anonymousResend = await request('/api/account/verification/request', {});
      assert.equal(anonymousResend.status, 401, 'verification resend requires the owned cloud session');
      const beforeResend = await fetchOobCodes(email);
      const resend = await request('/api/account/verification/request', { expectedAccountId: pending.json.account.id }, registered.cookie);
      assert.equal(resend.status, 202, 'resend succeeds for the signed-in pending identity only');
      const afterResend = await fetchOobCodes(email);
      assert.ok(afterResend.length > beforeResend.length, 'resend creates an emulator verification action for the session identity');
      assert.equal((await fetchOobCodes(unknown)).length, 0, 'posted target email cannot redirect a resend action');

      const verification = afterResend.find((entry) => entry.requestType === 'VERIFY_EMAIL');
      assert.ok(verification, 'the account owns a verification action');
      await applyVerification(verification.oobCode);
      const verified = await request('/api/account/current', undefined, registered.cookie);
      assert.equal(verified.status, 200);
      assert.equal(verified.json.account.emailVerified, true, 'provider lookup refreshes email-verification status');

      const resetKnownBefore = await fetchOobCodes(email);
      const resetKnown = await request('/api/account/password/reset', { email });
      const resetUnknown = await request('/api/account/password/reset', { email: unknown });
      assert.equal(resetKnown.status, 202);
      assert.equal(resetUnknown.status, 202);
      assert.deepEqual(resetKnown.json, resetUnknown.json, 'password reset cannot reveal whether an email owns an account');
      assert.equal(containsForbiddenValue(resetKnown.json, [email, password]), false, 'reset acknowledgement exposes no account or provider secret');
      const resetCodes = (await fetchOobCodes(email)).filter((entry) => entry.requestType === 'PASSWORD_RESET');
      assert.ok(resetCodes.length > resetKnownBefore.filter((entry) => entry.requestType === 'PASSWORD_RESET').length, 'known reset reaches only the emulator outbox');
      assert.equal((await fetchOobCodes(unknown)).filter((entry) => entry.requestType === 'PASSWORD_RESET').length, 0, 'unknown reset produces no emulator mail');

      const newPassword = crypto.randomBytes(9).toString('base64url').slice(0, 9);
      assert.equal(newPassword.length, 9, 'the reset fixture intentionally tests a provider-valid password below the registration recommendation');
      const resetCode = resetCodes.at(-1).oobCode;
      const resetResponse = await fetch(`http://${expectedEmulatorHost}/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=emulator-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ oobCode: resetCode, newPassword }),
      });
      assert.equal(resetResponse.status, 200, 'emulator applies the disposable password reset');
      const expired = await request('/api/account/current', undefined, registered.cookie);
      assert.equal(expired.status, 200);
      assert.equal(expired.json.account, null, 'a reset invalidates the prior Firebase app session');
      assert.equal(expired.cookie, null, 'invalid provider state does not delete a newer Firebase cookie through a delayed response');

      const waitForFreshAuthSecond = Math.min(1100, 1000 - (Date.now() % 1000) + 25);
      await new Promise((resolve) => setTimeout(resolve, waitForFreshAuthSecond));
      const relogin = await request('/api/account/login', { email, password: newPassword });
      assert.equal(relogin.status, 204, 'a provider-reset 9-character password authorizes a fresh opaque app session after Firebase auth_time advances');
      expectedCookie(relogin.cookie);
      const wrongPassword = await request('/api/account/login', { email, password });
      const missingAccount = await request('/api/account/login', { email: unknown, password });
      assert.equal(wrongPassword.status, 401);
      assert.equal(missingAccount.status, 401);
      assert.deepEqual(wrongPassword.json, missingAccount.json, 'sign-in does not expose whether an account exists');

      const pendingFaultEmail = randomEmail('fault-pending');
      const pendingFaultPassword = randomPassword();
      const pendingFaultRegistration = await request('/api/account/register', { email: pendingFaultEmail, password: pendingFaultPassword, name: 'Fault Target' });
      assert.equal(pendingFaultRegistration.status, 201, 'fault checks use a distinct unverified account that requires resend delivery');

      const nativeFetch = globalThis.fetch;
      try {
        let sendFault = 'quota';
        globalThis.fetch = async (input, init) => {
          if (String(input).includes('accounts:sendOobCode')) {
            if (sendFault === 'quota') return new Response(JSON.stringify({ error: { message: 'TOO_MANY_ATTEMPTS_TRY_LATER' } }), { status: 400, headers: { 'content-type': 'application/json' } });
            throw new TypeError('simulated Firebase transport outage');
          }
          return nativeFetch(input, init);
        };
        // The public lifecycle seam rebuilds the provider so it sees the
        // external-boundary fake before its transport is captured.
        closeCachedAuthService();
        const faultSession = await request('/api/account/login', { email: pendingFaultEmail, password: pendingFaultPassword });
        assert.equal(faultSession.status, 204, 'the fault fixture creates a new service through the public account route');
        const faultCurrent = await request('/api/account/current', undefined, faultSession.cookie);
        const quota = await request('/api/account/verification/request', { expectedAccountId: faultCurrent.json.account.id }, faultSession.cookie);
        assert.equal(quota.status, 429, 'Firebase quota failure maps to a recoverable rate limit without an upstream body');
        assert.equal(containsForbiddenValue(quota.json, [email, password, newPassword]), false);

        sendFault = 'outage';
        const unavailable = await request('/api/account/verification/request', { expectedAccountId: faultCurrent.json.account.id }, faultSession.cookie);
        assert.equal(unavailable.status, 503, 'Firebase transport outage maps to unavailable without leaking a transport error');
        assert.equal(containsForbiddenValue(unavailable.json, [email, password, newPassword]), false);
      } finally {
        globalThis.fetch = nativeFetch;
        closeCachedAuthService();
      }

      const invalidReset = await request('/api/account/password/reset', { email: 'bad email' });
      assert.equal(invalidReset.status, 400);
      for (const observed of requests) {
        assert.equal(containsForbiddenValue({ body: observed.json, headers: observed.cookie }, [password, newPassword, resetCode, verification.oobCode]), false, `${observed.route} keeps credentials and provider codes out of public output`);
      }
    } finally {
      closeCachedAuthService();
      for (const key of environmentKeys) {
        if (originalEnvironment[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnvironment[key];
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
}
