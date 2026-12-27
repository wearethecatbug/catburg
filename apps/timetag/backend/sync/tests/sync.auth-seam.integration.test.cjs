"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createAuthService } = require("../../auth/service.cjs");
const { closeCachedAuthService, handleAccountRequest, requireVerifiedAccount } = require("../../auth/http.cjs");

const origin = "http://127.0.0.1:3169";

function accountRequest(action, { method = "POST", body, cookie } = {}) {
  return new Request(`${origin}/api/account${action}`, {
    method,
    headers: { host: "127.0.0.1:3169", origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("sync's public auth seam accepts only a verified local session and does not consume the sync body", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "timetag-sync-auth-"));
  const old = Object.fromEntries(["TIMETAG_AUTH_ORIGIN", "TIMETAG_AUTH_DATA_DIR", "TIMETAG_AUTH_PROVIDER"].map((name) => [name, process.env[name]]));
  process.env.TIMETAG_AUTH_ORIGIN = origin;
  process.env.TIMETAG_AUTH_DATA_DIR = root;
  delete process.env.TIMETAG_AUTH_PROVIDER;
  const account = createAuthService({ origin, dataDir: root });
  t.after(() => {
    account.close(); closeCachedAuthService();
    for (const [name, value] of Object.entries(old)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const email = "sync-seam@example.test";
  await account.register({ email, password: "sync-seam-password", name: "Sync Seam" });
  const verification = new URL(account.readLocalOutbox()[0].verificationUrl);
  assert.equal(account.verify({ email, token: new URLSearchParams(verification.hash.slice(1)).get("token") }).state, "verified");

  const login = await handleAccountRequest(accountRequest("/login", { body: { email, password: "sync-seam-password" } }));
  assert.equal(login.status, 204);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const current = await handleAccountRequest(accountRequest("/current", { method: "GET", cookie }));
  const currentBody = await current.json();
  assert.equal(current.status, 200);
  assert.equal(currentBody.account.emailVerified, true);

  const syncRequest = accountRequest("/sync", { body: "malformed sync must remain unread", cookie });
  const verified = await requireVerifiedAccount(syncRequest, { mutation: true });
  assert.deepEqual(verified, { uid: currentBody.account.id, accountId: currentBody.account.id, verified: true });
  assert.equal(syncRequest.bodyUsed, false, "identity/header rejection must precede sync body parsing");

  const logout = await handleAccountRequest(accountRequest("/logout", { body: { expectedAccountId: currentBody.account.id }, cookie }));
  assert.equal(logout.status, 204);
  const afterLogout = await handleAccountRequest(accountRequest("/current", { method: "GET", cookie }));
  assert.equal((await afterLogout.json()).account, null);

  const { handleSyncRequest } = require("../http.cjs");
  const expiredSync = accountRequest("/sync", { body: "must remain unread", cookie });
  const expiredResponse = await handleSyncRequest(expiredSync, { service: { sync: async () => { throw new Error("expired session reached service"); } } });
  assert.equal(expiredResponse.status, 401);
  assert.equal(expiredSync.bodyUsed, false, "expired local session is rejected before sync body parsing");
  const hostileHost = new Request(`${origin}/api/account/sync`, {
    method: "POST",
    headers: { host: "attacker.example.test", origin, "content-type": "application/json", "x-timetag-account": encodeURIComponent(currentBody.account.id), cookie },
    body: "must remain unread",
  });
  const hostileResponse = await handleSyncRequest(hostileHost, { service: { sync: async () => { throw new Error("host mismatch reached service"); } } });
  assert.equal(hostileResponse.status, 403);
  assert.equal(hostileHost.bodyUsed, false, "Host/Origin rejection is also pre-body");
});
