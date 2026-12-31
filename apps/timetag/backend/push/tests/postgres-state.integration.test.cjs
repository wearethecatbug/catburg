'use strict';

// Independent opt-in PostgreSQL state oracle.  It only reaches a uniquely
// named disposable schema; sendPush below is a barrier, never a provider call.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Pool } = require('pg');
const { createDeterministicClock, createFixtureSchemaName, quoteFixtureSchema, requireDisposablePostgres } = require('../../sync/tests/fixture-isolation.cjs');
const { createPushServiceForTest, createPostgresPushServiceForTest } = require('../service.cjs');

const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === '1' && process.env.PGHOST === '127.0.0.1' && process.env.PGUSER === 'timetag_fixture' && process.env.PGDATABASE === 'timetag_disposable' && /^[1-9][0-9]{1,4}$/.test(process.env.PGPORT || '') && Boolean(process.env.PGPASSWORD);
const skipped = enabled ? false : 'requires explicit disposable PostgreSQL fixture environment';
const UID = 'account-a';
const OTHER_UID = 'account-b';
const INSTALLATION = '11111111-1111-4111-8111-111111111111';
const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
const SUBSCRIPTION = Object.freeze({ endpoint: `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`, expirationTime: null, keys: Object.freeze({ p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }) });
const key = (label) => `${label}-${crypto.randomUUID()}`;
const utc = (at, cadence = 'once') => { const d = new Date(at); return { cadence, localDate: d.toISOString().slice(0, 10), localTime: d.toISOString().slice(11, 16), timeZone: 'UTC', nextOccurrenceAt: d.toISOString() }; };
const fold = { cadence: 'weekly', localDate: '2026-11-01', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-11-01T06:30:00.000Z' };
const gapSeries = { cadence: 'daily', localDate: '2026-03-07', localTime: '02:30', timeZone: 'America/New_York', nextOccurrenceAt: '2026-03-07T07:30:00.000Z' };
const command = ({ reminderId = 'reminder-a', taskId = 'task-a', schedule, operation = 'create', ...rest } = {}) => ({ installationId: INSTALLATION, operation, reminderId, taskId, schedule, ...rest });

async function fixture(t, { at = '2026-10-31T12:00:00.000Z', sendPush } = {}) {
  const config = requireDisposablePostgres(); const schema = createFixtureSchemaName(); const admin = new Pool(config); let pool; let created = false;
  try {
    await admin.query(`CREATE SCHEMA ${quoteFixtureSchema(schema)}`); created = true;
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    const clock = createDeterministicClock(at); const sent = [];
    const make = (sender = sendPush) => createPostgresPushServiceForTest({ pool, clock: () => clock.now().valueOf(), sendPush: async (input) => { sent.push(structuredClone(input)); return sender ? sender(input) : { statusCode: 201 }; } });
    const service = make(); await service.migrate();
    t.after(async () => { await pool.end(); if (created) await admin.query(`DROP SCHEMA ${quoteFixtureSchema(schema)} CASCADE`); await admin.end(); });
    return { clock, pool, service, make, sent };
  } catch (error) { if (pool) await pool.end().catch(() => {}); if (created) await admin.query(`DROP SCHEMA ${quoteFixtureSchema(schema)} CASCADE`).catch(() => {}); await admin.end().catch(() => {}); throw error; }
}
const enable = (service, uid = UID, expectedVersion) => service.putSubscription(uid, INSTALLATION, { consent: true, subscription: SUBSCRIPTION }, key('subscription'), expectedVersion);
const create = (service, { uid = UID, ...options } = {}) => service.executeReminderCommand(uid, command({ ...options, schedule: options.schedule ?? utc('2026-11-01T06:30:00.000Z') }), key('create'));
async function states(pool, reminderId, uid = UID) { return (await pool.query('SELECT state FROM timetag_push_deliveries WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3', [uid, INSTALLATION, reminderId])).rows.map((r) => r.state); }

test('imports receipts and legacy sent, queued, cancelled, and leased records without reviving cancelled or ambiguous delivery', { skip: skipped }, async (t) => {
  const f = await fixture(t, { at: '2026-11-01T05:50:00.000Z' }); const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timetag-push-legacy-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  let sourceNow = f.clock.now().valueOf(); const source = createPushServiceForTest({ dataDir, clock: () => sourceNow, sendPush: async () => ({ statusCode: 201 }) });
  try {
    assert.equal(source.putSubscription(UID, INSTALLATION, { consent: true, subscription: SUBSCRIPTION }, 'legacy-sub').status, 200);
    const sent = source.executeReminderCommand(UID, command({ reminderId: 'sent', schedule: utc('2026-11-01T06:00:00.000Z') }), 'legacy-sent');
    const queued = source.executeReminderCommand(UID, command({ reminderId: 'queued', schedule: utc('2026-11-01T06:40:00.000Z') }), 'legacy-queued');
    const cancelled = source.executeReminderCommand(UID, command({ reminderId: 'cancelled', schedule: utc('2026-11-01T06:41:00.000Z') }), 'legacy-cancel-create');
    assert.equal(source.executeReminderCommand(UID, command({ reminderId: 'leased', schedule: utc('2026-11-01T06:30:00.000Z') }), 'legacy-leased').status, 200);
    assert.equal(source.executeReminderCommand(UID, command({ reminderId: 'cancelled', operation: 'cancel', expectedVersion: cancelled.body.reminder.remote.version }), 'legacy-cancel').status, 200);
    assert.equal(sent.status, 200); assert.equal(queued.status, 200);
    sourceNow = Date.parse('2026-11-01T06:00:00.000Z'); const [sentRow] = source.claimDueDeliveries(1); await source.recordDeliveryResult(sentRow);
    sourceNow = Date.parse('2026-11-01T06:30:00.000Z'); assert.equal(source.claimDueDeliveries(1).length, 1, 'source leaves one actual lease');
  } finally { source.close(); }
  const clockEvidence = {
    sourceDigest: require('../service.cjs').readLegacySourceDigest({ dataDir }),
    upperBoundMs: sourceNow, quiesced: true, continuous: true,
  };
  assert.deepEqual(await f.service.importLegacy({ dataDir, clockEvidence }), { imported: true });
  assert.deepEqual(await f.service.importLegacy({ dataDir }), { imported: false, reason: 'already-imported' });
  const replay = await f.service.executeReminderCommand(
    UID,
    command({ reminderId: 'queued', schedule: utc('2026-11-01T06:40:00.000Z') }),
    'legacy-queued',
  );
  assert.equal(replay.status, 200, 'the exact imported receipt returns its original result');
  const changedReplay = await f.service.executeReminderCommand(
    UID,
    command({ reminderId: 'queued', schedule: utc('2026-11-01T06:30:00.000Z') }),
    'legacy-queued',
  );
  assert.equal(changedReplay.status, 409, 'a receipt key cannot be reused for changed input');
  assert.equal(changedReplay.body.error, 'idempotency-key-reused');
  f.clock.advance(Date.parse('2026-11-01T06:41:00.000Z') - f.clock.now().valueOf());
  const rows = await f.service.claimDueDeliveries(8); await Promise.all(rows.map((row) => f.service.recordDeliveryResult(row)));
  assert.deepEqual(await states(f.pool, 'leased'), ['unknown']); assert.deepEqual(await states(f.pool, 'cancelled'), ['cancelled']);
  assert.deepEqual(await states(f.pool, 'sent'), ['sent']);
  const deliveredQueued = await f.pool.query("SELECT count(*)::int AS count FROM timetag_push_deliveries WHERE reminder_id='queued' AND state='sent'");
  assert.equal(deliveredQueued.rows[0].count, 1, 'the imported queued reminder is delivered exactly once');
  assert.equal(f.sent.some((input) => ['leased', 'cancelled', 'sent'].includes(input.payload.reminderId)), false);
});

test('concurrent writers use returned scheduleId, stale task fences stop the old UID only, and retain selected DST fold', { skip: skipped }, async (t) => {
  const f = await fixture(t); assert.equal((await enable(f.service)).status, 200); assert.equal((await enable(f.service, OTHER_UID)).status, 200);
  const first = await create(f.service, { reminderId: 'same', schedule: fold, intentSequence: 1 }); assert.equal(first.status, 200);
  const scheduleId = first.body.reminder.remote.scheduleId; assert.match(scheduleId, /^[0-9a-f-]{36}$/i);
  const [update, stale] = await Promise.all([
    f.service.executeReminderCommand(UID, command({ reminderId: 'same', operation: 'update', expectedVersion: first.body.reminder.remote.version, scheduleId, schedule: fold, intentSequence: 2 }), key('update')),
    f.service.executeReminderCommand(UID, command({ reminderId: 'same', operation: 'task-delete', expectedVersion: first.body.reminder.remote.version, intentSequence: 3 }), key('delete')),
  ]);
  assert.equal([update.status, stale.status].filter((status) => status === 200).length, 1);
  const winner = update.status === 200 ? update : stale;
  assert.equal((await f.service.executeReminderCommand(UID, command({ reminderId: 'same', operation: 'task-delete', expectedVersion: winner.body.reminder.remote.version, intentSequence: 4 }), key('delete-latest'))).status, 200);
  assert.equal((await create(f.service, { uid: OTHER_UID, reminderId: 'same', schedule: fold })).status, 200);
  f.clock.advance(Date.parse(fold.nextOccurrenceAt) - f.clock.now().valueOf()); const rows = await f.service.claimDueDeliveries(8); await Promise.all(rows.map((row) => f.service.recordDeliveryResult(row)));
  assert.equal(f.sent.filter((input) => input.payload.reminderId === 'same').length, 1); assert.equal(f.sent[0].payload.occurrenceId.endsWith(fold.nextOccurrenceAt), true);
});

test('sender entry turns an ambiguous recurring delivery unknown with neither replay nor local handoff', { skip: skipped }, async (t) => {
  let enter; const entered = new Promise((resolve) => { enter = resolve; }); let release; const released = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { at: '2026-03-07T07:00:00.000Z', sendPush: async () => { enter(); return released; } }); assert.equal((await enable(f.service)).status, 200);
  assert.equal((await create(f.service, { reminderId: 'gap', schedule: gapSeries })).status, 200);
  f.clock.advance(Date.parse(gapSeries.nextOccurrenceAt) - f.clock.now().valueOf());
  const [row] = await f.service.claimDueDeliveries(1);
  const sending = f.service.recordDeliveryResult(row);
  try {
    await entered;
    const peer = f.make();
    f.clock.advance(120_000);
    assert.equal((await peer.claimDueDeliveries(8)).length, 0, 'an in-flight provider call is never reclaimed after lease expiry');
    assert.deepEqual(
      await peer.fallbackForLocalDelivery(UID, { installationId: INSTALLATION, reminderId: 'gap', occurredAt: gapSeries.nextOccurrenceAt }),
      { status: 200, body: { state: 'pending' } },
      'an in-flight occurrence remains locally pending after the freshness window',
    );
    release({ malformed: true });
    await sending;
    assert.deepEqual((await f.pool.query('SELECT occurrence_id, state FROM timetag_push_deliveries WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 ORDER BY due_at', [UID, INSTALLATION, 'gap'])).rows, [{ occurrence_id: `${row.schedule_id}:2026-03-07T07:30:00.000Z`, state: 'unknown' }, { occurrence_id: `${row.schedule_id}:2026-03-09T06:30:00.000Z`, state: 'queued' }], 'the dispatched occurrence becomes unknown and the next remains queued');
    assert.deepEqual(
      await peer.fallbackForLocalDelivery(UID, { installationId: INSTALLATION, reminderId: 'gap', occurredAt: gapSeries.nextOccurrenceAt }),
      { status: 200, body: { state: 'pending' } },
      'an unknown occurrence remains locally pending during the freshness window',
    );
    assert.equal((await peer.claimDueDeliveries(8)).length, 0, 'unknown is not replayed after the expired lease');
  } finally {
    release?.({ malformed: true });
    await sending;
  }
});

test('two PostgreSQL workers claim once, an undispatched lease is reclaimable, and one daily New York series skips its gap day', { skip: skipped }, async (t) => {
  const f = await fixture(t, { at: '2026-03-07T07:00:00.000Z' }); assert.equal((await enable(f.service)).status, 200);
  assert.equal((await create(f.service, { reminderId: 'series', schedule: gapSeries })).status, 200);
  f.clock.advance(Date.parse(gapSeries.nextOccurrenceAt) - f.clock.now().valueOf());
  const peer = f.make(); const [left, right] = await Promise.all([f.service.claimDueDeliveries(1), peer.claimDueDeliveries(1)]);
  assert.equal(left.length + right.length, 1, 'two workers hold one delivery lease');
  const row = left[0] ?? right[0]; await (left[0] ? f.service : peer).recordDeliveryResult(row);
  const gapNext = '2026-03-09T06:30:00.000Z';
  const occurrences = await f.pool.query(
    'SELECT occurrence_id, state, schedule_id FROM timetag_push_deliveries WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 ORDER BY due_at',
    [UID, INSTALLATION, 'series'],
  );
  assert.equal(occurrences.rows.length, 2, 'the daily series contains the original and next valid occurrence');
  assert.equal(occurrences.rows[0].state, 'sent', 'the accepted original occurrence is sent');
  assert.equal(occurrences.rows[1].occurrence_id, `${occurrences.rows[1].schedule_id}:${gapNext}`);
  assert.equal(occurrences.rows[1].state, 'queued', 'the same daily series advances over the March 8 gap');
  f.clock.advance(Date.parse(gapNext) - f.clock.now().valueOf());
  const [nextSeriesRow] = await peer.claimDueDeliveries(1);
  assert.ok(nextSeriesRow, 'the next valid occurrence is independently eligible');
  await peer.recordDeliveryResult(nextSeriesRow);

  assert.equal((await create(f.service, { reminderId: 'reclaim', schedule: utc('2026-03-09T06:40:00.000Z') })).status, 200);
  f.clock.advance(10 * 60_000); assert.equal((await f.service.claimDueDeliveries(1)).length, 1, 'first worker owns the fresh undispatched lease');
  f.clock.advance(60_001);
  const [reclaimed] = await peer.claimDueDeliveries(1);
  assert.ok(reclaimed, 'only an expired lease is reclaimable');
  assert.equal(reclaimed.reminder_id, 'reclaim', 'the reclaimed row is the intended occurrence, not an old series lease');
  await peer.recordDeliveryResult(reclaimed);
});

test('duplicate receipts create one queue; focus blocks fallback, while revoked then re-enabled future work dispatches once', { skip: skipped }, async (t) => {
  const f = await fixture(t, { at: '2026-11-01T05:50:00.000Z' }); assert.equal((await enable(f.service)).status, 200);
  const due = utc('2026-11-01T06:00:00.000Z'); const duplicate = command({ reminderId: 'receipt', schedule: due });
  const [left, right] = await Promise.all([
    f.service.executeReminderCommand(UID, duplicate, 'same-receipt'),
    f.service.executeReminderCommand(UID, duplicate, 'same-receipt'),
  ]);
  assert.equal(left.body.reminder.remote.scheduleId, right.body.reminder.remote.scheduleId, 'the same receipt exposes one schedule identity');
  assert.deepEqual(
    JSON.parse(JSON.stringify(left)),
    JSON.parse(JSON.stringify(right)),
    'the same receipt returns the same serialized public DTO',
  );
  const receiptRows = await f.pool.query("SELECT count(*)::int AS count FROM timetag_push_deliveries WHERE reminder_id='receipt'");
  assert.equal(receiptRows.rows[0].count, 1);
  assert.equal((await f.service.putFocus(UID, INSTALLATION, '2026-11-01T06:30:00.000Z', key('focus'))).status, 200);
  f.clock.advance(Date.parse(due.nextOccurrenceAt) - f.clock.now().valueOf());
  assert.deepEqual(await f.service.fallbackForLocalDelivery(UID, { installationId: INSTALLATION, reminderId: 'receipt', occurredAt: due.nextOccurrenceAt }), { status: 200, body: { state: 'remote' } }, 'focus retains remote ownership');
  assert.equal((await f.service.putFocus(UID, INSTALLATION, null, key('focus-clear'))).status, 200);
  assert.deepEqual(await f.service.fallbackForLocalDelivery(UID, { installationId: INSTALLATION, reminderId: 'receipt', occurredAt: due.nextOccurrenceAt }), { status: 200, body: { state: 'local' } }, 'a stale worker hands the exact queued occurrence to local delivery');

  const future = utc('2026-11-01T06:10:00.000Z', 'daily');
  assert.equal((await create(f.service, { reminderId: 'renewed', schedule: future })).status, 200);
  assert.equal((await f.service.deleteSubscription(UID, INSTALLATION, key('revoke'))).status, 204);
  const { subscriptionVersion } = await f.service.getSubscription(UID, INSTALLATION);
  assert.equal((await enable(f.service, UID, subscriptionVersion)).status, 200);
  f.clock.advance(Date.parse(future.nextOccurrenceAt) - f.clock.now().valueOf());
  const rows = await f.service.claimDueDeliveries(8); await Promise.all(rows.map((row) => f.service.recordDeliveryResult(row)));
  assert.equal(f.sent.filter((input) => input.payload.reminderId === 'renewed').length, 1, 're-enabling before due restores exactly one remote delivery');
});
