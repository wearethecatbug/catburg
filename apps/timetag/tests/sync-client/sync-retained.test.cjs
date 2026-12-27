"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createSyncCoordinator } = loadTypeScriptModule(path.join(appRoot, "src", "features", "sync", "client.ts"));

const AT = "2026-12-27T00:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function eventually(predicate, message) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function snapshot(overrides = {}) {
  return {
    formatVersion: 2,
    tasks: [],
    reminders: [],
    todos: [],
    workspaceEntries: [],
    ...overrides,
  };
}

function task(id) {
  return { id, title: "Anchor", workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT };
}

const baselineChanges = [
  { entity: "task", entityId: "task-anchor", revision: 1, deleted: false, payload: task("task-anchor") },
  { entity: "workspace", entityId: "work", revision: 1, deleted: false, payload: { id: "work", label: "Work" } },
  { entity: "workspace", entityId: "home", revision: 1, deleted: false, payload: { id: "home", label: "Home" } },
];

function reply(request, extra = {}) {
  return {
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
}

function harness(transport, durable = new Map()) {
  const coordinator = createSyncCoordinator({
    transport,
    deviceId: "retained-test-device",
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {},
    clearRemote: () => {},
    now: () => AT,
  });
  return { coordinator, durable };
}

test("twice-refused new reminder, todo, and custom workspace remain durably blocked without another send", async (t) => {
  const requests = [];
  const durable = new Map([["account-a", {
    version: 1,
    uid: "account-a",
    generation: 1,
    deviceId: "retained-test-device",
    cursor: "cursor-0",
    snapshot: snapshot({ tasks: [task("task-anchor")], workspaceEntries: [{ id: "work", label: "Work" }] }),
    revisions: { "task:task-anchor": 1, "workspace:work": 1 },
    pending: [],
    conflicts: [],
  }]]);
  const { coordinator } = harness({
    async sync(request) {
      requests.push(structuredClone(request));
      if (request.operations.length) return reply(request, { acknowledgements: [], rejected: request.operations.map(({ operationId }) => ({ operationId, code: "RESYNC_REQUIRED", retryable: false })) });
      return reply(request, { changes: baselineChanges });
    },
  }, durable);
  t.after(() => coordinator.dispose());

  const initial = snapshot({
    tasks: [task("task-anchor")],
    reminders: [{ id: "reminder-retained", taskId: "task-anchor", enabled: true, kind: "scheduled", remote: { state: "active" }, schedule: { cadence: "daily", localDate: "2026-12-27", localTime: "00:00", timeZone: "UTC", nextOccurrenceAt: AT } }],
    todos: [{ id: "todo-retained", title: "Keep locally", createdAt: AT, updatedAt: AT, completedAt: null }],
    workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }, { id: "workspace-retained", label: "Keep locally" }],
  });
  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "initial baseline must complete");
  coordinator.observeLocalSnapshot(initial, "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "the second refused immutable batch must become an explicit conflict");

  const retained = durable.get("account-a");
  const sent = requests.flatMap((request) => request.operations);
  assert.deepEqual(new Set(sent.map((operation) => operation.entity)), new Set(["reminder", "todo", "workspace"]));
  assert.equal(sent.length, 6, "each fresh local record receives only its original send and one post-baseline retry");
  assert.equal(retained.pending.length, 3, "no refused local record is discarded");
  assert.deepEqual(new Set(retained.blockedOperationIds), new Set(retained.pending.map((operation) => operation.operationId)), "every refused operation is durably blocked");

  const requestCountBeforeUpdate = requests.length;
  coordinator.observeLocalSnapshot(snapshot({
    tasks: [task("task-anchor")],
    reminders: [{ ...initial.reminders[0], schedule: { ...initial.reminders[0].schedule, localTime: "00:00" } }],
    todos: [{ ...initial.todos[0], title: "Still retained" }],
    workspaceEntries: [initial.workspaceEntries[0], initial.workspaceEntries[1], { ...initial.workspaceEntries[2], label: "Still retained" }],
  }), "local");
  coordinator.retry();
  await tick(); await tick();
  const blockedEntityIds = new Set(["reminder-retained", "todo-retained", "workspace-retained"]);
  assert.equal(requests.slice(requestCountBeforeUpdate).flatMap((request) => request.operations).some((operation) => blockedEntityIds.has(operation.entityId)), false, "a blocked local record is neither resent nor silently replaced by a fresh duplicate");
  assert.equal(durable.get("account-a").pending.length, 3, "the retained local records survive the later local projection");
});

test("a recordless terminal conflict for a non-null-base todo remains retained and blocked", async (t) => {
  const requests = [];
  const original = { id: "todo-existing", title: "Before", createdAt: AT, updatedAt: AT, completedAt: null };
  const durable = new Map([["account-a", {
    version: 1,
    uid: "account-a",
    generation: 1,
    deviceId: "retained-test-device",
    cursor: "cursor-0",
    snapshot: snapshot({ todos: [original] }),
    revisions: { "todo:todo-existing": 4 },
    pending: [],
    conflicts: [],
  }]]);
  const { coordinator } = harness({
    async sync(request) {
      requests.push(structuredClone(request));
      if (!request.operations.length) return reply(request);
      return reply(request, { acknowledgements: [], rejected: request.operations.map(({ operationId }) => ({ operationId, code: "CONFLICT", retryable: false })) });
    },
  }, durable);
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle", "durable baseline must complete");
  coordinator.observeLocalSnapshot(snapshot({ todos: [{ ...original, title: "Locally edited", updatedAt: "2026-12-27T01:00:00.000Z" }] }), "local");
  await eventually(() => coordinator.getStatus().kind === "conflict", "recordless terminal conflict must require explicit resolution");

  const retained = durable.get("account-a");
  assert.equal(retained.pending.length, 1, "the non-null-base local edit remains durable");
  assert.equal(retained.pending[0].baseRevision, 4, "the retained operation preserves its known server base");
  assert.ok(retained.blockedOperationIds.includes(retained.pending[0].operationId), "the recordless terminal conflict is explicitly blocked");
  const sends = requests.filter((request) => request.operations.length);
  assert.equal(sends.length, 1, "terminal recordless conflict does not retry the immutable operation");
  coordinator.retry();
  await tick(); await tick();
  assert.equal(requests.filter((request) => request.operations.length).length, 1, "retry cannot unblock or resend the retained operation");
});

test("an explicit unrelated guest transfer is allowed, while a retained todo with the same key is refused", async (t) => {
  const retainedOperation = { operationId: "retained-todo-operation", entity: "todo", kind: "upsert", entityId: "todo-retained", baseRevision: null, occurredAt: AT, payload: { id: "todo-retained", title: "Retained", createdAt: AT, updatedAt: AT, completedAt: null } };
  const durable = new Map([["account-a", {
    version: 1, uid: "account-a", generation: 1, deviceId: "retained-test-device", cursor: "cursor-0",
    snapshot: snapshot(), revisions: {}, pending: [retainedOperation], blockedOperationIds: [retainedOperation.operationId], conflicts: [],
  }]]);
  const transfers = [];
  const { coordinator } = harness({
    async sync(request) {
      if (request.transferId) transfers.push(structuredClone(request));
      return reply(request, request.transferId ? { transferId: request.transferId } : {});
    },
  }, durable);
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getDurableState()?.uid === "account-a", "account state loads before consent");
  await coordinator.transferGuestSnapshot(snapshot({ todos: [{ id: "todo-guest", title: "Guest", createdAt: AT, updatedAt: AT, completedAt: null }] }), { uid: "account-a", generation: 1, transferId: "unrelated-consent" });
  assert.equal(transfers.flatMap((request) => request.operations).some((operation) => operation.entityId === "todo-guest"), true, "explicit consent may transfer a guest todo unrelated to the retained record");
  assert.ok(durable.get("account-a").blockedOperationIds.includes(retainedOperation.operationId), "guest delivery cannot unblock the old retained operation");

  await assert.rejects(
    coordinator.transferGuestSnapshot(snapshot({ todos: [{ id: "todo-retained", title: "Collision", createdAt: AT, updatedAt: AT, completedAt: null }] }), { uid: "account-a", generation: 1, transferId: "same-key-consent" }),
    { code: "RESYNC_REQUIRED" },
    "same entity/id overlap is never silently imported as a new guest duplicate",
  );
});

test("a purged recordless task-delete conflict is discarded without inventing a receipt while an unrelated edit retries", async (t) => {
  const requests = [];
  const originalTask = task("purged-task");
  const originalTodo = { id: "todo-unrelated", title: "Before", createdAt: AT, updatedAt: AT, completedAt: null };
  const durable = new Map();
  let rejectPurgedDeletion = false;
  const transport = {
    async sync(request) {
      requests.push(structuredClone(request));
      const obsoleteDelete = request.operations.find((operation) => operation.entity === "task" && operation.entityId === "purged-task" && operation.kind === "delete");
      if (rejectPurgedDeletion && obsoleteDelete) {
        return reply(request, {
          acknowledgements: [],
          conflicts: [],
          rejected: [{ operationId: obsoleteDelete.operationId, code: "CONFLICT", retryable: false }],
        });
      }
      return reply(request);
    },
  };
  const { coordinator } = harness(transport, durable);
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.some((request) => request.operations.length === 0) && coordinator.getDurableState()?.cursor === "cursor-1" && coordinator.getStatus().kind === "idle", "the retained account baseline must complete");
  coordinator.observeLocalSnapshot(snapshot({ tasks: [originalTask], todos: [originalTodo] }), "local");
  await eventually(() => coordinator.getDurableState()?.revisions["task:purged-task"] === 1 && coordinator.getDurableState()?.revisions["todo:todo-unrelated"] === 2 && coordinator.getDurableState()?.pending.length === 0, "the task deletion must start from an acknowledged positive base revision");
  const requestCountBeforeDelete = requests.length;
  rejectPurgedDeletion = true;
  coordinator.observeLocalSnapshot(snapshot({ todos: [{ ...originalTodo, title: "Valid unrelated edit", updatedAt: "2026-12-27T01:00:00.000Z" }] }), "local");
  await eventually(() => requests.slice(requestCountBeforeDelete).some((request) => request.operations.length > 0) && coordinator.getStatus().kind === "idle" && durable.get("account-a")?.pending?.length === 0, "the obsolete deletion must be dropped and the unrelated edit acknowledged");

  const operationRequests = requests.slice(requestCountBeforeDelete).filter((request) => request.operations.length > 0);
  const deletedAttempts = operationRequests.flatMap((request) => request.operations).filter((operation) => operation.entity === "task" && operation.entityId === "purged-task");
  const unrelatedAttempts = operationRequests.flatMap((request) => request.operations).filter((operation) => operation.entity === "todo" && operation.entityId === "todo-unrelated");
  const rejectedBatch = operationRequests.find((request) => request.operations.some((operation) => operation.operationId === deletedAttempts[0]?.operationId));
  assert.deepEqual(rejectedBatch?.operations.map((operation) => [operation.entity, operation.kind, operation.entityId]), [["task", "delete", "purged-task"], ["todo", "upsert", "todo-unrelated"]], "the terminal recordless rejection rolls back one batch containing the positive-base delete and valid unrelated edit");
  assert.equal(deletedAttempts.length, 1, "the obsolete deletion is never replayed after the terminal recordless rejection");
  assert.equal(unrelatedAttempts.length, 2, "the rolled-back unrelated edit retries once and is then acknowledged");
  assert.equal(new Set(unrelatedAttempts.map((operation) => operation.operationId)).size, 1, "the retry preserves its original immutable operation id");
  const settled = durable.get("account-a");
  assert.equal(settled.revisions["task:purged-task"], 1, "the rejection cannot synthesize a new task revision");
  assert.equal(settled.snapshot.tasks.some((entry) => entry.id === "purged-task"), false, "the purged task remains locally deleted after the rejection");

  coordinator.dispose();
  const { coordinator: reloaded } = harness(transport, durable);
  t.after(() => reloaded.dispose());
  reloaded.observeIdentity({ uid: "account-a", generation: 2, verified: true });
  await eventually(() => requests.filter((request) => request.operations.length === 0).length >= 2 && reloaded.getDurableState()?.generation === 2 && reloaded.getStatus().kind === "idle", "reload must restore the settled durable outbox");
  assert.equal(reloaded.getDurableState()?.pending.length, 0, "reload must not restore an obsolete deletion or acknowledged unrelated edit");
  assert.equal(reloaded.getDurableState()?.snapshot.tasks.some((entry) => entry.id === "purged-task"), false, "reload preserves the local deletion");
});
