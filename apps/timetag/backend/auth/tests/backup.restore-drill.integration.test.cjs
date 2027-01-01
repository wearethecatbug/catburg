"use strict";

// Independent backup oracle. It deliberately exercises the public backup seam
// against disposable PostgreSQL schemas rather than mocking encrypted artifacts.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createBackupService, TABLES } = require("../backup/index.cjs");
const { runOnce, runScheduler } = require("../backup/cli.cjs");
const { migrateAuth } = require("../postgres-store.cjs");
const { createSyncService } = require("../../sync/service.cjs");
const { createSyncPostgresFixture } = require("../../sync/tests/postgres-fixture.cjs");
const {
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
} = require("../../sync/tests/fixture-isolation.cjs");

const DAY = 24 * 60 * 60 * 1000;
const KEY = Buffer.alloc(32, 23);
const FIXTURE_NOW = Date.parse("2026-12-27T12:00:00.000Z");
const ORDER_UID = "uid-backup-order";
const ORDER_AT = "2026-12-26T12:00:00.000Z";

// Frozen projection from the original protected v1 format. Build the historical
// artifact independently of the current writer and its version/table constants.
const V1_COLUMNS = {
  timetag_sync_accounts: "uid,created_at",
  timetag_sync_devices: "uid,device_id,created_at,last_seen_at",
  timetag_sync_objects: "uid,entity,entity_id,revision,deleted,payload,updated_at",
  timetag_sync_changes: "change_id,uid,entity,entity_id,revision,deleted,payload,created_at",
  timetag_sync_retention: "uid,purged_through,purged_before,generation",
  timetag_sync_receipts: "uid,device_id,operation_id,fingerprint,entity_id,revision,created_at",
  timetag_sync_transfers: "uid,transfer_id,batch_fingerprint,created_at",
  timetag_auth_identities: "uid,email,email_verified,display_name,created_at,updated_at",
  timetag_auth_profiles: "uid,display_name,nickname,first_name,last_name,avatar_kind,avatar_id,revision,updated_at",
};

async function privateArtifactDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "timetag-backup-test-"));
  t.after(async () => { await fs.rm(directory, { recursive: true, force: true }); });
  return directory;
}

async function createEmptyRestoreTarget(t) {
  const { Pool } = require("pg");
  const config = requireDisposablePostgres();
  const schema = createFixtureSchemaName();
  const quoted = quoteFixtureSchema(schema);
  const admin = new Pool(config);
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${quoted}`);
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    await createSyncService({ pool }).migrate();
    await migrateAuth(pool);
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${quoted} CASCADE`);
      await admin.end();
    });
    return pool;
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${quoted} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
    throw error;
  }
}

async function seedRecoverableSource(pool) {
  await migrateAuth(pool);
  await pool.query(`
    INSERT INTO timetag_auth_identities(uid,email,email_verified,display_name,created_at,updated_at) VALUES
      ('uid-a','a@example.test',true,'Alice','2026-12-26T10:00:00Z','2026-12-26T10:00:00Z'),
      ('uid-b','b@example.test',true,'Bob','2026-12-26T10:00:00Z','2026-12-26T10:00:00Z');
    INSERT INTO timetag_auth_profiles(uid,display_name,nickname,first_name,last_name,avatar_kind,avatar_id,revision,updated_at) VALUES
      ('uid-a','Alice','ali','Alice','A','initials',NULL,'profile-a','2026-12-26T10:00:00Z'),
      ('uid-b','Bob',NULL,'Bob','B','preset','cat-1','profile-b','2026-12-26T10:00:00Z');
    INSERT INTO timetag_auth_sessions(id,token_hash,uid,firebase_auth_time,expires_at,revoked_at,created_at,last_checked_at) VALUES
      ('00000000-0000-4000-8000-000000000001',repeat('a',64),'uid-a','2026-12-26T10:00:00Z','2027-01-01T10:00:00Z',NULL,'2026-12-26T10:00:00Z','2026-12-26T10:01:00Z');
    INSERT INTO timetag_sync_accounts(uid,created_at) VALUES
      ('uid-a','2026-12-26T10:00:00Z'),('uid-b','2026-12-26T10:00:00Z');
    INSERT INTO timetag_sync_devices(uid,device_id,created_at,last_seen_at) VALUES
      ('uid-a','desktop-a','2026-12-26T10:00:00Z','2026-12-26T11:00:00Z'),
      ('uid-b','phone-b','2026-12-26T10:00:00Z','2026-12-26T11:00:00Z');
    INSERT INTO timetag_sync_objects(uid,entity,entity_id,revision,deleted,payload,updated_at) VALUES
      ('uid-a','task','task-live',3,false,'{"id":"task-live","title":"private Alice task"}','2026-12-26T11:00:00Z'),
      ('uid-a','task','task-deleted',4,true,NULL,'2026-12-26T11:01:00Z'),
      ('uid-b','todo','todo-b',1,false,'{"id":"todo-b","title":"Bob only"}','2026-12-26T11:02:00Z');
    INSERT INTO timetag_sync_changes(uid,entity,entity_id,revision,deleted,payload,created_at) VALUES
      ('uid-a','task','task-live',1,false,'{"id":"task-live","title":"old"}','2026-12-26T10:01:00Z'),
      ('uid-a','task','task-live',3,false,'{"id":"task-live","title":"private Alice task"}','2026-12-26T11:00:00Z'),
      ('uid-a','task','task-deleted',4,true,NULL,'2026-12-26T11:01:00Z'),
      ('uid-b','todo','todo-b',1,false,'{"id":"todo-b","title":"Bob only"}','2026-12-26T11:02:00Z');
    INSERT INTO timetag_sync_retention(uid,purged_through,purged_before,generation) VALUES
      ('uid-a',0,NULL,0),('uid-b',0,NULL,0);
    INSERT INTO timetag_sync_receipts(uid,device_id,operation_id,fingerprint,entity_id,revision,created_at) VALUES
      ('uid-a','desktop-a','op-a',repeat('b',64),'task-live',3,'2026-12-26T11:00:00Z'),
      ('uid-b','phone-b','op-b',repeat('c',64),'todo-b',1,'2026-12-26T11:02:00Z');
    INSERT INTO timetag_sync_transfers(uid,transfer_id,batch_fingerprint,created_at) VALUES
      ('uid-a','transfer-a',repeat('d',64),'2026-12-26T11:00:00Z');
  `);
}

async function rows(pool, table, columns, orderBy) {
  const result = await pool.query(`SELECT ${columns} FROM ${table} ORDER BY ${orderBy}`);
  return result.rows;
}

function artifactPath(directory, artifactId) {
  const [createdAt, uuid] = artifactId.split(/-(.+)/);
  return path.join(directory, `backup-${createdAt}-${uuid}.ttb`);
}

async function writeProtectedV1({ pool, schema }, directory) {
  const artifactId = `${FIXTURE_NOW}-00000000-0000-4000-8000-000000000001`;
  const tables = {};
  for (const [table, columns] of Object.entries(V1_COLUMNS)) {
    const result = await pool.query(`SELECT row_to_json(legacy)::text AS row FROM (SELECT ${columns} FROM ${table}) AS legacy`);
    tables[table] = { columns: columns.split(","), rows: result.rows.map((entry) => entry.row) };
  }
  const sequence = (await pool.query("SELECT last_value::text, is_called FROM timetag_sync_changes_change_id_seq")).rows[0];
  const payload = { format: 1, artifactId, createdAt: FIXTURE_NOW, source: { database: "timetag_disposable", schema }, tables, sequence };
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const protectedArtifact = {
    format: 1, algorithm: "aes-256-gcm", nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64"),
  };
  await fs.writeFile(artifactPath(directory, artifactId), JSON.stringify(protectedArtifact), { flag: "wx", mode: 0o600 });
  return artifactId;
}

function readAuthenticatedPayload(blob) {
  const envelope = JSON.parse(blob);
  assert.equal(envelope.format, 1, "the protected envelope stays compatible");
  assert.equal(envelope.algorithm, "aes-256-gcm");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(envelope.nonce, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8"));
}

function orderTask(id, { operationId = `seed-${id}`, baseRevision = null } = {}) {
  return {
    operationId, entity: "task", kind: "upsert", entityId: id, baseRevision, occurredAt: ORDER_AT,
    payload: {
      id, title: `Private recovery fixture ${id}`, workspace: "work", status: "active", timerMode: "duration",
      remainingSec: 900, originalDurationSec: 900, timerStatus: "paused", createdAt: ORDER_AT, updatedAt: ORDER_AT,
    },
  };
}

function orderClient(service) {
  let number = 0;
  return async function sync({ deviceId = "backup-device", operations = [], write, old = false } = {}) {
    const actor = { uid: ORDER_UID, accountId: ORDER_UID, verified: true };
    const result = await service.sync(actor, {
      protocolVersion: 1, expectedUid: ORDER_UID, requestId: `backup-sync-${++number}`, deviceId, cursor: null, operations,
      ...(write === undefined ? {} : { taskOrder: { version: 1, write } }),
    }, { includeTaskOrder: !old });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    if (old) assert.equal(Object.hasOwn(result.body, "taskOrder"), false);
    else assert.equal(result.body.taskOrder?.version, 1);
    return result.body;
  };
}

test("backup scheduler keeps the RPO across a successful snapshot and three failed attempts, and redacts reports", async (t) => {
  let now = FIXTURE_NOW;
  const reports = [];
  let attempts = 0;
  let successes = 0;
  await runScheduler({
    service: { async runScheduled() {
      attempts += 1;
      if (attempts >= 2 && attempts <= 4) throw new Error("secret database detail must never reach scheduler reports");
      return { artifactId: `${String(now)}-00000000-0000-4000-8000-000000000000`, createdAt: now, pruned: 0 };
    } },
    now: () => now,
    sleep: async (delay) => { if (successes < 2) now += delay; },
    report: (event) => { reports.push(event); if (event.kind === "success") successes += 1; },
    keepRunning: () => successes < 2,
  });
  assert.equal(attempts, 5, "the initial control snapshot precedes the three failed attempts and recovery");
  assert.deepEqual(reports.map((event) => event.kind), ["success", "failure", "failure", "failure", "success"]);
  assert.deepEqual(reports.slice(1, 4).map((event) => event.code), ["BACKUP_FAILED", "BACKUP_FAILED", "BACKUP_FAILED"]);
  const successfulSnapshotTimes = reports.filter((event) => event.kind === "success").map((event) => event.createdAt);
  assert.equal(successfulSnapshotTimes.length, 2, "a control snapshot and a recovered snapshot are both reported");
  const snapshotGapMs = successfulSnapshotTimes[1] - successfulSnapshotTimes[0];
  assert.ok(snapshotGapMs <= DAY, `observed ${snapshotGapMs}ms gap between successful snapshots meets the 24-hour RPO`);
  t.diagnostic(`Observed RPO between successful scheduler snapshots after three failed attempts: ${snapshotGapMs}ms.`);
  assert.doesNotMatch(JSON.stringify(reports), /secret database detail/, "scheduler diagnostics are redacted");
});

test("backup drill restores protected auth and sync state to an empty isolated schema, without sessions", async (t) => {
  const source = await createSyncPostgresFixture(t);
  await seedRecoverableSource(source.pool);
  const targetPool = await createEmptyRestoreTarget(t);
  const directory = await privateArtifactDirectory(t);
  const service = createBackupService({ pool: source.pool, directory, key: KEY, now: () => FIXTURE_NOW });

  const backup = await service.runScheduled();
  assert.deepEqual({ createdAt: backup.createdAt, retainedDays: backup.retainedDays, pruned: backup.pruned }, { createdAt: FIXTURE_NOW, retainedDays: 7, pruned: 0 });
  const blob = await fs.readFile(artifactPath(directory, backup.artifactId), "utf8");
  assert.doesNotMatch(blob, /a@example\.test|private Alice task|uid-a/, "artifact is authenticated ciphertext, not a plaintext database export");

  const restoreStartedAt = Date.now();
  const drill = await service.restoreDrill({ artifactId: backup.artifactId, targetPool });
  const restoreElapsedMs = Date.now() - restoreStartedAt;
  assert.ok(restoreElapsedMs <= 4 * 60 * 60 * 1000, `observed ${restoreElapsedMs}ms restore drill meets the four-hour RTO`);
  t.diagnostic(`Observed restore RTO: ${restoreElapsedMs}ms for the isolated PostgreSQL drill.`);
  assert.deepEqual({ artifactId: drill.artifactId, tables: drill.tables, sessionsRestored: drill.sessionsRestored }, { artifactId: backup.artifactId, tables: TABLES.length, sessionsRestored: 0 });
  assert.deepEqual(await rows(targetPool, "timetag_auth_identities", "uid,email,email_verified,display_name", "uid ASC"), [
    { uid: "uid-a", email: "a@example.test", email_verified: true, display_name: "Alice" },
    { uid: "uid-b", email: "b@example.test", email_verified: true, display_name: "Bob" },
  ]);
  assert.deepEqual(await rows(targetPool, "timetag_auth_profiles", "uid,display_name,nickname,first_name,last_name,avatar_kind,avatar_id,revision", "uid ASC"), [
    { uid: "uid-a", display_name: "Alice", nickname: "ali", first_name: "Alice", last_name: "A", avatar_kind: "initials", avatar_id: null, revision: "profile-a" },
    { uid: "uid-b", display_name: "Bob", nickname: null, first_name: "Bob", last_name: "B", avatar_kind: "preset", avatar_id: "cat-1", revision: "profile-b" },
  ], "profile business state survives the drill");
  assert.deepEqual(await rows(targetPool, "timetag_sync_objects", "uid,entity,entity_id,revision,deleted,payload", "uid ASC, entity ASC, entity_id ASC, revision ASC"), [
    { uid: "uid-a", entity: "task", entity_id: "task-deleted", revision: "4", deleted: true, payload: null },
    { uid: "uid-a", entity: "task", entity_id: "task-live", revision: "3", deleted: false, payload: { id: "task-live", title: "private Alice task" } },
    { uid: "uid-b", entity: "todo", entity_id: "todo-b", revision: "1", deleted: false, payload: { id: "todo-b", title: "Bob only" } },
  ], "object tombstones, business payloads, and account isolation survive the drill");
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_sync_changes")).rows[0].n, 4, "change sequence history is restored");
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_sync_receipts")).rows[0].n, 2, "operation receipts are restored");
  assert.deepEqual(await rows(targetPool, "timetag_sync_transfers", "uid,transfer_id,batch_fingerprint", "uid ASC, transfer_id ASC"), [
    { uid: "uid-a", transfer_id: "transfer-a", batch_fingerprint: "d".repeat(64) },
  ], "transfer receipts survive the drill");
  assert.equal((await targetPool.query("SELECT nextval(pg_get_serial_sequence('timetag_sync_changes','change_id'))::text AS next")).rows[0].next, "5", "the next sync sequence remains monotonic after restore");
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_auth_sessions")).rows[0].n, 0, "an opaque source session is never restored");
});

test("an independently encoded protected v1 backup restores pre-order data and expires under current retention", async (t) => {
  const source = await createSyncPostgresFixture(t);
  const targetPool = await createEmptyRestoreTarget(t);
  const directory = await privateArtifactDirectory(t);
  await seedRecoverableSource(source.pool);
  const before = orderClient(source.service);
  const legacy = await before({ old: true, operations: [orderTask("old-a"), orderTask("old-b")] });
  assert.deepEqual(legacy.acknowledgements.map((ack) => ack.entityId), ["old-a", "old-b"]);
  const artifactId = await writeProtectedV1(source, directory);
  let now = FIXTURE_NOW;
  const backup = createBackupService({ pool: source.pool, directory, key: KEY, now: () => now });

  const restored = await backup.restoreDrill({ artifactId, targetPool });
  assert.equal(restored.artifactId, artifactId);
  assert.equal(restored.sessionsRestored, 0);
  assert.deepEqual(await rows(targetPool, "timetag_auth_identities", "uid,display_name", "uid"), [
    { uid: "uid-a", display_name: "Alice" }, { uid: "uid-b", display_name: "Bob" },
  ]);
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_auth_sessions")).rows[0].n, 0);
  const after = orderClient(createSyncService({ pool: targetPool, now: () => now }));
  const restoredOld = await after({ old: true });
  assert.deepEqual(restoredOld.changes, legacy.changes, "the strict legacy reader sees precisely the restored tasks");
  const first = (await after({ deviceId: "upgraded-device" })).taskOrder.page;
  assert.equal(first.initialized, false, "a v1 restore cannot fabricate explicit account order");
  assert.deepEqual([...first.ids].sort(), ["old-a", "old-b"]);
  assert.equal(first.nextOffset, null);
  const write = { operationId: "initialize-after-v1-restore", expectedRevision: first.revision, idsInOrder: ["old-b", "old-a"] };
  const upgraded = (await after({ deviceId: "upgraded-device", write })).taskOrder;
  assert.equal(upgraded.page.initialized, true);
  assert.deepEqual(upgraded.page.ids, ["old-b", "old-a"]);
  assert.deepEqual(upgraded.write, { kind: "ack", operationId: write.operationId, acceptedRevision: upgraded.page.revision });

  now += 7 * DAY + 1;
  const current = await backup.runScheduled();
  assert.equal(current.retainedDays, 7);
  assert.equal(current.pruned, 1, "the retention reader recognizes a legitimately expired v1 artifact");
  assert.equal(current.retentionWarnings, 0);
  await assert.rejects(fs.access(artifactPath(directory, artifactId)), { code: "ENOENT" });
  assert.ok((await fs.stat(artifactPath(directory, current.artifactId))).size > 0);
});

test("protected v2 backup restores current order, historical acknowledgements and Undo placement", async (t) => {
  const source = await createSyncPostgresFixture(t);
  const targetPool = await createEmptyRestoreTarget(t);
  const directory = await privateArtifactDirectory(t);
  await seedRecoverableSource(source.pool);
  const before = orderClient(source.service);
  const ids = ["alpha", "beta", "gamma"];
  const created = await before({ old: true, operations: ids.map((id) => orderTask(id)) });
  assert.deepEqual(created.acknowledgements.map((ack) => ack.entityId), ids);
  const baseline = (await before()).taskOrder.page;
  assert.equal(baseline.initialized, false);
  const original = { operationId: "original-order-write", expectedRevision: baseline.revision, idsInOrder: ["beta", "alpha", "gamma"] };
  const accepted = (await before({ write: original })).taskOrder;
  assert.deepEqual(accepted.page.ids, original.idsInOrder);
  assert.deepEqual(accepted.write, { kind: "ack", operationId: original.operationId, acceptedRevision: accepted.page.revision });
  assert.ok(accepted.page.revision > baseline.revision);
  const newest = { operationId: "newer-order-write", expectedRevision: accepted.page.revision, idsInOrder: ["gamma", "alpha", "beta"] };
  const updated = (await before({ write: newest })).taskOrder;
  assert.deepEqual(updated.page.ids, newest.idsInOrder);
  assert.deepEqual(updated.write, { kind: "ack", operationId: newest.operationId, acceptedRevision: updated.page.revision });
  const alpha = created.acknowledgements.find((ack) => ack.entityId === "alpha");
  const deleted = await before({ old: true, operations: [{ operationId: "delete-alpha", entity: "task", entityId: "alpha", kind: "delete", baseRevision: alpha.revision, occurredAt: ORDER_AT }] });
  assert.equal(deleted.acknowledgements.length, 1);
  const deletedRevision = deleted.acknowledgements[0].revision;
  assert.ok(deletedRevision > alpha.revision);
  const snapshot = await before();
  assert.deepEqual(snapshot.taskOrder.page.ids, ["gamma", "beta"]);

  const backup = createBackupService({ pool: source.pool, directory, key: KEY, now: () => FIXTURE_NOW });
  const receipt = await backup.runScheduled();
  const blob = await fs.readFile(artifactPath(directory, receipt.artifactId), "utf8");
  assert.doesNotMatch(blob, /uid-backup-order|original-order-write|Private recovery fixture/);
  const payload = readAuthenticatedPayload(blob);
  assert.equal(payload.format, 2);
  assert.equal(payload.artifactId, receipt.artifactId);
  assert.deepEqual(Object.keys(payload.tables).sort(), [
    ...Object.keys(V1_COLUMNS), "timetag_sync_task_order", "timetag_sync_task_order_receipts",
  ].sort(), "only committed order state and receipts extend the protected dataset");

  const drill = await backup.restoreDrill({ artifactId: receipt.artifactId, targetPool });
  assert.equal(drill.sessionsRestored, 0);
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_auth_sessions")).rows[0].n, 0);
  const after = orderClient(createSyncService({ pool: targetPool, now: () => FIXTURE_NOW }));
  const fresh = await after({ deviceId: "restored-device" });
  assert.deepEqual(fresh.taskOrder.page, snapshot.taskOrder.page);
  assert.deepEqual(fresh.changes, snapshot.changes);
  const replay = (await after({ write: original })).taskOrder;
  assert.deepEqual(replay.write, accepted.write, "the old command replays its restored historical receipt before the stale check");
  assert.deepEqual(replay.page, snapshot.taskOrder.page, "receipt replay never reapplies an older permutation");
  const undo = orderTask("alpha", { operationId: "restore-alpha", baseRevision: deletedRevision });
  const restored = await after({ deviceId: "restored-device", operations: [undo] });
  assert.deepEqual(restored.acknowledgements.map((ack) => ack.entityId), ["alpha"]);
  assert.deepEqual(restored.taskOrder.page.ids, newest.idsInOrder, "the restored tombstone placement survives until a valid Undo");
  assert.deepEqual(restored.changes.filter((record) => !record.deleted).map((record) => record.entityId).sort(), ids);
});

test("backup retains seven-day owned artifacts, preserves unrelated files, and retries a failed scheduled run within RPO", async (t) => {
  const source = await createSyncPostgresFixture(t);
  await seedRecoverableSource(source.pool);
  const directory = await privateArtifactDirectory(t);
  await fs.writeFile(path.join(directory, "operator-notes.txt"), "must survive retention");
  const retryDelayMs = 15 * 60 * 1000;
  const recoveredAt = FIXTURE_NOW + retryDelayMs;
  const damagedArtifactId = "0000000000000-00000000-0000-4000-8000-000000000000";
  const damagedArtifactName = path.basename(artifactPath(directory, damagedArtifactId));
  let now = recoveredAt - (7 * DAY) - 1;
  const old = createBackupService({ pool: source.pool, directory, key: KEY, now: () => now });
  const expired = await old.runScheduled();
  await fs.writeFile(path.join(directory, damagedArtifactName), "damaged fixture artifact");
  now = FIXTURE_NOW - (23 * 60 * 60 * 1000);
  const prior = await createBackupService({ pool: source.pool, directory, key: KEY, now: () => now }).runScheduled();
  now = FIXTURE_NOW;
  let failOnce = true;
  const flakyPool = { connect: async () => {
    if (failOnce) { failOnce = false; throw new Error("fixture transient database failure"); }
    return source.pool.connect();
  } };
  const retry = createBackupService({ pool: flakyPool, directory, key: KEY, now: () => now });
  await assert.rejects(retry.runScheduled(), /fixture transient database failure/);
  now += retryDelayMs;
  const recovered = await retry.runScheduled();
  const snapshotGapMs = recovered.createdAt - prior.createdAt;
  assert.ok(snapshotGapMs <= DAY, `observed ${snapshotGapMs}ms gap from the prior fresh snapshot meets the 24-hour RPO`);
  t.diagnostic(`Observed PostgreSQL RPO after one failed job and bounded retry: ${snapshotGapMs}ms between actual snapshot receipts.`);
  assert.equal(recovered.pruned, 1, "only expired owned backup artifacts are pruned");
  assert.equal(recovered.retentionWarnings, 1, "a damaged owned artifact is retained and reported for operator recovery");
  assert.equal(await fs.readFile(path.join(directory, "operator-notes.txt"), "utf8"), "must survive retention");
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith(".ttb")).sort(),
    [
      damagedArtifactName,
      path.basename(artifactPath(directory, prior.artifactId)),
      path.basename(artifactPath(directory, recovered.artifactId)),
    ].sort(),
    "retention preserves both in-window receipt artifacts and leaves the damaged artifact for inspection",
  );
  assert.equal((await fs.readdir(directory)).includes(path.basename(artifactPath(directory, expired.artifactId))), false, "the expired receipt artifact is absent");
});

test("backup scheduler and single run publish a durable receipt and redacted retention warning when unlinking an expired artifact fails", async (t) => {
  const unlink = fs.unlink;
  const failedUnlinkPaths = new Set();
  t.after(() => t.mock.restoreAll());

  // This scoped external-boundary fault proves cleanup cannot erase a published
  // receipt or turn a retention-only failure into a stale-backup alarm.
  t.mock.method(fs, "unlink", async (file, ...args) => {
    if (failedUnlinkPaths.delete(path.resolve(file))) {
      const error = new Error(`operator-only unlink detail for ${file}`);
      error.code = "EACCES";
      throw error;
    }
    return unlink.call(fs, file, ...args);
  });

  for (const runner of ["scheduler", "single run"]) {
    const source = await createSyncPostgresFixture(t);
    await seedRecoverableSource(source.pool);
    const directory = await privateArtifactDirectory(t);
    let now = FIXTURE_NOW - (7 * DAY) - 1;
    const expired = await createBackupService({ pool: source.pool, directory, key: KEY, now: () => now }).runScheduled();
    const expiredPath = artifactPath(directory, expired.artifactId);
    failedUnlinkPaths.add(path.resolve(expiredPath));
    now = FIXTURE_NOW;
    const service = createBackupService({ pool: source.pool, directory, key: KEY, now: () => now });
    const reports = [];
    let attempts = 0;
    let completed = false;
    const countedService = { async runScheduled() { attempts += 1; return service.runScheduled(); } };
    const report = (event) => { reports.push(event); if (event.kind === "success") completed = true; };

    if (runner === "scheduler") {
      await runScheduler({
        service: countedService,
        now: () => now,
        sleep: async (delay) => { now += delay; },
        report,
        keepRunning: () => !completed && attempts < 2,
      });
    } else {
      await runOnce({ service: countedService, report });
    }

    assert.equal(attempts, 1, `${runner}: a cleanup-only failure does not retry the already-published snapshot`);
    assert.deepEqual(reports.map((event) => event.kind), ["retention_warning", "success"], `${runner}: operator warning precedes the real success receipt without failure or stale noise`);
    assert.equal(reports[0].code, "BACKUP_ARTIFACT_CLEANUP_FAILED", `${runner}: expired-unlink failure emits the actionable cleanup code before success`);
    const receipt = reports[1];
    assert.equal(receipt.createdAt, FIXTURE_NOW, `${runner}: reports the normal-cadence receipt that was actually published`);
    assert.equal(receipt.recovery, undefined, `${runner}: a retention-only failure does not mislabel healthy cadence as recovery`);
    assert.equal(await fs.readFile(artifactPath(directory, receipt.artifactId), "utf8").then((artifact) => artifact.length > 0), true, `${runner}: the published encrypted artifact remains durable`);
    assert.equal(await fs.readFile(expiredPath, "utf8").then((artifact) => artifact.length > 0), true, `${runner}: the expired artifact remains available for operator recovery when unlink fails`);
    const reportText = JSON.stringify(reports);
    assert.equal(reportText.includes(directory), false, `${runner}: operator reports never expose the backup directory`);
    assert.equal(reportText.includes(path.basename(expiredPath)), false, `${runner}: operator reports never expose an artifact path`);
    assert.equal(reportText.includes("operator-only unlink detail"), false, `${runner}: operator reports never expose filesystem error detail`);
  }
});

test("backup rejects a real PostgreSQL ACCESS EXCLUSIVE conflict in bounded time, rolls back, and retries into a durable artifact", async (t) => {
  const source = await createSyncPostgresFixture(t);
  await seedRecoverableSource(source.pool);
  const directory = await privateArtifactDirectory(t);
  const service = createBackupService({ pool: source.pool, directory, key: KEY, now: () => FIXTURE_NOW });
  const locker = await source.pool.connect();
  let released = false;
  async function releaseLock() {
    if (released) return;
    released = true;
    await locker.query("ROLLBACK").catch(() => {});
    locker.release();
  }
  t.after(releaseLock);
  await locker.query("BEGIN");
  await locker.query("LOCK TABLE timetag_sync_accounts IN ACCESS EXCLUSIVE MODE");

  // A broken implementation previously waited forever here.  The safety release
  // prevents an infrastructure defect from stranding the disposable fixture.
  const safetyRelease = setTimeout(() => { void releaseLock(); }, 12_000);
  const blockedStartedAt = Date.now();
  try {
    await assert.rejects(service.runScheduled(), (error) => {
      assert.ok(error, "the blocked snapshot reports a failure rather than succeeding after an unbounded wait");
      return true;
    });
  } finally {
    clearTimeout(safetyRelease);
    await releaseLock();
  }
  const blockedElapsedMs = Date.now() - blockedStartedAt;
  assert.ok(blockedElapsedMs <= 5_000, `observed ${blockedElapsedMs}ms lock rejection stays within the five-second scheduler bound`);

  const recovered = await service.runScheduled();
  const artifact = await fs.readFile(artifactPath(directory, recovered.artifactId), "utf8");
  assert.ok(artifact.length > 0, "after rollback, the next scheduled attempt creates a durable encrypted artifact");
  t.diagnostic(`Observed ACCESS EXCLUSIVE backup rejection after ${blockedElapsedMs}ms, followed by artifact ${recovered.artifactId}.`);
});

test("backup refuses wrong keys, corrupted artifacts, the source pool, and nonempty restore targets without writing them", async (t) => {
  const source = await createSyncPostgresFixture(t);
  await seedRecoverableSource(source.pool);
  const directory = await privateArtifactDirectory(t);
  const targetPool = await createEmptyRestoreTarget(t);
  const service = createBackupService({ pool: source.pool, directory, key: KEY, now: () => FIXTURE_NOW });
  const backup = await service.runScheduled();
  const wrongKey = createBackupService({ pool: source.pool, directory, key: crypto.randomBytes(32), now: () => FIXTURE_NOW });
  await assert.rejects(wrongKey.restoreDrill({ artifactId: backup.artifactId, targetPool }), { code: "TIMETAG_BACKUP_REFUSED" });
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_sync_accounts")).rows[0].n, 0);
  await assert.rejects(service.restoreDrill({ artifactId: backup.artifactId, targetPool: source.pool }), { code: "TIMETAG_BACKUP_REFUSED" });
  await targetPool.query("INSERT INTO timetag_sync_accounts(uid,created_at) VALUES('already-there',now())");
  await assert.rejects(service.restoreDrill({ artifactId: backup.artifactId, targetPool }), { code: "TIMETAG_BACKUP_REFUSED" });
  assert.equal((await targetPool.query("SELECT count(*)::int AS n FROM timetag_sync_accounts")).rows[0].n, 1, "failed nonempty-target drill is non-mutating");
  await fs.writeFile(artifactPath(directory, backup.artifactId), "corrupted");
  const cleanTarget = await createEmptyRestoreTarget(t);
  await assert.rejects(service.restoreDrill({ artifactId: backup.artifactId, targetPool: cleanTarget }), { code: "TIMETAG_BACKUP_REFUSED" });
  assert.equal((await cleanTarget.query("SELECT count(*)::int AS n FROM timetag_sync_accounts")).rows[0].n, 0, "corrupt data never begins a restore");
});
