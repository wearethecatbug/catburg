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
    'TIMETAG_PUSH_ADMISSION_MODE',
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
    TIMETAG_PUSH_ADMISSION_MODE: 'disabled',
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
    'TIMETAG_PUSH_ADMISSION_MODE',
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
    TIMETAG_PUSH_ADMISSION_MODE: 'disabled',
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
  test('Firebase Dev profile is unavailable without its explicit data directory', async () => {
    const previous = Object.fromEntries(['TIMETAG_AUTH_PROVIDER', 'TIMETAG_AUTH_ORIGIN', 'TIMETAG_PUSH_ADMISSION_MODE', 'TIMETAG_FIREBASE_PROJECT_ID', 'TIMETAG_FIREBASE_WEB_API_KEY', 'TIMETAG_PROFILE_DATA_DIR', 'TIMETAG_AUTH_DATA_DIR', 'FIREBASE_AUTH_EMULATOR_HOST'].map((key) => [key, process.env[key]]));
    const nativeFetch = globalThis.fetch;
    const authOrigin = 'http://127.0.0.1:43199'; const project = 'timetag-profile-no-dir'; const localId = 'no-profile-storage';
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-firebase-profile-unavailable-'));
    const missingProfileDirectory = path.join(isolatedRoot, 'missing', 'nested-profile-store');
    const token = firebaseIdToken({ projectId: project, accountId: localId, nowMilliseconds: Date.now() });
    globalThis.fetch = async (input) => {
      const operation = new URL(String(input)).pathname.split('/').at(-1);
      if (operation === 'accounts:signInWithPassword') return new Response(JSON.stringify({ idToken: token }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (operation === 'accounts:lookup') return new Response(JSON.stringify({ users: [{ localId, email: 'none@example.test', emailVerified: true, displayName: 'No persistence', createdAt: '1', passwordUpdatedAt: '1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      assert.fail(`unexpected Firebase stub operation: ${operation}`);
    };
    Object.assign(process.env, { TIMETAG_AUTH_PROVIDER: 'firebase-dev', TIMETAG_AUTH_ORIGIN: authOrigin, TIMETAG_PUSH_ADMISSION_MODE: 'disabled', TIMETAG_FIREBASE_PROJECT_ID: project, TIMETAG_FIREBASE_WEB_API_KEY: 'stub-key' });
    const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
    const request = async (route, { body, cookie, ifMatch } = {}) => {
      const headers = { host: '127.0.0.1:43199' };
      if (body !== undefined) Object.assign(headers, { origin: authOrigin, 'content-type': 'application/json' });
      if (cookie) headers.cookie = cookie;
      if (ifMatch) headers['if-match'] = ifMatch;
      return handleAccountRequest(new Request(`${authOrigin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    };
    try {
      for (const { label, profileDataDirectory } of [
        { label: 'without its explicit data directory', profileDataDirectory: undefined },
        { label: 'when its explicit data directory is missing', profileDataDirectory: missingProfileDirectory },
      ]) {
        if (profileDataDirectory === undefined) delete process.env.TIMETAG_PROFILE_DATA_DIR;
        else process.env.TIMETAG_PROFILE_DATA_DIR = profileDataDirectory;
        delete process.env.TIMETAG_AUTH_DATA_DIR; delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
        closeCachedAuthService();
        const login = await request('/api/account/login', { body: { email: 'none@example.test', password: 'provider-valid' } });
        assert.equal(login.status, 204, `a valid Firebase session logs in ${label}`);
        const cookie = login.headers.get('set-cookie');
        const current = await request('/api/account/current', { cookie });
        const payload = await current.json();
        assert.equal(current.status, 200); assert.equal(current.headers.get('cache-control'), 'no-store');
        assert.equal(Object.hasOwn(payload, 'profile'), false, `Firebase retains the legacy current shape ${label}`);
        const unavailableProfile = await request('/api/account/profile', { cookie, ifMatch: `r_${'A'.repeat(43)}`, body: { expectedAccountId: localId, profile: { displayName: 'No store', avatar: { kind: 'initials' } } } });
        assert.equal(unavailableProfile.status, 503, `a valid profile write fails closed ${label}`);
        assert.deepEqual(await unavailableProfile.json(), { error: 'auth-unavailable' }, `a profile write does not fall back ${label}`);
        const logout = await request('/api/account/logout', { cookie, body: { expectedAccountId: localId } });
        assert.equal(logout.status, 204, `logout remains available ${label}`);
        if (profileDataDirectory) assert.equal(fs.existsSync(profileDataDirectory), false, 'a missing explicit profile directory is never created');
      }
    } finally {
      closeCachedAuthService(); globalThis.fetch = nativeFetch;
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
  test('Firebase Dev persists an explicit project/localId profile in its separate SQLite store', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-firebase-profile-stub-'));
    const previous = Object.fromEntries(['TIMETAG_AUTH_PROVIDER', 'TIMETAG_AUTH_ORIGIN', 'TIMETAG_PUSH_ADMISSION_MODE', 'TIMETAG_FIREBASE_PROJECT_ID', 'TIMETAG_FIREBASE_WEB_API_KEY', 'TIMETAG_PROFILE_DATA_DIR', 'TIMETAG_AUTH_DATA_DIR', 'FIREBASE_AUTH_EMULATOR_HOST'].map((key) => [key, process.env[key]]));
    const nativeFetch = globalThis.fetch;
    const authOrigin = 'http://127.0.0.1:43200'; const project = 'timetag-profile-stub'; const localId = 'profile-stub-id';
    const token = firebaseIdToken({ projectId: project, accountId: localId, nowMilliseconds: Date.now() });
    globalThis.fetch = async (input) => {
      const operation = new URL(String(input)).pathname.split('/').at(-1);
      if (operation === 'accounts:signInWithPassword') return new Response(JSON.stringify({ idToken: token }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (operation === 'accounts:lookup') return new Response(JSON.stringify({ users: [{ localId, email: 'stored@example.test', emailVerified: true, displayName: 'Provider Default', createdAt: '1', passwordUpdatedAt: '1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      assert.fail(`unexpected Firebase stub operation: ${operation}`);
    };
    Object.assign(process.env, { TIMETAG_AUTH_PROVIDER: 'firebase-dev', TIMETAG_AUTH_ORIGIN: authOrigin, TIMETAG_PUSH_ADMISSION_MODE: 'disabled', TIMETAG_FIREBASE_PROJECT_ID: project, TIMETAG_FIREBASE_WEB_API_KEY: 'stub-key', TIMETAG_PROFILE_DATA_DIR: root });
    delete process.env.TIMETAG_AUTH_DATA_DIR; delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
    const request = async (route, body, cookie, ifMatch) => {
      const headers = { host: '127.0.0.1:43200' }; if (body !== undefined) Object.assign(headers, { origin: authOrigin, 'content-type': 'application/json' }); if (cookie) headers.cookie = cookie; if (ifMatch) headers['if-match'] = ifMatch;
      const response = await handleAccountRequest(new Request(`${authOrigin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) }));
      const text = response.status === 204 ? '' : await response.text(); return { status: response.status, json: text ? JSON.parse(text) : null, headers: response.headers, cookie: response.headers.get('set-cookie') };
    };
    try {
      closeCachedAuthService();
      const login = await request('/api/account/login', { email: 'stored@example.test', password: 'provider-valid' });
      const current = await request('/api/account/current', undefined, login.cookie);
      assert.equal(current.status, 200); assert.equal(current.headers.get('cache-control'), 'no-store');
      assert.deepEqual(current.json.capabilities, { passwordReset: true }, 'Firebase current retains password-reset capability alongside profile');
      assert.deepEqual(current.json.profile, { displayName: 'Provider Default', avatar: { kind: 'initials' }, revision: current.json.profile.revision });
      const saved = await request('/api/account/profile', { expectedAccountId: localId, profile: { displayName: 'Cloud Ada', avatar: { kind: 'preset', id: 'moon' } } }, login.cookie, current.json.profile.revision);
      assert.equal(saved.status, 200); assert.equal(saved.headers.get('cache-control'), 'no-store');
      closeCachedAuthService();
      const relogin = await request('/api/account/login', { email: 'stored@example.test', password: 'provider-valid' });
      assert.deepEqual((await request('/api/account/current', undefined, relogin.cookie)).json.profile, saved.json.profile, 'profile persists across a Firebase-service restart');
      assert.equal(fs.existsSync(path.join(root, 'timetag-profile.sqlite')), true); assert.equal(fs.existsSync(path.join(root, 'timetag-auth.sqlite')), false);
    } finally {
      closeCachedAuthService(); globalThis.fetch = nativeFetch;
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
} else {
  test('Firebase Dev account HTTP contract uses opaque sessions, neutral recovery and emulator-only email actions', async () => {
    assert.equal(emulatorHost, expectedEmulatorHost, 'this suite can only target the dedicated loopback Firebase Auth Emulator');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-firebase-auth-'));
    const originalEnvironment = {};
    const environmentKeys = [
      'TIMETAG_AUTH_PROVIDER',
      'TIMETAG_AUTH_ORIGIN',
      'TIMETAG_PUSH_ADMISSION_MODE',
      'TIMETAG_AUTH_DATA_DIR',
      'TIMETAG_FIREBASE_PROJECT_ID',
      'TIMETAG_FIREBASE_WEB_API_KEY',
      'FIREBASE_AUTH_EMULATOR_HOST',
    ];
    for (const key of environmentKeys) originalEnvironment[key] = process.env[key];
    Object.assign(process.env, {
      TIMETAG_AUTH_PROVIDER: 'firebase-dev',
      TIMETAG_AUTH_ORIGIN: origin,
      TIMETAG_PUSH_ADMISSION_MODE: 'disabled',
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

test('Firebase Dev profile storage is opt-in, project-scoped, and uses only the stubbed provider boundary', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-firebase-profile-'));
    const authOrigin = 'http://127.0.0.1:43199';
    const firebaseProject = 'timetag-profile-dev';
    const secondProject = 'timetag-profile-alt';
    const accountId = 'customer:42';
    const longEmail = `firebase-${'b'.repeat(81)}@example.test`;
    const longEmailAccountId = 'long-email-subject';
    const idToken = firebaseIdToken({ projectId: firebaseProject, accountId, nowMilliseconds: Date.now() });
    const secondIdToken = firebaseIdToken({ projectId: secondProject, accountId, nowMilliseconds: Date.now() });
    const longEmailToken = firebaseIdToken({ projectId: firebaseProject, accountId: longEmailAccountId, nowMilliseconds: Date.now() });
    const environmentKeys = ['TIMETAG_AUTH_PROVIDER', 'TIMETAG_AUTH_ORIGIN', 'TIMETAG_PUSH_ADMISSION_MODE', 'TIMETAG_FIREBASE_PROJECT_ID', 'TIMETAG_FIREBASE_WEB_API_KEY', 'TIMETAG_PROFILE_DATA_DIR', 'TIMETAG_AUTH_DATA_DIR', 'FIREBASE_AUTH_EMULATOR_HOST'];
    const previous = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
    const nativeFetch = globalThis.fetch;
    let fetchCalls = 0;
    let blockNextLookup = false;
    let lookupStarted;
    let releaseLookup;
    globalThis.fetch = async (input, init) => {
      fetchCalls += 1;
      const operation = new URL(String(input)).pathname.split('/').at(-1);
      const payload = JSON.parse(init.body);
      if (operation === 'accounts:signInWithPassword') {
        assert.equal(payload.password, 'provider-valid'); assert.equal(payload.returnSecureToken, true);
        assert.ok(['profile@example.test', 'second-profile@example.test', longEmail].includes(payload.email));
        return new Response(JSON.stringify({ idToken: payload.email === 'profile@example.test' ? idToken : payload.email === longEmail ? longEmailToken : secondIdToken }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (operation === 'accounts:lookup') {
        if (blockNextLookup) {
          blockNextLookup = false;
          lookupStarted();
          await new Promise((resolve) => { releaseLookup = resolve; });
        }
        assert.ok([idToken, secondIdToken, longEmailToken].includes(payload.idToken));
        const second = payload.idToken === secondIdToken;
        const longEmailIdentity = payload.idToken === longEmailToken;
        return new Response(JSON.stringify({ users: [{ localId: longEmailIdentity ? longEmailAccountId : accountId, email: longEmailIdentity ? longEmail : second ? 'second-profile@example.test' : 'profile@example.test', emailVerified: true, ...(longEmailIdentity ? {} : { displayName: second ? 'Second provider' : ' Provider name ' }), createdAt: '1', passwordUpdatedAt: '1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      assert.fail(`unexpected Firebase stub operation: ${operation}`);
    };
    Object.assign(process.env, {
      TIMETAG_AUTH_PROVIDER: 'firebase-dev', TIMETAG_AUTH_ORIGIN: authOrigin,
      TIMETAG_PUSH_ADMISSION_MODE: 'disabled',
      TIMETAG_FIREBASE_PROJECT_ID: firebaseProject, TIMETAG_FIREBASE_WEB_API_KEY: 'stub-key',
      TIMETAG_PROFILE_DATA_DIR: root,
    });
    delete process.env.TIMETAG_AUTH_DATA_DIR;
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    const { handleAccountRequest, closeCachedAuthService } = require('../backend/auth/http.cjs');
    const request = async (route, payload, cookie, ifMatch) => {
      const headers = { host: new URL(authOrigin).host };
      if (payload !== undefined) Object.assign(headers, { origin: authOrigin, 'content-type': 'application/json' });
      if (cookie) headers.cookie = cookie;
      if (ifMatch !== undefined) headers['if-match'] = ifMatch;
      const response = await handleAccountRequest(new Request(`${authOrigin}${route}`, { method: payload === undefined ? 'GET' : 'POST', headers, body: payload === undefined ? undefined : JSON.stringify(payload) }));
      const text = response.status === 204 ? '' : await response.text();
      return { status: response.status, json: text ? JSON.parse(text) : null, headers: response.headers, cookie: response.headers.get('set-cookie') };
    };
    try {
      closeCachedAuthService();
      const login = await request('/api/account/login', { email: 'profile@example.test', password: 'provider-valid' });
      assert.equal(login.status, 204);
      const current = await request('/api/account/current', undefined, login.cookie);
      assert.equal(current.status, 200);
      assert.equal(current.headers.get('cache-control'), 'no-store');
      assert.equal(current.json.account.id, accountId, 'current preserves a custom Firebase subject without rewriting it');
      assert.deepEqual(current.json.profile, { displayName: 'Provider name', avatar: { kind: 'initials' }, revision: current.json.profile.revision }, 'the Firebase identity receives an opt-in profile owned by project and localId');
      const saved = await request('/api/account/profile', { expectedAccountId: accountId, profile: { displayName: 'Cloud Ada', avatar: { kind: 'initials' } } }, login.cookie, current.json.profile.revision);
      assert.equal(saved.status, 200);
      const stale = await request('/api/account/profile', { expectedAccountId: accountId, profile: { displayName: 'Stale write', avatar: { kind: 'preset', id: 'star' } } }, login.cookie, current.json.profile.revision);
      assert.deepEqual(stale, { status: 409, json: { error: 'profile-conflict', profile: saved.json.profile }, headers: stale.headers, cookie: null }, 'a Firebase profile write with an obsolete opaque revision reports the latest profile');
      closeCachedAuthService();
      const nextLogin = await request('/api/account/login', { email: 'profile@example.test', password: 'provider-valid' });
      const persisted = await request('/api/account/current', undefined, nextLogin.cookie);
      assert.deepEqual(persisted.json.profile, saved.json.profile, 'a new Firebase service reads the same project/localId profile');
      assert.equal(fs.existsSync(path.join(root, 'timetag-profile.sqlite')), true, 'Firebase profile data has an explicit separate SQLite database');
      assert.equal(fs.existsSync(path.join(root, 'timetag-auth.sqlite')), false, 'Firebase Dev never creates the local-auth database');

      assert.ok(longEmail.length > 80, 'the Firebase fixture has a valid email longer than a display name');
      const longEmailLogin = await request('/api/account/login', { email: longEmail, password: 'provider-valid' });
      const longEmailCurrent = await request('/api/account/current', undefined, longEmailLogin.cookie);
      assert.equal(longEmailCurrent.json.account.id, longEmailAccountId);
      assert.ok(longEmailCurrent.json.profile.displayName.length > 0 && longEmailCurrent.json.profile.displayName.length <= 80, 'Firebase returns a bounded default profile display name when the provider has none');
      const longEmailAvatar = await request('/api/account/profile', {
        expectedAccountId: longEmailAccountId,
        profile: { displayName: longEmailCurrent.json.profile.displayName, avatar: { kind: 'preset', id: 'moon' } },
      }, longEmailLogin.cookie, longEmailCurrent.json.profile.revision);
      assert.equal(longEmailAvatar.status, 200, 'the returned Firebase default display name permits an avatar-only save');
      assert.deepEqual(longEmailAvatar.json.profile.avatar, { kind: 'preset', id: 'moon' });

      Object.assign(process.env, { TIMETAG_FIREBASE_PROJECT_ID: secondProject });
      closeCachedAuthService();
      const secondLogin = await request('/api/account/login', { email: 'second-profile@example.test', password: 'provider-valid' });
      const secondCurrent = await request('/api/account/current', undefined, secondLogin.cookie);
      assert.deepEqual(secondCurrent.json.profile, { displayName: 'Second provider', avatar: { kind: 'initials' }, revision: secondCurrent.json.profile.revision }, 'the same localId in another verified project cannot read the first project profile');
      const otherSession = await request('/api/account/login', { email: 'second-profile@example.test', password: 'provider-valid' });
      const wrongOwner = await request('/api/account/logout', { expectedAccountId: 'other-account' }, secondLogin.cookie);
      assert.equal(wrongOwner.status, 401, 'a Firebase session cannot revoke an unowned account');
      const lookupObserved = new Promise((resolve) => { lookupStarted = resolve; });
      blockNextLookup = true;
      const inFlightCurrent = request('/api/account/current', undefined, secondLogin.cookie);
      await lookupObserved;
      const loggedOut = await request('/api/account/logout', { expectedAccountId: accountId }, secondLogin.cookie);
      assert.equal(loggedOut.status, 204);
      releaseLookup();
      assert.equal((await inFlightCurrent).json.account, null, 'an in-flight Firebase lookup cannot restore a logged-out session');
      assert.equal((await request('/api/account/current', undefined, otherSession.cookie)).json.account.id, accountId, 'logout leaves other Firebase sessions intact');

      delete process.env.TIMETAG_PROFILE_DATA_DIR;
      closeCachedAuthService();
      const legacyLogin = await request('/api/account/login', { email: 'profile@example.test', password: 'provider-valid' });
      const legacyCurrent = await request('/api/account/current', undefined, legacyLogin.cookie);
      assert.equal(legacyCurrent.status, 200);
      assert.equal(Object.hasOwn(legacyCurrent.json, 'profile'), false, 'without explicit profile storage Firebase keeps the exact prior current response');
      assert.equal(fs.existsSync(path.join(root, 'timetag-auth.sqlite')), false);
      assert.ok(fetchCalls >= 6, 'the HTTP subject reached the discriminating Firebase stub paths');
    } finally {
      closeCachedAuthService(); globalThis.fetch = nativeFetch;
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
