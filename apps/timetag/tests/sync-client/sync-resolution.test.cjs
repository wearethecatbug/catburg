"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);

const AT = "2026-12-27T00:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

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

function upsert(operationId, entityId, payload, baseRevision = null) {
  return { operationId, entity: "task", kind: "upsert", entityId, baseRevision, occurredAt: AT, payload };
}

function state(overrides = {}) {
  return {
    version: 1, uid: "account-a", generation: 1, deviceId: "resolution-device", cursor: "cursor-1",
    snapshot: snapshot([]), revisions: {}, pending: [], conflicts: [], ...overrides,
  };
}

function response(request, overrides = {}) {
  return {
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-2", changes: [], acknowledgements: [],
    conflicts: [], rejected: [], ...overrides,
  };
}

function coordinatorFor({ durable, transport, reconcile = false }) {
  let stored = structuredClone(durable);
  const coordinator = createSyncCoordinator({
    deviceId: "resolution-device",
    load: async () => structuredClone(stored),
    save: async (_uid, incoming, base) => {
      stored = reconcile ? reconcileSyncDurableState(base, stored, incoming) : structuredClone(incoming);
      return structuredClone(stored);
    },
    transport,
    applyRemote: () => {},
    clearRemote: () => {},
    now: () => AT,
  });
  return { coordinator, read: () => structuredClone(stored), replace: (next) => { stored = structuredClone(next); } };
}

function concurrentCoordinatorsFor(durable) {
  let stored = structuredClone(durable);
  const create = () => createSyncCoordinator({
    deviceId: "resolution-device",
    load: async () => structuredClone(stored),
    save: async (_uid, incoming, base) => {
      stored = reconcileSyncDurableState(base, stored, incoming);
      return structuredClone(stored);
    },
    transport: { sync: async (request) => response(request) },
    applyRemote: () => {},
    clearRemote: () => {},
    now: () => AT,
  });
  return { first: create(), second: create(), read: () => structuredClone(stored) };
}

test("accepting an expired-task copy merges a durable peer edit without reviving the blocked original", async (t) => {
  const original = upsert("expired-original", "expired-task", task("expired-task", "Unrecoverable local edit"));
  const initial = state({
    snapshot: snapshot([task("expired-task", "Unrecoverable local edit")]),
    pending: [original], blockedOperationIds: [original.operationId],
  });
  const harness = coordinatorFor({
    durable: initial,
    reconcile: true,
    transport: { sync: async (request) => response(request) },
  });
  t.after(() => harness.coordinator.dispose());

  harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => harness.coordinator.getStatus().kind === "conflict", "the retained original must remain explicitly blocked");

  const peerEdit = upsert("peer-unrelated", "peer-task", task("peer-task", "Durably edited in tab B"));
  harness.replace(state({
    snapshot: snapshot([task("expired-task", "Unrecoverable local edit"), task("peer-task", "Durably edited in tab B")]),
    pending: [original, peerEdit], blockedOperationIds: [original.operationId],
  }));

  await harness.coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId });
  await eventually(
    () => harness.read().expiredTaskCopies?.some((entry) => entry.originalOperationId === original.operationId),
    "the confirmed fresh copy must be durably recorded",
  );

  const resolved = harness.read();
  const copy = resolved.expiredTaskCopies.find((entry) => entry.originalOperationId === original.operationId);
  assert.ok(copy, "the durable resolution exposes its one explicit fresh copy");
  assert.equal(resolved.snapshot.tasks.some((entry) => entry.id === "peer-task" && entry.title === "Durably edited in tab B"), true, "tab B's unrelated durable edit survives tab A's resolution");
  assert.equal(resolved.snapshot.tasks.some((entry) => entry.id === "expired-task"), false, "the expired original is removed from the visible projection");
  assert.equal(resolved.pending.some((entry) => entry.operationId === original.operationId), false, "the blocked original leaves the upload queue");
  assert.equal(resolved.blockedOperationIds?.includes(original.operationId) ?? false, false, "the obsolete block is cleared with the original");
  assert.deepEqual(resolved.pending.map((entry) => entry.entityId), ["peer-task", copy.copyTaskId], "only the unrelated peer edit and confirmed copy remain pending");
});

test("a stale expired-task confirmation refuses a same-task peer edit without minting a copy", async (t) => {
  const original = upsert("expired-stale-original", "expired-stale-task", task("expired-stale-task", "Immutable blocked version"));
  const initial = state({
    snapshot: snapshot([task("expired-stale-task", "Immutable blocked version")]),
    pending: [original], blockedOperationIds: [original.operationId],
  });
  const requests = [];
  const harness = coordinatorFor({
    durable: initial,
    reconcile: true,
    transport: { sync: async (request) => { requests.push(structuredClone(request)); return response(request); } },
  });
  t.after(() => harness.coordinator.dispose());

  harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => harness.coordinator.getStatus().kind === "conflict", "the immutable original must be visibly blocked before tab B changes it");

  const peerEdit = upsert("peer-same-task-edit", "expired-stale-task", task("expired-stale-task", "Newer edit from tab B"));
  harness.replace(state({
    snapshot: snapshot([task("expired-stale-task", "Newer edit from tab B")]),
    pending: [original, peerEdit], blockedOperationIds: [original.operationId],
  }));

  await assert.rejects(
    harness.coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
    { code: "RESYNC_REQUIRED" },
    "tab A cannot approve a copy after tab B changed the same expired task",
  );
  await tick();

  const retained = harness.read();
  assert.equal(retained.snapshot.tasks.find((entry) => entry.id === "expired-stale-task")?.title, "Newer edit from tab B", "the peer's newer visible value remains durable");
  assert.deepEqual(retained.pending.map((entry) => entry.operationId), [original.operationId, peerEdit.operationId], "the refusal leaves the immutable original and newer peer edit intact for a fresh decision");
  assert.equal(retained.expiredTaskCopies?.some((entry) => entry.originalOperationId === original.operationId) ?? false, false, "a refused stale choice records no recovery receipt");
  assert.equal(requests.flatMap((request) => request.operations).some((operation) => operation.entityId === original.entityId), false, "the refusal uploads neither the expired server id nor an unapproved stale copy");
});

test("a fresh expired-task confirmation copies its latest visible peer version despite an unrelated concurrent save", async (t) => {
  const original = upsert("expired-fresh-original", "expired-fresh-task", task("expired-fresh-task", "Immutable blocked version"));
  const peerVersion = task("expired-fresh-task", "Latest visible peer version");
  const fresh = state({
    snapshot: snapshot([peerVersion]),
    pending: [original], blockedOperationIds: [original.operationId],
  });
  const harness = coordinatorFor({
    durable: fresh,
    reconcile: true,
    transport: { sync: async (request) => response(request) },
  });
  t.after(() => harness.coordinator.dispose());

  harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => harness.coordinator.getStatus().kind === "conflict", "the fresh tab must see the retained expired decision");

  const unrelatedPeerSave = upsert("peer-unrelated-after-fresh-read", "unrelated-task", task("unrelated-task", "Concurrent unrelated save"));
  harness.replace(state({
    snapshot: snapshot([peerVersion, task("unrelated-task", "Concurrent unrelated save")]),
    pending: [original, unrelatedPeerSave], blockedOperationIds: [original.operationId],
  }));

  await harness.coordinator.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId });
  await eventually(() => harness.read().expiredTaskCopies?.some((entry) => entry.originalOperationId === original.operationId), "the fresh choice must record exactly one copy");

  const resolved = harness.read();
  const copy = resolved.expiredTaskCopies.find((entry) => entry.originalOperationId === original.operationId);
  assert.ok(copy, "the explicit fresh choice has a durable recovery receipt");
  assert.equal(resolved.snapshot.tasks.find((entry) => entry.id === copy.copyTaskId)?.title, "Latest visible peer version", "the copied task uses the version tab A actually saw before confirming");
  assert.equal(resolved.snapshot.tasks.find((entry) => entry.id === "unrelated-task")?.title, "Concurrent unrelated save", "an unrelated concurrent peer save survives the fresh explicit choice");
  assert.deepEqual(resolved.pending.map((entry) => entry.entityId), ["unrelated-task", copy.copyTaskId], "only the unrelated peer save and explicitly confirmed fresh copy remain uploadable");
});

for (const strategy of ["server", "both"]) {
  test(`choosing ${strategy} keeps a prior peer edit while fencing the next original edit`, async (t) => {
    const original = upsert("conflict-original", "original-task", task("original-task", "Local variant"), 1);
    const serverRecord = { entity: "task", entityId: "original-task", revision: 2, deleted: false, payload: task("original-task", "Server variant") };
    const initial = state({
      snapshot: snapshot([task("original-task", "Local variant")]), revisions: { "task:original-task": 1 },
      pending: [original], conflicts: [{ operation: original, serverRecord }],
    });
    const transport = {
      sync: async (request) => {
        if (request.operations.length === 0) return response(request);
        throw Object.assign(new Error("synthetic unavailable follow-up"), { code: "UNAVAILABLE" });
      },
    };
    const harness = coordinatorFor({ durable: initial, transport, reconcile: true });
    t.after(() => harness.coordinator.dispose());

    harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => harness.coordinator.getStatus().kind === "conflict", "the supplied real conflict must be available for explicit resolution");

    const peerEdit = upsert("peer-before-choice", "peer-task", task("peer-task", "Saved in tab B before the choice"));
    harness.replace(state({
      snapshot: snapshot([task("original-task", "Local variant"), task("peer-task", "Saved in tab B before the choice")]),
      revisions: { "task:original-task": 1 }, pending: [original, peerEdit], conflicts: [{ operation: original, serverRecord }],
    }));

    await harness.coordinator.resolveConflict({ operationId: original.operationId, strategy, uid: "account-a", generation: 1, serverRevision: 2 });
    await eventually(() => harness.coordinator.getStatus().kind !== "conflict", "the selected server revision must settle the conflict before a later edit");

    const accepted = harness.read();
    assert.equal(accepted?.snapshot?.tasks.find((entry) => entry.id === "original-task")?.title, "Server variant", "the original now uses the accepted server projection");
    assert.equal(accepted?.snapshot?.tasks.find((entry) => entry.id === "peer-task")?.title, "Saved in tab B before the choice", "the decision must not erase the already durable peer edit");
    if (strategy === "both") {
      assert.equal(accepted?.snapshot?.tasks.filter((entry) => entry.id !== "original-task").length, 2, "choosing both keeps one separately-addressable local copy beside the peer edit");
    }

    const next = structuredClone(accepted.snapshot);
    next.tasks = next.tasks.map((entry) => entry.id === "original-task" ? { ...entry, title: "Edited after accepting revision two" } : entry);
    harness.coordinator.observeLocalSnapshot(next, "local");
    await eventually(
      () => harness.read().pending.some((entry) => entry.entityId === "original-task" && entry.payload?.title === "Edited after accepting revision two"),
      "a local edit must remain durably queued while the follow-up pull is unavailable",
    );
    const queued = harness.read().pending.filter((entry) => entry.entityId === "original-task" && entry.payload?.title === "Edited after accepting revision two");
    assert.equal(queued.length, 1, "the unavailable follow-up leaves one new original edit");
    assert.equal(queued[0].baseRevision, 2, "the new edit is fenced by the accepted revision instead of the stale base revision");
  });
}

test("resolving repeated offline edits discards the stale chain and keeps only the selected fresh intent", async (t) => {
  const previous = upsert("offline-x-v1", "x", task("x", "Offline draft"), 1);
  const latest = upsert("offline-x-v2", "x", task("x", "Latest offline value"), 1);
  const unrelatedTodo = {
    operationId: "unrelated-todo", entity: "todo", kind: "upsert", entityId: "todo-1", baseRevision: 4,
    occurredAt: AT, payload: { id: "todo-1", title: "Unrelated pending todo", createdAt: AT, updatedAt: AT, completedAt: null },
  };
  const serverRecord = { entity: "task", entityId: "x", revision: 2, deleted: false, payload: task("x", "Peer v2") };

  for (const strategy of ["server", "local", "both"]) {
    const requests = [];
    const initial = state({
      snapshot: { ...snapshot([task("x", "Latest offline value")]), todos: [unrelatedTodo.payload] },
      revisions: { "task:x": 1, "todo:todo-1": 4 },
      pending: [previous, latest, unrelatedTodo],
      conflicts: [{ operation: previous, serverRecord }],
    });
    const harness = coordinatorFor({
      durable: initial,
      reconcile: true,
      transport: {
        sync: async (request) => {
          requests.push(structuredClone(request));
          if (request.operations.length === 0) return response(request);
          throw Object.assign(new Error("synthetic unavailable follow-up"), { code: "UNAVAILABLE" });
        },
      },
    });
    t.after(() => harness.coordinator.dispose());

    harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => harness.read().conflicts.length === 1, `${strategy} retains the real server conflict independently of guest or blocked-operation state`);
    await harness.coordinator.resolveConflict({ operationId: previous.operationId, strategy, uid: "account-a", generation: 1, serverRevision: 2 });

    await tick();
    await tick();
    const resolved = harness.read();
    const xPending = resolved.pending.filter((operation) => operation.entity === "task");
    const xProjection = resolved.snapshot.tasks.find((entry) => entry.id === "x");
    assert.equal(resolved.pending.some((operation) => operation.operationId === unrelatedTodo.operationId), true, `${strategy} preserves an unrelated entity's outbox work`);
    assert.deepEqual(resolved.blockedOperationIds ?? [], [], `${strategy} does not turn an ordinary conflict into blocked recovery state`);
    assert.equal(resolved.guestTransfer, undefined, `${strategy} never manufactures guest-transfer state for an ordinary server conflict`);
    assert.deepEqual(resolved.conflicts, [], `${strategy} clears the resolved server conflict instead of leaving the queue paused`);

    if (strategy === "server") {
      assert.equal(xProjection?.title, "Peer v2", "server selection publishes the accepted server projection");
      assert.deepEqual(xPending, [], "server selection drops every stale local operation for X, not only the conflicted tail");
      assert.deepEqual(requests.flatMap((request) => request.operations).filter((operation) => operation.entity === "task"), [], "server selection does not upload a discarded local value");
      continue;
    }

    assert.equal(xPending.length, 1, `${strategy} leaves exactly one fresh follow-up operation for X`);
    assert.equal(xPending[0].payload?.title, "Latest offline value", `${strategy} carries the latest offline payload, not the older queued edit`);
    assert.notEqual(xPending[0].operationId, latest.operationId, `${strategy} uses a new idempotency key instead of replaying the rejected operation`);
    if (strategy === "local") {
      assert.equal(xPending[0].entityId, "x", "local selection keeps the original entity identity");
      assert.equal(xPending[0].baseRevision, 2, "local selection rebases once onto peer revision two");
      assert.equal(xProjection?.title, "Latest offline value", "local selection retains the chosen latest local projection");
    } else {
      assert.notEqual(xPending[0].entityId, "x", "both selection creates one separately addressable fresh copy");
      assert.equal(xPending[0].baseRevision, null, "the fresh copy is created rather than written against the conflicted record");
      assert.equal(xProjection?.title, "Peer v2", "both selection retains the original server projection");
      assert.equal(resolved.snapshot.tasks.find((entry) => entry.id === xPending[0].entityId)?.title, "Latest offline value", "only the fresh id carries the selected local payload");
    }
  }
});

test("a deletion conflict cannot use the copy strategy", async (t) => {
  const firstEdit = upsert("offline-x-v1", "x", task("x", "Offline draft"), 1);
  const deletion = { operationId: "delete-x", entity: "task", kind: "delete", entityId: "x", baseRevision: 1, occurredAt: AT };
  const serverRecord = { entity: "task", entityId: "x", revision: 2, deleted: false, payload: task("x", "Peer v2") };
  const harness = coordinatorFor({
    durable: state({ snapshot: snapshot(), revisions: { "task:x": 1 }, pending: [firstEdit, deletion], conflicts: [{ operation: firstEdit, serverRecord }] }),
    transport: { sync: async (request) => response(request) },
  });
  t.after(() => harness.coordinator.dispose());

  harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => harness.read().conflicts.length === 1, "the delete remains a real conflict while the coordinator initializes");
  await assert.rejects(
    harness.coordinator.resolveConflict({ operationId: firstEdit.operationId, strategy: "both", uid: "account-a", generation: 1, serverRevision: 2 }),
    { code: "CONFLICT" },
    "a tombstone must never become an implicit copy",
  );
  assert.deepEqual(harness.read().pending, [firstEdit, deletion], "the rejected copy request leaves the latest deletion untouched for an explicit supported choice");
});

test("concurrent expired-task confirmations create one copy and never resurrect the blocked original", async (t) => {
  const original = upsert("expired-race-original", "expired-race-task", task("expired-race-task", "Blocked local edit"));
  const initial = state({
    snapshot: snapshot([task("expired-race-task", "Blocked local edit")]),
    pending: [original], blockedOperationIds: [original.operationId],
  });
  const harness = concurrentCoordinatorsFor(initial);
  t.after(() => { harness.first.dispose(); harness.second.dispose(); });

  harness.first.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  harness.second.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(
    () => harness.first.getStatus().kind === "conflict" && harness.second.getStatus().kind === "conflict",
    "both stale tabs must independently expose the retained blocked original",
  );

  const attempts = await Promise.allSettled([
    harness.first.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
    harness.second.resolveExpiredTask({ uid: "account-a", generation: 1, operationId: original.operationId }),
  ]);

  const resolved = harness.read();
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1, "only one stale confirmation may win the durable recovery");
  assert.equal(attempts.filter((attempt) => attempt.status === "rejected" && attempt.reason?.code === "RESYNC_REQUIRED").length, 1, "the stale contender is rejected instead of creating a second copy");
  assert.equal(resolved.expiredTaskCopies?.filter((entry) => entry.originalOperationId === original.operationId).length, 1, "the two confirmations durably converge on one recovery record");
  assert.equal(resolved.pending.filter((entry) => entry.entityId !== "expired-race-task").length, 1, "only the winning copy operation remains queued");
  assert.equal(resolved.pending.some((entry) => entry.operationId === original.operationId), false, "the blocked original cannot return to the queue");
  assert.equal(resolved.snapshot.tasks.some((entry) => entry.id === "expired-race-task"), false, "the blocked original cannot return to the visible projection");
});

test("a delayed stale conflict save cannot revive a settled conflict or fence the next edit", () => {
  const original = upsert("conflict-p", "p", task("p", "Local v1"), 1);
  const serverRecord = { entity: "task", entityId: "p", revision: 2, deleted: false, payload: task("p", "Server v2") };
  const base = state({ snapshot: snapshot([task("p", "Local v1")]), revisions: { "task:p": 1 }, pending: [original], conflicts: [] });
  const settled = state({ snapshot: snapshot([task("p", "Server v2")]), revisions: { "task:p": 2 }, pending: [], conflicts: [], settledOperationIds: [original.operationId] });
  const delayed = state({ ...structuredClone(base), pending: [...base.pending, upsert("peer-q", "q", task("q", "Independent peer save"))], conflicts: [{ operation: original, serverRecord }], snapshot: snapshot([task("p", "Local v1"), task("q", "Independent peer save")]) });

  const afterDelayedSave = reconcileSyncDurableState(base, settled, delayed);
  assert.deepEqual(afterDelayedSave.conflicts, [], "a delayed reply must not reinsert the conflict already consumed by another tab");
  assert.deepEqual(afterDelayedSave.pending.map((entry) => entry.operationId), ["peer-q"], "the unrelated peer write survives while the dead operation remains settled");
  assert.ok(afterDelayedSave.settledOperationIds.includes(original.operationId), "the settlement receipt fences the obsolete operation");

  const nextEdit = upsert("p-v3", "p", task("p", "Fresh edit after server choice"), 2);
  const afterNextEdit = reconcileSyncDurableState(settled, afterDelayedSave, state({ ...afterDelayedSave, pending: [...afterDelayedSave.pending, nextEdit], snapshot: snapshot([task("p", "Fresh edit after server choice"), task("q", "Independent peer save")]) }));
  assert.deepEqual(afterNextEdit.pending.map((entry) => entry.operationId).sort(), ["p-v3", "peer-q"], "a post-settlement edit is independently uploadable instead of blocked behind the dead conflict");
});

test("a local edit after a peer v2 pull remains the selected latest intent", async (t) => {
  for (const strategy of ["server", "local", "both"]) {
    const original = upsert(`p-v1-${strategy}`, "p", task("p", "Original local v1"), 1);
    const serverRecord = { entity: "task", entityId: "p", revision: 2, deleted: false, payload: task("p", "Server v2") };
    const peer = upsert(`q-peer-${strategy}`, "q", task("q", "Independent peer save"));
    const initial = state({ snapshot: snapshot([task("p", "Server v2")]), revisions: { "task:p": 2 }, pending: [original, peer], conflicts: [{ operation: original, serverRecord }] });
    const harness = coordinatorFor({ durable: initial, reconcile: true, transport: { sync: async (request) => response(request) } });
    t.after(() => harness.coordinator.dispose());
    harness.coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => harness.coordinator.getStatus().kind === "conflict", `${strategy}: the displayed conflict must remain actionable`);
    harness.coordinator.observeLocalSnapshot(snapshot([task("p", "Latest local v3"), task("q", "Independent peer save")]), "local");
    await eventually(() => harness.read().pending.some((entry) => entry.entityId === "p" && entry.operationId !== original.operationId), `${strategy}: the newer local edit must become a durable operation`);
    const latest = harness.read().pending.find((entry) => entry.entityId === "p" && entry.operationId !== original.operationId);
    await harness.coordinator.resolveConflict({ operationId: original.operationId, latestOperationId: latest.operationId, strategy, uid: "account-a", generation: 1, serverRevision: 2 });
    const resolved = harness.read();
    assert.equal(resolved.pending.some((entry) => entry.operationId === original.operationId), false, `${strategy}: the v1 operation is discarded despite the newer local edit`);
    assert.equal(resolved.pending.some((entry) => entry.operationId === peer.operationId), true, `${strategy}: the independent peer write is retained`);
    if (strategy === "server") assert.equal(resolved.pending.some((entry) => entry.entityId === "p"), false, "server choice discards every local p operation");
    else if (strategy === "local") assert.equal(resolved.pending.some((entry) => entry.entityId === "p" && entry.operationId !== original.operationId), true, "local choice rebases the latest p edit");
    else assert.equal(resolved.pending.some((entry) => entry.entityId !== "p" && entry.payload.title === "Latest local v3"), true, "both choice queues the latest local edit as a distinct copy");
  }
});
