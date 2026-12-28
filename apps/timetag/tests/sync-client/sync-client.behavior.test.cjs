"use strict";

// Independent oracle. It deliberately uses the public
// coordinator contract rather than reducer or persistence implementation.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const AT = "2026-12-26T12:00:00.000Z";

function task(id, title = `Task ${id}`) {
  return { id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", createdAt: AT, updatedAt: AT, reminders: [] };
}
function snapshot(overrides = {}) {
  return { formatVersion: 2, tasks: [task("task-a")], reminders: [{ id: "reminder-a", taskId: "task-a", enabled: true, kind: "scheduled", remote: { state: "active" }, schedule: { cadence: "daily", localDate: "2026-12-26", localTime: "12:00", timeZone: "UTC", nextOccurrenceAt: AT } }], todos: [{ id: "todo-a", title: "Checklist", createdAt: AT, updatedAt: AT, completedAt: null }], workspaceEntries: [{ id: "work", label: "Work" }], ...overrides };
}
function response(request, overrides = {}) {
  return { protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: "cursor-1", changes: [], acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })), conflicts: [], rejected: [], ...overrides };
}
function deferred() { let resolve; let reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; }
async function eventually(predicate, message) {
  for (let attempts = 0; attempts < 80; attempts += 1) { if (predicate()) return; await new Promise((resolve) => setImmediate(resolve)); }
  assert.fail(message);
}
function subject() {
  assert.ok(require("node:fs").existsSync(clientPath), "the public sync coordinator module must be available");
  return loadTypeScriptModule(clientPath);
}

test("local snapshot stays usable during first account bootstrap and never implicitly transfers the guest", async () => {
  const { createSyncCoordinator } = subject();
  const bootstrap = deferred();
  const saves = [];
  const applied = [];
  const coordinator = createSyncCoordinator({
    deviceId: "device-a",
    load: async () => null,
    save: async (uid, state) => saves.push({ uid, state: structuredClone(state) }),
    applyRemote: (value) => applied.push(value),
    clearRemote: () => {},
    transport: { sync: async (request) => { await bootstrap.promise; return response(request); } },
    now: () => AT,
  });
  coordinator.observeLocalSnapshot(snapshot(), "local");
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "bootstrapping" || coordinator.getStatus().kind === "syncing", "verified account must begin a gated bootstrap");
  assert.equal(applied.length, 0, "remote bootstrap cannot replace the first local render before its response");
  assert.equal(saves.length, 0, "guest data must not be silently persisted as account-A data before explicit user transfer");
  bootstrap.resolve();
  await eventually(() => coordinator.getStatus().kind === "idle", "bootstrap completion must settle the coordinator");
  coordinator.dispose();
});

test("outbox is UID-scoped, immutable across retry/restart, and excludes audio or credentials", async () => {
  const { createSyncCoordinator } = subject();
  const durable = new Map();
  const requests = [];
  let online = true;
  const transport = { sync: async (request) => {
    requests.push(structuredClone(request));
    if (online) return response(request);
    throw Object.assign(new Error("offline"), { code: "UNAVAILABLE" });
  } };
  const make = () => createSyncCoordinator({ deviceId: "device-a", transport, load: async (uid) => durable.get(uid) ?? null, save: async (uid, value) => durable.set(uid, structuredClone(value)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT });
  const first = make();
  first.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => first.getStatus().kind === "idle", "a verified account must establish its baseline before account-scoped edits are queued");
  online = false;
  first.observeLocalSnapshot(snapshot({ audio: { credential: "must-never-leave-device" }, pushSubscription: { endpoint: "forbidden" } }), "local");
  await first.retry();
  await eventually(() => durable.has("account-a"), "offline local edit must persist a recoverable account-A outbox");
  const saved = durable.get("account-a");
  assert.ok(saved.pending.length > 0, "a local edit is represented as an operation, not only an optimistic snapshot");
  const serialized = JSON.stringify(saved);
  assert.equal(/credential|pushSubscription|password|firebase|cookie/i.test(serialized), false, "durable sync state must never retain secrets, subscriptions, or audio transport data");
  const beforeRetry = structuredClone(saved.pending);
  await first.retry();
  assert.deepEqual(durable.get("account-a").pending, beforeRetry, "a failed retry must preserve immutable operation identity and base revision");
  first.dispose();
  const restarted = make();
  restarted.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => requests.length >= 2, "restart must resume the saved account-A queue");
  assert.deepEqual(durable.get("account-a").pending, beforeRetry, "restart cannot rewrite an existing unsent operation");
  restarted.observeIdentity({ uid: "account-b", generation: 3, verified: true });
  await restarted.retry();
  assert.equal(durable.has("account-b") && durable.get("account-b").pending.length > 0, false, "A operations must never be copied to B");
  restarted.dispose();
});

test("late account-A response cannot apply after an A/B generation switch", async () => {
  const { createSyncCoordinator } = subject();
  const a = deferred();
  const aStarted = deferred();
  const applied = [];
  const coordinator = createSyncCoordinator({
    deviceId: "device-a", load: async () => null, save: async () => {}, applyRemote: (value) => applied.push(value), clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      if (request.expectedUid === "account-a") { aStarted.resolve(); return a.promise; }
      return response(request, { changes: [{ entity: "task", entityId: "account-b-task", revision: 1, deleted: false, payload: task("account-b-task") }] });
    } },
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 10, verified: true });
  await aStarted.promise;
  coordinator.observeIdentity({ uid: "account-b", generation: 11, verified: true });
  await eventually(() => applied.some((value) => value.tasks?.some((candidate) => candidate.id === "account-b-task")), "the active B response must apply while A remains in flight");
  a.resolve(response({ protocolVersion: 1, requestId: "old", expectedUid: "account-a", deviceId: "device-a", cursor: null, operations: [] }, { changes: [{ entity: "task", entityId: "foreign", revision: 1, deleted: false, payload: task("foreign") }] }));
  await eventually(() => coordinator.getStatus().uid === "account-b", "new generation must remain selected");
  assert.equal(applied.some((value) => value.tasks?.some((candidate) => candidate.id === "foreign")), false, "late A result must not mutate B state");
  coordinator.dispose();
});

test("an edit made while a request is in flight remains a new pending operation", async () => {
  const { createSyncCoordinator } = subject();
  const durable = new Map();
  const requestStarted = deferred();
  const firstPush = deferred();
  const requests = [];
  let delayed = false;
  const coordinator = createSyncCoordinator({
    deviceId: "device-a", load: async (uid) => durable.get(uid) ?? null, save: async (uid, value) => durable.set(uid, structuredClone(value)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      requests.push(structuredClone(request));
      if (request.operations.length > 0 && !delayed) { delayed = true; requestStarted.resolve(request); return firstPush.promise; }
      return response(request);
    } },
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial account baseline must complete before a local mutation");
  coordinator.observeLocalSnapshot(snapshot({ tasks: [task("task-a", "first local title")] }), "local");
  await requestStarted.promise;
  coordinator.observeLocalSnapshot(snapshot({ tasks: [task("task-a", "edited during request")] }), "local");
  firstPush.resolve(response(requests.find((request) => request.operations.length > 0)));
  await coordinator.retry();
  await eventually(() => requests.some((request) => request.operations.some((operation) => operation.entity === "task" && operation.payload?.title === "edited during request")), "the incremental edit must not be swallowed by the acknowledged request");
  coordinator.dispose();
});

test("cursor resync and a semantic conflict preserve pending work and surface explicit state", async () => {
  const { createSyncCoordinator } = subject();
  const durable = new Map();
  const requests = [];
  let call = 0;
  const coordinator = createSyncCoordinator({
    deviceId: "device-a", load: async (uid) => durable.get(uid) ?? null, save: async (uid, value) => durable.set(uid, structuredClone(value)), applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      requests.push(structuredClone(request));
      call += 1;
      if (call === 1) return response(request);
      if (call === 2) throw Object.assign(new Error("cursor expired"), { code: "RESYNC_REQUIRED", retryable: false });
      return response(request, { acknowledgements: [], conflicts: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, baseRevision: operation.baseRevision, serverRecord: { entity: operation.entity, entityId: operation.entityId, revision: 9, deleted: true } })) });
    } },
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial account baseline must complete before a local mutation");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await coordinator.retry();
  await eventually(() => durable.get("account-a")?.pending?.length > 0, "resync requirement must not discard unsent local work");
  await coordinator.retry();
  await eventually(() => requests.slice(2).some((request) => request.cursor === null && request.operations.length === 0), "resync must restart with a null-cursor pull while retaining the durable queue");
  await eventually(() => coordinator.getStatus().kind === "conflict", "semantic conflict must remain explicit rather than auto-resolved");
  assert.ok(durable.get("account-a").pending.length > 0, "conflict keeps the original operation recoverable");
  coordinator.dispose();
});
