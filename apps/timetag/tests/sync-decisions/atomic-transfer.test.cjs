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

function makeCoordinator(transport, durable = new Map(), reconcile = false) {
  const { createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const coordinator = createSyncCoordinator({
    deviceId: "atomic-device",
    transport,
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state, base) => {
      const current = durable.get(uid) ?? null;
      const next = reconcile && JSON.stringify(base) !== JSON.stringify(current)
        ? reconcileSyncDurableState(base, current, state)
        : state;
      const stored = structuredClone(next);
      durable.set(uid, stored);
      return structuredClone(stored);
    },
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

test("a peer outbox save before keep-server resumes once without resending the discarded guest conflict", async () => {
  const sent = [];
  let phase = "bootstrap";
  let conflictOperation;
  const transport = { async sync(request) {
    sent.push(structuredClone(request));
    if (phase === "bootstrap") { phase = "conflict"; return decodedResponse(request); }
    if (phase === "conflict") {
      conflictOperation = request.operations.find((operation) => operation.entityId === "conflicted");
      phase = "resume";
      return decodedResponse(request, { acknowledgements: [], conflicts: [{ operationId: conflictOperation.operationId, entityId: "conflicted", baseRevision: null, serverRecord: { entity: "task", entityId: "conflicted", revision: 9, deleted: false, payload: task("conflicted", "Server version") } }], rejected: [] });
    }
    return decodedResponse(request);
  } };
  const { coordinator, durable } = makeCoordinator(transport, new Map(), true);
  await bootstrap(coordinator);
  await assert.rejects(coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId: "delayed-peer" }), (error) => error?.code === "CONFLICT");
  const beforeChoice = durable.get("account-a");
  const independent = { operationId: "peer-before-choice", entity: "task", kind: "upsert", entityId: "outside-transfer", baseRevision: null, occurredAt: AT, payload: task("outside-transfer", "Saved by peer tab") };
  const { reconcileSyncDurableState } = loadTypeScriptModule(clientPath);
  const peerSave = { ...structuredClone(beforeChoice), pending: [...beforeChoice.pending, independent], snapshot: { ...beforeChoice.snapshot, tasks: [...beforeChoice.snapshot.tasks, independent.payload] } };
  durable.set("account-a", reconcileSyncDurableState(beforeChoice, beforeChoice, peerSave));

  await coordinator.resolveConflict({ operationId: conflictOperation.operationId, strategy: "server", uid: "account-a", generation: 1, serverRevision: 9 });
  await coordinator.resumeGuestTransfer(guestSnapshot(), { uid: "account-a", generation: 1, transferId: "delayed-peer" });
  const resumed = sent.slice(2).flatMap((request) => request.operations);
  assert.equal(resumed.filter((operation) => operation.operationId === conflictOperation.operationId).length, 0, "keep-server must never resend the discarded conflict row");
  const peerDeliveries = resumed.filter((operation) => operation.operationId === independent.operationId);
  const independentlyRetained = coordinator.getDurableState()?.pending.some((operation) => operation.operationId === independent.operationId) ?? false;
  assert.ok(peerDeliveries.length === 1 || independentlyRetained, "the unrelated peer row is either delivered once or durably retained for its normal retry");
  assert.ok(peerDeliveries.length <= 1, "the unrelated peer row is never sent more than once by the resumed transfer");
  coordinator.dispose();
});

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

for (const strategy of ["local", "both"]) {
  test(`a mixed guest conflict keeps the peer for one explicit resume after choosing ${strategy}`, async () => {
    const sent = [];
    let phase = "bootstrap";
    let original;
    const transport = {
      async sync(request) {
        sent.push(structuredClone(request));
        if (phase === "bootstrap") { phase = "conflict"; return decodedResponse(request); }
        if (phase === "conflict") {
          original = request.operations.find((operation) => operation.entityId === "conflicted");
          assert.ok(original, "fixture must create a genuine conflict within a multi-record guest batch");
          phase = "settle-choice";
          return decodedResponse(request, {
            acknowledgements: [],
            conflicts: [{ operationId: original.operationId, entityId: original.entityId, baseRevision: null, serverRecord: { entity: "task", entityId: "conflicted", revision: 9, deleted: false, payload: task("conflicted", "Server version") } }],
          });
        }
        return decodedResponse(request);
      },
    };
    const { coordinator } = makeCoordinator(transport);
    await bootstrap(coordinator);
    await assert.rejects(
      coordinator.transferGuestSnapshot(guestSnapshot(), { uid: "account-a", generation: 1, transferId: `mixed-${strategy}` }),
      (error) => error?.code === "CONFLICT",
      "the failed batch must expose a real conflict before either choice is available",
    );

    const choiceStart = sent.length;
    await coordinator.resolveConflict({ operationId: original.operationId, strategy, uid: "account-a", generation: 1, serverRevision: 9 });
    await eventually(
      () => sent.slice(choiceStart).some((request) => request.operations.some((operation) => operation.payload?.title === "Guest conflict")),
      "a non-server choice must send a replacement rather than discard the selected guest value",
    );
    const afterChoice = coordinator.getDurableState();
    const replacement = sent.slice(choiceStart).flatMap((request) => request.operations).find((operation) => operation.payload?.title === "Guest conflict");
    assert.ok(replacement, "a non-server choice must replace the conflicted guest operation rather than discard it");
    assert.notEqual(replacement.operationId, original.operationId, "the rejected guest operation must never be replayed with its original identity");
    assert.equal(replacement.payload.title, "Guest conflict", "the replacement keeps the guest value selected by the user");
    if (strategy === "local") {
      assert.equal(replacement.entityId, "conflicted", "keep-local writes the selected guest value against the original entity");
      assert.equal(replacement.baseRevision, 9, "keep-local must use the accepted server revision as its base");
    } else {
      assert.notEqual(replacement.entityId, "conflicted", "keep-both creates a distinct task identity");
      assert.equal(replacement.payload.id, replacement.entityId, "the copy payload identity matches its separate task identity");
      assert.equal(afterChoice?.snapshot?.tasks.find((value) => value.id === "conflicted")?.title, "Server version", "keep-both preserves the server record");
    }
    assert.ok(afterChoice?.guestTransfer?.batches.flatMap((batch) => batch.operations).some((operation) => operation.entityId === "peer"), "the unrelated peer remains held for explicit guest-transfer resume");

    await eventually(() => coordinator.getDurableState()?.pending.length === 0, "the conflict choice must settle before the independent guest batch can resume");
    const resumeStart = sent.length;
    await coordinator.resumeGuestTransfer(guestSnapshot(), { uid: "account-a", generation: 1, transferId: `mixed-${strategy}` });
    const resumed = sent.slice(resumeStart).flatMap((request) => request.operations);
    assert.equal(resumed.filter((operation) => operation.entityId === "peer").length, 1, "explicit resume sends the unrelated peer exactly once");
    assert.equal(resumed.some((operation) => operation.operationId === original.operationId), false, "explicit resume never replays the rejected conflicting operation");
    coordinator.dispose();
  });
}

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
