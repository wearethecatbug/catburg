'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { Pool } = require('pg');
const { createDeterministicClock, createFixtureSchemaName, quoteFixtureSchema, requireDisposablePostgres } = require('../../sync/tests/fixture-isolation.cjs');
const enabled = process.env.TIMETAG_SYNC_TEST_POSTGRES === '1' && process.env.PGHOST === '127.0.0.1' && process.env.PGUSER === 'timetag_fixture' && process.env.PGDATABASE === 'timetag_disposable' && /^[1-9][0-9]{1,4}$/.test(process.env.PGPORT || '') && Boolean(process.env.PGPASSWORD);
const skip = enabled ? false : 'requires explicit disposable PostgreSQL fixture environment';
const UID = 'account-a', INSTALL = '11111111-1111-4111-8111-111111111111';
const DUE = '2026-11-01T06:00:00.000Z';
const schedule = { cadence: 'once', localDate: '2026-11-01', localTime: '06:00', timeZone: 'UTC', nextOccurrenceAt: DUE };
const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
const subscription = { endpoint: `https://fcm.googleapis.com/fcm/send/${'A'.repeat(128)}`, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
const command = (id, operation, extra = {}) => ({ installationId: INSTALL, reminderId: id, taskId: `task-${id}`, operation, ...extra });
async function fixture(t, sender = async () => ({ statusCode: 201 })) {
  const config = requireDisposablePostgres(), schema = createFixtureSchemaName(), quoted = quoteFixtureSchema(schema), admin = new Pool(config);
  let pool, created = false;
  try {
    await admin.query(`CREATE SCHEMA ${quoted}`); created = true;
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    const clock = createDeterministicClock('2026-11-01T05:59:00.000Z'), sent = [];
    const { createPostgresPushServiceForTest } = require('../service.cjs');
    const make = () => createPostgresPushServiceForTest({ pool, clock: () => clock.now().valueOf(), sendPush: async (input) => { sent.push(structuredClone(input)); return sender(input); } });
    const service = make(); await service.migrate();
    assert.equal((await service.putSubscription(UID, INSTALL, { consent: true, subscription }, 'subscription')).status, 200);
    t.after(async () => { await pool.end(); if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`); await admin.end(); });
    return { service, make, clock, sent };
  } catch (error) { if (pool) await pool.end().catch(() => {}); if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`).catch(() => {}); await admin.end().catch(() => {}); throw error; }
}
const execute = (service, id, operation, extra, key) => service.executeReminderCommand(UID, command(id, operation, extra), key);
const fallback = (service, id) => service.fallbackForLocalDelivery(UID, { installationId: INSTALL, reminderId: id, occurredAt: DUE });
async function drain(service) { const rows = await service.claimDueDeliveries(20); await Promise.all(rows.map((row) => service.recordDeliveryResult(row))); return rows; }

test('delete and undo preserve a future occurrence, reject stale intent and invalidate a separate lease', { skip }, async (t) => {
  const f = await fixture(t), s = f.service;
  const created = await execute(s, 'restore', 'create', { schedule, intentSequence: 1 }, 'create-restore');
  assert.equal(created.status, 200);
  const deleted = await execute(s, 'restore', 'task-delete', { expectedVersion: created.body.reminder.remote.version, intentSequence: 2 }, 'delete-restore');
  assert.equal(deleted.status, 200);
  const stale = await execute(s, 'restore', 'create', { schedule, intentSequence: 1 }, 'stale-restore');
  assert.deepEqual(stale.body, { kind: 'rejected', code: 'stale_intent' });
  const reopened = await execute(s, 'restore', 'task-reopen', { expectedVersion: deleted.body.reminder.remote.version, intentSequence: 3 }, 'reopen-deleted');
  assert.equal(reopened.status, 200); assert.equal(reopened.body.reminder.enabled, false, 'reopen cannot restore a task-delete tombstone');
  const restored = await execute(s, 'restore', 'task-undo-delete', { expectedVersion: reopened.body.reminder.remote.version, intentSequence: 4 }, 'undo-restore');
  assert.equal(restored.status, 200); assert.equal(restored.body.nextOccurrenceAt, DUE);
  const other = await execute(s, 'leased', 'create', { schedule, intentSequence: 1 }, 'create-leased'); assert.equal(other.status, 200);
  f.clock.advance(60_000);
  const rows = await s.claimDueDeliveries(10); assert.equal(rows.length, 2, 'both due occurrences are observable before cancellation');
  const cancelled = await execute(s, 'leased', 'task-delete', { expectedVersion: other.body.reminder.remote.version, intentSequence: 2 }, 'delete-leased'); assert.equal(cancelled.status, 200);
  await Promise.all(rows.map((row) => s.recordDeliveryResult(row)));
  assert.deepEqual(f.sent.map((x) => x.payload.reminderId), ['restore']);
  assert.equal((await drain(s)).length, 0); assert.equal(f.sent.length, 1);
});

test('sent and cancelled occurrences stay remote owned; quiet due work is discarded', { skip }, async (t) => {
  let entered, release; const started = new Promise((resolve) => { entered = resolve; }); const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, async (input) => { if (input.payload.reminderId === 'late') { entered(); await gate; return { statusCode: 410 }; } return { statusCode: 201 }; });
  const s = f.service;
  for (const id of ['sent', 'late', 'quiet']) assert.equal((await execute(s, id, 'create', { schedule }, `create-${id}`)).status, 200);
  f.clock.advance(60_000);
  const rows = await s.claimDueDeliveries(10); assert.equal(rows.length, 3);
  // Release sender only after its invocation has been observed and cancellation committed.
  const lateRow = rows.find((row) => (row.reminderId ?? row.reminder_id) === 'late');
  const sentRow = rows.find((row) => (row.reminderId ?? row.reminder_id) === 'sent');
  const quietRow = rows.find((row) => (row.reminderId ?? row.reminder_id) === 'quiet');
  assert.ok(lateRow && sentRow && quietRow);
  await s.recordDeliveryResult(sentRow); assert.deepEqual(await fallback(s, 'sent'), { status: 200, body: { state: 'remote' } });
  assert.equal((await s.putFocus(UID, INSTALL, '2026-11-01T06:10:00.000Z', 'quiet-focus')).status, 200);
  await s.recordDeliveryResult(quietRow); assert.deepEqual(await fallback(s, 'quiet'), { status: 200, body: { state: 'remote' } });
  assert.equal((await s.putFocus(UID, INSTALL, null, 'clear-focus')).status, 200);
  const pending = s.recordDeliveryResult(lateRow); await started;
  try { assert.equal((await execute(s, 'late', 'cancel', { intentSequence: 2 }, 'cancel-late')).status, 200); } finally { release(); }
  await pending; assert.deepEqual(await fallback(s, 'late'), { status: 200, body: { state: 'remote' } });
  assert.equal((await s.getSubscription(UID, INSTALL)).state, 'inactive');
  assert.equal((await s.putFocus(UID, INSTALL, '2026-11-01T06:10:00.000Z', 'inactive-focus')).status, 422);
  assert.deepEqual(f.sent.map((x) => x.payload.reminderId).sort(), ['late', 'sent']);
  f.clock.advance(10 * 60_000 + 1); assert.equal((await drain(s)).length, 0); assert.equal(f.sent.length, 2);
});

test('concurrent identical receipts and competing workers dispatch each occurrence once', { skip }, async (t) => {
  const f = await fixture(t), peer = f.make(), count = 8;
  const results = await Promise.all(Array.from({ length: count }, (_, i) => {
    const id = `load-${i}`, body = command(id, 'create', { schedule, intentSequence: 1 });
    return Promise.all([f.service.executeReminderCommand(UID, body, `receipt-${i}`), peer.executeReminderCommand(UID, body, `receipt-${i}`)]);
  }));
  for (const [left, right] of results) { assert.equal(left.status, 200); assert.deepEqual(JSON.parse(JSON.stringify(right)), JSON.parse(JSON.stringify(left))); }
  f.clock.advance(60_000);
  const batches = await Promise.all([f.service.claimDueDeliveries(count), peer.claimDueDeliveries(count)]);
  assert.equal(batches[0].length + batches[1].length, count);
  await Promise.all(batches.flat().map((row, i) => (i % 2 ? peer : f.service).recordDeliveryResult(row)));
  assert.deepEqual(f.sent.map((x) => x.payload.reminderId).sort(), Array.from({ length: count }, (_, i) => `load-${i}`).sort());
  assert.equal((await drain(peer)).length, 0); assert.equal(f.sent.length, count);
});


test('subscription refresh and version-only edit retain the live lease and intent', { skip }, async (t) => {
  const f = await fixture(t), s = f.service;
  const created = await execute(s, 'refresh', 'create', { schedule, intentSequence: 1 }, 'refresh-create');
  assert.equal(created.status, 200);
  f.clock.advance(60_000);
  const [leased] = await s.claimDueDeliveries(1); assert.ok(leased, 'the occurrence is leased before refresh');
  const { subscriptionVersion } = await s.getSubscription(UID, INSTALL);
  assert.equal((await s.putSubscription(UID, INSTALL, { consent: true, subscription }, 'refresh-subscription', subscriptionVersion)).status, 200);
  const edited = await execute(s, 'refresh', 'update', { expectedVersion: created.body.reminder.remote.version, intentSequence: 2 }, 'refresh-edit');
  assert.equal(edited.status, 200); assert.equal(edited.body.reminder.remote.intentSequence, 2);
  assert.equal(edited.body.nextOccurrenceAt, DUE);
  const versionOnly = await execute(s, 'refresh', 'update', { expectedVersion: edited.body.reminder.remote.version }, 'refresh-version-only');
  assert.equal(versionOnly.status, 200); assert.equal(versionOnly.body.reminder.remote.intentSequence, 2);
  const stale = await execute(s, 'refresh', 'update', { intentSequence: 2 }, 'refresh-stale');
  assert.deepEqual(stale.body, { kind: 'rejected', code: 'stale_intent' });
  await s.recordDeliveryResult(leased);
  assert.deepEqual(f.sent.map((x) => x.payload.reminderId), ['refresh']);
  assert.equal((await drain(s)).length, 0); assert.equal(f.sent.length, 1);
});
