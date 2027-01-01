// Independent behavioral oracle for a lost guest-transfer acknowledgement.
// It uses the public coordinator, injected durable storage, and a synthetic
// transport; no browser, service, account, or persistent user data is touched.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { isDeepStrictEqual } = require("node:util");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
const storagePath = path.join(appRoot, "src", "features", "sync", "storage.ts");
const cleanupPath = path.join(appRoot, "src", "features", "sync", "guestCleanup.ts");
const contractPath = path.join(appRoot, "src", "domain", "sync-contract", "index.cjs");
const AT = "2026-12-26T12:00:00.000Z";

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}
async function waitForResumedTransport(reached, resuming) {
  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("resumed transfer did not reach the held transport within 5000ms")), 5000);
  });
  const completedEarly = resuming.then(
    () => Promise.reject(new Error("resumed transfer completed before reaching the held transport")),
    (error) => Promise.reject(new Error(`resumed transfer rejected before reaching the held transport: ${error?.code ?? error?.message ?? String(error)}`)),
  );
  try {
    await Promise.race([reached, completedEarly, timedOut]);
  } finally {
    clearTimeout(timeout);
  }
}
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
    reminders: [], createdAt: AT, updatedAt: AT,
  };
}

function snapshot(tasks) {
  return { formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [{ id: "work", label: "Work" }, { id: "home", label: "Home" }] };
}

function response(request, extra = {}) {
  return loadTypeScriptModule(contractPath).decodeSyncResponse({
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [],
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    conflicts: [], rejected: [],
    ...(request.transferId === undefined ? {} : { transferId: request.transferId }),
    ...extra,
  });
}

function reminder(id, taskId) {
  return {
    id, taskId, title: id, enabled: true, kind: "scheduled", remote: { state: "active" },
    schedule: { cadence: "daily", localDate: "2026-12-27", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-27T09:00:00.000Z" },
  };
}

function storageHarness(t, transport) {
  const data = new Map();
  const locks = new Map();
  const coordinators = [];
  let rejectedWrite;
  const globals = {
    window: { localStorage: {
      getItem: (key) => data.get(key) ?? null,
      setItem(key, value) {
        if (rejectedWrite) {
          rejectedWrite.envelope = JSON.parse(value);
          rejectedWrite = undefined;
          throw new DOMException("Injected storage failure", "QuotaExceededError");
        }
        data.set(key, value);
      },
    } },
    navigator: { locks: { request(name, callback) {
      const next = (locks.get(name) ?? Promise.resolve()).then(callback);
      locks.set(name, next.catch(() => {}));
      return next;
    } } },
  };
  const descriptors = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(async () => {
    for (const coordinator of coordinators) coordinator.dispose();
    try {
      await Promise.all(locks.values());
    } finally {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });
  const { readSyncState, writeSyncState, withGuestTransferLock } = loadTypeScriptModule(storagePath);
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  return {
    read: readSyncState,
    seed: writeSyncState.updateLocked,
    rejectNextWrite() {
      assert.equal(rejectedWrite, undefined, "the prior injected write has been consumed");
      rejectedWrite = {};
      return rejectedWrite;
    },
    async open(generation, uid = "account-a") {
      const coordinator = createSyncCoordinator({
        deviceId: "guest-link-device", transport, load: readSyncState, save: writeSyncState, withGuestTransferLock,
        applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
      });
      coordinators.push(coordinator);
      coordinator.observeIdentity({ uid, generation, verified: true });
      await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getStatus().uid === uid, "stored account baseline must settle");
      return coordinator;
    },
  };
}

function row(entity, revision, payload) {
  return { entity, revision, payload, entityId: payload.id, deleted: false };
}

function accountTask(id, title, revision) {
  const { reminders, ...payload } = task(id, title);
  return row("task", revision, payload);
}

function conflictResponse(request, operation, serverRecord) {
  return response(request, {
    transferId: undefined, acknowledgements: [],
    conflicts: [{
      operationId: operation.operationId, entityId: operation.entityId, baseRevision: null, serverRecord,
    }],
  });
}

function createHarness({ durable, transport }) {
  const { createSyncCoordinator } = loadTypeScriptModule(clientPath);
  return createSyncCoordinator({
    deviceId: "guest-resume-device", transport,
    load: async (uid) => durable.get(uid) ?? null,
    save: async (uid, state) => durable.set(uid, structuredClone(state)),
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
}

async function bootstrap(coordinator, generation) {
  coordinator.observeIdentity({ uid: "account-a", generation, verified: true });
  await eventually(() => coordinator.getStatus().uid === "account-a" && coordinator.getStatus().kind === "idle", "same-account bootstrap must settle before consent work");
}

test("same-account resume replays only original consent IDs after a lost ACK and cleans up only unchanged acknowledged guest data", async () => {
  const durable = new Map();
  const requests = [];
  let loseAcknowledgement = true;
  const transport = {
    async sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId && request.operations.length && loseAcknowledgement) {
        loseAcknowledgement = false;
        throw Object.assign(new Error("response lost after service acceptance"), { code: "UNAVAILABLE", retryable: true });
      }
      return response(request);
    },
  };
  const consentId = "guest-consent-lost-ack";
  const originalGuest = snapshot([task("unchanged", "Original unchanged"), task("edited", "Original editable")]);
  const first = createHarness({ durable, transport });
  await bootstrap(first, 1);
  await assert.rejects(
    first.transferGuestSnapshot(originalGuest, { uid: "account-a", generation: 1, transferId: consentId }),
    (error) => error?.code === "UNAVAILABLE",
    "a lost response cannot be reported as a completed consent",
  );
  // Batch-level transfer IDs are transport-owned; bind replay to the observed
  // initial request instead of assuming how a root consent is serialized.
  const originalRequestIndex = requests.findIndex((request) => request.operations.length);
  const originalRequest = requests[originalRequestIndex];
  assert.ok(originalRequest, "fixture must reach the service with the original consent batch");
  const originalOperationIds = originalRequest.operations.map((operation) => operation.operationId);
  assert.deepEqual(originalRequest.operations.filter((operation) => operation.entity === "task").map((operation) => operation.entityId).sort(), ["edited", "unchanged"], "the original consent must bind both synthetic guest tasks");
  assert.equal(first.getDurableState()?.guestTransfer?.rootTransferId, consentId, "lost ACK must retain the original consent for explicit recovery");
  first.dispose();

  const changedGuest = snapshot([task("unchanged", "Original unchanged"), task("edited", "Locally edited after consent"), task("new-after-consent", "New after consent")]);
  const reloaded = createHarness({ durable, transport });
  await bootstrap(reloaded, 2);
  await reloaded.resumeGuestTransfer(changedGuest, { uid: "account-a", generation: 2, transferId: consentId });

  const resumedRequests = requests.slice(originalRequestIndex + 1).filter((request) => request.operations.length);
  assert.ok(resumedRequests.length >= 1, "explicit same-account resume must retry the retained consent rather than falsely succeeding");
  const resumedOperations = resumedRequests.flatMap((request) => request.operations);
  assert.deepEqual(resumedOperations.map((operation) => operation.operationId), originalOperationIds, "resume must preserve the original operation identities exactly");
  assert.deepEqual(resumedOperations, originalRequest.operations, "resume must replay the original immutable operation payloads, not a later edit under an old operation ID");
  assert.deepEqual(resumedOperations.filter((operation) => operation.entity === "task").map((operation) => operation.entityId).sort(), ["edited", "unchanged"], "changed or newly created guest tasks must not be submitted on the old consent");
  assert.ok(resumedRequests.every((request) => request.expectedUid === "account-a" && request.transferId === originalRequest.transferId), "replayed ACKs must remain bound to the consenting account and immutable batch identity");

  const completion = await reloaded.getGuestTransferCompletionForCurrent(changedGuest, { uid: "account-a", generation: 2, transferId: consentId });
  assert.ok(completion, "a fully acknowledged same-account resume must expose a cleanup receipt");
  assert.deepEqual(completion.acknowledgements.filter((ack) => ack.entity === "task").map((ack) => ack.entityId), ["unchanged"], "cleanup receipt must fail closed for a locally changed acknowledged task");
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const residual = planGuestCleanup(changedGuest, completion.acknowledgements);
  assert.deepEqual(residual.tasks.map((entry) => entry.id), ["edited", "new-after-consent"], "only the unchanged acknowledged guest task may leave guest storage after full completion");

  await reloaded.acknowledgeGuestCleanup({ uid: "account-a", generation: 2, transferId: consentId });
  assert.equal(await reloaded.getGuestTransferCompletionForCurrent(changedGuest, { uid: "account-a", generation: 2, transferId: consentId }), null, "cleanup acknowledgement consumes the receipt only after the caller commits its residual snapshot");
  reloaded.dispose();
});

test("a stale first Move in another tab cannot resume a rolled-back reminder after Keep Account", async (t) => {
  const workspace = row("workspace", 9, { id: "studio", label: "Account studio" });
  const guest = snapshot([task("guest-task", "Untouched guest task")]);
  const accountWorkspaces = guest.workspaceEntries.map((entry, index) => row("workspace", 7 + index, entry));
  guest.workspaceEntries.push({ id: workspace.entityId, label: "Guest studio" });
  guest.reminders = [reminder("untouched-link", "guest-task")];
  const requestLog = [];
  const accepted = new Map();
  let rejected;
  const storage = storageHarness(t, { async sync(request) {
    requestLog.push(structuredClone(request));
    const collision = request.operations.find(({ entity, entityId }) => entity === "workspace" && entityId === workspace.entityId);
    if (collision) {
      rejected = collision;
      return conflictResponse(request, collision, workspace);
    }
    for (const operation of request.operations) accepted.set(`${operation.entity}:${operation.entityId}`, operation.payload);
    return response(request, { changes: request.cursor === null ? [...accountWorkspaces, workspace] : [] });
  } });
  const consent = { uid: "account-a", generation: 1, transferId: "workspace-conflict-consent" };
  const tabA = await storage.open(1);
  const tabB = await storage.open(2);
  assert.equal(tabB.getDurableState()?.guestTransfer, undefined, "the second tab offers first Move before the transfer starts");
  const tabBConsent = { ...consent, generation: 2 };
  const staleMove = () => tabB.transferGuestSnapshot(guest, { ...tabBConsent, initialOnly: true });

  await assert.rejects(tabA.transferGuestSnapshot(guest, { ...consent, initialOnly: true }), (error) => error?.code === "CONFLICT");
  assert.ok(rejected, "the first transfer reached the workspace collision");
  const rolledBack = requestLog.find(({ operations }) => operations.some(({ operationId }) => operationId === rejected.operationId));
  assert.ok(rolledBack?.transferId);
  const rolledBackPeers = rolledBack.operations.filter(({ entity }) => entity === "task" || entity === "reminder");
  assert.deepEqual(rolledBackPeers.map(({ entity, entityId }) => `${entity}:${entityId}`).sort(), ["reminder:untouched-link", "task:guest-task"],
    "the original rejected batch contained both guest peers and committed neither");
  assert.equal(accepted.size, 0);
  const afterRollback = requestLog.length;
  await tabA.resolveConflict({ operationId: rejected.operationId, strategy: "server", uid: consent.uid, generation: 1, serverRevision: workspace.revision });
  const retained = await storage.read(consent.uid);
  assert.equal(retained.guestTransfer?.rootTransferId, consent.transferId);
  assert.deepEqual(retained.conflicts, [], "Keep Account resolved the workspace collision");
  assert.deepEqual(requestLog.slice(afterRollback).flatMap(({ operations }) => operations), [], "Keep Account sends no guest peers");

  const beforeStaleMove = requestLog.length;
  const [outcome] = await Promise.allSettled([staleMove()]);
  assert.deepEqual(requestLog.slice(beforeStaleMove).flatMap(({ operations }) => operations.map(({ entity, entityId }) => `${entity}:${entityId}`)), [],
    "the stale first Move cannot write either rolled-back guest peer");
  if (outcome.status === "rejected") assert.ok(["CONFLICT", "RESYNC_REQUIRED"].includes(outcome.reason?.code));
  assert.equal(accepted.size, 0);
  assert.equal(await tabB.getGuestTransferCompletionForCurrent(guest, tabBConsent), null);

  const beforeResume = requestLog.length;
  await tabB.resumeGuestTransfer(guest, tabBConsent);
  assert.deepEqual(requestLog.slice(beforeResume).flatMap(({ operations }) => operations.map(({ entity, entityId }) => `${entity}:${entityId}`)).sort(),
    ["reminder:untouched-link", "task:guest-task"], "the explicit Resume submits each retained peer once and does not resubmit the rejected workspace");
  assert.deepEqual([...accepted.keys()].sort(), ["reminder:untouched-link", "task:guest-task"], "explicit Resume delivers both retained peers");
  assert.equal(accepted.get("reminder:untouched-link").taskId, "guest-task", "the link still follows the consented guest task");
  const completion = await tabB.getGuestTransferCompletionForCurrent(guest, tabBConsent);
  assert.equal(completion?.transferId, consent.transferId);
  assert.deepEqual(completion.acknowledgements.map(({ entity, entityId }) => `${entity}:${entityId}`).sort(), [...accepted.keys()].sort());
});

async function prepareKeepBothTransfer(t, { todoCount = 100, beforeMutation } = {}) {
  const serverTask = accountTask("conflicted", "Server task", 9);
  const { remote, ...serverReminder } = reminder("server-linked", "conflicted");
  const serverLink = row("reminder", 10, { ...serverReminder, state: remote.state });
  const serverRows = new Map([
    ["task:conflicted", serverTask], ["reminder:server-linked", serverLink],
  ]);
  const receipts = new Map();
  const deliveredReceipts = new Map();
  const requests = [];
  let rejectedTask;
  let lost;
  let pulledChanges = [];
  let revision = 10;
  const storage = storageHarness(t, { async sync(request) {
    requests.push(structuredClone(request));
    if (request.expectedUid === "account-b") {
      assert.deepEqual(request.operations, [], "a stale A action may not write anything to B");
      return response(request);
    }
    if (request.cursor === null) return response(request, { changes: [...serverRows.values()] });
    if (request.operations.length === 0) {
      const changes = pulledChanges;
      pulledChanges = [];
      return response(request, { changes });
    }
    const collision = request.operations.find(({ entity, entityId }) => entity === "task" && entityId === "conflicted");
    if (collision && !rejectedTask && request.transferId) {
      rejectedTask = collision;
      return conflictResponse(request, collision, serverTask);
    }
    beforeMutation?.(request);
    // Create-only replay is atomic. An existing entity is a conflict unless
    // the request presents its original immutable operation identity.
    const duplicate = request.operations.find(({ operationId, entity, entityId }) =>
      !receipts.has(operationId) && serverRows.has(`${entity}:${entityId}`));
    if (duplicate) return conflictResponse(request, duplicate, serverRows.get(`${duplicate.entity}:${duplicate.entityId}`));
    const acknowledgements = request.operations.map((operation) => {
      const cached = receipts.get(operation.operationId);
      if (cached) {
        assert.deepEqual(operation, cached.operation, "an accepted operation ID is reusable only with its exact original payload");
        return cached.acknowledgement;
      }
      const { entity, entityId, kind, payload, operationId } = operation;
      const key = `${entity}:${entityId}`;
      assert.equal(kind, "upsert", "the transfer should create records");
      assert.equal(serverRows.has(key), false, "a new mutation must not replace an accepted or pre-existing record");
      const accepted = row(entity, ++revision, payload);
      serverRows.set(key, accepted);
      const acknowledgement = { operationId, entityId, revision };
      receipts.set(operationId, { operation, acknowledgement });
      return acknowledgement;
    });
    if (!lost && request.transferId && request.operations.some(({ entityId }) => entityId === "linked")) {
      lost = structuredClone(request);
      throw Object.assign(new Error("response lost after service acceptance"), { code: "UNAVAILABLE" });
    }
    const reply = response(request, { acknowledgements });
    for (const acknowledgement of reply.acknowledgements) deliveredReceipts.set(acknowledgement.operationId, acknowledgement);
    return reply;
  } });
  const guest = snapshot([task("conflicted", "Guest task"), task("independent", "Independent guest task")]);
  guest.todos = Array.from({ length: todoCount }, (_, index) => ({
    id: `guest-todo-${index}`, title: `Guest to-do ${index}`, completedAt: null, createdAt: AT, updatedAt: AT,
  }));
  guest.reminders = [reminder("linked", "conflicted"), reminder("edited", "conflicted"), reminder("peer-reminder", "independent")];
  const consent = { uid: "account-a", generation: 1, transferId: "keep-both-consent" };
  const first = await storage.open(1);
  await assert.rejects(first.transferGuestSnapshot(guest, consent), (error) => error?.code === "CONFLICT");
  assert.ok(rejectedTask, "the first real batch collided on the original guest task");
  assert.deepEqual([...serverRows.values()], [serverTask, serverLink], "the rejected atomic batch created no records");
  const choice = { operationId: rejectedTask.operationId, strategy: "both", uid: consent.uid, generation: 1, serverRevision: serverTask.revision };
  const choiceStart = requests.length;
  await first.resolveConflict(choice);
  await eventually(() => first.getStatus().kind === "idle" && first.getDurableState()?.pending.length === 0, "Keep Both must settle the replacement before reload");
  const copies = [...serverRows.values()].filter(({ entity, payload }) => entity === "task" && payload.title === "Guest task");
  assert.equal(copies.length, 1, "the fixture must observe exactly one accepted copy");
  const [copy] = copies;
  assert.notEqual(copy.entityId, serverTask.entityId);
  first.dispose();
  return {
    choice, choiceStart, consent, copy, deliveredReceipts, guest, rejectedTask, requests, serverLink, serverRows, serverTask, storage,
    lostRequest: () => lost,
    reviseCopyInAccount() {
      const revised = row("task", ++revision, { ...copy.payload, title: "Guest copy edited by peer" });
      serverRows.set(`task:${copy.entityId}`, revised);
      pulledChanges = [revised];
      return revised;
    },
    removeCopyFromAccount() {
      serverRows.delete(`task:${copy.entityId}`);
      pulledChanges = [{ entity: "task", entityId: copy.entityId, revision: ++revision, deleted: true }];
    },
  };
}

test("Keep Both keeps the consented guest link through partial transfer, reload and lost ACK", async (t) => {
  const { choice, choiceStart, consent, copy, guest, lostRequest, rejectedTask, requests, serverLink, serverRows, serverTask, storage } =
    await prepareKeepBothTransfer(t);
  const other = await storage.open(2, "account-b");
  await assert.rejects(other.resolveConflict(choice), (error) => error?.code === "ACTOR_MISMATCH");
  await assert.rejects(other.resumeGuestTransfer(guest, { ...consent, uid: "account-b", generation: 2 }),
    (error) => error?.code === "RESYNC_REQUIRED", "B cannot adopt A's transfer root");
  assert.equal(await other.getGuestTransferCompletionForCurrent(guest, { ...consent, uid: "account-b", generation: 2 }), null);
  other.dispose();

  const reloaded = await storage.open(3);
  const resumedConsent = { ...consent, generation: 3 };
  await assert.rejects(reloaded.resumeGuestTransfer(guest, consent), (error) => error?.code === "RESYNC_REQUIRED",
    "an action captured before reload cannot resume for a replaced generation");
  await assert.rejects(reloaded.resumeGuestTransfer(guest, { ...resumedConsent, transferId: "other-consent" }),
    (error) => error?.code === "RESYNC_REQUIRED", "a different consent root cannot use this mapping");
  await reloaded.retry();
  assert.equal(requests.slice(choiceStart).flatMap(({ operations }) => operations).some(({ entity }) => entity === "reminder"), false,
    "choice, identity changes, reload, stale actions and ordinary retry do not resend a guest reminder");

  const firstResume = requests.length;
  await assert.rejects(reloaded.resumeGuestTransfer(guest, resumedConsent), (error) => error?.code === "UNAVAILABLE");
  const lost = lostRequest();
  assert.ok(lost?.transferId, "the response must be lost on a batch actually containing the linked reminder");
  const acknowledgedBatch = requests.slice(firstResume).find(({ operations, transferId }) =>
    transferId && transferId !== lost.transferId && operations.some(({ entityId }) => entityId === "independent"));
  assert.ok(acknowledgedBatch, "a preceding batch received its ACK before the interruption");
  assert.equal(await reloaded.getGuestTransferCompletionForCurrent(guest, resumedConsent), null, "the lost ACK cannot grant cleanup");
  reloaded.dispose();

  const editedGuest = structuredClone(guest);
  editedGuest.reminders.find(({ id }) => id === "edited").title = "Edited locally after consent";
  editedGuest.reminders.push(reminder("new-after-consent", "conflicted"));
  const retryConsent = { ...consent, generation: 4 };
  const secondReload = requests.length;
  const final = await storage.open(4);
  await final.retry();
  assert.deepEqual(requests.slice(secondReload).flatMap(({ operations }) => operations), [], "boot and ordinary retry cannot replay the interrupted transfer");
  const replayStart = requests.length;
  await final.resumeGuestTransfer(editedGuest, retryConsent);
  const replayed = requests.slice(replayStart).filter(({ operations }) => operations.length > 0);
  assert.equal(replayed.length, 1, "only the interrupted batch needs replay");
  assert.equal(replayed[0].transferId, lost.transferId, "lost-ACK replay keeps its accepted batch identity");
  assert.deepEqual(replayed[0].operations, lost.operations, "lost-ACK replay preserves the accepted payload and operation IDs");
  assert.ok(requests.slice(choiceStart).flatMap(({ operations }) => operations).every(({ operationId }) => operationId !== rejectedTask.operationId),
    "resume and retry never resend the rejected original task operation");
  assert.deepEqual(serverRows.get("task:conflicted"), serverTask);
  assert.deepEqual(serverRows.get("reminder:server-linked"), serverLink);
  assert.deepEqual([...serverRows.values()].filter(({ entity, payload }) => entity === "task" && payload.title === "Guest task"), [copy]);
  assert.deepEqual([...serverRows.values()].filter(({ entity }) => entity === "reminder").map(({ entityId }) => entityId).sort(),
    ["edited", "linked", "peer-reminder", "server-linked"], "replay leaves exactly one account record for each original reminder");
  assert.equal(serverRows.get("reminder:peer-reminder")?.payload.taskId, "independent", "the independently linked reminder keeps its destination");
  assert.equal(serverRows.has("reminder:new-after-consent"), false, "resume cannot add a newly created local reminder");

  const cleanupReceipt = await final.getGuestTransferCompletionForCurrent(editedGuest, retryConsent);
  assert.equal(cleanupReceipt?.transferId, consent.transferId, "receipt remains bound to the original consent root");
  const reminderReceipts = cleanupReceipt.acknowledgements.filter(({ entity }) => entity === "reminder");
  assert.deepEqual(
    reminderReceipts.map(({ entityId, transferredValue }) => [entityId, transferredValue]).sort(),
    ["linked", "peer-reminder"].map((id) => [id, guest.reminders.find((value) => value.id === id)]),
    "the receipt matches unchanged local sources even when the accepted wire link is remapped, and excludes later edits",
  );
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const beforeCleanup = structuredClone(editedGuest);
  const residual = planGuestCleanup(editedGuest, cleanupReceipt.acknowledgements);
  assert.deepEqual(editedGuest, beforeCleanup, "planning cleanup leaves the source intact");
  assert.deepEqual(residual.reminders, editedGuest.reminders.filter(({ id }) => id !== "peer-reminder"),
    "cleanup removes the acknowledged unchanged peer and protects edited and new reminders");
  assert.deepEqual(residual.tasks, [guest.tasks[0]], "the surviving guest reminders keep their original guest task");
  assert.deepEqual(residual.todos, [], "the completed untouched records can be cleaned");
  assert.deepEqual(planGuestCleanup(residual, cleanupReceipt.acknowledgements), residual, "repeated cleanup leaves the same residual guest data");
  await final.acknowledgeGuestCleanup(retryConsent);
  assert.equal(await final.getGuestTransferCompletionForCurrent(editedGuest, retryConsent), null, "receipt consumption is durable after cleanup");
  assert.equal(serverRows.get("reminder:linked")?.payload.taskId, copy.entityId,
    "the exact accepted guest reminder links to the acknowledged guest copy through replay");
  assert.equal(serverRows.get("reminder:edited")?.payload.taskId, copy.entityId,
    "the original consent payload of the later-edited reminder also follows the copy");
});

test("a peer revision after a committed reminder loses its ACK can settle or End without unproven cleanup", async (t) => {
  const { consent, copy, deliveredReceipts, guest, lostRequest, requests, reviseCopyInAccount, serverLink, serverRows, serverTask, storage } =
    await prepareKeepBothTransfer(t);
  const interrupted = await storage.open(2);
  const interruptionConsent = { ...consent, generation: 2 };
  await assert.rejects(interrupted.resumeGuestTransfer(guest, interruptionConsent), (error) => error?.code === "UNAVAILABLE");
  const lost = lostRequest();
  assert.ok(lost?.transferId, "the linked reminder's actual committed batch lost its response");
  const linked = lost.operations.find(({ entity, entityId }) => entity === "reminder" && entityId === "linked");
  const peer = lost.operations.find(({ entity, entityId }) => entity === "reminder" && entityId === "peer-reminder");
  assert.equal(linked?.payload.taskId, copy.entityId);
  assert.equal(peer?.payload.taskId, "independent", "the same lost batch has an independent unproven guest reminder");
  assert.equal(deliveredReceipts.has(linked.operationId), false);
  assert.equal(deliveredReceipts.has(peer.operationId), false);
  const earlierTask = requests.flatMap(({ operations }) => operations).find(({ entity, entityId }) => entity === "task" && entityId === "independent");
  const earlierProof = deliveredReceipts.get(earlierTask?.operationId);
  assert.ok(earlierProof, "the peer's task has a real earlier acknowledgement that must survive recovery");
  assert.equal(await interrupted.getGuestTransferCompletionForCurrent(guest, interruptionConsent), null);
  const committed = new Map(lost.operations.map(({ entity, entityId }) => {
    const key = `${entity}:${entityId}`;
    const record = serverRows.get(key);
    assert.ok(record, "the service committed every member of the lost-response batch");
    return [key, record];
  }));
  interrupted.dispose();

  const revised = reviseCopyInAccount();
  const final = await storage.open(3);
  const finalConsent = { ...consent, generation: 3 };
  const { guestReminderLinkRequirements, guestReminderTaskOptions } = loadTypeScriptModule(clientPath);
  const current = final.getDurableState();
  const destination = guestReminderTaskOptions(current).find(({ task }) => task.id === copy.entityId);
  assert.equal(destination?.revision, revised.revision, "the resumed tab has confirmed the peer's destination revision");
  assert.notEqual(destination.revision, copy.revision);
  const choices = guestReminderLinkRequirements(current).filter(({ automatic }) => !automatic).map(({ operationId }) => {
    assert.ok(lost.operations.some((operation) => operation.operationId === operationId && operation.payload.taskId === copy.entityId),
      "any renewed choice refers to the reminder whose selected task revision changed");
    return { operationId, taskId: destination.task.id, revision: destination.revision };
  });
  const beforeRecovery = requests.length;
  const [outcome] = await Promise.allSettled([final.resumeGuestTransfer(guest, finalConsent, choices)]);
  const attempted = requests.slice(beforeRecovery).flatMap(({ operations }) => operations);
  for (const [key, record] of committed) assert.deepEqual(serverRows.get(key), record, "recovery leaves the original accepted rows intact");
  assert.deepEqual(serverRows.get(`task:${copy.entityId}`), revised);
  assert.deepEqual(serverRows.get("task:conflicted"), serverTask);
  assert.deepEqual(serverRows.get("reminder:server-linked"), serverLink);
  if (outcome.status === "rejected") {
    assert.equal(outcome.reason?.code, "RESYNC_REQUIRED",
      `an unproven outcome must offer End instead of generic Retry (${outcome.reason?.message}; reminder writes: ${attempted.filter(({ entity }) => entity === "reminder").length})`);
    const beforeEnd = requests.length;
    await final.endGuestTransfer(finalConsent);
    assert.deepEqual(requests.slice(beforeEnd).flatMap(({ operations }) => operations), [], "End cannot submit a guest mutation");
  }
  assert.equal((await storage.read(consent.uid)).guestTransfer, undefined, "the interrupted consent no longer strands its peers");
  const completion = await final.getGuestTransferCompletionForCurrent(guest, finalConsent);
  assert.equal(completion?.transferId, consent.transferId, "the original partial receipt survives settlement or End");
  const retainedProof = completion.acknowledgements.find(({ operationId }) => operationId === earlierProof.operationId);
  assert.equal(retainedProof?.entityId, earlierProof.entityId);
  assert.equal(retainedProof.revision, earlierProof.revision);
  assert.equal(retainedProof.entity, "task");
  assert.deepEqual(retainedProof.transferredValue, guest.tasks.find(({ id }) => id === earlierProof.entityId));
  const copyProof = [...deliveredReceipts.values()].find(({ entityId }) => entityId === copy.entityId);
  assert.ok(copyProof, "the observed Keep Both copy has a received wire acknowledgement");
  assert.equal(copyProof.revision, copy.revision);
  const sourceTask = task("conflicted", "Guest task");
  assert.deepEqual(guest.tasks.find(({ id }) => id === sourceTask.id), sourceTask, "the original guest task is unchanged");
  const copyCleanup = completion.acknowledgements.filter(({ operationId }) => operationId === copyProof.operationId);
  assert.equal(copyCleanup.length, 1, "exactly one cleanup acknowledgement corresponds to the confirmed copy operation");
  assert.equal(copyCleanup[0].entity, "task");
  assert.equal(copyCleanup[0].entityId, sourceTask.id, "the copy acknowledgement authorizes cleanup of the original guest ID");
  assert.deepEqual(copyCleanup[0].transferredValue, sourceTask, "cleanup uses the unchanged local source value");
  for (const acknowledgement of completion.acknowledgements) {
    const proof = deliveredReceipts.get(acknowledgement.operationId);
    assert.ok(proof, "only received operation-level proof can authorize cleanup");
    assert.equal(proof.operationId, acknowledgement.operationId);
    const wireEntityId = acknowledgement.operationId === copyProof.operationId ? copy.entityId : acknowledgement.entityId;
    assert.equal(proof.entityId, wireEntityId, "the received proof must name the exact wire destination");
    assert.equal(proof.revision, acknowledgement.revision);
  }
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const residual = planGuestCleanup(guest, completion.acknowledgements);
  for (const operation of [linked, peer]) {
    if (outcome.status === "fulfilled") {
      assert.ok(completion.acknowledgements.some(({ operationId }) => operationId === operation.operationId),
        "successful settlement carries received proof for each previously unacknowledged reminder");
    }
    if (!deliveredReceipts.has(operation.operationId)) {
      const source = guest.reminders.find(({ id }) => id === operation.entityId);
      assert.deepEqual(residual.reminders.find(({ id }) => id === operation.entityId), source,
        "a committed reminder with no proven receipt stays local after the partial transfer ends");
      assert.ok(residual.tasks.some(({ id }) => id === source.taskId), "a held reminder keeps its guest source task");
    }
  }
  assert.deepEqual([...serverRows.values()].filter(({ entity }) => entity === "task").map(({ entityId }) => entityId).sort(),
    ["conflicted", copy.entityId, "independent"].sort(), "recovery leaves exactly the original task, the copy, and the independent task");
  assert.deepEqual([...serverRows.values()].filter(({ entity }) => entity === "reminder").map(({ entityId }) => entityId).sort(),
    ["edited", "linked", "peer-reminder", "server-linked"], "recovery creates no duplicate reminder");
  const retriedAccepted = attempted.filter(({ entity, entityId }) => committed.has(`${entity}:${entityId}`));
  for (const operation of retriedAccepted) {
    assert.deepEqual(operation, lost.operations.find(({ operationId }) => operationId === operation.operationId),
      "a retry of a committed member must preserve its original operation and payload");
  }
});

for (const peerChangesDefinition of [true, false]) {
  test(peerChangesDefinition
    ? "failed End recovery preserves a peer's revised live transfer without granting cleanup"
    : "failed End recovery includes a peer's received ACKs when the transfer definition is unchanged", async (t) => {
    let interruption;
    const { consent, copy, deliveredReceipts, guest, lostRequest, requests, reviseCopyInAccount, storage } =
      await prepareKeepBothTransfer(t, {
        // Allow both tabs to advance separate batches before reaching the reminders.
        todoCount: 310,
        beforeMutation(request) {
          if (!interruption || ++interruption.writes < 2) return;
          interruption.request = structuredClone(request);
          throw Object.assign(new Error("Injected transport interruption"), { code: interruption.code });
        },
      });
    const tabA = await storage.open(2);
    const consentA = { ...consent, generation: 2 };
    interruption = { code: "RESYNC_REQUIRED", writes: 0 };
    await assert.rejects(tabA.resumeGuestTransfer(guest, consentA), (error) => error?.code === "RESYNC_REQUIRED");
    assert.ok(interruption.request?.transferId, "Resume reached an actual batch before End became available");
    assert.ok(interruption.request.operations.every(({ entity }) => entity !== "reminder"),
      "the interrupted batch precedes the prepared reminder batch");
    assert.ok(interruption.request.operations.every(({ operationId }) => !deliveredReceipts.has(operationId)),
      "the interrupted batch furnished no ACK to the first tab");
    const beforeEnd = await storage.read(consent.uid);
    assert.equal(beforeEnd.guestTransfer?.rootTransferId, consent.transferId);
    assert.ok(beforeEnd.guestTransfer.acknowledgements.length, "the first tab has earlier proof to include in its attempted partial receipt");
    const beforeEndRequests = requests.length;
    const failedWrite = storage.rejectNextWrite();
    await assert.rejects(tabA.endGuestTransfer(consentA), (error) => error?.code === "UNAVAILABLE");
    assert.deepEqual(requests.slice(beforeEndRequests).flatMap(({ operations }) => operations), [], "End sends no guest mutations");
    assert.ok(failedWrite.envelope?.abandonedTransferIds.includes(consent.transferId), "the rejected storage write is the End envelope");
    assert.equal(failedWrite.envelope.guestTransfer, undefined);
    assert.ok(failedWrite.envelope.completedTransfers.find(({ rootTransferId }) => rootTransferId === consent.transferId)?.acknowledgements.length,
      "the failed End also attempted to create a partial cleanup receipt");
    assert.deepEqual(await storage.read(consent.uid), beforeEnd, "the storage exception left the canonical transfer live");

    const oldLinks = beforeEnd.guestTransfer.batches.flatMap(({ operations }) => operations)
      .filter(({ entity, payload }) => entity === "reminder" && payload.taskId === copy.entityId);
    assert.deepEqual(oldLinks.map(({ entityId }) => entityId).sort(), ["edited", "linked"]);
    const revised = peerChangesDefinition ? reviseCopyInAccount() : undefined;
    const tabB = await storage.open(3);
    const consentB = { ...consent, generation: 3 };
    const choices = revised ? oldLinks.map(({ operationId }) => ({ operationId, taskId: copy.entityId, revision: revised.revision })) : [];
    const deliveredBeforePeer = new Set(deliveredReceipts.keys());
    interruption = revised ? undefined : { code: "UNAVAILABLE", writes: 0 };
    await assert.rejects(tabB.resumeGuestTransfer(guest, consentB, choices), (error) => error?.code === "UNAVAILABLE");
    const peerState = await storage.read(consent.uid);
    const peerTransfer = peerState.guestTransfer;
    assert.equal(peerTransfer?.rootTransferId, consent.transferId, "the peer still has the original consent root");
    assert.ok(peerTransfer.nextBatch > beforeEnd.guestTransfer.nextBatch, "the peer durably advanced the transfer");
    const peerProof = [...deliveredReceipts.values()].filter(({ operationId }) => !deliveredBeforePeer.has(operationId));
    assert.ok(peerProof.length, "the peer received new operation-level ACKs");
    for (const proof of peerProof) {
      const ack = peerTransfer.acknowledgements.find(({ operationId }) => operationId === proof.operationId);
      assert.equal(ack?.entityId, proof.entityId);
      assert.equal(ack.revision, proof.revision);
    }
    if (revised) {
      const lost = lostRequest();
      const sentLink = lost?.operations.find(({ entityId }) => entityId === "linked");
      assert.equal(sentLink?.payload.taskId, copy.entityId, "the peer reached the service with the newly confirmed link before losing its response");
      assert.ok(oldLinks.every(({ operationId }) => operationId !== sentLink.operationId), "the revised link has a new operation identity");
      assert.equal(deliveredReceipts.has(sentLink.operationId), false, "the revised operation has no delivered ACK");
      assert.ok(peerTransfer.batches.some(({ transferId, operations }) =>
        transferId === lost.transferId && isDeepStrictEqual(operations, lost.operations)), "the revised lost batch is still durably replayable");
      assert.notDeepEqual(peerTransfer.batches, beforeEnd.guestTransfer.batches);
    } else {
      assert.ok(interruption.request?.operations.length, "the peer stopped before completing the transfer");
      assert.equal(lostRequest(), undefined, "the unchanged-definition control stopped before attempting the prepared reminders");
      const { generation: _oldGeneration, nextBatch: _oldIndex, acknowledgements: _oldAcks, ...oldDefinition } = beforeEnd.guestTransfer;
      const { generation: _generation, nextBatch: _index, acknowledgements: _acks, ...peerDefinition } = peerTransfer;
      assert.deepEqual(peerDefinition, oldDefinition, "the peer only added ACK progress to the unchanged transfer definition");
    }
    assert.deepEqual(peerState.completedTransfers, beforeEnd.completedTransfers, "the live peer has no new cleanup receipt");

    const recoveryStart = requests.length;
    tabA.observeIdentity({ uid: null, generation: 4, verified: false });
    await bootstrap(tabA, 5);
    const recovered = await storage.read(consent.uid);
    const recoveredConsent = { ...consent, generation: 5 };
    assert.equal(recovered.generation, recoveredConsent.generation, "reauthentication wrote the recovered account envelope");
    const completion = await tabA.getGuestTransferCompletionForCurrent(guest, recoveredConsent);
    assert.deepEqual(requests.slice(recoveryStart).flatMap(({ operations }) => operations), [], "same-account reauthentication sends no guest mutations");
    if (revised) {
      assert.deepEqual({
        exactLiveTransfer: isDeepStrictEqual(recovered.guestTransfer, peerTransfer),
        abandonmentMarkers: recovered.abandonedTransferIds,
        exactReceipts: isDeepStrictEqual(recovered.completedTransfers, peerState.completedTransfers),
        cleanupOffered: completion !== null,
      }, {
        exactLiveTransfer: true,
        abandonmentMarkers: peerState.abandonedTransferIds,
        exactReceipts: true,
        cleanupOffered: false,
      }, "a rejected stale End preserves the peer transfer and leaves abandonment and receipts untouched");
    } else {
      assert.equal(recovered.guestTransfer, undefined, "the retried End releases the unchanged transfer");
      assert.deepEqual(recovered.abandonedTransferIds, [...peerState.abandonedTransferIds, consent.transferId],
        "End adds only the abandonment marker for the same consent root");
      assert.equal(completion?.transferId, consent.transferId);
      const proofForCleanup = completion.acknowledgements.map(({ operationId, revision }) => [operationId, revision]).sort();
      assert.deepEqual(proofForCleanup, [...deliveredReceipts.values()].map(({ operationId, revision }) => [operationId, revision]).sort(),
        "the partial receipt contains all and only the received proof, including the peer's added ACKs");
      const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
      const residual = planGuestCleanup(guest, completion.acknowledgements);
      const acknowledgedIds = new Set([...deliveredReceipts.values()].map(({ entityId }) => entityId));
      assert.deepEqual(residual.todos, guest.todos.filter(({ id }) => !acknowledgedIds.has(id)), "cleanup removes only the proven To-dos");
      assert.deepEqual(residual.reminders, guest.reminders, "unproven reminders remain local after End");
    }
  });
}

for (const { name, liveRevision, preparedRevision, detached, expectedRevision, needsEnd } of [
  { name: "keeps the recovered task available for its matching prepared link", liveRevision: 3, preparedRevision: 3, detached: true, expectedRevision: 3, needsEnd: false },
  { name: "keeps a task with a real pending same-task deletion unavailable", liveRevision: 3, preparedRevision: 3, detached: false, expectedRevision: null, needsEnd: true },
  { name: "ends the prepared link after a newer live revision", liveRevision: 4, preparedRevision: 3, detached: true, expectedRevision: 4, needsEnd: true },
  { name: "ends the prepared link to the superseded lifetime", liveRevision: 3, preparedRevision: 1, detached: true, expectedRevision: 3, needsEnd: true },
]) {
  test(`guest reminder recovery ${name}`, async (t) => {
    const { guestReminderTaskOptions, guestReminderTransferNeedsEnd } = loadTypeScriptModule(clientPath);
    const storage = storageHarness(t, { sync: () => assert.fail("deciding which link is safe must not sync") });
    const uid = "account-a";
    const recoveredTask = task("recovered", "Restored on a peer");
    const otherTask = task("other-live-task", "Other live task");
    const taskKey = `task:${recoveredTask.id}`;
    const deletion = {
      operationId: "task-delete", entity: "task", kind: "delete", entityId: recoveredTask.id,
      baseRevision: detached ? 1 : liveRevision, occurredAt: AT,
    };
    const { remote, ...linked } = reminder("prepared-reminder", recoveredTask.id);
    const preparedOperation = {
      operationId: "prepared-reminder-create", entity: "reminder", kind: "upsert", entityId: linked.id,
      baseRevision: null, occurredAt: AT, payload: { ...linked, state: remote.state },
    };
    // A peer deleted revision 1 at revision 2 and restored the task at revision 3.
    // Recovery kept the Device deletion while making the peer's live task visible.
    const seeded = await storage.seed(uid, () => ({
      version: 1, uid, generation: 1, deviceId: "guest-link-device", cursor: "cursor-1",
      snapshot: snapshot([recoveredTask, otherTask]),
      revisions: { [taskKey]: liveRevision, [`task:${otherTask.id}`]: 5 },
      taskDeletionRevisions: { [taskKey]: 2 },
      pending: [deletion], conflicts: [],
      ...(detached && { blockedOperationIds: [deletion.operationId], detachedWorkspaceTaskOperationIds: [deletion.operationId] }),
      guestTransfer: {
        rootTransferId: "prepared-reminder-consent", generation: 1, nextBatch: 0,
        batches: [{ transferId: "prepared-reminder-batch", operations: [preparedOperation], preparedAttempted: true }],
        preparedReminderLinks: [{ operationId: preparedOperation.operationId, taskId: recoveredTask.id, revision: preparedRevision }],
      },
    }));
    assert.equal(seeded.applied, true, "production storage accepts the recovery and attempted transfer together");
    const state = await storage.read(uid);
    assert.deepEqual(state.pending, [deletion], "the exact deletion is still present in the durable outbox");
    assert.deepEqual(state.guestTransfer.preparedReminderLinks, [
      { operationId: preparedOperation.operationId, taskId: recoveredTask.id, revision: preparedRevision },
    ], "the attempted reminder has a stored destination revision");

    assert.deepEqual({
      options: guestReminderTaskOptions(state).map(({ task: { id }, revision }) => [id, revision]),
      needsEnd: guestReminderTransferNeedsEnd(state),
    }, {
      options: [
        ...(expectedRevision === null ? [] : [[recoveredTask.id, expectedRevision]]),
        [otherTask.id, 5],
      ],
      needsEnd,
    }, "both decisions must use the confirmed live destination and its exact prepared revision");
  });
}

test("a tombstoned Keep Both copy holds its still-unsubmitted guest reminders", async (t) => {
  const { consent, copy, guest, requests, serverRows, serverTask, serverLink, storage, removeCopyFromAccount } =
    await prepareKeepBothTransfer(t);
  removeCopyFromAccount();
  const reloaded = await storage.open(2);
  assert.equal((await storage.read(consent.uid)).snapshot.tasks.some(({ id }) => id === copy.entityId), false,
    "the durable account projection has already applied the destination tombstone");
  assert.deepEqual(serverRows.get("task:conflicted"), serverTask, "the colliding original server task remains available as a wrong fallback");
  const resumedConsent = { ...consent, generation: 2 };
  const start = requests.length;
  const [outcome] = await Promise.allSettled([reloaded.resumeGuestTransfer(guest, resumedConsent)]);
  const attempted = requests.slice(start).flatMap(({ operations }) => operations);
  assert.deepEqual(attempted.filter(({ entityId }) => entityId === "linked" || entityId === "edited"), [],
    "a stale destination cannot be used or silently replaced with the server collision");
  if (outcome.status === "rejected") assert.ok(["CONFLICT", "RESYNC_REQUIRED"].includes(outcome.reason?.code),
    "a held transfer must report a recoverable decision or resume outcome");
  const receipt = await reloaded.getGuestTransferCompletionForCurrent(guest, resumedConsent);
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const residual = planGuestCleanup(guest, receipt?.acknowledgements ?? []);
  assert.deepEqual(residual.reminders.filter(({ taskId }) => taskId === serverTask.entityId), guest.reminders.slice(0, 2),
    "both reminders linked to the stale copy keep their exact guest-side source values");
  assert.deepEqual(serverRows.get("reminder:server-linked"), serverLink, "holding the guest reminders leaves the existing server link intact");
});

test("legacy consent without a proven Keep Both mapping holds the ambiguous reminder", async (t) => {
  const serverTask = accountTask("conflicted", "Server task", 9);
  const candidates = ["possible-copy-a", "possible-copy-b"].map((id, index) => accountTask(id, "Guest task", 10 + index));
  const guest = snapshot([task("conflicted", "Guest task"), task("independent", "Independent guest task")]);
  const linked = reminder("legacy-linked", "conflicted");
  guest.reminders = [linked];
  const requests = [];
  let initialOperation;
  const storage = storageHarness(t, { async sync(request) {
    requests.push(structuredClone(request));
    if (request.cursor === null) return response(request, { changes: [serverTask, ...candidates] });
    const collision = request.operations.find(({ entity, entityId }) => entity === "task" && entityId === serverTask.entityId);
    if (collision && !initialOperation) {
      initialOperation = collision;
      return conflictResponse(request, collision, serverTask);
    }
    return response(request);
  } });
  const consent = { uid: "account-a", generation: 1, transferId: "legacy-keep-both-consent" };
  const first = await storage.open(1);
  await assert.rejects(first.transferGuestSnapshot(guest, consent), (error) => error?.code === "CONFLICT");
  assert.ok(initialOperation, "the fixture first exercises the original colliding task operation");
  assert.equal(requests.at(-1).operations.find(({ entityId }) => entityId === linked.id)?.payload.taskId, serverTask.entityId,
    "the attempted legacy reminder originally points to the guest task's colliding ID");
  first.dispose();

  // A pre-fix transfer could retire the task operation after the user chose
  // Keep Both without recording which account task was the accepted copy.
  const seeded = await storage.seed(consent.uid, (state) => {
    const transfer = state.guestTransfer;
    assert.ok(transfer.batches.some(({ operations }) => operations.some(({ operationId }) => operationId === initialOperation.operationId)));
    const retainedBatches = transfer.batches.map((batch) => ({
      ...batch, operations: batch.operations.filter(({ operationId }) => operationId !== initialOperation.operationId),
    }));
    return {
      ...state,
      conflicts: [],
      guestTransfer: {
        rootTransferId: transfer.rootTransferId, generation: transfer.generation, nextBatch: 0,
        sourceDigest: transfer.sourceDigest, batches: retainedBatches,
        cleanupDigests: transfer.cleanupDigests.filter(({ operationId }) => operationId !== initialOperation.operationId),
      },
    };
  });
  assert.equal(seeded.applied, true, "production storage accepts the pre-fix retained consent");
  const reloaded = await storage.open(2);
  const currentConsent = { ...consent, generation: 2 };
  const baseline = (await storage.read(consent.uid)).snapshot.tasks;
  assert.deepEqual(baseline.filter(({ title }) => title === "Guest task").map(({ id }) => id).sort(),
    candidates.map(({ entityId }) => entityId), "two real account tasks look like plausible guesses");
  assert.ok(baseline.some(({ id }) => id === serverTask.entityId), "the old colliding ID also resolves to a real server task");
  const resumeStart = requests.length;
  const [outcome] = await Promise.allSettled([reloaded.resumeGuestTransfer(guest, currentConsent)]);
  const after = requests.slice(resumeStart).flatMap(({ operations }) => operations);
  assert.deepEqual(after.filter(({ entityId }) => entityId === linked.id), [],
    "the explicit resume cannot send the old link or guess either same-title copy");
  if (outcome.status === "rejected") assert.ok(["CONFLICT", "RESYNC_REQUIRED"].includes(outcome.reason?.code),
    "a held transfer must report a recoverable decision or resume outcome");
  const completion = await reloaded.getGuestTransferCompletionForCurrent(guest, currentConsent);
  const cleanup = completion?.acknowledgements ?? [];
  assert.equal(cleanup.some(({ entity, entityId }) => entity === "reminder" && entityId === linked.id), false,
    "the ambiguous reminder cannot appear in a cleanup receipt");
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  assert.deepEqual(planGuestCleanup(guest, cleanup).reminders, [linked],
    "the unresolved source link survives guest cleanup");
  const accepted = (await storage.read(consent.uid)).snapshot;
  assert.equal(accepted.reminders.some(({ id }) => id === linked.id), false, "no account reminder appears without a destination decision");
  assert.deepEqual(accepted.tasks.find(({ id }) => id === serverTask.entityId), baseline.find(({ id }) => id === serverTask.entityId));
});

test("an edit made while a resumed transfer is held syncs after its acknowledgement without another user action", async () => {
  const durable = new Map();
  const requests = [];
  const releaseResume = deferred();
  const resumeTransportReached = deferred();
  let loseFirstAcknowledgement = true;
  const transport = {
    async sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId && request.operations.length && loseFirstAcknowledgement) {
        loseFirstAcknowledgement = false;
        throw Object.assign(new Error("response lost after service acceptance"), { code: "UNAVAILABLE", retryable: true });
      }
      if (request.transferId && request.operations.length) {
        resumeTransportReached.resolve();
        await releaseResume.promise;
      }
      return response(request);
    },
  };
  const original = snapshot([task("guest-original", "Guest original")]);
  const accountBeforeResume = snapshot([task("account-existing", "Existing account task")]);
  const editedDuringResume = snapshot([
    task("account-existing", "Existing account task"),
    task("account-edited-during-resume", "Edit made during resume"),
  ]);
  const consentId = "guest-consent-edit-during-resume";
  const first = createHarness({ durable, transport });
  await bootstrap(first, 1);
  first.observeLocalSnapshot(accountBeforeResume, "local");
  await eventually(() => first.getDurableState()?.snapshot?.tasks.some((entry) => entry.id === "account-existing") && first.getDurableState()?.pending.length === 0, "the account projection must be ready before an interrupted guest transfer can later resume");
  await assert.rejects(first.transferGuestSnapshot(original, { uid: "account-a", generation: 1, transferId: consentId }), (error) => error?.code === "UNAVAILABLE");
  first.dispose();

  const reloaded = createHarness({ durable, transport });
  await bootstrap(reloaded, 2);
  const resuming = reloaded.resumeGuestTransfer(original, { uid: "account-a", generation: 2, transferId: consentId });
  await waitForResumedTransport(resumeTransportReached.promise, resuming);
  reloaded.observeLocalSnapshot(editedDuringResume, "local");
  releaseResume.resolve();
  await resuming;
  await eventually(
    () => requests.some((request) => request.transferId === undefined && request.operations.some((operation) => operation.entity === "task" && operation.entityId === "account-edited-during-resume")),
    "the edit queued during the held resume must be delivered after completion without another user action",
  );
  reloaded.dispose();
});

test("acknowledged cleanup of a guest with only a custom workspace leaves the absent task set absent and deletes no malformed value", () => {
  const { planGuestCleanup } = loadTypeScriptModule(cleanupPath);
  const customOnly = snapshot([]);
  customOnly.workspaceEntries = [{ id: "studio", label: "Studio" }];
  const residual = planGuestCleanup(customOnly, [{ entity: "workspace", entityId: "studio", operationId: "custom-only-workspace", revision: 1, transferredValue: { id: "studio", label: "Studio" } }]);
  assert.deepEqual(residual.tasks, [], "workspace-only cleanup must not materialize a task record when the guest had no task storage");
  assert.deepEqual(residual.reminders, [], "workspace-only cleanup must not synthesize dependent reminder data");
  assert.deepEqual(residual.todos, [], "workspace-only cleanup must not synthesize todo data");
  assert.deepEqual(residual.workspaceEntries, [], "only the acknowledged custom workspace is removed when it is the entire guest workspace set");
  assert.deepEqual(planGuestCleanup(customOnly, [{ entity: "workspace", entityId: "missing", operationId: "malformed-ack", revision: 1 }]), customOnly, "an acknowledgement lacking the transferred workspace value must not delete or rewrite unrelated guest data");
});
