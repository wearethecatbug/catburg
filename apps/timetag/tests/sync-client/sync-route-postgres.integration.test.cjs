"use strict";

// Opt-in only: requires the existing fixture's explicit disposable-loopback
// guard.  No service, database, or credential is contacted by default.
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
function task(id, title = `Task ${id}`) { return { id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", createdAt: "2026-12-26T12:00:00.000Z", updatedAt: "2026-12-26T12:00:00.000Z" }; }
function request(uid, operation) { return new Request("http://fixture.test/api/account/sync", { method: "POST", headers: { "content-type": "application/json", "x-timetag-account": encodeURIComponent(uid) }, body: JSON.stringify({ protocolVersion: 1, requestId: `request-${operation.operationId}`, expectedUid: uid, deviceId: "device-a", cursor: null, operations: [operation] }) }); }
function snapshot() {
  return {
    formatVersion: 2,
    tasks: [{ ...task("task-a", "Created on device one"), reminders: [] }],
    reminders: [{ id: "reminder-a", taskId: "task-a", enabled: true, kind: "scheduled", remote: { state: "active" }, schedule: { cadence: "daily", localDate: "2026-12-26", localTime: "12:00", timeZone: "UTC", nextOccurrenceAt: AT } }],
    todos: [{ id: "todo-a", title: "Device one todo", createdAt: AT, updatedAt: AT, completedAt: null }],
    workspaceEntries: [{ id: "work", label: "Work" }, { id: "focus", label: "Focus" }],
  };
}
function eventually(predicate, message, timeoutMs = 3000) {
  return (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(message);
  })();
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
const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === "1";
test("real thin Next adapter preserves two-client task/todo/workspace/reminder isolation", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const POST = loadRoute((input) => handleSyncRequest(input, { service: fixture.service, requireVerifiedAccount: async () => ({ uid: "account-a", verified: true }) }));
  const upsert = (entity, entityId, payload) => ({ operationId: `${entity}-a-1`, entity, kind: "upsert", entityId, baseRevision: null, occurredAt: "2026-12-26T12:00:00.000Z", payload });
  const cases = [
    upsert("task", "task-a", task("task-a")),
    upsert("todo", "todo-a", { id: "todo-a", title: "Checklist", createdAt: "2026-12-26T12:00:00.000Z", updatedAt: "2026-12-26T12:00:00.000Z", completedAt: null }),
    upsert("workspace", "focus", { id: "focus", label: "Focus" }),
    upsert("reminder", "reminder-a", { id: "reminder-a", taskId: "task-a", enabled: true, kind: "scheduled", state: "active", schedule: { cadence: "daily", localDate: "2026-12-26", localTime: "12:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-26T12:00:00.000Z" } }),
  ];
  for (const operation of cases) { const result = await POST(request("account-a", operation)); assert.equal(result.status, 200, `${operation.entity} crosses the real adapter`); }
  const forbidden = await POST(new Request("http://fixture.test/api/account/sync", { method: "POST", headers: { "content-type": "application/json", "x-timetag-account": "account-b" }, body: JSON.stringify({ protocolVersion: 1, requestId: "foreign", expectedUid: "account-b", deviceId: "device-b", cursor: null, operations: [] }) }));
  assert.equal(forbidden.status, 403, "adapter delegates verified identity and rejects a client-selected foreign account");
  const anonymous = await loadRoute((input) => handleSyncRequest(input, { service: fixture.service, requireVerifiedAccount: async () => null }))(request("account-a", cases[0]));
  assert.equal(anonymous.status, 401, "adapter reports unauthenticated callers as 401 before accepting a sync envelope");
  const retry = await POST(request("account-a", cases[0]));
  assert.equal(retry.status, 200, "same operation id is idempotently retryable after a restart boundary");
  const conflict = await POST(request("account-a", { ...cases[0], operationId: "task-a-stale-write", payload: task("task-a", "stale overwrite") }));
  assert.equal(conflict.status, 409, "a distinct stale null-base write must surface as a semantic conflict");
});

test("real client coordinators recover a lost acknowledgement and pull task, todo, reminder and workspace on another device", { skip: enabled ? false : "requires explicit disposable PostgreSQL fixture environment" }, async (t) => {
  const fixture = await createSyncPostgresFixture(t);
  const POST = loadRoute((input) => handleSyncRequest(input, {
    service: fixture.service,
    requireVerifiedAccount: async () => ({ uid: "account-a", verified: true }),
  }));
  const { createAccountSyncTransport, createSyncCoordinator } = loadTypeScriptModule(clientPath);
  let loseNextAcknowledgement = true;
  let lostAcknowledgement = false;
  let lostOperationIds = [];
  let deviceTwoEditAccepted = false;
  const requests = [];
  const fetcher = async (input, init) => {
    const candidate = input instanceof Request ? input : new Request(new URL(String(input), "http://fixture.test"), init);
    const body = JSON.parse(await candidate.clone().text());
    const response = await POST(candidate);
    requests.push({ body: structuredClone(body), status: response.status });
    if (body.operations.length > 0) assert.equal(response.status, 200, "the real server must commit the write before its acknowledgement can be lost");
    if (response.status === 200 && body.deviceId === "device-two" && body.operations.some((operation) => operation.entity === "task" && operation.payload?.title === "Edited on device two")) deviceTwoEditAccepted = true;
    if (loseNextAcknowledgement && body.operations.length > 0) {
      loseNextAcknowledgement = false;
      lostAcknowledgement = true;
      lostOperationIds = body.operations.map((operation) => operation.operationId);
      await response.clone().text(); // The server committed it; only the client response is lost.
      throw Object.assign(new Error("lost acknowledgement"), { code: "UNAVAILABLE" });
    }
    return response;
  };
  const durable = new Map();
  const make = (deviceId, applied) => createSyncCoordinator({
    deviceId,
    transport: createAccountSyncTransport(fetcher),
    load: async (uid) => durable.get(`${deviceId}:${uid}`) ?? null,
    save: async (uid, state) => durable.set(`${deviceId}:${uid}`, structuredClone(state)),
    applyRemote: (value) => applied.push(structuredClone(value)),
    clearRemote: () => {},
    now: () => AT,
  });
  const deviceOneApplied = [];
  const first = make("device-one", deviceOneApplied);
  first.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => first.getStatus().kind === "idle", "device one must establish an account baseline");
  first.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => lostAcknowledgement && first.getStatus().kind === "offline" && durable.get("device-one:account-a")?.pending?.length > 0, "lost acknowledgement must leave device one's committed-but-unacknowledged operations recoverable while offline");
  assert.ok(lostOperationIds.length > 0, "the lost response must correspond to concrete immutable operations");
  first.dispose();
  const restartedApplied = [];
  const restarted = make("device-one", restartedApplied);
  restarted.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => restarted.getStatus().kind === "idle" && durable.get("device-one:account-a")?.pending?.length === 0, "restart must retry the exact pending operations until the real server acknowledges them");
  const deviceTwoApplied = [];
  const second = make("device-two", deviceTwoApplied);
  second.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => deviceTwoApplied.some((value) => value.tasks?.some((entry) => entry.id === "task-a") && value.todos?.some((entry) => entry.id === "todo-a") && value.reminders?.some((entry) => entry.id === "reminder-a") && value.workspaceEntries?.some((entry) => entry.id === "focus")), "device two must receive every supported persisted entity through the real route");
  assert.equal(deviceTwoApplied.some((value) => value.reminders?.some((entry) => Object.hasOwn(entry, "state"))), false, "DTO state must project into the local ReminderRecord remote field rather than leak as a top-level field");
  const editedByTwo = snapshot();
  editedByTwo.tasks = [{ ...editedByTwo.tasks[0], title: "Edited on device two" }];
  second.observeLocalSnapshot(editedByTwo, "local");
  await eventually(() => deviceTwoEditAccepted, "device two's edit must be accepted by the real server");
  assert.ok(requests.filter(({ body, status }) => status === 200 && body.deviceId === "device-one" && body.operations.length === lostOperationIds.length && body.operations.every((operation, index) => operation.operationId === lostOperationIds[index])).length >= 2, "restart must retry the original immutable operation IDs, not manufacture replacements");
  await restarted.retry();
  await eventually(() => restartedApplied.some((value) => value.tasks?.some((entry) => entry.id === "task-a" && entry.title === "Edited on device two")), "restarted device one must pull device two's accepted edit");
  restarted.dispose();
  second.dispose();
});
