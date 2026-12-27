"use strict";

// Opt-in integration oracle for the confirmed guest-transfer boundary.  It
// drives public coordinators through the real route and disposable PostgreSQL
// fixture; without the explicit opt-in it contacts no service or database.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");
const { createSyncPostgresFixture } = require("../../backend/sync/tests/postgres-fixture.cjs");
const { handleSyncRequest } = require("../../backend/sync/http.cjs");

const routePath = path.join(appRoot, "src", "app", "api", "account", "sync", "route.ts");
const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const AT = "2026-12-26T12:00:00.000Z";
const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === "1";

function task(id, title) {
  return {
    id, title, workspace: "work", status: "active", timerMode: "duration",
    remainingSec: 60, originalDurationSec: 60, timerStatus: "paused",
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    createdAt: AT, updatedAt: AT,
  };
}

function guestSnapshot() {
  return {
    formatVersion: 2,
    tasks: [
      task("existing-task", "Guest replacement must conflict"),
      task("unique-task-one", "Guest peer one"),
      task("unique-task-two", "Guest peer two"),
    ],
    reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }],
  };
}

function loadRoute(delegate) {
  assert.ok(fs.existsSync(routePath), "the real Next sync route must be available");
  const source = fs.readFileSync(routePath, "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  const routeRequire = (specifier) => /backend[\\/]sync[\\/]http/.test(specifier) ? { handleSyncRequest: delegate } : require(specifier);
  new Function("exports", "require", "module", "__filename", "__dirname", output)(module.exports, routeRequire, module, routePath, path.dirname(routePath));
  return module.exports.POST;
}

async function eventually(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

test("real PostgreSQL rolls back a mixed guest transfer, then keeps-server peers once across replay", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const POST = loadRoute((input) => handleSyncRequest(input, {
    service: fixture.service,
    requireVerifiedAccount: async (request) => ({ uid: decodeURIComponent(request.headers.get("x-timetag-account")), verified: true }),
  }));
  const { createAccountSyncTransport, createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const delivered = [];
  const fetcher = async (input, init) => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), "http://fixture.test"), init);
    const envelope = JSON.parse(await request.clone().text());
    const response = await POST(request);
    delivered.push({ envelope: structuredClone(envelope), status: response.status });
    return response;
  };
  const transport = createAccountSyncTransport(fetcher);
  const durable = new Map();
  const applied = new Map();
  const coordinators = [];
  t.after(() => { coordinators.forEach((coordinator) => coordinator.dispose()); });
  const makeCoordinator = (deviceId, uid) => {
    const coordinator = createSyncCoordinator({
    deviceId,
    transport,
    load: async (account) => durable.get(`${deviceId}:${account}`) ?? null,
    save: async (account, state) => durable.set(`${deviceId}:${account}`, structuredClone(state)),
    applyRemote: (snapshot) => applied.set(`${deviceId}:${uid}`, structuredClone(snapshot)),
    clearRemote: () => {},
    now: () => AT,
  });
    coordinators.push(coordinator);
    return coordinator;
  };
  const syncUntilIdle = async (coordinator, uid, generation = 1) => {
    coordinator.observeIdentity({ uid, generation, verified: true });
    await eventually(() => coordinator.getStatus().kind === "idle", `${uid} baseline must complete`);
  };
  const accountA = "account-a";
  const seed = await POST(new Request("http://fixture.test/api/account/sync", {
    method: "POST",
    headers: { "content-type": "application/json", "x-timetag-account": accountA },
    body: JSON.stringify({ protocolVersion: 1, requestId: "seed-existing", expectedUid: accountA, deviceId: "seed-device", cursor: null, operations: [{ operationId: "seed-existing-op", entity: "task", kind: "upsert", entityId: "existing-task", baseRevision: null, occurredAt: AT, payload: task("existing-task", "Server version") }] }),
  }));
  assert.equal(seed.status, 200, "fixture must establish the pre-existing server task through the real route");

  const first = makeCoordinator("transfer-device", accountA);
  await syncUntilIdle(first, accountA);
  await assert.rejects(
    first.transferGuestSnapshot(guestSnapshot(), { uid: accountA, generation: 1, transferId: "mixed-guest-transfer" }),
    (error) => error?.code === "CONFLICT",
    "one existing guest task must reject the entire transfer rather than confirm it partially",
  );
  const transferEnvelopes = () => delivered.filter(({ envelope }) => (
    envelope.deviceId === "transfer-device"
    && typeof envelope.transferId === "string"
    && envelope.transferId.length > 0
    && envelope.operations.length > 0
  ));
  const initialTransfer = transferEnvelopes().at(-1);
  assert.equal(initialTransfer?.status, 409, "the real handler must surface the database conflict as 409");
  assert.deepEqual(
    initialTransfer.envelope.operations.filter((operation) => operation.entity === "task").map((operation) => operation.entityId).sort(),
    ["existing-task", "unique-task-one", "unique-task-two"],
    "the rejected batch must contain exactly the three explicitly supplied guest tasks",
  );
  assert.deepEqual(
    initialTransfer.envelope.operations.filter((operation) => operation.entity === "workspace").map((operation) => operation.entityId),
    ["work"],
    "the explicitly supplied work workspace is the one additional guest-transfer operation",
  );
  assert.equal(initialTransfer.envelope.operations.length, 4, "the mixed batch is exactly three supplied tasks plus its supplied workspace");

  const beforeChoice = makeCoordinator("observer-before-choice", accountA);
  await syncUntilIdle(beforeChoice, accountA);
  assert.deepEqual(
    applied.get("observer-before-choice:account-a")?.tasks?.map((entry) => entry.id).sort(),
    ["existing-task"],
    "a second device must not pull any unconfirmed peer from a rolled-back transfer",
  );
  const isolated = makeCoordinator("other-account", "account-b");
  await syncUntilIdle(isolated, "account-b");
  assert.equal(applied.get("other-account:account-b")?.tasks?.length ?? 0, 0, "another verified account cannot pull account A records");

  const conflict = first.getDurableState()?.conflicts?.[0];
  assert.ok(conflict, "the public coordinator state must retain the actionable conflict");
  await first.resolveConflict({ operationId: conflict.operation.operationId, strategy: "server", uid: accountA, generation: 1, serverRevision: conflict.serverRecord.revision });
  await first.transferGuestSnapshot(guestSnapshot(), { uid: accountA, generation: 1, transferId: "mixed-guest-transfer" });
  const transfers = transferEnvelopes();
  assert.equal(transfers.length, 2, "the test fixture's three explicit guest tasks must produce the rejected batch and one explicit keep-server resume");
  const resumed = transfers.at(-1);
  assert.equal(resumed.status, 200, "explicit keep-server resume must be acknowledged by the real route");
  assert.deepEqual(
    resumed.envelope.operations.filter((operation) => operation.entity === "task").map((operation) => operation.entityId).sort(),
    ["unique-task-one", "unique-task-two"],
    "keep-server must resend exactly the two untouched task peers",
  );
  assert.equal(transfers.filter(({ envelope }) => envelope.operations.some((operation) => operation.entityId === "unique-task-one")).length, 2, "the first failed batch and one explicit resume are the only peer submissions");

  const replay = await transport.sync(structuredClone(resumed.envelope));
  assert.deepEqual(
    replay.acknowledgements.map((acknowledgement) => acknowledgement.operationId).sort(),
    resumed.envelope.operations.map((operation) => operation.operationId).sort(),
    "a third replay must acknowledge every and only operation in the resumed batch",
  );
  const observer = makeCoordinator("observer-after-replay", accountA);
  await syncUntilIdle(observer, accountA);
  const observed = applied.get("observer-after-replay:account-a")?.tasks ?? [];
  assert.deepEqual(observed.map((entry) => entry.id).sort(), ["existing-task", "unique-task-one", "unique-task-two"], "a second device pulls the server choice and every untouched peer exactly once");
  assert.equal(observed.filter((entry) => entry.id === "unique-task-one").length, 1, "idempotent replay cannot duplicate a unique peer");
  assert.equal(observed.find((entry) => entry.id === "existing-task")?.title, "Server version", "keep-server preserves the already-confirmed server version");
});
