"use strict";

// Independent production-auth oracle.  It is intentionally opt-in: the shared
// fixture refuses anything except the dedicated disposable PostgreSQL target.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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

test("negotiated production current identifies only the exact opaque session without exposing its bearer or lookup hash", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const boundary = createBoundary(fixture);
  t.after(() => boundary.service.close());

  const first = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  const firstCurrent = await account(boundary.service, "/current", {
    cookie: first.cookie,
    headers: { "x-timetag-session-contract": "1" },
  });
  const firstMarker = firstCurrent.response.headers.get("x-timetag-session-generation");
  assert.match(firstMarker ?? "", /^[a-f0-9]{64}$/, "a negotiated authenticated current response carries an opaque fixed-shape session marker");
  assert.equal(firstCurrent.body.account.id, "uid-ada");
  const bearer = /^timetag_firebase_production_session=([^;]+)/.exec(first.cookie)?.[1];
  assert.ok(bearer, "the fixture login supplies an opaque session cookie");
  assert.notEqual(firstMarker, bearer, "the marker is never the bearer value");
  assert.notEqual(firstMarker, crypto.createHash("sha256").update(bearer).digest("hex"), "the marker is never the database lookup hash of the bearer");
  const markerAsCookie = await account(boundary.service, "/current", {
    cookie: `timetag_firebase_production_session=${firstMarker}`,
    headers: { "x-timetag-session-contract": "1" },
  });
  assert.equal(markerAsCookie.body.account, null, "the marker cannot authenticate when presented as a bearer cookie");
  assert.equal(markerAsCookie.response.headers.get("x-timetag-session-generation"), null, "a rejected marker cannot bootstrap another marker");

  const repeated = await account(boundary.service, "/current", {
    cookie: first.cookie,
    headers: { "x-timetag-session-contract": "1" },
  });
  assert.equal(repeated.response.headers.get("x-timetag-session-generation"), firstMarker, "the exact session keeps its marker across healthy refreshes");

  const second = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  const secondCurrent = await account(boundary.service, "/current", {
    cookie: second.cookie,
    headers: { "x-timetag-session-contract": "1" },
  });
  assert.match(secondCurrent.response.headers.get("x-timetag-session-generation") ?? "", /^[a-f0-9]{64}$/);
  assert.notEqual(secondCurrent.response.headers.get("x-timetag-session-generation"), firstMarker, "a replacement session for the same UID has a different marker");

  const signedOut = await account(boundary.service, "/current", {
    headers: { "x-timetag-session-contract": "1" },
  });
  assert.equal(signedOut.body.account, null);
  assert.equal(signedOut.response.headers.get("x-timetag-session-generation"), null, "unauthenticated current responses do not expose session markers");
});

test("production login retires session rows in bounded batches without deleting live sessions", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const boundary = createBoundary(fixture);
  t.after(() => boundary.service.close());

  const first = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(first.status, 204);
  const past = new Date(clockMs - 60_000);
  const future = new Date(clockMs + 60 * 60 * 1000);
  await fixture.pool.query(
    `INSERT INTO timetag_auth_identities(uid,email,email_verified,display_name,created_at,updated_at)
      SELECT 'uid-retired-' || lpad(n::text, 3, '0'), 'retired-' || n || '@example.test', true, NULL, $1::timestamptz, $1::timestamptz
      FROM generate_series(1, 65) AS n
      UNION ALL SELECT 'uid-live','live@example.test',true,NULL,$1::timestamptz,$1::timestamptz`,
    [past],
  );
  await fixture.pool.query(
    `INSERT INTO timetag_auth_sessions(id,token_hash,uid,firebase_auth_time,expires_at,revoked_at,created_at)
      SELECT ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, lpad(n::text, 64, 'a'),
        'uid-retired-' || lpad(n::text, 3, '0'), $1::timestamptz, $2::timestamptz, NULL::timestamptz, $2::timestamptz
      FROM generate_series(1, 65) AS n
      UNION ALL SELECT '20000000-0000-4000-8000-000000000001'::uuid,repeat('c',64),'uid-live',$1::timestamptz,$3::timestamptz,NULL::timestamptz,$2::timestamptz`,
    [new Date(clockMs), past, future],
  );

  const fresh = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(fresh.status, 204, "the successful issue path owns bounded retirement cleanup");
  const afterFirstBatch = await fixture.pool.query(
    "SELECT count(*)::integer AS count FROM timetag_auth_sessions WHERE expires_at <= $1",
    [new Date(clockMs)],
  );
  assert.equal(afterFirstBatch.rows[0].count, 1, "one expired session remains after the fixed 64-row cleanup batch");
  const second = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(second.status, 204, "a later successful issue drains the next bounded cleanup batch");
  const expired = await fixture.pool.query(
    "SELECT uid FROM timetag_auth_sessions WHERE expires_at <= $1 ORDER BY uid",
    [new Date(clockMs)],
  );
  assert.deepEqual(expired.rows, [], "the second cleanup batch retires the final expired row");

  await fixture.pool.query(
    `INSERT INTO timetag_auth_sessions(id,token_hash,uid,firebase_auth_time,expires_at,revoked_at,created_at)
      VALUES('30000000-0000-4000-8000-000000000001',repeat('d',64),'uid-retired-001',$1,$2,$1,$1)`,
    [new Date(clockMs), future],
  );
  const afterRevocation = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(afterRevocation.status, 204);
  const revoked = await fixture.pool.query("SELECT uid FROM timetag_auth_sessions WHERE revoked_at IS NOT NULL");
  assert.deepEqual(revoked.rows, [], "a bounded issue cleanup also retires revoked rows across UIDs");
  const live = await fixture.pool.query(
    "SELECT uid FROM timetag_auth_sessions WHERE revoked_at IS NULL AND expires_at > $1 ORDER BY uid",
    [new Date(clockMs)],
  );
  assert.deepEqual(live.rows.map((row) => row.uid), ["uid-ada", "uid-ada", "uid-ada", "uid-ada", "uid-live"], "cleanup preserves existing live sessions and every newly issued session");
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

test("production Firebase distinguishes an unavailable Admin verifier from invalid, expired, and revoked login tokens without issuing cookies", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const networkFailure = new Error("synthetic Admin verifier transport outage");
  const outageClaims = new Proxy({ good: claim("uid-ada") }, {
    get(target, name) {
      if (name === "unavailable") throw networkFailure;
      return target[name];
    },
  });
  const unavailable = createBoundary(fixture, { claims: outageClaims });
  t.after(() => unavailable.service.close());
  unavailable.setIssuedToken("unavailable", "uid-ada");
  const unavailableLogin = await account(unavailable.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(unavailableLogin.status, 503, "an operational Admin verifier failure is unavailable, not an authentication denial");
  assert.equal(unavailableLogin.cookie, null, "an unavailable verifier cannot issue a bearer session");

  const rejected = createBoundary(fixture, {
    claims: {
      invalid: claim("uid-ada", { aud: "another-project" }),
      expired: claim("uid-ada", { exp: authTime }),
      revoked: claim("uid-revoked", { auth_time: authTime - 10 }),
    },
    users: {
      "uid-ada": { uid: "uid-ada", email: "ada@example.test", emailVerified: true },
      "uid-revoked": { uid: "uid-revoked", email: "revoked@example.test", emailVerified: true, tokensValidAfterTime: new Date(authTime * 1000).toISOString() },
    },
  });
  t.after(() => rejected.service.close());
  for (const token of ["invalid", "expired", "revoked"]) {
    rejected.setIssuedToken(token);
    const result = await account(rejected.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
    assert.equal(result.status, 401, `${token} token is a definitive authentication failure`);
    assert.equal(result.cookie, null, `${token} token cannot issue a bearer session`);
  }
});

test("production profile CAS retains an existing preset avatar when the valid update omits that optional field", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const boundary = createBoundary(fixture);
  t.after(() => boundary.service.close());

  const login = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  const initial = await account(boundary.service, "/current", { cookie: login.cookie });
  const preset = await account(boundary.service, "/profile", {
    cookie: login.cookie,
    body: { expectedAccountId: "uid-ada", profile: { displayName: "Ada", avatar: { kind: "preset", id: "moon" } } },
    headers: { "if-match": initial.body.profile.revision },
  });
  assert.equal(preset.status, 200, "the valid control establishes a stored preset avatar");

  const omittedAvatar = await account(boundary.service, "/profile", {
    cookie: login.cookie,
    body: { expectedAccountId: "uid-ada", profile: { displayName: "Ada Updated", nickname: "ada" } },
    headers: { "if-match": preset.body.profile.revision },
  });
  assert.equal(omittedAvatar.status, 200, "a valid CAS update may omit an optional profile field");
  assert.deepEqual(omittedAvatar.body.profile.avatar, { kind: "preset", id: "moon" }, "omission preserves the existing preset instead of resetting it");
  assert.equal(omittedAvatar.body.profile.displayName, "Ada Updated");
});

test("production current durably invalidates a deleted Firebase identity but keeps a transient Admin outage recoverable", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const users = { "uid-ada": { uid: "uid-ada", email: "ada@example.test", emailVerified: true, displayName: "Ada" } };
  let lookupFailure = null;
  const boundary = createBoundary(fixture, {
    users,
    getUser: async (uid) => {
      if (lookupFailure) throw lookupFailure;
      return users[uid];
    },
  });
  t.after(() => boundary.service.close());

  const outageLogin = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(outageLogin.status, 204);
  lookupFailure = new Error("synthetic Admin transport outage");
  const unavailable = await account(boundary.service, "/current", { cookie: outageLogin.cookie });
  assert.equal(unavailable.status, 503, "a genuine Admin outage remains unavailable rather than revoking the session");
  lookupFailure = null;
  const recovered = await account(boundary.service, "/current", { cookie: outageLogin.cookie });
  assert.equal(recovered.body.account.id, "uid-ada", "the same session recovers when Admin becomes available");

  const deletedLogin = await account(boundary.service, "/login", { body: { email: "ada@example.test", password: "correct-password" } });
  assert.equal(deletedLogin.status, 204);
  lookupFailure = Object.assign(new Error("synthetic Firebase user deletion"), { code: "auth/user-not-found" });
  const deleted = await account(boundary.service, "/current", { cookie: deletedLogin.cookie });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.account, null, "a definitive Firebase deletion invalidates the current account");

  boundary.service.close();
  const restarted = createBoundary(fixture, { users });
  t.after(() => restarted.service.close());
  const afterRestart = await account(restarted.service, "/current", { cookie: deletedLogin.cookie });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.account, null, "a deleted identity's session remains invalid after process restart");
});

test("production Firebase isolates profiles by UID when an email is reassigned", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const reassignedEmail = "reassigned@example.test";
  const claims = {
    former: claim("uid-former", { email: reassignedEmail }),
    replacement: claim("uid-replacement", { email: reassignedEmail }),
  };
  const users = {
    "uid-former": { uid: "uid-former", email: reassignedEmail, emailVerified: true, displayName: "Former Owner" },
    "uid-replacement": { uid: "uid-replacement", email: reassignedEmail, emailVerified: true, displayName: "Replacement Owner" },
  };
  const boundary = createBoundary(fixture, { claims, users });
  t.after(() => boundary.service.close());

  boundary.setIssuedToken("former");
  const formerLogin = await account(boundary.service, "/login", { body: { email: reassignedEmail, password: "correct-password" } });
  assert.equal(formerLogin.status, 204);
  const formerCurrent = await account(boundary.service, "/current", { cookie: formerLogin.cookie });
  const formerProfile = await account(boundary.service, "/profile", {
    cookie: formerLogin.cookie,
    body: { expectedAccountId: "uid-former", profile: { displayName: "Former Profile", avatar: { kind: "preset", id: "star" } } },
    headers: { "if-match": formerCurrent.body.profile.revision },
  });
  assert.equal(formerProfile.status, 200);

  boundary.setIssuedToken("replacement");
  const replacementLogin = await account(boundary.service, "/login", { body: { email: reassignedEmail, password: "correct-password" } });
  assert.equal(replacementLogin.status, 204, "a new Firebase UID may sign in after the email is reassigned");
  const replacementCurrent = await account(boundary.service, "/current", { cookie: replacementLogin.cookie });
  assert.equal(replacementCurrent.body.account.id, "uid-replacement");
  assert.equal(replacementCurrent.body.profile.displayName, "Replacement Owner");
  assert.deepEqual(replacementCurrent.body.profile.avatar, { kind: "initials" }, "the new UID receives a fresh profile rather than the former account's preset");

  const formerAfterReassignment = await account(boundary.service, "/current", { cookie: formerLogin.cookie });
  assert.equal(formerAfterReassignment.body.account.id, "uid-former");
  assert.deepEqual(formerAfterReassignment.body.profile.avatar, { kind: "preset", id: "star" }, "the former UID keeps its own profile and is never rebound by email");
});

test("production configuration fails closed for emulator and hostile origin values", () => {
  const base = { pool: { query() { throw new Error("must not connect"); } }, auth: {} };
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" }) }));
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ TIMETAG_AUTH_ORIGIN: "http://timetag.example.test" }) }));
  assert.throws(() => createFirebaseProductionAuthService({ ...base, environment: environment({ TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON: "not-json" }) }));
});
