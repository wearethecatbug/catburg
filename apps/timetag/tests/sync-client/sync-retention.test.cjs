"use strict";

// Independent retention oracle: exercises only the public coordinator and
// account transport boundary. No database, service, or credential is used.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createAccountSyncTransport, createSyncCoordinator } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);

const AT = "2026-12-26T12:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));

function eventually(predicate, message, timeoutMs = 2500) {
  return (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await tick();
    }
    assert.fail(message);
  })();
}

function task(id, title = "Local edit") {
  return { id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT };
}

function snapshot(title = "Local edit") {
  return { formatVersion: 2, tasks: [task("retained-task", title)], reminders: [], todos: [], workspaceEntries: [] };
}

function ok(request, overrides = {}) {
  return {
    protocolVersion: 1,
    requestId: request.requestId,
    expectedUid: request.expectedUid,
    deviceId: request.deviceId,
    cursor: "cursor-current",
    changes: [],
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    conflicts: [],
    rejected: [],
    ...overrides,
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function resyncRequired() {
  // A stale retained operation is refused as HTTP 409 + RESYNC_REQUIRED.
  return json({ code: "RESYNC_REQUIRED", retryable: false }, 409);
}

function createHarness(fetcher, durable = new Map()) {
  const coordinator = createSyncCoordinator({
    deviceId: "retention-device",
    transport: createAccountSyncTransport(fetcher),
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {},
    clearRemote: () => {},
    now: () => AT,
  });
  return { coordinator, durable };
}

test("retention 409 reaches a finite conflict, preserves the immutable edit, and a restart cannot resurrect it", async (t) => {
  const durable = new Map();
  const requests = [];
  let calls = 0;
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    calls += 1;
    if (calls > 6) throw new Error("synthetic cutoff: coordinator retried retention beyond its bounded resolution");
    if (request.operations.length > 0) return resyncRequired();
    return json(ok(request));
  };
  const first = createHarness(fetcher, durable).coordinator;
  t.after(() => first.dispose());
  first.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => first.getStatus().kind === "idle", "initial empty baseline must succeed");
  first.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => first.getStatus().kind === "conflict", "a second retention refusal after the clean baseline must require an explicit user resolution");

  const blocked = durable.get("account-a");
  assert.equal(calls <= 6, true, "retention recovery must be bounded, never spin");
  assert.equal(blocked.pending.length, 1, "retention cannot discard the local edit");
  const immutablePending = structuredClone(blocked.pending);
  assert.ok(blocked.blockedOperationIds?.includes(immutablePending[0].operationId), "the exhausted operation must remain explicitly blocked until the user resolves it");
  assert.deepEqual(requests.filter((request) => request.operations.length === 0).map((request) => request.cursor), [null, null], "only clean baseline pulls may follow a stale retained operation");
  assert.equal(requests.filter((request) => request.operations.length > 0).length, 2, "one post-resync retry is the complete bounded budget");
  first.dispose();

  const callsBeforeRestart = calls;
  const restarted = createHarness(fetcher, durable).coordinator;
  t.after(() => restarted.dispose());
  restarted.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => restarted.getStatus().kind === "conflict", "restart must preserve the explicit unresolved retention state");
  assert.equal(calls, callsBeforeRestart, "restart cannot automatically resend an exhausted retained operation");
  assert.deepEqual(durable.get("account-a").pending, immutablePending, "restart cannot replace, acknowledge, or resurrect the retained local edit");
  restarted.dispose();
});

test("one retention 409, clean baseline, and acknowledged immutable retry succeeds", async () => {
  const requests = [];
  let operationAttempts = 0;
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: explicit copy synchronization retried beyond its bounded budget");
    if (request.operations.length === 0) return json(ok(request));
    operationAttempts += 1;
    return operationAttempts === 1 ? resyncRequired() : json(ok(request));
  };
  const { coordinator, durable } = createHarness(fetcher);
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial empty baseline must succeed");
  coordinator.observeLocalSnapshot(snapshot("Acknowledged after resync"), "local");
  await eventually(() => operationAttempts === 2 && coordinator.getStatus().kind === "idle" && durable.get("account-a")?.pending?.length === 0, "one clean rebaseline may retry and acknowledge the same pending operation");

  const operationRequests = requests.filter((request) => request.operations.length > 0);
  assert.equal(operationRequests.length, 2, "the positive path performs exactly one retry after retention recovery");
  assert.equal(operationRequests[0].operations[0].operationId, operationRequests[1].operations[0].operationId, "the acknowledgement must correspond to the original immutable operation");
  assert.ok(requests.some((request) => request.operations.length === 0 && request.cursor === null && requests.indexOf(request) > 0), "the retry is fenced by a clean null-cursor baseline pull");
  coordinator.dispose();
});

test("a whole HTTP 409 rebases mixed local edits, blocks only the expired one, and sends the later edit", async (t) => {
  const durable = new Map();
  const requests = [];
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: mixed retention recovery retried beyond its bounded per-operation budget");
    if (request.operations.some((operation) => operation.entityId === "retained-task")) return resyncRequired();
    return json(ok(request));
  };
  const { coordinator } = createHarness(fetcher, durable);
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial baseline must succeed");
  coordinator.observeLocalSnapshot({ ...snapshot(), tasks: [task("retained-task", "Retained"), task("other-task", "Independent")] }, "local");
  await eventually(() => requests.some((request) => request.operations.length === 1 && request.operations[0].entityId === "other-task") && durable.get("account-a")?.pending?.length === 1, "only the expired operation remains while an independent later edit synchronizes");

  const operationRequests = requests.filter((request) => request.operations.length > 0);
  assert.equal(operationRequests[0].operations.length, 2, "the first transport batch contains both local edits");
  const oldAttempts = operationRequests.flatMap((request) => request.operations.filter((operation) => operation.entityId === "retained-task"));
  const freshAttempts = operationRequests.flatMap((request) => request.operations.filter((operation) => operation.entityId === "other-task"));
  const initialMixedRequest = requests.findIndex((request) => request.operations.length === 2);
  const firstSingletonRetry = requests.findIndex((request, index) => index > initialMixedRequest && request.operations.length === 1);
  assert.equal(oldAttempts.length, 2, "the expired operation gets only its one immutable singleton retry after the clean pull");
  assert.equal(freshAttempts.length, 2, "the independent edit is retried as its own immutable singleton after the mixed refusal");
  assert.deepEqual(oldAttempts[1], oldAttempts[0], "the expired singleton retry retains its exact immutable operation");
  assert.deepEqual(freshAttempts[1], freshAttempts[0], "the valid singleton retry retains its exact immutable operation");
  assert.equal(operationRequests.slice(1).every((request) => request.operations.length === 1), true, "each replay after the rejected mixed batch must be an immutable singleton");
  assert.equal(requests.slice(initialMixedRequest + 1, firstSingletonRetry).filter((request) => request.operations.length === 0 && request.cursor === null).length, 1, "exactly one null-cursor pull fences the rejected mixed batch before its singleton retries");
  assert.deepEqual(durable.get("account-a").pending.map((operation) => operation.operationId), [oldAttempts[0].operationId], "only the expired operation stays pending for an explicit user decision");
  coordinator.dispose();
});

test("a blocked original keeps the latest local edit while one explicit fresh-id copy is uploadable exactly once", async (t) => {
  const durable = new Map();
  const requests = [];
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: lost-ack recovery retried beyond its bounded budget");
    if (request.operations.length === 0) return json(ok(request));
    if (request.operations.some((operation) => operation.entityId === "retained-task")) return resyncRequired();
    return json(ok(request));
  };
  const { coordinator } = createHarness(fetcher, durable);
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial baseline must succeed");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "the expired original must become explicitly blocked");

  const original = structuredClone(durable.get("account-a").pending[0]);
  coordinator.observeLocalSnapshot(snapshot("Latest blocked edit"), "local");
  await tick();
  assert.equal(requests.flatMap((request) => request.operations).filter((operation) => operation.operationId === original.operationId).length, 2, "editing a blocked original cannot repost or bypass its exhausted immutable operation");
  await Promise.all([
    coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
    coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
  ]);
  await eventually(() => requests.flatMap((request) => request.operations).some((operation) => operation.entityId !== "retained-task"), "the explicit copy must be eligible for upload without reviving the expired original");

  const retained = durable.get("account-a");
  const copiedRequests = requests.flatMap((request) => request.operations).filter((operation) => operation.entityId !== "retained-task");
  assert.equal(copiedRequests.length, 1, "double submit or a lost acknowledgement must create only one copy operation");
  assert.notEqual(copiedRequests[0].operationId, original.operationId, "the copy needs a new immutable operation id");
  assert.notEqual(copiedRequests[0].entityId, original.entityId, "the copy needs a new task id, never the purged server id");
  const retainedOriginals = retained.expiredTaskCopies.filter((copy) => copy.originalOperationId === original.operationId);
  assert.equal(retainedOriginals.length, 1, "the original expired operation is retained exactly once in the durable archive even when its task is no longer visible");
  assert.equal(retainedOriginals[0].copyOperationId, copiedRequests[0].operationId, "the durable archive binds the retained original to the one explicit copy operation");
  assert.equal(retainedOriginals[0].originalOperation.payload.title, "Latest blocked edit", "the durable original captures the latest blocked local edit instead of a stale version");
  const copiedTasks = retained.snapshot.tasks.filter((task) => task.id === copiedRequests[0].entityId);
  assert.equal(copiedTasks.length, 1, "the new copy has exactly one durable task record without requiring the archived original to remain visible");
  assert.equal(copiedTasks[0].title, "Latest blocked edit", "the explicit copy receives the latest blocked local title");
  assert.equal(JSON.stringify(copiedRequests[0]).includes("Latest blocked edit"), true, "the copy operation carries the latest blocked local edit");
  assert.equal(requests.flatMap((request) => request.operations).filter((operation) => operation.operationId === original.operationId).length, 2, "a later explicit copy cannot resend stale edits through the expired operation id");
  coordinator.dispose();
});

test("deferring an expired operation does not block a later independent local edit", async (t) => {
  const durable = new Map();
  const requests = [];
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: a deferred expired operation must not cause a retry loop");
    if (request.operations.some((operation) => operation.entityId === "retained-task")) return resyncRequired();
    return json(ok(request));
  };
  const { coordinator } = createHarness(fetcher, durable);
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial baseline must succeed");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "the original must be visibly deferred for explicit user action");

  coordinator.observeLocalSnapshot({ ...snapshot(), tasks: [task("retained-task"), task("later-task", "Later") ] }, "local");
  await eventually(() => requests.some((request) => request.operations.length === 1 && request.operations[0].entityId === "later-task") && durable.get("account-a")?.pending?.length === 1, "a later independent edit must submit and acknowledge while the expired one remains local");
  assert.equal(durable.get("account-a").pending[0].entityId, "retained-task", "only the explicitly deferred expired operation remains pending");
  coordinator.dispose();
});

test("a deferred old operation stays blocked while a new operation gets one 409 rebase and acknowledgement", async (t) => {
  const durable = new Map();
  const requests = [];
  let newOperationAttempts = 0;
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: a deferred operation must not block a bounded retry for a later edit");
    if (request.operations.length === 0) return json(ok(request));
    if (request.operations.some((operation) => operation.entityId === "retained-task")) return resyncRequired();
    newOperationAttempts += 1;
    return newOperationAttempts === 1 ? resyncRequired() : json(ok(request));
  };
  const { coordinator } = createHarness(fetcher, durable);
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial baseline must succeed");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "the old operation must be deferred before the independent edit begins");

  const oldOperation = structuredClone(durable.get("account-a").pending[0]);
  coordinator.observeLocalSnapshot({ ...snapshot(), tasks: [task("retained-task"), task("later-task", "Later")] }, "local");
  await eventually(
    () => newOperationAttempts === 2 && durable.get("account-a")?.pending?.length === 1,
    "the new operation must get one clean rebase and one immutable acknowledged retry without unblocking the old operation",
  );

  const oldAttempts = requests.flatMap((request) => request.operations).filter((operation) => operation.operationId === oldOperation.operationId);
  const newAttempts = requests.flatMap((request) => request.operations).filter((operation) => operation.entityId === "later-task");
  const firstNewRequest = requests.findIndex((request) => request.operations.some((operation) => operation.entityId === "later-task"));
  const secondNewRequest = requests.findIndex((request, index) => index > firstNewRequest && request.operations.some((operation) => operation.entityId === "later-task"));
  assert.equal(oldAttempts.length, 2, "the old deferred operation must not be retried after the later edit appears");
  assert.equal(newAttempts.length, 2, "the later operation gets exactly one retry after its own first refusal");
  assert.deepEqual(newAttempts[1], newAttempts[0], "the later operation retry must preserve its exact immutable payload");
  assert.equal(
    requests.slice(firstNewRequest + 1, secondNewRequest).filter((request) => request.operations.length === 0 && request.cursor === null).length,
    1,
    "exactly one null-cursor pull must fence the later operation retry",
  );
  assert.deepEqual(durable.get("account-a").pending.map((operation) => operation.operationId), [oldOperation.operationId], "the old operation remains the only durable deferred record after the later acknowledgement");
  assert.ok(durable.get("account-a").blockedOperationIds?.includes(oldOperation.operationId), "the old deferred operation remains explicitly blocked");
  coordinator.dispose();
});

test("a lost acknowledgement and reload retry one explicit copy without minting another", async (t) => {
  const durable = new Map();
  const requests = [];
  let copyAttempts = 0;
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: lost-ack recovery retried beyond its bounded budget");
    if (request.operations.length === 0) return json(ok(request));
    if (request.operations.some((operation) => operation.entityId === "retained-task")) return resyncRequired();
    copyAttempts += 1;
    return copyAttempts === 1
      ? json({ cursor: request.cursor, changes: [], acknowledgements: [], rejected: [], conflicts: [] })
      : json(ok(request));
  };
  const first = createHarness(fetcher, durable).coordinator;
  t.after(() => first.dispose());
  first.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => first.getStatus().kind === "idle", "initial baseline must succeed");
  first.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => first.getStatus().kind === "conflict", "the original must become expired before a copy is allowed");
  const original = structuredClone(durable.get("account-a").pending[0]);
  await first.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId });
  await eventually(() => first.getStatus().kind === "paused", "an unacknowledged copy must remain durable after a lost acknowledgement");
  first.dispose();

  const reloaded = createHarness(fetcher, durable).coordinator;
  t.after(() => reloaded.dispose());
  reloaded.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => reloaded.getStatus().kind === "idle", "reload must retry the durable copy after a lost acknowledgement");
  await reloaded.resolveExpiredTask({ uid: "account-a", generation: 2, operationId: original.operationId });
  const copiedAttempts = requests.flatMap((request) => request.operations).filter((operation) => operation.entityId !== "retained-task");
  assert.equal(copiedAttempts.length, 2, "reload must retry the existing copy once rather than minting a second logical operation");
  assert.equal(new Set(copiedAttempts.map((operation) => operation.operationId)).size, 1, "a lost acknowledgement must retain one immutable copy operation id");
  assert.equal(new Set(copiedAttempts.map((operation) => operation.entityId)).size, 1, "a lost acknowledgement must retain one fresh copied task id");
  reloaded.dispose();
});

test("an expired operation cannot be resolved through a later auth generation or another account", async (t) => {
  const durable = new Map();
  const requests = [];
  const fetcher = async (_input, init) => {
    const request = JSON.parse(init.body);
    requests.push(structuredClone(request));
    if (requests.length > 12) throw new Error("synthetic cutoff: identity-isolation scenario retried beyond its bounded budget");
    if (request.operations.length && request.expectedUid === "account-a") return resyncRequired();
    return json(ok(request));
  };
  const { coordinator } = createHarness(fetcher, durable);
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "account A baseline must succeed");
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "account A must retain its expired operation");
  const original = structuredClone(durable.get("account-a").pending[0]);

  coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "account B baseline must succeed independently");
  const callsBeforeRejectedResolve = requests.length;
  await assert.rejects(
    coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
    { code: "ACTOR_MISMATCH" },
    "a stale account identity must not resolve account A's retained edit",
  );
  assert.equal(requests.length, callsBeforeRejectedResolve, "a rejected stale resolution must not contact the account transport");
  assert.equal(durable.get("account-b")?.pending?.length, 0, "account B remains isolated from account A's retained edit");
  assert.equal(durable.get("account-a").pending[0].operationId, original.operationId, "defer/reload or a stale action leaves the original local task retained");
  coordinator.dispose();
});
