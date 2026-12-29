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
    const make = () => createPostgresPushServiceForTest({ pool, clock: () => clock.now().valueOf(), sendPush: async () => { throw new Error('unexpected provider call'); } });
    const service = make(); await service.migrate();
    t.after(async () => { try { await pool.end(); } finally { try { if (made) await admin.query(`DROP SCHEMA ${quoted} CASCADE`); } finally { await admin.end(); } } });
    return { pool, clock, service, make };
  } catch (error) { if (pool) await pool.end().catch(() => {}); if (made) await admin.query(`DROP SCHEMA ${quoted} CASCADE`).catch(() => {}); await admin.end().catch(() => {}); throw error; }
}
function legacy(t, clock = () => Date.parse(at)) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-regression-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const service = createPushServiceForTest({ dataDir, clock, sendPush: async () => { throw new Error('unexpected provider call'); } });
  return { dataDir, service, filename: path.join(dataDir, 'timetag-push.sqlite') };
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
    db.prepare(`WITH RECURSIVE serial(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM serial WHERE n<4096)
      INSERT INTO deliveries(account_id,installation_id,reminder_id,occurrence_id,schedule_id,due_at,
        reminder_version,attempt,next_attempt_at,state)
      SELECT ?,?,'legacy-history-' || n,'legacy-old-' || n,'11111111-1111-4111-8111-111111111111',?,1,1,?,'sent' FROM serial`)
      .run(UID, LOWER, Date.parse(at), Date.parse(at));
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
