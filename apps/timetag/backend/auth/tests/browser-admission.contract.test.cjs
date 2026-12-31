"use strict";

const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { createECDH, createHash, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { Worker, parentPort, workerData } = require("node:worker_threads");
const { createDeterministicClock } = require("../../sync/tests/fixture-isolation.cjs");
const { ADMISSION_SCOPE_TABLE, createSqliteAdmissionStore, createSqlitePublicationStore, openAdmissionStores, provisionBrowserAdmissionFromEnvironment } = require("../admission-store.cjs");
const { AdmissionUnavailableError, createAdmission, createBrowserAdmission, createPublication, recoverAbandonedAccountExecution } = require("../admission.cjs");
const { createFirebaseDevAuthService } = require("../firebase-dev-service.cjs");
const { closeCachedAuthService, handleAccountRequest, requireVerifiedAccount, withAccountProofContext } = require("../http.cjs");
const { createAuthService, constants: { SESSION_TTL_MS } } = require("../service.cjs");
const { createPushHttpHandler } = require("../../push/http.cjs");
const { createPushServiceForTest } = require("../../push/service.cjs");
const { handleSyncRequest } = require("../../sync/http.cjs");

const credentials = { email: "admission-fixture@example.test", password: "synthetic-admission-password" };
const badCredentials = { ...credentials, password: "different-synthetic-password" };
const histories = [
  { name: "H0 idle outage characterizes unavailable sign-in", held: false },
  { name: "H1 admitted native effect stays fenced through outage and recovery", held: true },
];

function accountRequest(service, action, { cookie, method = "POST", body, headers } = {}) {
  const requestHeaders = { host: new URL(service.origin).host };
  if (method !== "GET") requestHeaders.origin = service.origin;
  if (body !== undefined) requestHeaders["content-type"] = "application/json";
  if (cookie) requestHeaders.cookie = cookie;
  Object.assign(requestHeaders, headers);
  return new Request(`${service.origin}/api/account${action}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function account(service, admission, action, options) {
  return handleAccountRequest(accountRequest(service, action, options), { service, admission });
}

async function expectError(response, status, error, message) {
  assert.equal(response.status, status, message);
  assert.deepEqual(await response.json(), { error }, message);
  assert.equal(response.headers.get("set-cookie"), null, message);
}

async function expectGrant(response, field) {
  assert.equal(response.status, 200, `${field} must be issued under healthy authority`);
  const body = await response.json();
  assert.equal(typeof body[field], "string");
  assert.ok(body[field].length > 0, `${field} must be nonempty`);
  return body[field];
}

function loginCookie(response) {
  assert.equal(response.status, 204, "a real successful login must return 204");
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie ?? "", /^timetag_[^=;]+_session=[^;]+; Path=\/api\/account; HttpOnly; SameSite=Strict(?:;|$)/);
  return cookie.split(";", 1)[0];
}

async function current(service, admission, cookie) {
  const response = await account(service, admission, "/current", {
    method: "GET", cookie, headers: { "x-timetag-session-contract": "1" },
  });
  assert.equal(response.status, 200, "Current must remain healthy with admission injected");
  const { account: identity } = await response.json();
  assert.equal(identity?.email, credentials.email);
  assert.equal(identity.emailVerified, true);
  assert.ok(identity.id);
  const generation = response.headers.get("x-timetag-session-generation");
  assert.match(generation ?? "", /^[a-f0-9]{64}$/);
  return { id: identity.id, generation };
}

async function exerciseOutage(t, { service, store, clock, interrupt, recover }, { held }) {
  const now = () => clock.now().getTime();
  const initial = createAdmission({ store, now });
  const scope = randomBytes(32).toString("base64url");
  await store.createScope({ origin: service.origin, scope });
  const scopeCookie = `timetag_admission_proof=${scope}`;
  const sessionCookie = loginCookie(await account(service, undefined, "/login", { body: credentials }));
  const cookie = `${scopeCookie}; ${sessionCookie}`;

  const authCalls = [];
  const observedService = {
    ...service,
    login(payload) {
      authCalls.push(payload);
      return service.login(payload);
    },
  };
  const original = await current(observedService, initial, cookie);
  const signIn = (admission) => account(observedService, admission, "/admission/sign-in", { cookie });
  const submit = (admission, ticket, body) => account(observedService, admission, "/login", {
    cookie, body, headers: { "x-timetag-admission-ticket": ticket },
  });
  const push = (admission, action, permit) => account(observedService, admission, `/admission/push/${action}`, {
    cookie, headers: permit === undefined ? {} : { "x-timetag-push-permit": permit },
  });

  const firstTicket = await expectGrant(await signIn(initial), "ticket");
  await expectError(await submit(initial, firstTicket, badCredentials), 401, "invalid-credentials", "healthy admission reports the real login failure");
  assert.deepEqual(authCalls, [badCredentials]);

  let releaseNative;
  const nativeGate = new Promise((resolve) => { releaseNative = resolve; });
  t.after(releaseNative);
  let nativeCalls = 0;
  let nativeSettled = false;
  async function invokeNative() {
    nativeCalls += 1;
    await nativeGate;
    nativeSettled = true;
  }

  let permit;
  let nativeResult;
  if (held) {
    permit = await expectGrant(await push(initial, "arm"), "permit");
    nativeResult = invokeNative();
    assert.equal(nativeCalls, 1, "the granted peer operation was invoked before reporting start");
    assert.equal((await push(initial, "start", permit)).status, 204);
    await expectError(await signIn(initial), 409, "push-held", "healthy admission sees the running peer");
  }

  await interrupt(async () => {
    assert.deepEqual(await current(observedService, initial, cookie), original);
    // Probe the real provider directly without granting admission or giving the browser a cookie.
    const authControl = await service.login(credentials);
    assert.equal(authControl.state, "authenticated", "auth itself can still issue a valid session");
    assert.equal((await service.current(authControl.token)).account?.id, original.id);

    await expectError(await signIn(initial), 503, "admission-unavailable", "unreadable authority yields no dispatch ticket");
    clock.advance(2_501);
    await expectError(await signIn(initial), 503, "admission-unavailable", "elapsed time cannot grant credentials under authority loss");
    await expectError(await push(initial, "arm"), 503, "admission-unavailable", "unreadable authority yields no new Push permit");
    assert.deepEqual(authCalls, [badCredentials], "no degraded attempt reaches auth through the handler");
    assert.equal(nativeCalls, held ? 1 : 0, "the outage starts no additional native effect");
    assert.equal(nativeSettled, false);
  });
  if (!held) t.diagnostic("During the idle admission outage, account authentication and Current remain healthy. Sign-in tickets are withheld for the Push-capable scope.");

  const recovered = createAdmission({ store: await recover(), now });
  assert.deepEqual(await current(observedService, recovered, cookie), original);
  if (held) {
    await expectError(await signIn(recovered), 409, "push-held", "a second connection observes the retained owner");
    const wrongPermit = randomBytes(32).toString("base64url");
    await expectError(await push(recovered, "settle", wrongPermit), 409, "invalid-push-permit", "wrong owner cannot release the fence");
    releaseNative();
    await nativeResult;
    assert.equal(nativeSettled, true);
    await expectError(await signIn(recovered), 409, "push-held", "native completion alone does not settle the recorded owner");
    assert.equal((await push(recovered, "settle", permit)).status, 204, "the exact terminal report releases the fence");
    await expectError(await push(recovered, "start", permit), 409, "invalid-push-permit", "the retired permit cannot restart an effect");
  }

  assert.deepEqual(authCalls, [badCredentials], "recovery and settlement do not replay login");
  await expectError(await submit(recovered, firstTicket, credentials), 409, "invalid-admission-ticket", "the consumed ticket cannot reach auth again");
  assert.deepEqual(authCalls, [badCredentials]);
  const retryTicket = await expectGrant(await signIn(recovered), "ticket");
  const retryCookie = loginCookie(await submit(recovered, retryTicket, credentials));
  const afterRetry = await current(observedService, recovered, `${scopeCookie}; ${retryCookie}`);
  assert.equal(afterRetry.id, original.id);
  assert.notEqual(afterRetry.generation, original.generation, "the explicit retry establishes a fresh session");
  assert.deepEqual(authCalls, [badCredentials, credentials], "exactly one fresh authorized retry reaches auth");
  assert.equal(nativeCalls, held ? 1 : 0);
}

const selectedCredentials = {
  email: "selected-admission-fixture@example.test",
  password: credentials.password,
  name: "Selected fixture account",
};
const terminalOutcomes = {
  login: { purpose: "sign-in", action: "login", payload: badCredentials, status: 401, body: { error: "invalid-credentials" } },
  register: { purpose: "register", action: "register", payload: selectedCredentials, status: 202, body: { state: "accepted" } },
};
const guestCredentials = { email: "guest-verification-fixture@example.test", password: credentials.password };
const publicationHistories = [
  { name: "selected publication H0 survives an idle admission outage and governs account consumers", held: false },
  { name: "selected publication H1 logs out during an admission outage without settling the held owner", held: true },
];
const installationId = "11111111-1111-4111-8111-111111111111";
const subscriptionPath = `/push/subscriptions/${installationId}`;
const generationHeader = "x-timetag-session-generation";
const logoutContractHeader = "x-timetag-logout-contract";
const sessionStateHeader = "x-timetag-session-state";
const currentOptions = { method: "GET", headers: { "x-timetag-session-contract": "1" } };

function publicationCookie(response, { origin, provider }) {
  const entries = response.headers.getSetCookie();
  assert.equal(entries.length, 1, "one cookie is issued per authorized publication");
  const [pair, ...attributes] = entries[0].split(/;\s*/);
  assert.match(pair, /^timetag_session_[a-f0-9]{12}_[01]=[^;=]+$/);
  assert.ok(attributes.includes("Path=/api/account"));
  assert.ok(attributes.includes("HttpOnly"));
  assert.ok(attributes.includes("SameSite=Strict"));
  const managed = provider === "firebase-production" || provider === "firebase-dev";
  assert.ok(attributes.includes(`Max-Age=${managed ? 3600 : SESSION_TTL_MS / 1000}`));
  assert.equal(attributes.includes("Secure"), new URL(origin).protocol === "https:");
  assert.equal(attributes.some((entry) => /^domain=/i.test(entry)), false);
  assert.match(response.headers.get(generationHeader) ?? "", /^[a-f0-9]{64}$/);
  return pair;
}

function cookieName(pair) {
  return pair.split("=", 1)[0];
}

function cookieHeader(...pairs) {
  return [...new Map(pairs.map((pair) => [cookieName(pair), pair])).values()].join("; ");
}

function opaqueSession(cookie) {
  return decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
}

async function readSelected(dispatch, cookie, expectedId) {
  const response = await dispatch("/current", { ...currentOptions, cookie });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.account?.id, expectedId, "Current resolves the independently identified account");
  const generation = response.headers.get(generationHeader);
  assert.match(generation ?? "", /^[a-f0-9]{64}$/);
  assert.equal(response.headers.get(sessionStateHeader), null);
  assert.equal(response.headers.get("set-cookie"), null, "readback cannot overwrite a credential slot");
  return { ...body, generation };
}

async function expectSignedOut(dispatch, cookie, { lost = false, negotiated = true } = {}) {
  const response = await dispatch("/current", { ...(negotiated ? currentOptions : { method: "GET" }), cookie });
  assert.equal(response.status, 200, "Current remains available");
  assert.equal((await response.json()).account, null, "the provided cookies cannot authenticate");
  assert.equal(response.headers.get(generationHeader), null);
  assert.equal(response.headers.get("set-cookie"), null);
  if (lost) assert.equal(response.headers.get(sessionStateHeader), "credential-lost");
  return response;
}

function verificationPayload(service, email) {
  const matches = service.readLocalOutbox().filter(({ recipientEmail }) => recipientEmail === email);
  assert.equal(matches.length, 1, "the isolated outbox contains the new account's verification link");
  const [message] = matches;
  const token = new URLSearchParams(new URL(message.verificationUrl).hash.slice(1)).get("token");
  assert.ok(token);
  return { accountId: message.accountId, payload: { email, token } };
}

async function exerciseLocalVerify(dispatch, service, { mixed, retiredOnly }) {
  const response = await dispatch("/register", { cookie: mixed, body: guestCredentials });
  assert.equal(response.status, 202, "local registration keeps its unticketed non-cookie flow");
  assert.deepEqual(await response.json(), { state: "verification-required" });
  assert.equal(response.headers.get("set-cookie"), null);
  const { payload } = verificationPayload(service, guestCredentials.email);
  const blocked = await dispatch("/verify", { cookie: mixed, body: payload });
  assert.equal(blocked.status, 400);
  assert.deepEqual(await blocked.json(), { state: "verification-unavailable" });
  const guest = await dispatch("/verify", { cookie: retiredOnly, body: payload });
  assert.equal(guest.status, 200, "an ineligible cookie follows the original guest verification rule");
  assert.deepEqual(await guest.json(), { state: "verified" });
}

async function exerciseSelectedConsumers(dispatch, { selected, retired, cookies, confirmEmail, verifyAccount }) {
  const { valid, mixed, retiredOnly, wrongScope } = cookies;
  const selectedId = selected.account.id;
  const retiredId = retired.account.id;
  const profile = (cookie, expectedAccountId, displayName) => dispatch("/profile", {
    cookie, headers: { "if-match": selected.profile.revision },
    body: { expectedAccountId, profile: { displayName } },
  });
  await expectError(await profile(mixed, retiredId, "Retired mutation"), 412, "precondition-failed", "profile update retains the exact expected account guard");
  await expectError(await profile(retiredOnly, selectedId, "Retired mutation"), 401, "unauthenticated", "retired cookie cannot update the selected profile");
  const updated = await profile(mixed, selectedId, "Updated selected profile");
  assert.equal(updated.status, 200);
  const updatedBody = await updated.json();
  assert.equal(updatedBody.account.id, selectedId);
  assert.equal(updatedBody.profile.displayName, "Updated selected profile");
  assert.match(updatedBody.profile.revision, /^[A-Za-z0-9_-]{16,128}$/);
  assert.notEqual(updatedBody.profile.revision, selected.profile.revision);
  assert.equal((await readSelected(dispatch, valid, selectedId)).profile.revision, updatedBody.profile.revision);

  await verifyAccount(dispatch, cookies, selectedId, retiredId);

  const push = (cookie, expectedAccountId, options = {}) => dispatch(subscriptionPath, {
    cookie, method: "GET", ...options,
    headers: { "x-timetag-account": encodeURIComponent(expectedAccountId), ...options.headers },
  });
  const sync = (cookie, expectedAccountId, label, headers = {}) => dispatch("/sync", {
    cookie, headers: { "x-timetag-account": encodeURIComponent(expectedAccountId), ...headers },
    body: {
      protocolVersion: 1, expectedUid: expectedAccountId, deviceId: "publication-device",
      requestId: `publication-${label}`, cursor: null, operations: [],
    },
  });
  const expectSyncStatus = async (response, status) => {
    assert.equal(response.status, status);
    if (status !== 200) assert.deepEqual(await response.json(), { code: "ACTOR_MISMATCH", retryable: false });
  };
  if (confirmEmail) {
    await expectSyncStatus(await sync(mixed, selectedId, "unverified"), 403);
    await expectError(await push(mixed, selectedId), 403, "forbidden", "PostgreSQL Push retains the verified email gate");
    confirmEmail();
    const verified = await readSelected(dispatch, valid, selectedId);
    assert.equal(verified.account.emailVerified, true);
    assert.equal(verified.generation, selected.generation);
  }

  for (const [label, cookie] of [["selected-only", valid], ["mixed", mixed]]) {
    const response = await push(cookie, selectedId);
    assert.equal(response.status, 200, `Push accepts the selected account with ${label} cookies`);
    assert.equal((await response.json()).state, "missing");
    await expectSyncStatus(await sync(cookie, selectedId, label), 200);
  }
  for (const cookie of [retiredOnly, wrongScope]) {
    await expectError(await push(cookie, selectedId), 401, "unauthenticated", "ineligible cookies cannot read Push state");
    await expectSyncStatus(await sync(cookie, selectedId, "ineligible"), 401);
  }
  await expectError(await push(mixed, retiredId, { method: "DELETE", headers: { "idempotency-key": "publication-delete" } }),
    403, "account-mismatch", "mixed cookies cannot withdraw a retired account's subscription");
  await expectSyncStatus(await sync(mixed, retiredId, "wrong-expected"), 403);
  await expectError(await push(mixed, selectedId, { method: "DELETE", headers: { origin: "https://other.example.test", "idempotency-key": "publication-delete" } }),
    403, "forbidden", "a valid selection does not bypass the Push mutation origin guard");
  await expectSyncStatus(await sync(mixed, selectedId, "wrong-origin", { origin: "https://other.example.test" }), 403);
}

async function exerciseSelectedPublication(t, {
  service, store, publicationStore, clock, interrupt, recover, pushService, syncService,
  retiredId, selectedId, confirmEmail, verifyAccount,
}, { held }) {
  const now = () => clock.now().getTime();
  let admission = createAdmission({ store, now });
  const publication = createPublication({ store: publicationStore, now });
  const scope = randomBytes(32).toString("base64url");
  const otherScope = randomBytes(32).toString("base64url");
  for (const key of [scope, otherScope]) {
    await store.createScope({ origin: service.origin, scope: key });
    await publicationStore.createScope({ origin: service.origin, scope: key });
  }
  const scopeCookie = `timetag_admission_proof=${scope}`;
  const authCalls = [];
  const observedService = {
    ...service,
    login(payload) { authCalls.push({ action: "login", payload }); return service.login(payload); },
    register(payload) { authCalls.push({ action: "register", payload }); return service.register(payload); },
  };
  const pushReads = [];
  const pushDeletes = [];
  const pushHandler = createPushHttpHandler({
    ...(service.provider === "firebase-production" ? { requireCurrentAccount: requireVerifiedAccount } : {}),
    service: {
      ...pushService,
      getSubscription(uid, installation) {
        pushReads.push({ uid, installation });
        return pushService.getSubscription(uid, installation);
      },
      deleteSubscription(...args) {
        pushDeletes.push(args);
        return pushService.deleteSubscription(...args);
      },
    },
  });
  const syncCalls = [];
  const syncObserver = {
    sync(actor, envelope, options) {
      syncCalls.push({ actor, envelope });
      // This service collaborator is the SQLite identity-only boundary. PostgreSQL uses the real Sync store.
      return syncService?.sync(actor, envelope, options) ?? { status: 200, body: { protocolVersion: 1 } };
    },
  };
  function dispatch(action, { cookie = scopeCookie, ...options } = {}) {
    const request = accountRequest(service, action, { cookie, ...options });
    return withAccountProofContext({ service: observedService, admission, publication }, () => {
      if (action === subscriptionPath) return pushHandler(request);
      if (action === "/sync") return handleSyncRequest(request, { service: syncObserver });
      return handleAccountRequest(request);
    });
  }
  const ticket = async (purpose, cookie) => expectGrant(await dispatch(`/admission/${purpose}`, { cookie }), "ticket");
  const submit = (action, payload, credentialTicket, cookie) => dispatch(`/${action}`, {
    cookie, body: payload, headers: { "x-timetag-admission-ticket": credentialTicket },
  });
  const rejectTicket = async (response, reason) => expectError(response, 409, "invalid-admission-ticket", reason);
  const retiredTicket = await ticket("sign-in");
  if (confirmEmail) {
    await rejectTicket(await submit("register", selectedCredentials, retiredTicket), "a sign-in ticket cannot authorize managed registration");
    assert.deepEqual(authCalls, []);
  }
  const first = await submit("login", credentials, retiredTicket);
  assert.equal(first.status, 204);
  const retiredCookie = publicationCookie(first, service);
  const retiredOnly = `${scopeCookie}; ${retiredCookie}`;
  const retired = await readSelected(dispatch, retiredOnly, retiredId);
  assert.equal(retired.generation, first.headers.get(generationHeader));
  assert.equal(retired.account.email, credentials.email);
  assert.equal(retired.account.emailVerified, true);

  const action = confirmEmail ? "register" : "login";
  const selectedTicket = await ticket(confirmEmail ? "register" : "sign-in", retiredOnly);
  if (confirmEmail) {
    await rejectTicket(await submit("login", selectedCredentials, selectedTicket, retiredOnly), "a managed registration ticket cannot authorize login");
    assert.deepEqual(authCalls, [{ action: "login", payload: credentials }]);
  }
  const second = await submit(action, selectedCredentials, selectedTicket, retiredOnly);
  assert.equal(second.status, confirmEmail ? 201 : 204);
  if (confirmEmail) assert.deepEqual(await second.json(), { state: "verification-requested" });
  const selectedCookie = publicationCookie(second, service);
  assert.notEqual(cookieName(selectedCookie), cookieName(retiredCookie), "issuance uses the slot outside the selection");
  const valid = `${scopeCookie}; ${selectedCookie}`;
  const mixed = `${retiredOnly}; ${selectedCookie}`;
  const wrongScope = `timetag_admission_proof=${otherScope}; ${retiredCookie}; ${selectedCookie}`;
  const cookies = { valid, mixed, retiredOnly, wrongScope };
  const selected = await readSelected(dispatch, valid, selectedId);
  assert.equal(selected.account.email, selectedCredentials.email);
  assert.equal(selected.account.emailVerified, !confirmEmail);
  assert.equal(selected.generation, second.headers.get(generationHeader));
  assert.notEqual(selected.generation, retired.generation);
  assert.equal((await readSelected(dispatch, mixed, selectedId)).generation, selected.generation);
  await expectSignedOut(dispatch, retiredOnly, { lost: true });
  await expectSignedOut(dispatch, wrongScope);
  const expectedCalls = [{ action: "login", payload: credentials }, { action, payload: selectedCredentials }];
  await rejectTicket(await submit(action, selectedCredentials, selectedTicket, mixed), "a consumed ticket cannot reach its provider twice");
  assert.deepEqual(authCalls, expectedCalls);

  if (!held) {
    await exerciseSelectedConsumers(dispatch, { selected, retired, cookies, confirmEmail, verifyAccount });
    if (!syncService) expectedCalls.push({ action: "register", payload: guestCredentials });
    assert.deepEqual(pushReads, [selectedId, selectedId].map((uid) => ({ uid, installation: installationId })));
    assert.deepEqual(pushDeletes, []);
    assert.deepEqual(syncCalls.map(({ actor, envelope }) => [actor, envelope.expectedUid, envelope.requestId]),
      ["selected-only", "mixed"].map((label) => [
        { uid: selectedId, accountId: selectedId, verified: true }, selectedId, `publication-${label}`,
      ]));
  }

  const signIn = () => dispatch("/admission/sign-in", { cookie: mixed });
  const native = (step, permit) => dispatch(`/admission/push/${step}`, {
    cookie: mixed, headers: permit === undefined ? {} : { "x-timetag-push-permit": permit },
  });
  let permit;
  let release;
  let settled = false;
  let running;
  if (held) {
    permit = await expectGrant(await native("arm"), "permit");
    running = new Promise((resolve) => { release = resolve; }).then(() => { settled = true; });
    t.after(release);
    assert.equal((await native("start", permit)).status, 204);
    await expectError(await signIn(), 409, "push-held", "the live peer effect holds admission before the fault");
  }
  const expectPreviousCookiesSignedOut = async () => {
    for (const cookie of [valid, mixed, retiredOnly]) await expectSignedOut(dispatch, cookie);
  };
  await interrupt(async () => {
    for (const cookie of [valid, mixed]) {
      assert.equal((await readSelected(dispatch, cookie, selectedId)).generation, selected.generation);
    }
    const providerControl = await service.login(selectedCredentials);
    assert.equal(providerControl.state, "authenticated", "the real provider can issue a session during the admission-only fault");
    assert.equal((await service.current(providerControl.token)).account?.id, selectedId);
    assert.equal((await service.current(opaqueSession(selectedCookie))).account?.id, selectedId);
    await expectError(await signIn(), 503, "admission-unavailable", "active-scope outage yields no credential ticket");
    await expectError(await dispatch("/admission/register", { cookie: mixed }), 503, "admission-unavailable", "active-scope outage yields no registration ticket");
    await expectError(await native("arm"), 503, "admission-unavailable", "active-scope outage grants no new Push effect");
    const logoutBody = { expectedAccountId: selectedId, expectedSessionGeneration: selected.generation };
    await expectError(await dispatch("/logout", { cookie: retiredOnly, body: logoutBody }),
      401, "unauthenticated", "missing selected proof cannot claim revocation during outage");
    assert.equal((await readSelected(dispatch, mixed, selectedId)).generation, selected.generation);
    const logout = await dispatch("/logout", { cookie: mixed, body: logoutBody });
    assert.equal(logout.status, 204, "logout revokes the selected session during the isolated admission fault");
    assert.equal(logout.headers.get("set-cookie"), null, "logout cannot write an auth slot");
    assert.equal((await service.current(opaqueSession(selectedCookie))).account, null, "logout revokes the actual provider session");
    assert.equal((await service.current(providerControl.token)).account?.id, selectedId, "logout preserves an unrelated provider session for the same UID");
    await expectPreviousCookiesSignedOut();
    clock.advance(2_501);
    await expectError(await signIn(), 503, "admission-unavailable", "time alone cannot allow a degraded credential submission");
    assert.deepEqual(authCalls, expectedCalls, "no outage action dispatches credentials");
    assert.equal(settled, false);
  });
  admission = createAdmission({ store: await recover(), now });
  await expectPreviousCookiesSignedOut();
  if (held) {
    await expectError(await signIn(), 409, "push-held", "a new admission connection and logout preserve the same held owner");
    await expectError(await native("settle", randomBytes(32).toString("base64url")), 409, "invalid-push-permit", "another owner cannot release the fence");
    release();
    await running;
    assert.equal(settled, true);
    await expectError(await signIn(), 409, "push-held", "only the matching terminal report clears the stored hold");
    assert.equal((await native("settle", permit)).status, 204);
    await expectError(await native("start", permit), 409, "invalid-push-permit", "the exact settled permit cannot restart");
  }
  await rejectTicket(await submit(action, selectedCredentials, selectedTicket, mixed), "reconnect cannot revive the consumed credential ticket");
  assert.deepEqual(authCalls, expectedCalls);
  const retryTicket = await ticket("sign-in", mixed);
  const retry = await submit("login", selectedCredentials, retryTicket, mixed);
  assert.equal(retry.status, 204);
  const retryCookie = publicationCookie(retry, service);
  assert.equal((await readSelected(dispatch, cookieHeader(scopeCookie, retiredCookie, selectedCookie, retryCookie), selectedId)).generation,
    retry.headers.get(generationHeader));
  assert.notEqual(retry.headers.get(generationHeader), selected.generation);
  await expectPreviousCookiesSignedOut();
  assert.deepEqual(authCalls, [...expectedCalls, { action: "login", payload: selectedCredentials }]);
  if (!syncService && !held) {
    const registerTicket = await ticket("register", `${scopeCookie}; ${retryCookie}`);
    await rejectTicket(await submit("login", selectedCredentials, registerTicket, `${scopeCookie}; ${retryCookie}`), "a local register-purpose ticket cannot authorize login");
    assert.deepEqual(authCalls, [...expectedCalls, { action: "login", payload: selectedCredentials }]);
  }
}

async function openPublicationScope({ service, store, publicationStore, clock }) {
  const now = () => clock.now().getTime();
  const identity = { origin: service.origin, scope: randomBytes(32).toString("base64url") };
  await store.createScope(identity);
  await publicationStore.createScope(identity);
  let admissionStore = store;
  let selectionStore = publicationStore;
  let admission = createAdmission({ store: admissionStore, now });
  let publication = createPublication({ store: selectionStore, now });
  const scopeCookie = `timetag_admission_proof=${identity.scope}`;
  const authCalls = [];
  let beforeNextCredential;
  async function observeCredential(action, payload) {
    authCalls.push({ action, payload });
    const beforeCredential = beforeNextCredential;
    beforeNextCredential = undefined;
    await beforeCredential?.();
    return service[action](payload);
  }
  const observedService = {
    ...service,
    login: (payload) => observeCredential("login", payload),
    register: (payload) => observeCredential("register", payload),
  };
  function dispatch(action, { cookie = scopeCookie, ...options } = {}) {
    return withAccountProofContext({ service: observedService, admission, publication }, () =>
      handleAccountRequest(accountRequest(service, action, { ...options, cookie })));
  }
  return {
    authCalls,
    service,
    scopeCookie,
    dispatch,
    prepare: (purpose, cookie) => dispatch(`/admission/${purpose}`, { cookie }),
    submit: (action, ticket, body, cookie) => dispatch(`/${action}`, {
      body, cookie, headers: { "x-timetag-admission-ticket": ticket },
    }),
    async status(cookie) {
      const response = await dispatch("/admission/publication/status", { cookie });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("set-cookie"), null);
      const { publication: id } = await response.json();
      assert.ok(id === null || (typeof id === "string" && id.length > 0));
      return id;
    },
    retire: (id, cookie) => dispatch("/admission/publication/retire", {
      cookie, headers: { "x-timetag-publication": id },
    }),
    holdNextCredential() {
      assert.equal(beforeNextCredential, undefined);
      let entered;
      let release;
      const started = new Promise((resolve) => { entered = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      beforeNextCredential = () => {
        entered();
        return gate;
      };
      return { started, release };
    },
    readSelection: () => selectionStore.read(identity),
    async readState() {
      const admissionState = await admissionStore.withScope(identity, (row) => ({ result: row }));
      const selection = await selectionStore.read(identity);
      assert.ok(admissionState && selection, "both confirmed scope records are observable");
      return { admissionState, selection };
    },
    reconnect({ admission: restoredAdmission, publication: restoredPublication }) {
      admissionStore = restoredAdmission;
      selectionStore = restoredPublication;
      admission = createAdmission({ store: admissionStore, now });
      publication = createPublication({ store: selectionStore, now });
    },
  };
}

const rejectTicket = (response, message) => expectError(response, 409, "invalid-admission-ticket", message);

async function expectOwnerFence(scope, cookie) {
  for (const purpose of ["sign-in", "register"]) {
    await expectError(await scope.prepare(purpose, cookie), 409, "sign-in-pending", `${purpose} must wait for the exact owner`);
  }
  await expectError(await scope.dispatch("/admission/push/arm", { cookie }), 409, "sign-in-pending",
    "the live Account owner prevents new Push grants");
}

async function expectReserved(scope, cookie) {
  const before = await scope.readState();
  const calls = [...scope.authCalls];
  await expectOwnerFence(scope, cookie);
  assert.deepEqual(await scope.readState(), before, "refusals preserve the exact stored owner");
  assert.deepEqual(scope.authCalls, calls, "refusals reach neither credential provider");
}

async function selectLogin(scope, { ticket, payload, expectedId, previous }) {
  const response = await scope.submit("login", ticket, payload, previous?.cookie);
  assert.equal(response.status, 204);
  const pair = publicationCookie(response, scope.service);
  const selectedCookie = cookieHeader(scope.scopeCookie, ...(previous ? [previous.pair] : []), pair);
  const { generation } = await readSelected(scope.dispatch, selectedCookie, expectedId);
  assert.equal(generation, response.headers.get(generationHeader));
  return { pair, cookie: selectedCookie, generation };
}

async function exerciseReservationTransitions(_t, fixture) {
  const { service, clock, retiredId, selectedId, managedCounts } = fixture;
  const scope = await openPublicationScope(fixture);
  const { dispatch, scopeCookie, authCalls } = scope;
  const originalTicket = await expectGrant(await scope.prepare("sign-in"), "ticket");
  let original = await selectLogin(scope, { ticket: originalTicket, payload: credentials, expectedId: retiredId });
  const expectedCalls = [{ action: "login", payload: credentials }];

  for (const purpose of ["sign-in", "register"]) {
    for (let loss = 0; loss < 3; loss += 1) {
      // A committed reply is captured at the server boundary without being used by its initiator.
      const lost = await expectGrant(await scope.prepare(purpose, original.cookie), "ticket");
      await expectReserved(scope, original.cookie);
      clock.advance(2_500);
      const successor = await expectGrant(await scope.prepare("sign-in", original.cookie), "ticket");
      assert.notEqual(successor, lost);
      if (purpose === "sign-in" || managedCounts) {
        await rejectTicket(await scope.submit(purpose === "sign-in" ? "login" : "register", lost,
          purpose === "sign-in" ? credentials : selectedCredentials, original.cookie),
        "an expired preparation response cannot reach its credential provider");
      }
      await expectReserved(scope, original.cookie);
      assert.deepEqual(authCalls, expectedCalls, "expired preparations dispatch no credentials");
      if (loss === 2) {
        original = await selectLogin(scope, { ticket: successor, payload: credentials, expectedId: retiredId, previous: original });
        expectedCalls.push({ action: "login", payload: credentials });
        assert.deepEqual(authCalls, expectedCalls, "a fresh successor dispatches credentials once");
      } else {
        clock.advance(2_500);
      }
    }
  }

  const purpose = managedCounts ? "register" : "sign-in";
  const action = managedCounts ? "register" : "login";
  const owner = await expectGrant(await scope.prepare(purpose, original.cookie), "ticket");
  await expectReserved(scope, original.cookie);
  const hold = scope.holdNextCredential();
  const ownerResponse = scope.submit(action, owner, selectedCredentials, original.cookie);
  expectedCalls.push({ action, payload: selectedCredentials });
  try {
    await Promise.race([
      hold.started,
      ownerResponse.then(() => assert.fail("owner returned before the provider gate")),
    ]);
    assert.deepEqual(authCalls, expectedCalls);
    assert.equal(await scope.status(original.cookie), null, "a consumed in-flight owner has no publication to retire");
    await expectReserved(scope, original.cookie);
    await rejectTicket(await scope.submit(action, owner, selectedCredentials, original.cookie), "an in-flight duplicate reaches no provider");
    assert.deepEqual(authCalls, expectedCalls);
    clock.advance(2_501);
    await expectReserved(scope, original.cookie);
  } finally {
    hold.release();
    await ownerResponse;
  }
  const issued = await ownerResponse;
  assert.equal(issued.status, managedCounts ? 201 : 204);
  if (managedCounts) {
    assert.deepEqual(await issued.json(), { state: "verification-requested" });
    assert.deepEqual(managedCounts(), { signups: 1, verifications: 1 });
  }
  const pair = publicationCookie(issued, service);
  const candidateCookie = cookieHeader(scopeCookie, pair);
  const mixed = cookieHeader(scopeCookie, original.pair, pair);
  const pending = await scope.status(original.cookie);
  assert.ok(pending, "the completed owner awaits exact cookie readback");
  await expectReserved(scope, original.cookie);
  assert.equal(await scope.status(original.cookie), pending);
  assert.equal((await readSelected(dispatch, original.cookie, retiredId)).generation, original.generation,
    "an unapplied pending candidate does not displace the already selected credential");
  await expectSignedOut(dispatch, candidateCookie, { negotiated: false });
  await expectError(await scope.retire(pending, mixed), 409, "publication-present", "an applied candidate must reach Current");
  const peerReadback = await readSelected(dispatch, mixed, selectedId);
  assert.equal(peerReadback.generation, issued.headers.get(generationHeader));
  assert.equal(await scope.status(mixed), null, "peer readback settles the exact publication");
  await rejectTicket(await scope.submit(action, owner, selectedCredentials, mixed), "a settled successful ticket cannot reach its provider again");
  assert.deepEqual(authCalls, expectedCalls);

  let selected = { pair, cookie: mixed, generation: peerReadback.generation };
  const terminals = managedCounts ? [terminalOutcomes.login, terminalOutcomes.register] : [terminalOutcomes.login];
  for (const terminal of terminals) {
    const spent = await expectGrant(await scope.prepare(terminal.purpose, selected.cookie), "ticket");
    const callsBefore = authCalls.length;
    const captured = await scope.submit(terminal.action, spent, terminal.payload, selected.cookie);
    assert.equal(await scope.status(selected.cookie), null, "a definitive no-cookie reply keeps no pending candidate");
    assert.equal((await readSelected(dispatch, selected.cookie, selectedId)).generation, selected.generation);
    const retry = await expectGrant(await scope.prepare("sign-in", selected.cookie), "ticket");
    assert.equal(captured.status, terminal.status);
    assert.deepEqual(await captured.json(), terminal.body);
    assert.equal(captured.headers.get("set-cookie"), null, "a terminal no-cookie reply cannot write any slot");
    await rejectTicket(await scope.submit(terminal.action, spent, terminal.payload, selected.cookie),
      "late terminal reply and replay cannot release the peer or redispatch credentials");
    await expectReserved(scope, selected.cookie);
    assert.equal(authCalls.length, callsBefore + 1);
    selected = await selectLogin(scope, { ticket: retry, payload: selectedCredentials, expectedId: selectedId, previous: selected });
    assert.deepEqual(authCalls.slice(callsBefore), [
      { action: terminal.action, payload: terminal.payload },
      { action: "login", payload: selectedCredentials },
    ]);
  }
  if (managedCounts) {
    assert.deepEqual(managedCounts(), { signups: 2, verifications: 1 },
      "one explicit duplicate reaches signup and requests no new verification");
  }
}

async function exerciseTerminalOutage(_t, fixture, { terminalAction }) {
  const { clock, interrupt, reconnectPublication, retiredId, selectedId, managedCounts, service } = fixture;
  const { purpose, action, payload, status, body } = terminalOutcomes[terminalAction];
  if (action === "register") {
    await service.register(payload);
    assert.deepEqual(managedCounts(), { signups: 1, verifications: 1 }, "seed a managed account for the duplicate response");
  }

  const scope = await openPublicationScope(fixture);
  const first = await expectGrant(await scope.prepare("sign-in"), "ticket");
  const original = await selectLogin(scope, { ticket: first, payload: credentials, expectedId: retiredId });
  const { cookie, generation } = original;
  const spent = await expectGrant(await scope.prepare(purpose, cookie), "ticket");
  const hold = scope.holdNextCredential();
  const response = scope.submit(action, spent, payload, cookie);
  const expectedCalls = [{ action: "login", payload: credentials }, { action, payload }];
  const expectAdmissionUnavailable = async () => {
    await expectError(await scope.prepare("sign-in", cookie), 503, "admission-unavailable", "admission is interrupted");
  };
  try {
    await Promise.race([hold.started, response.then(() => assert.fail("owner returned before the provider gate"))]);
    assert.deepEqual(scope.authCalls, expectedCalls, "the consumed ticket reached the held provider");

    await interrupt(expectAdmissionUnavailable);
    scope.reconnect(await reconnectPublication());
    clock.advance(2_501);
    await expectOwnerFence(scope, cookie);
    assert.deepEqual(scope.authCalls, expectedCalls, "recovery preserves the still-running owner without replay");

    await interrupt(async () => {
      await expectAdmissionUnavailable();
      hold.release();
      const terminal = await response;
      if (terminal.status === 503) {
        await expectError(terminal, 503, "admission-unavailable", "an unavailable settlement issues no credential");
      } else {
        assert.equal(terminal.status, status);
        assert.deepEqual(await terminal.json(), body);
        assert.equal(terminal.headers.get("set-cookie"), null, "the definitive result issues no credential");
      }
      assert.equal(terminal.headers.get(generationHeader), null);
      if (action === "register") {
        assert.deepEqual(managedCounts(), { signups: 2, verifications: 1 }, "the duplicate reached signup and required no verification");
      }
    });
  } finally {
    hold.release();
    await response;
  }

  assert.equal((await readSelected(scope.dispatch, cookie, retiredId)).generation, generation,
    "the same account and generation remain selected after terminal recovery");
  const preparation = await scope.prepare("sign-in", cookie);
  assert.equal(preparation.status, 200, "fresh preparation succeeds after the definitive result and admission recovery");
  const retry = await expectGrant(preparation, "ticket");
  assert.notEqual(retry, spent);
  await rejectTicket(await scope.submit(action, spent, payload, cookie), "replaying the spent ticket cannot release its successor");
  await expectOwnerFence(scope, cookie);
  assert.deepEqual(scope.authCalls, expectedCalls, "recovery, preparation, and replay dispatch no credentials");
  await selectLogin(scope, { ticket: retry, payload: selectedCredentials, expectedId: selectedId, previous: original });
  assert.deepEqual(scope.authCalls, [...expectedCalls, { action: "login", payload: selectedCredentials }],
    "only the new explicit submission calls the provider once more");
}

async function openAcknowledgementHistory(fixture) {
  const scope = await openPublicationScope(fixture);
  const first = await expectGrant(await scope.prepare("sign-in"), "ticket");
  const original = await selectLogin(scope, { ticket: first, payload: credentials, expectedId: fixture.retiredId });
  const ticket = await expectGrant(await scope.prepare("sign-in", original.cookie), "ticket");
  const expectedCalls = [{ action: "login", payload: credentials }];
  assert.deepEqual(scope.authCalls, expectedCalls, "only the initial selected account reached the provider");
  return { scope, original, ticket, expectedCalls };
}

async function exerciseConsumptionAcknowledgementLoss(_t, fixture) {
  const { loseNextAdmissionCommit, retiredId, selectedId } = fixture;
  const { scope, original, ticket, expectedCalls } = await openAcknowledgementHistory(fixture);
  const { cookie, generation } = original;
  const submit = (spent) => scope.submit("login", spent, selectedCredentials, cookie);

  const lost = await loseNextAdmissionCommit(() => submit(ticket));
  await expectError(lost, 503, "admission-unavailable", "loss before provider start issues no credential");
  assert.deepEqual(scope.authCalls, expectedCalls, "an unacknowledged consume never starts the provider");
  assert.equal((await readSelected(scope.dispatch, cookie, retiredId)).generation, generation);

  const preparation = await scope.prepare("sign-in", cookie);
  assert.equal(preparation.status, 200, "fresh preparation succeeds after the lost acknowledgement before provider start");
  const retry = await expectGrant(preparation, "ticket");
  assert.notEqual(retry, ticket);
  assert.equal(await scope.status(cookie), null, "there is no cookie publication to recover");
  await rejectTicket(await submit(ticket), "the unacknowledged ticket stays spent");
  await expectOwnerFence(scope, cookie);
  assert.deepEqual(scope.authCalls, expectedCalls, "recovery, preparation, and replay never dispatch credentials");
  await selectLogin(scope, { ticket: retry, payload: selectedCredentials, expectedId: selectedId, previous: original });
  assert.deepEqual(scope.authCalls, [...expectedCalls, { action: "login", payload: selectedCredentials }],
    "only the fresh explicit submission reaches the provider");
}

async function exerciseDuplicateAcknowledgementLoss(_t, fixture) {
  const { clock, loseNextAdmissionCommit, retiredId, selectedId } = fixture;
  const { scope, original, ticket, expectedCalls } = await openAcknowledgementHistory(fixture);
  const { cookie, generation } = original;
  const submit = () => scope.submit("login", ticket, selectedCredentials, cookie);
  const hold = scope.holdNextCredential();
  const ownerResponse = submit();
  expectedCalls.push({ action: "login", payload: selectedCredentials });
  try {
    await Promise.race([hold.started, ownerResponse.then(() => assert.fail("owner returned before the provider gate"))]);
    assert.deepEqual(scope.authCalls, expectedCalls, "the owner reached the provider exactly once");

    const duplicate = await loseNextAdmissionCommit(submit);
    if (duplicate.status === 409) {
      await rejectTicket(duplicate, "the duplicate can be definitively rejected");
    } else {
      await expectError(duplicate, 503, "admission-unavailable", "the unacknowledged duplicate issues no credential");
    }
    assert.equal((await readSelected(scope.dispatch, cookie, retiredId)).generation, generation,
      "the selected account and generation survive the failed duplicate");
    clock.advance(2_501);
    await expectOwnerFence(scope, cookie);
    assert.equal(await scope.status(cookie), null, "the held owner has no pending publication yet");
    assert.deepEqual(scope.authCalls, expectedCalls, "the failed duplicate and subsequent checks never start another provider call");
  } finally {
    hold.release();
    await ownerResponse;
  }

  const issued = await ownerResponse;
  assert.equal(issued.status, 204, "the originally held owner still issues its successful response");
  const pair = publicationCookie(issued, scope.service);
  const applied = cookieHeader(scope.scopeCookie, original.pair, pair);
  const selected = await readSelected(scope.dispatch, applied, selectedId);
  assert.equal(selected.generation, issued.headers.get(generationHeader));
  assert.deepEqual(scope.authCalls, expectedCalls, "the original owner alone completed after the failed duplicate");
}

async function exerciseLostPublications(_t, fixture) {
  const { service, clock, reconnectPublication, retiredId, sessionTtlMs } = fixture;
  const scope = await openPublicationScope(fixture);
  const { dispatch, authCalls, scopeCookie } = scope;
  const undelivered = [];
  const pendingBytes = [];
  const retiredBytes = [];
  let previousPublication;
  let lastTicket;
  const stateBytes = async () => Buffer.byteLength(JSON.stringify(await scope.readState()));

  for (let attempt = 0; attempt < 8; attempt += 1) {
    lastTicket = await expectGrant(await scope.prepare("sign-in"), "ticket");
    const response = await scope.submit("login", lastTicket, credentials);
    assert.equal(response.status, 204);
    undelivered.push(publicationCookie(response, service));
    await expectSignedOut(dispatch, scopeCookie);
    const pending = await scope.status();
    assert.ok(pending);
    assert.notEqual(pending, previousPublication);
    pendingBytes.push(await stateBytes());
    if (previousPublication) {
      const staleRetire = await scope.retire(previousPublication);
      assert.equal(staleRetire.status, 409, "a stale retirement cannot clear the successor");
      assert.equal(staleRetire.headers.get("set-cookie"), null);
      assert.equal(await scope.status(), pending);
    }
    const retired = await scope.retire(pending);
    assert.equal(retired.status, 204, "explicit recovery retires the exact completed attempt");
    assert.equal(retired.headers.get("set-cookie"), null);
    assert.equal(await scope.status(), null);
    retiredBytes.push(await stateBytes());
    previousPublication = pending;
  }

  const names = new Set(undelivered.map(cookieName));
  assert.equal(undelivered.length, 8);
  assert.ok(names.size >= 1 && names.size <= 2, "every earlier issue uses the two reusable slot names");
  assert.equal(new Set(undelivered).size, 8, "each new attempt issues a distinct credential");
  for (const phaseBytes of [pendingBytes, retiredBytes]) {
    assert.equal(phaseBytes.length, 8);
    assert.ok(Math.max(...phaseBytes) - Math.min(...phaseBytes) <= 128,
      `the confirmed scope's persisted state stays bounded across losses: ${phaseBytes.join(", ")} bytes`);
  }
  await rejectTicket(await scope.submit("login", lastTicket, credentials), "the last ticket was consumed");
  clock.advance(sessionTtlMs + 1);
  for (const pair of undelivered) {
    assert.equal((await service.current(opaqueSession(pair))).account, null, "the expired provider session is inactive");
  }
  scope.reconnect(await reconnectPublication());
  await expectSignedOut(dispatch, scopeCookie);
  assert.equal(await scope.status(), null);
  await rejectTicket(await scope.submit("login", lastTicket, credentials), "reconnect cannot revive the consumed ticket");
  assert.deepEqual(authCalls, Array(8).fill({ action: "login", payload: credentials }), "retirement and reconnect replay no credentials");

  async function freshLogin(previous) {
    const ticket = await expectGrant(await scope.prepare("sign-in", previous?.cookie), "ticket");
    return selectLogin(scope, { ticket, payload: credentials, expectedId: retiredId, previous });
  }
  const ninth = await freshLogin();
  assert.equal(authCalls.length, 9, "the ninth deliberate submission reaches the provider once");
  const tenth = await freshLogin(ninth);
  const eleventh = await freshLogin(tenth);
  assert.notEqual(cookieName(ninth.pair), cookieName(tenth.pair));
  assert.equal(cookieName(eleventh.pair), cookieName(ninth.pair), "third selection reuses a previously occupied slot");
  assert.equal(new Set([ninth.generation, tenth.generation, eleventh.generation]).size, 3);

  const selection = await scope.readSelection();
  assert.ok(selection);
  await expectSignedOut(dispatch, scopeCookie, { lost: true });
  const displaced = cookieHeader(scopeCookie, tenth.pair, ninth.pair);
  await expectSignedOut(dispatch, displaced, { lost: true });
  await expectSignedOut(dispatch, displaced, { negotiated: false });
  assert.deepEqual(await scope.readSelection(), selection, "missing or mismatched cookie proof cannot retire the selected record");
  assert.equal((await readSelected(dispatch, eleventh.cookie, retiredId)).generation, eleventh.generation);
  assert.equal((await service.current(opaqueSession(eleventh.pair))).account?.id, retiredId, "cookie loss did not revoke the live provider token");

  const logout = (cookie, expectedSessionGeneration) => dispatch("/logout", {
    cookie, body: { expectedAccountId: retiredId, expectedSessionGeneration },
  });
  await expectError(await logout(eleventh.cookie, "invalid"), 412, "precondition-failed", "invalid generation cannot authorize logout");
  await expectError(await logout(eleventh.cookie, ninth.generation), 412, "precondition-failed", "a stale expectation cannot revoke a replacement with the same UID");
  await expectError(await logout(displaced, eleventh.generation), 401, "unauthenticated", "a stale slot value cannot prove the current generation");
  assert.deepEqual(await scope.readSelection(), selection, "rejected logout leaves selection intact");
  const revoked = await logout(eleventh.cookie, eleventh.generation);
  assert.equal(revoked.status, 204);
  assert.equal(revoked.headers.get("set-cookie"), null);
  assert.notDeepEqual(await scope.readSelection(), selection, "exact logout durably revokes the selection");
  assert.equal((await service.current(opaqueSession(eleventh.pair))).account, null);
  await expectSignedOut(dispatch, eleventh.cookie);
  await expectSignedOut(dispatch, displaced);
  assert.equal(authCalls.length, 11, "readback, mismatch, replay and logout dispatch no credentials");
}

const browserAuthorityTable = "timetag_browser_admission_authorities";
const browserAliasTable = "timetag_browser_admission_aliases";
const browserScopeTables = [
  "timetag_browser_admission_roots",
  browserAliasTable,
  "timetag_admission_proof_scopes",
  "timetag_account_publications",
];

async function browserLedger(readRows) {
  const authorities = await readRows(browserAuthorityTable, "origin");
  const rows = await Promise.all(browserScopeTables.map((table) => readRows(table, "scope_hash")));
  return {
    counts: [authorities.length, ...rows.map((entries) => entries.length)],
    scopes: rows.map((entries) => entries.map(({ scope_hash: scopeHash }) => {
      assert.ok(scopeHash, "each scope row carries its scope identity");
      return String(scopeHash);
    }).sort()),
  };
}

async function expectBrowserLedger(fixture, counts) {
  const actual = await fixture.readLedger();
  assert.deepEqual(actual.counts, counts, "authority, roots, aliases, admission, and publication row counts");
  const [roots, aliases, admission, publication] = actual.scopes;
  assert.equal(new Set(roots).size, counts[1], "each counted root has a distinct scope");
  assert.deepEqual(admission, roots);
  assert.deepEqual(publication, roots);
  assert.deepEqual([...new Set(aliases)], roots, "each root is represented by its durable aliases");
  return actual;
}

function coldProofContext(service, { store, publicationStore }, authority, now, subscriptionAdmission, runtime) {
  return {
    service,
    admission: createAdmission({ store, now, ...(runtime ? { authority } : {}) }),
    publication: createPublication({ store: publicationStore, now, runtime }),
    browserAdmission: createBrowserAdmission({ store, publicationStore, authority, now }),
    ...(runtime ? { runtime: true, mode: "required", publicationStore } : {}),
    ...(subscriptionAdmission ? { subscriptionAdmission: true } : {}),
  };
}

async function openColdBrowser(fixture, { subscriptionAdmission = false, runtime = false } = {}) {
  const { service, clock, browserStores } = fixture;
  const now = () => clock.now().getTime();
  const authority = randomBytes(32).toString("base64url");
  await browserStores.store.provisionBrowserAuthority({ origin: service.origin, authority });
  const authCalls = [];
  const observedService = {
    ...service,
    login(payload) {
      authCalls.push({ action: "login", payload });
      return service.login(payload);
    },
    register(payload) {
      authCalls.push({ action: "register", payload });
      return service.register(payload);
    },
  };
  let context;
  function attach(stores) {
    context = coldProofContext(observedService, stores, authority, now, subscriptionAdmission, runtime);
  }
  attach(browserStores);
  const inContext = (callback, guarded = subscriptionAdmission) => withAccountProofContext(
    guarded === subscriptionAdmission ? context : { ...context, subscriptionAdmission: guarded }, callback,
  );
  const dispatch = (action, options) => inContext(() => handleAccountRequest(accountRequest(service, action, options)));
  return {
    service, authCalls, attach, dispatch, inContext, authority,
    withStores(stores) {
      const independent = coldProofContext(observedService, stores, authority, now, subscriptionAdmission, runtime);
      return { dispatch: (action, options) => withAccountProofContext(independent,
        () => handleAccountRequest(accountRequest(service, action, options))) };
    },
    bootstrap: (cookie, options) => dispatch("/admission/bootstrap", { cookie, ...options }),
    prepare: (purpose, cookie) => dispatch(`/admission/${purpose}`, { cookie }),
    push: (action, cookie, permit) => dispatch(`/admission/push/${action}`, {
      cookie, headers: permit === undefined ? {} : { "x-timetag-push-permit": permit },
    }),
    submit: (action, ticket, body, cookie) => dispatch(`/${action}`, {
      cookie, body, headers: { "x-timetag-admission-ticket": ticket },
    }),
    legacyLogin: () => handleAccountRequest(accountRequest(service, "/login", { body: credentials }), { service: observedService }),
    nonLoopbackHttpBootstrap() {
      const insecureService = { ...observedService, origin: "http://insecure.example.test" };
      return withAccountProofContext({ ...context, service: insecureService },
        () => handleAccountRequest(accountRequest(insecureService, "/admission/bootstrap")));
    },
  };
}

async function issueCandidateCookie(browser, cookie) {
  const response = await browser.bootstrap(cookie);
  assert.equal(response.status, 202, "cold issuance requires a separate confirmation");
  assert.equal(await response.text(), "");
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 1, "issuance sets exactly one cookie");
  const [pair, ...attributes] = cookies[0].split(";").map((value) => value.trim());
  assert.match(pair, /^timetag_admission_[a-f0-9]{12}_[A-Za-z0-9_-]+=[^;\s]+$/);
  const flags = attributes.map((attribute) => attribute.toLowerCase());
  assert.ok(flags.includes("path=/api/account"));
  assert.ok(flags.includes("httponly"));
  assert.ok(flags.includes("samesite=strict"));
  assert.equal(flags.includes("secure"), new URL(browser.service.origin).protocol === "https:");
  assert.ok(flags.every((flag) => !flag.startsWith("domain=")), "candidate cookie is host-only");
  const maxAge = Number(flags.find((flag) => flag.startsWith("max-age="))?.split("=")[1]);
  return { pair, maxAge };
}

async function candidateCookie(browser, cookie) {
  const { pair } = await issueCandidateCookie(browser, cookie);
  return pair;
}

async function expectNoCookieSuccess(response) {
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("set-cookie"), null);
}

async function expectColdGrantRefusal(browser, cookie, status = 409, error = "invalid-admission-scope") {
  for (const purpose of ["sign-in", "register"]) {
    await expectError(await browser.prepare(purpose, cookie), status, error, `${purpose} requires safe browser admission`);
  }
  await expectError(await browser.push("arm", cookie), status, error, "a new Push permit requires safe browser admission");
}

async function selectColdLogin(browser, expectedId, scopeCookie, { ticket, cookie = scopeCookie, payload = credentials } = {}) {
  const preparation = ticket ?? await expectGrant(await browser.prepare("sign-in", cookie), "ticket");
  const response = await browser.submit("login", preparation, payload, cookie);
  assert.equal(response.status, 204);
  const pair = publicationCookie(response, browser.service);
  const selectedCookie = cookieHeader(scopeCookie, pair);
  const selection = await readSelected(browser.dispatch, selectedCookie, expectedId);
  assert.equal(selection.generation, response.headers.get(generationHeader));
  return { pair, cookie: selectedCookie, selection };
}

async function exerciseLostColdCandidates(_t, fixture) {
  const browser = await openColdBrowser(fixture);
  const { browserStores, clock } = fixture;
  const undelivered = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    undelivered.push(await candidateCookie(browser));
    await expectBrowserLedger(browserStores, [1, 0, 0, 0, 0]);
  }
  assert.equal(new Set(undelivered.map(cookieName)).size, 12, "each undelivered reply has a distinct cookie name");
  assert.equal(new Set(undelivered.map((pair) => pair.split("_", 3)[2])).size, 1, "one origin uses one cookie namespace");

  const [one] = undelivered;
  await expectColdGrantRefusal(browser, undefined);
  await expectColdGrantRefusal(browser, one);
  await expectSignedOut(browser.dispatch, one, { negotiated: false });
  const invalid = `${cookieName(one)}=invalid`;
  for (const cookie of [invalid, `${one}; ${one}`, cookieHeader(...undelivered.slice(0, 9))]) {
    await expectError(await browser.bootstrap(cookie), 409, "invalid-admission-scope", "invalid candidate evidence cannot establish identity");
    await expectColdGrantRefusal(browser, cookie);
  }
  await expectError(await browser.bootstrap(undefined, { body: {} }), 400, "invalid-admission-request", "bootstrap requires a bodyless request");
  for (const headers of [{ host: "different.example.test" }, { origin: "https://different.example.test" }]) {
    await expectError(await browser.bootstrap(undefined, { headers }), 403, "forbidden", "bootstrap enforces the configured host and origin");
  }
  await expectError(await browser.nonLoopbackHttpBootstrap(), 403, "forbidden", "plain HTTP cannot bootstrap a non-loopback origin");
  clock.advance(30 * 24 * 60 * 60 * 1000 + 1000);
  await expectError(await browser.bootstrap(one), 409, "invalid-admission-scope", "an expired candidate cannot establish identity");
  await expectBrowserLedger(browserStores, [1, 0, 0, 0, 0]);

  const fresh = await Promise.all(Array.from({ length: 8 }, () => candidateCookie(browser)));
  await expectBrowserLedger(browserStores, [1, 0, 0, 0, 0]);
  const jar = cookieHeader(...fresh);
  await expectNoCookieSuccess(await browser.bootstrap(jar));
  await expectBrowserLedger(browserStores, [1, 1, 8, 1, 1]);
  await expectSignedOut(browser.dispatch, jar, { negotiated: false });
  assert.deepEqual(browser.authCalls, [], "bootstrap, refusal, and Current dispatch no credentials");
}

async function exerciseConcurrentColdConfirmation(_t, fixture) {
  const browser = await openColdBrowser(fixture);
  const [first, shared, last] = await Promise.all([candidateCookie(browser), candidateCookie(browser), candidateCookie(browser)]);
  assert.equal(new Set([first, shared, last].map(cookieName)).size, 3);
  await expectBrowserLedger(fixture.browserStores, [1, 0, 0, 0, 0]);

  const confirmations = await Promise.all([
    browser.bootstrap(cookieHeader(first, shared)),
    browser.bootstrap(cookieHeader(last, shared)),
  ]);
  for (const confirmation of confirmations) await expectNoCookieSuccess(confirmation);
  const converged = await expectBrowserLedger(fixture.browserStores, [1, 1, 3, 1, 1]);
  await expectNoCookieSuccess(await browser.bootstrap(cookieHeader(last, shared, first)));
  assert.deepEqual(await fixture.browserStores.readLedger(), converged, "reconfirmation in a different cookie order is idempotent");

  const ticket = await expectGrant(await browser.prepare("sign-in", first), "ticket");
  for (const cookie of [shared, last]) {
    await expectColdGrantRefusal(browser, cookie, 409, "sign-in-pending");
    await expectSignedOut(browser.dispatch, cookie, { negotiated: false });
  }
  assert.deepEqual(browser.authCalls, [], "aliases converge before any credential dispatch");
  const selected = await selectColdLogin(browser, fixture.retiredId, last, { ticket, cookie: shared });
  for (const alias of [first, shared]) {
    assert.deepEqual(await readSelected(browser.dispatch, cookieHeader(alias, selected.pair), fixture.retiredId), selected.selection);
  }
  assert.deepEqual(await fixture.browserStores.readLedger(), converged);
  assert.deepEqual(browser.authCalls, [{ action: "login", payload: credentials }]);
}

async function exerciseDelayedColdCandidate(_t, fixture) {
  const browser = await openColdBrowser(fixture);
  const first = await candidateCookie(browser);
  const delayed = await candidateCookie(browser);
  assert.notEqual(cookieName(delayed), cookieName(first));
  await expectNoCookieSuccess(await browser.bootstrap(first));
  const original = await selectColdLogin(browser, fixture.retiredId, first);
  const permit = await expectGrant(await browser.push("arm", original.cookie), "permit");
  await expectNoCookieSuccess(await browser.push("start", original.cookie, permit));
  const expectHeld = async (cookie) => expectError(await browser.prepare("sign-in", cookie), 409, "push-held", "the original started owner still excludes sign-in");

  await expectNoCookieSuccess(await browser.bootstrap(cookieHeader(first, delayed, original.pair)));
  await expectBrowserLedger(fixture.browserStores, [1, 1, 2, 1, 1]);
  await expectHeld(cookieHeader(delayed, original.pair));
  await expectHeld(original.pair);
  assert.deepEqual(await readSelected(browser.dispatch, original.pair, fixture.retiredId), original.selection);
  const recovered = await candidateCookie(browser, original.pair);
  await expectNoCookieSuccess(await browser.bootstrap(cookieHeader(recovered, original.pair)));
  await expectBrowserLedger(fixture.browserStores, [1, 1, 3, 1, 1]);
  const recoveredSession = cookieHeader(recovered, original.pair);
  await expectHeld(recoveredSession);

  const legacy = loginCookie(await browser.legacyLogin());
  await expectError(await browser.bootstrap(legacy), 409, "invalid-admission-scope", "an unbound legacy session is detectable");
  await expectColdGrantRefusal(browser, legacy);
  await expectSignedOut(browser.dispatch, legacy, { negotiated: false });

  const independent = await candidateCookie(browser);
  await expectNoCookieSuccess(await browser.bootstrap(independent));
  const second = await selectColdLogin(browser, fixture.retiredId, independent);
  assert.notEqual(second.pair, original.pair);
  const separate = await expectBrowserLedger(fixture.browserStores, [1, 2, 4, 2, 2]);
  const conflict = cookieHeader(recovered, independent, original.pair);
  await expectError(await browser.bootstrap(conflict), 409, "invalid-admission-scope", "two active roots cannot be merged");
  await expectColdGrantRefusal(browser, conflict);
  await expectColdGrantRefusal(browser, cookieHeader(independent, original.pair));
  await expectError(await browser.push("settle", second.cookie, permit), 409, "invalid-push-permit", "the same UID in a separate browser cannot settle the owner");
  await expectSignedOut(browser.dispatch, recovered, { negotiated: false });
  assert.deepEqual(await readSelected(browser.dispatch, recoveredSession, fixture.retiredId), original.selection);
  assert.deepEqual(await readSelected(browser.dispatch, second.cookie, fixture.retiredId), second.selection);
  assert.deepEqual(await fixture.browserStores.readLedger(), separate);
  await expectHeld(recoveredSession);

  await expectNoCookieSuccess(await browser.push("settle", recoveredSession, permit));
  await expectError(await browser.push("start", recoveredSession, permit), 409, "invalid-push-permit", "a settled permit cannot restart its effect");
  await expectGrant(await browser.prepare("sign-in", recoveredSession), "ticket");
  assert.deepEqual(browser.authCalls, Array(3).fill({ action: "login", payload: credentials }),
    "only the selected, legacy control, and independent browser Login requests dispatch credentials");
}

async function exerciseColdAuthorityReplacement(_t, fixture) {
  const browser = await openColdBrowser(fixture);
  const candidate = await candidateCookie(browser);
  await expectNoCookieSuccess(await browser.bootstrap(candidate));
  const selected = await selectColdLogin(browser, fixture.retiredId, candidate);
  const permit = await expectGrant(await browser.push("arm", selected.cookie), "permit");
  await expectNoCookieSuccess(await browser.push("start", selected.cookie, permit));

  const restarted = await fixture.reopenBrowserStores();
  browser.attach(restarted);
  const original = await expectBrowserLedger(restarted, [1, 1, 1, 1, 1]);
  assert.deepEqual(await readSelected(browser.dispatch, selected.pair, fixture.retiredId), selected.selection);
  await expectError(await browser.prepare("sign-in", selected.cookie), 409, "push-held", "a restart on the same authority preserves the started owner");

  const replacement = await fixture.replaceBrowserStores();
  browser.attach(replacement);
  async function verifyRefusal(authorities) {
    for (const cookie of [undefined, selected.cookie]) {
      await expectError(await browser.bootstrap(cookie), 503, "admission-unavailable", "authority loss or replacement cannot issue or confirm a new candidate");
      await expectColdGrantRefusal(browser, cookie, 503, "admission-unavailable");
    }
    await expectBrowserLedger(replacement, [authorities, 0, 0, 0, 0]);
    assert.deepEqual(await restarted.readLedger(), original);
  }
  await verifyRefusal(0);
  await replacement.store.provisionBrowserAuthority({ origin: browser.service.origin, authority: randomBytes(32).toString("base64url") });
  await verifyRefusal(1);

  browser.attach(restarted);
  assert.deepEqual(await readSelected(browser.dispatch, selected.cookie, fixture.retiredId), selected.selection);
  await expectError(await browser.prepare("sign-in", selected.cookie), 409, "push-held", "the authority incident cannot release the original owner");
  await expectNoCookieSuccess(await browser.push("settle", selected.cookie, permit));
  await expectGrant(await browser.prepare("sign-in", selected.cookie), "ticket");
  assert.deepEqual(browser.authCalls, [{ action: "login", payload: credentials }]);
}

const coldHistories = [
  { name: "cold bootstrap bounds lost issuance and rejects invalid evidence", exercise: exerciseLostColdCandidates },
  { name: "cold overlapping first confirmations converge on one scope", exercise: exerciseConcurrentColdConfirmation },
  { name: "cold delayed candidate and exact credential recovery preserve the held owner", exercise: exerciseDelayedColdCandidate },
  { name: "cold restart preserves the owner and replacement authority refuses new grants", exercise: exerciseColdAuthorityReplacement },
];

const withdrawalId = "22222222-2222-4222-8222-222222222222";
const unrelatedId = "33333333-3333-4333-8333-333333333333";
const subscriptionKey = createECDH("prime256v1");
subscriptionKey.generateKeys();

function subscriptionBody(endpoint = "A") {
  return {
    consent: true,
    subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${endpoint.repeat(128)}`,
      expirationTime: null,
      keys: { p256dh: subscriptionKey.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") },
    },
  };
}

function permitHeaders(permit) {
  return permit === undefined ? {} : { "x-timetag-push-permit": permit };
}

function subscriptionRequest(service, selected, operation, permit) {
  const { method, id, key, body, version, pendingCreate, generation, accountId = selected.selection.account.id } = operation;
  return accountRequest(service, `/push/subscriptions/${id}`, {
    method, cookie: selected.cookie, body,
    headers: {
      ...permitHeaders(permit),
      ...(accountId === null ? {} : { "x-timetag-account": encodeURIComponent(accountId) }),
      ...(key ? { "idempotency-key": key } : {}),
      ...(generation ? { [generationHeader]: generation } : {}),
      ...(version ? { "if-match": `"${version}"` } : {}),
      ...(pendingCreate ? { "x-timetag-pending-create": "1" } : {}),
    },
  });
}

async function openSubscriptionBrowser(fixture, browser) {
  browser ??= await openColdBrowser(fixture, { subscriptionAdmission: true });
  async function select() {
    const candidate = await candidateCookie(browser);
    await expectNoCookieSuccess(await browser.bootstrap(candidate));
    return { ...await selectColdLogin(browser, fixture.retiredId, candidate), candidate };
  }
  const selected = await select();
  assert.equal(selected.selection.account.emailVerified, true);
  let service = fixture.pushService;
  const mutate = (operation, permit, {
    identity = selected, handler = service, context = browser, guarded = true,
  } = {}) => context.inContext(() => createPushHttpHandler({ service: handler, requireCurrentAccount: fixture.subscriptionVerifier })(
    subscriptionRequest(browser.service, identity, operation, permit),
  ), guarded);
  const control = (action, permit, identity = selected, context = browser) => context.push(action, identity.cookie, permit);
  const arm = async (identity, context) => expectGrant(await control("arm", undefined, identity, context), "permit");
  const authorize = ({ method, id, key }, permit, identity = selected) => browser.dispatch("/admission/push/authorize-write", {
    cookie: identity.cookie,
    headers: { ...permitHeaders(permit), "x-timetag-push-method": method, "x-timetag-push-installation": id, "idempotency-key": key },
  });
  async function start(operation, identity) {
    const permit = await arm(identity);
    await expectNoCookieSuccess(await control("start", permit, identity));
    if (operation) await expectNoCookieSuccess(await authorize(operation, permit, identity));
    return permit;
  }
  async function restart() {
    browser.attach(await fixture.reopenBrowserStores());
    service = await fixture.reopenPushService();
  }
  function logout(identity, context = browser) {
    return context.dispatch("/logout", {
      cookie: identity.cookie,
      body: { expectedAccountId: identity.selection.account.id, expectedSessionGeneration: identity.selection.generation },
    });
  }
  return { browser, selected, select, mutate, arm, control, authorize, start, restart, logout };
}

const put = (key, options) => ({ method: "PUT", id: installationId, key, body: subscriptionBody(), ...options });
const remove = (key, options) => ({ method: "DELETE", id: installationId, key, ...options });
const missing = { state: "missing", subscriptionVersion: null, expiresAt: null };
const projection = (state, subscriptionVersion) => ({ state, subscriptionVersion, expiresAt: null });

async function expectSubscription(response, expected) {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get("set-cookie"), null);
}

async function exerciseSubscriptionWithoutPermit(_t, fixture) {
  const { mutate, selected } = await openSubscriptionBrowser(fixture);
  const read = { method: "GET", id: installationId };
  await expectSubscription(await mutate(read), missing);
  await expectSubscription(await mutate(put("unguarded-control", { id: unrelatedId }), undefined, { guarded: false }), projection("active", 1));
  const before = await fixture.readPushState();
  assert.equal(before.receipts.length, 1, "a healthy unguarded write reaches the real store");
  assert.equal(before.installations.length, 1);
  const operation = put("no-permit");
  await expectError(await mutate(operation, undefined, { identity: { ...selected, cookie: undefined } }), 401, "unauthenticated");
  await expectError(await mutate({ ...operation, accountId: "unrelated-account" }), 403, "account-mismatch");
  await expectError(await mutate({ ...operation, key: undefined }), 400, "invalid-idempotency-key");
  await expectError(await mutate(operation), 409, "invalid-push-permit", "healthy opted-in PUT requires a permit");
  await expectError(await mutate(remove("no-delete-permit", { pendingCreate: true })), 409, "invalid-push-permit");
  assert.deepEqual(await fixture.readPushState(), before);
  await expectSubscription(await mutate(read), missing);
}

async function exerciseSubscriptionLifecycle(_t, fixture) {
  const { browser, selected, select, mutate, arm, control, authorize, start, restart, logout } = await openSubscriptionBrowser(fixture);
  const create = put("create");
  const read = (id = installationId, accountId) => mutate({ method: "GET", id, accountId });
  const denied = async (response, message) => expectError(await response, 409, "invalid-push-permit", message);
  const settle = async (permit, identity) => expectNoCookieSuccess(await control("settle", permit, identity));

  const cancelled = await arm();
  await expectNoCookieSuccess(await control("cancel", cancelled));
  await denied(control("start", cancelled), "a cancelled owner cannot start");
  await denied(mutate(create, cancelled), "a cancelled owner cannot write");
  const first = await start();
  await denied(control("cancel", first), "a started owner cannot be cancelled");
  await denied(mutate(create, first), "starting is distinct from authorizing a write");
  await expectNoCookieSuccess(await authorize(create, first));
  await expectNoCookieSuccess(await authorize(create, first));
  const wrongKey = { ...create, key: "other-key" };
  await denied(authorize(wrongKey, first), "a different tuple cannot displace the authorized one");
  const peer = await select();
  const peerPermit = await start(create, peer);
  assert.notEqual(peer.selection.generation, selected.selection.generation);
  for (const operation of [wrongKey, { ...create, id: unrelatedId }, remove(create.key, { pendingCreate: true })]) {
    await denied(mutate(operation, first), "the exact permit cannot authorize a different tuple");
  }
  await denied(mutate(create, first, { identity: peer }), "another browser's selected session cannot use this permit");
  await denied(mutate(create, peerPermit), "a permit from another browser cannot use this selected session");
  await denied(control("settle", first, peer), "another browser cannot settle this owner");
  assert.deepEqual(await fixture.readPushState(), { installations: [], receipts: [] });
  await settle(peerPermit, peer);

  await expectSubscription(await mutate(create, first), projection("active", 1));
  const created = await fixture.readPushState();
  assert.equal(created.installations.length, 1);
  assert.equal(created.receipts.length, 1);
  await restart();
  assert.deepEqual(await readSelected(browser.dispatch, selected.pair, fixture.retiredId), selected.selection);
  await expectError(await browser.prepare("sign-in", selected.cookie), 409, "push-held");
  await expectSubscription(await mutate(create, first, { identity: { ...selected, cookie: selected.pair } }), projection("active", 1));
  assert.deepEqual(await fixture.readPushState(), created, "exact replay after restart cannot add a receipt or increment version");
  await settle(first);
  await denied(mutate(create, first), "settlement also fences a receipt replay");
  assert.deepEqual(await fixture.readPushState(), created);

  const update = put("update-version", { version: 1, body: subscriptionBody("B") });
  const second = await start(update);
  await denied(control("settle", first), "a delayed result cannot settle a successor");
  await expectSubscription(await mutate(update, second), projection("active", 2));
  await expectSubscription(await read(installationId, null), projection("active", 2));
  await settle(second);

  const revoke = remove("withdraw");
  const third = await start(revoke);
  await expectNoCookieSuccess(await mutate(revoke, third));
  await expectNoCookieSuccess(await mutate(revoke, third));
  await expectSubscription(await read(), projection("inactive", 3));
  await settle(third);
  const pending = remove("withdraw-pending-create", { id: withdrawalId, pendingCreate: true });
  const fourth = await start(pending);
  await expectNoCookieSuccess(await mutate(pending, fourth));
  await expectSubscription(await read(withdrawalId), projection("inactive", 1));
  await settle(fourth);
  const retained = await fixture.readPushState();
  assert.equal(retained.installations.length, 2);
  assert.equal(retained.receipts.length, 4, "one receipt per authorized effect, including pending withdrawal");
  const lateCreate = put("late-create", { id: withdrawalId });
  const late = await start(lateCreate);
  await expectError(await mutate(lateCreate, late), 412, "subscription-version-conflict");
  await expectSubscription(await read(withdrawalId), projection("inactive", 1));
  await settle(late);
  await expectNoCookieSuccess(await logout(selected));
  const successor = await selectColdLogin(browser, fixture.retiredId, selected.candidate);
  assert.notEqual(successor.selection.generation, selected.selection.generation);
  const beforeStaleReplay = await fixture.readPushState();
  await denied(mutate(update, second, { identity: successor }), "a same-UID replacement cannot replay an old receipt");
  assert.deepEqual(await fixture.readPushState(), beforeStaleReplay);
  const successorPermit = await start(update, successor);
  const beforeRetry = await fixture.readPushState();
  const reuse = await mutate(update, successorPermit, { identity: successor });
  const conflict = new Map([[409, "idempotency-key-reused"], [412, "subscription-version-conflict"]]);
  assert.ok(conflict.has(reuse.status), "a fresh owner cannot inherit the earlier successful replay");
  await expectError(reuse, reuse.status, conflict.get(reuse.status));
  assert.deepEqual((await fixture.readPushState()).installations, beforeRetry.installations);
  await expectSubscription(await mutate({ method: "GET", id: installationId }, undefined, { identity: successor }), projection("inactive", 3));
  await settle(successorPermit, successor);
}

async function exerciseSubscriptionOutage(_t, fixture, { held }) {
  const { browser, selected, mutate, control, start, restart } = await openSubscriptionBrowser(fixture);
  const create = put("stale-put");
  const priorPut = await start(create);
  await expectSubscription(await mutate(create, priorPut), projection("active", 1));
  await expectNoCookieSuccess(await control("settle", priorPut));
  const removal = remove("stale-delete");
  const priorDelete = await start(removal);
  await expectNoCookieSuccess(await control("settle", priorDelete));
  const heldPermit = held ? await start() : undefined;
  const before = await fixture.readPushState();
  assert.equal(before.installations.length, 1);
  assert.equal(before.receipts.length, 1);

  async function checkFault() {
    assert.deepEqual(await readSelected(browser.dispatch, selected.pair, fixture.retiredId), selected.selection);
    await expectSubscription(await mutate({ method: "GET", id: installationId }), projection("active", 1));
    for (const [operation, permit] of [[create, priorPut], [removal, priorDelete]]) {
      await expectError(await mutate(operation, permit), 503, "admission-unavailable", `authority fault fences stale ${operation.method}`);
    }
    await expectError(await control("arm"), 503, "admission-unavailable");
    assert.deepEqual(await fixture.readPushState(), before, "the physical admission fault causes zero installation or receipt changes");
  }
  await fixture.interrupt(checkFault);
  // A readable ledger with a different registered authority must also fail closed.
  await fixture.replaceAuthority(checkFault);
  await restart();
  assert.deepEqual(await readSelected(browser.dispatch, selected.pair, fixture.retiredId), selected.selection);
  for (const [operation, permit] of [[create, priorPut], [removal, priorDelete]]) {
    await expectError(await mutate(operation, permit), 409, "invalid-push-permit");
  }
  if (held) {
    await expectError(await browser.prepare("sign-in", selected.cookie), 409, "push-held");
    await expectError(await control("settle", priorDelete), 409, "invalid-push-permit");
    await expectError(await browser.prepare("sign-in", selected.cookie), 409, "push-held");
    await expectNoCookieSuccess(await control("settle", heldPermit));
  }
  assert.deepEqual(await fixture.readPushState(), before);
  const currentDelete = await start(removal);
  await expectNoCookieSuccess(await mutate(removal, currentDelete));
  await expectNoCookieSuccess(await control("settle", currentDelete));
  await expectSubscription(await mutate({ method: "GET", id: installationId }), projection("inactive", 2));
  assert.equal((await fixture.readPushState()).receipts.length, 2, "fresh authorization can withdraw after recovery");
}

async function exerciseSelectedBinding(_t, fixture, { expiredCandidate, logout }) {
  const browser = await openColdBrowser(fixture, { subscriptionAdmission: true });
  let delayed;
  if (expiredCandidate) {
    const { pair, maxAge } = await issueCandidateCookie(browser);
    const lifetime = maxAge * 1000;
    assert.ok(Number.isSafeInteger(lifetime) && lifetime > 1, "the real delayed reply has an advertised expiry");
    delayed = pair;
    fixture.clock.advance(lifetime - 1);
  }

  const { selected, select, mutate, control, start, restart } = await openSubscriptionBrowser(fixture, browser);
  const peer = await select();
  const uid = fixture.retiredId;
  const selectedToken = opaqueSession(selected.pair);
  const peerToken = opaqueSession(peer.pair);
  assert.notEqual(selected.selection.generation, peer.selection.generation, "a separate browser has its own generation for the same UID");
  assert.deepEqual(await readSelected(browser.dispatch, selected.pair, uid), selected.selection);
  assert.deepEqual(await readSelected(browser.dispatch, peer.cookie, uid), peer.selection);
  const ambiguous = cookieHeader(selected.candidate, peer.candidate, selected.pair);
  await expectSignedOut(browser.dispatch, ambiguous);
  await expectColdGrantRefusal(browser, ambiguous);

  await fixture.pushService.heartbeat();
  const initial = put("selected-binding-initial");
  const initialPermit = await start(initial);
  await expectSubscription(await mutate(initial, initialPermit), projection("active", 1));
  await expectNoCookieSuccess(await control("settle", initialPermit));
  const pending = put("selected-binding-held", { id: unrelatedId });
  const heldPermit = await start(pending);
  const before = await fixture.readPushState();
  assert.equal(before.installations.length, 1);
  assert.equal(before.receipts.length, 1);
  const ledger = await expectBrowserLedger(fixture.browserStores, [1, 2, 2, 2, 2]);
  const expectHeld = async () => {
    for (const purpose of ["sign-in", "register"]) {
      await expectError(await browser.prepare(purpose, selected.cookie), 409, "push-held", `${purpose} must wait for the original owner`);
    }
  };
  await expectHeld();

  const affectedCookie = expiredCandidate ? cookieHeader(delayed, selected.pair) : selected.pair;
  const admissionStatus = expiredCandidate ? 409 : 503;
  const admissionError = expiredCandidate ? "invalid-admission-scope" : "admission-unavailable";
  const expected = { expectedAccountId: uid, expectedSessionGeneration: selected.selection.generation };
  const requestLogout = (cookie, body = expected) => browser.dispatch("/logout", { cookie, body });
  async function verifyIncident() {
    assert.equal((await fixture.service.current(selectedToken)).account?.id, uid, "the exact provider session remains live at the fault boundary");
    await expectColdGrantRefusal(browser, affectedCookie, admissionStatus, admissionError);
    const denied = await mutate(pending, heldPermit, { identity: { ...selected, cookie: affectedCookie } });
    if (expiredCandidate && denied.status === 401) {
      await expectError(denied, 401, "unauthenticated");
    } else if (expiredCandidate && denied.status === 409) {
      const error = (await denied.clone().json()).error;
      assert.ok(["invalid-push-permit", "invalid-admission-scope"].includes(error), "the write failed a strict Push or browser admission check");
      await expectError(denied, 409, error);
    } else {
      await expectError(denied, 503, "admission-unavailable");
    }
    assert.deepEqual(await fixture.readPushState(), before, "a previously authorized PUT creates neither an installation nor a receipt during the incident");

    if (logout) {
      const missingProof = await requestLogout(expiredCandidate ? delayed : undefined);
      const wrongGeneration = await requestLogout(affectedCookie, { ...expected, expectedSessionGeneration: peer.selection.generation });
      const exact = await requestLogout(affectedCookie);
      await expectNoCookieSuccess(exact);
      await expectError(missingProof, 401, "unauthenticated", "logout requires the selected credential");
      await expectError(wrongGeneration, 412, "precondition-failed", "logout requires the exact generation even for the same UID");
      assert.equal((await fixture.service.current(selectedToken)).account, null, "logout revoked the exact provider session");
      assert.equal((await fixture.service.current(peerToken)).account?.id, uid, "the other browser's same-UID provider session remains live");
    } else {
      const cookies = expiredCandidate ? [affectedCookie] : [affectedCookie, selected.cookie];
      for (const cookie of cookies) {
        assert.deepEqual(await readSelected(browser.dispatch, cookie, uid), selected.selection);
      }
    }
  }

  if (expiredCandidate) {
    await expectError(await browser.prepare("sign-in", affectedCookie), 409, "push-held", "the delayed candidate was valid immediately before expiry");
    fixture.clock.advance(2);
    await expectError(await browser.bootstrap(affectedCookie), 409, "invalid-admission-scope", "the genuine delayed candidate can no longer be confirmed");
    await verifyIncident();
  } else {
    await fixture.interruptAliasTable(verifyIncident);
  }

  await restart();
  assert.deepEqual(await fixture.browserStores.readLedger(), ledger, "the incident neither replaces nor duplicates a confirmed scope");
  if (logout) {
    for (const cookie of [affectedCookie, selected.cookie, selected.pair]) await expectSignedOut(browser.dispatch, cookie);
  } else {
    assert.deepEqual(await readSelected(browser.dispatch, selected.cookie, uid), selected.selection);
  }
  assert.deepEqual(await readSelected(browser.dispatch, peer.cookie, uid), peer.selection);
  await expectHeld();
  await expectError(await control("settle", initialPermit), 409, "invalid-push-permit", "an already settled permit cannot release this owner");
  await expectHeld();
  await expectNoCookieSuccess(await control("settle", heldPermit));
  assert.deepEqual(await fixture.readPushState(), before, "restoration and exact settlement leave Push state intact");
  const login = { action: "login", payload: credentials };
  assert.deepEqual(browser.authCalls, [login, login], "only the two explicit setup Logins dispatch credentials");
  const fresh = await selectColdLogin(browser, uid, selected.candidate);
  assert.notEqual(fresh.selection.generation, selected.selection.generation);
  await expectError(await control("start", heldPermit, fresh), 409, "invalid-push-permit", "the exact settled permit cannot restart");
  assert.deepEqual(browser.authCalls, [login, login, login], "one fresh explicit Login succeeds after exact settlement");
}

const selectedBindingHistories = [
  { name: "Current survives an alias-only outage with selected-only and confirmed cookies" },
  { name: "exact logout with only the selected cookie survives an alias-only outage", logout: true },
  { name: "Current survives a genuine delayed expired candidate", expiredCandidate: true },
  { name: "exact logout survives a genuine delayed expired candidate", expiredCandidate: true, logout: true },
];

async function exerciseDepartedBinding(_t, fixture, { cookieMaxAge, delayed, holdPush, expired }) {
  const { clock, retiredId, selectedId, browserStores } = fixture;
  const browser = await openColdBrowser(fixture, { runtime: true });
  const { pair: alias, maxAge: aliasMaxAge } = await issueCandidateCookie(browser);
  await expectNoCookieSuccess(await browser.bootstrap(alias));

  // The alias was issued long before the newer credential in the same jar.
  const lastAliasSecond = 1_000;
  const aliasDuration = aliasMaxAge * 1_000;
  assert.ok(aliasDuration > lastAliasSecond);
  clock.advance(aliasDuration - lastAliasSecond);
  const selected = await selectColdLogin(browser, retiredId, alias);
  const control = defaultPushControl(browser, selected);
  const create = generationBound(selected, put("departed-binding-original"));
  const mutate = (identity, operation, permit) => browser.inContext(() => createPushHttpHandler({
    service: fixture.pushService, requireCurrentAccount: fixture.subscriptionVerifier, requireAdmission: true,
  })(subscriptionRequest(browser.service, identity, operation, permit)));
  await fixture.pushService.heartbeat();
  const initial = await armDefault(control);
  await expectNoCookieSuccess(await control("authorize-write", { permit: initial.permit, headers: authorizationHeaders(create) }));
  await expectSubscription(await mutate(selected, create, initial.permit), projection("active", 1));
  await expectNoCookieSuccess(await control("settle", { permit: initial.permit }));
  const beforePush = await fixture.readPushState();
  assert.equal(beforePush.installations.length, 1);
  assert.equal(beforePush.receipts.length, 1);

  let owner;
  let segment;
  if (holdPush) {
    owner = await armDefault(control);
    segment = randomUUID();
    const effect = (body) => control("effect", { permit: owner.permit, body }).then(responseState);
    assert.deepEqual(await effect({ action: "begin", kind: "subscribe", segment, observation: { fingerprint: null } }), { segment });
    const { ack } = await effect({ action: "started", segment });
    assert.ok(ack);
    await expectNoCookieSuccess(await control("effect", { permit: owner.permit, body: { action: "pulse", segment, ack } }));
  }
  const original = await expectBrowserLedger(browserStores, [1, 1, 1, 1, 1]);
  clock.advance(lastAliasSecond);
  await expectError(await browser.bootstrap(selected.cookie), 409, "invalid-admission-scope", "the actual alias has expired");
  assert.deepEqual(await readSelected(browser.dispatch, selected.pair, retiredId), selected.selection);
  await expectNoCookieSuccess(await browser.dispatch("/logout", {
    cookie: selected.pair,
    body: { expectedAccountId: retiredId, expectedSessionGeneration: selected.selection.generation },
  }));
  const departed = await expectSignedOut(browser.dispatch, selected.pair);
  assert.equal(departed.headers.get(sessionStateHeader), null, "exact logout exposes ordinary guest Current");
  await expectError(await mutate({ ...selected, cookie: selected.pair }, { method: "GET", id: installationId }),
    401, "unauthenticated", "the revoked credential cannot read account-scoped Push state");
  if (delayed) clock.advance(cookieMaxAge * 1_000 - lastAliasSecond - 1_000);

  const setupCalls = [{ action: "login", payload: credentials }];
  assert.deepEqual(browser.authCalls, setupCalls);
  await expectColdGrantRefusal(browser, selected.pair);
  const slot = cookieName(selected.pair);
  const otherSlot = slot.replace(/[01]$/, (index) => index === "0" ? "1" : "0");
  assert.notEqual(slot, otherSlot);
  const wrongSlot = `${otherSlot}=${selected.pair.slice(slot.length + 1)}`;
  await expectError(await browser.bootstrap(wrongSlot), 409, "invalid-admission-scope",
    "the real departed credential in a different browser slot cannot authorize renewal");
  if (delayed) {
    await fixture.replaceAuthority(async () => {
      await expectError(await browser.bootstrap(selected.pair), 503, "admission-unavailable");
      await expectColdGrantRefusal(browser, selected.pair, 503, "admission-unavailable");
    });
  }
  assert.deepEqual(await fixture.readPushState(), beforePush);
  const renewed = await candidateCookie(browser, selected.pair);
  assert.notEqual(cookieName(renewed), cookieName(alias));
  const renewedJar = cookieHeader(renewed, selected.pair);
  if (expired) {
    // Keep the issued candidate out of the jar until after the fixed departure deadline.
    clock.advance(3_001);
    for (const stale of [selected.pair, renewedJar]) {
      await expectError(await browser.bootstrap(stale), 409, "invalid-admission-scope");
      await expectColdGrantRefusal(browser, stale);
    }
    assert.deepEqual(await browserStores.readLedger(), original);
    assert.deepEqual(await fixture.readPushState(), beforePush);
    assert.deepEqual(browser.authCalls, setupCalls);
    return;
  }
  await expectNoCookieSuccess(await browser.bootstrap(renewedJar));
  const after = await browserStores.readLedger();
  for (const index of [0, 2, 3]) assert.deepEqual(after.scopes[index], original.scopes[index], "renewal preserves the original root");
  assert.deepEqual([...new Set(after.scopes[1])], original.scopes[0]);
  if (delayed) {
    const foreign = await candidateCookie(browser);
    await expectNoCookieSuccess(await browser.bootstrap(foreign));
    const separate = await browserStores.readLedger();
    assert.equal(separate.counts[1], 2, "the foreign alias belongs to a real second root");
    const conflicting = cookieHeader(renewed, foreign, selected.pair);
    await expectError(await browser.bootstrap(conflicting), 409, "invalid-admission-scope");
    await expectColdGrantRefusal(browser, conflicting);
    assert.deepEqual(await browserStores.readLedger(), separate, "rejection cannot merge or duplicate roots");
  }
  await expectSignedOut(browser.dispatch, renewedJar);
  const guestControl = defaultPushControl(browser, { cookie: renewedJar });
  const status = (subject = guestControl) => subject("status").then(responseState);
  const effectState = (state) => ({ state, owner: owner.owner, segment, kind: "subscribe", terminal: false });
  if (holdPush) {
    const recover = () => guestControl("recover", { body: { owner: owner.owner, segment } });
    if (!delayed) {
      assert.deepEqual(await status(), effectState("held"));
      await expectError(await browser.prepare("sign-in", renewedJar), 409, "push-held");
      await expectError(await recover(), 409, "push-held");
      clock.advance(1_500);
    }
    assert.deepEqual(await status(), effectState("unknown"));
    await expectError(await browser.prepare("sign-in", renewedJar), 409, "push-held");
    await expectNoCookieSuccess(await recover());
    assert.deepEqual(await status(), effectState("paused"));
  } else {
    assert.deepEqual(await status(), { state: "idle" });
  }
  const ticket = await expectGrant(await browser.prepare("sign-in", renewedJar), "ticket");
  assert.deepEqual(browser.authCalls, setupCalls, "renewal and preparation do not dispatch credentials");
  const replacement = await selectColdLogin(browser, selectedId, renewed, { ticket, cookie: renewedJar, payload: selectedCredentials });
  assert.notEqual(replacement.selection.generation, selected.selection.generation);
  assert.equal(replacement.selection.account.emailVerified, true, "the successor can reach the account-scoped Push guard");
  assert.deepEqual(await readSelected(browser.dispatch, cookieHeader(renewed, selected.pair, replacement.pair), selectedId),
    replacement.selection, "Current selects the fresh account even if the revoked slot is still in the jar");
  assert.deepEqual(browser.authCalls, [...setupCalls, { action: "login", payload: selectedCredentials }]);
  await expectSignedOut(browser.dispatch, selected.pair);
  await expectError(await browser.bootstrap(selected.pair), 409, "invalid-admission-scope",
    "confirmed replacement retires the departed proof");
  await expectSubscription(await mutate(replacement, { method: "GET", id: installationId }), missing);
  if (holdPush) {
    const successorControl = defaultPushControl(browser, replacement);
    assert.deepEqual(await status(successorControl), effectState("paused"));
    await rejectDefaultArm(successorControl);
    await expectError(await successorControl("withdraw", {
      body: { installationId, pendingCreate: false }, headers: { "idempotency-key": "departed-binding-withdraw" },
    }), 409, "invalid-push-permit");
    await expectError(await mutate(replacement, generationBound(replacement, create), owner.permit), 409, "invalid-push-permit");
  }
  assert.deepEqual(await fixture.readPushState(), beforePush, "renewal and explicit sign-in preserve installation, consent and receipts");
}

const departedBindingHistories = [3_600, 86_400].flatMap((cookieMaxAge) => [
  { name: `renews browser binding immediately after exact logout (${cookieMaxAge}s)`, holdPush: true },
  { name: `renews browser binding near cookie expiry after exact logout (${cookieMaxAge}s)`, delayed: true },
  { name: `rejects departed browser proof after its fixed deadline (${cookieMaxAge}s)`, delayed: true, expired: true },
].map((history) => ({ ...history, cookieMaxAge })));

async function retireBeforeMutation({ fixture, mutate, operation, permit, retire }) {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const guardedMethod = operation.method === "PUT" ? "putSubscription" : "deleteSubscription";
  const handler = {
    ...fixture.pushService,
    async [guardedMethod](...args) {
      calls += 1;
      reached.resolve();
      await release.promise;
      return fixture.pushService[guardedMethod](...args);
    },
  };
  const request = mutate(operation, permit, { handler });
  try {
    await Promise.race([reached.promise, request.then((response) => {
      assert.fail(`the request returned ${response.status} before reaching the real subscription transaction`);
    })]);
    await retire();
  } finally {
    release.resolve();
    await request;
  }
  assert.equal(calls, 1, "real authenticated HTTP request reached the mutation exactly once");
  return request;
}

async function exerciseSubscriptionRace(_t, fixture, { method, writeFirst }) {
  const { browser, selected, mutate, control, start, restart, logout } = await openSubscriptionBrowser(fixture);
  const operation = method === "PUT" ? put("race-put") : remove("race-pending-delete", { pendingCreate: true });
  const permit = await start(operation);
  const before = await fixture.readPushState();
  assert.deepEqual(before, { installations: [], receipts: [] });
  const retiringBrowser = browser.withStores(await fixture.openRetirementStores());
  const retire = async () => expectNoCookieSuccess(await logout(selected, retiringBrowser));
  const race = { fixture, browser, selected, mutate, operation, permit, retire, before };
  const response = writeFirst ? await fixture.writeBeforeRetirement(race) : await retireBeforeMutation(race);
  let expected = missing;
  if (writeFirst) {
    expected = projection(method === "PUT" ? "active" : "inactive", 1);
    if (method === "PUT") await expectSubscription(response, expected);
    else await expectNoCookieSuccess(response);
    const committed = await fixture.readPushState();
    assert.equal(committed.installations.length, 1);
    assert.equal(committed.receipts.length, 1);
  } else {
    await expectError(response, 409, "invalid-push-permit", "retired generation cannot enter the subscription transaction");
    assert.deepEqual(await fixture.readPushState(), before, "retirement wins before any installation or receipt changes");
  }
  await restart();
  await expectSignedOut(browser.dispatch, selected.cookie);
  await expectError(await browser.prepare("sign-in", selected.candidate), 409, "push-held", "exact retirement preserves the started owner across restart");
  await expectError(await mutate(operation, permit), 401, "unauthenticated");
  await expectNoCookieSuccess(await control("settle", permit, { ...selected, cookie: selected.candidate }));
  const successor = await selectColdLogin(browser, fixture.retiredId, selected.candidate);
  const settled = await fixture.readPushState();
  await expectError(await mutate(operation, permit, { identity: successor }), 409, "invalid-push-permit");
  await expectSubscription(await mutate({ method: "GET", id: installationId }, undefined, { identity: successor }), expected);
  assert.deepEqual(await fixture.readPushState(), settled);
}

const subscriptionHistories = [
  { name: "rejects a missing permit on a healthy request", exercise: exerciseSubscriptionWithoutPermit },
  { name: "preserves versioned writes, withdrawal, exact replay and owner boundaries", exercise: exerciseSubscriptionLifecycle },
  ...[false, true].map((held) => ({ name: `fences stale PUT and DELETE during outage ${held ? "with a held owner" : "when idle"}`, held, exercise: exerciseSubscriptionOutage })),
  ...["PUT", "DELETE"].flatMap((method) => [false, true].map((writeFirst) => ({
    name: `${method} ${writeFirst ? "commits before retirement" : "is refused after retirement"}`,
    method, writeFirst, exercise: exerciseSubscriptionRace,
  }))),
];

async function runSqliteSubscriptionWriter({ root, databasePath, origin, nowMs, authority, selected, operation, permit, releaseBuffer }) {
  const now = () => nowMs;
  const service = createAuthService({ origin, dataDir: root, now });
  const store = createSqliteAdmissionStore({ databasePath });
  const publicationStore = createSqlitePublicationStore({ databasePath });
  const push = createPushServiceForTest({ dataDir: root, clock: now, sendPush: () => assert.fail("subscription tests must never send Push") });
  const guardedMethod = operation.method === "PUT" ? "putSubscription" : "deleteSubscription";
  const realExec = DatabaseSync.prototype.exec;
  let held = false;
  const handler = createPushHttpHandler({
    service: {
      ...push,
      async [guardedMethod](...args) {
        DatabaseSync.prototype.exec = function (sql) {
          if (sql === "COMMIT" && !held) {
            assert.equal(this.prepare("SELECT count(*) AS count FROM subscriptions").get().count, 1);
            assert.equal(this.prepare("SELECT count(*) AS count FROM receipts").get().count, 1);
            held = true;
            parentPort.postMessage({ phase: "before-commit" });
            const outcome = Atomics.wait(new Int32Array(releaseBuffer), 0, 0, 10_000);
            assert.notEqual(outcome, "timed-out", "retirement did not release the held writer");
          }
          return realExec.call(this, sql);
        };
        try { return await push[guardedMethod](...args); }
        finally { DatabaseSync.prototype.exec = realExec; }
      },
    },
  });
  try {
    const response = await withAccountProofContext(coldProofContext(service, { store, publicationStore }, authority, now, true),
      () => handler(subscriptionRequest(service, selected, operation, permit)));
    assert.ok(held, `writer returned ${response.status} without reaching its commit barrier`);
    return { status: response.status, headers: [...response.headers], body: await response.text() };
  } finally {
    push.close();
    publicationStore.close();
    store.close();
    service.close();
  }
}

async function sqliteWriteBeforeRetirement(root, databasePath, { fixture, browser, selected, operation, permit, retire, before }) {
  const releaseBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const releaseState = new Int32Array(releaseBuffer);
  const reached = Promise.withResolvers();
  function release() {
    Atomics.store(releaseState, 0, 1);
    Atomics.notify(releaseState, 0);
  }
  const worker = new Worker(__filename, { workerData: { subscriptionWrite: {
    root, databasePath, origin: browser.service.origin, nowMs: fixture.clock.now().getTime(), authority: browser.authority,
    selected, operation, permit, releaseBuffer,
  } } });
  const result = new Promise((resolve, reject) => {
    worker.on("message", (message) => {
      if (message.phase === "before-commit") reached.resolve();
      if (message.phase === "response") resolve(message.response);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`SQLite writer exited (${code}) before reporting its HTTP response`)));
  });
  const realExec = DatabaseSync.prototype.exec;
  let collision = false;
  try {
    await Promise.race([reached.promise, result.then(() => assert.fail("writer did not reach its commit barrier"))]);
    assert.deepEqual(await fixture.readPushState(), before, "a separate SQLite reader sees no uncommitted write");
    DatabaseSync.prototype.exec = function (sql) {
      const usesPushDatabase = sql === "BEGIN IMMEDIATE" && !collision
        && this.prepare("PRAGMA database_list").all().some(({ file }) => file && path.resolve(file) === databasePath);
      if (!usesPushDatabase) return realExec.call(this, sql);

      // Observe the actual retirement connection's first lock attempt, then let
      // the same request continue with a bounded busy handler after releasing the writer.
      const { timeout } = this.prepare("PRAGMA busy_timeout").get();
      try {
        realExec.call(this, "PRAGMA busy_timeout = 0");
        assert.throws(() => realExec.call(this, sql), (error) => (error.errcode & 0xff) === 5,
          "the retirement connection must encounter SQLite SQLITE_BUSY while the writer owns the lock");
        collision = true;
        realExec.call(this, "PRAGMA busy_timeout = 5000");
        release();
        return realExec.call(this, sql);
      } finally {
        realExec.call(this, `PRAGMA busy_timeout = ${timeout}`);
      }
    };
    await retire();
    assert.ok(collision, "retirement must contend on the same SQLite file before commit");
    const { status, headers, body } = await result;
    return new Response(body || null, { status, headers });
  } finally {
    DatabaseSync.prototype.exec = realExec;
    release();
    await worker.terminate();
  }
}

function sqliteSubscriptionFixture({ root, databasePath, service, clock, pushService, openBrowserStores, extraBrowserStores }) {
  pushService.heartbeat();
  return {
    readPushState() {
      const observer = new DatabaseSync(databasePath, { readOnly: true });
      try {
        return {
          installations: observer.prepare("SELECT * FROM subscriptions ORDER BY account_id, installation_id").all(),
          receipts: observer.prepare("SELECT * FROM receipts ORDER BY account_id, idem_key").all(),
        };
      } finally { observer.close(); }
    },
    async interruptAliasTable(duringOutage) {
      const offlineTable = `${browserAliasTable}_offline`;
      const fault = new DatabaseSync(databasePath);
      try {
        fault.exec(`ALTER TABLE ${browserAliasTable} RENAME TO ${offlineTable}`);
        try { await duringOutage(); }
        finally { fault.exec(`ALTER TABLE ${offlineTable} RENAME TO ${browserAliasTable}`); }
      } finally { fault.close(); }
    },
    async replaceAuthority(duringReplacement) {
      const fault = new DatabaseSync(databasePath);
      try {
        const table = browserAuthorityTable;
        const { authority_hash: previous } = fault.prepare(`SELECT authority_hash FROM ${table} WHERE origin = ?`).get(service.origin);
        const update = fault.prepare(`UPDATE ${table} SET authority_hash = ? WHERE origin = ?`);
        assert.equal(update.run(randomBytes(32).toString("hex"), service.origin).changes, 1);
        try { await duringReplacement(); }
        finally { assert.equal(update.run(previous, service.origin).changes, 1); }
      } finally { fault.close(); }
    },
    openRetirementStores: () => openBrowserStores(databasePath),
    reopenPushService() {
      const reopened = createPushServiceForTest({ dataDir: root, clock: () => clock.now().getTime(), sendPush: () => assert.fail("subscription tests must never send Push") });
      extraBrowserStores.push(reopened);
      return reopened;
    },
    writeBeforeRetirement: (race) => sqliteWriteBeforeRetirement(root, databasePath, race),
  };
}

function admissionFixtureDirectory(t) {
  const temporaryDirectory = fs.realpathSync(os.tmpdir());
  const prefix = "timetag-admission-";
  const root = fs.realpathSync(fs.mkdtempSync(path.join(temporaryDirectory, prefix)));
  assert.equal(path.dirname(root), temporaryDirectory);
  assert.ok(path.basename(root).startsWith(prefix));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  return root;
}

const credentialLookupPublicationTable = "timetag_account_publications";
const credentialLookupRootTable = "timetag_browser_admission_roots";
const credentialLookupOrigin = "https://indexed-admission.example.test";
const credentialLookupAt = Date.UTC(2026, 11, 26);
const credentialLookupExpiresAt = credentialLookupAt + 60_000;
const credentialLookupHistorySize = 20_000;
const credentialLookupEnvironment = {
  TIMETAG_PUSH_ADMISSION_MODE: "required",
  TIMETAG_AUTH_ORIGIN: credentialLookupOrigin,
  TIMETAG_PUSH_ADMISSION_AUTHORITY: Buffer.alloc(32, 7).toString("base64url"),
};

function credentialHistoryRow(index, origin = credentialLookupOrigin) {
  const digest = (field) => createHash("sha256").update(`${field}:${index}`).digest();
  const scope_key = digest("scope").toString("base64url");
  const scope_hash = createHash("sha256").update(scope_key).digest("hex");
  const slot = index % 2;
  const tokenHash = digest("token").toString("hex");
  const departed = index % 4 >= 2;
  const publication = departed
    ? { selected: null, departed: digest("generation").toString("hex"),
        bootstrapDeparture: { slot, tokenHash, expiresAt: credentialLookupExpiresAt } }
    : { selected: { id: digest("generation").toString("hex"), slot, tokenHash } };
  return { origin, scope_key, scope_hash, publication: JSON.stringify(publication), slot, tokenHash, departed };
}

async function exerciseCredentialLookupProvisioning(legacy, { provision, seed, removeIndexes, indexes, snapshot, analyze, lookup }) {
  // Model a large retained history for one origin with an unrelated origin sharing one synthetic credential.
  const history = Array.from({ length: credentialLookupHistorySize }, (_, index) => credentialHistoryRow(index));
  const targets = history.slice(-4);
  history.push(credentialHistoryRow(credentialLookupHistorySize - 1, "https://other-admission.example.test"));
  await provision();
  await seed(history);
  const before = await snapshot(targets);
  assert.equal(Number(before.count), history.length);
  assert.equal(before.publications.length, targets.length);
  if (legacy) {
    // Keep the provisioned authority, tables and rows while modeling the pre-index schema.
    await removeIndexes();
    assert.deepEqual(await indexes(), []);
    await provision();
    assert.deepEqual(await snapshot(targets), before, "upgrading the existing schema preserves published history");
  }
  await analyze();

  const misses = [];
  for (const { origin, scope_key, scope_hash, slot, tokenHash, departed } of targets) {
    const label = `${departed ? "departure" : "selected"} slot ${slot}`;
    const credentials = [null, null];
    credentials[slot] = tokenHash;
    const expected = { scopeHash: scope_hash, scope: scope_key, unbound: [] };
    const mode = departed ? { bootstrapNow: () => credentialLookupAt } : { accountOnly: true };
    const observed = await lookup(origin, credentials, mode, tokenHash);
    assert.deepEqual(observed.result, expected, `${label} resolves the exact root`);
    if (!observed.indexed) misses.push({ lookup: label, plan: observed.plan });

    const wrongSlot = [...credentials].reverse();
    assert.deepEqual((await lookup(origin, wrongSlot, mode)).result, { invalid: true }, `${label} rejects the other slot`);
    if (departed) {
      assert.deepEqual((await lookup(origin, credentials, { accountOnly: true })).result, { invalid: true },
        "departure is bootstrap-only");
      assert.deepEqual((await lookup(origin, credentials, { bootstrapNow: () => credentialLookupExpiresAt })).result,
        { invalid: true }, "departure expires at the exact deadline");
    }
  }
  const firstIndexes = await indexes();
  await provision();
  assert.deepEqual(await indexes(), firstIndexes, "repeated provisioning keeps the same indexes");
  assert.deepEqual(await snapshot(targets), before, "repeated provisioning preserves the published history");
  assert.deepEqual(misses, [], `actual browser credential lookups must use indexed equality for a credential among ${history.length} publications`);
}

function sqliteFullCredentialSeek(detail, indexDefinition) {
  // SQLite labels every expression key <expr>; the index definition identifies those keys.
  const seek = /^SEARCH \S+ USING (?:COVERING )?INDEX (\w+) \(origin=\? AND <expr>=\? AND <expr>=\?\)$/.exec(detail);
  if (!seek) return undefined;
  const sql = indexDefinition.get(credentialLookupPublicationTable, seek[1])?.sql ?? "";
  return ["selected", "bootstrapDeparture"].find((field) => {
    const expression = (key) => String.raw`\(?\s*json_extract\s*\(\s*publication\s*,\s*'\$\.${field}\.${key}'\s*\)\s*\)?`;
    return new RegExp(String.raw`\(\s*origin\s*,\s*${expression("slot")}\s*,\s*${expression("tokenHash")}\s*\)$`, "i").test(sql);
  });
}

async function sqliteCredentialLookup(t, legacy) {
  const directory = admissionFixtureDirectory(t);
  const databasePath = path.join(directory, "timetag-push.sqlite");
  const environment = { ...credentialLookupEnvironment, TIMETAG_PUSH_DATA_DIR: directory };
  const db = new DatabaseSync(databasePath);
  let stores;
  const indexes = () => db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = ? AND type = 'index' AND sql IS NOT NULL ORDER BY name")
    .all(credentialLookupPublicationTable).map(({ name }) => name);
  try {
    stores = createSqlitePublicationStore({ databasePath });
    const indexDefinition = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND name = ? AND type = 'index'");
    const fixture = {
      provision: () => provisionBrowserAdmissionFromEnvironment({ environment }),
      seed(history) {
        const insertRoot = db.prepare(`INSERT INTO ${credentialLookupRootTable} (origin, scope_hash, scope_key) VALUES (?, ?, ?)`);
        const insertPublication = db.prepare(`INSERT INTO ${credentialLookupPublicationTable} (origin, scope_hash, publication) VALUES (?, ?, ?)`);
        db.exec("BEGIN");
        for (const { origin, scope_hash, scope_key, publication } of history) {
          insertRoot.run(origin, scope_hash, scope_key);
          insertPublication.run(origin, scope_hash, publication);
        }
        db.exec("COMMIT");
      },
      removeIndexes() {
        for (const name of indexes()) db.exec(`DROP INDEX "${name.replaceAll('"', '""')}"`);
      },
      indexes,
      snapshot(targets) {
        const { count } = db.prepare(`SELECT count(*) AS count FROM ${credentialLookupPublicationTable}`).get();
        const read = db.prepare(`SELECT scope_key, publication FROM ${credentialLookupPublicationTable}
          JOIN ${credentialLookupRootTable} USING (origin, scope_hash) WHERE origin = ? AND scope_hash = ?`);
        return { count, publications: targets.map(({ origin, scope_hash }) => read.get(origin, scope_hash)) };
      },
      analyze: () => db.exec(`ANALYZE ${credentialLookupPublicationTable}; ANALYZE ${credentialLookupRootTable}`),
      lookup(origin, credentials, mode, observeToken) {
        const presented = { candidates: [], hasCredential: true, credentials };
        if (!observeToken) return { result: stores.readBrowserScope({ origin }, presented, mode) };

        const queries = [];
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function (sql) {
          const statement = prepare.call(this, sql);
          const all = statement.all;
          statement.all = function (...params) {
            if (params.includes(observeToken)) queries.push({ sql, params });
            return all.apply(this, params);
          };
          return statement;
        };
        let result;
        try { result = stores.readBrowserScope({ origin }, presented, mode); }
        finally { DatabaseSync.prototype.prepare = prepare; }
        assert.ok(queries.length, "observed the bound credential on the actual SQLite lookup");
        const plan = queries.flatMap(({ sql, params }) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params).map(({ detail }) => detail));
        const publicationAccesses = plan.filter((detail) => /^(?:SEARCH|SCAN) /.test(detail) &&
          !/^(?:SEARCH|SCAN) (?:r|timetag_browser_admission_roots)\b/.test(detail));
        const expectedFields = mode.bootstrapNow ? ["selected", "bootstrapDeparture"] : ["selected"];
        const fields = publicationAccesses.map((detail) => sqliteFullCredentialSeek(detail, indexDefinition));
        const indexed = fields.length === expectedFields.length && expectedFields.every((field) => fields.includes(field));
        return { result, indexed, plan };
      },
    };
    await exerciseCredentialLookupProvisioning(legacy, fixture);

    if (!legacy) {
      // Keep the selected seek and the departure index name, but make the departure hash a residual filter.
      const index = "timetag_account_publications_departed_credential";
      db.exec(`DROP INDEX ${index};
        CREATE INDEX ${index} ON ${credentialLookupPublicationTable} (origin, json_extract(publication, '$.bootstrapDeparture.slot'))`);
      fixture.analyze();
      const { origin, scope_key, scope_hash, slot, tokenHash } = credentialHistoryRow(credentialLookupHistorySize - 1);
      const credentials = [null, null];
      credentials[slot] = tokenHash;
      const { result, indexed, plan } = fixture.lookup(origin, credentials, { bootstrapNow: () => credentialLookupAt }, tokenHash);
      assert.deepEqual(result, { scopeHash: scope_hash, scope: scope_key, unbound: [] }, "slot-only seek still resolves the exact root");
      assert.match(plan.join("\n"), new RegExp(String.raw`^SEARCH \S+ USING INDEX ${index} \(origin=\? AND <expr>=\?\)$`, "m"));
      assert.equal(indexed, false, `every publication seek must constrain the credential hash: ${plan.join(" | ")}`);
    }
  } finally {
    try { stores?.close(); }
    finally { db.close(); }
  }
}

async function registerLocalFixtureAccount(service, payload) {
  assert.deepEqual(await service.register(payload), { state: "verification-required" });
  const { accountId, payload: verification } = verificationPayload(service, payload.email);
  assert.equal(service.verify(verification).state, "verified");
  return accountId;
}

async function createLocalDepartedBindingProvider(t, origin, now) {
  const service = createAuthService({ origin, dataDir: admissionFixtureDirectory(t), now });
  try {
    return {
      service,
      retiredId: await registerLocalFixtureAccount(service, credentials),
      selectedId: await registerLocalFixtureAccount(service, selectedCredentials),
    };
  } catch (error) {
    service.close();
    throw error;
  }
}

function createManagedDepartedBindingProvider(origin, now) {
  const projectId = "demo-timetag-auth";
  const users = [credentials, selectedCredentials].map(({ email }, index) => ({
    localId: `departed-binding-fixture-${index}`, email, emailVerified: true,
  }));
  const tokens = new Map();
  const service = createFirebaseDevAuthService({
    origin, projectId, webApiKey: "synthetic-admission-key", emulatorOrigin: "http://127.0.0.1:3172", now,
    async fetchImpl(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, "http://127.0.0.1:3172");
      assert.equal(init.method, "POST");
      const payload = JSON.parse(init.body);
      if (url.pathname.endsWith("/accounts:lookup")) {
        assert.ok(tokens.has(payload.idToken));
        return Response.json({ users: [tokens.get(payload.idToken)] });
      }
      assert.ok(url.pathname.endsWith("/accounts:signInWithPassword"));
      assert.equal(payload.password, credentials.password);
      const user = users.find(({ email }) => email === payload.email);
      assert.ok(user, "the synthetic provider only serves fixture identities");
      const nowSeconds = Math.floor(now() / 1_000);
      const claims = { aud: projectId, iss: `https://securetoken.google.com/${projectId}`, sub: user.localId,
        user_id: user.localId, auth_time: nowSeconds, exp: nowSeconds + 3_600 };
      const idToken = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.synthetic`;
      tokens.set(idToken, user);
      return Response.json({ idToken, localId: user.localId });
    },
  });
  return { service, retiredId: users[0].localId, selectedId: users[1].localId };
}

async function sqliteHistory(t, history, exercisePublication) {
  const root = admissionFixtureDirectory(t);
  const clock = createDeterministicClock();
  const now = () => clock.now().getTime();
  const origin = "http://127.0.0.1:3169";
  const managed = history?.cookieMaxAge === 3_600 ? createManagedDepartedBindingProvider(origin, now) : null;
  const service = managed?.service ?? createAuthService({ origin, dataDir: root, now });
  const databasePath = path.join(root, "timetag-push.sqlite");
  const store = createSqliteAdmissionStore({ databasePath });
  let secondStore;
  let publicationStore;
  let secondPublicationStore;
  let pushService;
  const extraBrowserStores = [];
  const browserFixture = (fixtureDatabase, browserStore, browserPublication) => ({
    store: browserStore,
    publicationStore: browserPublication,
    async readLedger() {
      const observer = new DatabaseSync(fixtureDatabase, { readOnly: true });
      try {
        return await browserLedger((table, column) =>
          observer.prepare(`SELECT ${column} FROM ${table} WHERE origin = ?`).all(service.origin));
      } finally {
        observer.close();
      }
    },
  });
  async function openBrowserStores(fixtureDatabase) {
    const browserStore = createSqliteAdmissionStore({ databasePath: fixtureDatabase });
    extraBrowserStores.push(browserStore);
    const browserPublication = createSqlitePublicationStore({ databasePath: fixtureDatabase });
    extraBrowserStores.push(browserPublication);
    await browserStore.initialize();
    await browserPublication.initialize();
    return browserFixture(fixtureDatabase, browserStore, browserPublication);
  }
  try {
    await store.initialize();
    const retiredId = managed?.retiredId ?? await registerLocalFixtureAccount(service, credentials);

    const fixture = {
      service, store, clock,
      async interrupt(duringOutage) {
        const fault = new DatabaseSync(databasePath);
        const offlineTable = `${ADMISSION_SCOPE_TABLE}_offline`;
        try {
          fault.exec(`ALTER TABLE ${ADMISSION_SCOPE_TABLE} RENAME TO ${offlineTable}`);
          try { await duringOutage(); }
          finally { fault.exec(`ALTER TABLE ${offlineTable} RENAME TO ${ADMISSION_SCOPE_TABLE}`); }
        } finally { fault.close(); }
      },
      async recover() {
        secondStore = createSqliteAdmissionStore({ databasePath });
        await secondStore.initialize();
        return secondStore;
      },
    };
    if (!exercisePublication) {
      await exerciseOutage(t, fixture, history);
      return;
    }
    const selectedId = managed?.selectedId ?? await registerLocalFixtureAccount(service, selectedCredentials);
    publicationStore = createSqlitePublicationStore({ databasePath });
    await publicationStore.initialize();
    pushService = createPushServiceForTest({
      dataDir: root, clock: () => clock.now().getTime(),
      sendPush: () => assert.fail("publication tests must never send Push"),
    });
    await exercisePublication(t, {
      ...fixture, publicationStore, pushService, retiredId, selectedId, sessionTtlMs: SESSION_TTL_MS,
      ...(history?.subscriptionAdmission ? sqliteSubscriptionFixture({ root, databasePath, service, clock, pushService, openBrowserStores, extraBrowserStores }) : {}),
      browserStores: browserFixture(databasePath, store, publicationStore),
      reopenBrowserStores: () => openBrowserStores(databasePath),
      replaceBrowserStores: () => openBrowserStores(path.join(root, "replacement.sqlite")),
      async reconnectPublication() {
        const admission = await fixture.recover();
        secondPublicationStore = createSqlitePublicationStore({ databasePath });
        await secondPublicationStore.initialize();
        return { admission, publication: secondPublicationStore };
      },
      verifyAccount: (dispatch, cookies) => exerciseLocalVerify(dispatch, service, cookies),
    }, history);
  } finally {
    pushService?.close();
    for (const browserStore of extraBrowserStores) browserStore.close();
    secondPublicationStore?.close();
    publicationStore?.close();
    secondStore?.close();
    store.close();
    service.close();
  }
}

const defaultModeKey = "TIMETAG_PUSH_ADMISSION_MODE";
const authorityKey = "TIMETAG_PUSH_ADMISSION_AUTHORITY";
const modeHeader = "x-timetag-push-admission";
const registrationHeader = "x-timetag-registration-mode";
const defaultOrigin = "http://127.0.0.1:3171";
const defaultAccountId = "default-admission-fixture-a";
const additionalAccount = { ...credentials, email: "new-default-admission@example.test", name: "New fixture" };

function observeDefaultPushRuntime(initialization) {
  const runtime = require("../../push/runtime.cjs");
  const open = runtime.createPushRuntimeFromEnvironment;
  const handlerPath = require.resolve("../../push/http.cjs");
  const previousHandler = require.cache[handlerPath];
  // The HTTP module captures the runtime factory at load. Observe entry and
  // delegate to the real factory, even when configuration would reject it.
  runtime.createPushRuntimeFromEnvironment = (...args) => {
    initialization.push("open");
    return open(...args);
  };
  try {
    delete require.cache[handlerPath];
    return require(handlerPath);
  } finally {
    runtime.createPushRuntimeFromEnvironment = open;
    require.cache[handlerPath] = previousHandler;
  }
}

function useDefaultEnvironment(t, { provider = "firebase-dev", databaseUrl, pool } = {}) {
  const temporaryDirectory = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(temporaryDirectory, "timetag-admission-default-")));
  assert.equal(path.dirname(root), temporaryDirectory);
  assert.ok(path.basename(root).startsWith("timetag-admission-default-"));
  const priorEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(TIMETAG_(?:AUTH|PROFILE|PUSH|FIREBASE)_|TIMETAG_SYNC_DATABASE_URL$|FIREBASE_AUTH_EMULATOR_HOST$)/.test(key)));
  const environment = {
    TIMETAG_AUTH_PROVIDER: provider,
    TIMETAG_AUTH_ORIGIN: defaultOrigin,
    TIMETAG_AUTH_DATA_DIR: root,
    ...(databaseUrl ? { TIMETAG_SYNC_DATABASE_URL: databaseUrl } : {}),
    ...(provider === "firebase-dev" ? {
      TIMETAG_FIREBASE_PROJECT_ID: "demo-timetag-auth",
      TIMETAG_FIREBASE_WEB_API_KEY: "synthetic-fixture-web-key",
      FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:3172",
    } : {}),
  };
  const baselineKeys = new Set([...Object.keys(priorEnvironment), ...Object.keys(environment),
    defaultModeKey, authorityKey, "TIMETAG_PUSH_DATA_DIR", "TIMETAG_PUSH_VAPID_SUBJECT",
    "TIMETAG_PUSH_VAPID_PUBLIC_KEY", "TIMETAG_PUSH_VAPID_PRIVATE_KEY"]);
  for (const key of baselineKeys) delete process.env[key];
  Object.assign(process.env, environment);

  const clock = createDeterministicClock();
  const calls = [];
  const unexpected = [];
  const users = new Map([[credentials.email, { localId: defaultAccountId, email: credentials.email, emailVerified: true }]]);
  const tokens = new Map();
  const tokenFor = (user) => {
    const authTime = Math.floor(clock.now().getTime() / 1000);
    const claims = {
      aud: "demo-timetag-auth", iss: "https://securetoken.google.com/demo-timetag-auth",
      sub: user.localId, user_id: user.localId, exp: authTime + 3600, auth_time: authTime,
    };
    const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.synthetic`;
    tokens.set(token, user);
    return token;
  };
  const originalNow = Date.now;
  const originalFetch = globalThis.fetch;
  const webPush = require("web-push");
  const originalSend = webPush.sendNotification;
  const initialization = [];
  const { closeCachedPushRuntime, handlePushRequest } = observeDefaultPushRuntime(initialization);
  t.after(async () => {
    try {
      await closeCachedPushRuntime();
      await closeCachedAuthService();
      assert.deepEqual(unexpected, [], "no unexpected provider request or Push send reached the fixture");
    } finally {
      for (const key of baselineKeys) delete process.env[key];
      Object.assign(process.env, priorEnvironment);
      Date.now = originalNow;
      globalThis.fetch = originalFetch;
      webPush.sendNotification = originalSend;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  Date.now = () => clock.now().getTime();
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const operation = url.pathname.split("/").at(-1);
    const permitted = ["accounts:signInWithPassword", "accounts:signUp", "accounts:lookup", "accounts:sendOobCode"];
    if (url.origin !== "http://127.0.0.1:3172" || init?.method !== "POST" || !permitted.includes(operation)) {
      unexpected.push(operation);
      throw new Error("unexpected fetch at synthetic provider boundary");
    }
    const payload = JSON.parse(init.body);
    calls.push({ operation, payload });
    if (operation === "accounts:lookup") {
      const user = tokens.get(payload.idToken);
      return Response.json({ users: user ? [user] : [] });
    }
    if (operation === "accounts:sendOobCode") {
      assert.equal(payload.requestType, "VERIFY_EMAIL");
      assert.ok(tokens.has(payload.idToken));
      return Response.json({});
    }
    const user = users.get(payload.email);
    if (operation === "accounts:signUp" && user) return Response.json({ error: { message: "EMAIL_EXISTS" } }, { status: 400 });
    if (operation === "accounts:signInWithPassword" && (!user || payload.password !== credentials.password)) {
      return Response.json({ error: { message: "INVALID_LOGIN_CREDENTIALS" } }, { status: 400 });
    }
    const selected = user ?? { localId: "default-admission-fixture-new", email: payload.email, emailVerified: false };
    users.set(payload.email, selected);
    return Response.json({ idToken: tokenFor(selected), localId: selected.localId });
  };
  webPush.sendNotification = () => {
    unexpected.push("web-push.sendNotification");
    throw new Error("contract fixtures must never send Push");
  };

  const service = { origin: defaultOrigin, provider };
  const databasePath = path.join(root, "timetag-push.sqlite");
  const dispatch = (action, options) => handleAccountRequest(accountRequest(service, action, options));
  const push = (selected, operation, permit) => handlePushRequest(subscriptionRequest(service, selected, operation, permit));
  const sendSubscriptionRequest = (request) => handlePushRequest(request);
  const pushConfig = (cookie) => handlePushRequest(accountRequest(service, "/push/config", { cookie, method: "GET" }));
  const bootstrap = (cookie) => dispatch("/admission/bootstrap", { cookie });
  const prepare = (purpose, cookie) => dispatch(`/admission/${purpose}`, { cookie });
  const submit = (action, cookie, ticket, payload = action === "login" ? credentials : additionalAccount) =>
    dispatch(`/${action}`, { cookie, body: payload, headers: ticket ? { "x-timetag-admission-ticket": ticket } : {} });
  const bindDatabase = () => {
    process.env[defaultModeKey] = "required";
    process.env[authorityKey] = Buffer.alloc(32, 41).toString("base64url");
    if (!databaseUrl) process.env.TIMETAG_PUSH_DATA_DIR = root;
  };
  const provision = (overrides = {}) =>
    provisionBrowserAdmissionFromEnvironment({ environment: { ...process.env, ...overrides }, pool });
  const bindVapid = () => {
    const key = createECDH("prime256v1");
    key.generateKeys();
    const publicKey = key.getPublicKey().toString("base64url");
    const privateKey = key.getPrivateKey();
    Object.assign(process.env, {
      TIMETAG_PUSH_VAPID_SUBJECT: "mailto:admission-fixture@example.test",
      TIMETAG_PUSH_VAPID_PUBLIC_KEY: publicKey,
      TIMETAG_PUSH_VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32 - privateKey.length), privateKey]).toString("base64url"),
    });
    return publicKey;
  };
  return {
    root, databasePath, service, clock, calls, initialization, dispatch, push, pushConfig, sendSubscriptionRequest,
    bootstrap, prepare, submit, bindDatabase, provision, bindVapid,
  };
}

function observedCredentialCalls(fixture) {
  return fixture.calls
    .filter(({ operation }) => ["accounts:signInWithPassword", "accounts:signUp", "accounts:sendOobCode"].includes(operation))
    .map(({ operation, payload }) => [operation, payload.email ?? payload.requestType]);
}

async function confirmDefaultScope(fixture) {
  const cookie = await candidateCookie(fixture);
  const confirmed = await fixture.bootstrap(cookie);
  assert.equal(confirmed.headers.get(modeHeader), "required");
  assert.equal(confirmed.headers.get(registrationHeader), fixture.service.provider === "local" ? "local" : "managed");
  await expectNoCookieSuccess(confirmed);
  await expectNoCookieSuccess(await fixture.bootstrap(cookie));
  return cookie;
}

async function selectDefaultAccount(fixture, scope, { identity = scope, purpose = "sign-in", expectedId = defaultAccountId } = {}) {
  const reservation = await fixture.prepare(purpose, identity);
  assert.equal(reservation.headers.get("cache-control"), "no-store");
  const ticket = await expectGrant(reservation, "ticket");
  const response = await fixture.submit(purpose === "sign-in" ? "login" : "register", identity, ticket);
  assert.equal(response.status, purpose === "sign-in" ? 204 : 201);
  if (purpose === "register") assert.deepEqual(await response.json(), { state: "verification-requested" });
  const cookie = cookieHeader(identity, publicationCookie(response, fixture.service));
  const selection = await readSelected(fixture.dispatch, cookie, expectedId);
  assert.equal(selection.generation, response.headers.get(generationHeader), "Current confirms this exact issued generation");
  return { cookie, selection };
}

async function expectUnconfiguredDefault(fixture, cookie) {
  const response = await fixture.dispatch("/current", { ...currentOptions, cookie });
  assert.notEqual(response.headers.get(modeHeader), "disabled", "unknown or conflicting mode is not advertised as disabled");
  const bootstrap = await fixture.bootstrap(cookie);
  assert.notEqual(bootstrap.headers.get(modeHeader), "disabled");
  await expectError(bootstrap, 503, "admission-unavailable");
  const before = observedCredentialCalls(fixture);
  for (const action of ["login", "register"]) {
    await expectError(await fixture.submit(action, cookie), 503, "admission-unavailable");
  }
  assert.deepEqual(observedCredentialCalls(fixture), before, "Login and managed Register never reach the provider");
}

async function expectDefaultPushUnavailable(fixture, selected, { beforeRuntime = true } = {}) {
  const before = fixture.initialization.length;
  const response = await fixture.push(selected, put("inadmissible-put"));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
  if (beforeRuntime) assert.equal(fixture.initialization.length, before, "default Push refuses access before entering runtime initialization");
}

const guestDefault = { selection: { account: { id: defaultAccountId } } };

function sqliteDefaultPushState(databasePath) {
  const observer = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return {
      installations: observer.prepare("SELECT * FROM subscriptions ORDER BY account_id, installation_id").all(),
      receipts: observer.prepare("SELECT * FROM receipts ORDER BY account_id, idem_key").all(),
    };
  } finally {
    observer.close();
  }
}

async function exerciseDisabledPushConflict(t, conflict) {
  const fixture = useDefaultEnvironment(t);
  const { databasePath, dispatch, initialization, provision, submit } = fixture;
  let selected = guestDefault;
  if (conflict === "protected credential") {
    fixture.bindDatabase();
    await provision();
    const scope = await confirmDefaultScope(fixture);
    const protectedAccount = await selectDefaultAccount(fixture, scope);
    selected = { ...protectedAccount, cookie: protectedAccount.cookie.split("; ").at(-1) };
    assert.match(selected.cookie, /^timetag_session_/);
    delete process.env[authorityKey];
    delete process.env.TIMETAG_PUSH_DATA_DIR;
  } else {
    process.env.TIMETAG_PUSH_DATA_DIR = fixture.root;
    fixture.bindVapid();
  }
  process.env[defaultModeKey] = "disabled";
  const readDatabase = () => fs.existsSync(databasePath) ? fs.readFileSync(databasePath) : null;
  const before = readDatabase();
  assert.equal(before !== null, conflict === "protected credential");
  const providerBefore = observedCredentialCalls(fixture);
  await expectUnconfiguredDefault(fixture, selected.cookie);
  await expectDefaultPushUnavailable(fixture, selected);
  assert.deepEqual(initialization, []);
  assert.deepEqual(readDatabase(), before, "denial left the disposable Push database unchanged");
  assert.deepEqual(observedCredentialCalls(fixture), providerBefore);

  if (conflict === "configured Push binding") {
    delete process.env.TIMETAG_PUSH_DATA_DIR;
    for (const name of ["SUBJECT", "PUBLIC_KEY", "PRIVATE_KEY"]) delete process.env[`TIMETAG_PUSH_VAPID_${name}`];
    const current = await dispatch("/current", currentOptions);
    assert.equal(current.status, 200);
    assert.equal(current.headers.get(modeHeader), "disabled", "removing only the binding restores the isolated-mode control");
    await current.json();
    const response = await submit("login");
    assert.equal(response.status, 204);
    assert.ok(response.headers.get("set-cookie"));
    assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]]);
  }
}

async function exerciseDefaultProvisioning(t, options) {
  const fixture = useDefaultEnvironment(t, options);
  const { databasePath, dispatch, clock, prepare, provision, submit } = fixture;
  fixture.bindDatabase();
  const current = await dispatch("/current", currentOptions);
  assert.equal(current.status, 200);
  assert.equal(current.headers.get(modeHeader), "required");
  assert.equal(current.headers.get(registrationHeader), "managed");
  assert.equal((await current.json()).account, null);
  await expectUnconfiguredDefault(fixture);
  await expectDefaultPushUnavailable(fixture, guestDefault, { beforeRuntime: false });
  await options?.expectUnprovisioned();
  if (!options) assert.equal(fs.existsSync(databasePath), false, "request startup cannot initialize a missing database");
  const initializationsBeforeProvisioning = fixture.initialization.length;

  await assert.rejects(provision({ [defaultModeKey]: "disabled" }));
  await assert.rejects(provision({ [authorityKey]: "" }));
  await provision();
  await options?.afterProvision();
  assert.equal(fixture.initialization.length, initializationsBeforeProvisioning, "provisioning does not create a Push runtime");
  const scope = await confirmDefaultScope(fixture);
  await expectError(await submit("login", scope), 409, "invalid-admission-ticket");
  const loginTicket = await expectGrant(await prepare("sign-in", scope), "ticket");
  await expectError(await submit("register", scope, loginTicket), 409, "invalid-admission-ticket", "the ticket has one purpose");
  assert.deepEqual(observedCredentialCalls(fixture), []);
  const login = await submit("login", scope, loginTicket);
  assert.equal(login.status, 204);
  const firstCookie = cookieHeader(scope, publicationCookie(login, fixture.service));
  const first = await readSelected(dispatch, firstCookie, defaultAccountId);
  assert.equal(first.generation, login.headers.get(generationHeader));
  assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]]);

  const second = await selectDefaultAccount(fixture, scope, { identity: firstCookie });
  assert.notEqual(second.selection.generation, first.generation, "same UID reauthentication changes only the selected generation");
  await expectSignedOut(dispatch, firstCookie, { lost: true });
  const logout = (identity, generation) => dispatch("/logout", {
    cookie: identity, body: { expectedAccountId: defaultAccountId, expectedSessionGeneration: generation },
  });
  await expectError(await logout(second.cookie, first.generation), 412, "precondition-failed");
  assert.equal((await readSelected(dispatch, second.cookie, defaultAccountId)).generation, second.selection.generation);

  const selectedTicket = await expectGrant(await prepare("sign-in", second.cookie), "ticket");
  await expectNoCookieSuccess(await logout(second.cookie, second.selection.generation));
  await expectSignedOut(dispatch, second.cookie);
  await expectError(await submit("login", second.cookie, selectedTicket), 409, "invalid-admission-ticket",
    "a still-live ticket cannot cross the exact selected generation it was issued against");
  assert.deepEqual(observedCredentialCalls(fixture), [
    ["accounts:signInWithPassword", credentials.email], ["accounts:signInWithPassword", credentials.email],
  ]);

  clock.advance(2_501);
  const registered = await selectDefaultAccount(fixture, scope, { purpose: "register", expectedId: "default-admission-fixture-new" });
  assert.equal(registered.selection.account.emailVerified, false);
  const duplicateTicket = await expectGrant(await prepare("register", registered.cookie), "ticket");
  const duplicate = await submit("register", registered.cookie, duplicateTicket);
  assert.equal(duplicate.status, 202);
  assert.deepEqual(await duplicate.json(), { state: "accepted" });
  assert.equal(duplicate.headers.get("set-cookie"), null);
  assert.deepEqual(observedCredentialCalls(fixture), [
    ["accounts:signInWithPassword", credentials.email], ["accounts:signInWithPassword", credentials.email],
    ["accounts:signUp", additionalAccount.email], ["accounts:sendOobCode", "VERIFY_EMAIL"], ["accounts:signUp", additionalAccount.email],
  ]);
  assert.equal((await readSelected(dispatch, registered.cookie, registered.selection.account.id)).generation, registered.selection.generation);
  assert.equal(fixture.initialization.length, initializationsBeforeProvisioning,
    "account admission and publication are healthy without worker or VAPID");
}

async function exerciseDefaultAuthorityFault(t, fault) {
  const fixture = useDefaultEnvironment(t);
  fixture.bindDatabase();
  await fixture.provision();
  const scope = await confirmDefaultScope(fixture);
  const selected = await selectDefaultAccount(fixture, scope);
  const observer = new DatabaseSync(fixture.databasePath);
  const authority = process.env[authorityKey];
  const before = observer.prepare(`SELECT * FROM ${browserAuthorityTable}`).all();
  assert.equal(before.length, 1);
  if (fault === "missing setting") delete process.env[authorityKey];
  if (fault === "mismatched setting") process.env[authorityKey] = Buffer.alloc(32, 42).toString("base64url");
  const offline = `${browserAuthorityTable}_offline`;
  try {
    if (fault === "lost persisted authority") observer.exec(`ALTER TABLE ${browserAuthorityTable} RENAME TO ${offline}`);
    const current = await fixture.dispatch("/current", { ...currentOptions, cookie: selected.cookie });
    assert.equal(current.headers.get(modeHeader), "required");
    await current.text();
    await expectUnconfiguredDefault(fixture, selected.cookie);
    await expectDefaultPushUnavailable(fixture, selected, { beforeRuntime: false });
    const exists = observer.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = ?").get(browserAuthorityTable).count;
    if (fault === "lost persisted authority") assert.equal(exists, 0, "requests cannot recreate the missing authority table");
    else assert.deepEqual(observer.prepare(`SELECT * FROM ${browserAuthorityTable}`).all(), before, "requests cannot change the provisioned authority");
  } finally {
    if (fault === "lost persisted authority") observer.exec(`ALTER TABLE ${offline} RENAME TO ${browserAuthorityTable}`);
    observer.close();
    process.env[authorityKey] = authority;
  }
  const restored = await readSelected(fixture.dispatch, selected.cookie, defaultAccountId);
  assert.equal(restored.generation, selected.selection.generation);
  const fresh = await selectDefaultAccount(fixture, scope, { identity: selected.cookie });
  assert.notEqual(fresh.selection.generation, restored.generation);
}

function defaultPushControl(fixture, selected) {
  return (action, { permit, body, headers, identity = selected } = {}) =>
    fixture.dispatch(`/admission/push/${action}`, {
      cookie: identity.cookie,
      body,
      headers: {
        ...(identity.selection?.generation ? { [generationHeader]: identity.selection.generation } : {}),
        ...permitHeaders(permit), ...headers,
      },
    });
}

async function responseState(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  return response.json();
}

function authorizationHeaders({ method, id, key, pendingCreate }) {
  return {
    "x-timetag-push-method": method, "x-timetag-push-installation": id, "idempotency-key": key,
    ...(pendingCreate ? { "x-timetag-pending-create": "1" } : {}),
  };
}

function generationBound(selected, operation) {
  return { ...operation, generation: selected.selection.generation };
}

async function openDefaultPushHistory(t, options) {
  const fixture = useDefaultEnvironment(t, options);
  fixture.bindDatabase();
  await fixture.provision();
  const scope = await confirmDefaultScope(fixture);
  const selected = await selectDefaultAccount(fixture, scope);
  const publicKey = fixture.bindVapid();
  const read = { method: "GET", id: installationId };
  await expectSubscription(await fixture.push(selected, read), missing);
  assert.ok(fixture.initialization.length > 0, "the valid control actually initialized the default Push runtime");
  const readState = options?.readPushState ?? (() => sqliteDefaultPushState(fixture.databasePath));
  const config = () => fixture.pushConfig(selected.cookie);
  assert.equal((await config()).status, 503, "no worker process has marked this fixture ready");
  if (options) {
    await options.heartbeat(fixture.clock.now());
  } else {
    const heartbeat = new DatabaseSync(fixture.databasePath);
    try {
      heartbeat.prepare("INSERT INTO worker_state VALUES (?, ?)").run("push", fixture.clock.now().getTime());
    } finally {
      heartbeat.close();
    }
  }
  const ready = await config();
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { applicationServerKey: publicKey });
  assert.deepEqual(await readState(), { installations: [], receipts: [] });
  return { fixture, scope, selected, control: defaultPushControl(fixture, selected), readState, read };
}

async function armDefault(control, purpose = "enable") {
  const { permit, owner } = await responseState(await control("arm", { headers: { "x-timetag-push-purpose": purpose } }));
  assert.equal(typeof owner, "string");
  assert.ok(owner);
  assert.equal(typeof permit, "string");
  assert.ok(permit);
  return { permit, owner };
}

async function rejectDefaultArm(control) {
  const response = await control("arm", { headers: { "x-timetag-push-purpose": "enable" } });
  assert.equal(response.status, 409);
  const denied = await response.json();
  assert.equal(typeof denied.error, "string");
  assert.ok(!Object.hasOwn(denied, "permit"));
  assert.equal(response.headers.get("set-cookie"), null);
}

async function exerciseDefaultBeginReplay(t, options) {
  const { control } = await openDefaultPushHistory(t, options);
  const { permit, owner } = await armDefault(control);
  const segment = randomUUID();
  const begin = { action: "begin", kind: "subscribe", segment, observation: { fingerprint: null } };
  assert.deepEqual(await responseState(await control("effect", { permit, body: begin })), { segment });
  const repeated = await control("effect", { permit, body: begin });
  const competing = await control("effect", { permit, body: { ...begin, segment: randomUUID() } });
  assert.equal(competing.status, 409, "a repeated request has not opened room for another segment");
  const status = await responseState(await control("status"));
  assert.equal(status.state, "indeterminate");
  assert.equal(status.owner, owner);
  assert.equal(status.segment, segment);
  await expectNoCookieSuccess(await control("effect", { permit, body: { action: "cancel", segment } }));
  await expectNoCookieSuccess(await control("settle", { permit }));
  assert.deepEqual(await responseState(repeated), { segment }, "resending begin identifies only the existing grant");
}

async function exerciseDefaultEffectRecovery(t, options) {
  const { fixture, scope, selected, control, readState } = await openDefaultPushHistory(t, options);
  const first = await armDefault(control);
  const fingerprint = createHash("sha256").update(subscriptionBody().subscription.endpoint).digest("hex");
  const segment = randomUUID();
  const begin = { action: "begin", kind: "subscribe", segment, observation: { fingerprint: null } };
  assert.deepEqual(await responseState(await control("effect", { permit: first.permit, body: begin })), { segment });
  const getStatus = () => control("status").then(responseState);
  const recover = (proposedSegment = segment) => control("recover", { body: { owner: first.owner, segment: proposedSegment } });
  const assertProtected = async (state) => {
    const actual = await getStatus();
    assert.equal(actual.state, state);
    assert.equal(actual.owner, first.owner);
    assert.equal(actual.segment, segment);
    assert.equal(actual.kind, "subscribe");
    assert.ok(!JSON.stringify(actual).includes(subscriptionBody().subscription.endpoint));
    await expectError(await fixture.prepare("sign-in", selected.cookie), 409, "push-held");
  };
  await assertProtected("indeterminate");
  assert.equal((await recover()).status, 409, "begin has not proved that a native call ran and its acknowledgement was received");
  const { ack } = await responseState(await control("effect", { permit: first.permit, body: { action: "started", segment } }));
  assert.equal(typeof ack, "string");
  assert.ok(ack);
  fixture.clock.advance(2_501);
  await assertProtected("indeterminate");
  assert.equal((await recover()).status, 409, "lost start acknowledgement still cannot offer recovery");
  const pulse = { action: "pulse", segment, ack };
  await expectNoCookieSuccess(await control("effect", { permit: first.permit, body: pulse }));
  await assertProtected("held");
  assert.equal((await recover()).status, 409, "a live peer keeps ordinary Retry");
  await expectError(await control("settle", { permit: first.permit }), 409, "push-held");

  fixture.clock.advance(1_500);
  await assertProtected("unknown");
  assert.equal((await recover(randomUUID())).status, 409, "another segment cannot be recovered");
  await expectNoCookieSuccess(await control("effect", { permit: first.permit, body: pulse }));
  await assertProtected("held");
  assert.equal((await recover()).status, 409, "a returning owner wins within the recovery lock");
  fixture.clock.advance(1_500);
  await assertProtected("unknown");
  const beforeRecovery = await readState();
  await expectNoCookieSuccess(await recover());
  assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]],
    "confirmation never sends credentials");
  assert.equal((await getStatus()).state, "paused");
  const oldWrite = generationBound(selected, put("old-paused-put"));
  const oldDenied = await fixture.push(selected, oldWrite, first.permit);
  assert.ok([401, 409].includes(oldDenied.status), "quarantine must retire old write authority");
  assert.deepEqual(await readState(), beforeRecovery);

  const successor = await selectDefaultAccount(fixture, scope, { identity: selected.cookie });
  const freshControl = defaultPushControl(fixture, successor);
  await rejectDefaultArm(freshControl);
  const reconcile = (observed) => freshControl("reconcile", { body: { owner: first.owner, segment, observation: { fingerprint: observed } } });
  assert.equal((await reconcile(fingerprint)).status, 409, "matching observation alone cannot replace the old terminal proof");
  const terminal = { action: "terminal", segment, outcome: "applied", observation: { fingerprint } };
  await expectNoCookieSuccess(await control("effect", { permit: first.permit, body: terminal, identity: { cookie: scope } }));
  assert.equal((await reconcile("f".repeat(64))).status, 409, "terminal evidence must match the new observation");
  await rejectDefaultArm(freshControl);
  await expectNoCookieSuccess(await reconcile(fingerprint));
  assert.equal((await responseState(await freshControl("status"))).state, "reconciled");
  const noRetry = await freshControl("arm", { headers: { "x-timetag-push-purpose": "retry" } });
  assert.equal(noRetry.status, 409);
  assert.ok(!Object.hasOwn(await noRetry.json(), "permit"));
  const staleWrite = await fixture.push(successor, generationBound(successor, oldWrite), first.permit);
  await expectError(staleWrite, 409, "invalid-push-permit", "reconciliation never revives an old permit");
  assert.deepEqual(await readState(), beforeRecovery);
  const fresh = await armDefault(freshControl);
  assert.notEqual(fresh.owner, first.owner);
  assert.notEqual(fresh.permit, first.permit);
  await expectNoCookieSuccess(await freshControl("cancel", { permit: fresh.permit }));
  assert.equal((await responseState(await freshControl("status"))).state, "reconciled", "unused Enable does not clear the pause");
  assert.deepEqual(await readState(), beforeRecovery);
  const enabled = await armDefault(freshControl);
  const optIn = generationBound(successor, put("post-reconciliation-explicit-put"));
  await expectNoCookieSuccess(await freshControl("authorize-write", { permit: enabled.permit, headers: authorizationHeaders(optIn) }));
  await expectSubscription(await fixture.push(successor, optIn, enabled.permit), projection("active", 1));
  const local = randomUUID();
  assert.deepEqual(await responseState(await freshControl("effect", {
    permit: enabled.permit, body: { action: "begin", kind: "local", segment: local },
  })), { segment: local });
  await expectNoCookieSuccess(await freshControl("effect", {
    permit: enabled.permit, body: { action: "terminal", segment: local, outcome: "applied" },
  }));
  await expectNoCookieSuccess(await freshControl("settle", { permit: enabled.permit }));
  assert.equal((await responseState(await freshControl("status"))).state, "idle", "only completed fresh Enable clears the recovered pause");
  const afterEnable = await readState();
  assert.equal(afterEnable.installations.length, 1);
  assert.equal(afterEnable.receipts.length, 1);
  assert.equal(afterEnable.receipts[0].idem_key, optIn.key);
}

async function exerciseDefaultWithdrawal(t, options) {
  const { fixture, selected, control, readState, read } = await openDefaultPushHistory(t, options);
  const enabled = await armDefault(control);
  const pendingPut = generationBound(selected, put("default-pending-put"));
  const withdrawal = generationBound(selected, remove(`withdraw-${pendingPut.key}`, { pendingCreate: true }));
  const write = (operation, permit) => control("authorize-write", { permit, headers: authorizationHeaders(operation) });
  await expectNoCookieSuccess(await write(pendingPut, enabled.permit));
  const withdraw = () => control("withdraw", {
    body: { installationId: withdrawal.id, pendingCreate: true },
    headers: { "idempotency-key": withdrawal.key },
  }).then(responseState);
  const first = await withdraw();
  const second = await withdraw();
  assert.equal(first.role, "owner");
  assert.equal(second.role, "remote-only");
  for (const result of [first, second]) {
    assert.equal(typeof result.permit, "string");
    assert.ok(result.permit);
    assert.equal(typeof result.owner, "string");
    assert.ok(result.owner);
  }
  assert.notEqual(first.permit, second.permit);
  await expectError(await fixture.push(selected, pendingPut, enabled.permit), 409, "invalid-push-permit");
  const beforeReceipt = await fixture.push(selected, withdrawal, second.permit);
  const empty = { installations: [], receipts: [] };
  const stateBeforeOwner = await readState();
  assert.deepEqual({
    status: beforeReceipt.status,
    installations: stateBeforeOwner.installations.length,
    receipts: stateBeforeOwner.receipts.length,
  }, { status: 409, installations: 0, receipts: 0 }, "receipt-only continuation cannot perform a withdrawal");
  assert.equal(beforeReceipt.headers.get("set-cookie"), null);
  const beginLocal = { action: "begin", kind: "local", segment: randomUUID() };
  const deniedLocal = await control("effect", { permit: second.permit, body: beginLocal });
  assert.equal(deniedLocal.status, 409, "only the withdrawal owner can begin a local effect");
  assert.deepEqual(await readState(), empty, "the rejected PUT and receipt-only DELETE have no durable effects");
  await expectSubscription(await fixture.push(selected, read), missing);

  const missingPendingFlag = { ...withdrawal, pendingCreate: false };
  await expectError(await fixture.push(selected, missingPendingFlag, first.permit), 409, "invalid-push-permit");
  assert.deepEqual(await readState(), empty, "pending-create is part of the exact authorization tuple");
  await expectNoCookieSuccess(await fixture.push(selected, withdrawal, first.permit));
  const state = await readState();
  assert.equal(state.installations.length, 1);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].idem_key, withdrawal.key);
  await expectNoCookieSuccess(await fixture.push(selected, withdrawal, second.permit));
  assert.deepEqual(await readState(), state, "both callers share the original DELETE receipt");
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 1));
  await expectError(await fixture.push(selected, pendingPut, enabled.permit), 409, "invalid-push-permit");
  await expectNoCookieSuccess(await control("settle", { permit: first.permit }));
  const fresh = await armDefault(control);
  const newPut = generationBound(selected, put("fresh-default-opt-in", { version: 1 }));
  await expectNoCookieSuccess(await write(newPut, fresh.permit));
  await expectSubscription(await fixture.push(selected, newPut, fresh.permit), projection("active", 2));
  await expectNoCookieSuccess(await control("settle", { permit: fresh.permit }));
  await expectError(await fixture.push(selected, withdrawal, second.permit), 409, "invalid-push-permit");
  await expectSubscription(await fixture.push(selected, read), projection("active", 2));
}

function observeSqliteWithdrawalReceipt(key, { onMissing, beforeInsert }) {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (onMissing && /^\s*SELECT\b[\s\S]+\bFROM\s+receipts\b/i.test(sql)) {
      const get = statement.get;
      statement.get = function (...args) {
        const row = get.apply(this, args);
        if (args[1] === key && !row) onMissing();
        return row;
      };
    }
    if (beforeInsert && /^\s*INSERT INTO receipts\b/i.test(sql)) {
      const run = statement.run;
      statement.run = function (...args) {
        if (args[1] === key) beforeInsert();
        return run.apply(this, args);
      };
    }
    return statement;
  };
  return () => { DatabaseSync.prototype.prepare = prepare; };
}

function requestDefaultWithdrawal(control, operation) {
  return control("withdraw", {
    body: { installationId: operation.id, pendingCreate: operation.pendingCreate === true },
    headers: { "idempotency-key": operation.key },
  });
}

async function expectDefaultWithdrawalGrant(control, operation, role) {
  const grant = await responseState(await requestDefaultWithdrawal(control, operation));
  assert.equal(grant.role, role, "the withdrawal caller has the expected cleanup authority");
  for (const field of ["permit", "owner"]) {
    assert.equal(typeof grant[field], "string");
    assert.ok(grant[field]);
  }
  return grant;
}

async function authorizeDefaultWrite(control, operation, permit, retireKey) {
  await expectNoCookieSuccess(await control("authorize-write", {
    permit,
    headers: { ...authorizationHeaders(operation), ...(retireKey && { "x-timetag-push-retire-key": retireKey }) },
  }));
}

async function openPendingWithdrawal(t, options, key) {
  const history = await openDefaultPushHistory(t, options);
  const { control, selected } = history;
  const enabled = await armDefault(control);
  const pendingPut = generationBound(selected, put(key));
  const withdrawal = generationBound(selected, remove(`withdraw-${pendingPut.key}`, { pendingCreate: true }));
  await authorizeDefaultWrite(control, pendingPut, enabled.permit);
  const owner = await expectDefaultWithdrawalGrant(control, withdrawal, "owner");
  return { ...history, withdrawal, owner };
}

async function exerciseEarlyWithdrawalPeer(t, options) {
  const { fixture, scope, selected, control, readState, read, withdrawal, owner } =
    await openPendingWithdrawal(t, options, "early-peer-put");
  const peer = await expectDefaultWithdrawalGrant(control, withdrawal, "remote-only");
  assert.notEqual(peer.permit, owner.permit);
  const missingReceipt = Promise.withResolvers();
  const observeReceipt = options?.observeWithdrawalReceipt ?? observeSqliteWithdrawalReceipt;
  const restore = observeReceipt(withdrawal.key, { onMissing: missingReceipt.resolve });
  const earlyDelete = fixture.push(selected, withdrawal, peer.permit);
  let committed;
  try {
    await Promise.race([missingReceipt.promise, earlyDelete.then((response) => assert.fail(
      `peer DELETE returned ${response.status} before reaching the precommit receipt lookup`,
    ))]);
    assert.deepEqual(await readState(), { installations: [], receipts: [] }, "the early peer has performed no durable write");
    await expectNoCookieSuccess(await fixture.push(selected, withdrawal, owner.permit));
    committed = await readState();
    assert.equal(committed.installations.length, 1);
    assert.deepEqual(committed.receipts.map(({ idem_key, status }) => [idem_key, status]), [[withdrawal.key, 204]]);
    await expectNoCookieSuccess(await earlyDelete);
    assert.deepEqual(await readState(), committed, "the peer's original DELETE replays the one receipt");
  } finally {
    restore();
    await earlyDelete;
  }
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 1));
  await expectNoCookieSuccess(await control("settle", { permit: owner.permit }));
  await expectNoCookieSuccess(await fixture.dispatch("/logout", {
    cookie: selected.cookie,
    body: { expectedAccountId: selected.selection.account.id, expectedSessionGeneration: selected.selection.generation },
  }));
  const successor = await selectDefaultAccount(fixture, scope);
  await expectError(await fixture.push(successor, generationBound(successor, withdrawal), peer.permit),
    409, "invalid-push-permit", "a retired peer cannot replay the still-persisted receipt");
  assert.deepEqual(await readState(), committed);
}

async function exerciseWithdrawalRetry(t, options, committedOnFirstAttempt) {
  const { fixture, selected, control, readState, read, withdrawal, owner } =
    await openPendingWithdrawal(t, options, "withdrawal-retry-put");
  const empty = { installations: [], receipts: [] };
  let beforeRetry;
  if (committedOnFirstAttempt) {
    // Capture the real response at the transport boundary. The retry caller
    // receives no response or version from this attempt.
    await expectNoCookieSuccess(await fixture.push(selected, withdrawal, owner.permit));
    beforeRetry = await readState();
    assert.equal(beforeRetry.installations.length, 1);
    assert.deepEqual(beforeRetry.receipts.map(({ idem_key, status }) => [idem_key, status]), [[withdrawal.key, 204]]);
    await expectSubscription(await fixture.push(selected, read), projection("inactive", 1));
  } else {
    const observeReceipt = options?.observeWithdrawalReceipt ?? observeSqliteWithdrawalReceipt;
    let interrupted = 0;
    const restore = observeReceipt(withdrawal.key, { beforeInsert() {
      interrupted += 1;
      throw new Error("fixture interrupts the exact DELETE before its receipt can commit");
    } });
    try {
      await expectError(await fixture.push(selected, withdrawal, owner.permit), 503, "push-unavailable");
      assert.equal(interrupted, 1, "the first DELETE reached its receipt insert and was interrupted");
    } finally {
      restore();
    }
    await expectSubscription(await fixture.push(selected, read), missing);
    beforeRetry = await readState();
    assert.deepEqual(beforeRetry, empty, "the failed transaction rolled back the inactive installation and receipt");
  }
  await expectNoCookieSuccess(await control("settle", { permit: owner.permit }));
  const retry = await expectDefaultWithdrawalGrant(control, withdrawal, "owner");
  assert.notEqual(retry.permit, owner.permit, "the exact retry has fresh authority");
  assert.notEqual(retry.owner, owner.owner);
  await expectError(await fixture.push(selected, withdrawal, owner.permit), 409, "invalid-push-permit");
  const local = { action: "begin", kind: "local", segment: randomUUID() };
  assert.equal((await control("effect", { permit: owner.permit, body: local })).status, 409);
  assert.deepEqual(await readState(), beforeRetry, "stale continuations leave installation and receipt state unchanged");

  await expectNoCookieSuccess(await fixture.push(selected, withdrawal, retry.permit));
  const afterRetry = await readState();
  assert.equal(afterRetry.installations.length, 1);
  assert.deepEqual(afterRetry.receipts.map(({ idem_key, status }) => [idem_key, status]), [[withdrawal.key, 204]]);
  if (committedOnFirstAttempt) assert.deepEqual(afterRetry, beforeRetry, "retry preserves the committed receipt and version");
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 1));
  assert.deepEqual(await responseState(await control("effect", { permit: retry.permit, body: local })), { segment: local.segment });
  await expectNoCookieSuccess(await control("effect", {
    permit: retry.permit, body: { action: "terminal", segment: local.segment, outcome: "applied" },
  }));
  await expectNoCookieSuccess(await control("settle", { permit: retry.permit }));
  assert.deepEqual(await readState(), afterRetry, "local cleanup does not rewrite the subscription or receipt");
}

async function exerciseWithdrawalAfterReselection(t, options, interveningArm) {
  const { fixture, scope, selected, control, readState, read, withdrawal, owner } =
    await openPendingWithdrawal(t, options, "withdrawal-reselection-put");

  await assert.rejects(async () => {
    await expectNoCookieSuccess(await fixture.push(selected, withdrawal, owner.permit));
    throw new TypeError("fixture dropped the committed DELETE reply");
  }, { name: "TypeError", message: "fixture dropped the committed DELETE reply" });
  const committed = await readState();
  assert.equal(committed.installations.length, 1);
  assert.deepEqual(committed.receipts.map(({ idem_key, status }) => [idem_key, status]), [[withdrawal.key, 204]]);
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 1));
  await expectNoCookieSuccess(await control("settle", { permit: owner.permit }));

  const successor = await selectDefaultAccount(fixture, scope, { identity: selected.cookie });
  assert.equal(successor.selection.account.id, selected.selection.account.id);
  assert.notEqual(successor.selection.generation, selected.selection.generation);
  const currentControl = defaultPushControl(fixture, successor);
  if (interveningArm) {
    const intervening = await armDefault(currentControl);
    await expectNoCookieSuccess(await currentControl("settle", { permit: intervening.permit }));
  }

  const exact = generationBound(successor, withdrawal);
  const retry = await expectDefaultWithdrawalGrant(currentControl, exact, "owner");
  assert.notEqual(retry.permit, owner.permit);
  assert.notEqual(retry.owner, owner.owner);
  const local = { action: "begin", kind: "local", segment: randomUUID() };
  await expectError(await fixture.push(successor, exact, owner.permit), 409, "invalid-push-permit");
  await expectError(await currentControl("effect", { permit: owner.permit, body: local }), 409, "invalid-push-permit");
  await expectError(await fixture.push(successor, { ...exact, pendingCreate: false }, retry.permit), 409, "invalid-push-permit");
  assert.deepEqual(await readState(), committed, "retired authority and a changed withdrawal tuple leave the original receipt intact");

  const reply = await fixture.push(successor, exact, retry.permit);
  assert.deepEqual({ status: reply.status, body: await reply.text(), cookie: reply.headers.get("set-cookie") },
    { status: 204, body: "", cookie: null }, "the fresh exact withdrawal owner receives the committed DELETE result");
  assert.deepEqual(await readState(), committed, "replay leaves the receipt and the subscription version unchanged");
  await expectSubscription(await fixture.push(successor, read), projection("inactive", 1));
  assert.deepEqual(await responseState(await currentControl("effect", { permit: retry.permit, body: local })), { segment: local.segment });
  await expectNoCookieSuccess(await currentControl("effect", {
    permit: retry.permit, body: { action: "terminal", segment: local.segment, outcome: "applied" },
  }));
  await expectNoCookieSuccess(await currentControl("settle", { permit: retry.permit }));

  const enabled = await armDefault(currentControl);
  const optIn = generationBound(successor, put("post-reselection-explicit-opt-in", { version: 1 }));
  await authorizeDefaultWrite(currentControl, optIn, enabled.permit);
  await expectSubscription(await fixture.push(successor, optIn, enabled.permit), projection("active", 2));
  await expectNoCookieSuccess(await currentControl("settle", { permit: enabled.permit }));
}

async function exerciseWithdrawalTakeoverKey(t, options) {
  const { fixture, selected, control, readState, read } = await openDefaultPushHistory(t, options);
  const enabled = await armDefault(control);
  const oldPut = generationBound(selected, put("withdrawal-old-put"));
  const newPut = generationBound(selected, put("withdrawal-new-put", { body: subscriptionBody("B") }));
  await authorizeDefaultWrite(control, oldPut, enabled.permit);
  await authorizeDefaultWrite(control, newPut, enabled.permit, oldPut.key);
  await expectError(await fixture.push(selected, oldPut, enabled.permit), 409, "invalid-push-permit");
  const obsolete = generationBound(selected, remove(`withdraw-${oldPut.key}`, { pendingCreate: true }));
  const declined = await requestDefaultWithdrawal(control, obsolete);
  assert.equal(declined.status, 409, "the stale pending DELETE cannot take over the newer PUT on the same installation");
  assert.ok(!Object.hasOwn(await declined.json(), "permit"));
  assert.deepEqual(await readState(), { installations: [], receipts: [] });
  await expectSubscription(await fixture.push(selected, newPut, enabled.permit), projection("active", 1));
  const matching = generationBound(selected, remove(`withdraw-${newPut.key}`, { pendingCreate: true }));
  const matchingOwner = await expectDefaultWithdrawalGrant(control, matching, "owner");
  await expectNoCookieSuccess(await fixture.push(selected, matching, matchingOwner.permit));
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 2));
  await expectNoCookieSuccess(await control("settle", { permit: matchingOwner.permit }));

  const active = await armDefault(control);
  const reactivate = generationBound(selected, put("withdrawal-versioned-activate", { version: 2 }));
  await authorizeDefaultWrite(control, reactivate, active.permit);
  await expectSubscription(await fixture.push(selected, reactivate, active.permit), projection("active", 3));
  const replacement = generationBound(selected, put("withdrawal-versioned-replace", { version: 3 }));
  await authorizeDefaultWrite(control, replacement, active.permit);
  const ordinary = generationBound(selected, remove("withdrawal-versioned-remove", { version: 3 }));
  const ordinaryOwner = await expectDefaultWithdrawalGrant(control, ordinary, "owner");
  await expectError(await fixture.push(selected, replacement, active.permit), 409, "invalid-push-permit");
  await expectNoCookieSuccess(await fixture.push(selected, ordinary, ordinaryOwner.permit));
  await expectSubscription(await fixture.push(selected, read), projection("inactive", 4));
  const final = await readState();
  assert.equal(final.installations.length, 1);
  assert.deepEqual(final.receipts.map(({ idem_key }) => idem_key).sort(), [newPut, matching, reactivate, ordinary].map(({ key }) => key).sort());
  await expectNoCookieSuccess(await control("settle", { permit: ordinaryOwner.permit }));
}

const defaultWithdrawalHistories = [
  { name: "replays a single early peer DELETE after the owner commits", exercise: exerciseEarlyWithdrawalPeer },
  { name: "grants fresh exact withdrawal ownership after a precommit failure", exercise: (t, fixture) => exerciseWithdrawalRetry(t, fixture, false) },
  { name: "grants fresh exact withdrawal ownership after a committed reply is lost", exercise: (t, fixture) => exerciseWithdrawalRetry(t, fixture, true) },
  { name: "replays a lost withdrawal reply after direct same-account replacement", exercise: (t, fixture) => exerciseWithdrawalAfterReselection(t, fixture, false) },
  { name: "replays a lost withdrawal reply after same-account replacement and a settled arm", exercise: (t, fixture) => exerciseWithdrawalAfterReselection(t, fixture, true) },
  { name: "matches pending withdrawal to the active PUT key and retains versioned takeover", exercise: exerciseWithdrawalTakeoverKey },
];

async function interruptSqliteAdmission(databasePath, action) {
  const connection = new DatabaseSync(databasePath);
  const offline = `${ADMISSION_SCOPE_TABLE}_offline`;
  try {
    connection.exec(`ALTER TABLE ${ADMISSION_SCOPE_TABLE} RENAME TO ${offline}`);
    try { await action(); }
    finally { connection.exec(`ALTER TABLE ${offline} RENAME TO ${ADMISSION_SCOPE_TABLE}`); }
  } finally {
    connection.close();
  }
}

async function exerciseDefaultOutage(t, held, options) {
  const { fixture, scope, selected, control, readState, read } = await openDefaultPushHistory(t, options);
  const first = await armDefault(control);
  const priorPut = generationBound(selected, put("default-outage-prior-put"));
  await expectNoCookieSuccess(await control("authorize-write", { permit: first.permit, headers: authorizationHeaders(priorPut) }));
  await expectSubscription(await fixture.push(selected, priorPut, first.permit), projection("active", 1));
  await expectNoCookieSuccess(await control("settle", { permit: first.permit }));
  const before = await readState();
  assert.equal(before.installations.length, 1);
  assert.equal(before.receipts.length, 1);
  const segment = randomUUID();
  const peer = held ? await armDefault(control, "maintenance") : null;
  const status = () => control("status", { identity: { cookie: scope } }).then(responseState);
  if (peer) {
    const begin = { action: "begin", kind: "permission", segment, observation: { permission: "default" } };
    assert.deepEqual(await responseState(await control("effect", { permit: peer.permit, body: begin })), { segment });
    const { ack } = await responseState(await control("effect", { permit: peer.permit, body: { action: "started", segment } }));
    await expectNoCookieSuccess(await control("effect", { permit: peer.permit, body: { action: "pulse", segment, ack } }));
    const observed = await status();
    assert.equal(observed.state, "held");
    assert.equal(observed.owner, peer.owner);
    assert.equal(observed.segment, segment);
  }
  const interrupt = options?.interruptAdmission ?? ((action) => interruptSqliteAdmission(fixture.databasePath, action));
  await interrupt(async () => {
    assert.equal((await readSelected(fixture.dispatch, selected.cookie, defaultAccountId)).generation, selected.selection.generation);
    await expectError(await fixture.prepare("sign-in", selected.cookie), 503, "admission-unavailable");
    await expectError(await fixture.prepare("register", selected.cookie), 503, "admission-unavailable");
    await expectError(await control("arm", { headers: { "x-timetag-push-purpose": "enable" } }), 503, "admission-unavailable");
    await expectError(await fixture.submit("login", selected.cookie), 503, "admission-unavailable");
    for (const operation of [priorPut, generationBound(selected, remove("default-outage-stale-delete", { pendingCreate: true }))]) {
      await expectError(await fixture.push(selected, operation, first.permit), 503, "admission-unavailable");
    }
    assert.deepEqual(await readState(), before, "even a prior PUT receipt cannot escape the admission outage");
    const logout = await fixture.dispatch("/logout", {
      cookie: selected.cookie,
      body: { expectedAccountId: defaultAccountId, expectedSessionGeneration: selected.selection.generation },
    });
    await expectNoCookieSuccess(logout);
    await expectSignedOut(fixture.dispatch, selected.cookie);
    assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]]);
  });
  await expectSignedOut(fixture.dispatch, selected.cookie);
  if (peer) {
    const original = await status();
    assert.equal(original.state, "held");
    assert.equal(original.owner, peer.owner);
    assert.equal(original.segment, segment);
    await expectError(await fixture.prepare("sign-in", scope), 409, "push-held");
    await expectNoCookieSuccess(await control("effect", {
      permit: peer.permit, identity: { cookie: scope },
      body: { action: "terminal", segment, outcome: "unchanged", observation: { permission: "default" } },
    }));
    await expectNoCookieSuccess(await control("settle", { permit: peer.permit, identity: { cookie: scope } }));
  }
  const successor = await selectDefaultAccount(fixture, scope);
  const replay = generationBound(successor, priorPut);
  await expectError(await fixture.push(successor, replay, first.permit), 409, "invalid-push-permit");
  await expectSubscription(await fixture.push(successor, read), projection("active", 1));
  assert.deepEqual(await readState(), before, "logout and recovery do not remove consent or mutate remote receipts");
  assert.deepEqual(observedCredentialCalls(fixture), [
    ["accounts:signInWithPassword", credentials.email], ["accounts:signInWithPassword", credentials.email],
  ]);
}

async function exerciseDefaultWriteRetirement(t, options) {
  const { fixture, scope, selected, control, readState, read } = await openDefaultPushHistory(t, options);
  const { permit } = await armDefault(control);
  const operation = generationBound(selected, put("default-retirement-put"));
  await expectNoCookieSuccess(await control("authorize-write", { permit, headers: authorizationHeaders(operation) }));
  await expectSubscription(await fixture.push(selected, operation, permit), projection("active", 1));
  const committed = await readState();
  assert.equal(committed.installations.length, 1, "the first write reached the transaction");
  assert.equal(committed.receipts.length, 1, "the replay has a real matching receipt to bypass");
  assert.equal(committed.receipts[0].idem_key, operation.key);

  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalRequest = subscriptionRequest(fixture.service, selected, operation, permit);
  const request = new Request(originalRequest.url, {
    method: operation.method,
    headers: originalRequest.headers,
    duplex: "half",
    body: new ReadableStream({
      async pull(controller) {
        reached.resolve();
        await release.promise;
        controller.enqueue(Buffer.from(JSON.stringify(operation.body)));
        controller.close();
      },
    }, { highWaterMark: 0 }),
  });
  const replay = fixture.sendSubscriptionRequest(request);
  try {
    await Promise.race([reached.promise, replay.then((response) => assert.fail(
      `replay returned ${response.status} before the authenticated body-read barrier`,
    ))]);
    await expectNoCookieSuccess(await fixture.dispatch("/logout", {
      cookie: selected.cookie,
      body: { expectedAccountId: defaultAccountId, expectedSessionGeneration: selected.selection.generation },
    }));
    assert.deepEqual(await readState(), committed, "retirement leaves the committed installation and receipt intact");
  } finally {
    release.resolve();
    await replay;
  }
  await expectError(await replay, 409, "invalid-push-permit",
    "the live transaction fences a retired generation before the otherwise valid matching receipt");
  await expectNoCookieSuccess(await control("settle", { permit, identity: { cookie: scope } }));
  const successor = await selectDefaultAccount(fixture, scope);
  await expectSubscription(await fixture.push(successor, read), projection("active", 1));
  assert.deepEqual(await readState(), committed, "the losing transaction cannot mutate or issue a receipt");
}

async function exerciseDefaultDeparture(t, options, disposition) {
  const { fixture, scope, selected, control, readState } = await openDefaultPushHistory(t, options);
  const { permit } = await armDefault(control);
  const fingerprint = createHash("sha256").update(subscriptionBody().subscription.endpoint).digest("hex");
  const segment = randomUUID();
  const begin = { action: "begin", kind: "subscribe", segment, observation: { fingerprint: null } };
  const terminal = { action: "terminal", segment, outcome: "applied", observation: { fingerprint } };
  assert.deepEqual(await responseState(await control("effect", { permit, body: begin })), { segment });
  await expectNoCookieSuccess(await control("effect", { permit, body: terminal }));
  const operation = generationBound(selected, put("default-departure-unsubmitted-put"));
  await expectNoCookieSuccess(await control("authorize-write", { permit, headers: authorizationHeaders(operation) }));
  await expectNoCookieSuccess(await control("settle", { permit }));

  const guest = { cookie: scope };
  const compensation = { action: "compensate", fingerprint, installationId };
  const compensate = (body = compensation) => control("effect", { identity: guest, body });
  await expectSignedOut(fixture.dispatch, scope, { lost: true });
  await expectError(await compensate(), 409, "invalid-push-permit", "only the actual loss of a cookie has been observed");
  assert.equal((await readSelected(fixture.dispatch, selected.cookie, defaultAccountId)).generation, selected.selection.generation);
  await expectNoCookieSuccess(await fixture.dispatch("/logout", {
    cookie: selected.cookie,
    body: { expectedAccountId: defaultAccountId, expectedSessionGeneration: selected.selection.generation },
  }));
  await expectSignedOut(fixture.dispatch, scope);
  await expectError(await compensate({ ...compensation, installationId: unrelatedId }), 409, "invalid-push-permit");
  const before = await readState();
  assert.deepEqual(before, { installations: [], receipts: [] }, "a completed native acquisition has not made its remote PUT");

  let restrictedPermit;
  if (disposition === "compensated") {
    const restricted = await responseState(await compensate());
    assert.equal(typeof restricted.permit, "string");
    assert.ok(restricted.permit);
    restrictedPermit = restricted.permit;
    const effect = (body) => control("effect", { identity: guest, permit: restricted.permit, body });
    const unsubscribe = { action: "begin", kind: "unsubscribe", segment: randomUUID(), observation: { fingerprint } };
    await expectError(await effect({ action: "begin", kind: "local", segment: randomUUID() }), 409, "invalid-push-permit");
    await expectError(await effect({ ...unsubscribe, observation: { fingerprint: "f".repeat(64) } }), 409, "invalid-push-permit");
    await expectError(await control("authorize-write", {
      identity: guest, permit: restricted.permit, headers: authorizationHeaders(operation),
    }), 401, "unauthenticated");
    assert.deepEqual(await responseState(await effect(unsubscribe)), { segment: unsubscribe.segment });
    await expectNoCookieSuccess(await effect({
      action: "terminal", segment: unsubscribe.segment, outcome: "applied", observation: { fingerprint: null },
    }));
    await expectError(await effect({ ...unsubscribe, segment: randomUUID() }), 409, "invalid-push-permit", "one exact native release");
    await expectNoCookieSuccess(await control("settle", { identity: guest, permit: restricted.permit }));
    await expectError(await compensate(), 409, "invalid-push-permit", "positive departure does not authorize a second release");
  }

  const successor = await selectDefaultAccount(fixture, scope);
  const freshControl = defaultPushControl(fixture, successor);
  if (restrictedPermit) {
    await expectError(await fixture.push(successor, generationBound(successor, operation), restrictedPermit),
      409, "invalid-push-permit", "a fresh valid account cannot repurpose a guest permit to execute the old PUT");
  }
  const arm = await responseState(await freshControl("arm", { headers: {
    "x-timetag-push-purpose": "enable",
    "x-timetag-push-fingerprint": fingerprint,
    "x-timetag-push-installation": installationId,
  } }));
  assert.equal(arm.departure, disposition, "only the matching pending acquisition yields the departure result");
  await expectNoCookieSuccess(await freshControl("cancel", { permit: arm.permit }));
  await expectError(await compensate(), 409, "invalid-push-permit", "the new selection excludes departed work");
  assert.deepEqual(await readState(), before, "departure compensation and its correlation make no remote mutation");
}

const accountExitHistories = ["login", "register"].flatMap((action) => [false, true].map((held) => ({
  action, held, name: `offline Account recovery after ${action} executor exit ${held ? "inside provider" : "before provider"}`,
})));

function accountExecutorProof(stores, authority, now, onBegin) {
  const publication = createPublication({ store: stores.publicationStore, now, runtime: true });
  const admission = createAdmission({ store: stores.store, authority, now });
  return {
    runtime: true, mode: "required", admission,
    publicationStore: stores.publicationStore,
    browserAdmission: createBrowserAdmission({ ...stores, authority, now }),
    publication: onBegin ? {
      ...publication,
      async begin(...args) {
        const result = await publication.begin(...args);
        if (result.status === 204) await onBegin(args[0], result.receipt);
        return result;
      },
    } : publication,
  };
}

async function runAccountExecutor({ environment, authority, nowMs, action, held, cookie, ticket, payload }) {
  const stores = openAdmissionStores(environment);
  const now = () => nowMs;
  const hold = new Promise(() => {});
  const operation = action === "login" ? "accounts:signInWithPassword" : "accounts:signUp";
  const service = createFirebaseDevAuthService({
    origin: defaultOrigin, projectId: "demo-timetag-auth", webApiKey: "synthetic-fixture-web-key",
    emulatorOrigin: "http://127.0.0.1:3172", now,
    async fetchImpl(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, "http://127.0.0.1:3172");
      assert.equal(url.pathname, `/identitytoolkit.googleapis.com/v1/${operation}`);
      assert.equal(init.method, "POST");
      const { email, password } = JSON.parse(init.body);
      assert.equal(email, payload.email);
      assert.equal(password, payload.password);
      process.send({ event: "provider", operation, email: payload.email });
      return hold;
    },
  });
  try {
    const proof = accountExecutorProof(stores, authority, now, async (identity, receipt) => {
      process.send({ event: "committed", identity, receipt });
      if (!held) await hold;
    });
    process.send({ event: "request", action });
    const response = await withAccountProofContext({ ...proof, service }, () =>
      handleAccountRequest(accountRequest(service, `/${action}`, {
        cookie, body: payload, headers: { "x-timetag-admission-ticket": ticket },
      })));
    process.send({ event: "response", status: response.status });
  } finally {
    service.close();
    await stores.close();
  }
}

function startAccountExecutor(t, input) {
  const child = fork(__filename, ["offline-account-executor-fixture"], {
    execArgv: [], env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const messages = [];
  const checkpoint = Promise.withResolvers();
  const closed = once(child, "close");
  let reaped = false;
  child.on("message", (message) => {
    messages.push(message);
    if (message.event === (input.held ? "provider" : "committed")) checkpoint.resolve();
    if (message.event === "response" || message.event === "failure") {
      checkpoint.reject(new Error(`Account executor missed its checkpoint: ${message.status ?? message.error}`));
    }
  });
  closed.then(([code, signal]) => {
    reaped = true;
    checkpoint.reject(new Error(`Account executor exited before its checkpoint: ${code ?? signal}`));
  }, checkpoint.reject);
  const stop = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return closed;
  };
  t.after(stop);
  child.send(input, (error) => { if (error) checkpoint.reject(error); });
  return {
    messages, stop, reaped: () => reaped,
    async waitForCheckpoint() {
      const timer = setTimeout(() => checkpoint.reject(new Error("Account executor checkpoint timed out")), 15_000);
      try { await checkpoint.promise; }
      finally { clearTimeout(timer); }
    },
  };
}

async function exerciseOfflineAccountRecovery(t, options, { action, held }) {
  const { fixture, scope, selected, control, readState } = await openDefaultPushHistory(t, options);
  const prior = await armDefault(control);
  const segment = randomUUID();
  const fingerprint = createHash("sha256").update(subscriptionBody().subscription.endpoint).digest("hex");
  const effect = (body) => control("effect", { permit: prior.permit, body });
  assert.deepEqual(await responseState(await effect({ action: "begin", kind: "subscribe", segment,
    observation: { fingerprint: null } })), { segment });
  await expectNoCookieSuccess(await effect({ action: "terminal", segment, outcome: "applied", observation: { fingerprint } }));
  const operation = generationBound(selected, put("offline-recovery-prior-put"));
  await expectNoCookieSuccess(await control("authorize-write", { permit: prior.permit, headers: authorizationHeaders(operation) }));
  await expectSubscription(await fixture.push(selected, operation, prior.permit), projection("active", 1));
  await expectNoCookieSuccess(await control("settle", { permit: prior.permit }));
  const pushBefore = await readState();
  assert.equal(pushBefore.installations.length, 1);
  assert.equal(pushBefore.receipts.length, 1);

  const purpose = action === "login" ? "sign-in" : "register";
  const payload = action === "login" ? credentials : additionalAccount;
  const reserve = (cookie = selected.cookie) => fixture.prepare(purpose, cookie);
  const ticket = await expectGrant(await reserve(), "ticket");
  const authority = process.env[authorityKey];
  const environment = {
    TIMETAG_AUTH_PROVIDER: "firebase-dev",
    ...(options?.databaseUrl ? { TIMETAG_SYNC_DATABASE_URL: options.databaseUrl } : { TIMETAG_PUSH_DATA_DIR: fixture.root }),
  };
  const executor = startAccountExecutor(t, { environment, authority, nowMs: Date.now(), action, held, cookie: selected.cookie, ticket, payload });
  let stores;
  try {
    await executor.waitForCheckpoint();
    const checkpointMessages = [...executor.messages];
    const [, { identity, receipt }] = executor.messages;
    assert.deepEqual(executor.messages, [
      { event: "request", action }, { event: "committed", identity, receipt },
      ...(held ? [{ event: "provider", operation: action === "login" ? "accounts:signInWithPassword" : "accounts:signUp", email: payload.email }] : []),
    ]);
    assert.equal(identity.origin, fixture.service.origin);
    assert.equal(executor.reaped(), false);
    stores = openAdmissionStores(environment);
    const proof = accountExecutorProof(stores, authority, Date.now);
    const readScope = () => stores.store.withScope(identity, (row, publication, browserEffect) => ({
      result: { row, publication, browserEffect },
    }), { publication: true, effects: true });
    const abandoned = await readScope();
    assert.equal(abandoned.row.state, "signing-in", "independent connection sees committed receipt before worker exit");
    assert.equal(abandoned.row.ownerHash, receipt.ownerHash);
    assert.deepEqual(abandoned.publication.executing, receipt);
    assert.equal(abandoned.publication.pending ?? null, null);
    assert.ok(abandoned.publication.selected?.id, "an exact preexisting session is selected");
    assert.ok(abandoned.browserEffect.departure, "fixture persists a native effect before the interruption");
    const target = {
      store: stores.store, origin: identity.origin,
      scopeHash: createHash("sha256").update(identity.scope).digest("hex"),
      ownerHash: abandoned.row.ownerHash, executionId: abandoned.publication.executing.executionId,
    };
    const withStoppedAccountExecutors = async ({ origin, store }, recover) => {
      if (origin === target.origin && store === target.store && executor.reaped()) return recover();
    };
    const recover = (changes = {}) => recoverAbandonedAccountExecution({ ...target, withStoppedAccountExecutors, ...changes });
    const status = (cookie = selected.cookie) => fixture.dispatch("/admission/publication/status", { cookie }).then(responseState);
    const expectFence = async (dispatch = fixture.dispatch) => {
      for (const pendingPurpose of ["sign-in", "register"]) {
        await expectError(await dispatch(`/admission/${pendingPurpose}`, { cookie: selected.cookie }), 409, "sign-in-pending");
      }
      assert.deepEqual(await status(), { publication: null }, "no previous cookie was published");
      assert.deepEqual(await readScope(), abandoned);
    };
    const providerBefore = observedCredentialCalls(fixture);
    assert.deepEqual(providerBefore, [["accounts:signInWithPassword", credentials.email]]);
    await expectFence();
    fixture.clock.advance(60_001);
    await expectFence((...args) => withAccountProofContext(proof, () => fixture.dispatch(...args)));
    assert.equal(await recover(), false, "a live executor keeps the fence");
    assert.deepEqual(await executor.stop(), [null, "SIGKILL"], "the owned executor fully stopped without emitting a response");
    await expectFence();
    assert.deepEqual(executor.messages, checkpointMessages, "the stopped executor dispatched no additional provider request or response");
    const allProviderCalls = [...fixture.calls];
    for (const mismatch of [
      { withStoppedAccountExecutors: undefined }, { withStoppedAccountExecutors: async () => {} },
      { origin: "http://127.0.0.1:3173" }, { store: Object.create(target.store) },
      { scopeHash: randomBytes(32).toString("hex") }, { ownerHash: randomBytes(32).toString("hex") },
      { executionId: randomBytes(16).toString("base64url") },
    ]) {
      assert.equal(await recover(mismatch), false, "uncertain stop or changed receipt cannot retire the abandoned execution");
      assert.deepEqual(await readScope(), abandoned);
    }
    assert.equal(await recover(), true, "verified offline recovery retires the exact abandoned receipt");
    assert.equal(await recover(), false, "replaying recovery does not settle or grant another execution");
    assert.deepEqual(fixture.calls, allProviderCalls, "maintenance performs zero provider work");
    const recovered = await readScope();
    assert.deepEqual(recovered.publication.selected, abandoned.publication.selected, "recovery preserves the exact selected token binding");
    assert.deepEqual(recovered.browserEffect, abandoned.browserEffect, "recovery preserves the nonempty browser effect record");
    assert.deepEqual(await readState(), pushBefore, "recovery leaves Push installation and receipt data intact");
    assert.deepEqual(await status(), { publication: null });
    await assert.rejects(proof.publication.finish(identity, proof.admission, receipt, randomBytes(32).toString("base64url")),
      AdmissionUnavailableError, "the original completion cannot publish a new credential");
    assert.deepEqual(await readScope(), recovered, "attempted late completion leaves all recovered state intact");
    await rejectTicket(await fixture.submit(action, selected.cookie, ticket, payload), "consumed ticket cannot replay credentials");
    assert.deepEqual(await readSelected(fixture.dispatch, selected.cookie, defaultAccountId), selected.selection);
    const logout = (expectedSessionGeneration) => fixture.dispatch("/logout", {
      cookie: selected.cookie, body: { expectedAccountId: defaultAccountId, expectedSessionGeneration },
    });
    await expectError(await logout("f".repeat(64)), 412, "precondition-failed");
    await expectNoCookieSuccess(await logout(selected.selection.generation));
    await expectSignedOut(fixture.dispatch, selected.cookie);
    assert.deepEqual(observedCredentialCalls(fixture), providerBefore, "wrong receipts, late completion and logout dispatch no credentials");

    const freshTicket = await expectGrant(await reserve(scope), "ticket");
    assert.notEqual(freshTicket, ticket);
    assert.equal(await recover(), false, "the stale receipt cannot retire a successor ticket");
    let freshReceipt;
    const observeFresh = accountExecutorProof(stores, authority, Date.now, (freshIdentity, nextReceipt) => {
      assert.deepEqual(freshIdentity, identity);
      freshReceipt = nextReceipt;
    });
    const fresh = await withAccountProofContext(observeFresh, () => fixture.submit(action, scope, freshTicket, payload));
    assert.equal(fresh.status, action === "login" ? 204 : 201, "one deliberate fresh submission succeeds");
    if (action === "register") assert.deepEqual(await fresh.json(), { state: "verification-requested" });
    const freshCookie = cookieHeader(scope, publicationCookie(fresh, fixture.service));
    const pending = await status(scope);
    assert.ok(pending.publication, "successful submission is pending until exact cookie readback");
    const pendingState = await readScope();
    assert.equal(pendingState.row.ownerHash, freshReceipt.ownerHash);
    const providerAfter = [...fixture.calls];
    assert.equal(await recover(), false, "old receipt cannot alter successor pending publication");
    assert.equal(await recover(freshReceipt), false, "even the pending publication's exact execution receipt cannot be recovered offline");
    assert.deepEqual(fixture.calls, providerAfter);
    assert.deepEqual(await readScope(), pendingState);
    assert.deepEqual(await status(scope), pending);
    await expectSignedOut(fixture.dispatch, scope);
    const current = await readSelected(fixture.dispatch, freshCookie,
      action === "login" ? defaultAccountId : "default-admission-fixture-new");
    assert.equal(current.generation, fresh.headers.get(generationHeader));
    assert.notEqual(current.generation, selected.selection.generation);
    assert.deepEqual(await status(freshCookie), { publication: null });
    const expectedCalls = action === "login" ? [["accounts:signInWithPassword", credentials.email]] :
      [["accounts:signUp", additionalAccount.email], ["accounts:sendOobCode", "VERIFY_EMAIL"]];
    assert.deepEqual(observedCredentialCalls(fixture), [...providerBefore, ...expectedCalls]);
  } finally {
    try { await executor.stop(); }
    finally { await stores?.close(); }
  }
}

if (process.argv[2] === "offline-account-executor-fixture") {
  process.once("message", (input) => {
    // Keep the owned process alive even before a provider request starts a timer.
    process.channel.ref();
    runAccountExecutor(input).catch((error) => {
      process.send({ event: "failure", error: error.name });
      process.exitCode = 1;
      process.disconnect();
    });
  });
} else if (workerData?.subscriptionWrite) {
  runSqliteSubscriptionWriter(workerData.subscriptionWrite).then(
    (response) => parentPort.postMessage({ phase: "response", response }),
    (error) => process.nextTick(() => { throw error; }),
  );
} else if (require.main === module) {
  for (const legacy of [false, true]) {
    test(`SQLite indexed credential lookup after ${legacy ? "existing schema upgrade" : "fresh provisioning"}`,
      (t) => sqliteCredentialLookup(t, legacy));
  }
  for (const history of accountExitHistories) {
    test(`SQLite ${history.name}`, { timeout: 30_000 }, (t) => exerciseOfflineAccountRecovery(t, undefined, history));
  }
  for (const history of histories) {
    test(`SQLite ${history.name}`, (t) => sqliteHistory(t, history));
  }
  for (const history of publicationHistories) {
    test(`SQLite ${history.name}`, (t) => sqliteHistory(t, history, exerciseSelectedPublication));
  }
  test("SQLite live Account owner and definitive no-cookie release", (t) =>
    sqliteHistory(t, undefined, exerciseReservationTransitions));
  test("SQLite terminal Account outage during Login", (t) =>
    sqliteHistory(t, { terminalAction: "login" }, exerciseTerminalOutage));
  test("SQLite bounded publication, expiry, reconnect, and same-UID logout", (t) =>
    sqliteHistory(t, undefined, exerciseLostPublications));
  for (const { name, exercise } of coldHistories) {
    test(`SQLite ${name}`, (t) => sqliteHistory(t, undefined, exercise));
  }
  for (const { name, exercise, ...history } of subscriptionHistories) {
    test(`SQLite subscription admission ${name}`, (t) => sqliteHistory(t, { ...history, subscriptionAdmission: true }, exercise));
  }
  for (const { name, ...history } of selectedBindingHistories) {
    test(`SQLite selected binding ${name}`, (t) => sqliteHistory(t, { ...history, subscriptionAdmission: true }, exerciseSelectedBinding));
  }
  for (const { name, ...history } of departedBindingHistories) {
    test(`SQLite ${name}`, (t) => sqliteHistory(t, { ...history, subscriptionAdmission: true }, exerciseDepartedBinding));
  }
  for (const mode of [undefined, "invalid-fixture-mode"]) {
    test(`SQLite default admission refuses ${mode === undefined ? "missing" : "invalid"} mode`, async (t) => {
      const fixture = useDefaultEnvironment(t);
      fixture.bindDatabase();
      await fixture.provision();
      const scope = await confirmDefaultScope(fixture);
      const ticket = await expectGrant(await fixture.prepare("sign-in", scope), "ticket");
      if (mode === undefined) delete process.env[defaultModeKey];
      else process.env[defaultModeKey] = mode;
      await expectUnconfiguredDefault(fixture, scope);
      await expectError(await fixture.submit("login", scope, ticket), 503, "admission-unavailable");
      await expectDefaultPushUnavailable(fixture, guestDefault);
      assert.deepEqual(observedCredentialCalls(fixture), []);
      process.env[defaultModeKey] = "required";
      const response = await fixture.submit("login", scope, ticket);
      assert.equal(response.status, 204, "a previously issued ticket remained intact while the mode was unavailable");
      assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]]);
    });
    test(`SQLite default Current preserves exact logout with ${mode === undefined ? "missing" : "invalid"} mode`, async (t) => {
      const fixture = useDefaultEnvironment(t);
      fixture.bindDatabase();
      await fixture.provision();
      const scope = await confirmDefaultScope(fixture);
      const selected = await selectDefaultAccount(fixture, scope);
      const { cookie, selection: { account, generation } } = selected;
      assert.deepEqual(observedCredentialCalls(fixture), [["accounts:signInWithPassword", credentials.email]]);

      if (mode === undefined) delete process.env[defaultModeKey];
      else process.env[defaultModeKey] = mode;

      const current = await fixture.dispatch("/current", { ...currentOptions, cookie });
      assert.equal(current.status, 200);
      assert.deepEqual((await current.json()).account, account);
      assert.equal(current.headers.get(generationHeader), generation);
      assert.equal(current.headers.get(logoutContractHeader), "generation", "selected Current advertises exact logout during unknown mode");
      assert.equal(current.headers.get("set-cookie"), null);
      const unnegotiated = await fixture.dispatch("/current", { method: "GET", cookie });
      assert.equal(unnegotiated.status, 200);
      assert.equal(unnegotiated.headers.get(logoutContractHeader), null);

      await expectUnconfiguredDefault(fixture, cookie);
      for (const purpose of ["sign-in", "register"]) {
        await expectError(await fixture.prepare(purpose, cookie), 503, "admission-unavailable");
      }
      const control = defaultPushControl(fixture, selected);
      await expectError(await control("arm", { headers: { "x-timetag-push-purpose": "enable" } }), 503, "admission-unavailable");
      await expectError(await fixture.push(selected, generationBound(selected, put("unknown-mode-put"))), 503, "admission-unavailable");
      assert.deepEqual(fixture.initialization, [], "unknown mode denies Push before runtime initialization");

      await expectError(await fixture.dispatch("/logout", { cookie, body: { expectedAccountId: account.id } }),
        412, "precondition-failed");
      await expectNoCookieSuccess(await fixture.dispatch("/logout", {
        cookie, body: { expectedAccountId: account.id, expectedSessionGeneration: generation },
      }));
      const guest = await expectSignedOut(fixture.dispatch, cookie);
      assert.equal(guest.headers.get(logoutContractHeader), null);
    });
  }
  test("SQLite default admission requires separate provisioning and binds publication to the exact generation", (t) =>
    exerciseDefaultProvisioning(t));
  for (const fault of ["missing setting", "mismatched setting", "lost persisted authority"]) {
    test(`SQLite default admission refuses ${fault}`, (t) => exerciseDefaultAuthorityFault(t, fault));
  }
  for (const conflict of ["configured Push binding", "protected credential"]) {
    test(`SQLite default admission refuses disabled mode with ${conflict}`, (t) => exerciseDisabledPushConflict(t, conflict));
  }
  test("SQLite default admission advertises isolated disabled mode and preserves cookie-free local registration", async (t) => {
    const fixture = useDefaultEnvironment(t, { provider: "local" });
    process.env[defaultModeKey] = "disabled";
    const isolated = await fixture.bootstrap();
    assert.equal(isolated.headers.get(modeHeader), "disabled");
    assert.equal(isolated.headers.get(registrationHeader), "local");
    await expectNoCookieSuccess(isolated);
    const registration = await fixture.submit("register", undefined, undefined, credentials);
    assert.equal(registration.status, 202);
    assert.deepEqual(await registration.json(), { state: "verification-required" });
    assert.equal(registration.headers.get("set-cookie"), null);
    const service = createAuthService({ origin: defaultOrigin, dataDir: fixture.root, now: Date.now });
    try {
      const { payload, accountId } = verificationPayload(service, credentials.email);
      const verification = await fixture.dispatch("/verify", { body: payload });
      assert.equal(verification.status, 200);
      const login = await fixture.submit("login");
      const cookie = loginCookie(login);
      const current = await fixture.dispatch("/current", { ...currentOptions, cookie });
      assert.equal(current.headers.get(modeHeader), "disabled");
      assert.equal(current.headers.get(registrationHeader), "local");
      assert.equal(current.headers.get(logoutContractHeader), null);
      assert.equal((await current.json()).account?.id, accountId);
      await expectDefaultPushUnavailable(fixture, { cookie, selection: { account: { id: accountId } } });
      assert.equal(fs.existsSync(fixture.databasePath), false);
      const logout = await fixture.dispatch("/logout", { cookie, body: { expectedAccountId: accountId } });
      assert.equal(logout.status, 204, "legacy logout takes only the account ID");
      await expectSignedOut(fixture.dispatch, cookie);
    } finally {
      service.close();
    }
  });
  test("SQLite default admission keeps native work protected through quarantine and reconciliation", (t) =>
    exerciseDefaultEffectRecovery(t));
  test("SQLite default admission identifies the same nonce after a repeated effect begin", (t) =>
    exerciseDefaultBeginReplay(t));
  test("SQLite default admission orders withdrawal PUT fencing, owner DELETE and exact receipt replay", (t) =>
    exerciseDefaultWithdrawal(t));
  for (const { name, exercise } of defaultWithdrawalHistories) {
    test(`SQLite default admission ${name}`, (t) => exercise(t));
  }
  test("SQLite default admission rejects an in-flight receipt replay after exact logout", (t) =>
    exerciseDefaultWriteRetirement(t));
  for (const disposition of ["compensated", "superseded"]) {
    test(`SQLite default admission correlates ${disposition} departure only after exact logout`, (t) =>
      exerciseDefaultDeparture(t, undefined, disposition));
  }
  for (const held of [false, true]) {
    test(`SQLite default admission preserves Current and exact logout during ${held ? "H1" : "H0"}`, (t) =>
      exerciseDefaultOutage(t, held));
  }
}

module.exports = {
  credentialLookupEnvironment, credentialLookupPublicationTable, credentialLookupRootTable, exerciseCredentialLookupProvisioning,
  accountExitHistories, createLocalDepartedBindingProvider, departedBindingHistories, exerciseDepartedBinding, exerciseOfflineAccountRecovery,
  browserLedger, coldHistories, credentials, defaultWithdrawalHistories, exerciseConsumptionAcknowledgementLoss, exerciseDuplicateAcknowledgementLoss,
  exerciseLostPublications, exerciseOutage, exerciseReservationTransitions, exerciseSelectedPublication,
  exerciseSelectedBinding, exerciseTerminalOutage, histories, publicationHistories, selectedBindingHistories, selectedCredentials, subscriptionHistories,
  exerciseDefaultBeginReplay, exerciseDefaultDeparture, exerciseDefaultEffectRecovery, exerciseDefaultOutage, exerciseDefaultProvisioning,
  exerciseDefaultWithdrawal, exerciseDefaultWriteRetirement,
};
