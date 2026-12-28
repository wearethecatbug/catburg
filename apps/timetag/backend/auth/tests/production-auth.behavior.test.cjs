"use strict";

// Independent production-auth oracle.  It is intentionally opt-in: the shared
// fixture refuses anything except the dedicated disposable PostgreSQL target.
const assert = require("node:assert/strict");
const test = require("node:test");
const { createSyncPostgresFixture } = require("../../sync/tests/postgres-fixture.cjs");
const { createFirebaseProductionAuthService } = require("../firebase-production-service.cjs");
const { handleAccountRequest } = require("../http.cjs");

const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === "1";
const origin = "https://timetag.example.test";
const projectId = "timetag-production";
const clockMs = Date.parse("2026-12-26T12:00:00.000Z");
const authTime = Math.floor(clockMs / 1000);

function environment(overrides = {}) {
  return {
    TIMETAG_AUTH_PROVIDER: "firebase-production",
    TIMETAG_AUTH_ORIGIN: origin,
    TIMETAG_FIREBASE_PROJECT_ID: projectId,
    TIMETAG_FIREBASE_WEB_API_KEY: "web-api-key-for-independent-test",
    TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON: JSON.stringify({ project_id: projectId, client_email: "synthetic-fixture@timetag-production.invalid", private_key: "SYNTHETIC BEGIN PRIVATE KEY FOR INJECTED AUTH ONLY" }),
    TIMETAG_SYNC_DATABASE_URL: "postgres://must-not-be-used-when-pool-is-injected",
    ...overrides,
  };
}

function claim(uid, overrides = {}) {
  return { uid, sub: uid, aud: projectId, iss: `https://securetoken.google.com/${projectId}`, exp: authTime + 3600, auth_time: authTime, email: "ada@example.test", ...overrides };
}

function createBoundary(fixture, { claims = { good: claim("uid-ada") }, users = { "uid-ada": { uid: "uid-ada", email: "ada@example.test", emailVerified: true, displayName: "Ada" } }, getUser = async (uid) => users[uid], now = () => clockMs } = {}) {
  const calls = { verify: [], user: [], rest: [] };
  let issuedToken = "good";
  let issuedUid;
  let issuedUidMode = "normal";
  const auth = {
    async verifyIdToken(value, checkRevoked) { calls.verify.push([value, checkRevoked]); if (!claims[value]) throw new Error("unknown test token"); return claims[value]; },
    async getUser(uid) { calls.user.push(uid); return getUser(uid); },
  };
  const fetchImpl = async (url, init) => {
    calls.rest.push({ url: String(url), body: JSON.parse(init.body) });
    const operation = new URL(url).pathname.split("/").pop();
    if (operation === "accounts:signInWithPassword" || operation === "accounts:signUp") {
      const response = { idToken: issuedToken };
      if (issuedUidMode !== "absent") response.localId = issuedUidMode === "empty" ? "" : issuedUid ?? claims[issuedToken]?.uid;
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (operation === "accounts:sendOobCode") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fake Firebase operation ${operation}`);
  };
  const service = createFirebaseProductionAuthService({ environment: environment(), pool: fixture.pool, now, auth, fetchImpl });
  return { service, calls, setIssuedToken: (value, expectedUid, mode = "normal") => { issuedToken = value; issuedUid = expectedUid; issuedUidMode = mode; } };
}

async function account(service, route, { body, cookie, host = "timetag.example.test", requestOrigin = body === undefined ? undefined : origin, headers = {} } = {}) {
  const requestHeaders = { host, ...headers };
  if (requestOrigin) requestHeaders.origin = requestOrigin;
  if (body !== undefined) requestHeaders["content-type"] = "application/json";
  if (cookie) requestHeaders.cookie = cookie;
  const response = await handleAccountRequest(new Request(`${origin}${route}`, { method: body === undefined ? "GET" : "POST", headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) }), { service });
  const text = response.status === 204 ? "" : await response.text();
  return { response, status: response.status, body: text ? JSON.parse(text) : null, text, cookie: response.headers.get("set-cookie") };
}

test("production Firebase account boundary verifies claims, persists sessions, scopes logout, and redacts provider values", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const boundary = createBoundary(fixture);
  t.after(() => boundary.service.close());

  const rejectedHost = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" }, host: "evil.example.test" });
  const rejectedOrigin = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" }, requestOrigin: "https://evil.example.test" });
  assert.equal(rejectedHost.status, 403);
  assert.equal(rejectedOrigin.status, 403);
  assert.equal(boundary.calls.rest.length, 0, "host/origin failures must precede the REST boundary");

  const first = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(first.status, 204);
  assert.match(first.cookie, /^timetag_firebase_production_session=/);
  assert.match(first.cookie, /; Path=\/api\/account; HttpOnly; SameSite=Strict; Max-Age=3600; Secure$/);
  assert.equal(boundary.calls.verify[0][1], true, "Admin verification must request revocation checking");

  const [parallelFirst, parallelSecond] = await Promise.all([
    account(boundary.service, "/current", { cookie: first.cookie }),
    account(boundary.service, "/current", { cookie: first.cookie }),
  ]);
  assert.equal(parallelFirst.body.account.id, "uid-ada", "the first concurrent current read remains account-scoped");
  assert.equal(parallelSecond.body.account.id, "uid-ada", "the second concurrent current read remains account-scoped");

  const current = await account(boundary.service, "/current", { cookie: first.cookie, headers: { "x-timetag-session-contract": "1" } });
  assert.equal(current.status, 200);
  assert.deepEqual(current.body.capabilities, { passwordReset: true, sessionProof: "firebase-production-v1", sync: true });
  assert.equal(current.body.account.id, "uid-ada");
  assert.equal(current.text.includes("web-api-key-for-independent-test"), false);
  assert.equal(current.text.includes("good"), false);

  const profile = await account(boundary.service, "/profile", { cookie: first.cookie, body: { expectedAccountId: "uid-ada", profile: { displayName: "Ada Two", avatar: { kind: "initials" } }, }, headers: { "if-match": current.body.profile.revision } });
  assert.equal(profile.status, 200);
  const stale = await account(boundary.service, "/profile", { cookie: first.cookie, body: { expectedAccountId: "uid-ada", profile: { displayName: "Wrong CAS", avatar: { kind: "initials" } }, }, headers: { "if-match": current.body.profile.revision } });
  assert.equal(stale.status, 409, "profile writes retain the account's CAS boundary");

  // A new service object models a process restart while the same Postgres schema remains.
  boundary.service.close();
  const restarted = createBoundary(fixture);
  t.after(() => restarted.service.close());
  const afterRestart = await account(restarted.service, "/current", { cookie: first.cookie });
  assert.equal(afterRestart.body.account.id, "uid-ada", "opaque server session survives process memory loss");
  const second = await account(restarted.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  const logout = await account(restarted.service, "/logout", { cookie: first.cookie, body: { expectedAccountId: "uid-ada" } });
  assert.equal(logout.status, 204);
  assert.equal((await account(restarted.service, "/current", { cookie: first.cookie })).body.account, null);
  assert.equal((await account(restarted.service, "/current", { cookie: second.cookie })).body.account.id, "uid-ada", "logout revokes only its presented session");
});

test("production current rejects an expired or revoked session even when identity lookup races logout", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const users = { "uid-ada": { uid: "uid-ada", email: "ada@example.test", emailVerified: true, displayName: "Ada" } };
  let now = clockMs;
  let holdNextLookup = false;
  let lookupEntered;
  let releaseLookup;
  const boundary = createBoundary(fixture, {
    users,
    now: () => now,
    getUser: async (uid) => {
      if (holdNextLookup) {
        holdNextLookup = false;
        lookupEntered();
        await new Promise((resolve) => { releaseLookup = resolve; });
      }
      return users[uid];
    },
  });
  t.after(() => boundary.service.close());

  const login = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(login.status, 204);
  const lookupObserved = new Promise((resolve) => { lookupEntered = resolve; });
  holdNextLookup = true;
  const racingCurrent = account(boundary.service, "/current", { cookie: login.cookie });
  await lookupObserved;
  const logout = await account(boundary.service, "/logout", { cookie: login.cookie, body: { expectedAccountId: "uid-ada" } });
  assert.equal(logout.status, 204, "the session is revoked while the earlier current request is waiting on Firebase");
  releaseLookup();
  assert.equal((await racingCurrent).body.account, null, "a stale successful identity lookup cannot re-authorize a logged-out session");

  const freshLogin = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  now += 60 * 60 * 1000;
  assert.equal((await account(boundary.service, "/current", { cookie: freshLogin.cookie })).body.account, null, "an expired persisted session cannot authorize stale success");
});

test("production Firebase rejects malformed, disabled and revoked identities and never grants sync to unverified accounts", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const invalidClaims = {
    badIssuer: claim("uid-ada", { iss: "https://issuer.invalid" }), badAudience: claim("uid-ada", { aud: "other-project" }), expired: claim("uid-ada", { exp: authTime }), badSubject: claim("uid-ada", { sub: "uid-other" }), futureAuthTime: claim("uid-ada", { auth_time: authTime + 61 }), wrongExpectedUid: claim("uid-other"),
  };
  const boundary = createBoundary(fixture, { claims: invalidClaims, users: { "uid-ada": { uid: "uid-ada", email: "ada@example.test", emailVerified: true }, "uid-other": { uid: "uid-other", email: "other@example.test", emailVerified: true } } });
  t.after(() => boundary.service.close());
  for (const token of Object.keys(invalidClaims)) {
    boundary.setIssuedToken(token, token === "wrongExpectedUid" ? "uid-ada" : undefined);
    const result = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
    assert.equal(result.status, 401, `${token} must be rejected at the verifier boundary`);
  }
  assert.ok(boundary.calls.verify.every(([, checkRevoked]) => checkRevoked === true));

  const disabled = createBoundary(fixture, { claims: { disabled: claim("uid-disabled") }, users: { "uid-disabled": { uid: "uid-disabled", email: "disabled@example.test", disabled: true, emailVerified: true } } });
  t.after(() => disabled.service.close());
  disabled.setIssuedToken("disabled");
  assert.equal((await account(disabled.service, "/login", { body: { email: "disabled@example.test", password: "correct-password" } })).status, 401);

  const revoked = createBoundary(fixture, { claims: { revoked: claim("uid-revoked", { auth_time: authTime - 10 }) }, users: { "uid-revoked": { uid: "uid-revoked", email: "revoked@example.test", emailVerified: true, tokensValidAfterTime: new Date(authTime * 1000).toISOString() } } });
  t.after(() => revoked.service.close());
  revoked.setIssuedToken("revoked");
  assert.equal((await account(revoked.service, "/login", { body: { email: "revoked@example.test", password: "correct-password" } })).status, 401);

  const unverified = createBoundary(fixture, { claims: { unverified: claim("uid-unverified") }, users: { "uid-unverified": { uid: "uid-unverified", email: "unverified@example.test", emailVerified: false } } });
  t.after(() => unverified.service.close());
  unverified.setIssuedToken("unverified");
  const login = await account(unverified.service, "/login", { body: { email: "unverified@example.test", password: "correct-password" } });
  const current = await account(unverified.service, "/current", { cookie: login.cookie });
  assert.equal(current.status, 200);
  assert.equal(current.body.capabilities.sessionProof, "firebase-production-v1");
  assert.equal(current.body.capabilities.sync, false, "the capability contract prevents an unverified session from qualifying for sync");
});

test("production Firebase rejects absent or empty REST localId while retaining a valid control", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const boundary = createBoundary(fixture);
  t.after(() => boundary.service.close());
  for (const mode of ["absent", "empty"]) {
    boundary.setIssuedToken("good", undefined, mode);
    const result = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
    assert.equal(result.status, 401, `REST ${mode} localId cannot establish a session`);
  }
  boundary.setIssuedToken("good");
  const control = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(control.status, 204, "a matching nonempty REST localId remains accepted");
});

test("production configuration fails closed for emulator and hostile origin values", () => {
  const base = { pool: { query() { throw new Error("must not connect"); } }, auth: {} };
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" }) }));
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ TIMETAG_AUTH_ORIGIN: "http://timetag.example.test" }) }));
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON: "not-json" }) }));
});
