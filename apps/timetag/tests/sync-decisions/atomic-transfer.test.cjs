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

function reminder(id, taskId) {
  return {
    id, taskId, title: id, enabled: true, kind: "scheduled",
    schedule: { cadence: "daily", localDate: "2026-12-27", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-27T09:00:00.000Z" },
  };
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
  test(`a mixed guest conflict keeps peers for explicit resume after choosing ${strategy}`, async (t) => {
    const sent = [];
    let phase = "bootstrap";
    let original;
    const guest = guestSnapshot();
    const serverTask = task("conflicted", "Server version");
    const serverReminder = { ...reminder("server-linked", "conflicted"), state: "active" };
    if (strategy === "both") {
      guest.reminders = [
        { ...reminder("linked", "conflicted"), remote: { state: "active" } },
        { ...reminder("independent", "peer"), remote: { state: "active" } },
      ];
    }
    const transport = {
      async sync(request) {
        sent.push(structuredClone(request));
        if (phase === "bootstrap") {
          phase = "conflict";
          return decodedResponse(request, { changes: [
            { entity: "task", entityId: serverTask.id, revision: 9, deleted: false, payload: serverTask },
            { entity: "reminder", entityId: serverReminder.id, revision: 10, deleted: false, payload: serverReminder },
          ] });
        }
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
    t.after(() => coordinator.dispose());
    await bootstrap(coordinator);
    const before = coordinator.getDurableState().snapshot;
    assert.equal(before.reminders.find(({ id }) => id === serverReminder.id)?.taskId, serverTask.id, "the baseline contains an actual server reminder link");
    await assert.rejects(
      coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: `mixed-${strategy}` }),
      (error) => error?.code === "CONFLICT",
      "the failed batch must expose a real conflict before either choice is available",
    );
    const initialReminders = sent.at(-1).operations.filter(({ entity }) => entity === "reminder");
    if (strategy === "both") {
      assert.deepEqual(initialReminders.map(({ entityId, payload }) => [entityId, payload.taskId]).sort(), [
        ["independent", "peer"], ["linked", "conflicted"],
      ], "the consented initial atomic attempt carries both original guest links");
    }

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

    await eventually(() => coordinator.getDurableState()?.pending.length === 0 && coordinator.getStatus().kind === "idle", "the conflict choice must settle before the independent guest batch can resume");
    await coordinator.retry();
    assert.equal(sent.slice(choiceStart).flatMap(({ operations }) => operations).some(({ entity }) => entity === "reminder"), false,
      "the conflict choice and ordinary sync retry cannot resend reminders without explicit guest-transfer resume");
    const resumeStart = sent.length;
    await coordinator.resumeGuestTransfer(guest, { uid: "account-a", generation: 1, transferId: `mixed-${strategy}` });
    const resumed = sent.slice(resumeStart).flatMap((request) => request.operations);
    assert.equal(resumed.filter((operation) => operation.entityId === "peer").length, 1, "explicit resume sends the unrelated peer exactly once");
    assert.equal(resumed.some((operation) => operation.operationId === original.operationId), false, "explicit resume never replays the rejected conflicting operation");
    if (strategy === "both") {
      const accepted = coordinator.getDurableState().snapshot;
      const guestCopies = accepted.tasks.filter(({ title }) => title === "Guest conflict");
      assert.deepEqual(guestCopies.map(({ id }) => id), [replacement.entityId], "the actual acknowledged fresh task is the sole guest copy");
      assert.deepEqual(accepted.tasks.find(({ id }) => id === serverTask.id), before.tasks.find(({ id }) => id === serverTask.id),
        "Keep Both preserves the complete colliding server task");
      assert.deepEqual(accepted.reminders.find(({ id }) => id === serverReminder.id), before.reminders.find(({ id }) => id === serverReminder.id),
        "Keep Both preserves the complete pre-existing server reminder");
      const resumedReminders = resumed.filter(({ entity }) => entity === "reminder");
      assert.deepEqual(resumedReminders.map(({ entityId }) => entityId).sort(), ["independent", "linked"], "only the two consented guest reminders are submitted, once each");
      assert.deepEqual(resumedReminders.find(({ entityId }) => entityId === "independent").payload,
        initialReminders.find(({ entityId }) => entityId === "independent").payload, "the independent reminder keeps its original link and schedule");
      const originalLinked = initialReminders.find(({ entityId }) => entityId === "linked");
      assert.deepEqual(resumedReminders.find(({ entityId }) => entityId === "linked").payload,
        { ...originalLinked.payload, taskId: guestCopies[0].id }, "the linked guest reminder preserves its identity and schedule and follows the accepted guest copy");
      assert.deepEqual(accepted.reminders.filter(({ id }) => id === "linked").map(({ taskId }) => taskId),
        [guestCopies[0].id], "the account projection contains exactly one linked guest reminder on the accepted copy");
    }
  });
}

for (const [choiceOrder, reminderStrategy] of [
  [["task", "reminder"], "both"],
  [["reminder", "task"], "both"],
  [["task", "reminder"], "local"],
]) {
  const name = reminderStrategy === "local"
    ? "Keep Device holds the conditional guest reminder update for explicit Resume after task Keep Both"
    : "Keep Both holds a colliding guest reminder for Resume when choosing " + choiceOrder[0] + " first";
  test(name, async (t) => {
    const consent = { uid: "account-a", generation: 1, transferId: "dual-collision" };
    const guest = guestSnapshot();
    guest.reminders = [{
      ...reminder("linked", "conflicted"), title: "Guest schedule", remote: { state: "active" },
    }];
    const serverTask = { entity: "task", entityId: "conflicted", revision: 9, deleted: false,
      payload: task("conflicted", "Server version") };
    const serverReminder = { entity: "reminder", entityId: "linked", revision: 10, deleted: false,
      payload: { ...reminder("linked", "conflicted"), title: "Account schedule", state: "active" } };
    const recordKey = ({ entity, entityId }) => entity + ":" + entityId;
    const originalRecords = [serverTask, serverReminder];
    const account = new Map(originalRecords.map((record) => [recordKey(record), record]));
    const exchanges = [];
    const { decodeSyncRequest } = loadTypeScriptModule(contractPath);

    const transport = { async sync(wireRequest) {
      const exchange = { request: structuredClone(wireRequest), response: null };
      exchanges.push(exchange);
      const request = decodeSyncRequest(wireRequest);
      const reply = (extra) => {
        exchange.response = decodedResponse(request, extra);
        return exchange.response;
      };
      if (exchanges.length === 1) return reply({ changes: originalRecords });

      const conflicts = [];
      for (const operation of request.operations) {
        const current = account.get(recordKey(operation));
        if (current && operation.baseRevision !== current.revision) {
          const { operationId, entityId, baseRevision } = operation;
          conflicts.push({ operationId, entityId, baseRevision, serverRecord: current });
        }
      }
      // The sync service reports every collision and rolls back the whole request.
      if (conflicts.length) return reply({ conflicts, acknowledgements: [] });

      const changes = request.operations.map(({ entity, entityId, kind, payload }) => ({
        entity, entityId, revision: (account.get(recordKey({ entity, entityId }))?.revision ?? 0) + 1,
        deleted: kind === "delete", ...(kind === "upsert" ? { payload } : {}),
      }));
      const response = reply({
        changes,
        acknowledgements: changes.map(({ entityId, revision }, index) => ({
          operationId: request.operations[index].operationId, entityId, revision,
        })),
      });
      for (const change of changes) account.set(recordKey(change), change);
      return response;
    } };

    const { coordinator } = makeCoordinator(transport);
    t.after(() => coordinator.dispose());
    await bootstrap(coordinator);
    const before = coordinator.getDurableState().snapshot;
    assert.equal(before.reminders.find(({ id }) => id === serverReminder.entityId)?.taskId, serverTask.entityId);
    const initialStart = exchanges.length;
    await assert.rejects(coordinator.transferGuestSnapshot(guest, consent), (error) => error?.code === "CONFLICT");
    const initial = exchanges.find(({ request }, index) => index >= initialStart && request.transferId);
    assert.ok(initial, "the confirmed action must reach the atomic transfer boundary");
    assert.equal(initial.request.expectedUid, consent.uid);
    assert.deepEqual(initial.response.conflicts.map(({ serverRecord }) => recordKey(serverRecord)).sort(),
      ["reminder:linked", "task:conflicted"], "one rejected batch reports both the task and its linked reminder");
    assert.deepEqual(initial.response.acknowledgements, [], "the rollback has no accepted writes");
    assert.equal(Object.hasOwn(initial.response, "transferId"), false);
    assert.deepEqual([...account.values()], originalRecords, "the rejected batch commits neither collisions nor peers");

    const { conflicts } = coordinator.getDurableState();
    assert.deepEqual(conflicts.map(({ operation }) => recordKey(operation)).sort(),
      ["reminder:linked", "task:conflicted"], "the coordinator exposes both observed conflicts for user decisions");
    const decisionsStart = exchanges.length;
    for (const entity of choiceOrder) {
      const { operation, serverRecord } = conflicts.find((entry) => entry.operation.entity === entity);
      await coordinator.resolveConflict({
        operationId: operation.operationId, strategy: entity === "reminder" ? reminderStrategy : "both", uid: consent.uid,
        generation: consent.generation, serverRevision: serverRecord.revision,
      });
      await coordinator.retry();
    }
    await eventually(() => coordinator.getDurableState()?.conflicts.length === 0
      && coordinator.getStatus().kind === "idle", "both choices and ordinary sync must settle without Resume");

    const resumeStart = exchanges.length;
    let resumeError = null;
    try {
      await coordinator.resumeGuestTransfer(guest, consent);
    } catch (error) {
      resumeError = error?.code ?? error?.message ?? String(error);
    }

    const taskCopies = [...account.values()].filter(({ entity, entityId, payload }) =>
      entity === "task" && entityId !== serverTask.entityId && payload?.title === guest.tasks[0].title);
    assert.equal(taskCopies.length, 1, "the target must be the sole account-side copy of the guest task");
    const copyId = taskCopies[0].entityId;
    const copyAck = exchanges.findIndex(({ request, response }) => {
      const taskCopy = request.operations.find(({ entity, entityId }) => entity === "task" && entityId === copyId);
      return taskCopy && response?.acknowledgements.some(({ entityId, operationId, revision }) =>
        entityId === copyId && operationId === taskCopy.operationId && revision === taskCopies[0].revision);
    });
    assert.ok(copyAck >= decisionsStart, "the target ID must come from an actual task-copy acknowledgement");

    const reminderWrites = (from, to) => exchanges.slice(from, to)
      .flatMap(({ request }) => request.operations.filter(({ entity }) => entity === "reminder"));
    const firstResumedReminder = exchanges.findIndex(({ request }, index) => index >= resumeStart
      && request.operations.some(({ entity }) => entity === "reminder"));
    const resumed = reminderWrites(resumeStart);
    const newReminders = [...account.values()].filter(({ entity, entityId }) =>
      entity === "reminder" && entityId !== serverReminder.entityId);
    const after = coordinator.getDurableState().snapshot;
    const rejectedIds = new Set(initial.response.conflicts.map(({ operationId }) => operationId));

    if (reminderStrategy === "local") {
      const observedReminder = initial.response.conflicts.find(({ serverRecord }) => serverRecord.entity === "reminder").serverRecord;
      const acceptedReminder = account.get(recordKey(observedReminder));
      assert.deepEqual(account.get(recordKey(serverTask)), serverTask, "Keep Both preserves the original server task");
      assert.deepEqual({
        reminderWritesBeforeResume: reminderWrites(exchanges.indexOf(initial) + 1, resumeStart)
          .map(({ entityId, baseRevision, payload }) => ({ entityId, baseRevision, taskId: payload?.taskId })),
        resumeError,
        reminderWritesAfterResume: exchanges.slice(resumeStart).flatMap(({ request }) =>
          request.operations.filter(({ entity }) => entity === "reminder").map((operation) => ({
            uid: request.expectedUid,
            transferId: request.transferId,
            kind: operation.kind,
            id: operation.entityId,
            baseRevision: operation.baseRevision,
            taskId: operation.payload?.taskId,
          }))),
        taskAckPrecedesReminder: firstResumedReminder > copyAck,
        acceptedReminder: {
          revision: acceptedReminder.revision,
          taskId: acceptedReminder.payload?.taskId,
          title: acceptedReminder.payload?.title,
          schedule: acceptedReminder.payload?.schedule,
        },
        resumedUpdateAcknowledged: exchanges.slice(resumeStart).some(({ request, response }) =>
          request.operations.some(({ entity, entityId, operationId }) => entity === "reminder"
            && entityId === observedReminder.entityId && response?.acknowledgements.some((ack) =>
              ack.operationId === operationId && ack.entityId === entityId && ack.revision === acceptedReminder.revision))),
        extraReminders: newReminders.map(({ entityId }) => entityId),
        projectedReminderTargets: after.reminders.filter(({ id }) => id === observedReminder.entityId).map(({ taskId }) => taskId),
        rejectedOperationsResubmitted: exchanges.slice(decisionsStart).some(({ request }) =>
          request.operations.some(({ operationId }) => rejectedIds.has(operationId))),
      }, {
        reminderWritesBeforeResume: [],
        resumeError: null,
        reminderWritesAfterResume: [{
          uid: consent.uid,
          transferId: undefined,
          kind: "upsert",
          id: observedReminder.entityId,
          baseRevision: observedReminder.revision,
          taskId: copyId,
        }],
        taskAckPrecedesReminder: true,
        acceptedReminder: {
          revision: observedReminder.revision + 1,
          taskId: copyId,
          title: guest.reminders[0].title,
          schedule: guest.reminders[0].schedule,
        },
        resumedUpdateAcknowledged: true,
        extraReminders: [],
        projectedReminderTargets: [copyId],
        rejectedOperationsResubmitted: false,
      }, "only explicit Resume can conditionally update the existing reminder and link it to the acknowledged guest task copy");
      return;
    }

    assert.deepEqual([account.get(recordKey(serverTask)), account.get(recordKey(serverReminder))], originalRecords,
      "Keep Both preserves both complete server rows and their link");
    assert.deepEqual(after.tasks.find(({ id }) => id === serverTask.entityId),
      before.tasks.find(({ id }) => id === serverTask.entityId));
    assert.deepEqual(after.reminders.find(({ id }) => id === serverReminder.entityId),
      before.reminders.find(({ id }) => id === serverReminder.entityId));

    assert.deepEqual({
      reminderTargetsBeforeResume: reminderWrites(decisionsStart, resumeStart).map(({ payload }) => payload?.taskId),
      resumeError,
      reminderTargetsAfterResume: resumed.map(({ payload }) => payload?.taskId),
      taskAckPrecedesReminder: firstResumedReminder > copyAck,
      acceptedReminderTargets: newReminders.map(({ payload }) => payload?.taskId),
      resumedReminderAcknowledged: exchanges.slice(resumeStart).some(({ request, response }) =>
        request.operations.some(({ entity, entityId, operationId }) => entity === "reminder"
          && response?.acknowledgements.some((ack) => ack.entityId === entityId && ack.operationId === operationId))),
      projectedReminderTargets: after.reminders.filter(({ id }) => id !== serverReminder.entityId).map(({ taskId }) => taskId),
      rejectedOperationsResubmitted: exchanges.slice(decisionsStart).some(({ request }) =>
        request.operations.some(({ operationId }) => rejectedIds.has(operationId))),
    }, {
      reminderTargetsBeforeResume: [],
      resumeError: null,
      reminderTargetsAfterResume: [copyId],
      taskAckPrecedesReminder: true,
      acceptedReminderTargets: [copyId],
      resumedReminderAcknowledged: true,
      projectedReminderTargets: [copyId],
      rejectedOperationsResubmitted: false,
    }, "only explicit Resume can submit one guest reminder copy, linked to the acknowledged guest task copy");

    assert.equal(newReminders[0].payload.title, guest.reminders[0].title);
    assert.deepEqual(newReminders[0].payload.schedule, guest.reminders[0].schedule);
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
