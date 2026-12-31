'use strict';
// Opt-in integration tests: synthetic SQLite and one disposable PostgreSQL schema per case.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const { createDeterministicClock, createFixtureSchemaName, quoteFixtureSchema, requireDisposablePostgres } = require('../../sync/tests/fixture-isolation.cjs');
const { createSyncPostgresFixture } = require('../../sync/tests/postgres-fixture.cjs');
const { createPushServiceForTest, createPostgresPushServiceForTest } = require('../service.cjs');
const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === '1' && process.env.PGHOST === '127.0.0.1' && process.env.PGUSER === 'timetag_fixture' && process.env.PGDATABASE === 'timetag_disposable' && /^[1-9][0-9]{1,4}$/.test(process.env.PGPORT || '') && Boolean(process.env.PGPASSWORD);
const skip = enabled ? false : 'requires explicit disposable PostgreSQL fixture environment';
const UID = 'synthetic-account';
const LOWER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UPPER = LOWER.toUpperCase();
const at = '2026-11-01T05:50:00.000Z';
const focus = '2026-11-01T06:00:00.000Z';
const due = '2026-11-01T06:10:00.000Z';
const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
const subscription = { endpoint: `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
const payload = { consent: true, subscription };
async function fixture(t) {
  const config = requireDisposablePostgres(), schema = createFixtureSchemaName(), quoted = quoteFixtureSchema(schema), admin = new Pool(config);
  let pool, made = false;
  try {
    const version = await admin.query('SHOW server_version_num');
    assert.equal(Math.floor(Number(version.rows[0].server_version_num) / 10000), 16, 'fixture must be PostgreSQL 16');
    await admin.query(`CREATE SCHEMA ${quoted}`); made = true;
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    const clock = createDeterministicClock(at);
    const unexpectedSend = async () => { throw new Error('unexpected provider call'); };
    const make = (sendPush = unexpectedSend) => createPostgresPushServiceForTest({ pool, clock: () => clock.now().valueOf(), sendPush });
    const service = make(); await service.migrate();
    t.after(async () => { try { await pool.end(); } finally { try { if (made) await admin.query(`DROP SCHEMA ${quoted} CASCADE`); } finally { await admin.end(); } } });
    return { pool, clock, service, make };
  } catch (error) { if (pool) await pool.end().catch(() => {}); if (made) await admin.query(`DROP SCHEMA ${quoted} CASCADE`).catch(() => {}); await admin.end().catch(() => {}); throw error; }
}
function legacy(t, clock = () => Date.parse(at), sendPush = async () => { throw new Error('unexpected provider call'); }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-regression-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const service = createPushServiceForTest({ dataDir, clock, sendPush });
  return { dataDir, service, filename: path.join(dataDir, 'timetag-push.sqlite') };
}

function fillLegacyHistory(db, instant, { state = 'sent', count = 4096 } = {}) {
  db.prepare(`WITH RECURSIVE serial(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM serial WHERE n<?)
    INSERT INTO deliveries(account_id,installation_id,reminder_id,occurrence_id,schedule_id,due_at,
      reminder_version,attempt,next_attempt_at,state)
    SELECT ?,?,'legacy-history-' || n,'legacy-old-' || n,'11111111-1111-4111-8111-111111111111',?,1,?,?,? FROM serial`)
    .run(count, UID, LOWER, Date.parse(instant), state === 'sent' ? 1 : 0, Date.parse(instant), state);
}

function legacyClockEvidence(source, upperBoundMs) {
  const db = new DatabaseSync(source.filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    // The clock attestation binds the six ordered row sets in one snapshot.
    const snapshot = {
      subscriptions: db.prepare('SELECT * FROM subscriptions ORDER BY account_id, installation_id').all(),
      focus: db.prepare('SELECT * FROM focus ORDER BY account_id, installation_id').all(),
      reminders: db.prepare('SELECT * FROM reminders ORDER BY account_id, installation_id, reminder_id').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY rowid').all(),
      fences: db.prepare('SELECT * FROM reminder_fences ORDER BY account_id, installation_id, reminder_id').all(),
      deliveries: db.prepare('SELECT * FROM deliveries ORDER BY account_id, installation_id, reminder_id, occurrence_id').all(),
    };
    db.exec('COMMIT');
    const sourceDigest = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    return { sourceDigest, upperBoundMs, quiesced: true, continuous: true };
  } finally { db.close(); }
}

function legacyOccurrence(source, reminderId, occurrenceId) {
  const db = new DatabaseSync(source.filename, { readOnly: true });
  try {
    return db.prepare(`SELECT state, attempt, lease_token, lease_until, next_attempt_at, due_at FROM deliveries
      WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=?`)
      .get(UID, LOWER, reminderId, occurrenceId);
  } finally { db.close(); }
}

async function importedOccurrence(pool, reminderId, occurrenceId) {
  const { rows } = await pool.query(`SELECT occurrence_id, due_at, state, attempt::int, last_error, lease_token, lease_until
    FROM timetag_push_deliveries WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4`,
  [UID, LOWER, reminderId, occurrenceId]);
  assert.equal(rows.length, 1, 'the exact delivery identity is represented in PostgreSQL');
  return rows[0];
}

function assertUnknownLegacyCancellation(row, occurrenceId, instant) {
  assert.deepEqual(row, {
    occurrence_id: occurrenceId, due_at: new Date(instant), state: 'unknown', attempt: 0,
    last_error: 'LEGACY_AMBIGUOUS_LEASE', lease_token: null, lease_until: null,
  }, 'a zero-attempt cancellation without continuous pre-due proof must retain ambiguous remote ownership');
}

function utcSchedule(instant, cadence = 'once') {
  return {
    cadence, nextOccurrenceAt: instant, timeZone: 'UTC',
    localDate: instant.slice(0, 10), localTime: instant.slice(11, 16),
  };
}

test('concurrent import preserves distinct case-sensitive IDs and expired focus receipts', { skip }, async (t) => {
  const f = await fixture(t), l = legacy(t);
  try {
    assert.equal(l.service.putSubscription(UID, LOWER, payload, 'lower-sub').status, 200);
    assert.equal(l.service.putSubscription(UID, UPPER, payload, 'upper-sub').status, 200);
    assert.equal(l.service.putFocus(UID, LOWER, focus, 'focus-receipt').status, 200);
  } finally { l.service.close(); }
  const results = await Promise.all([f.service.importLegacy({ dataDir: l.dataDir }), f.make().importLegacy({ dataDir: l.dataDir })]);
  assert.deepEqual(results.filter((x) => x.imported), [{ imported: true }]);
  assert.deepEqual(results.filter((x) => !x.imported), [{ imported: false, reason: 'already-imported' }]);
  const ids = (await f.pool.query('SELECT installation_id FROM timetag_push_installations WHERE uid=$1 ORDER BY installation_id COLLATE "C"', [UID])).rows.map((x) => x.installation_id);
  assert.deepEqual(ids, [UPPER, LOWER]);
  assert.equal((await f.service.getSubscription(UID, LOWER)).state, 'active');
  assert.equal((await f.service.getSubscription(UID, UPPER)).state, 'active');
  f.clock.advance(11 * 60_000);
  assert.deepEqual(await f.service.putFocus(UID, LOWER, focus, 'focus-receipt'), { status: 200, body: { quietUntil: focus } });
  const changed = await f.service.putFocus(UID, LOWER, '2026-11-01T05:59:00.000Z', 'focus-receipt');
  assert.equal(changed.status, 409); assert.equal(changed.body.error, 'idempotency-key-reused');
  assert.equal((await f.service.putFocus(UID, LOWER, focus, 'new-expired-focus')).status, 422);
});

test('committed changed WAL cannot be mistaken for an already imported snapshot', { skip }, async (t) => {
  const f = await fixture(t), l = legacy(t);
  try { assert.equal(l.service.putSubscription(UID, LOWER, payload, 'original').status, 200); } finally { l.service.close(); }
  assert.deepEqual(await f.service.importLegacy({ dataDir: l.dataDir }), { imported: true });
  const db = new DatabaseSync(l.filename);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    db.prepare('UPDATE subscriptions SET version=version+1 WHERE account_id=? AND installation_id=?').run(UID, LOWER);
    assert.ok(fs.statSync(`${l.filename}-wal`).size > 0, 'committed WAL is present while the fixture connection stays open');
    await assert.rejects(f.service.importLegacy({ dataDir: l.dataDir }), /empty|wal/i);
    assert.equal((await f.pool.query('SELECT version FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [UID, LOWER])).rows[0].version, '1');
  } finally { db.close(); }
});

for (const variant of ['proven', 'absent', 'equal', 'contradictory', 'stale WAL digest', 'pruned']) {
  test(`legacy clock evidence classifies an early cancellation (${variant})`, { skip }, async (t) => {
    const { pool, clock, make } = await fixture(t);
    const sent = [];
    const push = make(async ({ payload: delivery }) => {
      sent.push(delivery.occurrenceId);
      return { statusCode: 201 };
    });
    const reminderId = 'early-cancellation';
    const schedule = utcSchedule(due);
    const dueMs = Date.parse(due);
    const cancellationAt = variant === 'equal' ? dueMs : Date.parse(focus) - 1_000;
    let sourceTime = Date.parse(at);
    const source = legacy(t, () => sourceTime);
    let original, cancelled;
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'enable-early-cancellation').status, 200);
      const created = source.service.executeReminderCommand(UID, {
        installationId: LOWER, operation: 'create', reminderId, schedule,
      }, 'create-early-cancellation');
      assert.equal(created.status, 200);
      original = created.body.reminder.remote;
      assert.equal(original.occurrenceId, `${original.scheduleId}:${due}`);
      assert.equal(legacyOccurrence(source, reminderId, original.occurrenceId).state, 'queued');
      if (variant === 'pruned') {
        const db = new DatabaseSync(source.filename);
        try { fillLegacyHistory(db, '2026-11-01T06:20:00.000Z', { state: 'cancelled' }); } finally { db.close(); }
      }
      sourceTime = cancellationAt;
      const result = source.service.executeReminderCommand(UID, {
        installationId: LOWER, operation: 'cancel', reminderId, expectedVersion: original.version,
      }, 'cancel-early-cancellation');
      assert.equal(result.status, 200);
      assert.equal(result.body.reminder.enabled, false);
      cancelled = result.body.reminder.remote;
      assert.equal(cancelled.version, original.version + 1);
      assert.equal(cancelled.occurrenceId, original.occurrenceId);
      if (variant === 'contradictory') {
        sourceTime += 1_000;
        assert.equal(source.service.putSubscription(UID, UPPER, payload, 'later-clock-witness').status, 200);
      }
    } finally { source.service.close(); }

    const retained = legacyOccurrence(source, reminderId, original.occurrenceId);
    if (variant === 'pruned') {
      assert.equal(retained, undefined, 'the real SQLite cancellation prunes the old occurrence under terminal pressure');
    } else {
      assert.deepEqual({ ...retained }, {
        state: 'cancelled', attempt: 0, lease_token: null, lease_until: null, next_attempt_at: dueMs, due_at: dueMs,
      });
    }
    if (variant === 'contradictory') {
      const db = new DatabaseSync(source.filename, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT updated_at FROM subscriptions WHERE account_id=? AND installation_id=?')
          .get(UID, UPPER).updated_at, cancellationAt + 1_000, 'a retained source write contradicts the claimed upper bound');
      } finally { db.close(); }
    }

    const clockEvidence = legacyClockEvidence(source, cancellationAt);
    const input = { dataDir: source.dataDir, ...(variant !== 'absent' && { clockEvidence }) };
    if (variant === 'stale WAL digest') {
      const wal = new DatabaseSync(source.filename);
      try {
        wal.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
        const writer = createPushServiceForTest({ dataDir: source.dataDir, clock: () => sourceTime, sendPush: async () => {
          assert.fail('the SQLite WAL fixture does not dispatch');
        } });
        try {
          assert.equal(writer.putFocus(UID, LOWER, focus, 'committed-focus-change').status, 200);
        } finally { writer.close(); }
        assert.ok(fs.statSync(`${source.filename}-wal`).size > 0, 'the changed source still has its committed WAL');
        assert.notEqual(legacyClockEvidence(source, cancellationAt).sourceDigest, clockEvidence.sourceDigest);
        assert.deepEqual(await push.importLegacy(input), { imported: true });
      } finally { wal.close(); }
    } else {
      assert.deepEqual(await push.importLegacy(input), { imported: true });
    }

    const old = () => importedOccurrence(pool, reminderId, original.occurrenceId);
    const beforeRenewal = await old();
    if (variant === 'proven') {
      assert.deepEqual([beforeRenewal.state, beforeRenewal.attempt, beforeRenewal.last_error], ['cancelled', 0, null]);
    } else {
      assertUnknownLegacyCancellation(beforeRenewal, original.occurrenceId, due);
    }
    const renewed = await push.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'update', reminderId, schedule,
      scheduleId: original.scheduleId, expectedVersion: cancelled.version,
    }, 'renew-early-cancellation');
    clock.advance(dueMs - clock.now().valueOf());
    const claims = await push.claimDueDeliveries(10);
    if (variant === 'proven') {
      assertFutureRenewal(renewed, reminderId, original, due);
      assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [original.occurrenceId]);
      await push.recordDeliveryResult(claims[0]);
      assert.deepEqual(sent, [original.occurrenceId], 'valid pre-due proof permits one deliberate renewal of the occurrence');
      assert.equal((await old()).state, 'sent');
    } else {
      assert.deepEqual(claims, []);
      assert.deepEqual(await old(), beforeRenewal);
      const fallback = await push.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId, occurredAt: due });
      assert.equal(fallback.status, 200);
      assert.ok(['remote', 'pending'].includes(fallback.body.state));
      assert.deepEqual(sent, []);
    }
    assert.deepEqual(await push.claimDueDeliveries(10), []);
  });
}

test('shared Sync import caps terminal history created by cancelling legacy linked deliveries', { skip }, async (t) => {
  const { pool, clock } = await createSyncPostgresFixture(t, { at });
  const make = () => createPostgresPushServiceForTest({
    pool, clock: () => clock.now().valueOf(),
    sendPush: async () => { throw new Error('unexpected provider call during offline import'); },
  });
  const service = make();
  await service.migrate();

  let sourceTime = Date.parse(at);
  const l = legacy(t, () => sourceTime);
  function createLegacy(reminderId, occurredAt, taskId) {
    const schedule = {
      cadence: 'once', localDate: occurredAt.slice(0, 10), localTime: occurredAt.slice(11, 16),
      timeZone: 'UTC', nextOccurrenceAt: occurredAt,
    };
    const result = l.service.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'create', reminderId, schedule, ...(taskId ? { taskId } : {}),
    }, `create-${reminderId}`);
    assert.equal(result.status, 200, reminderId);
    assert.equal(result.body.reminder.id, reminderId);
    assert.ok(result.body.reminder.remote.occurrenceId);
    return result.body.reminder.remote.occurrenceId;
  }

  let linked, unrelated, ambiguous;
  try {
    assert.equal(l.service.putSubscription(UID, LOWER, payload, 'migration-subscription').status, 200);
    linked = createLegacy('legacy-linked', due, 'legacy-task');
    unrelated = createLegacy('legacy-unrelated', due);
    ambiguous = createLegacy('legacy-ambiguous', focus, 'legacy-task');
    sourceTime = Date.parse(focus);
    assert.deepEqual(l.service.claimDueDeliveries(1).map((row) => row.occurrence_id), [ambiguous], 'source holds the exact ambiguous lease');
  } finally { l.service.close(); }

  const db = new DatabaseSync(l.filename);
  try {
    // Fill only the legacy history; the service above created the live rows.
    fillLegacyHistory(db, at);
    const states = db.prepare('SELECT state, count(*) AS n FROM deliveries WHERE account_id=? GROUP BY state ORDER BY state').all(UID);
    assert.deepEqual(states.map(({ state, n }) => [state, n]), [['leased', 1], ['queued', 2], ['sent', 4096]]);
  } finally { db.close(); }

  async function assertImportedStates() {
    const { rows } = await pool.query('SELECT occurrence_id, state FROM timetag_push_deliveries WHERE uid=$1', [UID]);
    const controls = new Map(rows.map(({ occurrence_id, state }) => [occurrence_id, state]));
    assert.equal(controls.get(linked), 'cancelled');
    assert.equal(controls.get(unrelated), 'queued');
    assert.equal(controls.get(ambiguous), 'unknown');
    assert.equal(rows.filter(({ state }) => state === 'sent' || state === 'cancelled').length, 4096,
      'conversion of the linked queue row must prune exactly one older terminal record before import commits');
    assert.equal(rows.length, 4098);
    return rows.toSorted((a, b) => a.occurrence_id.localeCompare(b.occurrence_id));
  }

  assert.deepEqual(await service.importLegacy({ dataDir: l.dataDir }), { imported: true });
  const imported = await assertImportedStates();
  assert.deepEqual(await make().importLegacy({ dataDir: l.dataDir }), { imported: false, reason: 'already-imported' });
  assert.deepEqual(await assertImportedStates(), imported, 'replaying the exact same snapshot preserves every delivery row and its ownership');
});

async function verifyImportedRenewal(t, restoreBeforeImport) {
  const { pool, clock, service: syncService } = await createSyncPostgresFixture(t, { at });
  const { rows: [{ server_version_num: serverVersion }] } = await pool.query('SHOW server_version_num');
  assert.equal(Math.floor(Number(serverVersion) / 10000), 16, 'fixture must be PostgreSQL 16');
  const push = createPostgresPushServiceForTest({
    pool, clock: () => clock.now().valueOf(),
    sendPush: async () => { throw new Error('unexpected provider call'); },
  });
  await push.migrate();

  const actor = { uid: UID, accountId: UID, verified: true };
  let cursor = null;
  async function changeTask(operationId, taskId, baseRevision = null, kind = 'upsert') {
    const occurredAt = clock.now().toISOString();
    const task = {
      id: taskId, title: taskId, workspace: 'work', status: 'active', timerMode: 'duration',
      remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: occurredAt,
      pausedTimerRemainderMs: 0, timerStatus: 'paused',
      timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
      createdAt: at, updatedAt: occurredAt,
    };
    const operation = { operationId, entity: 'task', entityId: taskId, kind, baseRevision, occurredAt };
    if (kind === 'upsert') operation.payload = task;
    const result = await syncService.sync(actor, {
      protocolVersion: 1, expectedUid: UID, deviceId: 'import-sync-device', requestId: operationId, cursor,
      operations: [operation],
    });
    assert.equal(result.status, 200, operationId);
    assert.equal(result.body.acknowledgements.length, 1, operationId);
    const [ack] = result.body.acknowledgements;
    assert.equal(ack.operationId, operationId);
    assert.equal(ack.entityId, taskId);
    assert.ok(Number.isSafeInteger(ack.revision) && ack.revision > (baseRevision ?? 0));
    assert.ok(result.body.changes.some(({ entityId, revision, deleted }) =>
      entityId === taskId && revision === ack.revision && deleted === (kind === 'delete')), operationId);
    cursor = result.body.cursor;
    return ack.revision;
  }

  const linkedRevision = await changeTask('confirm-live-task', 'import-live-task');
  const priorRevision = await changeTask('confirm-replaced-task', 'import-replaced-task');
  let sourceTime = Date.parse(at);
  const source = legacy(t, () => sourceTime);
  function createLegacy(reminderId, instant, taskId) {
    const schedule = {
      cadence: 'once', localDate: instant.slice(0, 10), localTime: instant.slice(11, 16),
      timeZone: 'UTC', nextOccurrenceAt: instant,
    };
    const result = source.service.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'create', reminderId, schedule, intentSequence: 1,
      ...(taskId ? { taskId } : {}),
    }, `create-${reminderId}`);
    assert.equal(result.status, 200, reminderId);
    assert.equal(result.body.reminder.enabled, true);
    assert.ok(result.body.reminder.remote.occurrenceId);
    assert.ok(result.body.reminder.remote.scheduleId);
    return result.body.reminder;
  }

  let linked, replaced, standalone, ambiguous;
  try {
    assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe-import').status, 200);
    linked = createLegacy('linked', due, 'import-live-task');
    replaced = createLegacy('replaced', due, 'import-replaced-task');
    standalone = createLegacy('standalone', due);
    ambiguous = createLegacy('ambiguous', focus, 'import-live-task');
    sourceTime = Date.parse(focus);
    assert.deepEqual(source.service.claimDueDeliveries(10).map((row) => row.occurrence_id), [ambiguous.remote.occurrenceId]);
  } finally { source.service.close(); }

  clock.advance(Date.parse(focus) - Date.parse(at) + 60_000);
  async function replaceTask() {
    const deletedRevision = await changeTask('delete-imported-task', replaced.taskId, priorRevision, 'delete');
    return changeTask('restore-imported-task', replaced.taskId, deletedRevision);
  }
  let restoredRevision = restoreBeforeImport ? await replaceTask() : null;
  assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
  assert.equal((await push.getSubscription(UID, LOWER)).state, 'active');

  async function deliveries() {
    const { rows } = await pool.query(`SELECT reminder_id, installation_id, occurrence_id, schedule_id, due_at,
      reminder_version::int, intent_sequence::int, state
      FROM timetag_push_deliveries WHERE uid=$1 ORDER BY reminder_id, occurrence_id`, [UID]);
    return rows;
  }
  function delivery(reminder, state, version = reminder.remote.version, intentSequence = reminder.remote.intentSequence) {
    return {
      reminder_id: reminder.id, installation_id: LOWER, occurrence_id: reminder.remote.occurrenceId,
      schedule_id: reminder.remote.scheduleId, due_at: new Date(reminder.schedule.nextOccurrenceAt),
      reminder_version: version, intent_sequence: intentSequence, state,
    };
  }
  function reconfirm(reminder, taskRevision, expectedVersion = reminder.remote.version) {
    return {
      installationId: LOWER, operation: 'task-reopen', reminderId: reminder.id,
      taskId: reminder.taskId, taskRevision, expectedVersion, intentSequence: 2, scheduleId: reminder.remote.scheduleId,
    };
  }

  const unchanged = [delivery(ambiguous, 'unknown'), delivery(linked, 'cancelled'),
    delivery(replaced, 'cancelled'), delivery(standalone, 'queued')];
  assert.deepEqual(await deliveries(), unchanged);

  if (!restoreBeforeImport) restoredRevision = await replaceTask();
  async function readReplacedReminder() {
    const { rows } = await pool.query(`SELECT active, version::int, record FROM timetag_push_reminders
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3`, [UID, LOWER, replaced.id]);
    assert.equal(rows.length, 1);
    return rows[0];
  }
  const beforeRejectedRenewal = await readReplacedReminder();
  assert.equal(beforeRejectedRenewal.active, false);
  assert.deepEqual(await push.executeReminderCommand(UID,
    reconfirm(replaced, restoredRevision, beforeRejectedRenewal.version), 'renew-restored-lifetime'), {
    status: 422, body: { kind: 'rejected', code: 'restore_ineligible' },
  }, 'a confirmed revision in a new task lifetime cannot renew the original schedule without an explicit schedule');
  assert.deepEqual(await readReplacedReminder(), beforeRejectedRenewal);
  assert.deepEqual(await push.executeReminderCommand(UID, reconfirm(ambiguous, linkedRevision), 'renew-elapsed-lease'), {
    status: 422, body: { kind: 'rejected', code: 'no-future-occurrence' },
  });
  assert.deepEqual(await deliveries(), unchanged);

  const command = reconfirm(linked, linkedRevision);
  const renewed = await push.executeReminderCommand(UID, command, 'renew-imported-future');
  assert.equal(renewed.status, 200, 'the confirmed live task must renew the imported future occurrence');
  assert.equal(renewed.body.kind, 'success');
  assert.equal(renewed.body.reminder.id, linked.id);
  assert.equal(renewed.body.reminder.taskId, linked.taskId);
  assert.equal(renewed.body.reminder.enabled, true);
  assert.equal(renewed.body.reminder.remote.state, 'active');
  assert.equal(renewed.body.reminder.remote.scheduleId, linked.remote.scheduleId);
  assert.equal(renewed.body.reminder.remote.occurrenceId, linked.remote.occurrenceId);
  assert.equal(renewed.body.reminder.remote.version, linked.remote.version + 1);
  assert.equal(renewed.body.nextOccurrenceAt, due);
  const renewedQueue = [delivery(ambiguous, 'unknown'), delivery(linked, 'queued', linked.remote.version + 1, 2),
    delivery(replaced, 'cancelled'), delivery(standalone, 'queued')];
  assert.deepEqual(await deliveries(), renewedQueue);
  const replay = await push.executeReminderCommand(UID, command, 'renew-imported-future');
  assert.deepEqual(replay, JSON.parse(JSON.stringify(renewed)), 'retry replays the original wire response');
  assert.deepEqual(await deliveries(), renewedQueue, 'retry cannot add or change any occurrence');

  clock.advance(Date.parse(due) - clock.now().valueOf());
  const dueOccurrences = (await push.claimDueDeliveries(10)).map((row) => row.occurrence_id).sort();
  assert.deepEqual(dueOccurrences, [linked.remote.occurrenceId, standalone.remote.occurrenceId].sort());
  assert.deepEqual(await push.claimDueDeliveries(10), [], 'no occurrence is claimable a second time');
}

test('shared Sync re-confirms only the eligible future occurrence of an imported linked reminder', { skip }, (t) => {
  return verifyImportedRenewal(t, false);
});

test('a task restored before import cannot reopen its original linked schedule', { skip }, (t) => {
  return verifyImportedRenewal(t, true);
});

test('an imported linked occurrence hands off locally at due time without re-confirmation', { skip }, async (t) => {
  const { pool, clock, service: syncService } = await createSyncPostgresFixture(t, { at });
  const { rows: [{ server_version_num: serverVersion }] } = await pool.query('SHOW server_version_num');
  assert.equal(Math.floor(Number(serverVersion) / 10000), 16, 'fixture must be PostgreSQL 16');
  const dispatched = [];
  const push = createPostgresPushServiceForTest({
    pool, clock: () => clock.now().valueOf(),
    sendPush: async ({ payload: delivery }) => {
      dispatched.push(delivery.reminderId);
      return { statusCode: 201 };
    },
  });
  await push.migrate();

  const liveTask = 'handoff-live-task', replacedTask = 'handoff-replaced-task';
  const actor = { uid: UID, accountId: UID, verified: true };
  let cursor = null;
  async function writeTask(taskId, operationId, baseRevision = null, kind = 'upsert') {
    const occurredAt = clock.now().toISOString();
    const operation = { operationId, entity: 'task', entityId: taskId, kind, baseRevision, occurredAt };
    if (kind === 'upsert') operation.payload = {
      id: taskId, title: taskId, workspace: 'work', status: 'active', timerMode: 'duration',
      remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: occurredAt,
      pausedTimerRemainderMs: 0, timerStatus: 'paused',
      timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
      createdAt: at, updatedAt: occurredAt,
    };
    const result = await syncService.sync(actor, {
      protocolVersion: 1, expectedUid: UID, deviceId: 'handoff-sync-device', requestId: operationId, cursor,
      operations: [operation],
    });
    assert.equal(result.status, 200, operationId);
    const [ack] = result.body.acknowledgements;
    assert.equal(ack.operationId, operationId);
    assert.equal(ack.entityId, taskId);
    assert.ok(Number.isSafeInteger(ack.revision) && ack.revision > (baseRevision ?? 0));
    assert.ok(result.body.changes.some(({ entityId, revision, deleted }) =>
      entityId === taskId && revision === ack.revision && deleted === (kind === 'delete')), operationId);
    cursor = result.body.cursor;
    return ack.revision;
  }
  const liveRevision = await writeTask(liveTask, 'seed-handoff-task');
  const replacedRevision = await writeTask(replacedTask, 'seed-replaced-task');

  const withdrawnInstallation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const expiringInstallation = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const previousDue = '2026-11-01T06:09:00.000Z';
  const nextDailyDue = '2026-11-02T06:10:00.000Z';
  let sourceTime = Date.parse(at);
  const sourceAttempts = [];
  const source = legacy(t, () => sourceTime, async ({ payload: delivery }) => {
    sourceAttempts.push(delivery.occurrenceId);
    return { statusCode: 429 };
  });
  const schedule = (instant, cadence = 'once') => ({
    cadence, localDate: instant.slice(0, 10), localTime: instant.slice(11, 16),
    timeZone: 'UTC', nextOccurrenceAt: instant,
  });
  function legacyCommand(installationId, reminderId, taskId, operation, fields) {
    const result = source.service.executeReminderCommand(UID, {
      installationId, reminderId, taskId, operation, ...fields,
    }, `${operation}-${reminderId}`);
    assert.equal(result.status, 200, `${operation} ${reminderId}`);
    assert.equal(result.body.reminder.id, reminderId);
    assert.ok(result.body.reminder.remote.occurrenceId);
    return result.body.reminder.remote;
  }
  const create = (installationId, reminderId, taskId, instant, cadence) =>
    legacyCommand(installationId, reminderId, taskId, 'create', { schedule: schedule(instant ?? due, cadence), intentSequence: 1 });
  let prior, handoff, cancelled, replaced, quiet, withdrawn, unrelated, ambiguous, attempted, expiring, daily;
  try {
    for (const installationId of [LOWER, UPPER, withdrawnInstallation]) {
      assert.equal(source.service.putSubscription(UID, installationId, payload, `subscribe-${installationId}`).status, 200);
    }
    assert.equal(source.service.putSubscription(UID, expiringInstallation, {
      consent: true, subscription: { ...subscription, expirationTime: Date.parse(due) },
    }, 'subscribe-expiring').status, 200);
    prior = create(LOWER, 'handoff', liveTask, previousDue);
    handoff = legacyCommand(LOWER, 'handoff', liveTask, 'update', {
      schedule: schedule(due), expectedVersion: prior.version, intentSequence: 2,
    });
    assert.equal(handoff.scheduleId, prior.scheduleId);
    assert.notEqual(handoff.occurrenceId, prior.occurrenceId);
    cancelled = create(LOWER, 'cancelled', liveTask);
    legacyCommand(LOWER, 'cancelled', liveTask, 'cancel', { expectedVersion: cancelled.version, intentSequence: 2 });
    replaced = create(LOWER, 'replaced', replacedTask);
    quiet = create(UPPER, 'quiet', liveTask);
    withdrawn = create(withdrawnInstallation, 'withdrawn', liveTask);
    expiring = create(expiringInstallation, 'expiring', liveTask);
    daily = create(LOWER, 'daily', liveTask, due, 'daily');
    unrelated = create(LOWER, 'unrelated', undefined);
    ambiguous = create(LOWER, 'ambiguous', liveTask, focus);
    attempted = create(LOWER, 'attempted', liveTask, focus);
    sourceTime = Date.parse(focus);
    const sourceClaims = source.service.claimDueDeliveries(10);
    assert.deepEqual(sourceClaims.map(({ occurrence_id }) => occurrence_id).sort(), [ambiguous.occurrenceId, attempted.occurrenceId].sort());
    await source.service.recordDeliveryResult(sourceClaims.find(({ occurrence_id }) => occurrence_id === attempted.occurrenceId));
    assert.deepEqual(sourceAttempts, [attempted.occurrenceId]);
  } finally { source.service.close(); }

  const sourceExpected = new Map([
    [prior.occurrenceId, 'cancelled'], [handoff.occurrenceId, 'queued'], [cancelled.occurrenceId, 'cancelled'],
    [replaced.occurrenceId, 'queued'], [quiet.occurrenceId, 'queued'], [withdrawn.occurrenceId, 'queued'],
    [unrelated.occurrenceId, 'queued'], [ambiguous.occurrenceId, 'leased'],
    [attempted.occurrenceId, 'queued'], [expiring.occurrenceId, 'queued'], [daily.occurrenceId, 'queued'],
  ]);
  const db = new DatabaseSync(source.filename, { readOnly: true });
  const ownership = (rows) => new Map(rows.map(({ occurrence_id, state }) => [occurrence_id, state]));
  try {
    assert.deepEqual(ownership(db.prepare('SELECT occurrence_id,state FROM deliveries WHERE account_id=?').all(UID)), sourceExpected);
    assert.equal(db.prepare('SELECT attempt FROM deliveries WHERE account_id=? AND occurrence_id=?')
      .get(UID, attempted.occurrenceId).attempt, 1, 'the source queue holds a real provider retry');
  } finally { db.close(); }

  // The destination clock is 30 seconds behind the legacy worker. The source
  // retry is still future on the destination clock, but it was already attempted.
  clock.advance(Date.parse(focus) - Date.parse(at) - 30_000);
  const clockEvidence = legacyClockEvidence(source, Date.parse(focus));
  assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir, clockEvidence }), { imported: true });
  const deliveries = async () => ownership((await pool.query(
    'SELECT occurrence_id,state FROM timetag_push_deliveries WHERE uid=$1', [UID],
  )).rows);
  const imported = new Map(sourceExpected);
  for (const occurrence of [handoff, replaced, quiet, withdrawn, expiring, daily]) {
    imported.set(occurrence.occurrenceId, 'cancelled');
  }
  imported.set(ambiguous.occurrenceId, 'unknown');
  imported.set(attempted.occurrenceId, 'unknown');
  assert.deepEqual(await deliveries(), imported, 'import cancels the linked future queue but preserves existing cancellation and ambiguity');
  assert.equal((await push.getSubscription(UID, LOWER)).state, 'active');
  assert.equal((await push.putFocus(UID, UPPER, '2026-11-01T06:11:00.000Z', 'quiet-during-handoff')).status, 200);
  assert.equal((await push.getSubscription(UID, withdrawnInstallation)).state, 'active');
  assert.equal((await push.deleteSubscription(UID, withdrawnInstallation, 'withdraw-handoff')).status, 204);
  assert.equal((await push.getSubscription(UID, withdrawnInstallation)).state, 'inactive');
  const deletedRevision = await writeTask(replacedTask, 'delete-handoff-task', replacedRevision, 'delete');

  const fallback = async (reminderId, occurredAt = due, installationId = LOWER) => {
    const response = await push.fallbackForLocalDelivery(UID, { installationId, reminderId, occurredAt });
    assert.equal(response.status, 200);
    return response.body.state;
  };
  clock.advance(30_000);
  assert.equal(await fallback('attempted', focus), 'remote', 'a queued source retry cannot become locally owned');
  clock.advance(Date.parse(due) - clock.now().valueOf() - 1);
  assert.ok(['pending', 'remote'].includes(await fallback('handoff')), 'no local grant before the exact due time');
  assert.deepEqual(await deliveries(), imported, 'early arbitration does not consume the occurrence');
  assert.deepEqual(await push.claimDueDeliveries(10), []);
  assert.equal((await push.getSubscription(UID, expiringInstallation)).state, 'active');
  clock.advance(1);
  assert.equal(await fallback('handoff', previousDue), 'remote', 'an older cancellation on the same schedule stays remote');
  assert.equal(await fallback('handoff', '2026-11-01T06:09:30.000Z'), 'remote', 'an unrecorded instant cannot hand off');
  assert.equal(await fallback('cancelled'), 'remote', 'an explicit SQLite cancellation stays remote');
  assert.equal(await fallback('replaced'), 'remote', 'a deleted task cannot hand off an imported occurrence');
  await writeTask(replacedTask, 'restore-handoff-task', deletedRevision);
  assert.equal(await fallback('replaced'), 'remote', 'restoration cannot revive an imported occurrence from the old lifetime');
  assert.equal(await fallback('ambiguous', focus), 'pending', 'the imported lease retains uncertain remote ownership');
  assert.equal(await fallback('quiet', due, UPPER), 'remote', 'Focus prevents a local grant for an imported occurrence');
  assert.equal(await fallback('withdrawn', due, withdrawnInstallation), 'remote', 'withdrawn consent prevents a local grant');
  assert.equal((await push.getSubscription(UID, expiringInstallation)).state, 'inactive');
  assert.equal(await fallback('expiring', due, expiringInstallation), 'remote', 'subscription expiry prevents a local grant');
  assert.deepEqual(await deliveries(), imported, 'refused requests do not grant any recorded occurrence or insert an absent one');

  assert.equal(await fallback('handoff'), 'local', 'a live unchanged task can hand off the exact import-cancelled occurrence at due without a renewal');
  const handedOff = new Map(imported).set(handoff.occurrenceId, 'local');
  assert.deepEqual(await deliveries(), handedOff, 'the handoff records local ownership only for the exact occurrence');
  assert.equal(await fallback('handoff'), 'local', 'replay reports the same local grant');
  assert.deepEqual(await deliveries(), handedOff, 'replay cannot create a second delivery');

  const claimed = await push.claimDueDeliveries(10);
  assert.deepEqual(claimed.map(({ occurrence_id }) => occurrence_id), [unrelated.occurrenceId], 'only the unrelated queue remains claimable');
  await push.recordDeliveryResult(claimed[0]);
  assert.deepEqual(dispatched, ['unrelated'], 'the worker dispatches only the unrelated control');
  assert.deepEqual(await push.claimDueDeliveries(10), []);
  handedOff.set(unrelated.occurrenceId, 'sent');
  assert.deepEqual(await deliveries(), handedOff);

  // The late admission wins the account lock first. It can queue tomorrow
  // while today's skipped occurrence is still fresh and browser-owned.
  clock.advance(1);
  const reopen = {
    installationId: LOWER, operation: 'task-reopen', reminderId: 'daily', taskId: liveTask,
    taskRevision: liveRevision, expectedVersion: daily.version, intentSequence: 2, scheduleId: daily.scheduleId,
  };
  const renewed = await push.executeReminderCommand(UID, reopen, 'renew-daily-after-due');
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.kind, 'success');
  assert.equal(renewed.body.reminder.remote.scheduleId, daily.scheduleId);
  assert.equal(renewed.body.nextOccurrenceAt, nextDailyDue);
  const nextDailyOccurrence = `${daily.scheduleId}:${nextDailyDue}`;
  assert.equal(renewed.body.reminder.remote.occurrenceId, nextDailyOccurrence);
  handedOff.set(nextDailyOccurrence, 'queued');
  assert.deepEqual(await deliveries(), handedOff, 'only the future recurrence is newly queued');
  assert.equal(await fallback('daily'), 'local', 'a late renewal cannot take away local ownership of the skipped due occurrence');
  handedOff.set(daily.occurrenceId, 'local');
  assert.deepEqual(await push.executeReminderCommand(UID, reopen, 'renew-daily-after-due'), JSON.parse(JSON.stringify(renewed)));
  assert.equal(await fallback('daily'), 'local', 'both replays preserve the old local grant and the new remote queue');
  assert.deepEqual(await deliveries(), handedOff);
  assert.deepEqual(await push.claimDueDeliveries(10), []);

  clock.advance(75_000);
  assert.equal(await fallback('handoff'), 'remote', 'an import grant is no longer usable after 75 seconds');
  assert.equal(await fallback('daily'), 'remote', 'a late renewal does not extend the skipped occurrence window');
  clock.advance(Date.parse(nextDailyDue) - clock.now().valueOf());
  const nextClaims = await push.claimDueDeliveries(10);
  assert.deepEqual(nextClaims.map(({ occurrence_id }) => occurrence_id), [nextDailyOccurrence]);
  await push.recordDeliveryResult(nextClaims[0]);
  assert.deepEqual(dispatched, ['unrelated', 'daily'], 'only the future daily occurrence reaches the worker');
  assert.deepEqual(await push.claimDueDeliveries(10), []);
});

async function linkedImportFixture(t) {
  const { pool, clock, service: sync } = await createSyncPostgresFixture(t, { at });
  const { rows: [{ server_version_num: serverVersion }] } = await pool.query('SHOW server_version_num');
  assert.equal(Math.floor(Number(serverVersion) / 10000), 16, 'fixture must be PostgreSQL 16');
  const sent = [];
  const push = createPostgresPushServiceForTest({
    pool, clock: () => clock.now().valueOf(),
    sendPush: async ({ payload }) => { sent.push(payload.occurrenceId); return { statusCode: 201 }; },
  });
  await push.migrate();
  const taskId = 'import-active-task';
  const task = {
    id: taskId, title: taskId, workspace: 'work', status: 'active', timerMode: 'duration',
    remainingSec: 1800, originalDurationSec: 1800, lastTimerUpdateAt: at,
    pausedTimerRemainderMs: 0, timerStatus: 'paused',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    createdAt: at, updatedAt: at,
  };
  const seeded = await sync.sync({ uid: UID, accountId: UID, verified: true }, {
    protocolVersion: 1, expectedUid: UID, deviceId: 'import-active-device', requestId: 'seed-task', cursor: null,
    operations: [{ operationId: 'seed-task', entity: 'task', entityId: taskId, kind: 'upsert', baseRevision: null, occurredAt: at, payload: task }],
  });
  assert.equal(seeded.status, 200);
  assert.equal(seeded.body.acknowledgements.length, 1);
  const [ack] = seeded.body.acknowledgements;
  assert.equal(ack.operationId, 'seed-task');
  assert.equal(ack.entityId, taskId);
  assert.equal(ack.revision, 1);
  assert.ok(seeded.body.changes.some(({ entityId, revision, deleted }) => entityId === taskId && revision === ack.revision && deleted === false));

  function create(source, reminderId, cadence, instant) {
    const schedule = {
      cadence, localDate: instant.slice(0, 10), localTime: instant.slice(11, 16),
      timeZone: 'UTC', nextOccurrenceAt: instant,
    };
    const result = source.service.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'create', reminderId, taskId, intentSequence: 1, schedule,
    }, `create-${reminderId}`);
    assert.equal(result.status, 200, reminderId);
    const reminder = result.body.reminder;
    assert.equal(reminder.id, reminderId);
    assert.equal(reminder.taskId, taskId);
    assert.equal(reminder.remote.occurrenceId, `${reminder.remote.scheduleId}:${instant}`);
    return reminder.remote;
  }
  const renew = (operation, reminderId, remote, fields = {}) => push.executeReminderCommand(UID, {
    installationId: LOWER, operation, reminderId, taskId, taskRevision: ack.revision,
    expectedVersion: remote.version, intentSequence: 2, ...(operation === 'task-reopen' ? { scheduleId: remote.scheduleId } : {}),
    ...fields,
  }, `${operation}-${reminderId}`);
  const fallback = async (reminderId, occurredAt) => {
    const result = await push.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId, occurredAt });
    assert.equal(result.status, 200);
    return result.body.state;
  };
  const deliveries = async () => (await pool.query(`SELECT occurrence_id, state, attempt::int, due_at
    FROM timetag_push_deliveries WHERE uid=$1 AND installation_id=$2 ORDER BY due_at, reminder_id`, [UID, LOWER])).rows;
  return { pool, clock, push, sent, create, renew, fallback, deliveries };
}

function assertFutureRenewal(response, reminderId, remote, future) {
  assert.equal(response.status, 200);
  assert.equal(response.body.kind, 'success');
  const reminder = response.body.reminder;
  assert.equal(reminder.id, reminderId);
  assert.equal(reminder.enabled, true);
  assert.equal(reminder.remote.state, 'active');
  assert.equal(reminder.remote.scheduleId, remote.scheduleId);
  assert.equal(response.body.nextOccurrenceAt, future);
  const occurrenceId = `${remote.scheduleId}:${future}`;
  assert.equal(reminder.remote.occurrenceId, occurrenceId);
  return { occurrence_id: occurrenceId, state: 'queued', attempt: 0, due_at: new Date(future) };
}

for (const [receiptField, description] of [['reminder', 'a cancellation receipt'], ['current', 'a conflict receipt']]) {
  test(`legacy import fences a pruned occurrence known only by ${description}`, { skip }, async (t) => {
    const { pool, clock, make } = await fixture(t);
    const sent = [];
    const push = make(async ({ payload: delivery }) => {
      sent.push(delivery.occurrenceId);
      return { statusCode: 201 };
    });
    const reminderId = 'receipt-only-occurrence';
    const missingDue = '2026-11-02T06:00:00.000Z';
    const nextDue = '2026-11-03T06:00:00.000Z';
    const missingDueMs = Date.parse(missingDue);
    const sourceCalls = [];
    const entered = Promise.withResolvers();
    const providerReply = Promise.withResolvers();
    let sourceTime = Date.parse(at);
    let missingId, replacement, settlement;
    const source = legacy(t, () => sourceTime, async ({ payload: delivery }) => {
      sourceCalls.push(delivery.occurrenceId);
      if (delivery.occurrenceId !== missingId) return { statusCode: 201 };
      entered.resolve(delivery.occurrenceId);
      return providerReply.promise;
    });
    const target = { installationId: LOWER, reminderId };
    const command = (fields, key) => source.service.executeReminderCommand(UID, { ...target, ...fields }, key);
    const cancellation = receiptField === 'reminder';
    const witnessKey = 'receipt-only-witness';
    const witnessStatus = cancellation ? 200 : 409;
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe').status, 200);
      const schedule = utcSchedule(focus, 'daily');
      const created = command({ operation: 'create', schedule }, 'create-first-occurrence');
      assert.equal(created.status, 200);
      const original = created.body.reminder.remote;
      const updated = command({ operation: 'update', schedule, expectedVersion: original.version }, 'update-first-occurrence');
      assert.equal(updated.status, 200);
      const first = updated.body.reminder.remote;
      assert.equal(first.version, original.version + 1);
      missingId = `${first.scheduleId}:${missingDue}`;

      sourceTime = Date.parse(focus);
      const firstClaims = source.service.claimDueDeliveries(10);
      assert.deepEqual(firstClaims.map(({ occurrence_id }) => occurrence_id), [first.occurrenceId]);
      await source.service.recordDeliveryResult(firstClaims[0]);
      assert.equal(legacyOccurrence(source, reminderId, missingId).state, 'queued');

      if (!cancellation) {
        const conflict = command({ operation: 'cancel', expectedVersion: original.version }, witnessKey);
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.kind, 'conflict');
        assert.equal(conflict.body.current.remote.occurrenceId, missingId);
      }

      sourceTime = missingDueMs;
      const missingClaims = source.service.claimDueDeliveries(10);
      assert.deepEqual(missingClaims.map(({ occurrence_id }) => occurrence_id), [missingId]);
      settlement = source.service.recordDeliveryResult(missingClaims[0]);
      assert.equal(await Promise.race([
        entered.promise,
        settlement.then(() => assert.fail('SQLite settled without entering the held provider call')),
      ]), missingId);
      const leased = legacyOccurrence(source, reminderId, missingId);
      assert.deepEqual([leased.state, leased.attempt], ['leased', 0]);

      const db = new DatabaseSync(source.filename);
      try { fillLegacyHistory(db, '2026-11-02T06:10:00.000Z'); } finally { db.close(); }
      let expectedVersion = first.version;
      if (cancellation) {
        const cancelled = command({ operation: 'cancel', expectedVersion }, witnessKey);
        assert.equal(cancelled.status, 200);
        assert.equal(cancelled.body.reminder.enabled, false);
        assert.equal(cancelled.body.reminder.remote.occurrenceId, missingId);
        expectedVersion = cancelled.body.reminder.remote.version;
      }
      const rescheduled = command({
        operation: 'update', schedule: utcSchedule(nextDue, 'daily'), expectedVersion,
      }, 'reschedule-to-distinct-occurrence');
      assertFutureRenewal(rescheduled, reminderId, first, nextDue);
      replacement = rescheduled.body.reminder.remote;
      assert.equal(legacyOccurrence(source, reminderId, missingId), undefined,
        'the legacy write prunes the exact occurrence while its first provider outcome is still held');
      assert.deepEqual(sourceCalls, [first.occurrenceId, missingId]);
    } finally {
      providerReply.resolve({ statusCode: 201 });
      try { await settlement; } finally { source.service.close(); }
    }

    assert.equal(legacyOccurrence(source, reminderId, missingId), undefined);
    const snapshot = new DatabaseSync(source.filename, { readOnly: true });
    try {
      const latest = snapshot.prepare('SELECT record FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?')
        .get(UID, LOWER, reminderId);
      assert.equal(JSON.parse(latest.record).remote.occurrenceId, replacement.occurrenceId);
      const witnesses = snapshot.prepare('SELECT idem_key, status, body FROM receipts WHERE account_id=?').all(UID)
        .flatMap(({ idem_key, status, body }) => {
          const response = JSON.parse(body);
          return ['reminder', 'current'].flatMap((field) => {
            const record = response?.[field];
            if (record?.remote?.occurrenceId !== missingId) return [];
            return [[idem_key, status, field, record.id, record.schedule.nextOccurrenceAt]];
          });
        });
      assert.deepEqual(witnesses, [[witnessKey, witnessStatus, receiptField, reminderId, missingDue]],
        'only the selected writer receipt identifies the pruned occurrence');
    } finally { snapshot.close(); }

    clock.advance(missingDueMs - 1_000 - clock.now().valueOf());
    assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
    const old = () => importedOccurrence(pool, reminderId, missingId);
    const unknown = await old();
    assertUnknownLegacyCancellation(unknown, missingId, missingDue);
    const renewed = await push.executeReminderCommand(UID, {
      ...target, operation: 'update', expectedVersion: replacement.version, scheduleId: replacement.scheduleId,
      schedule: utcSchedule(missingDue, 'daily'),
    }, 'renew-pruned-occurrence');
    const next = assertFutureRenewal(renewed, reminderId, replacement, nextDue);
    clock.advance(1_000);
    const fallback = await push.fallbackForLocalDelivery(UID, { ...target, occurredAt: missingDue });
    assert.deepEqual(fallback, { status: 200, body: { state: 'pending' } });
    assert.deepEqual(await push.claimDueDeliveries(10), [], 'the attempted occurrence cannot be leased after renewal');
    assert.deepEqual(sent, []);

    clock.advance(Date.parse(nextDue) - clock.now().valueOf());
    const claims = await push.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [next.occurrence_id]);
    await push.recordDeliveryResult(claims[0]);
    assert.deepEqual(await push.claimDueDeliveries(10), []);
    assert.deepEqual(sent, [next.occurrence_id]);
    assert.equal((await importedOccurrence(pool, reminderId, next.occurrence_id)).state, 'sent');
    assert.deepEqual(await old(), unknown, 'renewal and successor settlement preserve the exact fence');
  });
}

for (const linked of [false, true]) {
  test(`legacy clock evidence keeps the cancelled first ${linked ? 'linked' : 'standalone'} dispatch unknown`, { skip }, async (t) => {
    const dispatched = [];
    const destination = linked ? await linkedImportFixture(t) : await fixture(t);
    const { pool, clock } = destination;
    const push = linked ? destination.push : destination.make(async ({ payload: delivery }) => {
      dispatched.push(delivery.occurrenceId);
      return { statusCode: 201 };
    });
    const sent = linked ? destination.sent : dispatched;
    const reminderId = 'cancelled-first-dispatch';
    const taskId = linked ? 'import-active-task' : undefined;
    const dueMs = Date.parse(focus);
    const cancellationAt = dueMs - 1_000;
    const tomorrow = '2026-11-02T06:00:00.000Z';
    const schedule = utcSchedule(focus, 'daily');
    const sourceCalls = [];
    const entered = Promise.withResolvers();
    const providerReply = Promise.withResolvers();
    let sourceTime = Date.parse(at);
    let original, cancelled, settlement;
    const source = legacy(t, () => sourceTime, ({ payload: delivery }) => {
      sourceCalls.push(delivery.occurrenceId);
      entered.resolve(delivery.occurrenceId);
      return providerReply.promise;
    });
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'enable-first-dispatch').status, 200);
      if (linked) {
        original = destination.create(source, reminderId, 'daily', focus);
      } else {
        const created = source.service.executeReminderCommand(UID, {
          installationId: LOWER, operation: 'create', reminderId, schedule,
        }, 'create-first-dispatch');
        assert.equal(created.status, 200);
        original = created.body.reminder.remote;
      }
      assert.equal(original.occurrenceId, `${original.scheduleId}:${focus}`);
      sourceTime = dueMs;
      const claims = source.service.claimDueDeliveries(10);
      assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [original.occurrenceId]);
      settlement = source.service.recordDeliveryResult(claims[0]);
      const dispatchedId = await Promise.race([
        entered.promise,
        settlement.then(() => assert.fail('SQLite settled without entering the provider stub')),
      ]);
      assert.equal(dispatchedId, original.occurrenceId);
      const leased = legacyOccurrence(source, reminderId, original.occurrenceId);
      assert.deepEqual([leased.state, leased.attempt, leased.next_attempt_at], ['leased', 0, dueMs]);
      assert.ok(leased.lease_token && leased.lease_until > dueMs);

      sourceTime = cancellationAt;
      const result = source.service.executeReminderCommand(UID, {
        installationId: LOWER, operation: 'cancel', reminderId, expectedVersion: original.version,
        ...(linked && { taskId, intentSequence: 2 }),
      }, 'cancel-first-dispatch');
      assert.equal(result.status, 200);
      assert.equal(result.body.reminder.enabled, false);
      cancelled = result.body.reminder.remote;
      assert.equal(cancelled.version, original.version + 1);
      assert.equal(cancelled.occurrenceId, original.occurrenceId);
      assert.deepEqual({ ...legacyOccurrence(source, reminderId, original.occurrenceId) }, {
        state: 'cancelled', attempt: 0, lease_token: null, lease_until: null, next_attempt_at: dueMs, due_at: dueMs,
      }, 'cancellation clears the first lease while the provider result is held');
    } finally {
      providerReply.resolve({ statusCode: 201 });
      try { await settlement; } finally { source.service.close(); }
    }
    assert.deepEqual(sourceCalls, [original.occurrenceId]);
    assert.equal(legacyOccurrence(source, reminderId, original.occurrenceId).state, 'cancelled',
      'the late provider result does not rewrite the cancelled row');

    const clockEvidence = { ...legacyClockEvidence(source, cancellationAt), continuous: false };
    const input = { dataDir: source.dataDir, clockEvidence };
    clock.advance(cancellationAt - 1_000 - clock.now().valueOf());
    assert.ok(clock.now().valueOf() < cancellationAt && cancellationAt < dueMs);
    assert.deepEqual(await push.importLegacy(input), { imported: true });
    const old = () => importedOccurrence(pool, reminderId, original.occurrenceId);
    const unknown = await old();
    assertUnknownLegacyCancellation(unknown, original.occurrenceId, focus);

    await pool.query(`INSERT INTO timetag_push_deliveries(uid, installation_id, reminder_id, occurrence_id, schedule_id,
      due_at, reminder_version, attempt, next_attempt_at, state)
      SELECT $1,$2,'pressure-' || n,'pressure-' || n,$3,$4,1,1,$4,'sent' FROM generate_series(1,4096) AS n`,
    [UID, LOWER, original.scheduleId, new Date(due)]);
    const fields = { scheduleId: original.scheduleId, schedule, intentSequence: 3 };
    const renewed = linked
      ? await destination.renew('update', reminderId, cancelled, fields)
      : await push.executeReminderCommand(UID, {
        installationId: LOWER, operation: 'update', reminderId, expectedVersion: cancelled.version, ...fields,
      }, 'renew-first-dispatch');
    const next = assertFutureRenewal(renewed, reminderId, original, tomorrow);
    assert.deepEqual(await old(), unknown, 'same-target renewal preserves the old uncertainty under retention pressure');
    assert.deepEqual(await push.importLegacy(input), { imported: false, reason: 'already-imported' });
    assert.deepEqual(await old(), unknown);

    async function assertNoLocalGrant() {
      const result = await push.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId, occurredAt: focus });
      assert.equal(result.status, 200);
      assert.ok(['remote', 'pending'].includes(result.body.state), 'the exact old occurrence cannot be granted locally');
    }
    clock.advance(dueMs - clock.now().valueOf());
    await assertNoLocalGrant();
    assert.deepEqual(await push.claimDueDeliveries(10), []);
    assert.deepEqual(sent, []);

    clock.advance(Date.parse(tomorrow) - clock.now().valueOf());
    const claims = await push.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [next.occurrence_id]);
    await push.recordDeliveryResult(claims[0]);
    assert.deepEqual(await push.claimDueDeliveries(10), []);
    assert.deepEqual(sent, [next.occurrence_id], 'the distinct later occurrence reaches the destination provider stub once');
    assert.equal((await importedOccurrence(pool, reminderId, next.occurrence_id)).state, 'sent');
    const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM timetag_push_deliveries
      WHERE uid=$1 AND state='sent'`, [UID]);
    assert.equal(n, 4096, 'settling the successor exercises ordinary terminal retention');
    await assertNoLocalGrant();
    assert.deepEqual(await old(), unknown);
  });
}

for (const first of ['fallback', 'update']) {
  test(`imported daily keeps its due local handoff across a schedule-less update (${first} first)`, { skip }, async (t) => {
    const { clock, push, sent, create, renew, fallback, deliveries } = await linkedImportFixture(t);
    const source = legacy(t);
    let daily;
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe').status, 200);
      daily = create(source, 'daily', 'daily', due);
    } finally { source.service.close(); }
    assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
    const today = { occurrence_id: daily.occurrenceId, state: 'cancelled', attempt: 0, due_at: new Date(due) };
    assert.deepEqual(await deliveries(), [today]);

    clock.advance(Date.parse(due) - clock.now().valueOf() + 1);
    if (first === 'fallback') {
      assert.equal(await fallback('daily', due), 'local');
      today.state = 'local';
      assert.deepEqual(await deliveries(), [today]);
    }
    const tomorrow = '2026-11-02T06:10:00.000Z';
    const updated = await renew('update', 'daily', daily);
    const next = assertFutureRenewal(updated, 'daily', daily, tomorrow);
    assert.deepEqual(await deliveries(), [today, next], 'the update queues only tomorrow and keeps today intact');
    assert.equal(await fallback('daily', due), 'local', 'today is eligible whether fallback runs before or after the update');
    today.state = 'local';
    assert.deepEqual(await renew('update', 'daily', daily), JSON.parse(JSON.stringify(updated)));
    assert.equal(await fallback('daily', due), 'local');
    assert.deepEqual(await deliveries(), [today, next], 'replays keep one local today and one remote tomorrow');
    assert.deepEqual(await push.claimDueDeliveries(10), []);

    clock.advance(Date.parse(tomorrow) - clock.now().valueOf());
    const claims = await push.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [next.occurrence_id]);
    await push.recordDeliveryResult(claims[0]);
    assert.deepEqual(sent, [next.occurrence_id]);
    assert.deepEqual(await push.claimDueDeliveries(10), []);
  });
}

for (const [name, outcome] of [
  ['timeout', Object.assign(new Error('provider timeout'), { code: 'ETIMEDOUT' })],
  ['reset', Object.assign(new Error('provider reset'), { code: 'ECONNRESET' })],
  ['503', { statusCode: 503 }],
]) {
  test(`imported ${name} retry cannot reopen the attempted occurrence under clock skew`, { skip }, async (t) => {
    const { pool, clock, push, sent, create, renew, fallback, deliveries } = await linkedImportFixture(t);
    let sourceTime = Date.parse(at);
    const attempts = [];
    const source = legacy(t, () => sourceTime, async ({ payload }) => {
      attempts.push(payload.occurrenceId);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    let daily, once;
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe').status, 200);
      daily = create(source, 'daily', 'daily', focus);
      once = create(source, 'once', 'once', focus);
      sourceTime = Date.parse(focus);
      const expectedIds = [daily.occurrenceId, once.occurrenceId].sort();
      const claims = source.service.claimDueDeliveries(10);
      assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id).sort(), expectedIds);
      for (const claim of claims) await source.service.recordDeliveryResult(claim);
      assert.deepEqual(attempts.sort(), expectedIds);
    } finally { source.service.close(); }

    const db = new DatabaseSync(source.filename, { readOnly: true });
    let retryAt;
    try {
      const rows = db.prepare(`SELECT occurrence_id, state, attempt, next_attempt_at FROM deliveries
        WHERE account_id=? ORDER BY reminder_id`).all(UID);
      assert.deepEqual(rows.map(({ occurrence_id, state, attempt }) => [occurrence_id, state, attempt]), [
        [daily.occurrenceId, 'queued', 1], [once.occurrenceId, 'queued', 1],
      ], 'SQLite retained both real attempts as retries');
      assert.ok(rows.every(({ next_attempt_at }) => next_attempt_at > sourceTime && next_attempt_at <= sourceTime + 75_000));
      retryAt = Math.max(...rows.map(({ next_attempt_at }) => next_attempt_at));
    } finally { db.close(); }

    clock.advance(sourceTime - clock.now().valueOf() - 30_000);
    assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
    const imported = await deliveries();
    assert.deepEqual(imported.map(({ occurrence_id, attempt, due_at }) => [occurrence_id, attempt, due_at.toISOString()]), [
      [daily.occurrenceId, 1, focus], [once.occurrenceId, 1, focus],
    ]);
    assert.ok(imported.every(({ state }) => state === 'unknown' || state === 'cancelled'), 'attempted history is remote-owned after import');
    const activeOnce = async () => (await pool.query(`SELECT active FROM timetag_push_reminders
      WHERE uid=$1 AND installation_id=$2 AND reminder_id='once'`, [UID, LOWER])).rows;
    assert.deepEqual(await activeOnce(), [{ active: false }]);

    const refused = await renew('task-reopen', 'once', once);
    if (refused.status === 200) {
      assert.equal(refused.body.kind, 'success');
      assert.equal(refused.body.reminder.id, 'once');
      assert.equal(refused.body.reminder.enabled, false, 'an attempted Once cannot be reported as enabled');
      assert.notEqual(refused.body.reminder.remote.state, 'active');
    } else {
      assert.equal(refused.status, 422);
      assert.equal(refused.body.kind, 'rejected');
      assert.ok(['no-future-occurrence', 'restore_ineligible'].includes(refused.body.code));
    }
    assert.deepEqual(await activeOnce(), [{ active: false }]);
    assert.deepEqual(await deliveries(), imported, 'refusing Once keeps the imported attempt intact');

    const tomorrow = '2026-11-02T06:00:00.000Z';
    const next = assertFutureRenewal(await renew('task-reopen', 'daily', daily), 'daily', daily, tomorrow);
    assert.deepEqual(await deliveries(), [...imported, next], 'reopen queues only the next unattempted recurrence');

    clock.advance(retryAt - clock.now().valueOf());
    for (const reminderId of ['daily', 'once']) {
      const state = await fallback(reminderId, focus);
      assert.ok(['remote', 'pending'].includes(state), `attempted ${reminderId} cannot receive a local grant`);
    }
    assert.deepEqual(await deliveries(), [...imported, next], 'attempt evidence survives both fallback requests');
    assert.deepEqual(await push.claimDueDeliveries(10), [], 'neither old retry may be leased past its backoff');
    assert.deepEqual(sent, []);

    clock.advance(Date.parse(tomorrow) - clock.now().valueOf());
    const claims = await push.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [next.occurrence_id]);
    await push.recordDeliveryResult(claims[0]);
    assert.deepEqual(sent, [next.occurrence_id]);
    assert.deepEqual(await push.claimDueDeliveries(10), []);
  });
}

async function verifyStandaloneTimeoutImport(t, sourceState) {
  const { pool, clock } = await createSyncPostgresFixture(t, { at });
  const sent = [];
  const push = createPostgresPushServiceForTest({
    pool, clock: () => clock.now().valueOf(),
    sendPush: async ({ payload }) => { sent.push(payload.occurrenceId); return { statusCode: 201 }; },
  });
  await push.migrate();

  const reminderId = 'standalone-daily';
  const schedule = { cadence: 'daily', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: focus };
  const tomorrow = '2026-11-02T06:00:00.000Z';
  let sourceTime = Date.parse(at);
  const sourceAttempts = [];
  const source = legacy(t, () => sourceTime, async ({ payload }) => {
    // The provider may have accepted the message before the response was lost.
    sourceAttempts.push(payload.occurrenceId);
    throw Object.assign(new Error('provider timeout'), { code: 'ETIMEDOUT' });
  });
  let remote, cancelledVersion, retryAt, nextId;
  function readAttempt(db) {
    return db.prepare(`SELECT state, attempt, next_attempt_at FROM deliveries
      WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=?`)
      .get(UID, LOWER, reminderId, remote.occurrenceId);
  }
  async function pollSource() {
    const claims = source.service.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [remote.occurrenceId]);
    await source.service.recordDeliveryResult(claims[0]);
  }
  try {
    assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe').status, 200);
    const created = source.service.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'create', reminderId, schedule,
    }, 'create-standalone');
    assert.equal(created.status, 200);
    assert.equal(created.body.reminder.id, reminderId);
    remote = created.body.reminder.remote;
    assert.ok(remote.scheduleId);
    assert.equal(remote.occurrenceId, `${remote.scheduleId}:${focus}`);
    nextId = `${remote.scheduleId}:${tomorrow}`;
    sourceTime = Date.parse(focus);
    await pollSource();
    assert.deepEqual(sourceAttempts, [remote.occurrenceId]);

    const snapshot = new DatabaseSync(source.filename, { readOnly: true });
    try {
      const retry = readAttempt(snapshot);
      assert.ok(retry, 'the exact attempted occurrence is present in SQLite');
      assert.deepEqual([retry.state, retry.attempt], ['queued', 1]);
      retryAt = retry.next_attempt_at;
      assert.ok(retryAt > sourceTime && retryAt < sourceTime + 75_000,
        'the source backoff expires inside the dispatch freshness window');

      if (sourceState === 'cancelled') {
        const cancelled = source.service.executeReminderCommand(UID, {
          installationId: LOWER, operation: 'cancel', reminderId, expectedVersion: remote.version,
        }, 'cancel-standalone');
        assert.equal(cancelled.status, 200);
        assert.equal(cancelled.body.reminder.enabled, false);
        cancelledVersion = cancelled.body.reminder.remote.version;
      } else if (sourceState === 'failed') {
        sourceTime = retryAt;
        await pollSource();
        const retry = readAttempt(snapshot);
        assert.deepEqual([retry.state, retry.attempt], ['queued', 2]);
        assert.ok(retry.next_attempt_at > sourceTime && retry.next_attempt_at < Date.parse(focus) + 75_000);
        sourceTime = retry.next_attempt_at;
        await pollSource();
        assert.deepEqual(sourceAttempts, Array(3).fill(remote.occurrenceId));
      } else if (sourceState === 'suppressed') {
        assert.equal(source.service.putFocus(UID, LOWER, '2026-11-01T06:01:00.000Z', 'set-quiet').status, 200);
        sourceTime = retryAt;
        await pollSource();
        assert.equal(source.service.putFocus(UID, LOWER, null, 'clear-quiet').status, 200);
      } else if (sourceState === 'missed') {
        sourceTime = Date.parse(focus) + 76_000;
        await pollSource();
      }
      if (sourceState !== 'failed') assert.deepEqual(sourceAttempts, [remote.occurrenceId]);
    } finally { snapshot.close(); }
  } finally { source.service.close(); }

  const db = new DatabaseSync(source.filename);
  const attempt = sourceState === 'failed' ? 2 : 1;
  try {
    const row = readAttempt(db);
    assert.ok(row, 'the source has retained the exact attempted occurrence');
    assert.deepEqual([row.state, row.attempt], [sourceState, attempt]);
    const successor = db.prepare(`SELECT occurrence_id, state, attempt FROM deliveries
      WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id<>?`)
      .all(UID, LOWER, reminderId, remote.occurrenceId);
    const consumed = ['failed', 'suppressed', 'missed'].includes(sourceState);
    assert.deepEqual(successor.map(({ occurrence_id, state, attempt }) => [occurrence_id, state, attempt]),
      consumed ? [[nextId, 'queued', 0]] : []);
    fillLegacyHistory(db, '2026-11-01T06:20:00.000Z');
  } finally { db.close(); }

  const terminalCount = async () => (await pool.query(`SELECT count(*)::int AS n
    FROM timetag_push_deliveries WHERE uid=$1 AND state='sent'`, [UID])).rows[0].n;
  const poll = async () => {
    const claims = await push.claimDueDeliveries(10);
    for (const claim of claims) await push.recordDeliveryResult(claim);
    return claims.map(({ occurrence_id }) => occurrence_id);
  };
  const importAt = Date.parse(focus) - (sourceState === 'cancelled' ? 1_000 : 0);
  clock.advance(importAt - clock.now().valueOf());
  assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
  assert.equal(await terminalCount(), 4096, 'the imported ordinary terminal history fills the retention cap');
  let renewed;
  if (sourceState === 'cancelled') {
    // A lagging destination clock still accepts today's schedule time as input.
    renewed = await push.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'update', reminderId, schedule,
      scheduleId: remote.scheduleId, expectedVersion: cancelledVersion,
    }, 'renew-standalone');
    assert.equal(renewed.status, 200);
  }
  const checkAt = sourceState === 'failed' ? sourceTime : retryAt;
  clock.advance(checkAt - clock.now().valueOf());
  const replayClaims = await poll();
  assert.deepEqual(sent, [], 'PostgreSQL must not send the occurrence attempted by SQLite after its backoff');
  assert.deepEqual(replayClaims, [], 'the old retry cannot acquire a lease');
  if (renewed) assertFutureRenewal(renewed, reminderId, remote, tomorrow);

  async function assertNoLocalGrant() {
    const fallback = await push.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId, occurredAt: focus });
    assert.equal(fallback.status, 200);
    assert.ok(['remote', 'pending'].includes(fallback.body.state), 'the uncertain attempt cannot grant local delivery');
  }
  await assertNoLocalGrant();

  clock.advance(Date.parse(tomorrow) - clock.now().valueOf());
  assert.deepEqual(await poll(), [nextId], 'the next standalone recurrence is still eligible');
  assert.deepEqual(await poll(), []);
  assert.deepEqual(sent, [nextId], 'only the next recurrence is sent, exactly once');

  const { rows } = await pool.query(`SELECT occurrence_id, state, attempt FROM timetag_push_deliveries
    WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id IN ($4,$5) ORDER BY due_at`,
  [UID, LOWER, reminderId, remote.occurrenceId, nextId]);
  assert.deepEqual(rows.map(({ occurrence_id, state }) => [occurrence_id, state]), [
    [remote.occurrenceId, 'unknown'], [nextId, 'sent'],
  ], 'the expired uncertain attempt is retained alongside its accepted successor');
  assert.equal(rows[0].attempt, attempt);
  assert.equal(await terminalCount(), 4096, 'settling the successor prunes ordinary history at the cap');
  await assertNoLocalGrant();
}

test('standalone SQLite timeout retry is never sent again after import', { skip }, (t) => {
  return verifyStandaloneTimeoutImport(t, 'queued');
});

for (const state of ['cancelled', 'failed', 'suppressed', 'missed']) {
  test(`standalone SQLite timeout followed by ${state} retains its delivery uncertainty`, { skip }, (t) => {
    return verifyStandaloneTimeoutImport(t, state);
  });
}

for (const cadence of ['daily', 'once']) {
  test(`standalone explicit reschedule under import clock skew preserves ${cadence} delivery history`, { skip }, async (t) => {
    const { pool, clock, make } = await fixture(t);
    const sourceSends = [];
    const destinationSends = [];
    const push = make(async ({ payload: delivery }) => {
      destinationSends.push(delivery.occurrenceId);
      return { statusCode: 201 };
    });
    const reminderId = 'standalone-reschedule';
    const schedule = utcSchedule(focus, cadence);
    const tomorrow = '2026-11-02T06:00:00.000Z';
    let sourceTime = Date.parse(at);
    const source = legacy(t, () => sourceTime, async ({ payload: delivery }) => {
      sourceSends.push(delivery.occurrenceId);
      return { statusCode: 201 };
    });
    let original;
    try {
      assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe-reschedule').status, 200);
      const created = source.service.executeReminderCommand(UID, {
        installationId: LOWER, operation: 'create', reminderId, schedule,
      }, 'create-reschedule');
      assert.equal(created.status, 200);
      original = created.body.reminder.remote;
      assert.equal(original.occurrenceId, `${original.scheduleId}:${focus}`);
      sourceTime = Date.parse(focus);
      const claims = source.service.claimDueDeliveries(10);
      assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [original.occurrenceId]);
      await source.service.recordDeliveryResult(claims[0]);
    } finally { source.service.close(); }
    assert.deepEqual(sourceSends, [original.occurrenceId]);
    assert.equal(legacyOccurrence(source, reminderId, original.occurrenceId).state, 'sent');
    const nextId = `${original.scheduleId}:${tomorrow}`;
    if (cadence === 'daily') assert.equal(legacyOccurrence(source, reminderId, nextId).state, 'queued');

    clock.advance(sourceTime - 30_000 - clock.now().valueOf());
    assert.ok(clock.now().valueOf() < sourceTime, 'the consumed occurrence still looks future to the destination');
    assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
    const reminder = async () => (await pool.query(`SELECT task_id, schedule_id, version, active, record, updated_at
      FROM timetag_push_reminders WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3`, [UID, LOWER, reminderId])).rows;
    const deliveries = async () => (await pool.query(`SELECT occurrence_id, state, attempt, due_at, reminder_version,
      next_attempt_at, lease_token, lease_until, last_error FROM timetag_push_deliveries
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 ORDER BY due_at`, [UID, LOWER, reminderId])).rows;
    const beforeReminder = await reminder();
    assert.equal(beforeReminder.length, 1);
    assert.equal(beforeReminder[0].task_id, null, 'the imported reminder has no linked-task arbitration');
    assert.equal(beforeReminder[0].active, cadence === 'daily');
    assert.equal(Number(beforeReminder[0].version), original.version);
    const beforeDeliveries = await deliveries();
    const expectedRows = [[original.occurrenceId, 'sent', focus]];
    if (cadence === 'daily') expectedRows.push([nextId, 'queued', tomorrow]);
    assert.deepEqual(beforeDeliveries.map(({ occurrence_id, state, due_at }) => [occurrence_id, state, due_at.toISOString()]),
      expectedRows, 'import retained the exact consumed occurrence and only the eligible successor');

    const updated = await push.executeReminderCommand(UID, {
      installationId: LOWER, operation: 'update', reminderId, schedule,
      scheduleId: original.scheduleId, expectedVersion: original.version,
    }, 'update-reschedule');
    if (cadence === 'once') {
      assert.deepEqual(updated, { status: 422, body: { kind: 'rejected', code: 'no-future-occurrence' } },
        'the exhausted standalone one-time schedule rejects the explicit reschedule');
      assert.deepEqual(await reminder(), beforeReminder, 'rejection preserves the reminder and version');
      assert.deepEqual(await deliveries(), beforeDeliveries, 'rejection preserves delivery history and the empty queue');
    } else {
      const next = assertFutureRenewal(updated, reminderId, original, tomorrow);
      assert.equal(updated.body.reminder.remote.version, original.version + 1);
      const after = await deliveries();
      assert.deepEqual(after.map(({ occurrence_id, state, attempt, due_at }) => ({ occurrence_id, state, attempt, due_at })),
        [{ occurrence_id: original.occurrenceId, state: 'sent', attempt: beforeDeliveries[0].attempt, due_at: new Date(focus) }, next]);
      assert.deepEqual(after[0], beforeDeliveries[0], 'reschedule preserves the full consumed delivery row');
    }

    clock.advance(sourceTime - clock.now().valueOf());
    assert.deepEqual(await push.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId, occurredAt: focus }),
      { status: 200, body: { state: 'remote' } });
    assert.deepEqual(await push.claimDueDeliveries(10), [], 'the consumed occurrence remains unclaimable at its due time');
    assert.deepEqual(destinationSends, []);
    if (cadence === 'daily') {
      clock.advance(Date.parse(tomorrow) - clock.now().valueOf());
      const claims = await push.claimDueDeliveries(10);
      assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [nextId]);
      await push.recordDeliveryResult(claims[0]);
      assert.deepEqual(await push.claimDueDeliveries(10), []);
      assert.deepEqual(destinationSends, [nextId], 'only the distinct future occurrence reaches the destination sender');
      assert.equal((await importedOccurrence(pool, reminderId, nextId)).state, 'sent');
    }
  });
}

async function verifyFullHistoryImport(t, cancellation) {
  const { pool, clock, push, sent, create, renew, fallback, deliveries } = await linkedImportFixture(t);
  let sourceTime = Date.parse(at);
  const attempts = [];
  const source = legacy(t, () => sourceTime, async ({ payload }) => {
    attempts.push(payload.occurrenceId);
    return { statusCode: 503 };
  });
  let attempted, handoff, cancelled, retryAt;
  try {
    assert.equal(source.service.putSubscription(UID, LOWER, payload, 'subscribe').status, 200);
    attempted = create(source, 'attempted', 'once', focus);
    handoff = create(source, 'handoff', 'once', due);
    sourceTime = Date.parse(focus);
    const claims = source.service.claimDueDeliveries(10);
    assert.deepEqual(claims.map(({ occurrence_id }) => occurrence_id), [attempted.occurrenceId]);
    await source.service.recordDeliveryResult(claims[0]);
    assert.deepEqual(attempts, [attempted.occurrenceId]);
    if (cancellation) {
      const db = new DatabaseSync(source.filename, { readOnly: true });
      try {
        const retry = db.prepare(`SELECT state, attempt, next_attempt_at FROM deliveries
          WHERE account_id=? AND occurrence_id=?`).get(UID, attempted.occurrenceId);
        assert.deepEqual([retry.state, retry.attempt], ['queued', 1], 'the ambiguous send produced a real SQLite retry before cancellation');
        retryAt = retry.next_attempt_at;
      } finally { db.close(); }
      const result = source.service.executeReminderCommand(UID, {
        installationId: LOWER, operation: cancellation, reminderId: 'attempted', taskId: 'import-active-task',
        expectedVersion: attempted.version, intentSequence: 2,
      }, `legacy-${cancellation}`);
      assert.equal(result.status, 200, cancellation);
      assert.equal(result.body.reminder.enabled, false);
      cancelled = result.body.reminder.remote;
      assert.equal(cancelled.scheduleId, attempted.scheduleId);
    }
  } finally { source.service.close(); }

  const db = new DatabaseSync(source.filename);
  try {
    const history = cancellation ? { count: 4095, state: 'cancelled' } : { count: 4096, state: 'sent' };
    fillLegacyHistory(db, '2026-11-01T06:20:00.000Z', history);
    const { n } = db.prepare(`SELECT count(*) AS n FROM deliveries
      WHERE account_id=? AND state=? AND due_at>?`).get(UID, history.state, Date.parse(due));
    assert.equal(n, history.count, 'the later ordinary terminal history is full once the handoff is retained');
    const rows = db.prepare(`SELECT occurrence_id, state, attempt, next_attempt_at FROM deliveries
      WHERE account_id=? AND occurrence_id IN (?,?) ORDER BY due_at`).all(UID, attempted.occurrenceId, handoff.occurrenceId);
    assert.deepEqual(rows.map(({ occurrence_id, state, attempt }) => [occurrence_id, state, attempt]), [
      [attempted.occurrenceId, cancellation ? 'cancelled' : 'queued', 1], [handoff.occurrenceId, 'queued', 0],
    ]);
    retryAt ??= rows[0].next_attempt_at;
    assert.ok(retryAt > sourceTime && retryAt <= sourceTime + 75_000, 'worker check reaches the source retry backoff while still fresh');
  } finally { db.close(); }

  clock.advance(sourceTime - clock.now().valueOf() - 30_000);
  assert.deepEqual(await push.importLegacy({ dataDir: source.dataDir }), { imported: true });
  const attemptRow = { occurrence_id: attempted.occurrenceId, state: 'unknown', attempt: 1, due_at: new Date(focus) };
  const importedAttempt = async () => (await deliveries()).find(({ occurrence_id }) => occurrence_id === attempted.occurrenceId);
  const afterImport = await importedAttempt();

  const reopened = cancellation
    ? await renew('update', 'attempted', cancelled, {
      intentSequence: 3, scheduleId: attempted.scheduleId,
      schedule: { cadence: 'once', localDate: focus.slice(0, 10), localTime: focus.slice(11, 16), timeZone: 'UTC', nextOccurrenceAt: focus },
    })
    : await renew('task-reopen', 'attempted', attempted);
  const requeued = (await deliveries()).filter(({ state, due_at }) => state === 'queued' && due_at.toISOString() === focus);
  clock.advance(retryAt - clock.now().valueOf());
  const attemptedFallback = await fallback('attempted', focus);
  const retryClaims = await push.claimDueDeliveries(10);
  clock.advance(Date.parse(due) - clock.now().valueOf());
  const handoffFallback = await fallback('handoff', due);

  if (cancellation) {
    assert.deepEqual({ requeued, local: attemptedFallback === 'local', claims: retryClaims, handoffFallback }, {
      requeued: [], local: false, claims: [], handoffFallback: 'local',
    }, 'capacity must preserve the cancelled attempt fence through explicit same-target scheduling and allow the unattempted handoff');
  } else {
    assert.deepEqual({ afterImport, attemptedFallback, handoffFallback }, {
      afterImport: attemptRow, attemptedFallback: 'remote', handoffFallback: 'local',
    }, 'capacity must preserve both the exact ambiguous attempt and an unattempted local handoff');
  }
  if (reopened.status === 200) {
    assert.equal(reopened.body.reminder.id, 'attempted');
    assert.equal(reopened.body.reminder.enabled, false);
  } else {
    assert.equal(reopened.status, 422);
    assert.ok(['no-future-occurrence', 'restore_ineligible'].includes(reopened.body.code));
  }
  assert.deepEqual(retryClaims, [], 'the attempted occurrence cannot be leased after the source backoff');
  assert.deepEqual(await push.claimDueDeliveries(10), [], 'the local handoff cannot be claimed by the worker');
  assert.deepEqual(sent, []);
  if (!cancellation) assert.deepEqual(await importedAttempt(), attemptRow, 'handoff and polling retain the original ambiguous attempt');
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM timetag_push_deliveries
    WHERE uid=$1 AND state IN ('sent', 'cancelled', 'local')`, [UID]);
  assert.equal(n, 4096, 'ordinary terminal history, including local rows, stays capped');
}

test('full later SQLite history preserves an imported local handoff and an ambiguous retry', { skip }, (t) => {
  return verifyFullHistoryImport(t, null);
});

for (const cancellation of ['cancel', 'task-done']) {
  test(`full later SQLite history cannot replay an ambiguous attempt after ${cancellation}`, { skip }, (t) => {
    return verifyFullHistoryImport(t, cancellation);
  });
}

test('temporary subscription storage cap does not consume the retry key', { skip }, async (t) => {
  const f = await fixture(t);
  await f.pool.query(`INSERT INTO timetag_push_installations(uid,installation_id,endpoint,auth_key,p256dh_key,version,active,updated_at)
    SELECT $1, lpad(to_hex(n),8,'0') || '-1111-4111-8111-111111111111', $2, $3, $4, 1, true, $5 FROM generate_series(1,256) n`, [UID, subscription.endpoint, subscription.keys.auth, subscription.keys.p256dh, f.clock.now()]);
  const refused = await f.service.putSubscription(UID, LOWER, payload, 'retry-cap');
  assert.equal(refused.status, 429); assert.equal(refused.body.error, 'storage_limit');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM timetag_push_installations WHERE uid=$1', [UID])).rows[0].n, 256);
  await f.pool.query("DELETE FROM timetag_push_installations WHERE uid=$1 AND installation_id='00000001-1111-4111-8111-111111111111'", [UID]);
  assert.equal((await f.service.putSubscription(UID, LOWER, payload, 'retry-cap')).status, 200);
  assert.equal((await f.service.getSubscription(UID, LOWER)).state, 'active');
});

test('local handoff prunes terminal history in the same committed operation', { skip }, async (t) => {
  const f = await fixture(t), s = f.service;
  assert.equal((await s.putSubscription(UID, LOWER, payload, 'sub')).status, 200);
  const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:10', timeZone: 'UTC', nextOccurrenceAt: due };
  assert.equal((await s.executeReminderCommand(UID, { installationId: LOWER, operation: 'create', reminderId: 'handoff', taskId: 'task', schedule }, 'create')).status, 200);
  await f.pool.query(`INSERT INTO timetag_push_deliveries(uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,attempt,next_attempt_at,state)
    SELECT $1,$2,'history-' || n,'old-' || n,'11111111-1111-4111-8111-111111111111',$3,1,0,$3,'sent' FROM generate_series(1,4096) n`, [UID, LOWER, new Date('2026-10-01T00:00:00.000Z')]);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM timetag_push_deliveries WHERE uid=$1 AND state='sent'", [UID])).rows[0].n, 4096);
  f.clock.advance(20 * 60_000);
  assert.deepEqual(await s.fallbackForLocalDelivery(UID, { installationId: LOWER, reminderId: 'handoff', occurredAt: due }), { status: 200, body: { state: 'local' } });
  const rows = await f.pool.query("SELECT state,count(*)::int AS n FROM timetag_push_deliveries WHERE uid=$1 GROUP BY state", [UID]);
  assert.equal(rows.rows.reduce((sum, row) => sum + row.n, 0), 4096);
  assert.equal(rows.rows.find((row) => row.state === 'local')?.n, 1);
});
