"use strict";

// Independent behavioral oracle. It uses only the public
// coordinator, injected durable storage, and a synthetic transport.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const persistencePath = path.join(appRoot, "src", "store", "task.persistence.ts");
const contractPath = path.join(appRoot, "src", "domain", "sync-contract", "index.cjs");
const AT = "2026-12-26T20:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function task(id, title, workspace = "work") {
  return { id, title, workspace, status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "paused", timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false }, reminders: [], createdAt: AT, updatedAt: AT };
}

function guestSnapshot() {
  return {
    formatVersion: 2,
    tasks: [task("guest-work", "Guest work", "work"), task("guest-home", "Guest home", "home"), task("guest-custom", "Guest custom", "studio")],
    todos: [{ id: "guest-todo", title: "Guest todo", createdAt: AT, updatedAt: AT, completedAt: null }],
    reminders: [{ id: "guest-reminder", title: "Guest reminder", taskId: "guest-work", enabled: true, kind: "scheduled", remote: { state: "active" }, schedule: { cadence: "daily", localDate: "2026-12-27", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-27T09:00:00.000Z" } }],
    workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }, { id: "studio", label: "Studio" }],
  };
}

function response(request, extra = {}) {
  const envelope = {
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [],
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    conflicts: [], rejected: [], ...extra,
  };
  // A transfer acknowledgement is meaningful only when it confirms its exact
  // root/batch id; ordinary sync acknowledgements intentionally omit it.
  if (request.transferId !== undefined && envelope.transferId === undefined) envelope.transferId = request.transferId;
  return loadTypeScriptModule(contractPath).decodeSyncResponse(envelope);
}

function checkedGuestSnapshot() {
  const snapshot = guestSnapshot();
  const persistence = loadTypeScriptModule(persistencePath);
  const portable = persistence.createPortableTaskSnapshot(snapshot.tasks, snapshot.reminders, snapshot.todos);
  assert.ok(persistence.restorePortableTaskSnapshot(portable), "guest fixture must be a restorable public TaskSnapshot before coordinator behavior is tested");
  return snapshot;
}

function makeHarness({ transport, durable = new Map(), applied = [] } = {}) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const coordinator = createSyncCoordinator({
    deviceId: "f2-device", transport: transport ?? { sync: async (request) => response(request) },
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
  });
  return { coordinator, durable, applied };
}

async function bootstrap(coordinator, uid = "account-a", generation = 1) {
  coordinator.observeIdentity({ uid, generation, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "account bootstrap must settle before an explicit transfer");
}

test("confirmed guest transfer is target-account scoped, covers work/home/all/custom, and is duplicate-free on replay", async () => {
  const received = new Map();
  const transferCalls = [];
  const transport = { sync: async (request) => {
    if (request.transferId !== undefined) transferCalls.push(structuredClone(request));
    const account = received.get(request.expectedUid) ?? new Map();
    for (const operation of request.operations) account.set(operation.operationId, operation);
    received.set(request.expectedUid, account);
    return response(request);
  } };
  const { coordinator, durable } = makeHarness({ transport });
  const guest = checkedGuestSnapshot();
  await bootstrap(coordinator);

  await coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: "guest-transfer-1" });
  await coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: "guest-transfer-1" });

  const operations = [...received.get("account-a").values()];
  const entities = operations.map((operation) => `${operation.entity}:${operation.entityId}`);
  for (const expected of ["task:guest-work", "task:guest-home", "task:guest-custom", "todo:guest-todo", "reminder:guest-reminder", "workspace:studio"]) assert.ok(entities.includes(expected), `confirmed transfer must include ${expected}`);
  assert.equal(transferCalls.length, 1, "a confirmed transfer reaches the raw transport exactly once before acknowledgement");
  const transportedOperations = transferCalls.flatMap((request) => request.operations);
  assert.deepEqual(transportedOperations.map((operation) => `${operation.entity}:${operation.entityId}`).sort(), ["reminder:guest-reminder", "task:guest-custom", "task:guest-home", "task:guest-work", "todo:guest-todo", "workspace:home", "workspace:studio", "workspace:work"], "one raw transfer call contains exactly one operation for each guest entity, including every workspace needed by those tasks");
  assert.equal(new Set(transportedOperations.map((operation) => operation.operationId)).size, transportedOperations.length, "the raw transport must not hide duplicate operation identities behind a Map");
  assert.ok(durable.get("account-a")?.completedTransferIds?.includes("guest-transfer-1"), "acknowledged transfer identity survives without retaining an in-flight guest batch");
  assert.equal(transferCalls.length, 1, "the acknowledged replay performs no extra raw transport operation");
  coordinator.dispose();
});

test("lost transfer acknowledgement preserves guest source until a reload can replay the identical transfer without duplication", async () => {
  const durable = new Map();
  const guest = checkedGuestSnapshot();
  const received = new Map();
  const sentOperationIds = [];
  let originalOperationIds = [];
  let networkCalls = 0;
  let loseFirstTransferAck = true;
  const transport = { sync: async (request) => {
    networkCalls += 1;
    const seen = received.get(request.expectedUid) ?? new Set();
    for (const operation of request.operations) { seen.add(operation.operationId); sentOperationIds.push(operation.operationId); }
    received.set(request.expectedUid, seen);
    if (request.operations.length && loseFirstTransferAck) { originalOperationIds = request.operations.map((operation) => operation.operationId); loseFirstTransferAck = false; throw Object.assign(new Error("lost acknowledgement"), { code: "UNAVAILABLE", retryable: true }); }
    return response(request);
  } };
  const first = makeHarness({ transport, durable }).coordinator;
  await bootstrap(first);
  await assert.rejects(
    first.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: "lost-ack-transfer" }),
    (error) => error?.code === "UNAVAILABLE",
    "a lost confirmation cannot be treated as a durable completed transfer",
  );
  assert.equal(first.getDurableState()?.guestTransfer?.rootTransferId, "lost-ack-transfer", "lost ACK must retain the same transfer identity for recovery");
  first.dispose();

  const second = makeHarness({ transport, durable }).coordinator;
  await bootstrap(second, "account-a", 2);
  await second.transferGuestSnapshot(guest, { uid: "account-a", generation: 2, transferId: "lost-ack-transfer" });
  assert.ok(sentOperationIds.every((operationId) => originalOperationIds.includes(operationId)), "recovery may redeliver the original operation, but it must not manufacture another identity");
  assert.ok(second.getDurableState()?.completedTransferIds?.includes("lost-ack-transfer"), "the successful replay records its completed transfer identity");
  const callsAfterAcknowledgedReplay = networkCalls;
  await second.transferGuestSnapshot(guest, { uid: "account-a", generation: 2, transferId: "lost-ack-transfer" });
  assert.equal(networkCalls, callsAfterAcknowledgedReplay, "a third call for an acknowledged transfer is a local no-op, not another network write");
  second.dispose();
});

test("an obsolete A transfer acknowledgement cannot transfer, apply, queue, or preview anything into account B", { timeout: 3000 }, async () => {
  let releaseA;
  const aAck = new Promise((resolve) => { releaseA = resolve; });
  let signalAStarted;
  const aStarted = new Promise((resolve) => { signalAStarted = resolve; });
  const { coordinator, durable, applied } = makeHarness({ transport: { sync: async (request) => {
    if (request.expectedUid === "account-a" && request.operations.length) { signalAStarted(); await aAck; return response(request); }
    return response(request);
  } } });
  await bootstrap(coordinator, "account-a", 1);
  const transferring = coordinator.transferGuestSnapshot(checkedGuestSnapshot(), { uid: "account-a", generation: 1, transferId: "stale-a" });
  const terminal = transferring.then(
    () => ({ kind: "completed" }),
    (error) => ({ kind: "rejected", error }),
  );
  let startTimeout;
  try {
    const firstOutcome = await Promise.race([
      aStarted.then(() => ({ kind: "started" })),
      terminal,
      new Promise((resolve) => { startTimeout = setTimeout(() => resolve({ kind: "timed-out" }), 1000); }),
    ]);
    assert.equal(firstOutcome.kind, "started", `A transfer must reach transport before the identity switch; received ${firstOutcome.kind}${firstOutcome.error?.code ? ` (${firstOutcome.error.code})` : ""}`);
  } finally {
    clearTimeout(startTimeout);
  }
  coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
  await eventually(() => coordinator.getStatus().uid === "account-b" && coordinator.getStatus().kind === "idle", "B must become current while A confirmation is pending");
  releaseA();
  await assert.rejects(transferring, (error) => error?.code === "ACTOR_MISMATCH", "an acknowledgement released after B is idle must reject as obsolete instead of being swallowed");
  assert.equal(durable.has("account-b") && JSON.stringify(durable.get("account-b")).includes("guest-work"), false, "stale A acknowledgement cannot write guest data into B durable state");
  assert.equal(applied.some((snapshot) => snapshot.tasks?.some((entry) => entry.id === "guest-work")), false, "stale A acknowledgement cannot render A guest data under B");
  coordinator.dispose();
});

test("real conflict exposes both versions; local/server/both require current UID, generation, and revision and never resurrect a deletion", async () => {
  const requests = [];
  let conflictRequest;
  const serverDeleted = { entity: "task", entityId: "gone", revision: 7, deleted: true };
  const { coordinator } = makeHarness({ transport: { sync: async (request) => {
    requests.push(structuredClone(request));
    if (request.operations.length && !conflictRequest) {
      conflictRequest = request;
      const operation = request.operations[0];
      return response(request, { acknowledgements: [], conflicts: [{ operationId: operation.operationId, entityId: "gone", baseRevision: operation.baseRevision, serverRecord: serverDeleted }] });
    }
    return response(request);
  } } });
  await bootstrap(coordinator);
  coordinator.observeLocalSnapshot({ formatVersion: 2, tasks: [task("gone", "locally edited before delete")], reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }] }, "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "a typed server conflict must be explicit instead of an implicit overwrite");
  const conflict = coordinator.getDurableState()?.conflicts?.[0];
  assert.ok(conflict?.operation && conflict.serverRecord, "the public durable state must retain both local operation and server record");
  await assert.rejects(() => coordinator.resolveConflict({ operationId: conflict.operation.operationId, strategy: "both", uid: "account-a", generation: 2, serverRevision: 7 }), /generation|stale|identity|actor/i, "a stale displayed generation must not make a conflict decision");
  const requestsBeforeResolution = requests.length;
  await coordinator.resolveConflict({ operationId: conflict.operation.operationId, strategy: "server", uid: "account-a", generation: 1, serverRevision: 7 });
  assert.equal(requests.slice(requestsBeforeResolution).some((request) => request.operations.some((operation) => operation.entityId === "gone" && operation.kind === "upsert")), false, "choosing a server tombstone must not silently resurrect the deleted task");
  coordinator.dispose();
});

test("keep-local and save-both resolve a real conflict through distinct public choices", async () => {
  for (const strategy of ["local", "both"]) {
    const requests = [];
    let firstWrite = true;
    const { coordinator } = makeHarness({ transport: { sync: async (request) => {
      requests.push(structuredClone(request));
      if (request.operations.length && firstWrite) {
        firstWrite = false;
        const operation = request.operations[0];
        return response(request, { acknowledgements: [], conflicts: [{ operationId: operation.operationId, entityId: "conflicted", baseRevision: operation.baseRevision, serverRecord: { entity: "task", entityId: "conflicted", revision: 4, deleted: true } }] });
      }
      return response(request);
    } } });
    await bootstrap(coordinator);
    coordinator.observeLocalSnapshot({ formatVersion: 2, tasks: [task("conflicted", "local version")], reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }] }, "local");
    await eventually(() => coordinator.getStatus().kind === "conflict", `${strategy} scenario must start from a visible real conflict`);
    const conflict = coordinator.getDurableState().conflicts[0];
    await coordinator.resolveConflict({ operationId: conflict.operation.operationId, strategy, uid: "account-a", generation: 1, serverRevision: 4 });
    assert.equal(coordinator.getDurableState().conflicts.length, 0, `${strategy} must consume exactly the displayed conflict`);
    const resolutionWrites = requests.slice(2).flatMap((request) => request.operations);
    assert.ok(resolutionWrites.length > 0, `${strategy} requires an explicit resolution write, not an implicit overwrite`);
    if (strategy === "both") assert.ok(resolutionWrites.some((operation) => operation.entityId !== "conflicted"), "save-both must produce a distinct copy instead of silently choosing one revision");
    coordinator.dispose();
  }
});
