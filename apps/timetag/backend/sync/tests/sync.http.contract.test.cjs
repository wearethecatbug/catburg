"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { handleSyncRequest } = require("../http.cjs");

function request({ headers = {}, body = "not-json", method = "POST" } = {}) {
  return new Request("https://timetag.example.test/api/account/sync", {
    method,
    headers: { Host: "timetag.example.test", Origin: "https://timetag.example.test", "Content-Type": "application/json", ...headers },
    body: method === "POST" ? body : undefined,
  });
}

async function json(response) {
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
}

function assertTypedClientFailure(result, status) {
  assert.equal(result.status, status);
  assert.equal(typeof result.body.code, "string");
  assert.equal(result.body.retryable, false);
}

test("sync HTTP rejects an account-switch request before parsing its malformed body or reaching service", async () => {
  let reachedService = false;
  const result = await json(await handleSyncRequest(request(), {
    requireVerifiedAccount: async () => ({ uid: "uid-alice", accountId: "uid-alice", verified: true }),
    service: { sync: async () => { reachedService = true; throw new Error("must not run"); } },
  }));
  assert.deepEqual(result, { status: 403, body: { code: "ACTOR_MISMATCH", retryable: false } });
  assert.equal(reachedService, false);
});

test("sync HTTP rejects absent, mismatched, and unverified current accounts without authorizing request-body identity", async () => {
  const options = (account) => ({
    requireVerifiedAccount: async () => account,
    service: { sync: async () => { throw new Error("must not run"); } },
  });
  assert.deepEqual(await json(await handleSyncRequest(request({ headers: { "X-TimeTag-Account": encodeURIComponent("uid-alice") } }), options(null))), { status: 401, body: { code: "ACTOR_MISMATCH", retryable: false } });
  assertTypedClientFailure(await json(await handleSyncRequest(request({ headers: { "X-TimeTag-Account": encodeURIComponent("uid-bob") } }), options({ uid: "uid-alice", accountId: "uid-alice", verified: true }))), 403);
  assertTypedClientFailure(await json(await handleSyncRequest(request({ headers: { "X-TimeTag-Account": encodeURIComponent("uid-alice") } }), options({ uid: "uid-alice", accountId: "uid-alice", verified: false }))), 403);
});

test("sync HTTP validates protocol input after verified identity and before the service", async () => {
  let reachedService = false;
  const result = await json(await handleSyncRequest(request({ headers: { "X-TimeTag-Account": encodeURIComponent("uid-alice") } }), {
    requireVerifiedAccount: async () => ({ uid: "uid-alice", accountId: "uid-alice", verified: true }),
    service: { sync: async () => { reachedService = true; throw new Error("must not run for malformed protocol input"); } },
  }));
  assert.equal(reachedService, false);
  assertTypedClientFailure(result, 400);
});
