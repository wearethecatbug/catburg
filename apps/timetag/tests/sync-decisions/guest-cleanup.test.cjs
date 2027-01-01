"use strict";

// Independent behavioral oracle. It invokes only the approved cleanup and coordinator
// APIs with synthetic snapshots; no browser storage, service, or database is used.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const cleanupPath = path.join(appRoot, "src", "features", "sync", "guestCleanup.ts");
const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const contractPath = path.join(appRoot, "src", "domain", "sync-contract", "index.cjs");
const AT = "2026-12-27T10:00:00.000Z";

function task(id, title, workspace = "work") {
  return { id, title, workspace, status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "paused", timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false }, reminders: [], createdAt: AT, updatedAt: AT };
}
function todo(id, title) { return { id, title, createdAt: AT, updatedAt: AT, completedAt: null }; }
function reminder(id, taskId, title) {
  return { id, taskId, title, enabled: true, kind: "scheduled", remote: { state: "active" }, schedule: { cadence: "daily", localDate: "2026-12-28", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-28T09:00:00.000Z" } };
}
function acknowledgement(entity, value, operationId = `op-${entity}-${value.id}`) {
  return { entity, entityId: value.id, operationId, revision: 1, transferredValue: structuredClone(value) };
}
function ids(entries) { return entries.map((entry) => entry.id).sort(); }
function settled(response) { return response.kind === "idle"; }
async function eventually(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

test("cleanup removes only exactly acknowledged unchanged guest records and preserves dependencies, builtins, and server wins", () => {
  const removableTask = task("remove-task", "Confirmed unchanged");
  const dependencyTask = task("dependency-task", "Confirmed but referenced");
  const serverOriginal = task("server-wins", "Guest title");
  const serverCurrent = task("server-wins", "Server title");
  const freshTask = task("fresh-task", "Created after consent", "studio");
  const removableTodo = todo("remove-todo", "Confirmed unchanged");
  const removableReminder = reminder("remove-reminder", "remove-task", "Confirmed unchanged");
  const dependentReminder = reminder("dependent-reminder", "dependency-task", "Still unacknowledged");
  const studio = { id: "studio", label: "Studio" };
  const current = {
    formatVersion: 2,
    tasks: [removableTask, dependencyTask, serverCurrent, freshTask],
    todos: [removableTodo, todo("fresh-todo", "Unacknowledged")],
    reminders: [removableReminder, dependentReminder],
    workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }, studio],
  };
  const acknowledgements = [
    acknowledgement("task", removableTask),
    acknowledgement("task", dependencyTask),
    acknowledgement("task", serverOriginal),
    acknowledgement("todo", removableTodo),
    acknowledgement("reminder", removableReminder),
    acknowledgement("workspace", studio),
    acknowledgement("workspace", current.workspaceEntries[0]),
    acknowledgement("workspace", current.workspaceEntries[1]),
  ];

  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const residual = planGuestCleanup(structuredClone(current), acknowledgements);

  assert.deepEqual(ids(residual.tasks), ["dependency-task", "fresh-task", "server-wins"], "only an exactly acknowledged task without a surviving reference may be removed");
  assert.deepEqual(ids(residual.todos), ["fresh-todo"], "an unacknowledged todo must survive");
  assert.deepEqual(ids(residual.reminders), ["dependent-reminder"], "an unacknowledged related reminder must survive");
  assert.deepEqual(ids(residual.workspaceEntries), ["home", "studio", "work"], "built-in and referenced workspaces must survive cleanup");
  assert.equal(residual.tasks.find((entry) => entry.id === "server-wins")?.title, "Server title", "a server-wins value differing from the transferred guest record is never removed");
});

test("a partial acknowledgement never removes an unacknowledged guest record or mutates its source snapshot", () => {
  const first = task("confirmed", "Confirmed");
  const second = task("not-confirmed", "Still pending");
  const current = { formatVersion: 2, tasks: [first, second], todos: [], reminders: [], workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }] };
  const before = structuredClone(current);
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const residual = planGuestCleanup(current, [acknowledgement("task", first)]);

  assert.deepEqual(current, before, "cleanup planning must not mutate guest source data before any persistence attempt");
  assert.deepEqual(ids(residual.tasks), ["not-confirmed"], "a partial acknowledgement can remove no record other than its exact confirmed member");
  assert.ok(residual.tasks.some((entry) => entry.id === "not-confirmed"), "a failed or incomplete transfer cannot erase its unacknowledged peer");
});

test("guest reminder cleanup requires the exact source value when its account link was remapped", () => {
  const sourceTask = task("conflicted", "Original guest task");
  const linked = reminder("linked", sourceTask.id, "Original linked reminder");
  const independent = todo("confirmed-peer", "Independent confirmation");
  const untouched = todo("unconfirmed-peer", "Still local");
  const guest = {
    formatVersion: 2, tasks: [sourceTask], reminders: [linked], todos: [independent, untouched],
    workspaceEntries: [{ id: "work", label: "Work" }],
  };
  const base = [acknowledgement("task", sourceTask), acknowledgement("todo", independent)];
  const sourceReceipt = acknowledgement("reminder", linked, "accepted-remap");
  const wireReceipt = { ...sourceReceipt, transferredValue: { ...linked, taskId: "fresh-account-copy" } };
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const before = structuredClone(guest);

  assert.deepEqual(planGuestCleanup(guest, []).todos, guest.todos, "after cancellation or failure zero accepted records are cleaned");
  const confirmed = planGuestCleanup(guest, [...base, sourceReceipt]);
  assert.deepEqual(confirmed, { ...guest, tasks: [], reminders: [], todos: [untouched] },
    "receipt evidence for both unchanged guest sources removes exactly that chain and the acknowledged peer");
  const unsafe = planGuestCleanup(guest, [...base, wireReceipt]);
  assert.deepEqual(unsafe, { ...guest, todos: [untouched] },
    "a receipt carrying only the account copy link cannot delete the local reminder or its source task");
  const contradictory = planGuestCleanup(guest, [...base, sourceReceipt, wireReceipt]);
  assert.deepEqual(contradictory, unsafe, "contradictory receipts cannot authorize cleanup");
  const editedGuest = { ...guest, reminders: [{ ...linked, title: "Edited after consent" }] };
  const edited = planGuestCleanup(editedGuest, [...base, sourceReceipt]);
  assert.deepEqual(edited, { ...editedGuest, todos: [untouched] }, "a changed guest reminder and its dependency survive");
  assert.deepEqual(planGuestCleanup(edited, [...base, sourceReceipt]), edited, "retry does not remove the retained chain or the unrelated record");
  assert.deepEqual(guest, before, "the original guest snapshot remains intact throughout planning");
});

test("completion receipts are consent-scoped and cannot authorize cleanup after identity switches", async () => {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  const { decodeSyncResponse } = loadTypeScriptModule(contractPath);
  const durable = new Map();
  const transport = { sync: async (request) => decodeSyncResponse({
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId,
    cursor: "cursor-1", changes: [], acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })), conflicts: [], rejected: [],
    ...(request.transferId === undefined ? {} : { transferId: request.transferId }),
  }) };
  const coordinator = createSyncCoordinator({
    deviceId: "guest-cleanup-device", transport,
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  try {
    coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => settled(coordinator.getStatus()), "account A bootstrap must settle");
    const snapshot = { formatVersion: 2, tasks: [task("guest-a", "A guest")], todos: [], reminders: [], workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }] };
    await coordinator.transferGuestSnapshot(snapshot, { uid: "account-a", generation: 1, transferId: "transfer-a" });
    const completion = coordinator.getGuestTransferCompletion({ uid: "account-a", generation: 1, transferId: "transfer-a" });
    assert.equal(completion?.uid, "account-a", "only the consenting account receives its completion receipt");
    const taskReceipts = completion?.acknowledgements.filter((acknowledgement) => acknowledgement.entity === "task" && acknowledgement.entityId === "guest-a") ?? [];
    assert.equal(taskReceipts.length, 1, "the completed guest transfer exposes its acknowledged guest task exactly once");
    assert.deepEqual(taskReceipts[0].transferredValue, snapshot.tasks[0], "receipt retains the exact original guest record, not a scrubbed wire payload");

    coordinator.observeIdentity({ uid: "account-b", generation: 2, verified: true });
    await eventually(() => settled(coordinator.getStatus()) && coordinator.getStatus().uid === "account-b", "account B must become active");
    assert.equal(coordinator.getGuestTransferCompletion({ uid: "account-a", generation: 1, transferId: "transfer-a" }), null, "a stale A consent must not authorize cleanup while B is active");
    assert.equal(coordinator.getGuestTransferCompletion({ uid: "account-b", generation: 2, transferId: "transfer-a" }), null, "changing the account or generation cannot adopt another account's transfer receipt");
  } finally {
    coordinator.dispose();
  }
});
