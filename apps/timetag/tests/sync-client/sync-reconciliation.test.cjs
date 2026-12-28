"use strict";

// Independent durable-state oracle: no storage, transport, or server is used.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { reconcileSyncDurableState } = loadTypeScriptModule(path.join(appRoot, "src", "features", "sync", "client.ts"));
const AT = "2026-12-27T00:00:00.000Z";
const task = (id, title = id) => ({ id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT });
const snapshot = (tasks = []) => ({ formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] });
const operation = (id, entityId, payload, baseRevision = null) => ({ operationId: id, entity: "task", kind: "upsert", entityId, baseRevision, occurredAt: AT, payload });
const deleted = (id, entityId, baseRevision) => ({ operationId: id, entity: "task", kind: "delete", entityId, baseRevision, occurredAt: AT });
function state(overrides = {}) {
  return { uid: "account-a", deviceId: "device-a", generation: 1, cursor: "c0", snapshot: snapshot(), revisions: {}, pending: [], ...overrides };
}

test("a still-pending edit is rebased after its create ACK while a peer save remains durable", () => {
  const create = operation("create-x", "x", task("x", "First"));
  const edit = operation("edit-x", "x", task("x", "Edited"));
  const peer = operation("peer-save", "peer", task("peer", "Peer"));
  const base = state({ snapshot: snapshot([task("x", "First")]), pending: [create, edit] });
  const current = state({ snapshot: snapshot([task("x", "Edited"), task("peer", "Peer")]), pending: [create, edit, peer] });
  const afterCreateAck = state({ snapshot: snapshot([task("x", "Edited")]), revisions: { "task:x": 1 }, pending: [{ ...edit, baseRevision: 1 }] });

  const merged = reconcileSyncDurableState(base, current, afterCreateAck);
  assert.deepEqual(merged.pending.map((entry) => entry.operationId), ["edit-x", "peer-save"], "the create ACK removes only its own receipt and preserves the edit plus unrelated peer save");
  assert.equal(merged.pending.find((entry) => entry.operationId === "edit-x").baseRevision, 1, "the retained edit is rebased to the acknowledged create revision rather than sent as a second create");
});

test("a true pre-ACK delete suppresses its creating task even without a delete operation", () => {
  const create = operation("create-x", "x", task("x", "Draft"));
  const peer = operation("peer-save", "peer", task("peer", "Peer"));
  const base = state({ snapshot: snapshot([task("x", "Draft")]), pending: [create] });
  const current = state({ snapshot: snapshot([task("x", "Draft"), task("peer", "Peer")]), pending: [create, peer] });
  const deferredDelete = state({ snapshot: snapshot([task("x", "Draft")]), pending: [create], deferredDeletes: [{ entity: "task", entityId: "x", creationOperationId: "create-x", occurredAt: AT }] });
  const merged = reconcileSyncDurableState(base, current, deferredDelete);
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "x"), false, "a deferred pre-ACK delete must hide X even though no standalone delete operation exists yet");
  assert.deepEqual(merged.pending.map((entry) => entry.operationId), ["create-x", "peer-save"], "the creating operation and unrelated peer save remain until their own receipts settle");
  assert.deepEqual(merged.deferredDeletes.map((entry) => entry.creationOperationId), ["create-x"], "the durable deferred-delete receipt survives the peer save");
});

test("peer saves do not erase proven guest progress or resurrect a completed transfer from a stale receipt", () => {
  const batchOperation = operation("transfer-op", "guest-task", task("guest-task", "Guest"));
  const transfer = { rootTransferId: "transfer-1", batches: [{ transferId: "transfer-1:0", operations: [batchOperation] }], nextBatch: 0, acknowledgements: [] };
  const base = state({ guestTransfer: transfer });
  const peer = operation("peer-save", "peer", task("peer", "Peer"));
  const acknowledged = state({ cursor: "c1", pending: [], guestTransfer: { ...transfer, acknowledgements: [{ operationId: "transfer-op", entity: "task", entityId: "guest-task", revision: 5 }] } });
  const withPeerSave = state({ pending: [peer], guestTransfer: transfer });
  const progressed = reconcileSyncDurableState(base, withPeerSave, acknowledged);
  assert.equal(progressed.guestTransfer.nextBatch, 1, "a peer save cannot drop the operation-specific ACK that proves the guest batch completed");

  const completedReceipt = { rootTransferId: "transfer-1", completedAt: AT };
  const receiptBase = state({ completedTransfers: [completedReceipt] });
  const receiptCurrent = state({ pending: [peer], completedTransfers: [completedReceipt] });
  const receiptRemoved = state({ pending: [peer], completedTransfers: [] });
  const afterRemoval = reconcileSyncDurableState(receiptBase, receiptCurrent, receiptRemoved);
  assert.deepEqual(afterRemoval.completedTransfers, [], "a writer that clears a completed receipt must not have it resurrected by a concurrent peer save");
  assert.deepEqual(afterRemoval.pending.map((entry) => entry.operationId), ["peer-save"], "removing the completed receipt does not discard the unrelated peer save");
});

test("a stale deferred delete survives a peer create ACK and becomes the one revision-safe delete", () => {
  const create = operation("create-x", "x", task("x", "Draft"));
  const base = state({ snapshot: snapshot([task("x", "Draft")]), pending: [create] });
  const peerAcknowledged = state({
    cursor: "c1", snapshot: snapshot([task("x", "Draft")]), revisions: { "task:x": 9 }, pending: [], settledOperationIds: ["create-x"],
    creationAcknowledgements: [{ operationId: "create-x", entity: "task", entityId: "x", revision: 9 }],
  });
  const staleDelete = state({
    snapshot: snapshot([task("x", "Draft")]), pending: [create],
    deferredDeletes: [{ entity: "task", entityId: "x", creationOperationId: "create-x", occurredAt: AT }],
  });

  const merged = reconcileSyncDurableState(base, peerAcknowledged, staleDelete);
  const deletes = merged.pending.filter((entry) => entry.entity === "task" && entry.entityId === "x" && entry.kind === "delete");
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "x"), false, "the stale tab's local deletion remains visible after the other tab's create ACK");
  assert.equal(deletes.length, 1, "the deferred user deletion is materialized exactly once rather than lost or doubled");
  assert.equal(deletes[0].baseRevision, 9, "the delete uses the peer ACK's authoritative revision");
  assert.equal(merged.deferredDeletes?.length ?? 0, 0, "materializing the delete consumes the obsolete pre-ACK receipt");
});

test("a stale create ACK cannot undo a peer's already durable deferred deletion", () => {
  const create = operation("create-x", "x", task("x", "Draft"));
  const base = state({ snapshot: snapshot([task("x", "Draft")]), pending: [create] });
  const deleteOperation = deleted("delete-x", "x", 9);
  const peerDeleted = state({
    cursor: "c1", snapshot: snapshot(), revisions: { "task:x": 9 }, pending: [deleteOperation],
    deferredDeletes: [], settledOperationIds: ["create-x"],
  });
  const staleAcknowledgement = state({ cursor: "c1", snapshot: snapshot([task("x", "Draft")]), revisions: { "task:x": 9 }, pending: [], settledOperationIds: ["create-x"] });

  const merged = reconcileSyncDurableState(base, peerDeleted, staleAcknowledgement);
  const deletes = merged.pending.filter((entry) => entry.entity === "task" && entry.entityId === "x" && entry.kind === "delete");
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "x"), false, "a stale create ACK cannot resurrect a task that the peer already deleted");
  assert.equal(deletes.length, 1, "the durable delete remains a single outbox entry after the stale ACK");
  assert.equal(deletes[0].baseRevision, 9, "the retained delete keeps the acknowledged create revision");
});

test("an unrelated peer task does not discard a blocked local-only todo deletion", () => {
  const blockedTodoDelete = { operationId: "blocked-todo-delete", entity: "todo", kind: "delete", entityId: "local-only", baseRevision: 4, occurredAt: AT };
  const base = state({ snapshot: { ...snapshot(), todos: [{ id: "local-only", title: "Private", completed: false }] }, revisions: { "todo:local-only": 4 }, pending: [blockedTodoDelete], blockedOperationIds: [blockedTodoDelete.operationId] });
  const locallyDeleted = state({ snapshot: snapshot(), revisions: { "todo:local-only": 4 }, pending: [blockedTodoDelete], blockedOperationIds: [blockedTodoDelete.operationId] });
  const peerTask = operation("peer-save", "peer", task("peer", "Peer"));
  const incomingPeer = state({ cursor: "peer-cursor", snapshot: snapshot([task("peer", "Peer")]), pending: [peerTask] });

  const merged = reconcileSyncDurableState(base, locallyDeleted, incomingPeer);
  assert.equal(merged.snapshot.todos.some((entry) => entry.id === "local-only"), false, "the blocked local-only todo stays deleted after unrelated reconciliation");
  assert.equal(merged.pending.filter((entry) => entry.operationId === blockedTodoDelete.operationId).length, 1, "the protected deletion remains durable for explicit user resolution");
  assert.equal(merged.blockedOperationIds?.includes(blockedTodoDelete.operationId), true, "the protected deletion remains marked ineligible for transport");
  assert.equal(merged.pending.some((entry) => entry.operationId === peerTask.operationId), true, "the unrelated peer task is preserved independently");
});

test("a delayed guest finalizer cannot recreate progress after another tab completed cleanup", () => {
  const batchOperation = operation("transfer-op", "guest-task", task("guest-task", "Guest"));
  const transfer = { rootTransferId: "transfer-1", batches: [{ transferId: "transfer-1:0", operations: [batchOperation] }], nextBatch: 0, acknowledgements: [] };
  const base = state({ guestTransfer: transfer });
  const peerCompleted = state({ cursor: "c1", guestTransfer: undefined, completedTransferIds: ["transfer-1"], pending: [] });
  const delayedFinalizer = state({ cursor: "c1", guestTransfer: { ...transfer, nextBatch: 1, acknowledgements: [{ operationId: "transfer-op", entity: "task", entityId: "guest-task", revision: 5 }] }, pending: [] });

  const merged = reconcileSyncDurableState(base, peerCompleted, delayedFinalizer);
  assert.equal(merged.guestTransfer, undefined, "a delayed finalizer cannot revive cleanup that its peer already completed");
  assert.equal(merged.completedTransferIds?.filter((id) => id === "transfer-1").length, 1, "completion remains an idempotent one-time marker");
});

test("a blocked local-only original keeps an edited or absent peer projection without queuing it", () => {
  const blockedOriginal = { operationId: "blocked-original", entity: "todo", kind: "upsert", entityId: "local-only", baseRevision: null, occurredAt: AT, payload: { id: "local-only", title: "Original", completed: false } };
  const base = state({ snapshot: { ...snapshot(), todos: [blockedOriginal.payload] }, pending: [blockedOriginal], blockedOperationIds: [blockedOriginal.operationId] });
  const current = state({ snapshot: { ...snapshot([task("peer", "Peer")]), todos: [blockedOriginal.payload] }, pending: [blockedOriginal], blockedOperationIds: [blockedOriginal.operationId] });

  for (const [name, incomingTodos, expectedTitle] of [
    ["edit", [{ id: "local-only", title: "Edited locally", completed: true }], "Edited locally"],
    ["deletion", [], undefined],
  ]) {
    const incoming = state({ cursor: `peer-${name}`, snapshot: { ...snapshot([task("peer", "Peer")]), todos: incomingTodos }, pending: [blockedOriginal], blockedOperationIds: [blockedOriginal.operationId] });
    const merged = reconcileSyncDurableState(base, current, incoming);
    const protectedTodo = merged.snapshot.todos.find((entry) => entry.id === "local-only");
    assert.equal(protectedTodo?.title, expectedTitle, `${name} of the blocked local-only value survives the peer baseline`);
    assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "peer"), true, `${name} retains the unrelated peer task`);
    assert.deepEqual(merged.pending.map((entry) => entry.operationId), [blockedOriginal.operationId], `${name} never creates an automatic upload for the blocked original`);
    assert.deepEqual(merged.blockedOperationIds, [blockedOriginal.operationId], `${name} retains the explicit transport block`);
  }
});

test("a stale expired-copy decision cannot settle the blocked original's later edit over a newer peer edit", () => {
  const original = operation("P", "x", task("x", "Blocked original"), 5);
  const laterEdit = operation("E", "x", task("x", "Later local edit"), 5);
  const peerEdit = operation("Q", "x", task("x", "Newest peer edit"), 6);
  const unrelated = operation("U", "unrelated", task("unrelated", "Unrelated pending"), 0);
  const acknowledged = operation("A", "acknowledged", task("acknowledged", "Already acknowledged"), 0);
  const copy = operation("P-copy", "x-copy", task("x-copy", "Stale recovered copy"));
  const base = state({
    snapshot: snapshot([task("x", "Base value")]),
    revisions: { "task:x": 5 },
    pending: [original, laterEdit, unrelated, acknowledged],
    blockedOperationIds: [original.operationId],
  });
  const current = state({
    snapshot: snapshot([task("x", "Newest peer edit")]),
    revisions: { "task:x": 6 },
    pending: [original, laterEdit, peerEdit, unrelated],
    blockedOperationIds: [original.operationId],
  });
  const incoming = state({
    snapshot: snapshot([task("x-copy", "Stale recovered copy")]),
    revisions: { "task:x": 5, "task:x-copy": 0 },
    pending: [unrelated, copy],
    expiredTaskCopies: [{ originalOperationId: original.operationId, originalOperation: original, copyOperationId: copy.operationId, copyTaskId: "x-copy" }],
  });

  const merged = reconcileSyncDurableState(base, current, incoming);

  assert.deepEqual(merged.pending.map((entry) => entry.operationId), ["P", "E", "Q", "U"], "the stale copy cannot settle any part of the old same-task chain or the unrelated pending work");
  assert.deepEqual(merged.blockedOperationIds, ["P"], "the original remains explicitly blocked");
  assert.equal(merged.settledOperationIds?.includes("P"), false, "the rejected recovery does not settle its original");
  assert.equal(merged.settledOperationIds?.includes("E"), false, "the rejected recovery does not falsely settle the later edit");
  assert.equal(merged.settledOperationIds?.includes("A"), true, "an independently acknowledged removal remains settled");
  assert.equal(merged.pending.some((entry) => entry.operationId === "P-copy"), false, "no stale recovered copy is eligible to send");
  assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "x")?.title, "Newest peer edit", "the newer peer projection remains authoritative");
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "x-copy"), false, "the stale recovered copy is absent from the projection");
});

test("completed cleanup rejects its delayed receipt but preserves a genuinely new acknowledgement", () => {
  const root = "transfer-cleaned";
  const oldReceipt = { rootTransferId: root, completedAt: AT };
  const newReceipt = { rootTransferId: "transfer-new", completedAt: "2026-12-27T00:01:00.000Z" };
  const base = state({ guestTransfer: { rootTransferId: root, batches: [], nextBatch: 0, acknowledgements: [] } });
  const current = state({ guestTransfer: undefined, completedTransferIds: [root], completedTransfers: [] });
  const delayed = state({ cursor: "c1", guestTransfer: undefined, completedTransferIds: [root], completedTransfers: [oldReceipt, newReceipt] });

  const merged = reconcileSyncDurableState(base, current, delayed);
  assert.equal(merged.guestTransfer, undefined, "cleanup remains final when its delayed writer arrives");
  assert.deepEqual(merged.completedTransfers, [newReceipt], "the obsolete receipt is not revived while a distinct new acknowledgement is retained");
});

test("a reverse stale create ACK materializes deletion only for its unchanged original projection", () => {
  const create = operation("create-x", "x", task("x", "Draft"));
  const base = state({ snapshot: snapshot([task("x", "Draft")]), pending: [create] });
  const locallyDeleted = state({ snapshot: snapshot(), pending: [create], deferredDeletes: [{ entity: "task", entityId: "x", creationOperationId: "create-x", occurredAt: AT }] });
  const staleAcknowledgement = state({ cursor: "c1", snapshot: snapshot([task("x", "Draft")]), revisions: { "task:x": 9 }, pending: [], settledOperationIds: ["create-x"], creationAcknowledgements: [{ operationId: "create-x", entity: "task", entityId: "x", revision: 9 }] });

  const merged = reconcileSyncDurableState(base, locallyDeleted, staleAcknowledgement);
  const deletes = merged.pending.filter((entry) => entry.entity === "task" && entry.entityId === "x" && entry.kind === "delete");
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "x"), false, "the current tab's pre-ACK deletion wins over the stale ACK projection");
  assert.equal(deletes.length, 1, "the acknowledged original creates exactly one revision-safe delete");
  assert.equal(deletes[0].baseRevision, 9, "the delete uses the acknowledged revision");

  const newerProjection = state({ cursor: "c2", snapshot: snapshot([task("x", "Remote edit")]), revisions: { "task:x": 10 }, pending: [], settledOperationIds: ["create-x"] });
  const retained = reconcileSyncDurableState(base, locallyDeleted, newerProjection);
  assert.equal(retained.snapshot.tasks.find((entry) => entry.id === "x")?.title, "Remote edit", "a changed newer remote projection is never deleted automatically");
  assert.equal(retained.pending.some((entry) => entry.entity === "task" && entry.entityId === "x" && entry.kind === "delete"), false, "the unresolved local deletion is not turned into an unsafe delete");
  assert.equal(retained.deferredDeletes?.length, 1, "the local deletion intent remains available for explicit resolution");
});

test("a peer save racing an explicit conflict choice retains the peer outbox and the selected projection", () => {
  const conflicted = operation("conflicted-edit", "conflicted", task("conflicted", "Local value"), 1);
  const peer = operation("peer-unrelated-save", "peer", task("peer", "Peer payload"), 4);
  const serverRecord = { entity: "task", entityId: "conflicted", revision: 2, deleted: false, payload: task("conflicted", "Server value") };
  const base = state({
    snapshot: snapshot([task("conflicted", "Local value")]), revisions: { "task:conflicted": 1 }, pending: [conflicted],
    conflicts: [{ operation: conflicted, serverRecord }],
  });
  // Tab B saves after tab A opened the dialog but before A's choice commits.
  const peerCurrent = state({
    snapshot: snapshot([task("conflicted", "Local value"), task("peer", "Peer payload")]), revisions: { "task:conflicted": 1, "task:peer": 4 },
    pending: [conflicted, peer], conflicts: [{ operation: conflicted, serverRecord }],
  });

  const cases = [
    ["local", state({ snapshot: snapshot([task("conflicted", "Local value")]), revisions: { "task:conflicted": 2 }, pending: [operation("replacement-local", "conflicted", task("conflicted", "Local value"), 2)], conflicts: [] })],
    ["server", state({ snapshot: snapshot([task("conflicted", "Server value")]), revisions: { "task:conflicted": 2 }, pending: [], conflicts: [] })],
    ["both", state({ snapshot: snapshot([task("conflicted", "Server value"), task("local-copy", "Local value")]), revisions: { "task:conflicted": 2 }, pending: [operation("replacement-copy", "local-copy", task("local-copy", "Local value"))], conflicts: [] })],
  ];

  for (const [strategy, choice] of cases) {
    const merged = reconcileSyncDurableState(base, peerCurrent, choice);
    assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "peer")?.title, "Peer payload", `${strategy} does not erase tab B's unrelated durable payload`);
    assert.equal(merged.pending.some((entry) => entry.operationId === peer.operationId), true, `${strategy} retains tab B's unrelated outbox entry`);
    assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "conflicted")?.title, strategy === "local" ? "Local value" : "Server value", `${strategy} keeps the choice authoritative for the conflicted original`);
    if (strategy === "local") {
      const replacement = merged.pending.find((entry) => entry.operationId === "replacement-local");
      assert.equal(replacement?.payload?.title, "Local value", "keep-local still publishes its selected value when the ordinary follow-up is offline");
      assert.equal(replacement?.baseRevision, 2, "keep-local is fenced by the chosen server revision");
    }
    if (strategy === "both") {
      assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "local-copy")?.title, "Local value", "keep-both preserves a separately addressable fresh local copy");
      assert.equal(merged.pending.find((entry) => entry.operationId === "replacement-copy")?.entityId, "local-copy", "only the fresh copy is queued after keep-both");
    }
  }

  const conflictedDelete = deleted("conflicted-delete", "conflicted", 1);
  const deleteBase = state({
    snapshot: snapshot(), revisions: { "task:conflicted": 1 }, pending: [conflictedDelete],
    conflicts: [{ operation: conflictedDelete, serverRecord }],
  });
  const deletePeerCurrent = state({
    snapshot: snapshot([task("peer", "Peer payload")]), revisions: { "task:conflicted": 1, "task:peer": 4 }, pending: [conflictedDelete, peer],
    conflicts: [{ operation: conflictedDelete, serverRecord }],
  });
  const keepLocalDelete = state({ snapshot: snapshot(), revisions: { "task:conflicted": 2 }, pending: [deleted("replacement-delete", "conflicted", 2)], conflicts: [] });
  const mergedDelete = reconcileSyncDurableState(deleteBase, deletePeerCurrent, keepLocalDelete);
  assert.equal(mergedDelete.snapshot.tasks.some((entry) => entry.id === "conflicted"), false, "a selected local delete remains authoritative instead of restoring the server record");
  assert.equal(mergedDelete.pending.some((entry) => entry.operationId === "replacement-delete"), true, "the selected delete remains queued for its ordinary follow-up");
  assert.equal(mergedDelete.snapshot.tasks.find((entry) => entry.id === "peer")?.title, "Peer payload", "the peer save survives the delete choice");
  assert.equal(mergedDelete.pending.some((entry) => entry.operationId === peer.operationId), true, "the peer outbox also survives the delete choice");
});
