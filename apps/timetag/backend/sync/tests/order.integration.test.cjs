"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { handleSyncRequest } = require("../http.cjs");
const { createSyncService } = require("../service.cjs");
const { createSyncPostgresFixture } = require("./postgres-fixture.cjs");

const AT = "2026-12-26T12:00:00.000Z";
const ALICE = "order-alice";
const BOB = "order-bob";
const ORDER_PAGE = 500;

function upsert(id, { baseRevision = null, operationId = `create-${id}`, title = id } = {}) {
  return {
    operationId, entity: "task", kind: "upsert", entityId: id, baseRevision, occurredAt: AT,
    payload: {
      id, title, workspace: "work", status: "active", timerMode: "duration",
      remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: AT,
      pausedTimerRemainderMs: 0, timerStatus: "paused",
      timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
      createdAt: AT, updatedAt: AT,
    },
  };
}

function deletion(id, baseRevision) {
  return { operationId: `delete-${id}`, entity: "task", kind: "delete", entityId: id, baseRevision, occurredAt: AT };
}

function syncClient(service) {
  let requestNumber = 0;
  return async function sync({ uid = ALICE, expectedUid = uid, verified = true, deviceId = "device-a",
    cursor = null, operations = [], order = true, lifetime = false, read, write, transferId,
    status = 200, code } = {}) {
    const requestId = `request-${++requestNumber}`;
    const request = new Request("https://timetag.example.test/api/account/sync", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-TimeTag-Account": encodeURIComponent(uid),
        ...(order ? { "X-TimeTag-Task-Order": "1" } : {}),
        ...(lifetime ? { "X-TimeTag-Task-Lifetime": "1" } : {}),
      },
      body: JSON.stringify({
        protocolVersion: 1, expectedUid, deviceId, requestId, cursor, operations,
        ...(transferId === undefined ? {} : { transferId }),
        ...(read || write ? { taskOrder: { version: 1, ...(read && { read }), ...(write && { write }) } } : {}),
      }),
    });
    const response = await handleSyncRequest(request, {
      service,
      requireVerifiedAccount: () => ({ uid, accountId: uid, verified }),
    });
    const body = await response.json();
    assert.equal(response.status, status, `sync ${requestId} ${deviceId}: ${JSON.stringify(body).slice(0, 240)}`);
    if (code !== undefined) assert.equal(body.code, code);
    if (status === 200) {
      assert.equal(body.protocolVersion, 1);
      assert.equal(body.expectedUid, uid);
      assert.equal(body.deviceId, deviceId);
      assert.equal(body.requestId, requestId);
      assert.equal(typeof body.cursor, "string");
      if (order) assert.equal(body.taskOrder?.version, 1, "the opted-in response carries the order contract");
      else assert.equal(Object.hasOwn(body, "taskOrder"), false, "unnegotiated v1 keeps its old shape");
    }
    return body;
  };
}

function ackEntity(result, operation) {
  assert.equal(result.acknowledgements.length, 1);
  const [ack] = result.acknowledgements;
  assert.equal(ack.operationId, operation.operationId);
  assert.equal(ack.entityId, operation.entityId);
  assert.ok(Number.isSafeInteger(ack.revision) && ack.revision > (operation.baseRevision ?? 0));
  return ack.revision;
}

function assertOrderAck(result, operationId, base) {
  const { page, write } = result.taskOrder;
  assert.ok(Number.isSafeInteger(page.revision) && page.revision > base);
  assert.equal(page.initialized, true);
  assert.deepEqual(write, { kind: "ack", operationId, acceptedRevision: page.revision });
  assert.deepEqual(result.acknowledgements, [], "order writes have their own receipt namespace");
  return page;
}

async function seed(sync, ids, options = {}) {
  for (let index = 0; index < ids.length; index += 500) {
    const chunk = ids.slice(index, index + 500);
    const result = await sync({ ...options, order: false, operations: chunk.map((id) => upsert(id)) });
    assert.deepEqual(result.acknowledgements.map((ack) => ack.entityId), chunk);
  }
}

async function readOrder(sync, first, options = {}) {
  const { revision, initialized } = first;
  const ids = [...first.ids];
  let nextOffset = first.nextOffset;
  for (let pageNumber = 1; nextOffset !== null && pageNumber <= 3; pageNumber++) {
    assert.equal(nextOffset, pageNumber * ORDER_PAGE);
    assert.equal(ids.length, nextOffset, "a continuation follows a full page");
    const response = await sync({ ...options, read: { revision, offset: nextOffset } });
    const page = response.taskOrder.page;
    assert.equal(page.revision, revision);
    assert.equal(page.initialized, initialized);
    ids.push(...page.ids);
    nextOffset = page.nextOffset;
  }
  assert.equal(nextOffset, null, "the bounded fixture must exhaust all order pages");
  assert.equal(new Set(ids).size, ids.length, "every live ID appears only once across the entire series");
  return ids;
}

function assertTask(result, id, expected) {
  const matches = result.changes.filter((item) => item.entity === "task" && item.entityId === id);
  assert.equal(matches.length, 1, `${id} is present exactly once`);
  assert.deepEqual(matches[0], { entity: "task", entityId: id, ...expected });
}

test("verified order negotiation preserves old-client membership, subset slots and Undo lifetime", async (t) => {
  const { pool, service, clock } = await createSyncPostgresFixture(t, { at: AT });
  const { createPostgresPushServiceForTest } = require("../../push/service.cjs");
  await createPostgresPushServiceForTest({
    pool, clock: () => clock.now().getTime(), sendPush: async () => assert.fail("this fixture never sends push"),
  }).migrate();
  const sync = syncClient(service);
  const ids = ["a", "b", "c", "d", "e"];
  await seed(sync, ids);
  const v1 = await sync({ deviceId: "old-device", order: false });
  assert.deepEqual(v1.changes.map((entry) => entry.entityId), ids);
  const start = (await sync()).taskOrder.page;
  assert.equal(start.initialized, false);
  assert.deepEqual([...start.ids].sort(), ids);

  const init = { operationId: "initial-order", expectedRevision: start.revision, idsInOrder: ids };
  await sync({ order: false, write: init, status: 400, code: "UNKNOWN_FIELD" });
  await sync({ verified: false, write: init, status: 403, code: "ACTOR_MISMATCH" });
  await sync({ uid: BOB, expectedUid: ALICE, write: init, status: 403, code: "ACTOR_MISMATCH" });
  assert.deepEqual((await sync()).taskOrder.page, start, "rejected requests cannot initialize the order");
  const initialized = assertOrderAck(await sync({ write: init }), init.operationId, start.revision);
  assert.deepEqual(initialized.ids, ids);

  const subset = { operationId: "move-visible-slots", expectedRevision: initialized.revision, idsInOrder: ["d", "b"] };
  const subsetPage = assertOrderAck(await sync({ write: subset }), subset.operationId, initialized.revision);
  assert.deepEqual(subsetPage.ids, ["a", "d", "c", "b", "e"], "only the slots formerly occupied by b and d move");
  const peer = await sync({ deviceId: "device-b", lifetime: true });
  assert.deepEqual(peer.taskOrder.page, subsetPage);
  const d = v1.changes.find((entry) => entry.entityId === "d");
  assertTask(peer, "d", { revision: d.revision, deleted: false, payload: d.payload, firstLiveRevision: d.revision });
  const lifetimeOnly = await sync({ lifetime: true, order: false });
  assert.deepEqual(lifetimeOnly.changes, peer.changes, "order and lifetime can be negotiated independently");
  const orderOnly = await sync();
  assert.deepEqual(orderOnly.changes, v1.changes, "order-only writes leave unnegotiated task records byte-for-byte equivalent");

  const removed = deletion("d", d.revision);
  const deletedRevision = ackEntity(await sync({ order: false, deviceId: "old-device", operations: [removed] }), removed);
  const afterDelete = await sync({ deviceId: "device-b", cursor: peer.cursor, lifetime: true });
  assertTask(afterDelete, "d", { revision: deletedRevision, deleted: true });
  assert.deepEqual(afterDelete.taskOrder.page.ids, ["a", "c", "b", "e"]);

  const fresh = upsert("new-task");
  const created = await sync({ order: false, deviceId: "old-device", operations: [fresh] });
  ackEntity(created, fresh);
  const withNew = await sync({ deviceId: "device-b", cursor: afterDelete.cursor });
  assert.deepEqual(withNew.taskOrder.page.ids, ["new-task", "a", "c", "b", "e"]);
  const movedNeighbor = { operationId: "move-while-deleted", expectedRevision: withNew.taskOrder.page.revision, idsInOrder: ["e", "c"] };
  assert.deepEqual((await sync({ write: movedNeighbor })).taskOrder.page.ids, ["new-task", "a", "e", "b", "c"]);

  const staleUndo = upsert("d", { operationId: "stale-undo", baseRevision: d.revision, title: "invalid" });
  const rejection = await sync({ order: false, operations: [staleUndo], status: 409 });
  assert.equal(rejection.conflicts.length, 1);
  assert.deepEqual(rejection.conflicts[0].serverRecord, { entity: "task", entityId: "d", revision: deletedRevision, deleted: true });
  assert.deepEqual((await sync()).taskOrder.page.ids, ["new-task", "a", "e", "b", "c"]);

  const undo = upsert("d", { operationId: "valid-undo", baseRevision: deletedRevision, title: "Restored d" });
  const undoAck = await sync({ order: false, deviceId: "old-device", operations: [undo] });
  const restoredRevision = ackEntity(undoAck, undo);
  const restored = await sync({ deviceId: "device-b", cursor: withNew.cursor });
  assertTask(restored, "d", { revision: restoredRevision, deleted: false, payload: undo.payload });
  assert.deepEqual(restored.taskOrder.page.ids, ["new-task", "a", "e", "b", "d", "c"], "Undo inserts before its surviving successor in the current order");
  const retriedUndo = await sync({ order: false, deviceId: "old-device", operations: [undo] });
  assert.deepEqual(retriedUndo.acknowledgements, undoAck.acknowledgements);
  assert.deepEqual((await sync()).taskOrder.page, restored.taskOrder.page);

  clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
  assert.ok((await service.purge()).changes > 0);
  const reboot = await sync({ deviceId: "fresh-device", lifetime: true });
  assertTask(reboot, "d", { revision: restoredRevision, deleted: false, payload: undo.payload, firstLiveRevision: restoredRevision });
  assert.deepEqual(reboot.taskOrder.page, restored.taskOrder.page, "history purge leaves the current order and lifetime intact");
});

test("legacy v1 Unicode delete and Undo preserve the persisted task order", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const persistedId = "legacy-\uFFFD-task";
  const legacyId = "legacy-\uD800-task";
  const original = ["left", persistedId, "right"];
  await seed(sync, original);

  const peer = await sync({ deviceId: "device-b" });
  const task = peer.changes.find((entry) => entry.entity === "task" && entry.entityId === persistedId);
  assert.ok(task && !task.deleted, "the peer starts with the live task under its persisted ID");
  const init = { operationId: "initial-order", expectedRevision: peer.taskOrder.page.revision, idsInOrder: original };
  const initialized = assertOrderAck(await sync({ write: init }), init.operationId, init.expectedRevision);
  assert.deepEqual(await readOrder(sync, initialized), original);

  // The v1 delete has no JSON payload and still resolves this legacy spelling to the existing row.
  const removed = { ...deletion(legacyId, task.revision), operationId: "legacy-delete" };
  const deletedRevision = ackEntity(await sync({ order: false, deviceId: "old-device", operations: [removed] }), removed);
  const afterDelete = await sync({ deviceId: "device-b", cursor: peer.cursor });
  assertTask(afterDelete, persistedId, { revision: deletedRevision, deleted: true });
  assert.deepEqual(await readOrder(sync, afterDelete.taskOrder.page), ["left", "right"]);

  const undo = upsert(persistedId, { operationId: "legacy-undo", baseRevision: deletedRevision, title: "Restored task" });
  const restoredRevision = ackEntity(await sync({ order: false, deviceId: "old-device", operations: [undo] }), undo);
  const restored = await sync({ deviceId: "device-b", cursor: afterDelete.cursor });
  assertTask(restored, persistedId, { revision: restoredRevision, deleted: false, payload: undo.payload });
  assert.deepEqual(await readOrder(sync, restored.taskOrder.page), original);
});

test("legacy v1 batches preserve task order for a task deleted and restored together", async (t) => {
  const { pool, service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const persistedId = "legacy-\uFFFD-task";
  const legacyId = "legacy-\uD800-task";
  const restorableId = "previously-deleted";
  const original = ["left", persistedId, "right"];
  const fullOrder = ["left", persistedId, restorableId, "right"];
  await seed(sync, fullOrder);

  const seeded = await sync({ deviceId: "device-b" });
  const task = seeded.changes.find((entry) => entry.entityId === persistedId);
  const restorable = seeded.changes.find((entry) => entry.entityId === restorableId);
  assert.ok(task && !task.deleted);
  assert.ok(restorable && !restorable.deleted);
  const init = { operationId: "initial-order", expectedRevision: seeded.taskOrder.page.revision, idsInOrder: fullOrder };
  const initialized = assertOrderAck(await sync({ write: init }), init.operationId, init.expectedRevision);
  assert.deepEqual(await readOrder(sync, initialized), fullOrder);

  const priorDelete = deletion(restorableId, restorable.revision);
  const priorDeleteRevision = ackEntity(await sync({ order: false, operations: [priorDelete] }), priorDelete);
  const before = await sync({ deviceId: "device-b" });
  assertTask(before, restorableId, { revision: priorDeleteRevision, deleted: true });
  assert.deepEqual(await readOrder(sync, before.taskOrder.page), original);
  const placementQuery = "SELECT placement FROM timetag_sync_task_order WHERE uid = $1";
  const placementBefore = await pool.query(placementQuery, [ALICE]);
  assert.equal(placementBefore.rowCount, 1);

  // The legacy delete spelling resolves to the same stored task as the v1 upsert.
  const remove = { ...deletion(legacyId, task.revision), operationId: "batch-delete" };
  const restore = upsert(persistedId, { operationId: "batch-restore", baseRevision: task.revision + 1, title: "Restored together" });
  const batch = await sync({ order: false, deviceId: "old-device", operations: [remove, restore] });
  const restoredRevision = task.revision + 2;
  assert.deepEqual(batch.acknowledgements, [
    { operationId: remove.operationId, entityId: legacyId, revision: task.revision + 1 },
    { operationId: restore.operationId, entityId: persistedId, revision: restoredRevision },
  ]);
  const peer = await sync({ deviceId: "device-b" });
  assertTask(peer, persistedId, { revision: restoredRevision, deleted: false, payload: restore.payload });
  assert.deepEqual(await readOrder(sync, peer.taskOrder.page), original, "the task keeps its original slot after the batch");
  assert.deepEqual(peer.taskOrder.page, before.taskOrder.page, "the same membership retains the order revision");
  assert.deepEqual((await pool.query(placementQuery, [ALICE])).rows, placementBefore.rows, "the batch leaves deletion placement unchanged");

  const removeAgain = { ...deletion(legacyId, restoredRevision), operationId: "mixed-delete" };
  const restoreAgain = upsert(persistedId, { operationId: "mixed-restore", baseRevision: restoredRevision + 1, title: "Restored in mixed batch" });
  const undoPrior = upsert(restorableId, { operationId: "undo-prior-delete", baseRevision: priorDeleteRevision, title: "Restored separately deleted task" });
  const mixedBatch = await sync({ order: false, deviceId: "old-device", operations: [removeAgain, undoPrior, restoreAgain] });
  assert.deepEqual(mixedBatch.acknowledgements, [
    { operationId: removeAgain.operationId, entityId: legacyId, revision: restoredRevision + 1 },
    { operationId: undoPrior.operationId, entityId: restorableId, revision: priorDeleteRevision + 1 },
    { operationId: restoreAgain.operationId, entityId: persistedId, revision: restoredRevision + 2 },
  ]);
  const mixedPeer = await sync({ deviceId: "device-b" });
  assertTask(mixedPeer, restorableId, { revision: priorDeleteRevision + 1, deleted: false, payload: undoPrior.payload });
  assert.deepEqual(await readOrder(sync, mixedPeer.taskOrder.page), fullOrder, "the separately deleted task still returns to its original slot");
});

test("existing and fresh devices converge over pinned order pages and entity bootstrap catch-up", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const ids = Array.from({ length: 1001 }, (_, index) => `task-${String(index).padStart(4, "0")}`);
  await seed(sync, ids);
  const previouslyConnected = await sync({ deviceId: "device-b" });
  const before = await readOrder(sync, previouslyConnected.taskOrder.page, { deviceId: "device-b" });
  assert.deepEqual([...before].sort(), ids);
  const peerSnapshotTail = await sync({ deviceId: "device-b", cursor: previouslyConnected.cursor });
  assert.equal(peerSnapshotTail.changes.length, 1);
  const peerCheckpoint = await sync({ deviceId: "device-b", cursor: peerSnapshotTail.cursor });
  assert.deepEqual(peerCheckpoint.changes, []);

  const subset = { operationId: "cross-page-move", expectedRevision: previouslyConnected.taskOrder.page.revision, idsInOrder: [before[1000], before[500], before[0]] };
  const edited = assertOrderAck(await sync({ write: subset }), subset.operationId, subset.expectedRevision);
  const expected = [...before];
  [expected[0], expected[1000]] = [expected[1000], expected[0]];
  const first = await sync({ deviceId: "device-c" });
  assert.deepEqual(first.taskOrder.page, edited);
  assert.equal(first.changes.length, 1000);

  // The server must replay an edit to an entity the bootstrap has already passed.
  const alreadyRead = first.changes[0];
  assert.equal(alreadyRead.entityId, ids[0]);
  const update = upsert(alreadyRead.entityId, { operationId: "edit-during-bootstrap", baseRevision: alreadyRead.revision, title: "Edited between pages" });
  const updatedRevision = ackEntity(await sync({ operations: [update] }), update);
  const second = await sync({ deviceId: "device-c", cursor: first.cursor });
  assert.notEqual(second.cursor, first.cursor);
  assert.deepEqual([...first.changes, ...second.changes].map((entry) => entry.entityId), ids);
  const catchUp = await sync({ deviceId: "device-c", cursor: second.cursor });
  assert.deepEqual(catchUp.changes.map((entry) => entry.entityId), [alreadyRead.entityId]);
  assertTask(catchUp, alreadyRead.entityId, { revision: updatedRevision, deleted: false, payload: update.payload });
  const current = await sync({ deviceId: "device-c", cursor: catchUp.cursor });
  assert.deepEqual(current.changes, []);
  const existing = await sync({ deviceId: "device-b", cursor: peerCheckpoint.cursor });
  for (const [deviceId, response] of [["device-b", existing], ["device-c", current], ["device-c", await sync({ deviceId: "device-c" })]]) {
    assert.deepEqual(await readOrder(sync, response.taskOrder.page, { deviceId }), expected);
  }

  const next = { operationId: "invalidate-pinned-series", expectedRevision: current.taskOrder.page.revision, idsInOrder: [expected[501], expected[0]] };
  const latest = assertOrderAck(await sync({ write: next }), next.operationId, next.expectedRevision);
  const drift = await sync({ deviceId: "device-c", read: { revision: current.taskOrder.page.revision, offset: ORDER_PAGE } });
  assert.deepEqual(drift.taskOrder.page, latest, "revision drift restarts at page zero, never combines two revisions");
  [expected[0], expected[501]] = [expected[501], expected[0]];
  assert.deepEqual(await readOrder(sync, drift.taskOrder.page, { deviceId: "device-c" }), expected);
});

test("two PostgreSQL connections race the first order CAS and replay only their own accepted intent", async (t) => {
  const { pool, service, clock } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const ids = ["a", "b", "c"];
  await seed(sync, ids);
  await seed(sync, [...ids, "bob-only"], { uid: BOB });
  const devices = ["device-a", "device-b"];
  const starts = await Promise.all(devices.map((deviceId) => sync({ deviceId })));
  const start = starts[0].taskOrder.page;
  assert.equal(start.initialized, false);
  assert.deepEqual(starts[1].taskOrder.page, start);
  const commands = [
    { operationId: "first-order-a", expectedRevision: start.revision, idsInOrder: ["b", "a", "c"] },
    { operationId: "first-order-b", expectedRevision: start.revision, idsInOrder: ["a", "c", "b"] },
  ];

  // Retain both physical connections and let both transactions begin before
  // entering the account CAS. A queue on a single connection cannot pass.
  const clients = [];
  const started = new Set();
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const timeout = setTimeout(unblock, 5000);
  let results;
  try {
    clients.push(await pool.connect());
    clients.push(await pool.connect());
    const pids = await Promise.all(clients.map(async (client) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
    assert.notEqual(pids[0], pids[1]);
    const racers = clients.map((client, index) => syncClient(createSyncService({
      now: () => clock.now().getTime(),
      pool: { async connect() { return {
        async query(sql, ...args) {
          const result = await client.query(sql, ...args);
          if (sql === "BEGIN") {
            started.add(pids[index]);
            if (started.size === 2) unblock();
            await gate;
            assert.equal(started.size, 2, "both independent transactions must reach the race gate");
          }
          return result;
        },
        release() {},
      }; } },
    })));
    const raced = await Promise.allSettled(racers.map((race, index) => race({ deviceId: devices[index], write: commands[index] })));
    results = raced.map((entry) => {
      if (entry.status === "rejected") throw entry.reason;
      return entry.value;
    });
    assert.equal(started.size, 2);
  } finally {
    clearTimeout(timeout);
    for (const client of clients) client.release();
  }

  assert.deepEqual(results.map((result) => result.taskOrder.write.kind).sort(), ["ack", "stale"]);
  const winner = results.findIndex((result) => result.taskOrder.write.kind === "ack");
  const loser = 1 - winner;
  const saved = assertOrderAck(results[winner], commands[winner].operationId, start.revision);
  assert.deepEqual(saved.ids, commands[winner].idsInOrder);
  assert.deepEqual(results[loser].taskOrder.write, { kind: "stale", operationId: commands[loser].operationId });
  assert.deepEqual(results[loser].taskOrder.page, saved);

  const chosen = { ...commands[loser], operationId: "new-revision-choice", expectedRevision: saved.revision };
  const later = assertOrderAck(await sync({ deviceId: devices[loser], write: chosen }), chosen.operationId, saved.revision);
  assert.deepEqual(later.ids, chosen.idsInOrder);
  const replay = await sync({ deviceId: devices[winner], write: commands[winner] });
  assert.deepEqual(replay.taskOrder.write, results[winner].taskOrder.write, "a lost ACK replays the original revision");
  assert.deepEqual(replay.taskOrder.page, later, "historical ACK does not replace the current page");
  await sync({ deviceId: devices[winner], write: { ...commands[winner], idsInOrder: chosen.idsInOrder }, status: 409, code: "CONFLICT" });
  const foreignDeviceReplay = await sync({ deviceId: "never-sent-that-write", write: commands[winner] });
  assert.deepEqual(foreignDeviceReplay.taskOrder.write, { kind: "stale", operationId: commands[winner].operationId });
  assert.deepEqual(foreignDeviceReplay.taskOrder.page, later);

  const bobStart = (await sync({ uid: BOB })).taskOrder.page;
  assert.equal(bobStart.initialized, false);
  assert.deepEqual([...bobStart.ids].sort(), ["a", "b", "bob-only", "c"]);
  const bobWrite = { ...commands[winner], expectedRevision: bobStart.revision, idsInOrder: ["bob-only", "b", "c", "a"] };
  const bob = assertOrderAck(await sync({ uid: BOB, deviceId: devices[winner], write: bobWrite }), bobWrite.operationId, bobStart.revision);
  assert.deepEqual(bob.ids, bobWrite.idsInOrder);
  const alice = await sync({ deviceId: "device-c" });
  assert.deepEqual(alice.taskOrder.page, later);
  assert.deepEqual(alice.changes.map((entry) => entry.entityId), ids, "order receipt replay creates no task and discloses no foreign IDs");
});

test("malformed orders and foreign or deleted IDs leave the last accepted order and membership intact", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  await seed(sync, ["a", "b", "deleted"]);
  await seed(sync, ["foreign"], { uid: BOB });
  const start = await sync();
  const doomed = start.changes.find((entry) => entry.entityId === "deleted");
  const removed = deletion(doomed.entityId, doomed.revision);
  const deleted = await sync({ operations: [removed] });
  const tombstoneRevision = ackEntity(deleted, removed);
  const init = { operationId: "initial-order", expectedRevision: deleted.taskOrder.page.revision, idsInOrder: ["a", "b"] };
  const saved = assertOrderAck(await sync({ write: init }), init.operationId, init.expectedRevision);
  const write = { operationId: "rejected-then-corrected", expectedRevision: saved.revision, idsInOrder: ["b", "a"] };
  await sync({ write: { ...write, idsInOrder: ["b", "b"] }, status: 400, code: "INVALID_FIELD" });
  await sync({ write: { ...write, idsInOrder: Array.from({ length: 501 }, (_, index) => `over-limit-${index}`) }, status: 400, code: "INVALID_FIELD" });
  await sync({ write, operations: [upsert("must-not-be-created")], status: 400, code: "INVALID_FIELD" });
  await sync({ write, operations: [upsert("must-not-transfer")], transferId: "must-not-transfer", status: 400, code: "INVALID_FIELD" });
  await sync({ read: { offset: ORDER_PAGE }, status: 400, code: "INVALID_FIELD" });
  await sync({ read: { offset: 1, revision: saved.revision }, status: 400, code: "INVALID_FIELD" });
  for (const id of ["foreign", "deleted"]) {
    const result = await sync({ write: { ...write, idsInOrder: ["a", id] }, status: 400, code: "INVALID_FIELD" });
    assert.equal(Object.hasOwn(result, "taskOrder"), false);
  }
  const read = await sync({ deviceId: "device-c" });
  assert.deepEqual(read.taskOrder.page, saved);
  assert.deepEqual(read.changes.map((entry) => entry.entityId), ["a", "b", "deleted"]);
  assertTask(read, "deleted", { revision: tombstoneRevision, deleted: true });
  const corrected = assertOrderAck(await sync({ write }), write.operationId, saved.revision);
  assert.deepEqual(corrected.ids, ["b", "a"], "a rejected command leaves no receipt that prevents a valid write");
});

test("multipart recovery has no partial publication, rolls back a real database fault and replays after commit", async (t) => {
  const { pool, service, clock } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const ids = Array.from({ length: 502 }, (_, index) => `recovery-${String(index).padStart(4, "0")}`);
  await seed(sync, ids);
  const before = (await sync()).taskOrder.page;
  const original = await readOrder(sync, before);
  assert.deepEqual([...original].sort(), ids);
  const expected = [...original].reverse();
  const command = { operationId: "apply-previous-order", expectedRevision: before.revision, parts: 2 };
  const first = { ...command, part: 0, idsInOrder: expected.slice(0, ORDER_PAGE) };
  const last = { ...command, part: 1, idsInOrder: expected.slice(ORDER_PAGE) };
  await sync({ write: last, status: 409, code: "CONFLICT" });
  const staged = { kind: "staged", operationId: command.operationId, part: 0 };
  for (const result of [await sync({ write: first }), await sync({ write: first })]) {
    assert.deepEqual(result.taskOrder.write, staged);
    assert.deepEqual(result.taskOrder.page, before);
  }
  await sync({ write: { ...first, idsInOrder: [...first.idsInOrder].reverse() }, status: 409, code: "CONFLICT" });
  await sync({ deviceId: "device-b", write: last, status: 409, code: "CONFLICT" });
  const peer = (await sync({ deviceId: "device-b" })).taskOrder.page;
  assert.deepEqual(peer, before);
  assert.deepEqual(await readOrder(sync, peer, { deviceId: "device-b" }), original);

  // Cancel only the final request at the transaction boundary. The SQL fault
  // aborts a real PostgreSQL transaction after the service prepared its write.
  let commitFault;
  const faultedSync = syncClient(createSyncService({
    now: () => clock.now().getTime(),
    pool: { async connect() {
      const client = await pool.connect();
      return {
        async query(sql, ...args) {
          if (sql !== "COMMIT") return client.query(sql, ...args);
          try { await client.query("SELECT 1 / 0"); }
          catch (error) { commitFault = error.code; throw error; }
        },
        release: () => client.release(),
      };
    } },
  }));
  await faultedSync({ write: last, status: 503, code: "UNAVAILABLE" });
  assert.equal(commitFault, "22012", "the fault reached the database at the final transaction boundary");
  assert.deepEqual((await sync()).taskOrder.page, before);
  assert.deepEqual(await readOrder(sync, before), original, "the failed final chunk published no order slot");
  assert.deepEqual((await sync({ write: first })).taskOrder.write, staged, "retry from zero recognizes the retained stage");
  const completed = await sync({ write: last });
  const committed = assertOrderAck(completed, command.operationId, before.revision);
  assert.deepEqual(await readOrder(sync, committed), expected);
  assert.deepEqual((await sync({ write: first })).taskOrder.write, staged);
  assert.deepEqual((await sync({ write: last })).taskOrder, completed.taskOrder, "the final ACK is idempotent after commit");

  const staleCommand = { operationId: "another-previous-order", expectedRevision: committed.revision, parts: 2 };
  const staleFirst = { ...staleCommand, part: 0, idsInOrder: original.slice(0, ORDER_PAGE) };
  const staleLast = { ...staleCommand, part: 1, idsInOrder: original.slice(ORDER_PAGE) };
  assert.deepEqual((await sync({ write: staleFirst })).taskOrder.write, { kind: "staged", operationId: staleCommand.operationId, part: 0 });
  const legacyCreate = upsert("inserted-while-staged");
  ackEntity(await sync({ order: false, operations: [legacyCreate] }), legacyCreate);
  const stale = await sync({ write: staleLast });
  assert.deepEqual(stale.taskOrder.write, { kind: "stale", operationId: staleCommand.operationId });
  assert.ok(stale.taskOrder.page.revision > committed.revision);
  assert.deepEqual(await readOrder(sync, stale.taskOrder.page), [legacyCreate.entityId, ...expected], "a stale recovery cannot overwrite a concurrent membership change");
});

test("negotiated order operation IDs preserve valid text in single and multipart receipt replay", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const ids = Array.from({ length: ORDER_PAGE + 1 }, (_, index) => "receipt-" + String(index).padStart(4, "0"));
  await seed(sync, ids);
  let current = (await sync()).taskOrder.page;
  const expected = await readOrder(sync, current);
  assert.deepEqual([...expected].sort(), ids);

  const singleReceipts = [];
  for (const operationId of ["  order/v1:part 1  ", "e\u0301\u{1F680}".repeat(40)]) {
    [expected[0], expected[1]] = [expected[1], expected[0]];
    const write = { operationId, expectedRevision: current.revision, idsInOrder: expected.slice(0, 2) };
    const result = await sync({ write });
    current = assertOrderAck(result, operationId, write.expectedRevision);
    assert.deepEqual(await readOrder(sync, current), expected);
    singleReceipts.push({ write, receipt: result.taskOrder.write });
  }

  const operationId = "restore-\u00e9-\u{1F680}";
  const reversed = [...expected].reverse();
  const multipart = { operationId, expectedRevision: current.revision, parts: 2 };
  const first = { ...multipart, part: 0, idsInOrder: reversed.slice(0, ORDER_PAGE) };
  const last = { ...multipart, part: 1, idsInOrder: reversed.slice(ORDER_PAGE) };
  const staged = await sync({ write: first });
  assert.deepEqual(staged.taskOrder.write, { kind: "staged", operationId, part: 0 });
  assert.deepEqual(staged.taskOrder.page, current);
  const completed = await sync({ write: last });
  const final = assertOrderAck(completed, operationId, multipart.expectedRevision);
  assert.deepEqual(await readOrder(sync, final), reversed);
  assert.deepEqual((await sync({ write: last })).taskOrder, completed.taskOrder);
  for (const { write, receipt } of singleReceipts) {
    assert.deepEqual((await sync({ write })).taskOrder, { version: 1, page: final, write: receipt });
  }
});

test("negotiated order operation IDs reject NUL and unpaired surrogates without writes", async (t) => {
  const { pool, service } = await createSyncPostgresFixture(t);
  const sync = syncClient(service);
  const ids = Array.from({ length: ORDER_PAGE + 1 }, (_, index) => "validation-" + String(index).padStart(4, "0"));
  await seed(sync, ids);
  const start = (await sync()).taskOrder.page;
  const before = await readOrder(sync, start);
  assert.deepEqual([...before].sort(), ids);
  const init = {
    operationId: "initial-order", expectedRevision: start.revision, idsInOrder: [before[1], before[0]],
  };
  const saved = assertOrderAck(await sync({ write: init }), init.operationId, start.revision);
  const expected = [before[1], before[0], ...before.slice(2)];
  assert.deepEqual(await readOrder(sync, saved), expected);

  const single = { expectedRevision: saved.revision, idsInOrder: expected.slice(0, 2).reverse() };
  const multipart = {
    expectedRevision: saved.revision, part: 0, parts: 2,
    idsInOrder: [...expected].reverse().slice(0, ORDER_PAGE),
  };
  const staged = await sync({ write: { ...multipart, operationId: "pending-order" } });
  assert.deepEqual(staged.taskOrder.write, { kind: "staged", operationId: "pending-order", part: 0 });
  assert.deepEqual(staged.taskOrder.page, saved);

  async function assertPersistedWrites() {
    const { rows: receipts } = await pool.query(
      "SELECT operation_id FROM timetag_sync_task_order_receipts WHERE uid = $1 ORDER BY operation_id", [ALICE],
    );
    const { rows: stages } = await pool.query(
      "SELECT operation_id FROM timetag_sync_task_order_stages WHERE uid = $1 ORDER BY operation_id", [ALICE],
    );
    assert.deepEqual(receipts, [{ operation_id: "initial-order" }]);
    assert.deepEqual(stages, [{ operation_id: "pending-order" }]);
  }
  await assertPersistedWrites();

  for (const operationId of ["nul-\u0000-value", "high-\uD800-value", "low-\uDC00-value"]) {
    for (const command of [single, multipart]) {
      const write = { ...command, operationId };
      const rejected = await sync({ write, status: 400 });
      assert.deepEqual(rejected, { code: "INVALID_FIELD", retryable: false });
      assert.deepEqual(await sync({ write, status: 400 }), rejected);
    }
  }
  const peer = (await sync({ deviceId: "device-b" })).taskOrder.page;
  assert.deepEqual(peer, saved);
  assert.deepEqual(await readOrder(sync, peer, { deviceId: "device-b" }), expected);
  await assertPersistedWrites();
});
