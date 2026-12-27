"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createSyncPostgresFixture } = require("./postgres-fixture.cjs");

const AT = "2026-12-26T12:00:00.000Z";
const actor = (uid) => ({ uid, accountId: uid, verified: true });
const clone = (value) => structuredClone(value);

function task(id, title = "Independent sync assertion") {
  return {
    id, title, workspace: "work", status: "active", timerMode: "duration",
    remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: AT,
    pausedTimerRemainderMs: 0, timerStatus: "paused",
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    createdAt: AT, updatedAt: AT,
  };
}

function request({ uid, deviceId = "device-a", requestId, cursor = null, transferId, operations = [] }) {
  return { protocolVersion: 1, requestId, expectedUid: uid, deviceId, cursor, ...(transferId ? { transferId } : {}), operations };
}

function upsert({ operationId, id, baseRevision = null, title, occurredAt = AT }) {
  return { operationId, entity: "task", kind: "upsert", entityId: id, baseRevision, occurredAt, payload: task(id, title) };
}

function deletion({ operationId, id, baseRevision }) {
  return { operationId, entity: "task", kind: "delete", entityId: id, baseRevision, occurredAt: AT };
}

function todo(id) { return { id, title: "Independent todo", createdAt: AT, updatedAt: AT, completedAt: null }; }
function workspace(id) { return { id, label: "Independent workspace" }; }
function reminder(id, taskId) {
  return { id, taskId, title: "Independent reminder", enabled: true, kind: "scheduled", state: "active", schedule: { cadence: "once", localDate: "2026-12-27", localTime: "09:00", timeZone: "UTC", nextOccurrenceAt: "2026-12-27T09:00:00.000Z" } };
}
function entityUpsert({ operationId, entity, id, payload, baseRevision = null }) {
  return { operationId, entity, kind: "upsert", entityId: id, baseRevision, occurredAt: AT, payload };
}

function assertedResponse(result, expectedStatus) {
  assert.equal(result.status, expectedStatus);
  assert.equal(result.body.protocolVersion, 1);
  return result.body;
}

test("sync isolates two UIDs and device cursors while accepting only the verified actor UID", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const aliceRequest = request({ uid: "uid-alice", requestId: "alice-create", operations: [upsert({ operationId: "alice-op", id: "shared-id" })] });
  const created = assertedResponse(await service.sync(actor("uid-alice"), aliceRequest), 200);
  assert.equal(created.acknowledgements.length, 1);

  assertedResponse(await service.sync(actor("uid-alice"), request({ uid: "uid-alice", requestId: "alice-next", operations: [upsert({ operationId: "alice-next-op", id: "second-id" })] })), 200);
  const incremental = assertedResponse(await service.sync(actor("uid-alice"), request({ uid: "uid-alice", requestId: "alice-incremental", cursor: created.cursor })), 200);
  assert.deepEqual(incremental.changes.map((change) => change.entityId), ["second-id"], "an account cursor replays only later account changes");

  const bobRead = assertedResponse(await service.sync(actor("uid-bob"), request({ uid: "uid-bob", requestId: "bob-read" })), 200);
  assert.equal(bobRead.changes.length, 0, "another UID cannot read Alice changes through a null cursor");
  const foreignCursor = await service.sync(actor("uid-bob"), request({ uid: "uid-bob", requestId: "bob-replays-alice-cursor", cursor: created.cursor }));
  assert.equal(foreignCursor.status, 409);
  assert.equal(foreignCursor.body.code, "CURSOR_INVALID");

  const mismatch = await service.sync(actor("uid-bob"), { ...aliceRequest, requestId: "bob-forges-alice", expectedUid: "uid-alice" });
  assert.equal(mismatch.status, 403);
  assert.deepEqual(mismatch.body, { code: "ACTOR_MISMATCH", retryable: false });
});

test("sync rejects stale update, delete, and restore without silently replacing a tombstone", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-alice";
  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "create", operations: [upsert({ operationId: "create-op", id: "task-1" })] })), 200);
  const staleUpdate = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "stale-update", operations: [upsert({ operationId: "stale-update-op", id: "task-1", baseRevision: null, title: "must conflict" })] })), 409);
  assert.equal(staleUpdate.conflicts[0].serverRecord.revision, 1);
  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "delete", operations: [deletion({ operationId: "delete-op", id: "task-1", baseRevision: 1 })] })), 200);
  const staleRestore = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "stale-restore", operations: [upsert({ operationId: "restore-op", id: "task-1", baseRevision: 1 })] })), 409);
  assert.equal(staleRestore.conflicts[0].serverRecord.deleted, true);
  const restored = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "explicit-restore", operations: [upsert({ operationId: "restore-current-op", id: "task-1", baseRevision: 2 })] })), 200);
  assert.equal(restored.acknowledgements[0].revision, 3, "only an explicit current-revision restore may recreate the object");
});

test("sync transaction rolls back earlier operations when a later mutation conflicts", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-rollback";
  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "seed", operations: [upsert({ operationId: "seed-op", id: "occupied" })] })), 200);
  const result = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "atomic-conflict", transferId: "transfer-partial-must-not-commit", operations: [
    upsert({ operationId: "would-be-written", id: "must-not-survive" }),
    upsert({ operationId: "stale-second", id: "occupied", baseRevision: null }),
  ] })), 409);
  assert.equal(result.conflicts.length, 1);
  const read = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "read-after-rollback" })), 200);
  assert.equal(read.changes.some((change) => change.entityId === "must-not-survive"), false);
});

test("sync accepts all business object families but keeps reminder transport metadata outside its contract", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-business";
  const response = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "business-families", operations: [
    entityUpsert({ operationId: "todo-op", entity: "todo", id: "todo-1", payload: todo("todo-1") }),
    entityUpsert({ operationId: "workspace-op", entity: "workspace", id: "workspace-1", payload: workspace("workspace-1") }),
    upsert({ operationId: "task-op", id: "task-transport" }),
    entityUpsert({ operationId: "reminder-op", entity: "reminder", id: "reminder-1", payload: reminder("reminder-1", "task-transport") }),
  ] })), 200);
  assert.equal(response.acknowledgements.length, 4);
  const reminderChange = response.changes.find((change) => change.entity === "reminder");
  assert.deepEqual(reminderChange.payload, reminder("reminder-1", "task-transport"));
  assert.equal(JSON.stringify(response).match(/endpoint|vapid|subscription|delivery|lease/i), null, "sync response cannot expose or schedule push transport state");
});

test("sync serializes concurrent same-revision writes so exactly one revision becomes current", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-concurrent";
  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "seed-concurrency", operations: [upsert({ operationId: "seed-concurrency-op", id: "raced" })] })), 200);
  const left = request({ uid, deviceId: "device-left", requestId: "left-write", operations: [upsert({ operationId: "left-op", id: "raced", baseRevision: 1, title: "left" })] });
  const right = request({ uid, deviceId: "device-right", requestId: "right-write", operations: [upsert({ operationId: "right-op", id: "raced", baseRevision: 1, title: "right" })] });
  const results = await Promise.all([service.sync(actor(uid), left), service.sync(actor(uid), right)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const conflict = results.find((result) => result.status === 409);
  assert.equal(conflict.body.conflicts[0].serverRecord.revision, 2);
});

test("fresh bootstrap pages more than MAX_CHANGES live records without loss, including after retention purge", async (t) => {
  const { service, clock } = await createSyncPostgresFixture(t);
  const uid = "uid-page";
  const ids = Array.from({ length: 1001 }, (_, index) => `page-${String(index).padStart(4, "0")}`);
  for (let chunk = 0; chunk < 3; chunk += 1) {
    const chunkIds = ids.slice(chunk * 500, (chunk + 1) * 500);
    assertedResponse(await service.sync(actor(uid), request({
      uid, requestId: `page-seed-${chunk}`,
      operations: chunkIds.map((id) => upsert({ operationId: `seed-${id}`, id })),
    })), 200);
  }
  clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
  await service.purge();
  let cursor = null;
  let checkpoint = null;
  const seen = new Set();
  let pagesRead = 0;
  let updatedReadRecord = null;
  for (; pagesRead < 3; pagesRead += 1) {
    const page = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: `page-read-${seen.size}`, cursor })), 200);
    assert.notEqual(page.cursor, null, "every bootstrap page returns an opaque checkpoint");
    if (cursor !== null) assert.notEqual(page.cursor, cursor, "each bootstrap page advances its cursor");
    for (const change of page.changes) {
      assert.equal(seen.has(change.entityId), false, `bootstrap repeats ${change.entityId}`);
      seen.add(change.entityId);
    }
    if (pagesRead === 0) {
      assert.equal(page.changes.length, 1000, "the first bootstrap page fills MAX_CHANGES");
      updatedReadRecord = page.changes[0];
      assert.equal(updatedReadRecord.deleted, false, "the concurrent change targets a record already read from bootstrap");
      assertedResponse(await service.sync(actor(uid), request({
        uid,
        requestId: "page-update-already-read",
        operations: [upsert({
          operationId: "page-update-already-read-op",
          id: updatedReadRecord.entityId,
          baseRevision: updatedReadRecord.revision,
          title: "updated between bootstrap pages",
        })],
      })), 200);
    }
    cursor = page.cursor;
    if (page.changes.length < 1000) {
      checkpoint = cursor;
      pagesRead += 1;
      break;
    }
  }
  assert.equal(pagesRead, 2, "a 1001-record bootstrap terminates after its short second page");
  assert.notEqual(checkpoint, null, "the short bootstrap page leaves an incremental checkpoint");
  assert.deepEqual([...seen].sort(), ids, "fresh bootstrap retains every live object after history retention");
  assert.equal(seen.size, 1001, "bootstrap returns exactly the live snapshot, not the concurrent update");

  const deliveredUpdate = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "page-incremental-update", cursor: checkpoint })), 200);
  assert.deepEqual(deliveredUpdate.changes.map((change) => change.entityId), [updatedReadRecord.entityId], "the update made between bootstrap pages arrives exactly once after the snapshot");
  assert.equal(deliveredUpdate.changes[0].payload.title, "updated between bootstrap pages");
  const emptyIncremental = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "page-incremental-empty", cursor: deliveredUpdate.cursor })), 200);
  assert.equal(emptyIncremental.changes.length, 0, "the next incremental poll is empty after delivering the concurrent update");
  assert.equal(emptyIncremental.cursor, deliveredUpdate.cursor, "an empty incremental poll retains its checkpoint");
});

test("sync replays ordinary operation receipts only for the same fingerprint and rejects stale deletes", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-ordinary-replay";
  const original = request({ uid, requestId: "ordinary-create", operations: [upsert({ operationId: "ordinary-create-op", id: "ordinary-record" })] });
  const once = assertedResponse(await service.sync(actor(uid), original), 200);
  const replay = assertedResponse(await service.sync(actor(uid), { ...clone(original), requestId: "ordinary-create-replay" }), 200);
  assert.deepEqual(replay.acknowledgements, once.acknowledgements, "an ordinary operation ID replays without a transferId");
  const changedFingerprint = await service.sync(actor(uid), request({ uid, requestId: "ordinary-create-changed", operations: [upsert({ operationId: "ordinary-create-op", id: "ordinary-record", title: "changed fingerprint" })] }));
  assert.equal(changedFingerprint.status, 409);
  assert.equal(changedFingerprint.body.code, "CONFLICT");

  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "ordinary-current-update", operations: [upsert({ operationId: "ordinary-current-update-op", id: "ordinary-record", baseRevision: once.acknowledgements[0].revision, title: "current revision" })] })), 200);
  const staleDelete = await service.sync(actor(uid), request({ uid, requestId: "ordinary-stale-delete", operations: [deletion({ operationId: "ordinary-stale-delete-op", id: "ordinary-record", baseRevision: 1 })] }));
  assert.equal(staleDelete.status, 409);
  assert.equal(staleDelete.body.conflicts[0].serverRecord.revision, 2, "a stale delete cannot remove a newer ordinary operation");
});

test("sync preserves a received old offline create through a retention rebaseline without accepting an unreceived one", async (t) => {
  const { service, clock } = await createSyncPostgresFixture(t);
  const uid = "uid-retention-receipt";
  assertedResponse(await service.sync(actor(uid), request({
    uid,
    requestId: "old-history",
    operations: [upsert({ operationId: "old-history-op", id: "old-history" })],
  })), 200);

  clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
  const receivedBeforePurge = request({
    uid,
    requestId: "offline-before-first-purge",
    operations: [upsert({
      operationId: "lost-ack-offline-op",
      id: "offline-received-before-purge",
      occurredAt: AT,
    })],
  });
  const original = assertedResponse(await service.sync(actor(uid), receivedBeforePurge), 200);
  assert.equal(original.acknowledgements.length, 1, "the old offline write is accepted before any retention fence exists");

  const purged = await service.purge();
  assert.equal(purged.changes, 1, "only unrelated old history advances the retention fence");
  const rebaseline = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "fresh-baseline" })), 200);
  assert.equal(rebaseline.changes.some((change) => change.entityId === "offline-received-before-purge"), true);

  const replay = assertedResponse(await service.sync(actor(uid), {
    ...clone(receivedBeforePurge),
    requestId: "lost-ack-replay-after-baseline",
  }), 200);
  assert.deepEqual(replay.acknowledgements, original.acknowledgements, "a lost ACK replays its original receipt exactly once after rebaseline");

  const altered = await service.sync(actor(uid), request({
    uid,
    requestId: "lost-ack-altered-after-baseline",
    operations: [upsert({
      operationId: "lost-ack-offline-op",
      id: "offline-received-before-purge",
      title: "altered fingerprint",
      occurredAt: AT,
    })],
  }));
  assert.deepEqual(altered, { status: 409, body: { code: "CONFLICT", retryable: false } });

  const staleUnreceived = await service.sync(actor(uid), request({
    uid,
    requestId: "unreceived-old-offline-write",
    operations: [upsert({
      operationId: "never-received-before-purge-op",
      id: "unreceived-old-offline-write",
      occurredAt: AT,
    })],
  }));
  assert.deepEqual(staleUnreceived, { status: 409, body: { code: "RESYNC_REQUIRED", retryable: false } });
});

test("sync rejects duplicate null-base entity creates before any tentative server record or partial write", async (t) => {
  const { service } = await createSyncPostgresFixture(t);
  const uid = "uid-duplicate-null-create";
  const duplicateBatch = request({
    uid,
    requestId: "duplicate-null-base-creates",
    operations: [
      upsert({ operationId: "first-null-create-op", id: "same-entity", title: "first" }),
      upsert({ operationId: "second-null-create-op", id: "same-entity", title: "second" }),
    ],
  });

  const rejected = await service.sync(actor(uid), duplicateBatch);
  assert.deepEqual(rejected, { status: 409, body: { code: "CONFLICT", retryable: false } });

  const afterRejectedBatch = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "read-after-duplicate-preflight" })), 200);
  assert.equal(afterRejectedBatch.changes.some((change) => change.entityId === "same-entity"), false, "the rejected batch exposes neither a tentative conflict record nor a partial write");

  const independentCreate = assertedResponse(await service.sync(actor(uid), request({
    uid,
    requestId: "first-create-after-preflight",
    operations: [upsert({ operationId: "first-null-create-op", id: "same-entity", title: "first" })],
  })), 200);
  assert.deepEqual(independentCreate.acknowledgements, [{ operationId: "first-null-create-op", entityId: "same-entity", revision: 1 }]);
});

test("sync replay is idempotent, altered fingerprints conflict, and a 30-day purge demands resync without restoring deletes", async (t) => {
  const { service, clock } = await createSyncPostgresFixture(t);
  const uid = "uid-retention";
  const first = request({ uid, requestId: "replay-me", transferId: "guest-transfer", operations: [upsert({ operationId: "replay-op", id: "retained" })] });
  const once = assertedResponse(await service.sync(actor(uid), first), 200);
  const replay = assertedResponse(await service.sync(actor(uid), clone(first)), 200);
  assert.deepEqual(replay.acknowledgements, once.acknowledgements);
  const changed = await service.sync(actor(uid), { ...clone(first), operations: [upsert({ operationId: "replay-op", id: "retained", title: "different fingerprint" })] });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "CONFLICT");

  const deleted = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "remove", operations: [deletion({ operationId: "remove-op", id: "retained", baseRevision: 1 })] })), 200);
  const cursorBeforePurge = deleted.cursor;
  assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "live-object", operations: [upsert({ operationId: "live-op", id: "live-after-purge" })] })), 200);
  clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
  const firstPurge = await service.purge();
  assert.ok(firstPurge.changes > 0 || firstPurge.tombstones > 0, "retention purge reports its own work");
  assert.deepEqual(await service.purge(), { changes: 0, tombstones: 0 }, "scheduled retention purge is idempotent");
  const expired = await service.sync(actor(uid), request({ uid, requestId: "expired-cursor", cursor: cursorBeforePurge }));
  assert.equal(expired.status, 409);
  assert.deepEqual(expired.body, { code: "RESYNC_REQUIRED", retryable: false });
  const staleReplay = await service.sync(actor(uid), clone(first));
  assert.equal(staleReplay.status, 409, "a pre-retention create cannot replay as a new write after its delete was purged");
  assert.equal(staleReplay.body.code, "RESYNC_REQUIRED");
  const bootstrap = assertedResponse(await service.sync(actor(uid), request({ uid, requestId: "bootstrap-unsent", operations: [upsert({ operationId: "unsent-op", id: "unsent-after-resync", occurredAt: clock.now().toISOString() })] })), 200);
  assert.equal(bootstrap.acknowledgements[0].entityId, "unsent-after-resync", "a fresh post-bootstrap operation remains sendable");
  assert.equal(bootstrap.changes.some((change) => change.entityId === "retained" && change.deleted === false), false, "purge never auto-restores a deleted object");
  assert.equal(bootstrap.changes.some((change) => change.entityId === "retained"), false, "expired tombstones do not remain in the replay ledger");
  assert.equal(bootstrap.changes.some((change) => change.entityId === "live-after-purge" && change.deleted === false), true, "retention purge preserves live business data");
});
