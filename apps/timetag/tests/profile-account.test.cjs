const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

function withoutSecretOutput(value) {
  return JSON.stringify(value);
}

function runRaceWorker() {
  const { createAuthService } = require(path.join(__dirname, '..', 'backend', 'auth', 'service.cjs'));
  const gate = new Int32Array(workerData.gate);
  const service = createAuthService({ origin: workerData.origin, dataDir: workerData.dataDir, now: () => workerData.now });
  Atomics.add(gate, 0, 1);
  Atomics.wait(gate, 1, 0);
  try {
    parentPort.postMessage({ state: service.verify({ email: workerData.email, token: workerData.token }).state });
  } catch {
    parentPort.postMessage({ state: 'worker-failed' });
  } finally {
    service.close();
  }
}

function verifyInWorker(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: input });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error('verification race worker exited unexpectedly'));
    });
  });
}

async function runChildScenario() {
  const root = process.env.TIMETAG_AUTH_DATA_DIR;
  const origin = process.env.TIMETAG_AUTH_ORIGIN;
  const { closeCachedAuthService, handleAccountRequest } = require(path.join(__dirname, '..', 'backend', 'auth', 'http.cjs'));
  const { constants, createAuthService } = require(path.join(__dirname, '..', 'backend', 'auth', 'service.cjs'));
  const password = 'correct-horse-battery-staple';
  const services = [];
  const managed = (service) => {
    services.push(service);
    return service;
  };

  function directory(name) {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  async function request(route, body, cookie, options = {}) {
    const headers = { host: options.host ?? new URL(origin).host };
    if (body !== undefined) {
      headers.origin = options.requestOrigin ?? origin;
      headers['content-type'] = 'application/json';
    }
    if (cookie) headers.cookie = cookie;
    const response = await handleAccountRequest(new Request(`${origin}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = response.status === 204 ? '' : await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie'), raw: text };
  }

  function linkParts(message) {
    const fragment = new URL(message.verificationUrl).hash.slice(1);
    const values = new URLSearchParams(fragment);
    return { email: values.get('email'), token: values.get('token') };
  }

  try {
    // Public HTTP path: no login/session exists before verification; duplicate and
    // resend responses remain generic; a cross-account pair cannot verify either.
  // An older local database has no display-name column. Opening it for a legacy
  // registration must migrate additively and retain its existing row.
  const migrationDir = directory('name-migration');
  const { DatabaseSync } = require('node:sqlite');
  const legacyDatabase = new DatabaseSync(path.join(migrationDir, 'timetag-auth.sqlite'));
  try {
    legacyDatabase.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        email_verified_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    legacyDatabase.prepare('INSERT INTO accounts (id, email, password_salt, password_hash, email_verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('old-account', 'before-migration@example.test', 'salt', 'hash', null, 1);
  } finally {
    legacyDatabase.close();
  }
  const migrated = managed(createAuthService({ origin, dataDir: migrationDir }));
  assert.equal((await migrated.register({ email: 'after-migration@example.test', password })).state, 'verification-required');
  migrated.close();
  const migratedDatabase = new DatabaseSync(path.join(migrationDir, 'timetag-auth.sqlite'), { readOnly: true });
  try {
    assert.equal(migratedDatabase.prepare('SELECT email FROM accounts WHERE id = ?').get('old-account').email, 'before-migration@example.test', 'migration retains old account rows');
    assert.equal(migratedDatabase.prepare('SELECT display_name FROM accounts WHERE id = ?').get('old-account').display_name, null, 'migration leaves legacy display names absent');
    assert.ok(migratedDatabase.prepare('PRAGMA table_info(accounts)').all().some((column) => column.name === 'display_name'), 'migration adds the optional display-name column');
  } finally {
    migratedDatabase.close();
  }

  const recoveryDir = directory('schema-recovery');
  const malformedStore = new DatabaseSync(path.join(recoveryDir, 'timetag-auth.sqlite'));
  try {
    malformedStore.exec('CREATE TABLE verification_tokens (id TEXT PRIMARY KEY);');
  } finally {
    malformedStore.close();
  }
  process.env.TIMETAG_AUTH_DATA_DIR = recoveryDir;
  closeCachedAuthService();
  const unavailable = await request('/api/account/register', { email: 'recovery@example.test', password });
  assert.equal(unavailable.status, 503, 'an unusable isolated store is reported as unavailable');
  assert.deepEqual(unavailable.json, { error: 'auth-unavailable' });
  fs.rmSync(recoveryDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.mkdirSync(recoveryDir);
  const recovered = await request('/api/account/register', { email: 'recovery@example.test', password });
  assert.equal(recovered.status, 202, 'the same private path can be recreated after initialization failure');
  closeCachedAuthService();
  process.env.TIMETAG_AUTH_DATA_DIR = root;

  const email = 'alpha@example.test';
  const otherEmail = 'beta@example.test';
  const rejectedNames = [
    { name: '   ', email: 'rejected-empty-name@example.test' },
    { name: 'x'.repeat(81), email: 'rejected-long-name@example.test' },
    { name: { name: 'not-a-string' }, email: 'rejected-non-string-name@example.test' },
  ];
  for (const rejectedInput of rejectedNames) {
    const rejected = await request('/api/account/register', { email: rejectedInput.email, password, name: rejectedInput.name });
    assert.equal(rejected.status, 400, 'invalid display names are rejected without creating an account');
    assert.deepEqual(rejected.json, { error: 'invalid-request' });
  }
  const denied = await request('/api/account/register', { email, password }, undefined, { requestOrigin: 'http://127.0.0.1:43198' });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'forbidden');
  const register = await request('/api/account/register', { email, password, name: '  Alpha Example  ' });
  assert.equal(register.status, 202);
  assert.equal(register.json.state, 'verification-required');
  assert.equal(register.cookie, null);
  const duplicate = await request('/api/account/register', { email, password, name: 'Changed by duplicate' });
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.json.state, 'verification-required');
  const initialLogin = await request('/api/account/login', { email, password });
  assert.equal(initialLogin.status, 401);
  assert.equal(initialLogin.cookie, null);
  const initialCurrent = await request('/api/account/current');
  assert.equal(initialCurrent.status, 200);
  assert.equal(initialCurrent.json.account, null);
  const storedState = new (require('node:sqlite').DatabaseSync)(path.join(root, 'timetag-auth.sqlite'), { readOnly: true });
  try {
    assert.equal(storedState.prepare('SELECT email_verified_at FROM accounts WHERE email = ?').get(email).email_verified_at, null, 'fixture reads the authoritative initial unverified state');
  } finally {
    storedState.close();
  }
  const genericUnknown = await request('/api/account/verification/request', { email: 'missing@example.test' });
  const genericKnown = await request('/api/account/verification/request', { email });
  assert.equal(genericUnknown.status, 202);
  assert.equal(genericKnown.status, 202);
  assert.deepEqual(genericKnown.json, genericUnknown.json);

  const fixture = managed(createAuthService({ origin, dataDir: root }));
  const firstOutbox = fixture.readLocalOutbox();
  assert.equal(firstOutbox.length, 1, 'duplicate registration and cooldown request do not create mail');
  assert.equal(firstOutbox[0].recipientEmail, email);
  const alphaLink = linkParts(firstOutbox[0]);
  const otherRegister = await request('/api/account/register', { email: otherEmail, password });
  assert.equal(otherRegister.status, 202);
  const messages = fixture.readLocalOutbox();
  assert.equal(messages.length, 2);
  const betaLink = linkParts(messages.find((message) => message.recipientEmail === otherEmail));
  const malformed = await request('/api/account/verify', { email, token: 'invalid' });
  const crossed = await request('/api/account/verify', betaLink.token ? { email, token: betaLink.token } : {});
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.state, 'verification-unavailable');
  assert.equal(crossed.status, 400);
  assert.equal(crossed.json.state, 'verification-unavailable');
  assert.equal((await request('/api/account/login', { email: otherEmail, password })).status, 401);

  const betaVerified = await request('/api/account/verify', betaLink);
  assert.equal(betaVerified.status, 200);
  const betaLogin = await request('/api/account/login', { email: otherEmail, password });
  assert.equal(betaLogin.status, 204);
  const pendingEmail = 'pending@example.test';
  assert.equal((await request('/api/account/register', { email: pendingEmail, password })).status, 202);
  const pendingLink = linkParts(fixture.readLocalOutbox().find((message) => message.recipientEmail === pendingEmail));
  const wrongCurrent = await request('/api/account/verify', pendingLink, betaLogin.cookie);
  assert.equal(wrongCurrent.status, 400);
  assert.equal(wrongCurrent.json.state, 'verification-unavailable');
  assert.equal((await request('/api/account/login', { email: pendingEmail, password })).status, 401, 'wrong-current attempt leaves the intended account unverified');
  const intendedPending = await request('/api/account/verify', pendingLink);
  assert.equal(intendedPending.status, 200, 'the still-valid intended link can subsequently confirm its own account');
  const outboxCountBeforeVerifiedLogin = fixture.readLocalOutbox().length;

  const verified = await request('/api/account/verify', alphaLink);
  assert.equal(verified.status, 200);
  assert.equal(verified.json.state, 'verified');
  assert.equal(verified.cookie, null);
  const replay = await request('/api/account/verify', alphaLink);
  assert.equal(replay.status, 400);
  assert.equal(replay.json.state, 'verification-unavailable');
  const wrongPassword = await request('/api/account/login', { email, password: 'not-the-right-password' });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.cookie, null);
  const login = await request('/api/account/login', { email, password });
  assert.equal(login.status, 204);
  assert.ok(login.cookie, 'verified login supplies an HttpOnly session cookie');
  const current = await request('/api/account/current', undefined, login.cookie);
  assert.equal(current.status, 200);
  assert.equal(current.json.account.email, email);
  assert.equal(current.json.account.name, 'Alpha Example', 'registration trims and returns the stored display name only for the authenticated account');
  assert.equal(current.json.account.emailVerified, true);
  assert.equal(typeof current.json.account.id, 'string');
  const firstAccountId = current.json.account.id;
  const unknownSession = await request('/api/account/current', undefined, `timetag_auth_session=${'x'.repeat(43)}`);
  assert.equal(unknownSession.status, 200);
  assert.equal(unknownSession.json.account, null);
  assert.match(login.cookie, /; Path=\/api\/account;/);
  assert.match(login.cookie, /; HttpOnly;/);
  assert.match(login.cookie, /; SameSite=Strict;/);
  assert.match(login.cookie, /; Max-Age=86400$/);
  const repeatLogin = await request('/api/account/login', { email, password });
  assert.equal(repeatLogin.status, 204);
  const repeatedCurrent = await request('/api/account/current', undefined, repeatLogin.cookie);
  assert.equal(repeatedCurrent.json.account.id, firstAccountId);
  assert.equal(repeatedCurrent.json.account.name, 'Alpha Example', 'a duplicate registration does not replace the original display name');
  assert.equal(repeatedCurrent.json.account.emailVerified, true);
  assert.equal(fixture.readLocalOutbox().length, outboxCountBeforeVerifiedLogin, 'verified logins do not issue another verification message');
  const publicOutput = withoutSecretOutput([register, duplicate, initialLogin, initialCurrent, genericKnown, genericUnknown, malformed, crossed, verified, replay, wrongPassword, current, repeatedCurrent]);
  assert.equal(publicOutput.includes(password), false);
  assert.equal(publicOutput.includes(alphaLink.token), false);

  // Omission remains supported for older API clients and accounts. The
  // authenticated response does not manufacture a name for such an account.
  const legacyNameEmail = 'legacy-name@example.test';
  assert.equal((await request('/api/account/register', { email: legacyNameEmail, password })).status, 202);
  const legacyNameLink = linkParts(fixture.readLocalOutbox().find((message) => message.recipientEmail === legacyNameEmail));
  assert.equal((await request('/api/account/verify', legacyNameLink)).status, 200);
  const legacyNameLogin = await request('/api/account/login', { email: legacyNameEmail, password });
  assert.equal(legacyNameLogin.status, 204);
  const legacyNameCurrent = await request('/api/account/current', undefined, legacyNameLogin.cookie);
  assert.equal(Object.hasOwn(legacyNameCurrent.json.account, 'name'), false, 'legacy clients without a display name keep the old account response shape');

  // Trusted fixture only: controlled time proves expiry, replacement, rate bound,
  // and exactly one winner when the same link is redeemed concurrently.
  let now = 1_000_000;
  let sequence = 0;
  const controlled = managed(createAuthService({
    origin,
    dataDir: directory('controlled'),
    now: () => now,
    random: () => `test-token-${String(++sequence).padStart(40, '0')}`,
  }));
  const controlledEmail = 'controlled@example.test';
  assert.equal((await controlled.register({ email: controlledEmail, password })).state, 'verification-required');
  const first = linkParts(controlled.readLocalOutbox()[0]);
  now += constants.RESEND_COOLDOWN_MS + 1;
  assert.equal(controlled.requestVerification({ email: controlledEmail }).state, 'verification-request-accepted');
  const replacement = linkParts(controlled.readLocalOutbox()[1]);
  assert.equal(controlled.verify(first).state, 'verification-unavailable', 'a superseded link cannot redeem');
  assert.equal(controlled.verify(replacement).state, 'verified');

  let expiryNow = 2_000_000;
  const expired = managed(createAuthService({
    origin,
    dataDir: directory('expired'),
    now: () => expiryNow,
    random: () => `expiry-token-${String(++sequence).padStart(40, '0')}`,
  }));
  const expiredEmail = 'expired@example.test';
  await expired.register({ email: expiredEmail, password });
  const expiredLink = linkParts(expired.readLocalOutbox()[0]);
  expiryNow += constants.TOKEN_TTL_MS;
  assert.equal(expired.verify(expiredLink).state, 'verification-unavailable', 'redemption at the exact expiry cutoff is unavailable');
  assert.equal((await expired.login({ email: expiredEmail, password })).state, 'invalid-credentials');

  let boundedNow = 3_000_000;
  const bounded = managed(createAuthService({
    origin,
    dataDir: directory('bounded'),
    now: () => boundedNow,
    random: () => `bounded-token-${String(++sequence).padStart(40, '0')}`,
  }));
  const boundedEmail = 'bounded@example.test';
  await bounded.register({ email: boundedEmail, password });
  for (let index = 1; index < constants.RESEND_LIMIT; index += 1) {
    boundedNow += constants.RESEND_COOLDOWN_MS + 1;
    assert.equal(bounded.requestVerification({ email: boundedEmail }).state, 'verification-request-accepted');
  }
  boundedNow += constants.RESEND_COOLDOWN_MS + 1;
  assert.equal(bounded.requestVerification({ email: boundedEmail }).state, 'verification-request-accepted');
  assert.equal(bounded.readLocalOutbox().length, constants.RESEND_LIMIT, 'the fourth request in the window produces no message');

  let raceNow = 4_000_000;
  const race = managed(createAuthService({
    origin,
    dataDir: directory('race'),
    now: () => raceNow,
    random: () => `race-token-${String(++sequence).padStart(40, '0')}`,
  }));
  const raceEmail = 'race@example.test';
  await race.register({ email: raceEmail, password });
  const raceLink = linkParts(race.readLocalOutbox()[0]);
  race.close();
  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const gateView = new Int32Array(gate);
  const raceInput = { timetagAuthRace: true, gate, origin, dataDir: path.join(root, 'race'), now: raceNow, ...raceLink };
  const firstWorker = verifyInWorker(raceInput);
  const secondWorker = verifyInWorker(raceInput);
  while (Atomics.load(gateView, 0) !== 2) await new Promise((resolve) => setTimeout(resolve, 1));
  Atomics.store(gateView, 1, 1);
  Atomics.notify(gateView, 1, 2);
  const raceResults = await Promise.all([firstWorker, secondWorker]);
  assert.deepEqual(raceResults.map((result) => result.state).sort(), ['verification-unavailable', 'verified'], 'two independent SQLite connections race on the same token');

  } finally {
    closeCachedAuthService();
    for (const service of services) service.close();
  }
  process.stdout.write(JSON.stringify({ passed: true }));
}

if (!isMainThread && workerData?.timetagAuthRace) {
  runRaceWorker();
} else if (process.env.TIMETAG_AUTH_CHILD === '1') {
  runChildScenario().catch((error) => {
    // Do not serialize request bodies, links, tokens, or passwords into test output.
    process.stderr.write(`${error.name}: ${error.message}\n`);
    process.exitCode = 1;
  });
} else {
  test('local account HTTP contract preserves verification and session boundaries', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-profile-account-'));
    try {
      const result = spawnSync(process.execPath, [__filename], {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          TIMETAG_AUTH_CHILD: '1',
          TIMETAG_AUTH_ORIGIN: 'http://127.0.0.1:43197',
          TIMETAG_AUTH_DATA_DIR: tempRoot,
        },
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(result.error, undefined, 'isolated account scenario starts');
      assert.equal(result.status, 0, result.stderr || 'isolated account scenario failed');
      assert.deepEqual(JSON.parse(result.stdout), { passed: true });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });
}
