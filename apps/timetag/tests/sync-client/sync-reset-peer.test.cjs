"use strict";

// Independent concurrency oracles use the public coordinator and its durable
// save contract. The peer below is a real stale writer: it has no reset marker.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { appRoot, loadTypeScriptModule } = require("../helpers/load-typescript-module.cjs");

const { createAccountSyncTransport, createSyncCoordinator, reconcileSyncDurableState } = loadTypeScriptModule(
  path.join(appRoot, "src", "features", "sync", "client.ts"),
);
const AT = "2026-12-27T00:00:00.000Z";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitForHeldRequest(reached, pending, message) {
  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`${message} within 5000ms`)), 5000);
  });
  const settledEarly = pending.then(
    () => Promise.reject(new Error("guest transfer completed before reaching the held request")),
    (error) => Promise.reject(new Error(`guest transfer rejected before reaching the held request: ${error?.code ?? error?.message ?? String(error)}`)),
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
    await tick();
  }
  assert.fail(message);
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const task = (id, title = id) => ({ id, title, workspace: "work", status: "active", timerMode: "duration", remainingSec: 60, originalDurationSec: 60, timerStatus: "idle", reminders: [], createdAt: AT, updatedAt: AT });
const wireTask = (id, title = id) => {
  const { reminders, ...payload } = task(id, title);
  void reminders;
  return payload;
};
const snapshot = (tasks = []) => ({ formatVersion: 2, tasks, reminders: [], todos: [], workspaceEntries: [] });
const todo = (id, title = id) => ({ id, title, createdAt: AT, updatedAt: AT, completedAt: null });
const todoSnapshot = (todos = []) => ({ ...snapshot(), todos });
const create = (operationId, entityId, payload) => ({ operationId, entity: "task", kind: "upsert", entityId, baseRevision: null, occurredAt: AT, payload });
const createTodo = (operationId, entityId, payload) => ({ operationId, entity: "todo", kind: "upsert", entityId, baseRevision: null, occurredAt: AT, payload });
const deferredDelete = (operationId, entityId = "draft") => ({ entity: "task", entityId, creationOperationId: operationId, occurredAt: AT });
const state = (overrides = {}) => ({ version: 1, uid: "account-a", deviceId: "device-reset", generation: 1, cursor: "old-cursor", snapshot: snapshot([task("purged", "Old server row")]), revisions: { "task:purged": 1 }, pending: [], conflicts: [], ...overrides });
const response = (request, extra = {}) => ({ protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId, cursor: "cursor", changes: [], acknowledgements: [], conflicts: [], rejected: [], ...extra });

test("linked Push waits for the restored task revision to be saved even when the previous revision was live", async (t) => {
  const uid = "account-a";
  const taskId = "restored-task";
  const revisionKey = `task:${taskId}`;
  const original = task(taskId, "Live before deletion");
  const restored = wireTask(taskId, "Restored on another device");
  const other = create("unrelated-create", "unrelated-task", wireTask("unrelated-task"));
  let persisted = state({ snapshot: snapshot([original, task(other.entityId)]), revisions: { [revisionKey]: 1 }, pending: [other] });
  const pull = deferred();
  const save = deferred();
  const requests = [];
  let saving;

  const coordinator = createSyncCoordinator({
    deviceId: "device-reset",
    load: async () => structuredClone(persisted),
    save: async (saveUid, incoming) => {
      assert.equal(saveUid, uid);
      if (incoming.revisions[revisionKey] === 3 && !saving) {
        saving = structuredClone(incoming);
        await save.promise;
      }
      persisted = structuredClone(incoming);
      return structuredClone(persisted);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) return pull.promise;
      return response(request, { cursor: request.cursor ?? "after-restore" });
    } },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  t.after(() => {
    coordinator.dispose();
    save.resolve();
  });

  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  await eventually(() => requests.length === 1, "the established account reaches its first pull");
  assert.equal(requests[0].cursor, "old-cursor");
  assert.deepEqual(requests[0].operations.map(({ operationId }) => operationId), [other.operationId]);
  assert.equal(coordinator.getConfirmedTaskRevision(uid, taskId), 1, "an unrelated pending create does not block the saved linked task");

  // The peer deletes at revision 2 and restores at revision 3 before the pull.
  // The feed carries the latest row, so both the old and new snapshots look live.
  pull.resolve(response(requests[0], {
    cursor: "after-restore",
    changes: [{ entity: "task", entityId: taskId, revision: 3, deleted: false, payload: restored }],
  }));
  await eventually(() => saving && coordinator.getDurableState()?.revisions[revisionKey] === 3,
    "the restored row reaches the held save while the coordinator knows revision 3");
  assert.equal(saving.snapshot.tasks.find(({ id }) => id === taskId)?.title, restored.title);
  assert.equal(persisted.revisions[revisionKey], 1);
  assert.deepEqual(persisted.snapshot.tasks.find(({ id }) => id === taskId), original);
  assert.equal(coordinator.getConfirmedTaskRevision(uid, taskId), undefined,
    "neither an obsolete saved revision nor the unsaved current revision can authorize linked Push");

  save.resolve();
  await eventually(() => persisted.revisions[revisionKey] === 3, "the restored live task reaches durable storage");
  await tick();
  assert.deepEqual(persisted.pending.map(({ operationId }) => operationId), [other.operationId]);
  assert.equal(coordinator.getConfirmedTaskRevision(uid, taskId), 3, "the saved restored revision authorizes linked Push despite unrelated pending work");
});

test("linked Push rejects the old task lifetime after a peer delete and restore, stale save, and reload", async (t) => {
  const uid = "account-a";
  const taskId = "linked-task";
  const other = task("other-task");
  const edited = wireTask(taskId, "Edited within the first lifetime");
  const restored = wireTask(taskId, "Restored on another device");
  let persisted = state({
    snapshot: snapshot([task(taskId), other]),
    revisions: { [`task:${taskId}`]: 1, [`task:${other.id}`]: 2 },
  });
  const releaseRestoreSave = deferred();
  let savingRestore = false;
  const dependencies = {
    deviceId: "device-reset",
    load: async (loadUid) => {
      assert.equal(loadUid, uid);
      return structuredClone(persisted);
    },
    save: async (saveUid, incoming, base) => {
      assert.equal(saveUid, uid);
      if (incoming.cursor === "after-restore" && persisted.cursor === "after-edit") {
        savingRestore = true;
        await releaseRestoreSave.promise;
      }
      persisted = structuredClone(reconcileSyncDurableState(base, persisted, incoming));
      return structuredClone(persisted);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  };
  const coordinator = createSyncCoordinator({
    ...dependencies,
    transport: { async sync(request) {
      if (request.cursor === "old-cursor") return response(request, {
        cursor: "after-edit",
        changes: [{ entity: "task", entityId: taskId, revision: 3, deleted: false, payload: edited }],
      });
      if (request.cursor === "after-edit") return response(request, {
        cursor: "after-restore",
        changes: [
          { entity: "task", entityId: taskId, revision: 4, deleted: true },
          { entity: "task", entityId: taskId, revision: 5, deleted: false, payload: restored },
        ],
      });
      return response(request, { cursor: request.cursor });
    } },
  });
  t.after(() => {
    coordinator.dispose();
    releaseRestoreSave.resolve();
  });

  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getConfirmedTaskRevision(uid, taskId) === 3,
    "the ordinary edit must be confirmed before simulating the peer delete and restore");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, 1), false, "a later edit of the same lifetime does not invalidate an earlier linked receipt");
  const staleBase = structuredClone(persisted);

  void coordinator.retry();
  await eventually(() => savingRestore, "the pull containing both changes reaches its held durable save");
  assert.equal(persisted.cursor, "after-edit", "storage still contains the pre-delete state");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, 3), true, "the observed deletion invalidates an old receipt before storage completes");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, 4), true, "the deletion revision is included in the invalidated range");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, 5), false, "the restored revision belongs to the new lifetime");
  assert.equal(coordinator.isTaskRevisionSuperseded("account-b", taskId, 3), false, "the observed deletion is scoped to the verified account");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, other.id, 2), false, "the observed deletion is scoped to the affected task");

  releaseRestoreSave.resolve();
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getConfirmedTaskRevision(uid, taskId) === 5,
    "the restored task must be confirmed before the stale tab saves");
  coordinator.dispose();

  // The stale tab saves a real unrelated edit based on the pre-delete data.
  const otherEdit = task(other.id, "Edited in the stale tab");
  const operation = { ...create("stale-tab-edit", other.id, wireTask(other.id, otherEdit.title)), baseRevision: 2 };
  await dependencies.save(uid, {
    ...staleBase,
    snapshot: snapshot([task(taskId, edited.title), otherEdit]),
    pending: [operation],
  }, staleBase);

  const releaseReloadPull = deferred();
  let reloadRequest;
  const reloaded = createSyncCoordinator({
    ...dependencies,
    transport: { async sync(request) {
      reloadRequest = request;
      await releaseReloadPull.promise;
      return response(request, { cursor: request.cursor });
    } },
  });
  t.after(() => {
    reloaded.dispose();
    releaseReloadPull.resolve();
  });
  reloaded.observeIdentity({ uid, generation: 2, verified: true });
  await eventually(() => reloadRequest, "the reloaded coordinator reaches its first pull from the reconciled state");
  assert.equal(reloadRequest.cursor, "after-restore");
  assert.deepEqual(reloadRequest.operations.map(({ operationId }) => operationId), [operation.operationId], "the stale tab's edit was actually retained");
  assert.equal(reloaded.getConfirmedTaskRevision(uid, taskId), 5, "the restored task remains live and confirmed after the stale save");
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, 3), true, "the old receipt remains invalid without a fresh pull after restart");
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, 5), false, "the restored revision remains valid after restart");
  reloaded.observeIdentity({ uid, generation: 3, verified: false });
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, 3), false, "the deletion is unavailable after the account loses verification");
});

test("observed peer tombstone supersedes an old task revision across save, reload and paginated restore", async (t) => {
  const uid = "account-a";
  const taskId = "paged-linked-task";
  const reminderId = "paged-linked-reminder";
  const oldRevision = 1;
  const deletedRevision = 2;
  const restoredRevision = 3;
  const original = task(taskId, "Live before peer deletion");
  const restored = wireTask(taskId, "Restored by the peer");
  const linkedReminder = {
    id: reminderId, taskId, title: "Old linked reminder", enabled: true, kind: "scheduled", remote: { state: "active" },
    schedule: { cadence: "once", localDate: "2026-12-27", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-27T09:00:00.000Z" },
  };
  let persisted = state({
    snapshot: { ...snapshot([original]), reminders: [linkedReminder] },
    revisions: { "task:paged-linked-task": oldRevision, "reminder:paged-linked-reminder": 1 },
  });
  const deletionPage = deferred();
  const heldPageTwo = deferred();
  const resumedPageTwo = deferred();
  const published = [];
  const resumedPublished = [];
  let deletionRequest;
  let secondRequest;
  let resumedRequest;
  const dependencies = {
    deviceId: "device-reset",
    load: async (loadUid) => {
      assert.equal(loadUid, uid);
      return structuredClone(persisted);
    },
    save: async (saveUid, incoming, base) => {
      assert.equal(saveUid, uid);
      persisted = structuredClone(reconcileSyncDurableState(base, persisted, incoming));
      return structuredClone(persisted);
    },
    clearRemote: () => {}, now: () => AT,
  };

  const coordinator = createSyncCoordinator({
    ...dependencies,
    applyRemote: (value) => published.push(structuredClone(value)),
    transport: { async sync(request) {
      if (request.cursor === "old-cursor") return response(request, { cursor: "before-delete-page" });
      if (request.cursor === "before-delete-page") {
        deletionRequest = request;
        return deletionPage.promise;
      }
      assert.equal(request.cursor, "after-delete-page");
      secondRequest = request;
      return heldPageTwo.promise;
    } },
  });
  t.after(() => {
    coordinator.dispose();
    deletionPage.resolve();
    heldPageTwo.resolve();
  });
  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && persisted.cursor === "before-delete-page"
    && published.at(-1)?.tasks.some(({ id }) => id === taskId),
    "a completed short pull establishes the live task projection");
  assert.equal(coordinator.getConfirmedTaskRevision(uid, taskId), oldRevision);
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, oldRevision), false);
  const beforeDelete = published.length;
  const staleBase = structuredClone(persisted);
  void coordinator.retry();
  await eventually(() => deletionRequest, "the next pull reaches the held deletion page");

  // The full page advances the cursor past both deletions. The restore is on the next page.
  const fillerChanges = Array.from({ length: 998 }, (_, index) => {
    const id = "page-one-todo-" + index;
    return { entity: "todo", entityId: id, revision: 1, deleted: false, payload: todo(id) };
  });
  deletionPage.resolve(response(deletionRequest, {
    cursor: "after-delete-page",
    changes: [
      ...fillerChanges,
      { entity: "task", entityId: taskId, revision: deletedRevision, deleted: true },
      { entity: "reminder", entityId: reminderId, revision: 2, deleted: true },
    ],
  }));
  await eventually(() => secondRequest && persisted.cursor === "after-delete-page",
    "the full deletion page is durably saved and a follow-up request is held");
  assert.equal(persisted.snapshot.tasks.some(({ id }) => id === taskId), false);
  assert.equal(persisted.snapshot.reminders.some(({ id }) => id === reminderId), false);
  assert.equal(published.length, beforeDelete, "the incomplete deletion page is withheld from projection");
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, taskId, oldRevision), true,
    "the observed tombstone invalidates the old receipt while page two is still held");

  // A stale tab saves a real unrelated edit against the pre-delete account state.
  const peerEdit = todo("stale-peer-todo", "Saved in the stale tab");
  const operation = createTodo("stale-peer-todo-create", peerEdit.id, peerEdit);
  await dependencies.save(uid, {
    ...staleBase,
    snapshot: { ...staleBase.snapshot, todos: [peerEdit] },
    pending: [operation],
  }, staleBase);
  assert.equal(persisted.cursor, "after-delete-page");
  assert.equal(persisted.pending.some(({ operationId }) => operationId === operation.operationId), true,
    "the stale write contributes its own distinct operation to the canonical save");
  assert.equal(published.length, beforeDelete);
  coordinator.dispose();

  const reloaded = createSyncCoordinator({
    ...dependencies,
    applyRemote: (value) => resumedPublished.push(structuredClone(value)),
    transport: { async sync(request) {
      if (request.cursor === "after-delete-page") {
        resumedRequest = request;
        return resumedPageTwo.promise;
      }
      assert.equal(request.cursor, "after-restore-page");
      return response(request, {
        cursor: request.cursor,
        acknowledgements: request.operations.map(({ operationId, entityId }) => ({ operationId, entityId, revision: 1 })),
      });
    } },
  });
  t.after(() => {
    reloaded.dispose();
    resumedPageTwo.resolve();
  });
  reloaded.observeIdentity({ uid, generation: 2, verified: true });
  await eventually(() => resumedRequest, "a fresh coordinator resumes at the saved deletion-page cursor");
  assert.equal(resumedPublished.length, 0, "reload still withholds projection until the final page");
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, oldRevision), true,
    "the tombstone survives the stale peer save and reload before receiving the restore");

  resumedPageTwo.resolve(response(resumedRequest, {
    cursor: "after-restore-page",
    changes: [{ entity: "task", entityId: taskId, revision: restoredRevision, deleted: false, payload: restored }],
  }));
  await eventually(() => reloaded.getConfirmedTaskRevision(uid, taskId) === restoredRevision
    && resumedPublished.at(-1)?.tasks.some(({ id, title }) => id === taskId && title === restored.title),
    "the final page saves and publishes the restored task");
  assert.equal(resumedPublished[0].tasks.find(({ id }) => id === taskId)?.title, restored.title);
  assert.equal(resumedPublished[0].todos.some(({ id }) => id === fillerChanges[0].entityId), true,
    "the first resumed projection includes the earlier page");
  assert.equal(resumedPublished[0].todos.some(({ id }) => id === peerEdit.id), true,
    "the first resumed projection includes the independently saved local edit");
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, oldRevision), true,
    "restoring the task ID does not revive an old linked receipt");
  assert.equal(reloaded.isTaskRevisionSuperseded(uid, taskId, restoredRevision), false,
    "the confirmed restored revision remains valid");
});

test("peer deletion conflict supersedes an old task receipt across reload", async (t) => {
  const uid = "account-a";
  const deleted = task("peer-deleted", "Keep my offline edit");
  const live = task("peer-edited", "Keep my other offline edit");
  const unrelated = task("unrelated");
  const edits = [deleted, live].map(({ id, title }) => ({
    ...create(`edit-${id}`, id, wireTask(id, title)), baseRevision: 1,
  }));
  const records = [
    { entity: "task", entityId: deleted.id, revision: 2, deleted: true },
    { entity: "task", entityId: live.id, revision: 2, deleted: false, payload: wireTask(live.id, "Peer edit") },
  ];
  let persisted = state({
    snapshot: snapshot([deleted, live, unrelated]),
    revisions: { [`task:${deleted.id}`]: 1, [`task:${live.id}`]: 1, [`task:${unrelated.id}`]: 1 },
    pending: edits,
  });
  const reply = deferred();
  let request;
  const dependencies = {
    deviceId: "device-reset",
    load: async () => structuredClone(persisted),
    save: async (_uid, incoming) => {
      persisted = structuredClone(incoming);
      return structuredClone(persisted);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  };
  const coordinator = createSyncCoordinator({
    ...dependencies,
    transport: createAccountSyncTransport(async (_input, init) => {
      assert.equal(init.method, "POST");
      request = JSON.parse(init.body);
      return reply.promise;
    }),
  });
  t.after(() => {
    coordinator.dispose();
    reply.resolve();
  });
  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  await eventually(() => request, "the stale edits reach the account transport");
  assert.equal(request.expectedUid, uid);
  assert.deepEqual(request.operations, edits);
  assert.equal(coordinator.isTaskRevisionSuperseded(uid, deleted.id, 1), false,
    "the pending local edit alone does not supersede the receipt");

  reply.resolve(new Response(JSON.stringify(response(request, {
    cursor: request.cursor,
    conflicts: edits.map(({ operationId, entityId, baseRevision }, index) => ({
      operationId, entityId, baseRevision, serverRecord: records[index],
    })),
  })), { status: 409, headers: { "content-type": "application/json" } }));
  await eventually(() => coordinator.getStatus().kind === "conflict" && persisted.conflicts.length === 2,
    "the 409 is decoded and both conflicts are durably available for user resolution");

  function assertConflictState(subject) {
    const durable = subject.getDurableState();
    assert.deepEqual(durable.conflicts, edits.map((operation, index) => ({ operation, serverRecord: records[index] })));
    assert.deepEqual(durable.pending, edits, "the 409 does not acknowledge or rewrite either edit");
    assert.equal(durable.snapshot.tasks.find(({ id }) => id === deleted.id)?.title, deleted.title,
      "the offline edit stays in the optimistic projection until the user resolves it");
    assert.equal(subject.isTaskRevisionSuperseded(uid, deleted.id, 1), true,
      "the 409 tombstone alone supersedes the deleted task's old receipt");
    assert.equal(subject.isTaskRevisionSuperseded(uid, live.id, 1), false,
      "an ordinary conflict with a live server row preserves the receipt");
    assert.equal(subject.isTaskRevisionSuperseded(uid, unrelated.id, 1), false,
      "the deletion does not affect an unrelated task at the same revision");
  }
  assertConflictState(coordinator);
  coordinator.dispose();

  const reloaded = createSyncCoordinator({
    ...dependencies,
    transport: createAccountSyncTransport(async () => {
      throw new Error("no server response is available during reload");
    }),
  });
  t.after(() => reloaded.dispose());
  reloaded.observeIdentity({ uid, generation: 2, verified: true });
  await eventually(() => reloaded.getStatus().kind === "conflict", "reload restores the unresolved 409 from durable state");
  assertConflictState(reloaded);
});

test("opted-in clean reset invalidates only receipts before the current task lifetime across reload", async (t) => {
  const uid = "account-a";
  const restored = task("restored", "Previous lifetime");
  const edited = task("edited", "Before the latest edit");
  const legacy = task("legacy", "Before the server refresh");
  const baseline = [
    { entity: "task", entityId: restored.id, revision: 5, deleted: false, firstLiveRevision: 4, payload: wireTask(restored.id, "Restored and edited") },
    { entity: "task", entityId: edited.id, revision: 5, deleted: false, firstLiveRevision: 1, payload: wireTask(edited.id, "Edited in place") },
    { entity: "task", entityId: legacy.id, revision: 5, deleted: false, payload: wireTask(legacy.id, "Lifetime unavailable") },
  ];
  let stored = JSON.stringify(state({
    snapshot: snapshot([restored, edited, legacy]),
    revisions: { [`task:${restored.id}`]: 1, [`task:${edited.id}`]: 4, [`task:${legacy.id}`]: 4 },
  }));
  const dependencies = {
    deviceId: "device-reset",
    load: async () => JSON.parse(stored),
    save: async (saveUid, incoming, base) => {
      assert.equal(saveUid, uid);
      stored = JSON.stringify(reconcileSyncDurableState(base, JSON.parse(stored), incoming));
      return JSON.parse(stored);
    },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  };
  const requests = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  const coordinator = createSyncCoordinator({
    ...dependencies,
    transport: createAccountSyncTransport(async (input, init) => {
      const request = JSON.parse(init.body);
      requests.push({ input, method: init.method, lifetime: new Headers(init.headers).get("X-TimeTag-Task-Lifetime"), request });
      if (request.cursor === "old-cursor") return json({ code: "RESYNC_REQUIRED", retryable: false }, 409);
      if (request.cursor === null) return json(response(request, { cursor: "clean-cursor", changes: baseline }));
      throw new Error(`Unexpected reset cursor: ${request.cursor}`);
    }),
  });
  t.after(() => coordinator.dispose());
  coordinator.observeIdentity({ uid, generation: 1, verified: true });
  await eventually(() => requests.length >= 2, "the expired cursor reaches a clean bootstrap request");
  assert.deepEqual(requests.map(({ request }) => request.cursor), ["old-cursor", null]);
  const bootstrap = requests[1];
  assert.equal(bootstrap.input, "/api/account/sync");
  assert.equal(bootstrap.method, "POST");
  assert.equal(bootstrap.lifetime, "1");
  assert.equal(bootstrap.request.protocolVersion, 1);
  assert.equal(bootstrap.request.expectedUid, uid);
  assert.deepEqual(bootstrap.request.operations, []);
  await eventually(() => JSON.parse(stored).cursor === "clean-cursor"
    && coordinator.getStatus().kind === "idle", "the clean bootstrap is decoded and committed");
  assert.deepEqual(JSON.parse(stored).snapshot.tasks.map(({ title }) => title).sort(),
    baseline.map(({ payload }) => payload.title).sort());

  function assertReceipts(subject) {
    for (const { entityId } of baseline) assert.equal(subject.getConfirmedTaskRevision(uid, entityId), 5);
    assert.equal(subject.isTaskRevisionSuperseded(uid, restored.id, 1), true, "a receipt from the previous lifetime is obsolete");
    assert.equal(subject.isTaskRevisionSuperseded(uid, restored.id, 3), true, "the revision immediately before the current lifetime is obsolete");
    assert.equal(subject.isTaskRevisionSuperseded(uid, restored.id, 4), false, "the first revision of the current lifetime can still authorize Push");
    assert.equal(subject.isTaskRevisionSuperseded(uid, edited.id, 4), false, "an ordinary edit cannot obsolete an earlier receipt from the same lifetime");
    assert.equal(subject.isTaskRevisionSuperseded(uid, legacy.id, 4), false, "missing lifetime evidence cannot be treated as an observed deletion");
  }
  assertReceipts(coordinator);
  coordinator.dispose();

  const reloadReply = deferred();
  let reloadRequest;
  const reloaded = createSyncCoordinator({
    ...dependencies,
    transport: createAccountSyncTransport(async (_input, init) => {
      reloadRequest = JSON.parse(init.body);
      await reloadReply.promise;
      return json(response(reloadRequest, { cursor: "clean-cursor" }));
    }),
  });
  t.after(() => {
    reloaded.dispose();
    reloadReply.resolve();
  });
  reloaded.observeIdentity({ uid, generation: 2, verified: true });
  await eventually(() => reloadRequest, "reload restores the saved baseline before receiving another response");
  assert.equal(reloadRequest.cursor, "clean-cursor");
  assertReceipts(reloaded);
});

test("a settled create id alone cannot materialize a deferred delete after a clean reset", () => {
  const draft = create("create-draft", "draft", wireTask("draft", "Draft"));
  const blocked = create("blocked-local", "kept", wireTask("kept", "Keep locally"));
  const base = state({ snapshot: snapshot([task("purged"), task("draft", "Draft")]), pending: [draft] });
  const locallyDeleted = state({ snapshot: snapshot([task("purged")]), pending: [draft], deferredDeletes: [deferredDelete(draft.operationId)] });
  const incoming = state({ cursor: "clean", snapshot: snapshot([task("peer", "Peer save")]), revisions: { "task:purged": 6, "task:peer": 7, "task:draft": 5 }, pending: [blocked], settledOperationIds: [draft.operationId], blockedOperationIds: [blocked.operationId] });
  const merged = reconcileSyncDurableState(base, locallyDeleted, incoming);

  assert.equal(merged.pending.some((entry) => entry.kind === "delete" && entry.entityId === "draft"), false, "settled is not creation-ACK evidence");
  assert.deepEqual(merged.deferredDeletes?.map((entry) => entry.creationOperationId), [draft.operationId], "the user-visible deferred intent remains unresolved");
});

test("an A-to-B-to-A peer rename cannot bind a stale deferred delete to the later equal label", () => {
  const draft = create("create-draft", "draft", wireTask("draft", "A"));
  const base = state({ snapshot: snapshot([task("draft", "A")]), pending: [draft] });
  const locallyDeleted = state({ snapshot: snapshot(), pending: [draft], deferredDeletes: [deferredDelete(draft.operationId)] });
  const peerAfterAtoBtoA = state({ cursor: "r7", snapshot: snapshot([task("draft", "A")]), revisions: { "task:draft": 7 }, pending: [], settledOperationIds: [draft.operationId], creationAcknowledgements: [{ operationId: draft.operationId, entity: "task", entityId: "draft", revision: 5 }] });
  const merged = reconcileSyncDurableState(base, locallyDeleted, peerAfterAtoBtoA);

  assert.equal(merged.pending.some((entry) => entry.kind === "delete" && entry.entityId === "draft"), false, "equal visible text is not proof that the old draft identity survived");
  assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "draft"), true, "the later server record remains available for explicit user choice");
});

test("a stale old-cursor pull yields to a peer clean reset before publishing and resumes from null", async (t) => {
  let committed = state({ snapshot: snapshot([task("cached", "Cached complete projection")]) });
  const staleResponse = {};
  staleResponse.promise = new Promise((resolve) => { staleResponse.resolve = resolve; });
  const finalResponse = {};
  finalResponse.promise = new Promise((resolve) => { finalResponse.resolve = resolve; });
  const requests = [];
  const applied = [];
  const coordinator = createSyncCoordinator({
    deviceId: "device-reset",
    load: async () => structuredClone(committed),
    save: async (_uid, incoming, base) => {
      // B reset after A put its ordinary old-cursor pull on the wire.  The
      // storage boundary returns its three-way canonical state to A, rather
      // than treating A's stale response as the newest durable baseline.
      committed = reconcileSyncDurableState(base, committed, incoming);
      return structuredClone(committed);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) return staleResponse.promise;
      if (requests.length === 2) return finalResponse.promise;
      throw new Error("unexpected extra pull");
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
    requestId: () => `request-${requests.length + 1}`,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.length === 1, "A must send its ordinary pull before B resets");
  assert.equal(requests[0].cursor, "old-cursor", "A starts from its saved ordinary cursor");
  const publishedBeforeRace = applied.length;

  committed = state({
    cursor: null,
    snapshot: snapshot(),
    revisions: {},
    pending: [],
    needsResync: true,
    cleanResync: { id: "peer-clean-reset-unique", phase: "pending" },
  });
  staleResponse.resolve(response(requests[0], {
    cursor: "stale-short-cursor",
    changes: [{ entity: "task", entityId: "stale", revision: 2, deleted: false, payload: wireTask("stale", "Stale short response") }],
  }));

  await eventually(() => requests.length === 2, "A must discard the raced short response and pull B's null-cursor baseline");
  assert.equal(requests[1].cursor, null, "the continuation starts at B's clean-reset cursor");
  assert.equal(requests[1].operations.length, 0, "A does not replay data while the peer baseline is incomplete");
  assert.equal(applied.length, publishedBeforeRace, "A may retain a cached full projection but must not publish B's pending-only empty snapshot or its own partial stale response");
  assert.notEqual(coordinator.getStatus().kind, "idle", "A is not ready until the replacement baseline is complete");

  finalResponse.resolve(response(requests[1], {
    cursor: "fresh-cursor",
    changes: [{ entity: "task", entityId: "fresh", revision: 3, deleted: false, payload: wireTask("fresh", "Fresh complete response") }],
  }));
  await eventually(() => coordinator.getStatus().kind === "idle" && applied.length === publishedBeforeRace + 1, "only the completed null-cursor pull may become visible");
  assert.deepEqual(applied.at(-1).tasks.map((entry) => entry.id), ["fresh"], "the visible projection is complete and contains no raced stale/empty state");
  assert.equal(coordinator.getDurableState().cursor, "fresh-cursor", "the durable cursor advances only after the replacement pull");
  assert.equal(coordinator.getDurableState().cleanResync?.phase, "completed", "the peer clean reset completes only after the fresh pull");
});

test("a peer pending reset and an A edit survive an in-flight stale pull without intermediate publication", async (t) => {
  let committed = state({ snapshot: snapshot([task("purged", "Old row")]) });
  const staleResponse = deferred();
  const freshResponse = deferred();
  const laterPull = deferred();
  const requests = [];
  const applied = [];
  const peerEdit = create("peer-kept-op", "peer-kept", wireTask("peer-kept", "B retained edit"));
  const aEdit = task("a-kept", "A retained edit");
  const coordinator = createSyncCoordinator({
    deviceId: "device-reset",
    load: async () => structuredClone(committed),
    // This is the storage contract: a serialized write reconciles its saved
    // base with the latest peer envelope and returns that canonical envelope.
    save: async (_uid, incoming, base) => {
      committed = reconcileSyncDurableState(base, committed, incoming);
      return structuredClone(committed);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) return staleResponse.promise;
      if (requests.length === 2) return freshResponse.promise;
      if (requests.length === 3) return laterPull.promise;
      throw new Error("unexpected extra pull");
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
    requestId: () => `request-${requests.length + 1}`,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.length === 1, "A must first send the ordinary old-cursor pull");
  const publishedBeforeRace = applied.length;
  committed = state({
    cursor: null,
    snapshot: snapshot([task("peer-kept", "B retained edit")]),
    revisions: {},
    pending: [peerEdit],
    needsResync: true,
    cleanResync: { id: "peer-reset-with-pending", phase: "pending" },
  });

  coordinator.observeLocalSnapshot(snapshot([task("purged", "Old row"), aEdit]), "local");
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return durable?.cleanResync?.id === "peer-reset-with-pending"
      && durable.pending.some((operation) => operation.operationId === peerEdit.operationId)
      && durable.pending.some((operation) => operation.entityId === aEdit.id);
  }, "A's local save must read B's reset marker and reconcile both pending edits");

  staleResponse.resolve(response(requests[0], {
    cursor: "stale-short-cursor",
    changes: [{ entity: "task", entityId: "stale", revision: 2, deleted: false, payload: wireTask("stale", "Stale row") }],
  }));
  await eventually(() => requests.length === 2, "the raced response must be discarded in favour of B's null-cursor pull");
  assert.equal(requests[1].cursor, null, "the replacement pull starts at B's reset cursor");
  assert.equal(applied.length, publishedBeforeRace, "neither the empty/reset nor stale-short projection may be published");

  freshResponse.resolve(response(requests[1], {
    cursor: "fresh-cursor",
    changes: [{ entity: "task", entityId: "fresh", revision: 3, deleted: false, payload: wireTask("fresh", "Fresh row") }],
  }));
  await eventually(() => applied.length === publishedBeforeRace + 1, "the complete replacement baseline must be the next publication");
  const visibleIds = applied.at(-1).tasks.map((entry) => entry.id).sort();
  assert.deepEqual(visibleIds, ["a-kept", "fresh", "peer-kept"], "the fresh row appears only alongside both retained local edits");
  assert.equal(visibleIds.includes("purged") || visibleIds.includes("stale"), false, "no old-cursor row can return after B's reset");
  const durable = coordinator.getDurableState();
  assert.equal(durable.pending.some((operation) => operation.operationId === peerEdit.operationId), true, "B's pending edit remains durable for its later send");
  assert.equal(durable.pending.some((operation) => operation.entityId === aEdit.id), true, "A's pending edit remains durable for its later send");
});

test("a completed peer baseline cannot regress to A's stale short page while both edits survive", async (t) => {
  let committed = state({ snapshot: snapshot([task("purged", "Old row")]) });
  const staleResponse = deferred();
  const finalResponse = deferred();
  const mutationResponse = deferred();
  const requests = [];
  const applied = [];
  const peerEdit = create("peer-complete-op", "peer-complete", wireTask("peer-complete", "B retained edit"));
  const aEdit = task("a-complete", "A retained edit");
  const coordinator = createSyncCoordinator({
    deviceId: "device-reset",
    load: async () => structuredClone(committed),
    save: async (_uid, incoming, base) => {
      committed = reconcileSyncDurableState(base, committed, incoming);
      return structuredClone(committed);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) return staleResponse.promise;
      if (requests.length === 2) return finalResponse.promise;
      if (requests.length === 3) return mutationResponse.promise;
      throw new Error("unexpected extra pull");
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
    requestId: () => `request-${requests.length + 1}`,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => requests.length === 1, "A must put its old-cursor request in flight first");
  const emissionsBeforeB = applied.length;
  committed = state({
    cursor: "b-authoritative-cursor",
    snapshot: snapshot([task("authoritative", "B completed baseline"), task("peer-complete", "B retained edit")]),
    revisions: { "task:authoritative": 9 },
    pending: [peerEdit],
    cleanResync: { id: "peer-completed-baseline", phase: "completed" },
  });
  coordinator.observeLocalSnapshot(snapshot([task("purged", "Old row"), aEdit]), "local");
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return durable?.cleanResync?.id === "peer-completed-baseline"
      && durable.pending.some((operation) => operation.operationId === peerEdit.operationId)
      && durable.pending.some((operation) => operation.entityId === aEdit.id);
  }, "A must reconcile B's completed baseline before accepting its held response");

  staleResponse.resolve(response(requests[0], {
    cursor: "stale-short-cursor",
    changes: [{ entity: "task", entityId: "stale", revision: 2, deleted: false, payload: wireTask("stale", "Stale row") }],
  }));
  await eventually(() => requests.length === 2, "A must continue from B's authoritative cursor, not finish the stale request");
  assert.equal(requests[1].cursor, "b-authoritative-cursor", "the completed peer cursor remains authoritative");
  assert.equal(requests[1].operations.length, 0, "the completed baseline advances through a phase-only pull before either retained edit is replayed");
  assert.equal(applied.slice(emissionsBeforeB).some((value) => value.tasks.some((entry) => entry.id === "stale" || entry.id === "purged")), false, "the valid pre-B cache is historical only: no stale-short or purged row is published after B begins");

  finalResponse.resolve(response(requests[1], {
    cursor: "final-cursor",
    changes: [{ entity: "task", entityId: "fresh-after-peer", revision: 10, deleted: false, payload: wireTask("fresh-after-peer", "Fresh after B baseline") }],
  }));
  await eventually(() => requests.length === 3, "the completed baseline must issue a later mutation batch for both unacknowledged edits");
  assert.deepEqual(requests[2].operations.map((operation) => operation.entityId).sort(), ["a-complete", "peer-complete"], "a separate later mutation batch contains each unacknowledged edit exactly once");
  mutationResponse.resolve(response(requests[2], {
    cursor: "final-cursor",
    acknowledgements: requests[2].operations.map((operation, index) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 20 + index })),
  }));
  await eventually(() => coordinator.getStatus().kind === "idle", "genuine acknowledgements settle the later mutation batch without a false idle");
  assert.equal(applied.some((value) => value.tasks.some((entry) => entry.id === "fresh-after-peer")), true, "a later complete response must settle the reconciled baseline");
  const visibleIds = applied.at(-1).tasks.map((entry) => entry.id).sort();
  assert.deepEqual(visibleIds, ["a-complete", "authoritative", "fresh-after-peer", "peer-complete"], "both edits remain in the completed fresh projection");
  assert.equal(visibleIds.includes("stale") || visibleIds.includes("purged"), false, "A cannot regress B's completed baseline to old-cursor data");
  assert.equal(new Set(visibleIds).size, visibleIds.length, "the completed projection does not duplicate retained edits");
  assert.equal(applied.slice(emissionsBeforeB).some((value) => value.tasks.some((entry) => entry.id === "stale" || entry.id === "purged")), false, "no later emission regresses to stale/removed rows");
});

for (const delivery of ["thrown", "rejected"]) {
  test(`${delivery} RESYNC_REQUIRED replaces stale peer state with the fresh clean pull and retains pending edits`, async () => {
    let committed = state();
    const peerBase = structuredClone(committed);
    const requests = [];
    const applied = [];
    let peerWrote = false;
    let laterRequest;
    const coordinator = createSyncCoordinator({
      deviceId: "device-reset",
      load: async () => structuredClone(committed),
      save: async (_uid, incoming, base) => {
        if (incoming.cleanResync?.phase === "pending" && !peerWrote) {
          peerWrote = true;
          const peerOperation = create("peer-local-create", "peer-local", wireTask("peer-local", "Peer local edit"));
          // Another tab only saves its old durable state; it has not observed
          // this tab's reset marker or a clean server baseline.
          const stalePeer = state({
            snapshot: snapshot([task("purged", "Old server row"), task("peer-local", "Peer local edit")]),
            revisions: { "task:purged": 1 },
            pending: [peerOperation],
            settledOperationIds: ["peer-settled-id"],
          });
          // storage.ts serializes both writes: the peer first reconciles its
          // stale view against the latest committed value, then this tab saves
          // its reset against that peer result.
          const afterPeerSave = reconcileSyncDurableState(peerBase, committed, stalePeer);
          committed = reconcileSyncDurableState(base, afterPeerSave, incoming);
          return structuredClone(committed);
        }
        committed = reconcileSyncDurableState(base, committed, incoming);
        return structuredClone(committed);
      },
      transport: {
        async sync(request) {
          requests.push(structuredClone(request));
          if (requests.length === 1) return response(request, { cursor: "old-cursor" });
          if (requests.length === 2) {
            const rejection = { operationId: request.operations[0].operationId, code: "RESYNC_REQUIRED", retryable: true };
            if (delivery === "thrown") throw Object.assign(new Error("expired cursor"), { code: "RESYNC_REQUIRED" });
            return response(request, { rejected: [rejection] });
          }
          if (requests.length === 3) return response(request, {
            cursor: "fresh-cursor",
            changes: [{ entity: "task", entityId: "server", revision: 2, deleted: false, payload: wireTask("server", "Fresh server change") }],
          });
          laterRequest ??= new Promise(() => {});
          return laterRequest;
        },
      },
      applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
      requestId: () => `request-${requests.length + 1}`,
    });

    coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
    await eventually(() => coordinator.getStatus().kind === "idle", "initial account pull must settle");
    coordinator.observeLocalSnapshot(snapshot([task("purged", "Old server row"), task("kept", "Keep locally")]), "local");
    await eventually(() => applied.some((value) => value.tasks.some((entry) => entry.id === "server")), "the coordinator must publish the fresh clean-pull change");

    const durable = coordinator.getDurableState();
    assert.equal(peerWrote, true, "the reset save must reconcile with a stale concurrent peer write");
    assert.equal(requests[2].operations.length, 0, "the clean reset must pull before either pending edit is replayed");
    assert.equal(durable.snapshot.tasks.some((entry) => entry.id === "purged"), false, "a clean reset removes the absent stale row");
    assert.equal(durable.revisions["task:purged"], undefined, "a clean reset removes the stale row revision too");
    assert.equal(durable.snapshot.tasks.some((entry) => entry.id === "server"), true, "the fresh server change is observable after the reset");
    assert.equal(durable.pending.some((entry) => entry.entityId === "kept"), true, "this tab's unsent local edit remains pending");
    assert.equal(durable.pending.some((entry) => entry.entityId === "peer-local"), true, "the peer's independently pending edit is retained");
    coordinator.dispose();
  });
}

for (const phase of ["pending", "completed"]) {
  test(`a later same-entity revision advances under the same ${phase} clean-resync marker`, () => {
    const local = create("local-create", "local", wireTask("local", "Unrelated pending edit"));
    const base = state({ cursor: "base", snapshot: snapshot([task("shared", "Revision one")]), revisions: { "task:shared": 1 }, cleanResync: { id: "reset-1", phase } });
    const current = state({ cursor: "base", snapshot: snapshot([task("shared", "Revision one"), task("local", "Unrelated pending edit")]), revisions: { "task:shared": 1 }, pending: [local], cleanResync: { id: "reset-1", phase } });
    const incoming = state({ cursor: "next", snapshot: snapshot([task("shared", "Revision two")]), revisions: { "task:shared": 2 }, cleanResync: { id: "reset-1", phase } });
    const merged = reconcileSyncDurableState(base, current, incoming);

    assert.equal(merged.cursor, "next", "a normal later page must advance the cursor instead of remaining on the first clean baseline");
    assert.equal(merged.revisions["task:shared"], 2, "the same entity must advance to the later server revision");
    assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "shared")?.title, "Revision two", "the later server revision must win for that entity");
    assert.equal(merged.pending.some((entry) => entry.operationId === local.operationId), true, "an unrelated pending local edit remains queued");
  });
}

test("a peer clean reset keeps an edited blocked create local and never turns it into an unblocked resend", () => {
  const original = todo("O", "Original");
  const originalCreate = createTodo("create-o", "O", original);
  const base = state({
    cursor: "shared-cursor",
    snapshot: todoSnapshot([original]),
    revisions: {},
    pending: [originalCreate],
  });
  const local = state({
    cursor: "shared-cursor",
    snapshot: todoSnapshot([todo("O", "Edited")]),
    revisions: {},
    pending: [originalCreate],
    blockedOperationIds: [originalCreate.operationId],
  });
  const peerReset = state({
    cursor: null,
    snapshot: todoSnapshot([original]),
    pending: [originalCreate],
    revisions: {},
    needsResync: true,
  });

  for (const [left, right] of [[local, peerReset], [peerReset, local]]) {
    const merged = reconcileSyncDurableState(base, left, right);
    assert.equal(merged.snapshot.todos.find((entry) => entry.id === "O")?.title, "Edited", "the value the user edited after blocking the immutable create remains visible over B's stale pre-edit copy regardless of save order");
    assert.deepEqual(merged.pending.map((entry) => entry.operationId), [originalCreate.operationId], "the immutable original create is retained exactly once");
    assert.deepEqual(merged.blockedOperationIds, [originalCreate.operationId], "the reset cannot unblock the retained operation for automatic resend");
    assert.equal(merged.needsResync, true, "the peer's pending clean reset remains required after preserving A's local edit");
  }
});

test("a reconciled removal of the shared todo create is an actual undo, not a stale-peer reset", () => {
  const original = todo("O", "Original");
  const originalCreate = createTodo("create-o", "O", original);
  const base = state({ snapshot: todoSnapshot([original]), revisions: {}, pending: [originalCreate] });
  const undo = state({ snapshot: todoSnapshot([]), revisions: {}, pending: [], settledOperationIds: [originalCreate.operationId] });

  const merged = reconcileSyncDurableState(base, undo, structuredClone(undo));

  assert.equal(merged.pending.some((entry) => entry.operationId === originalCreate.operationId), false, "once both sides reconcile the removal, the original pending create is genuinely undone");
  assert.equal(merged.blockedOperationIds?.includes(originalCreate.operationId), false, "an actual undo does not preserve an obsolete block");
  assert.equal(merged.snapshot.todos.some((entry) => entry.id === "O"), false, "the reconciled undo removes the todo rather than being confused with the stale peer copy");
});

test("a peer's post-ACK edit cannot materialize a pre-ACK deferred delete in either save order", () => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const editAfterReceipt = { ...create("edit-x-after-r9", "X", wireTask("X", "Edited")), baseRevision: 9 };
  const base = state({
    cursor: "before-ack",
    snapshot: snapshot([task("X", "Original")]),
    revisions: {},
    pending: [originalCreate],
  });
  const deletedBeforeAcknowledgement = state({
    cursor: "before-ack",
    snapshot: snapshot([]),
    revisions: {},
    pending: [originalCreate],
    deferredDeletes: [deferredDelete(originalCreate.operationId, "X")],
  });
  const peerAcknowledgedAndEdited = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Edited")]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt],
    creationAcknowledgements: [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9 }],
    settledOperationIds: [originalCreate.operationId],
  });

  for (const [left, right] of [[deletedBeforeAcknowledgement, peerAcknowledgedAndEdited], [peerAcknowledgedAndEdited, deletedBeforeAcknowledgement]]) {
    const merged = reconcileSyncDurableState(base, left, right);
    assert.equal(merged.pending.some((entry) => entry.operationId === editAfterReceipt.operationId), true, "the peer's newer edit from revision 9 remains a user-visible pending intent");
    assert.equal(merged.pending.some((entry) => entry.kind === "delete" && entry.entityId === "X"), false, "the pre-ACK deletion is never materialized behind the peer's newer edit");
    assert.equal(merged.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId && entry.entityId === "X"), true, "the pre-ACK deletion remains durable for an explicit later decision");
    assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "X")?.title, "Edited", "the peer's edited record is not resurrected as the original create");
    assert.equal(merged.revisions["task:X"], 9, "the factual peer receipt is retained without inventing a later revision");
  }
});

test("an ACK-materialized delete cannot hide a peer edit from the same create receipt", () => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const editAfterReceipt = { ...create("edit-x-after-r9", "X", wireTask("X", "Edited")), baseRevision: 9 };
  // This identity is durable proof that this exact delete was synthesized by
  // the create ACK.  Matching entity/revision alone is not that proof.
  const receipt = [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9, materializedDeleteOperationId: "delete-x-from-ack" }];
  const base = state({
    cursor: "before-ack",
    snapshot: snapshot(),
    revisions: {},
    pending: [originalCreate],
    deferredDeletes: [deferredDelete(originalCreate.operationId, "X")],
  });
  const deleteMaterializedFromAck = state({
    cursor: "r9",
    snapshot: snapshot(),
    revisions: { "task:X": 9 },
    pending: [{ entity: "task", kind: "delete", operationId: "delete-x-from-ack", entityId: "X", baseRevision: 9, occurredAt: AT }],
    creationAcknowledgements: receipt,
    settledOperationIds: [originalCreate.operationId],
  });
  const peerEditedAfterSameAck = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Edited")]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt],
    creationAcknowledgements: receipt,
    settledOperationIds: [originalCreate.operationId],
  });

  for (const [left, right] of [[deleteMaterializedFromAck, peerEditedAfterSameAck], [peerEditedAfterSameAck, deleteMaterializedFromAck]]) {
    const merged = reconcileSyncDurableState(base, left, right);

    assert.equal(merged.snapshot.tasks.find((entry) => entry.id === "X")?.title, "Edited", "the independently edited task remains visible regardless of serialized save order");
    assert.equal(merged.pending.some((entry) => entry.operationId === editAfterReceipt.operationId), true, "the peer edit remains pending for delivery");
    assert.equal(merged.pending.some((entry) => entry.operationId === "delete-x-from-ack"), false, "the stale materialized delete is not rebased behind the competing edit");
    assert.equal(merged.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId && entry.entityId === "X"), true, "the original deferred delete intent remains available for an explicit later decision");
  }
});

test("an explicit delete after an acknowledged edit stays a delete when a peer saves another item", () => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const editAfterReceipt = { ...create("edit-x-after-r9", "X", wireTask("X", "Edited")), baseRevision: 9 };
  const directDelete = { entity: "task", kind: "delete", operationId: "delete-x-after-r9", entityId: "X", baseRevision: 9, occurredAt: AT };
  const base = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Edited")]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt],
    creationAcknowledgements: [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9 }],
    settledOperationIds: [originalCreate.operationId],
  });
  const peerSavedAnotherItem = state({
    cursor: "r10",
    snapshot: snapshot([task("X", "Edited"), task("peer", "Unrelated peer save")]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt, create("peer-save", "peer", wireTask("peer", "Unrelated peer save"))],
    creationAcknowledgements: base.creationAcknowledgements,
    settledOperationIds: base.settledOperationIds,
  });
  const explicitlyDeleted = state({
    cursor: "r9",
    snapshot: snapshot([]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt, directDelete],
    creationAcknowledgements: base.creationAcknowledgements,
    settledOperationIds: base.settledOperationIds,
  });

  for (const [left, right] of [[peerSavedAnotherItem, explicitlyDeleted], [explicitlyDeleted, peerSavedAnotherItem]]) {
    const merged = reconcileSyncDurableState(base, left, right);

    assert.equal(merged.pending.some((entry) => entry.operationId === editAfterReceipt.operationId), true, "the acknowledged edit remains in the real local operation sequence");
    assert.equal(merged.pending.some((entry) => entry.operationId === directDelete.operationId), true, "the direct revision-9 delete remains queued");
    assert.equal(Boolean(merged.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId)), false, "a direct delete is not demoted to a pre-ACK deferred intent");
    assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "X"), false, "the explicitly deleted task is not resurrected");
    assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "peer"), true, "the unrelated peer save is retained");
  }
});

test("an explicit delete and edit survive a peer save from before the intermediate edit", () => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const editAfterReceipt = { ...create("edit-x-after-r9", "X", wireTask("X", "Edited")), baseRevision: 9 };
  const directDelete = { entity: "task", kind: "delete", operationId: "delete-x-after-r9", entityId: "X", baseRevision: 9, occurredAt: AT };
  const base = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Original")]),
    revisions: { "task:X": 9 },
    creationAcknowledgements: [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9 }],
    settledOperationIds: [originalCreate.operationId],
  });
  const editedThenExplicitlyDeleted = state({
    cursor: "r9",
    snapshot: snapshot([]),
    revisions: { "task:X": 9 },
    pending: [editAfterReceipt, directDelete],
    creationAcknowledgements: base.creationAcknowledgements,
    settledOperationIds: base.settledOperationIds,
  });
  const peerStillOnOriginal = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Original"), task("peer", "Unrelated peer save")]),
    revisions: { "task:X": 9 },
    pending: [create("peer-save", "peer", wireTask("peer", "Unrelated peer save"))],
    creationAcknowledgements: base.creationAcknowledgements,
    settledOperationIds: base.settledOperationIds,
  });

  for (const [left, right] of [[editedThenExplicitlyDeleted, peerStillOnOriginal], [peerStillOnOriginal, editedThenExplicitlyDeleted]]) {
    const merged = reconcileSyncDurableState(base, left, right);

    assert.equal(merged.pending.some((entry) => entry.operationId === editAfterReceipt.operationId), true, "the intermediate explicit edit is retained");
    assert.equal(merged.pending.some((entry) => entry.operationId === directDelete.operationId), true, "the later explicit delete is retained");
    assert.equal(Boolean(merged.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId)), false, "the acknowledged delete is not demoted to deferred");
    assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "X"), false, "the peer's stale original cannot resurrect X");
    assert.equal(merged.snapshot.tasks.some((entry) => entry.id === "peer"), true, "the unrelated peer save is retained");
  }
});

test("an exact create receipt still materializes a deferred delete when no newer local edit competes", () => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const base = state({ snapshot: snapshot([task("X", "Original")]), pending: [originalCreate] });
  const local = state({ snapshot: snapshot([]), pending: [originalCreate], deferredDeletes: [deferredDelete(originalCreate.operationId, "X")] });
  const peerReceipt = state({
    cursor: "r9",
    snapshot: snapshot([task("X", "Original")]),
    revisions: { "task:X": 9 },
    pending: [],
    creationAcknowledgements: [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9 }],
    settledOperationIds: [originalCreate.operationId],
  });

  const merged = reconcileSyncDurableState(base, local, peerReceipt);

  assert.deepEqual(merged.pending.map((entry) => [entry.kind, entry.entityId, entry.baseRevision]), [["delete", "X", 9]], "a factual receipt is sufficient for the ordinary unopposed deferred delete");
});

test("a locked guest transfer cannot synthesize a delete for a peer item revealed by a completed account refresh", async (t) => {
  let canonical = state({
    deviceId: "guest-import-device",
    cursor: "a-only",
    snapshot: snapshot([task("A", "Already displayed")]),
    revisions: { "task:A": 4 },
  });
  const applied = [];
  const requests = [];
  const transferReply = deferred();
  const transferRequestReached = deferred();
  let lockTail = Promise.resolve();
  const withGuestTransferLock = async (_uid, callback) => {
    const previous = lockTail;
    let release;
    lockTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await callback(); } finally { release(); }
  };
  const coordinator = createSyncCoordinator({
    deviceId: "guest-import-device",
    withGuestTransferLock,
    load: async () => structuredClone(canonical),
    save: async (_uid, incoming, base) => {
      canonical = reconcileSyncDurableState(base, canonical, incoming);
      return structuredClone(canonical);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId === "guest-import-root-1") {
        transferRequestReached.resolve();
        return transferReply.promise;
      }
      if (requests.length === 1) return response(request, { cursor: "a-only", changes: [{ entity: "task", entityId: "A", revision: 4, deleted: false, payload: wireTask("A", "Already displayed") }] });
      if (request.operations.some((operation) => operation.entityId === "X")) {
        return response(request, { acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 6 })) });
      }
      return response(request, { cursor: "peer-y", changes: [{ entity: "task", entityId: "Y", revision: 5, deleted: false, payload: wireTask("Y", "Saved by B") }] });
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && applied.at(-1)?.tasks.some((entry) => entry.id === "A"), "A first sees its complete A-only account projection");
  canonical = state({ deviceId: "guest-import-device", cursor: "peer-y", snapshot: snapshot([task("A", "Already displayed"), task("Y", "Saved by B")]), revisions: { "task:A": 4, "task:Y": 5 } });

  const guest = snapshot([task("guest", "Explicit transfer")]);
  const transfer = coordinator.transferGuestSnapshot(guest, { uid: "account-a", generation: 1, transferId: "guest-import-root" });
  await waitForHeldRequest(transferRequestReached.promise, transfer, "the guest transfer did not reach the held request");
  await coordinator.retry();
  await eventually(() => applied.at(-1)?.tasks.some((entry) => entry.id === "Y"), "the completed account refresh publishes peer Y before the user edits the displayed list");

  const lastActuallyDisplayed = structuredClone(applied.at(-1));
  coordinator.observeLocalSnapshot({ ...lastActuallyDisplayed, tasks: [...lastActuallyDisplayed.tasks, task("X", "Added while importing")] }, "local");
  const held = requests.find((request) => request.transferId === "guest-import-root-1");
  transferReply.resolve(response(held, { transferId: held.transferId, acknowledgements: held.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 7 })) }));
  await transfer;
  await eventually(() => coordinator.getStatus().kind === "idle", "the transfer and the displayed local add settle");

  assert.equal(requests.some((request) => request.operations.some((operation) => operation.kind === "delete" && operation.entityId === "Y")), false, "the actual guest-transfer path never manufactures a delete for peer Y");
  assert.equal(applied.at(-1).tasks.some((entry) => entry.id === "Y"), true, "the canonical peer item remains visible after release");
});

test("a delayed locked guest reply cannot regress a peer revision or resurrect its tombstone", async (t) => {
  let canonical = state({
    deviceId: "guest-import-device",
    cursor: "account-r1",
    snapshot: snapshot([task("X", "Account revision 1")]),
    revisions: { "task:X": 1 },
  });
  const applied = [];
  const requests = [];
  const transferReply = deferred();
  const transferRequestReached = deferred();
  let lockTail = Promise.resolve();
  const withGuestTransferLock = async (_uid, callback) => {
    const previous = lockTail;
    let release;
    lockTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await callback(); } finally { release(); }
  };
  const coordinator = createSyncCoordinator({
    deviceId: "guest-import-device",
    withGuestTransferLock,
    load: async () => structuredClone(canonical),
    save: async (_uid, incoming, base) => {
      canonical = reconcileSyncDurableState(base, canonical, incoming);
      return structuredClone(canonical);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId === "guest-race-root-1") {
        transferRequestReached.resolve();
        return transferReply.promise;
      }
      if (requests.length === 1) {
        return response(request, { cursor: "account-r1", changes: [{ entity: "task", entityId: "X", revision: 1, deleted: false, payload: wireTask("X", "Account revision 1") }] });
      }
      if (request.operations.some((operation) => operation.entityId === "local-edit")) {
        return response(request, { acknowledgements: request.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 5 })) });
      }
      throw new Error("unexpected request");
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && applied.at(-1)?.tasks.some((entry) => entry.id === "X"), "the account baseline is rendered before consent");

  const transfer = coordinator.transferGuestSnapshot(snapshot([task("guest-consented", "Explicitly consented guest record")]), { uid: "account-a", generation: 1, transferId: "guest-race-root" });
  await waitForHeldRequest(transferRequestReached.promise, transfer, "the user-consented guest delivery did not reach the held request");

  // B writes revision 3 and a tombstone while A's distinct consent batch is in flight.
  canonical = state({
    deviceId: "guest-import-device",
    cursor: "peer-r3",
    snapshot: snapshot([task("X", "Peer revision 3")]),
    revisions: { "task:X": 3, "task:removed-by-peer": 3 },
  });
  const renderedBeforeEdit = structuredClone(applied.at(-1));
  coordinator.observeLocalSnapshot({ ...renderedBeforeEdit, tasks: [...renderedBeforeEdit.tasks, task("local-edit", "Unrelated local edit")] }, "local");
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return durable?.snapshot.tasks.some((entry) => entry.id === "X" && entry.title === "Peer revision 3")
      && durable.snapshot.tasks.some((entry) => entry.id === "local-edit")
      && durable.revisions["task:removed-by-peer"] === 3;
  }, "A's unrelated save adopts B's canonical revision and tombstone before the delayed reply arrives");

  const held = requests.find((request) => request.transferId === "guest-race-root-1");
  transferReply.resolve(response(held, {
    transferId: held.transferId,
    changes: [
      { entity: "task", entityId: "X", revision: 2, deleted: false, payload: wireTask("X", "Stale revision 2") },
      { entity: "task", entityId: "removed-by-peer", revision: 2, deleted: false, payload: wireTask("removed-by-peer", "Stale resurrection") },
      { entity: "task", entityId: "fresh-after-reply", revision: 4, deleted: false, payload: wireTask("fresh-after-reply", "Fresh independent change") },
    ],
    acknowledgements: held.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 4 })),
  }));
  await transfer;
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getDurableState()?.pending.length === 0, "the unrelated edit is genuinely acknowledged after the delayed transfer reply");

  const durable = coordinator.getDurableState();
  const visible = applied.at(-1);
  for (const projection of [durable.snapshot, visible]) {
    assert.equal(projection.tasks.find((entry) => entry.id === "X")?.title, "Peer revision 3", "a stale transfer change cannot replace B's revision 3 payload");
    assert.equal(projection.tasks.some((entry) => entry.id === "local-edit"), true, "the unrelated local edit remains visible after its acknowledgement");
    assert.equal(projection.tasks.some((entry) => entry.id === "removed-by-peer"), false, "a stale live change cannot resurrect B's newer tombstone");
    assert.equal(projection.tasks.find((entry) => entry.id === "fresh-after-reply")?.title, "Fresh independent change", "a newer independent change in the same delayed reply still applies");
  }
  assert.equal(durable.revisions["task:X"], 3, "the durable revision remains at B's newer value");
  assert.equal(durable.revisions["task:removed-by-peer"], 3, "the durable tombstone revision remains authoritative");
  assert.equal(durable.revisions["task:fresh-after-reply"], 4, "the fresh change advances independently");
  assert.equal(requests.some((request) => request.operations.some((operation) => operation.entityId === "local-edit")), true, "the unrelated edit reaches the real wire shape for acknowledgement");
});

test("a delayed guest reply cannot outlive a completed peer reset adopted by an unrelated local save", async (t) => {
  let canonical = state({
    deviceId: "completed-reset-device",
    cursor: "before-peer-reset",
    snapshot: snapshot([task("old-account", "Old account projection")]),
    revisions: { "task:old-account": 1 },
  });
  const requests = [];
  const applied = [];
  const delayedGuestReply = deferred();
  const delayedGuestRequestReached = deferred();
  const followUpReply = deferred();
  const coordinator = createSyncCoordinator({
    deviceId: "completed-reset-device",
    load: async () => structuredClone(canonical),
    save: async (_uid, incoming, base) => {
      canonical = reconcileSyncDurableState(base, canonical, incoming);
      return structuredClone(canonical);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      if (request.transferId === "completed-reset-guest-1") {
        delayedGuestRequestReached.resolve();
        return delayedGuestReply.promise;
      }
      if (request.operations.some((operation) => operation.entityId === "later-local-edit" || operation.entityId === "post-rejection-edit")) {
        return followUpReply.promise;
      }
      if (requests.length === 1) {
        return response(request, {
          cursor: "before-peer-reset",
          changes: [{ entity: "task", entityId: "old-account", revision: 1, deleted: false, payload: wireTask("old-account", "Old account projection") }],
        });
      }
      if (request.operations.length === 0) {
        return response(request, {
          cursor: "peer-complete-cursor",
          changes: [{ entity: "task", entityId: "peer-after-reset", revision: 7, deleted: false, payload: wireTask("peer-after-reset", "Peer complete baseline") }],
        });
      }
      throw new Error("unexpected request");
    } },
    applyRemote: (value) => applied.push(structuredClone(value)), clearRemote: () => {}, now: () => AT,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => coordinator.getStatus().kind === "idle" && applied.at(-1)?.tasks.some((entry) => entry.id === "old-account"), "the account projection is ready before guest consent");

  const transfer = coordinator.transferGuestSnapshot(snapshot([task("guest-before-reset", "Explicit guest data")]), { uid: "account-a", generation: 1, transferId: "completed-reset-guest" });
  await waitForHeldRequest(delayedGuestRequestReached.promise, transfer, "the guest response did not reach the held request");

  // B already completed its clean reset. A learns that completed marker only
  // through this unrelated local save, rather than through the held request.
  canonical = state({
    deviceId: "completed-reset-device",
    cursor: "peer-complete-cursor",
    snapshot: snapshot([task("peer-after-reset", "Peer complete baseline")]),
    revisions: { "task:peer-after-reset": 7 },
    cleanResync: { id: "peer-reset-complete", phase: "completed" },
  });
  const displayed = structuredClone(applied.at(-1));
  coordinator.observeLocalSnapshot({ ...displayed, tasks: [...displayed.tasks, task("later-local-edit", "Later durable local edit")] }, "local");
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return durable?.cleanResync?.id === "peer-reset-complete"
      && durable.cleanResync.phase === "completed"
      && durable.pending.some((operation) => operation.entityId === "later-local-edit")
      && durable.snapshot.tasks.some((entry) => entry.id === "later-local-edit");
  }, "the unrelated save adopts B's completed marker without discarding the later edit");

  const held = requests.find((request) => request.transferId === "completed-reset-guest-1");
  delayedGuestReply.resolve(response(held, {
    transferId: held.transferId,
    changes: [{ entity: "task", entityId: "ghost-from-stale-guest", revision: 8, deleted: false, payload: wireTask("ghost-from-stale-guest", "Must not replay") }],
    acknowledgements: held.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 8 })),
  }));
  await assert.rejects(transfer, (error) => error?.code === "RESYNC_REQUIRED", "the reply for the old clean baseline is rejected");

  const afterRejectedReply = coordinator.getDurableState();
  assert.equal(afterRejectedReply.snapshot.tasks.some((entry) => entry.id === "ghost-from-stale-guest"), false, "the rejected response cannot publish or durably replay its stale row");
  assert.equal(afterRejectedReply.pending.some((operation) => operation.entityId === "later-local-edit"), true, "rejecting the stale guest response cannot turn off the later local edit");

  // This must be possible before an explicit retry.  Build the next edit from
  // the rendered canonical projection, so an old guest reply cannot silently
  // restore its ghost or cause its transfer to be replayed while saving it.
  const renderedAfterRejectedReply = structuredClone(applied.at(-1));
  coordinator.observeLocalSnapshot({
    ...renderedAfterRejectedReply,
    tasks: [...renderedAfterRejectedReply.tasks, task("post-rejection-edit", "Saved before retry")],
  }, "local");
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return durable?.snapshot.tasks.some((entry) => entry.id === "post-rejection-edit")
      && durable.pending.some((operation) => operation.entityId === "post-rejection-edit")
      && durable.pending.some((operation) => operation.entityId === "later-local-edit");
  }, "a distinct edit after rejection is durably retained before any manual retry");
  const beforeRetry = coordinator.getDurableState();
  assert.equal(beforeRetry.snapshot.tasks.some((entry) => entry.id === "ghost-from-stale-guest"), false, "saving after rejection cannot revive the stale guest ghost");
  assert.equal(requests.filter((request) => request.transferId === "completed-reset-guest-1").length, 1, "saving after rejection never implicitly replays the rejected guest transfer");

  await coordinator.retry();
  await eventually(() => requests.some((request) => request.operations.some((operation) => operation.entityId === "later-local-edit" || operation.entityId === "post-rejection-edit")), "the retained edits reach their ordinary follow-up request only after retry");
  const followUpRequest = requests.findLast((request) => request.operations.some((operation) => operation.entityId === "later-local-edit" || operation.entityId === "post-rejection-edit"));
  followUpReply.resolve(response(followUpRequest, {
    cursor: "after-local-edit",
    acknowledgements: followUpRequest.operations.map((operation) => ({ operationId: operation.operationId, entityId: operation.entityId, revision: 9 })),
  }));
  await eventually(() => coordinator.getStatus().kind === "idle" && coordinator.getDurableState()?.pending.every((operation) => operation.entityId !== "later-local-edit" && operation.entityId !== "post-rejection-edit"), "both durable edits remain eligible for their own normal acknowledgement");
  const durable = coordinator.getDurableState();
  assert.equal(durable.snapshot.tasks.some((entry) => entry.id === "later-local-edit"), true, "the later edit survives its independent acknowledgement");
  assert.equal(durable.snapshot.tasks.some((entry) => entry.id === "post-rejection-edit"), true, "the edit made before retry survives its independent acknowledgement");
  assert.equal(durable.snapshot.tasks.some((entry) => entry.id === "ghost-from-stale-guest"), false, "the stale guest reply never reappears after the local edit settles");
  assert.equal(requests.some((request) => request.operations.some((operation) => operation.entityId === "later-local-edit")), true, "the later edit reaches the normal coordinator API after the rejected guest response");
  assert.equal(requests.some((request) => request.operations.some((operation) => operation.entityId === "post-rejection-edit")), true, "the edit made before retry reaches the normal coordinator API without replaying guest consent");
});

test("a local revision-9 delete survives an ACK save racing a peer revision-9 upsert", async (t) => {
  const originalCreate = create("create-x", "X", wireTask("X", "Original"));
  const directDelete = { entity: "task", kind: "delete", operationId: "delete-x-after-r9", entityId: "X", baseRevision: 9, occurredAt: AT };
  const peerEdit = { ...create("peer-edit-x-r9", "X", wireTask("X", "Peer revision 9")), baseRevision: 9 };
  const persistedBeforeAck = state({
    deviceId: "delete-race-device",
    snapshot: snapshot([task("X", "Original")]),
    revisions: {},
    pending: [originalCreate],
  });
  const deleteAfterActualAck = state({
    deviceId: "delete-race-device",
    cursor: "r9",
    snapshot: snapshot(),
    revisions: { "task:X": 9 },
    pending: [directDelete],
    creationAcknowledgements: [{ operationId: originalCreate.operationId, entity: "task", entityId: "X", revision: 9 }],
    settledOperationIds: [originalCreate.operationId],
  });
  const peerSavedAtSameRevision = state({
    deviceId: "delete-race-device",
    cursor: "r9",
    snapshot: snapshot([task("X", "Peer revision 9")]),
    revisions: { "task:X": 9 },
    pending: [peerEdit],
  });

  // A direct delete must not be mistaken for a deferred pre-ACK intent just
  // because the storage base predates the ACK.  The two serialized merge
  // orders model whichever tab acquires the durable-store lock first.
  for (const [left, right] of [[deleteAfterActualAck, peerSavedAtSameRevision], [peerSavedAtSameRevision, deleteAfterActualAck]]) {
    const merged = reconcileSyncDurableState(persistedBeforeAck, left, right);
    assert.equal(merged.pending.some((entry) => entry.operationId === directDelete.operationId), true, "the explicit revision-9 delete remains a live operation");
    assert.equal(merged.pending.some((entry) => entry.operationId === peerEdit.operationId), true, "the peer's independent revision-9 upsert remains a live operation");
    assert.equal(merged.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId), false, "a direct delete is never retroactively suppressed as deferred");
    assert.equal(merged.creationAcknowledgements?.find((entry) => entry.operationId === originalCreate.operationId)?.materializedDeleteOperationId, undefined, "an ordinary ACK cannot acquire stale materialized-delete provenance");
  }

  let canonical = structuredClone(persistedBeforeAck);
  const requests = [];
  const heldAckSave = deferred();
  let saveCount = 0;
  const coordinator = createSyncCoordinator({
    deviceId: "delete-race-device",
    load: async () => structuredClone(canonical),
    save: async (_uid, incoming, base) => {
      saveCount += 1;
      canonical = reconcileSyncDurableState(base, canonical ?? incoming, incoming);
      // Restoring a durable envelope is itself saved once before the first
      // request; hold the second save, which is the create ACK commit.
      if (saveCount === 2) await heldAckSave.promise;
      return structuredClone(canonical);
    },
    transport: { async sync(request) {
      requests.push(structuredClone(request));
      assert.equal(request.operations.some((operation) => operation.operationId === originalCreate.operationId), true, "the first wire request carries the durable unacknowledged create");
      return response(request, { acknowledgements: [{ operationId: originalCreate.operationId, entityId: "X", revision: 9 }] });
    } },
    applyRemote: () => {}, clearRemote: () => {}, now: () => AT,
  });
  t.after(() => coordinator.dispose());

  coordinator.observeIdentity({ uid: "account-a", generation: 1, verified: true });
  await eventually(() => saveCount === 2 && coordinator.getDurableState()?.revisions["task:X"] === 9, "the real create ACK reaches its held durable save while the coordinator knows revision 9");

  // Another tab commits its own revision-9 operation while the ACK save is
  // held.  The coordinator still supplies the old persisted base to the user
  // delete save, exercising the storage reconciliation boundary rather than a
  // synthetic request ordering.
  canonical = peerSavedAtSameRevision;
  coordinator.observeLocalSnapshot(snapshot(), "local");
  await eventually(() => saveCount === 2 && coordinator.getDurableState()?.pending.some((entry) => entry.kind === "delete" && entry.entityId === "X" && entry.baseRevision === 9), "the public local delete produces a direct revision-9 operation while the ACK save remains held");
  heldAckSave.resolve();
  await eventually(() => {
    const durable = coordinator.getDurableState();
    return saveCount >= 3 && durable?.pending.some((entry) => entry.kind === "delete" && entry.entityId === "X" && entry.baseRevision === 9)
      && durable.pending.some((entry) => entry.operationId === peerEdit.operationId);
  }, "the held ACK completion cannot erase either concurrent operation");
  const durable = coordinator.getDurableState();
  assert.equal(durable.deferredDeletes?.some((entry) => entry.creationOperationId === originalCreate.operationId), false, "the live path does not invent deferred suppression");
  assert.equal(durable.creationAcknowledgements?.find((entry) => entry.operationId === originalCreate.operationId)?.materializedDeleteOperationId, undefined, "the live path never reuses an ACK as delete provenance");
});
