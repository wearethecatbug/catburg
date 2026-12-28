"use strict";

// Independent durability/identity oracle for an explicitly confirmed guest transfer.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const contractPath = path.join(appRoot, "src", "domain", "sync-contract", "index.cjs");
const persistencePath = path.join(appRoot, "src", "store", "task.persistence.ts");
const AT = "2026-12-26T12:00:00.000Z";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function waitForHeldWrite(reached, pending, message) {
  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`${message} within 5000ms`)), 5000);
  });
  const settledEarly = pending.then(
    () => Promise.reject(new Error("transfer completed before reaching the held durable write")),
    (error) => Promise.reject(new Error(`transfer rejected before reaching the held durable write: ${error?.code ?? error?.message ?? String(error)}`)),
  );
  try {
    await Promise.race([reached, settledEarly, timedOut]);
  } finally {
    clearTimeout(timeout);
  }
}

async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

function guestSnapshot() {
  const task = {
    id: "guest-task", title: "Guest task", workspace: "work", status: "active",
    timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "paused",
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt: AT, updatedAt: AT,
  };
  const snapshot = {
    formatVersion: 2, tasks: [task], reminders: [], todos: [],
    workspaceEntries: [{ id: "work", label: "Work" }],
  };
  const persistence = loadTypeScriptModule(persistencePath);
  const portable = persistence.createPortableTaskSnapshot(snapshot.tasks, snapshot.reminders, snapshot.todos);
  assert.ok(persistence.restorePortableTaskSnapshot(portable), "fixture is a valid restorable guest snapshot");
  return snapshot;
}

function reply(request) {
  return loadTypeScriptModule(contractPath).decodeSyncResponse({
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [],
    acknowledgements: request.operations.map((operation, index) => ({
      operationId: operation.operationId, entityId: operation.entityId, revision: index + 1,
    })),
    conflicts: [], rejected: [],
    ...(request.transferId === undefined ? {} : { transferId: request.transferId }),
  });
}

function coordinatorFor({ durable, save, transport, load = async (uid) => durable.get(uid) ?? null }) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  return createSyncCoordinator({
    deviceId: "transfer-persistence-device", transport,
    load,
    save,
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
}

async function bootstrap(coordinator, uid, generation) {
  coordinator.observeIdentity({ uid, generation, verified: true });
  await eventually(
    () => coordinator.getStatus().uid === uid && coordinator.getStatus().kind === "idle",
    `${uid} must finish its baseline before the transfer scenario`,
  );
}

test("a delayed A completion commit released after an A-to-B switch cannot leak into B", async () => {
  const durable = new Map();
  const completionWrite = deferred();
  const completionWriteReached = deferred();
  const transferId = "confirmed-transfer-a";
  let heldCompletion = false;
  let bLoadStarted = false;
  const transportRequests = [];
  const save = async (uid, state) => {
    if (uid === "account-a" && state.completedTransferIds?.includes(transferId) && !heldCompletion) {
      heldCompletion = true;
      completionWriteReached.resolve();
      await completionWrite.promise;
    }
    durable.set(uid, structuredClone(state));
  };
  const coordinator = coordinatorFor({
    durable,
    save,
    load: async (uid) => {
      if (uid === "account-b") bLoadStarted = true;
      return durable.get(uid) ?? null;
    },
    transport: { sync: async (request) => { transportRequests.push(structuredClone(request)); return reply(request); } },
  });

  await bootstrap(coordinator, "account-a", 1);
  const transferring = coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId });
  await waitForHeldWrite(completionWriteReached.promise, transferring, "the final durable completion commit for A did not begin");

  coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
  await eventually(
    () => bLoadStarted && coordinator.getStatus().uid === "account-b" && coordinator.getStatus().kind === "bootstrapping",
    "B must begin account loading before the delayed A completion is released",
  );
  completionWrite.resolve();
  await transferring.catch(() => {});
  await eventually(() => coordinator.getStatus().uid === "account-b" && coordinator.getStatus().kind === "idle", "releasing A cannot leave B paused or stale");

  assert.equal(coordinator.getDurableState()?.uid, "account-b", "the live coordinator remains scoped to B");
  assert.equal(durable.get("account-b")?.uid, "account-b", "B durable record remains owned by B");
  assert.equal(JSON.stringify(durable.get("account-b")).includes("guest-task"), false, "A guest data is absent from B durable state");
  const before = transportRequests.length;
  await coordinator.retry();
  await eventually(() => transportRequests.length > before, "B remains able to synchronize after the stale A completion settles");
  assert.equal(transportRequests.at(-1).expectedUid, "account-b", "post-switch synchronization uses B identity only");
  coordinator.dispose();
});

test("a failed final completion write rejects, then explicit resume persists without replaying its acknowledged transfer", async () => {
  const durable = new Map();
  const transferId = "retry-completion-transfer";
  const sentTransferRequests = [];
  let failCompletionOnce = true;
  const save = async (uid, state) => {
    if (uid === "account-a" && state.completedTransferIds?.includes(transferId) && failCompletionOnce) {
      failCompletionOnce = false;
      throw Object.assign(new Error("durable storage unavailable"), { code: "UNAVAILABLE" });
    }
    durable.set(uid, structuredClone(state));
  };
  const coordinator = coordinatorFor({
    durable, save,
    transport: { sync: async (request) => {
      if (request.transferId !== undefined) sentTransferRequests.push(structuredClone(request));
      return reply(request);
    } },
  });

  await bootstrap(coordinator, "account-a", 1);
  const guest = guestSnapshot();
  await assert.rejects(
    coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId }),
    (error) => error?.code === "UNAVAILABLE",
    "an acknowledgement is not a completed transfer until its marker is durably written",
  );
  assert.equal(sentTransferRequests.length, 1, "the first attempt reaches the confirmed transfer boundary once");

  await coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId });
  assert.equal(sentTransferRequests.length, 1, "explicit resume persists the already acknowledged transfer instead of retransmitting it");
  await eventually(() => coordinator.getStatus().kind === "idle", "successful explicit resume returns the current account to idle");
  assert.equal(durable.get("account-a")?.completedTransferIds?.includes(transferId), true, "explicit resume leaves a durable completion marker");
  coordinator.dispose();
});
