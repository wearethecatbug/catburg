"use strict";

// Independent quota oracles use only the public coordinator seam.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createSyncCoordinator } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);

const AT = "2026-12-26T12:00:00.000Z";

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function localSnapshot(title = "Local edit") {
  return {
    formatVersion: 2,
    tasks: [{
      id: "quota-task", title, workspace: "work", status: "active", timerMode: "duration",
      remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [],
      createdAt: AT, updatedAt: AT,
    }],
    reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }],
  };
}

function responseFor(request, extra = {}) {
  return {
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [], acknowledgements: [],
    conflicts: [], rejected: [], ...extra,
  };
}

function quotaError() {
  return new DOMException("durable storage is full", "QuotaExceededError");
}

test("quota while saving a clean-resync fallback pauses delivery and explicit recovery retains its operation", async () => {
  const durable = new Map();
  const requests = [];
  let rejectResyncSave = true;
  let operationAttempts = 0;
  const coordinator = createSyncCoordinator({
    deviceId: "quota-device",
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => {
      if (rejectResyncSave && state.needsResync === true) throw quotaError();
      durable.set(uid, structuredClone(state));
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      requests.push(structuredClone(request));
      if (request.operations.length === 0) return responseFor(request);
      operationAttempts += 1;
      if (operationAttempts === 1) throw Object.assign(new Error("cursor expired"), { code: "RESYNC_REQUIRED", retryable: false });
      return responseFor(request, {
        acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 1 })),
      });
    } },
  });

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "empty first baseline must succeed");
  coordinator.observeLocalSnapshot(localSnapshot(), "local");
  await eventually(() => operationAttempts === 1 && coordinator.getStatus().kind === "paused", "quota during the resync fallback must pause unsafe delivery");

  const paused = coordinator.getDurableState();
  assert.equal(paused?.needsResync, true, "the recoverable in-memory state remains fenced for a clean pull");
  assert.equal(paused?.pending.length, 1, "the local edit remains an operation after quota rejection");
  const operationId = paused.pending[0].operationId;
  const sendsBeforeRecovery = requests.length;
  await tick(); await tick();
  assert.equal(requests.length, sendsBeforeRecovery, "a failed fallback save cannot trigger another send");

  rejectResyncSave = false;
  await coordinator.retry();
  await eventually(() => requests.slice(sendsBeforeRecovery).some((request) => request.cursor === null && request.operations.length === 0), "explicit recovery first performs a clean null-cursor pull");
  if (coordinator.getDurableState()?.pending.length) await coordinator.retry();
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getDurableState()?.pending.length === 0, "a later explicit retry may acknowledge the original operation");

  const operationRequests = requests.filter((request) => request.operations.length > 0);
  assert.equal(operationRequests.length, 2, "only the original failed upload and one explicit recovered upload are sent");
  assert.equal(operationRequests[1].operations[0].operationId, operationId, "recovery reuses the immutable operation identity");
  coordinator.dispose();
});

test("quota while persisting a twice-rejected blocked state leaves the operation recoverable and stops sends", async () => {
  const durable = new Map();
  const requests = [];
  let rejectBlockedSave = true;
  let operationAttempts = 0;
  const coordinator = createSyncCoordinator({
    deviceId: "quota-device",
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => {
      if (rejectBlockedSave && state.blockedOperationIds?.length) throw quotaError();
      durable.set(uid, structuredClone(state));
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
    transport: { sync: async (request) => {
      requests.push(structuredClone(request));
      if (request.operations.length === 0) return responseFor(request);
      operationAttempts += 1;
      throw Object.assign(new Error("cursor expired"), { code: "RESYNC_REQUIRED", retryable: false });
    } },
  });

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "empty first baseline must succeed");
  coordinator.observeLocalSnapshot(localSnapshot("Blocked local edit"), "local");
  await coordinator.retry();
  await eventually(() => operationAttempts === 2 && coordinator.getStatus().kind === "paused", "quota during blocked-state persistence must pause delivery without throwing");

  assert.deepEqual(requests.map((request) => request.operations.length), [0, 1, 0, 1], "a successful first fallback save performs exactly one clean pull before the automatic retry");

  const paused = coordinator.getDurableState();
  assert.equal(paused?.pending.length, 1, "the twice-rejected local operation remains recoverable");
  assert.equal(paused?.pending[0].operationId, durable.get("account-a")?.pending[0]?.operationId, "a failed blocked-state save cannot replace the durable operation");
  const sendsAfterBlockedFailure = requests.length;
  await tick(); await tick();
  assert.equal(requests.length, sendsAfterBlockedFailure, "a quota failure while blocking prevents additional sends");
  coordinator.dispose();
});
