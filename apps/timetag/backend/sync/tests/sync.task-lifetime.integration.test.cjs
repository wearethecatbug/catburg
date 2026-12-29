"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createSyncPostgresFixture } = require("./postgres-fixture.cjs");

const ORIGIN = "https://timetag.example.test";
const AT = "2026-12-26T12:00:00.000Z";
const ALICE = "lifetime-alice";
const BOB = "lifetime-bob";
const TASK_ID = "same-task-id";

function task(title) {
  return {
    id: TASK_ID, title, workspace: "work", status: "active", timerMode: "duration",
    remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: AT,
    pausedTimerRemainderMs: 0, timerStatus: "paused",
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    createdAt: AT, updatedAt: AT,
  };
}

function recordedChange(body, entity, entityId) {
  const records = body.changes.filter((change) => change.entity === entity && change.entityId === entityId);
  assert.equal(records.length, 1, `${entity} ${entityId} must appear exactly once`);
  return records[0];
}

function assertOmitted(record, context) {
  assert.equal(Object.hasOwn(record, "firstLiveRevision"), false, context);
}

test("opted-in Sync bootstrap returns the first revision of the current PostgreSQL task lifetime", async (t) => {
  const { pool, service, clock } = await createSyncPostgresFixture(t, { at: AT });
  const { handleSyncRequest } = require("../http.cjs");
  const { createPostgresPushServiceForTest } = require("../../push/service.cjs");
  const push = createPostgresPushServiceForTest({
    pool,
    clock: () => clock.now().getTime(),
    sendPush: async () => assert.fail("the Sync test must never send a push"),
  });
  await push.migrate();

  async function sync(uid, requestId, { deviceId = "writer", cursor = null, operations = [], optedIn = false } = {}) {
    const request = new Request(`${ORIGIN}/api/account/sync`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        host: new URL(ORIGIN).host,
        "Content-Type": "application/json",
        "X-TimeTag-Account": encodeURIComponent(uid),
        ...(optedIn ? { "X-TimeTag-Task-Lifetime": "1" } : {}),
      },
      body: JSON.stringify({ protocolVersion: 1, expectedUid: uid, deviceId, requestId, cursor, operations }),
    });
    const response = await handleSyncRequest(request, {
      service,
      requireVerifiedAccount: () => ({ uid, accountId: uid, verified: true }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, `${requestId} returned ${JSON.stringify(body)}`);
    assert.equal(body.protocolVersion, 1);
    assert.equal(typeof body.cursor, "string");
    return body;
  }

  async function mutate(uid, operationId, { entity = "task", entityId = TASK_ID, baseRevision = null, payload }) {
    const kind = payload === undefined ? "delete" : "upsert";
    const body = await sync(uid, `request-${operationId}`, {
      operations: [{ operationId, entity, entityId, kind, baseRevision, occurredAt: AT, payload }],
    });
    assert.equal(body.acknowledgements.length, 1, `${operationId} must be acknowledged`);
    const [ack] = body.acknowledgements;
    assert.equal(ack.operationId, operationId);
    assert.equal(ack.entityId, entityId);
    assert.ok(Number.isSafeInteger(ack.revision) && ack.revision > 0);
    return ack.revision;
  }

  const created = await mutate(ALICE, "alice-create", { payload: task("Original") });
  const edited = await mutate(ALICE, "alice-edit", { baseRevision: created, payload: task("Original edited") });
  const beforeDelete = await sync(ALICE, "alice-before-delete", { optedIn: true });
  const original = recordedChange(beforeDelete, "task", TASK_ID);
  assert.equal(original.deleted, false);
  assert.equal(original.revision, edited);
  assert.ok(edited > created);
  assert.equal(original.firstLiveRevision, created, "an ordinary edit keeps the creation revision as the lower bound");

  const deleted = await mutate(ALICE, "alice-delete", { baseRevision: edited });
  const deletion = await sync(ALICE, "alice-incremental-delete", { optedIn: true, cursor: beforeDelete.cursor });
  const tombstone = recordedChange(deletion, "task", TASK_ID);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.revision, deleted);
  assertOmitted(tombstone, "negotiated responses omit lifetime metadata on tombstones");

  const restored = await mutate(ALICE, "alice-restore", { baseRevision: deleted, payload: task("Restored") });
  const editedAfterRestore = await mutate(ALICE, "alice-edit-restored", {
    baseRevision: restored, payload: task("Restored edited"),
  });
  const incremental = await sync(ALICE, "alice-incremental-restore", { optedIn: true, cursor: deletion.cursor });
  const incrementalTask = incremental.changes.find((change) =>
    change.entity === "task" && change.entityId === TASK_ID && change.revision === editedAfterRestore);
  assert.equal(incrementalTask?.deleted, false, "the incremental response must contain the current live edit");
  assertOmitted(incrementalTask, "negotiated incremental changes omit bootstrap metadata");

  const bobCreated = await mutate(BOB, "bob-create", { payload: task("Bob's task") });
  const workspace = { id: TASK_ID, label: "Independent workspace" };
  const workspaceRevision = await mutate(ALICE, "alice-workspace", { entity: "workspace", payload: workspace });
  clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
  assert.ok((await service.purge()).changes > 0, "the fixture must expire Sync history before the clean bootstrap");

  const bootstrap = await sync(ALICE, "alice-clean-bootstrap", { deviceId: "fresh-device", optedIn: true });
  const current = recordedChange(bootstrap, "task", TASK_ID);
  assert.equal(current.deleted, false);
  assert.equal(current.revision, editedAfterRestore);
  assert.equal(current.payload.title, "Restored edited");
  assert.ok(created < restored && restored < editedAfterRestore);
  assert.equal(current.firstLiveRevision, restored, "a clean bootstrap must fence off the original lifetime after restore and edit");

  const otherEntity = recordedChange(bootstrap, "workspace", workspace.id);
  assert.equal(otherEntity.revision, workspaceRevision);
  assert.deepEqual(otherEntity.payload, workspace);
  assertOmitted(otherEntity, "negotiated bootstrap omits lifetime metadata on live non-task entities");

  const plain = await sync(ALICE, "alice-v1-bootstrap", { deviceId: "v1-device" });
  const plainTask = recordedChange(plain, "task", TASK_ID);
  const expectedV1Task = { ...current };
  delete expectedV1Task.firstLiveRevision;
  assert.deepEqual(plainTask, expectedV1Task, "the unnegotiated v1 task record keeps its existing wire shape");

  const bob = await sync(BOB, "bob-bootstrap", { deviceId: "fresh-device", optedIn: true });
  assert.equal(bob.changes.length, 1, "Alice's workspace and task history are outside Bob's snapshot");
  const bobTask = recordedChange(bob, "task", TASK_ID);
  assert.equal(bobTask.payload.title, "Bob's task");
  assert.notEqual(bobCreated, restored, "the account lifetimes must have distinguishable lower bounds");
  assert.equal(bobTask.firstLiveRevision, bobCreated, "the same task ID in another UID has its own lifetime");
});
