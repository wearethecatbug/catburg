"use strict";

// Independent behavioral oracle for the confirmed guest-transfer boundary.
// It drives only the public coordinator through an injected, decoded transport.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const contractPath = path.join(appRoot, "src", "domain", "sync-contract", "index.cjs");
const AT = "2026-12-26T12:00:00.000Z";

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function task(id, title) {
  return {
    id, title, workspace: "work", status: "active", timerMode: "duration",
    remainingSec: 60, originalDurationSec: 60, timerStatus: "paused",
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    createdAt: AT, updatedAt: AT,
  };
}

function guestSnapshot() {
  return { formatVersion: 2, tasks: [task("conflicted", "Guest conflict"), task("peer", "Guest peer")], reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }] };
}

function decodedResponse(request, extra = {}) {
  const response = {
    protocolVersion: 1,
    requestId: request.requestId,
    expectedUid: request.expectedUid,
    deviceId: request.deviceId,
    cursor: "cursor-1",
    changes: [],
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    conflicts: [],
    rejected: [],
    ...extra,
  };
  if (request.transferId !== undefined && response.transferId === undefined && response.conflicts.length === 0 && response.rejected.length === 0) response.transferId = request.transferId;
  return loadTypeScriptModule(contractPath).decodeSyncResponse(response);
}

function makeCoordinator(transport, durable = new Map()) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const coordinator = createSyncCoordinator({
    deviceId: "atomic-device",
    transport,
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {},
    clearRemote: () => {},
    now: () => AT,
  });
  return { coordinator, durable };
}

async function bootstrap(coordinator) {
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "verified account baseline must settle before a confirmed transfer");
}

test("a conflict rolls back the whole transfer and keep-server resumes every uncommitted peer", async () => {
  const sent = [];
  let conflictOperation;
  let phase = "bootstrap";
  const transport = {
    async sync(request) {
      sent.push(structuredClone(request));
      if (phase === "bootstrap") { phase = "conflict"; return decodedResponse(request); }
      if (phase === "conflict") {
        conflictOperation = request.operations.find((operation) => operation.entityId === "conflicted");
        assert.ok(conflictOperation, "fixture must target one member of a multi-operation transfer");
        const conflict = decodedResponse(request, {
          // A rolled-back 409 is deliberately not a successful transfer response.
          acknowledgements: [],
          conflicts: [{ operationId: conflictOperation.operationId, entityId: conflictOperation.entityId, baseRevision: null, serverRecord: { entity: "task", entityId: "conflicted", revision: 9, deleted: false, payload: task("conflicted", "Server version") } }],
          rejected: [],
        });
        assert.equal(Object.hasOwn(conflict, "transferId"), false, "409 conflict response has no transfer acknowledgement identity");
        assert.equal(conflict.acknowledgements.length, 0, "409 conflict response cannot acknowledge a partly rolled-back batch");
        phase = "resume";
        return conflict;
      }
      return decodedResponse(request);
    },
  };
  const { coordinator } = makeCoordinator(transport);
  await bootstrap(coordinator);

  await assert.rejects(
    coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId: "atomic-transfer" }),
    (error) => error?.code === "CONFLICT",
    "one member conflict must be actionable rather than appear as a confirmed transfer",
  );
  const blocked = coordinator.getDurableState();
  assert.equal(blocked?.guestTransfer?.nextBatch, 0, "a rolled-back batch remains recoverable before a user choice");
  assert.ok(blocked?.guestTransfer?.batches[0].operations.some((operation) => operation.entityId === "peer"), "the uncommitted peer remains in the retained batch");
  assert.ok(blocked?.conflicts.some((entry) => entry.operation.operationId === conflictOperation.operationId && entry.serverRecord.revision === 9), "the user receives the exact conflict and server revision needed for a choice");

  await coordinator.resolveConflict({ operationId: conflictOperation.operationId, strategy: "server", uid: "account-a", generation: 1, serverRevision: 9 });
  await coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId: "atomic-transfer" });
  const resumed = sent.slice(2).flatMap((request) => request.operations);
  assert.ok(resumed.some((operation) => operation.entityId === "peer"), "after keep-server and explicit resume, every previously uncommitted peer is delivered rather than silently discarded");
  coordinator.dispose();
});

test("an incomplete or uncorrelated acknowledgement retains the complete guest batch", async () => {
  let transferRequest;
  const transport = {
    async sync(request) {
      if (request.operations.length === 0) return decodedResponse(request);
      transferRequest = structuredClone(request);
      return decodedResponse(request, {
        acknowledgements: [{ operationId: "uncorrelated-operation", entityId: request.operations[0].entityId, revision: 1 }],
      });
    },
  };
  const { coordinator } = makeCoordinator(transport);
  await bootstrap(coordinator);
  await assert.rejects(
    coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId: "uncorrelated-ack" }),
    (error) => error?.code === "UNAVAILABLE",
    "an uncorrelated acknowledgement cannot confirm a transfer",
  );
  const retained = coordinator.getDurableState()?.guestTransfer;
  assert.equal(retained?.nextBatch, 0, "no incomplete batch advances as if it were durable");
  assert.deepEqual(retained?.batches[0].operations.map((operation) => operation.operationId), transferRequest.operations.map((operation) => operation.operationId), "every unacknowledged operation keeps its original identity for retry");
  coordinator.dispose();
});
