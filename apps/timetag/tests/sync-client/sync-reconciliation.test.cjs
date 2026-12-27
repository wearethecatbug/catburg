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
