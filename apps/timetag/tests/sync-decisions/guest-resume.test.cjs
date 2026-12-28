// Independent behavioral oracle for a lost guest-transfer acknowledgement.
// It uses the public coordinator, injected durable storage, and a synthetic
// transport; no browser, service, account, or persistent user data is touched.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const clientPath = path.join(appRoot, "src", "features", "sync", "client.ts");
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

function response(request) {
  return loadTypeScriptModule(contractPath).decodeSyncResponse({
    protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid,
    deviceId: request.deviceId, cursor: "cursor-1", changes: [],
    acknowledgements: request.operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: index + 1 })),
    conflicts: [], rejected: [],
    ...(request.transferId === undefined ? {} : { transferId: request.transferId }),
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
