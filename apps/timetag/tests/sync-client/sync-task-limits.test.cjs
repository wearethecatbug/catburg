const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createSyncCoordinator } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);
const { encodeSyncRequest, encodeSyncResponse } = loadTypeScriptModule(
  path.join(appRoot, "src", "domain", "sync-contract", "index.cjs"),
);

const AT = "2026-12-27T00:00:00.000Z";

function task(id, title) {
  return {
    id, title, workspace: "work", status: "active", timerMode: "duration",
    remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [],
    createdAt: AT, updatedAt: AT,
  };
}

function snapshot(tasks) {
  return { formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] };
}

function response(request) {
  return encodeSyncResponse({
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [], conflicts: [], rejected: [],
    acknowledgements: request.operations.map((operation, index) => ({
      operationId: operation.operationId, entityId: operation.entityId, revision: index + 1,
    })),
  });
}

async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

function createHarness() {
  const durable = new Map();
  const attempted = [];
  const accepted = [];
  const coordinator = createSyncCoordinator({
    deviceId: "limits-device",
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      attempted.push(structuredClone(request));
      // This is the actual shared wire validator, not a permissive transport stub.
      const decoded = encodeSyncRequest(request);
      accepted.push(structuredClone(decoded));
      return response(decoded);
    } },
  });
  return { coordinator, durable, attempted, accepted };
}

test("a task title of exactly 10,000 characters remains a valid, unmodified sync operation", async (t) => {
  const { coordinator, durable, accepted } = createHarness();
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "the account baseline must complete");
  const title = "x".repeat(10_000);
  coordinator.observeLocalSnapshot(snapshot([task("limit-task", title)]), "local");

  await eventually(
    () => accepted.some((request) => request.operations.some((operation) => operation.entityId === "limit-task")),
    "the boundary-length task must reach the real wire validator",
  );
  await eventually(() => durable.get("account-a")?.pending.length === 0, "the valid boundary operation must be acknowledged");
  const operation = accepted.flatMap((request) => request.operations).find((candidate) => candidate.entityId === "limit-task");
  assert.equal(operation.payload.title.length, 10_000, "the client must not truncate a valid boundary title");
  assert.equal(operation.payload.title, title, "the acknowledged payload preserves the exact title");
});

test("an oversized task never poisons the durable outbox and later valid edits recover", async (t) => {
  const { coordinator, durable, attempted, accepted } = createHarness();
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "the account baseline must complete");
  const oversized = "o".repeat(10_001);
  coordinator.observeLocalSnapshot(snapshot([
    task("oversized-task", oversized),
    task("independent-task", "Independent valid edit"),
  ]), "local");

  await eventually(
    () => accepted.some((request) => request.operations.some((operation) => operation.entityId === "independent-task")),
    "an invalid task must not prevent an unrelated valid edit from synchronizing",
  );
  assert.equal(
    attempted.some((request) => request.operations.some((operation) => operation.entityId === "oversized-task")),
    false,
    "an oversized task operation must not reach the transport/wire boundary",
  );
  assert.equal(
    durable.get("account-a").pending.some((operation) => operation.entityId === "oversized-task"),
    false,
    "an oversized task operation must not become durable outbox state",
  );

  const shortened = "s".repeat(10_000);
  coordinator.observeLocalSnapshot(snapshot([
    task("oversized-task", shortened),
    task("independent-task", "Independent later edit"),
  ]), "local");
  await eventually(
    () => accepted.flatMap((request) => request.operations).some((operation) => operation.entityId === "oversized-task" && operation.payload.title === shortened),
    "shortening the rejected task to the boundary must create a valid new operation",
  );
  await eventually(
    () => accepted.flatMap((request) => request.operations).some((operation) => operation.entityId === "independent-task" && operation.payload.title === "Independent later edit"),
    "a later unrelated edit must still synchronize after recovery",
  );
  await eventually(() => durable.get("account-a")?.pending.length === 0, "all valid recovery operations must acknowledge");
  assert.equal(
    accepted.flatMap((request) => request.operations).some((operation) => operation.entityId === "oversized-task" && operation.payload.title === oversized),
    false,
    "recovery must not silently truncate and send the original invalid title",
  );
});
