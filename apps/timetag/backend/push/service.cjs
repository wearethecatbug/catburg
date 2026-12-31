const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  FRESHNESS_MS, LEGACY_IMPORT_ADVANCED, LEGACY_IMPORT_QUEUED, MAX_TERMINAL_DELIVERIES_PER_ACCOUNT,
  pruneTerminalDeliveries: pruneStoredTerminalDeliveries,
} = require('./pg-delivery-retention.cjs');
const { createOutbox } = require('./pg-outbox.cjs');
const { migratePushSchema } = require('./pg-schema.cjs');
const { admitsTaskRevision, getLiveTask, hasTable } = require('./pg-task-lifecycle.cjs');
const { createSyncService } = require('../sync/service.cjs');
const { hasCoherentSchedule, nextFutureOccurrence } = require('../../src/domain/reminder.contract.ts');

const MAX_ATTEMPTS = 3;
const RETRIES_MS = [10_000, 30_000];
const LEASE_MS = 60_000;
const HEALTHY_HEARTBEAT_MS = 45_000;
const LOCAL_HANDOFF_MS = 70_000;
const FIRST_CREATE_ADVANCED = 'FIRST_CREATE_ADVANCED';
const LEGACY_AMBIGUOUS_LEASE = 'LEGACY_AMBIGUOUS_LEASE';
const LEGACY_IMPORT_RETRY = 'LEGACY_IMPORT_RETRY';
const LEGACY_RETRY_EVIDENCE_STATES = new Set(['queued', 'cancelled', 'failed', 'missed', 'suppressed']);
const MAX_ACTIVE_REMINDERS_PER_ACCOUNT = 256;
const MAX_RECEIPTS_PER_ACCOUNT = 1_024;
const MAX_STORED_INSTALLATIONS_PER_ACCOUNT = 256;
const MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT = 4_096;
const OPERATIONS = new Set(['create', 'update', 'cancel', 'task-done', 'task-delete', 'task-undo-delete', 'task-reopen']);
const CANCELLING = new Set(['cancel', 'task-done', 'task-delete']);
const RESTORING = new Set(['task-undo-delete', 'task-reopen']);
const TASK_LIFECYCLE = new Set(['task-done', 'task-delete', 'task-undo-delete', 'task-reopen']);
const NON_REPLAYABLE_DELIVERY_STATES = new Set(['in_flight', 'unknown', 'sent', 'failed', 'local']);

function iso(value) { return new Date(value).toISOString(); }
function validId(value) { return typeof value === 'string' && /^[A-Za-z0-9:._-]{1,160}$/.test(value); }
function validInstallationId(value) { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function validSubscriptionVersion(value) { return Number.isSafeInteger(value) && value > 0; }
function matchesLegacyRecordIdentity(reminder, record) {
  return record?.id === reminder.reminder_id && record.remote?.scheduleId === reminder.schedule_id
    && hasCoherentSchedule(record.schedule)
    && record.remote.occurrenceId === `${reminder.schedule_id}:${record.schedule.nextOccurrenceAt}`;
}
function matchesLegacyReminderGeneration(reminder) {
  const { record } = reminder;
  return matchesLegacyRecordIdentity(reminder, record) && (record.taskId ?? null) === reminder.task_id
    && record.remote.version === reminder.version
    && String(record.remote.intentSequence ?? null) === String(reminder.intent_sequence);
}
function matchesLegacyDeliveryGeneration(reminder, delivery) {
  const { record } = reminder;
  const remote = record?.remote;
  return matchesLegacyReminderGeneration(reminder) && record.enabled === true && !record.deleted
    && remote?.state === 'active' && !remote.manualDisabled && !reminder.account_task_deleted
    && delivery.schedule_id === reminder.schedule_id && Number(delivery.reminder_version) === reminder.version
    && String(delivery.intent_sequence) === String(reminder.intent_sequence);
}
function matchesLegacyCurrentOccurrence(reminder, delivery) {
  return reminder.active === 1 && (reminder.task_id === null || validId(reminder.task_id))
    && matchesLegacyDeliveryGeneration(reminder, delivery)
    && reminder.record.remote.occurrenceId === delivery.occurrence_id
    && Date.parse(reminder.record.schedule.nextOccurrenceAt) === delivery.due_at;
}
function fingerprint(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function readLegacySnapshot({ dataDir }) {
  if (!path.isAbsolute(dataDir)) throw new Error('legacy data directory must be absolute');
  const filename = path.join(dataDir, 'timetag-push.sqlite');
  if (!fs.existsSync(filename) || fs.lstatSync(filename).isSymbolicLink()) return null;
  // Read committed rows from one SQLite snapshot, including records still in
  // the WAL. Receipt row order preserves their relative retention priority.
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const rows = {
      subscriptions: db.prepare('SELECT * FROM subscriptions ORDER BY account_id,installation_id').all(),
      focus: db.prepare('SELECT * FROM focus ORDER BY account_id,installation_id').all(),
      reminders: db.prepare('SELECT * FROM reminders ORDER BY account_id,installation_id,reminder_id').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY rowid').all(),
      fences: db.prepare('SELECT * FROM reminder_fences ORDER BY account_id,installation_id,reminder_id').all(),
      deliveries: db.prepare('SELECT * FROM deliveries ORDER BY account_id,installation_id,reminder_id,occurrence_id').all(),
    };
    db.exec('COMMIT');
    return { rows, sourceDigest: fingerprint(rows) };
  } finally { db.close(); }
}
function readLegacySourceDigest(options) { return readLegacySnapshot(options)?.sourceDigest ?? null; }

function legacyClockUpperBound(evidence, sourceDigest, sourceRows, reminders) {
  if (evidence?.sourceDigest !== sourceDigest || evidence.quiesced !== true
    || evidence.continuous !== true || !Number.isSafeInteger(evidence.upperBoundMs)) return null;
  const { upperBoundMs } = evidence;
  // A contradictory observation invalidates the source-wide attestation.
  if (sourceRows.subscriptions.some((row) => row.updated_at > upperBoundMs)
    || reminders.some(({ updated_at, record }) => updated_at > upperBoundMs
      || (record?.remote?.issuedAt !== undefined && !(Date.parse(record.remote.issuedAt) <= upperBoundMs)))
    || sourceRows.deliveries.some((row) => row.lease_until !== null && row.lease_until - LEASE_MS > upperBoundMs)) return null;
  return upperBoundMs;
}
function legacyReminderKey(row) { return JSON.stringify([row.account_id, row.installation_id, row.reminder_id]); }
function legacyDeliveryKey(row, occurrenceId) { return JSON.stringify([row.account_id, row.installation_id, row.reminder_id, occurrenceId]); }
function legacyReceiptOwnerKey(accountId, reminderId, scheduleId) { return JSON.stringify([accountId, reminderId, scheduleId]); }
function legacyOccurrenceTime(scheduleId, occurrenceId) {
  const prefix = `${scheduleId}:`;
  if (!occurrenceId.startsWith(prefix)) return null;
  const timestamp = occurrenceId.slice(prefix.length);
  const at = Date.parse(timestamp);
  return Number.isFinite(at) && iso(at) === timestamp ? at : null;
}
function provesLegacyCancellation(reminder, delivery, occurrenceTime, upperBoundMs, deliveries) {
  if (upperBoundMs === null || reminder.updated_at > upperBoundMs || upperBoundMs >= occurrenceTime
    || delivery.due_at !== occurrenceTime || delivery.schedule_id !== reminder.schedule_id
    || delivery.attempt !== 0 || delivery.next_attempt_at !== delivery.due_at
    || delivery.lease_token !== null || delivery.lease_until !== null
    || !validSubscriptionVersion(delivery.reminder_version) || reminder.version !== delivery.reminder_version + 1
    || (delivery.intent_sequence !== null && (reminder.intent_sequence === null || reminder.intent_sequence < delivery.intent_sequence))
    || (reminder.record?.remote?.intentSequence ?? null) !== reminder.intent_sequence
    || !matchesLegacyReminderGeneration(reminder)) return false;
  const { record } = reminder;
  const { occurrenceId, cancelledBy } = record.remote;
  if (occurrenceId === delivery.occurrence_id) {
    return reminder.active === 0 && record.enabled === false && record.remote.state === 'cancelled'
      && CANCELLING.has(cancelledBy) && record.deleted === (cancelledBy === 'task-delete');
  }
  // A different canonical occurrence in the adjacent enabled generation
  // corroborates the atomic replacement. SQLite retained no command verb.
  const successor = deliveries.get(legacyDeliveryKey(reminder, occurrenceId));
  return cancelledBy === undefined && successor !== undefined && !successor.pruned
    && matchesLegacyCurrentOccurrence(reminder, successor);
}
function retainPrunedLegacyOccurrence(deliveries, reminder, record) {
  const { occurrenceId, version, intentSequence } = record?.remote ?? {};
  const key = legacyDeliveryKey(reminder, occurrenceId);
  if (deliveries.has(key) || !validSubscriptionVersion(version) || version > reminder.version
    || (intentSequence != null && !Number.isSafeInteger(intentSequence))
    || !matchesLegacyRecordIdentity(reminder, record)) return;
  const dueAt = Date.parse(record.schedule.nextOccurrenceAt);
  deliveries.set(key, {
    account_id: reminder.account_id,
    installation_id: reminder.installation_id,
    reminder_id: reminder.reminder_id,
    occurrence_id: occurrenceId,
    schedule_id: reminder.schedule_id,
    due_at: dueAt,
    reminder_version: version,
    intent_sequence: intentSequence ?? null,
    attempt: 0,
    next_attempt_at: dueAt,
    state: 'unknown',
    pruned: true,
  });
}
function legacyReceiptReminder(status, body) {
  // Both results may retain the only snapshot of a worker-advanced occurrence.
  if (status === 409 && body?.kind === 'conflict') return body.current;
  if (status === 200 && body?.kind === 'success' && body.nextOccurrenceAt === body.reminder?.schedule?.nextOccurrenceAt) {
    return body.reminder;
  }
  return null;
}
function encodedKey(value, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64url');
    return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
  } catch { return null; }
}
function validP256dh(value) {
  const key = encodedKey(value, 65);
  if (!key || key[0] !== 4) return false;
  try { return crypto.ECDH.convertKey(key, 'prime256v1', undefined, undefined, 'uncompressed').length === 65; } catch { return false; }
}
function validEndpoint(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
    if (url.href !== value) return false;
    if (url.hostname === 'fcm.googleapis.com') return /^\/fcm\/send\/[A-Za-z0-9_:-]{16,4096}$/.test(url.pathname);
    if (url.hostname === 'web.push.apple.com') return /^\/[A-Za-z0-9._~-]{1,4096}$/.test(url.pathname);
    return url.hostname === 'updates.push.services.mozilla.com' && /^\/wpush\/v[12]\/[A-Za-z0-9_-]{16,4096}$/.test(url.pathname);
  } catch { return false; }
}
function validSubscription(subscription) { return subscription && typeof subscription === 'object' && validEndpoint(subscription.endpoint) && encodedKey(subscription.keys?.auth, 16) && validP256dh(subscription.keys?.p256dh); }
function scheduleFrom(input, now) {
  if (!input || typeof input !== 'object') return null;
  const schedule = {
    cadence: input.cadence,
    localDate: input.localDate,
    localTime: input.localTime,
    timeZone: input.timeZone,
    nextOccurrenceAt: input.nextOccurrenceAt,
    ...(input.anchorDate === undefined ? {} : { anchorDate: input.anchorDate }),
    ...(input.missingDatePolicy === undefined ? {} : { missingDatePolicy: input.missingDatePolicy }),
  };
  // This validates the exact persisted instant and its wall-clock fields,
  // including the selected later instant in a DST fold. The domain then
  // advances only genuinely past recurring schedules.
  return hasCoherentSchedule(schedule) ? nextFutureOccurrence(schedule, iso(now)) : null;
}
function openDatabase(dataDir) {
  if (!path.isAbsolute(dataDir) || !fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) throw new Error('TIMETAG_PUSH_DATA_DIR must be an absolute private directory');
  const filename = path.join(dataDir, 'timetag-push.sqlite');
  if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink()) throw new Error('The push database must not be a symbolic link');
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS subscriptions (account_id TEXT NOT NULL, installation_id TEXT NOT NULL, endpoint TEXT NOT NULL, expiration_time INTEGER, auth_key TEXT NOT NULL, p256dh_key TEXT NOT NULL, version INTEGER NOT NULL, active INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(account_id, installation_id)) STRICT;
    CREATE TABLE IF NOT EXISTS focus (account_id TEXT NOT NULL, installation_id TEXT NOT NULL, quiet_until INTEGER, PRIMARY KEY(account_id, installation_id)) STRICT;
    CREATE TABLE IF NOT EXISTS reminders (account_id TEXT NOT NULL, installation_id TEXT NOT NULL, reminder_id TEXT NOT NULL, task_id TEXT, schedule_id TEXT NOT NULL, record TEXT NOT NULL, version INTEGER NOT NULL, active INTEGER NOT NULL, intent_sequence INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(account_id, installation_id, reminder_id)) STRICT;
    CREATE TABLE IF NOT EXISTS receipts (account_id TEXT NOT NULL, idem_key TEXT NOT NULL, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, body TEXT, PRIMARY KEY(account_id, idem_key)) STRICT;
    CREATE TABLE IF NOT EXISTS reminder_fences (account_id TEXT NOT NULL, installation_id TEXT NOT NULL, reminder_id TEXT NOT NULL, intent_sequence INTEGER NOT NULL, PRIMARY KEY(account_id, installation_id, reminder_id)) STRICT;
    CREATE TABLE IF NOT EXISTS deliveries (account_id TEXT NOT NULL, installation_id TEXT NOT NULL, reminder_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, schedule_id TEXT NOT NULL, due_at INTEGER NOT NULL, reminder_version INTEGER NOT NULL, intent_sequence INTEGER, attempt INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER, next_attempt_at INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(account_id, installation_id, reminder_id, occurrence_id)) STRICT;
    CREATE TABLE IF NOT EXISTS worker_state (name TEXT PRIMARY KEY, heartbeat_at INTEGER NOT NULL) STRICT;`);
  return db;
}
function safeResult(row, now = Date.now()) {
  const active = Boolean(row?.active && (row.expiration_time === null || row.expiration_time > now));
  return row ? { state: active ? 'active' : 'inactive', subscriptionVersion: row.version, expiresAt: active && row.expiration_time !== null ? iso(row.expiration_time) : null } : { state: 'missing', subscriptionVersion: null, expiresAt: null };
}

function bindSubscriptionWrite(authorize, method, installationId, key, pendingCreate = false) {
  return authorize && ((connection) => authorize(connection, { method, installationId, key, pendingCreate }));
}

function invalidPushPermit() { return { status: 409, body: { error: 'invalid-push-permit' } }; }

const WITHDRAWAL_RECEIPT_PENDING = Symbol('withdrawal receipt pending');

function receiptFingerprints(input, authorization) {
  if (!authorization) return [fingerprint(input)];
  const { completeWrite, receiptOnly, waitForReceipt, withdrawalReceipt, ...permitIdentity } = authorization;
  if (!withdrawalReceipt) return [fingerprint({ input, authorization: permitIdentity })];
  // The old digest can still be verified while the exact receipt owner is known.
  return [fingerprint({ input, authorization: withdrawalReceipt }), fingerprint({ input, authorization: permitIdentity })];
}

function makeService({ dataDir, vapid, clock = () => Date.now(), sendPush }) {
  const db = openDatabase(dataDir);
  const transaction = (work) => { db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const sender = sendPush ?? ((input) => {
    let webPush;
    try { webPush = require('web-push'); } catch { throw Object.assign(new Error('push-unavailable'), { transient: false }); }
    webPush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
    return webPush.sendNotification(
      { endpoint: input.endpoint, keys: input.keys },
      JSON.stringify(input.payload),
      { TTL: 60, timeout: 15_000, vapidDetails: vapid },
    );
  });
  function receipt(accountId, idempotencyKey, input, work, shouldPersist = () => true, authorizeSubscription) {
    if (!validId(idempotencyKey)) return { status: 400, body: { error: 'invalid-idempotency-key' } };
    return transaction(() => {
      const authorization = authorizeSubscription?.(db);
      if (authorizeSubscription && !authorization) return invalidPushPermit();
      const { completeWrite, receiptOnly, waitForReceipt } = authorization ?? {};
      const fingerprints = receiptFingerprints(input, authorization);
      const old = db.prepare('SELECT * FROM receipts WHERE account_id=? AND idem_key=?').get(accountId, idempotencyKey);
      if (old) return fingerprints.includes(old.fingerprint) ? { status: old.status, body: old.body === null ? null : JSON.parse(old.body) } : { status: 409, body: { error: 'idempotency-key-reused' } };
      if (receiptOnly) return waitForReceipt ? WITHDRAWAL_RECEIPT_PENDING : invalidPushPermit();
      const result = work();
      completeWrite?.(result);
      if (!shouldPersist(result)) return result;
      db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)').run(accountId, idempotencyKey, fingerprints[0], result.status, result.body === null ? null : JSON.stringify(result.body));
      // Idempotency is a short-lived request guarantee. Keep the newest bounded
      // set per account so untrusted keys cannot grow the single-host database.
      db.prepare(`DELETE FROM receipts WHERE account_id=? AND rowid NOT IN (
        SELECT rowid FROM receipts WHERE account_id=? ORDER BY rowid DESC LIMIT ?
      )`).run(accountId, accountId, MAX_RECEIPTS_PER_ACCOUNT);
      return result;
    });
  }
  function getSubscription(accountId, installationId) { return safeResult(db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId), clock()); }
  function storedInstallationCount(accountId) { return db.prepare('SELECT COUNT(*) AS count FROM subscriptions WHERE account_id=?').get(accountId).count; }
  function retainedReminderIdentityCount(accountId) {
    return db.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT installation_id,reminder_id FROM reminders WHERE account_id=?
      UNION
      SELECT installation_id,reminder_id FROM reminder_fences WHERE account_id=?
    )`).get(accountId, accountId).count;
  }
  function pruneTerminalDeliveries(accountId) {
    db.prepare(`DELETE FROM deliveries WHERE account_id=? AND state NOT IN ('queued','leased') AND rowid NOT IN (
      SELECT rowid FROM deliveries WHERE account_id=? AND state NOT IN ('queued','leased')
      ORDER BY due_at DESC,rowid DESC LIMIT ?
    )`).run(accountId, accountId, MAX_TERMINAL_DELIVERIES_PER_ACCOUNT);
  }
  function activeReminderCount(accountId, now, includeInstallationId = null) {
    const includeTarget = includeInstallationId === null ? '' : ' OR reminders.installation_id=?';
    const values = [accountId, now];
    if (includeInstallationId !== null) values.push(includeInstallationId);
    return db.prepare(`SELECT COUNT(*) AS count FROM reminders
      LEFT JOIN subscriptions ON subscriptions.account_id=reminders.account_id
        AND subscriptions.installation_id=reminders.installation_id
      WHERE reminders.account_id=? AND reminders.active=1
        AND ((subscriptions.active=1 AND (subscriptions.expiration_time IS NULL OR subscriptions.expiration_time>?))${includeTarget})`).get(...values).count;
  }
  function putSubscription(accountId, installationId, payload, idempotencyKey, expectedVersion, authorize) {
    if (!validInstallationId(installationId) || !payload || payload.consent !== true) return { status: 400, body: { error: 'invalid-subscription' } };
    if (expectedVersion !== undefined && !validSubscriptionVersion(expectedVersion)) return { status: 400, body: { error: 'invalid-subscription-version' } };
    if (!validEndpoint(payload.subscription?.endpoint)) return { status: 422, body: { error: 'unsupported-endpoint' } };
    if (!validSubscription(payload.subscription)) return { status: 422, body: { error: 'invalid-subscription' } };
    const beforeReceipt = bindSubscriptionWrite(authorize, 'PUT', installationId, idempotencyKey);
    return receipt(accountId, idempotencyKey, { installationId, payload, expectedVersion }, () => {
      const now = clock(); const old = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId);
      if (old?.version !== expectedVersion) return { status: 412, body: { error: 'subscription-version-conflict' } };
      const expires = payload.subscription.expirationTime === null || payload.subscription.expirationTime === undefined ? null : Number(payload.subscription.expirationTime);
      if (expires !== null && (!Number.isFinite(expires) || expires <= now)) return { status: 400, body: { error: 'invalid-subscription' } };
      if (!old && storedInstallationCount(accountId) >= MAX_STORED_INSTALLATIONS_PER_ACCOUNT) return { status: 429, body: { error: 'storage_limit' } };
      const wasActive = safeResult(old, now).state === 'active';
      if (!wasActive) {
        // This installation's retained reminders resume too. Count them even
        // while its old subscription is inactive, so activation cannot take
        // the account beyond the aggregate remote-reminder cap.
        if (activeReminderCount(accountId, now, installationId) > MAX_ACTIVE_REMINDERS_PER_ACCOUNT) return { status: 429, body: { error: 'reminder_limit' } };
      }
      const version = (old?.version ?? 0) + 1;
      db.prepare(`INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,installation_id) DO UPDATE SET endpoint=excluded.endpoint,expiration_time=excluded.expiration_time,auth_key=excluded.auth_key,p256dh_key=excluded.p256dh_key,version=excluded.version,active=1,updated_at=excluded.updated_at`).run(accountId, installationId, payload.subscription.endpoint, expires, payload.subscription.keys.auth, payload.subscription.keys.p256dh, version, 1, now);
      return { status: 200, body: safeResult(db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId), now) };
    }, (result) => result.body?.error !== 'reminder_limit' && result.body?.error !== 'storage_limit', beforeReceipt);
  }
  function deleteSubscription(accountId, installationId, idempotencyKey, pendingCreate = false, authorize) {
    if (pendingCreate && !validInstallationId(installationId)) return { status: 400, body: { error: 'invalid-installation-id' } };
    const beforeReceipt = bindSubscriptionWrite(authorize, 'DELETE', installationId, idempotencyKey, pendingCreate);
    return receipt(accountId, idempotencyKey, { installationId, delete: true, pendingCreate: pendingCreate || undefined }, () => {
      const now = clock();
      const revoked = db.prepare('UPDATE subscriptions SET active=0,version=version+1,updated_at=? WHERE account_id=? AND installation_id=?').run(now, accountId, installationId);
      if (revoked.changes === 0) {
        if (!pendingCreate) return { status: 404, body: { error: 'subscription-not-found' } };
        if (storedInstallationCount(accountId) >= MAX_STORED_INSTALLATIONS_PER_ACCOUNT) return { status: 429, body: { error: 'storage_limit' } };
        // A reserved inactive version fences the still-pending unversioned PUT.
        db.prepare("INSERT INTO subscriptions VALUES(?,?,'',NULL,'','',1,0,?)").run(accountId, installationId, now);
      }
      db.prepare('DELETE FROM focus WHERE account_id=? AND installation_id=?').run(accountId, installationId);
      // Preserve queued future occurrences so re-enabling this installation
      // before they are due resumes delivery. A request already leased to the
      // old subscription is cancelled and can never be finished or replayed.
      // Its recurring successor is still due to this local reminder, so queue
      // that successor while invalidating the old lease.
      const leased = db.prepare("SELECT * FROM deliveries WHERE account_id=? AND installation_id=? AND state='leased'").all(accountId, installationId);
      db.prepare("UPDATE deliveries SET state='cancelled',lease_token=NULL,lease_until=NULL WHERE account_id=? AND installation_id=? AND state='leased'").run(accountId, installationId);
      for (const row of leased) {
        const reminder = db.prepare('SELECT * FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?').get(accountId, installationId, row.reminder_id);
        const record = reminder ? JSON.parse(reminder.record) : null;
        if (reminder && reminder.active && `${reminder.schedule_id}:${record.schedule.nextOccurrenceAt}` === row.occurrence_id) advanceAfterConsumption(row, reminder, now);
      }
      pruneTerminalDeliveries(accountId);
      return { status: 204, body: null };
    }, (result) => result.status !== 404 && result.body?.error !== 'storage_limit', beforeReceipt);
  }
  function putFocus(accountId, installationId, quietUntil, idempotencyKey) {
    const parsed = quietUntil === null ? null : Date.parse(quietUntil);
    if (!validInstallationId(installationId) || (quietUntil !== null && (!Number.isFinite(parsed) || iso(parsed) !== quietUntil || parsed <= clock()))) return { status: 422, body: { error: 'invalid-focus' } };
    return receipt(accountId, idempotencyKey, { installationId, quietUntil }, () => {
      const subscription = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId);
      if (safeResult(subscription, clock()).state !== 'active') return { status: 422, body: { error: 'subscription_inactive' } };
      db.prepare('INSERT INTO focus VALUES(?,?,?) ON CONFLICT(account_id,installation_id) DO UPDATE SET quiet_until=excluded.quiet_until').run(accountId, installationId, parsed);
      return { status: 200, body: { quietUntil } };
    }, (result) => result.body?.error !== 'subscription_inactive');
  }
  function queue(record, accountId, installationId, reminderId, scheduleId, version, intentSequence) {
    const dueAt = Date.parse(record.schedule.nextOccurrenceAt);
    const occurrenceId = `${scheduleId}:${record.schedule.nextOccurrenceAt}`;
    db.prepare(`INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,0,NULL,NULL,?,'queued')
      ON CONFLICT(account_id,installation_id,reminder_id,occurrence_id) DO UPDATE SET
        schedule_id=excluded.schedule_id,due_at=excluded.due_at,reminder_version=excluded.reminder_version,
        intent_sequence=excluded.intent_sequence,
        attempt=CASE WHEN deliveries.state IN ('queued','leased') THEN deliveries.attempt ELSE 0 END,
        lease_token=CASE WHEN deliveries.state='leased' THEN deliveries.lease_token ELSE NULL END,
        lease_until=CASE WHEN deliveries.state='leased' THEN deliveries.lease_until ELSE NULL END,
        next_attempt_at=CASE WHEN deliveries.state IN ('queued','leased') THEN deliveries.next_attempt_at ELSE excluded.next_attempt_at END,
        state=CASE WHEN deliveries.state IN ('queued','leased') THEN deliveries.state ELSE 'queued' END
      WHERE deliveries.state IN ('cancelled','queued','leased','missed','suppressed')`).run(accountId, installationId, reminderId, occurrenceId, scheduleId, dueAt, version, intentSequence ?? null, dueAt);
    return occurrenceId;
  }
  function cancelPendingDeliveries(accountId, installationId, reminderId, keepOccurrenceId = null) {
    const keep = keepOccurrenceId === null ? '' : ' AND occurrence_id<>?';
    const values = [accountId, installationId, reminderId];
    if (keepOccurrenceId !== null) values.push(keepOccurrenceId);
    db.prepare(`UPDATE deliveries SET state='cancelled',lease_token=NULL,lease_until=NULL
      WHERE account_id=? AND installation_id=? AND reminder_id=? AND state IN ('queued','leased')${keep}`).run(...values);
    pruneTerminalDeliveries(accountId);
  }
  function executeReminderCommand(accountId, command, idempotencyKey) {
    if (!command || !validInstallationId(command.installationId) || !validId(command.reminderId) || !OPERATIONS.has(command.operation) || (command.taskId !== undefined && !validId(command.taskId)) || (command.expectedVersion !== undefined && !Number.isSafeInteger(command.expectedVersion)) || (command.intentSequence !== undefined && !Number.isSafeInteger(command.intentSequence))) return { status: 400, body: { error: 'invalid-command' } };
    return receipt(accountId, idempotencyKey, command, () => {
      const now = clock(); const { installationId, reminderId } = command;
      // A task lifecycle operation is meaningful only when the caller proves
      // the task that owns it. Do this before a missing-record cancellation
      // can create an ordering fence.
      if (TASK_LIFECYCLE.has(command.operation) && command.taskId === undefined) return { status: 422, body: { kind: 'rejected', code: 'task_owner_mismatch' } };
      const previous = db.prepare('SELECT * FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?').get(accountId, installationId, reminderId);
      const fence = db.prepare('SELECT intent_sequence FROM reminder_fences WHERE account_id=? AND installation_id=? AND reminder_id=?').get(accountId, installationId, reminderId);
      if (fence && (command.intentSequence === undefined || command.intentSequence <= fence.intent_sequence)) return { status: 422, body: { kind: 'rejected', code: 'stale_intent' } };
      const hasNewerIntent = previous && command.intentSequence !== undefined
        && (previous.intent_sequence === null || command.intentSequence > previous.intent_sequence);
      const staleIntent = previous && previous.intent_sequence !== null
        && command.intentSequence !== undefined
        && command.intentSequence <= previous.intent_sequence;
      if (previous && command.expectedVersion !== undefined && previous.version !== command.expectedVersion) return { status: 409, body: { kind: 'conflict', current: JSON.parse(previous.record) } };
      if (staleIntent) return { status: 422, body: { kind: 'rejected', code: 'stale_intent' } };
      if (previous && command.expectedVersion === undefined && !hasNewerIntent) return { status: 409, body: { kind: 'conflict', current: JSON.parse(previous.record) } };
      let record = previous ? JSON.parse(previous.record) : null;
      if (!record && command.operation !== 'create') {
        if (CANCELLING.has(command.operation) && command.intentSequence !== undefined) {
          const knownInstallation = db.prepare('SELECT 1 FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId);
          if (knownInstallation && !fence && retainedReminderIdentityCount(accountId) >= MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'storage_limit' } };
          if (!knownInstallation) return { status: 422, body: { kind: 'rejected', code: 'reminder_not_found' } };
          db.prepare(`INSERT INTO reminder_fences VALUES(?,?,?,?) ON CONFLICT(account_id,installation_id,reminder_id)
            DO UPDATE SET intent_sequence=MAX(intent_sequence,excluded.intent_sequence)`).run(accountId, installationId, reminderId, command.intentSequence);
        }
        return { status: 422, body: { kind: 'rejected', code: 'reminder_not_found' } };
      }
      if (!record) record = { id: reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, remote: { state: 'active' } };
      if (!previous && !fence && command.operation === 'create' && retainedReminderIdentityCount(accountId) >= MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'storage_limit' } };
      // An explicit edit is allowed to move a reminder to another task or make
      // it standalone. Task lifecycle commands remain bound to the saved task
      // identity, including after an earlier unlink.
      if (command.operation !== 'update' && command.taskId !== undefined && command.taskId !== record.taskId) return { status: 422, body: { kind: 'rejected', code: 'task_owner_mismatch' } };
      if (command.operation === 'update') record.taskId = command.taskId;
      if (command.schedule !== undefined) {
        const schedule = scheduleFrom(command.schedule, now);
        if (!schedule) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
        record.schedule = schedule; record.kind = 'scheduled';
      }
      if (!record.schedule) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
      if (previous && command.scheduleId !== undefined && command.scheduleId !== previous.schedule_id) return { status: 409, body: { kind: 'conflict', current: JSON.parse(previous.record) } };
      const scheduleId = previous?.schedule_id ?? crypto.randomUUID();
      const version = (previous?.version ?? 0) + 1;
      const cancelling = CANCELLING.has(command.operation); const restoring = RESTORING.has(command.operation);
      const manualDisabled = record.remote?.manualDisabled === true;
      const consumedOneTimeUpdate = previous && previous.active !== 1 && record.schedule?.cadence === 'once'
        && command.operation === 'update' && command.schedule === undefined;
      if (cancelling) {
        record.enabled = false; record.deleted = command.operation === 'task-delete';
        cancelPendingDeliveries(accountId, installationId, reminderId);
        if (command.intentSequence !== undefined) db.prepare(`INSERT INTO reminder_fences VALUES(?,?,?,?) ON CONFLICT(account_id,installation_id,reminder_id)
          DO UPDATE SET intent_sequence=MAX(intent_sequence,excluded.intent_sequence)`).run(accountId, installationId, reminderId, command.intentSequence);
      } else if (restoring) {
        if (record.enabled === false && command.operation === 'task-undo-delete' && !record.deleted) return { status: 422, body: { kind: 'rejected', code: 'restore_ineligible' } };
        const next = nextFutureOccurrence(record.schedule, iso(now)); if (!next) return { status: 422, body: { kind: 'rejected', code: 'no-future-occurrence' } };
        record.schedule = next;
        if (!manualDisabled && (command.operation === 'task-undo-delete' || record.remote?.cancelledBy === 'task-done')) {
          record.enabled = true;
          record.deleted = false;
        }
      } else if (command.operation === 'update' && command.schedule !== undefined) {
        record.enabled = true;
        record.deleted = false;
      } else if (consumedOneTimeUpdate) {
        record.enabled = false;
      }
      if (record.enabled) {
        const subscription = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId);
        if (safeResult(subscription, now).state !== 'active') return { status: 422, body: { kind: 'rejected', code: 'subscription_inactive' } };
        if (!previous || previous.active !== 1) {
          if (activeReminderCount(accountId, now) >= MAX_ACTIVE_REMINDERS_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'reminder_limit' } };
        }
      }
      const occurrenceId = `${scheduleId}:${record.schedule.nextOccurrenceAt}`;
      record.remote = { ...record.remote, state: cancelling || !record.enabled ? 'cancelled' : 'active', scheduleId, version, occurrenceId, ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }), ...(cancelling ? { cancelledBy: command.operation } : { cancelledBy: undefined }), ...(command.operation === 'cancel' ? { manualDisabled: true } : {}), ...(command.operation === 'update' && command.schedule !== undefined ? { manualDisabled: undefined } : {}), issuedAt: record.remote?.issuedAt ?? iso(now), pendingOperation: undefined, idempotencyKey: undefined };
      db.prepare(`INSERT INTO reminders VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,installation_id,reminder_id) DO UPDATE SET task_id=excluded.task_id,schedule_id=excluded.schedule_id,record=excluded.record,version=excluded.version,active=excluded.active,intent_sequence=excluded.intent_sequence,updated_at=excluded.updated_at`).run(accountId, installationId, reminderId, command.taskId ?? record.taskId ?? null, scheduleId, JSON.stringify(record), version, record.enabled ? 1 : 0, record.remote.intentSequence ?? null, now);
      if (record.enabled) {
        cancelPendingDeliveries(accountId, installationId, reminderId, occurrenceId);
        queue(record, accountId, installationId, reminderId, scheduleId, version, record.remote.intentSequence);
      }
      return { status: 200, body: { kind: 'success', reminder: record, nextOccurrenceAt: record.schedule.nextOccurrenceAt } };
    }, (result) => result.body?.code !== 'subscription_inactive' && result.body?.code !== 'reminder_limit' && result.body?.code !== 'storage_limit');
  }
  function claimDueDeliveries(limit = 1) {
    return transaction(() => {
      const now = clock();
      db.prepare("UPDATE deliveries SET state='queued',lease_token=NULL,lease_until=NULL WHERE state='leased' AND lease_until<?").run(now);
      // A restart may discover a stale occurrence. Claim it so its recurrence is
      // consumed below; never leave it queued for a later accidental replay.
      const candidates = db.prepare(`SELECT deliveries.* FROM deliveries
        JOIN subscriptions ON subscriptions.account_id=deliveries.account_id
          AND subscriptions.installation_id=deliveries.installation_id
        WHERE deliveries.state='queued' AND deliveries.next_attempt_at<=? AND subscriptions.active=1
          AND (subscriptions.expiration_time IS NULL OR subscriptions.expiration_time>?)
        ORDER BY deliveries.due_at LIMIT ?`).all(now, now, Math.max(1, Math.min(Number.isSafeInteger(limit) ? limit : 1, 8)));
      const claim = db.prepare("UPDATE deliveries SET state='leased',lease_token=?,lease_until=? WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=? AND state='queued'");
      return candidates.flatMap((row) => { const token = crypto.randomUUID(); return claim.run(token, now + LEASE_MS, row.account_id, row.installation_id, row.reminder_id, row.occurrence_id).changes === 1 ? [{ ...row, lease_token: token }] : []; });
    });
  }
  function fallbackForLocalDelivery(accountId, input) {
    if (!input || !validInstallationId(input.installationId) || !validId(input.reminderId) || typeof input.occurredAt !== 'string') return { status: 400, body: { error: 'invalid-fallback' } };
    const occurredAt = Date.parse(input.occurredAt);
    if (!Number.isFinite(occurredAt) || iso(occurredAt) !== input.occurredAt) return { status: 400, body: { error: 'invalid-fallback' } };
    return transaction(() => {
      const reminder = db.prepare('SELECT * FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?').get(accountId, input.installationId, input.reminderId);
      if (!reminder) return { status: 200, body: { state: 'remote' } };
      const occurrenceId = `${reminder.schedule_id}:${input.occurredAt}`;
      const row = db.prepare('SELECT * FROM deliveries WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=?').get(accountId, input.installationId, input.reminderId, occurrenceId);
      if (!row) return { status: 200, body: { state: 'remote' } };
      const now = clock();
      if (row.due_at !== occurredAt || row.due_at > now || row.due_at < now - FRESHNESS_MS) return { status: 200, body: { state: 'remote' } };
      if (row.state === 'failed' || row.state === 'local') return { status: 200, body: { state: 'local' } };
      if (row.state !== 'queued' && row.state !== 'leased') return { status: 200, body: { state: 'remote' } };
      const subscription = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, input.installationId);
      const focus = db.prepare('SELECT * FROM focus WHERE account_id=? AND installation_id=?').get(accountId, input.installationId);
      if (focus?.quiet_until && (focus.quiet_until > row.due_at || focus.quiet_until > now)) return { status: 200, body: { state: 'remote' } };
      if (row.state === 'leased' && row.lease_until >= now) return { status: 200, body: { state: 'pending' } };
      if (row.state === 'queued' && safeResult(subscription, now).state === 'active' && health().healthy && now < row.due_at + LOCAL_HANDOFF_MS) return { status: 200, body: { state: 'pending' } };
      const consumed = db.prepare(`UPDATE deliveries SET state='local',lease_token=NULL,lease_until=NULL
        WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=? AND state=?
          AND (state='queued' OR lease_until<?)`).run(accountId, input.installationId, input.reminderId, occurrenceId, row.state, now);
      if (consumed.changes === 1) advanceAfterConsumption(row, reminder, clock());
      if (consumed.changes === 1) { pruneTerminalDeliveries(accountId); return { status: 200, body: { state: 'local' } }; }
      return { status: 200, body: { state: 'pending' } };
    });
  }
  function advanceAfterConsumption(row, reminder, now) {
    const current = JSON.parse(reminder.record);
    if (current.schedule.cadence === 'once') {
      db.prepare('UPDATE reminders SET active=0,updated_at=? WHERE account_id=? AND installation_id=? AND reminder_id=? AND version=?').run(now, row.account_id, row.installation_id, row.reminder_id, reminder.version);
      return;
    }
    const next = nextFutureOccurrence(current.schedule, iso(Math.max(now, Date.parse(current.schedule.nextOccurrenceAt)) + 1));
    if (!next) return;
    const record = current;
    record.schedule = next;
    record.remote = {
      ...record.remote,
      version: reminder.version,
      occurrenceId: `${reminder.schedule_id}:${next.nextOccurrenceAt}`,
    };
    const updated = db.prepare('UPDATE reminders SET record=?,version=?,updated_at=? WHERE account_id=? AND installation_id=? AND reminder_id=? AND version=?').run(JSON.stringify(record), reminder.version, now, row.account_id, row.installation_id, row.reminder_id, reminder.version);
    if (updated.changes === 1) queue(record, row.account_id, row.installation_id, row.reminder_id, reminder.schedule_id, reminder.version, reminder.intent_sequence);
  }
  function finish(row, state, updates = {}) {
    const finished = db.prepare(`UPDATE deliveries SET state=?,attempt=COALESCE(?,attempt),next_attempt_at=COALESCE(?,next_attempt_at),lease_token=NULL,lease_until=NULL WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=? AND state='leased' AND lease_token=?`).run(state, updates.attempt ?? null, updates.nextAttempt ?? null, row.account_id, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token).changes === 1;
    if (finished && state !== 'queued') pruneTerminalDeliveries(row.account_id);
    return finished;
  }
  function consume(row, state, now) {
    return transaction(() => {
      const finished = finish(row, state);
      if (finished) {
        // The provider await can overlap a same-occurrence editor update. Read
        // the newest matching record before advancing a recurrence, otherwise
        // an old claimed snapshot could replace the user's current revision.
        const latest = db.prepare('SELECT * FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?').get(row.account_id, row.installation_id, row.reminder_id);
        const latestRecord = latest ? JSON.parse(latest.record) : null;
        if (latest && latest.active && `${latest.schedule_id}:${latestRecord.schedule.nextOccurrenceAt}` === row.occurrence_id) advanceAfterConsumption(row, latest, now);
      }
      return finished;
    });
  }
  function ownsLiveLease(row, now) {
    return db.prepare(`SELECT 1 FROM deliveries WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=? AND state='leased' AND lease_token=? AND lease_until>=?`).get(row.account_id, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token, now);
  }
  function disableAfterPermanentFailure(row, reminder, subscription, now) {
    const record = JSON.parse(reminder.record);
    record.enabled = false;
    record.remote = { ...record.remote, state: 'failed', version: reminder.version };
    db.prepare(`UPDATE reminders SET record=?,active=0,updated_at=? WHERE account_id=? AND installation_id=? AND reminder_id=? AND version=?`).run(JSON.stringify(record), now, row.account_id, row.installation_id, row.reminder_id, reminder.version);
    db.prepare(`UPDATE subscriptions SET active=0,version=version+1,updated_at=? WHERE account_id=? AND installation_id=? AND version=?`).run(now, row.account_id, row.installation_id, subscription.version);
  }
  async function recordDeliveryResult(row) {
    const now = clock();
    const reminder = db.prepare('SELECT * FROM reminders WHERE account_id=? AND installation_id=? AND reminder_id=?').get(row.account_id, row.installation_id, row.reminder_id);
    const sub = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(row.account_id, row.installation_id);
    const focus = db.prepare('SELECT * FROM focus WHERE account_id=? AND installation_id=?').get(row.account_id, row.installation_id);
    const liveRow = db.prepare(`SELECT * FROM deliveries WHERE account_id=? AND installation_id=? AND reminder_id=? AND occurrence_id=?
      AND state='leased' AND lease_token=?`).get(row.account_id, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token);
    const currentRecord = reminder ? JSON.parse(reminder.record) : null;
    const currentOccurrenceId = reminder && currentRecord ? `${reminder.schedule_id}:${currentRecord.schedule.nextOccurrenceAt}` : null;
    if (!liveRow || !reminder || !reminder.active || currentOccurrenceId !== row.occurrence_id || (liveRow.intent_sequence !== null && reminder.intent_sequence !== liveRow.intent_sequence)) { finish(row, 'cancelled'); return; }
    if (!sub?.active || (sub.expiration_time !== null && sub.expiration_time <= now)) { consume(row, 'local', now); return; }
    if (row.due_at < now - FRESHNESS_MS) { consume(row, 'missed', now); return; }
    if (focus?.quiet_until && (focus.quiet_until > row.due_at || focus.quiet_until > now)) { consume(row, 'suppressed', now); return; }
    const record = JSON.parse(reminder.record);
    const payload = { v: 1, occurrenceId: row.occurrence_id, scheduleId: row.schedule_id, reminderId: row.reminder_id, route: '/', title: record.title ?? 'Reminder', body: 'You have a reminder', tag: `timetag:${row.occurrence_id}` };
    try {
      if (!ownsLiveLease(row, clock())) return;
      let timeout;
      const answer = await Promise.race([
        sender({ endpoint: sub.endpoint, keys: { auth: sub.auth_key, p256dh: sub.p256dh_key }, payload }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(Object.assign(new Error('push-timeout'), { code: 'ETIMEDOUT' })), 15_000); }),
      ]).finally(() => clearTimeout(timeout));
      const status = answer?.statusCode ?? answer?.status;
      if (status === 404 || status === 410) { consume(row, 'failed', clock()); db.prepare('UPDATE subscriptions SET active=0,version=version+1,updated_at=? WHERE account_id=? AND installation_id=? AND version=?').run(clock(), row.account_id, row.installation_id, sub.version); return; }
      if (status && (status < 200 || status >= 300)) throw Object.assign(new Error(`push-status-${status}`), { statusCode: status, transient: status === 408 || status === 429 || status >= 500 });
      consume(row, 'sent', clock());
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        consume(row, 'failed', clock());
        db.prepare('UPDATE subscriptions SET active=0,version=version+1,updated_at=? WHERE account_id=? AND installation_id=? AND version=?').run(clock(), row.account_id, row.installation_id, sub.version);
        return;
      }
      const attempt = row.attempt + 1;
      const transient = error?.transient === true || error?.statusCode === 408 || error?.statusCode === 429 || error?.statusCode >= 500 || error?.code === 'ECONNRESET' || error?.code === 'ETIMEDOUT';
      if (transient && attempt < MAX_ATTEMPTS) {
        finish(row, 'queued', { attempt, nextAttempt: clock() + RETRIES_MS[attempt - 1] });
      } else {
        // A retry budget is per occurrence. Any terminal failure advances a
        // recurrence but leaves a still-valid device subscription intact.
        consume(row, 'failed', clock());
      }
    }
  }
  function heartbeat() { db.prepare('INSERT INTO worker_state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET heartbeat_at=excluded.heartbeat_at').run('push', clock()); }
  function health() {
    const row = db.prepare('SELECT heartbeat_at FROM worker_state WHERE name=?').get('push');
    return { healthy: Boolean(row && row.heartbeat_at >= clock() - HEALTHY_HEARTBEAT_MS) };
  }
  function getConfig() { return { applicationServerKey: vapid.publicKey }; }
  function close() { db.close(); }
  return { getSubscription, putSubscription, deleteSubscription, putFocus, executeReminderCommand, fallbackForLocalDelivery, claimDueDeliveries, recordDeliveryResult, heartbeat, health, getConfig, close };
}
function createPushService({ dataDir, vapid }) {
  if (!vapid?.subject || !vapid?.publicKey || !vapid?.privateKey) throw new Error('push-unavailable');
  let webPush;
  try { webPush = require('web-push'); } catch { throw new Error('push-unavailable'); }
  try { webPush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey); } catch { throw new Error('push-unavailable'); }
  return makeService({ dataDir, vapid });
}
function createPushServiceForTest({ dataDir, clock, sendPush }) { return makeService({ dataDir, clock, sendPush, vapid: { subject: 'mailto:test@example.invalid', publicKey: 'test', privateKey: 'test' } }); }

function asDate(value) { return new Date(value); }
/**
 * PostgreSQL is the durable multi-worker implementation.  Its API mirrors the
 * development service, but every operation is async because its ownership
 * fences are database transactions rather than a process-local SQLite lock.
 */
function createPostgresPushServiceCore({ pool, clock = () => Date.now(), sendPush, applicationServerKey = null, requireSyncedTasks = false } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('pool is required');
  if (typeof sendPush !== 'function') throw new TypeError('sendPush is required');
  const now = () => new Date(clock());
  const pruneTerminalDeliveries = (client, uid) => pruneStoredTerminalDeliveries(client, uid, now());
  const withTransaction = async (work) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  };
  const rowSubscription = (row, at = now()) => {
    const active = Boolean(row?.active && (row.expires_at === null || new Date(row.expires_at) > at));
    return row ? { state: active ? 'active' : 'inactive', subscriptionVersion: Number(row.version), expiresAt: active && row.expires_at ? new Date(row.expires_at).toISOString() : null } : { state: 'missing', subscriptionVersion: null, expiresAt: null };
  };
  const lockAccount = async (client, uid) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [uid]);
  };
  const usesTaskAuthority = async (client) => requireSyncedTasks || await hasTable(client, 'timetag_sync_objects');
  const taskNotConfirmed = () => ({ status: 422, body: { kind: 'rejected', code: 'task_not_confirmed' } });
  const restoreIneligible = () => ({ status: 422, body: { kind: 'rejected', code: 'restore_ineligible' } });
  const canDeliverForTask = async (client, uid, taskId, revision) => taskId == null ||
    !(await usesTaskAuthority(client)) || admitsTaskRevision(await getLiveTask(client, uid, taskId), Number(revision));
  const receipt = async (client, uid, key, input, work, authorize, authorizeSubscription) => {
    if (!validId(key)) return { status: 400, body: { error: 'invalid-idempotency-key' } };
    const authorization = authorizeSubscription ? await authorizeSubscription(client) : undefined;
    if (authorizeSubscription && !authorization) return invalidPushPermit();
    await lockAccount(client, uid);
    const { completeWrite, receiptOnly, waitForReceipt } = authorization ?? {};
    const fingerprints = receiptFingerprints(input, authorization);
    const old = await client.query('SELECT fingerprint,status,body FROM timetag_push_receipts WHERE uid=$1 AND idem_key=$2 FOR UPDATE', [uid, key]);
    if (old.rowCount && !fingerprints.includes(old.rows[0].fingerprint)) return { status: 409, body: { error: 'idempotency-key-reused' } };
    const rejection = await authorize?.(Boolean(old.rowCount));
    if (rejection) return rejection;
    if (old.rowCount) return { status: old.rows[0].status, body: old.rows[0].body };
    if (receiptOnly) return waitForReceipt ? WITHDRAWAL_RECEIPT_PENDING : invalidPushPermit();
    const result = await work();
    await completeWrite?.(result);
    if (result.persist !== false) {
      await client.query('INSERT INTO timetag_push_receipts(uid,idem_key,fingerprint,status,body,created_at) VALUES($1,$2,$3,$4,$5,$6)', [uid, key, fingerprints[0], result.status, result.body, now()]);
      await client.query(`DELETE FROM timetag_push_receipts WHERE uid=$1 AND receipt_id NOT IN (
        SELECT receipt_id FROM timetag_push_receipts WHERE uid=$1 ORDER BY receipt_id DESC LIMIT $2
      )`, [uid, MAX_RECEIPTS_PER_ACCOUNT]);
    }
    return { status: result.status, body: result.body };
  };
  const cancelPending = async (client, uid, installationId, reminderId, keepOccurrenceId = null) => {
    const suffix = keepOccurrenceId === null ? '' : ' AND occurrence_id<>$4';
    const values = keepOccurrenceId === null
      ? [uid, installationId, reminderId]
      : [uid, installationId, reminderId, keepOccurrenceId];
    await client.query(`UPDATE timetag_push_deliveries SET state='cancelled',lease_token=NULL,lease_until=NULL
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND state IN ('queued','leased')${suffix}`, values);
    await pruneTerminalDeliveries(client, uid);
  };
  async function nextQueueableOccurrence(client, target, schedule, at) {
    const linked = target.task_id != null;
    let next = schedule;
    while (next) {
      const result = await client.query(`SELECT state,attempt,last_error FROM timetag_push_deliveries
        WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4`, [
        target.uid, target.installation_id, target.reminder_id, `${target.schedule_id}:${next.nextOccurrenceAt}`,
      ]);
      const row = result.rows[0];
      // Older imports kept the attempt count without recording the retry's
      // provenance. PostgreSQL records its definite 429 retries separately.
      const oldImportedRetry = linked && row?.state === 'cancelled' && row.attempt > 0 && row.last_error === null;
      if (row?.last_error !== LEGACY_IMPORT_RETRY && row?.last_error !== LEGACY_AMBIGUOUS_LEASE && !oldImportedRetry
        && !(linked && NON_REPLAYABLE_DELIVERY_STATES.has(row?.state))) return next;
      next = nextFutureOccurrence(next, iso(Math.max(at.valueOf(), Date.parse(next.nextOccurrenceAt))));
    }
    return null;
  }
  const enqueue = async (client, uid, installationId, reminder) => {
    const schedule = reminder.record.schedule;
    const occurrenceId = `${reminder.schedule_id}:${schedule.nextOccurrenceAt}`;
    await client.query(`INSERT INTO timetag_push_deliveries(uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,intent_sequence,attempt,next_attempt_at,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$6,'queued')
      ON CONFLICT(uid,installation_id,reminder_id,occurrence_id) DO UPDATE SET
        schedule_id=EXCLUDED.schedule_id,
        due_at=EXCLUDED.due_at,
        reminder_version=EXCLUDED.reminder_version,
        intent_sequence=EXCLUDED.intent_sequence,
        attempt=CASE WHEN timetag_push_deliveries.state IN ('queued','leased') THEN timetag_push_deliveries.attempt ELSE 0 END,
        lease_token=CASE WHEN timetag_push_deliveries.state='leased' THEN timetag_push_deliveries.lease_token ELSE NULL END,
        lease_until=CASE WHEN timetag_push_deliveries.state='leased' THEN timetag_push_deliveries.lease_until ELSE NULL END,
        next_attempt_at=CASE WHEN timetag_push_deliveries.state IN ('queued','leased') THEN timetag_push_deliveries.next_attempt_at ELSE EXCLUDED.next_attempt_at END,
        last_error=NULLIF(NULLIF(timetag_push_deliveries.last_error,$9),$10),
        state=CASE WHEN timetag_push_deliveries.state IN ('queued','leased') THEN timetag_push_deliveries.state ELSE 'queued' END
      WHERE timetag_push_deliveries.state IN ('cancelled','queued','leased','missed','suppressed')
        AND timetag_push_deliveries.last_error IS DISTINCT FROM $11
        AND NOT ($12::boolean AND timetag_push_deliveries.state='cancelled'
          AND timetag_push_deliveries.attempt>0 AND timetag_push_deliveries.last_error IS NULL)`, [
      uid, installationId, reminder.reminder_id, occurrenceId, reminder.schedule_id, asDate(schedule.nextOccurrenceAt),
      reminder.version, reminder.intent_sequence, LEGACY_IMPORT_QUEUED, LEGACY_IMPORT_ADVANCED, LEGACY_IMPORT_RETRY, reminder.task_id != null,
    ]);
  };
  const getReminder = async (client, uid, installationId, reminderId, lock = '') => {
    const result = await client.query(`SELECT * FROM timetag_push_reminders WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 ${lock}`, [uid, installationId, reminderId]);
    return result.rows[0] ?? null;
  };
  const hydrateReminder = (row) => row && ({ ...row, version: Number(row.version), record: row.record });
  const storedInstallationCount = async (client, uid) => Number((await client.query(
    'SELECT count(*)::int AS count FROM timetag_push_installations WHERE uid=$1', [uid],
  )).rows[0].count);
  const retainedReminderIdentityCount = async (client, uid) => Number((await client.query(`SELECT count(*)::int AS count FROM (
    SELECT installation_id,reminder_id FROM timetag_push_reminders WHERE uid=$1
    UNION
    SELECT installation_id,reminder_id FROM timetag_push_fences WHERE uid=$1
  ) identities`, [uid])).rows[0].count);
  const activeReminderCount = async (client, uid, at, includeInstallationId = null) => {
    const values = includeInstallationId === null ? [uid, at] : [uid, at, includeInstallationId];
    const target = includeInstallationId === null ? '' : ' OR r.installation_id=$3';
    const result = await client.query(`SELECT count(*)::int AS count FROM timetag_push_reminders r
      LEFT JOIN timetag_push_installations i ON i.uid=r.uid AND i.installation_id=r.installation_id
      WHERE r.uid=$1 AND r.active=true AND ((i.active=true AND (i.expires_at IS NULL OR i.expires_at>$2))${target})`, values);
    return Number(result.rows[0].count);
  };
  const advanceAfterConsumption = async (client, row, at) => {
    const reminder = hydrateReminder(await getReminder(client, row.uid, row.installation_id, row.reminder_id, 'FOR UPDATE'));
    if (!reminder || !reminder.active) return;
    if (!await canDeliverForTask(client, row.uid, reminder.task_id, reminder.task_revision)) return;

    const currentOccurrenceId = `${reminder.schedule_id}:${reminder.record.schedule.nextOccurrenceAt}`;
    if (currentOccurrenceId !== row.occurrence_id) return;

    if (reminder.record.schedule.cadence === 'once') {
      await client.query(`UPDATE timetag_push_reminders SET active=false,updated_at=$5
        WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND version=$4`, [
        row.uid,
        row.installation_id,
        row.reminder_id,
        reminder.version,
        at,
      ]);
      return;
    }

    const successor = nextFutureOccurrence(
      reminder.record.schedule,
      iso(Math.max(at.valueOf(), Date.parse(reminder.record.schedule.nextOccurrenceAt)) + 1),
    );
    const next = await nextQueueableOccurrence(client, reminder, successor, at);
    if (!next) return;

    const record = {
      ...reminder.record,
      schedule: next,
      remote: {
        ...(reminder.record.remote ?? {}),
        version: reminder.version,
        occurrenceId: `${reminder.schedule_id}:${next.nextOccurrenceAt}`,
      },
    };
    const updated = await client.query(`UPDATE timetag_push_reminders SET record=$5,updated_at=$6
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND version=$4`, [
      row.uid,
      row.installation_id,
      row.reminder_id,
      reminder.version,
      record,
      at,
    ]);
    if (updated.rowCount) await enqueue(client, row.uid, row.installation_id, { ...reminder, record });
  };
  const outbox = createOutbox({
    pool,
    now,
    sendPush,
    withTransaction,
    lockAccount,
    canDeliverForTask,
    advanceAfterConsumption,
    pruneTerminalDeliveries,
    MAX_ATTEMPTS,
    RETRIES_MS,
    LEASE_MS,
    FRESHNESS_MS,
    HEALTHY_HEARTBEAT_MS,
  });
  async function migrate() {
    if (requireSyncedTasks) return createSyncService({ pool, requirePushSchema: true }).migrate();
    await withTransaction(migratePushSchema);
  }
  async function getSubscription(uid, installationId) {
    const q = await pool.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [uid, installationId]);
    return rowSubscription(q.rows[0]);
  }
  async function putSubscription(uid, installationId, payload, key, expectedVersion, authorize) {
    if (!validInstallationId(installationId) || !payload || payload.consent !== true) return { status: 400, body: { error: 'invalid-subscription' } };
    if (expectedVersion !== undefined && !validSubscriptionVersion(expectedVersion)) return { status: 400, body: { error: 'invalid-subscription-version' } };
    if (!validEndpoint(payload.subscription?.endpoint)) return { status: 422, body: { error: 'unsupported-endpoint' } };
    if (!validSubscription(payload.subscription)) return { status: 422, body: { error: 'invalid-subscription' } };
    const beforeReceipt = bindSubscriptionWrite(authorize, 'PUT', installationId, key);
    return withTransaction((client) => receipt(client, uid, key, { installationId, payload, expectedVersion }, async () => {
      const at = now(); const expires = payload.subscription.expirationTime == null ? null : new Date(Number(payload.subscription.expirationTime));
      const current = await client.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2 FOR UPDATE', [uid, installationId]);
      const previous = current.rows[0];
      const currentVersion = previous ? Number(previous.version) : undefined;
      if (currentVersion !== expectedVersion) return { status: 412, body: { error: 'subscription-version-conflict' } };
      if (expires && (!(expires instanceof Date) || Number.isNaN(expires.valueOf()) || expires <= at)) return { status: 400, body: { error: 'invalid-subscription' } };
      if (!previous && await storedInstallationCount(client, uid) >= MAX_STORED_INSTALLATIONS_PER_ACCOUNT) return { status: 429, body: { error: 'storage_limit' }, persist: false };
      if (rowSubscription(previous, at).state !== 'active' && await activeReminderCount(client, uid, at, installationId) > MAX_ACTIVE_REMINDERS_PER_ACCOUNT) return { status: 429, body: { error: 'reminder_limit' }, persist: false };
      const version = (currentVersion ?? 0) + 1;
      await client.query(`INSERT INTO timetag_push_installations(uid,installation_id,endpoint,expires_at,auth_key,p256dh_key,version,active,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,true,$8) ON CONFLICT(uid,installation_id) DO UPDATE SET endpoint=EXCLUDED.endpoint,expires_at=EXCLUDED.expires_at,auth_key=EXCLUDED.auth_key,p256dh_key=EXCLUDED.p256dh_key,version=EXCLUDED.version,active=true,updated_at=EXCLUDED.updated_at`, [uid, installationId, payload.subscription.endpoint, expires, payload.subscription.keys.auth, payload.subscription.keys.p256dh, version, at]);
      return { status: 200, body: { state: 'active', subscriptionVersion: version, expiresAt: expires?.toISOString() ?? null } };
    }, undefined, beforeReceipt));
  }
  async function deleteSubscription(uid, installationId, key, pendingCreate = false, authorize) {
    if (pendingCreate && !validInstallationId(installationId)) return { status: 400, body: { error: 'invalid-installation-id' } };
    const beforeReceipt = bindSubscriptionWrite(authorize, 'DELETE', installationId, key, pendingCreate);
    return withTransaction((client) => receipt(client, uid, key, { installationId, delete: true, pendingCreate: pendingCreate || undefined }, async () => {
      const at = now();
      const revoked = await client.query('UPDATE timetag_push_installations SET active=false,version=version+1,updated_at=$3 WHERE uid=$1 AND installation_id=$2', [uid, installationId, at]);
      if (!revoked.rowCount) {
        if (!pendingCreate) return { status: 404, body: { error: 'subscription-not-found' }, persist: false };
        if (await storedInstallationCount(client, uid) >= MAX_STORED_INSTALLATIONS_PER_ACCOUNT) return { status: 429, body: { error: 'storage_limit' }, persist: false };
        await client.query(`INSERT INTO timetag_push_installations(uid,installation_id,endpoint,expires_at,auth_key,p256dh_key,version,active,updated_at)
          VALUES($1,$2,'',NULL,'','',1,false,$3)`, [uid, installationId, at]);
      }
      await client.query('DELETE FROM timetag_push_focus WHERE uid=$1 AND installation_id=$2', [uid, installationId]);
      // Keep future queued occurrences. A later renewal of this installation
      // must resume them; only a lease tied to the revoked subscription is
      // consumed and advanced now.
      const leased = await client.query(`SELECT * FROM timetag_push_deliveries
        WHERE uid=$1 AND installation_id=$2 AND state='leased' FOR UPDATE`, [uid, installationId]);
      await client.query(`UPDATE timetag_push_deliveries SET state='cancelled',lease_token=NULL,lease_until=NULL
        WHERE uid=$1 AND installation_id=$2 AND state='leased'`, [uid, installationId]);
      for (const delivery of leased.rows) await advanceAfterConsumption(client, delivery, at);
      await pruneTerminalDeliveries(client, uid);
      return { status: 204, body: null };
    }, undefined, beforeReceipt));
  }
  async function putFocus(uid, installationId, quietUntil, key) {
    if (!validInstallationId(installationId) || (quietUntil !== null && typeof quietUntil !== 'string')) return { status: 422, body: { error: 'invalid-focus' } };
    const when = quietUntil === null ? null : new Date(quietUntil);
    if (when !== null && (Number.isNaN(when.valueOf()) || when.toISOString() !== quietUntil)) return { status: 422, body: { error: 'invalid-focus' } };
    return withTransaction((client) => receipt(client, uid, key, { installationId, quietUntil }, async () => {
      const at = now();
      if (when !== null && when <= at) return { status: 422, body: { error: 'invalid-focus' }, persist: false };
      const sub = await client.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2 FOR UPDATE', [uid, installationId]);
      if (rowSubscription(sub.rows[0], at).state !== 'active') return { status: 422, body: { error: 'subscription_inactive' }, persist: false };
      await client.query('INSERT INTO timetag_push_focus(uid,installation_id,quiet_until) VALUES($1,$2,$3) ON CONFLICT(uid,installation_id) DO UPDATE SET quiet_until=EXCLUDED.quiet_until', [uid, installationId, when]);
      return { status: 200, body: { quietUntil } };
    }));
  }
  async function retainImportedHandoffAfterActivation(client, uid, existing, nextRecord, at) {
    if (existing.active || existing.account_task_deleted || existing.task_revision !== null || existing.task_id !== nextRecord.taskId) return;
    const previousAt = new Date(existing.record.schedule.nextOccurrenceAt);
    const elapsed = at.valueOf() - previousAt.valueOf();
    if (!(elapsed >= 0 && elapsed <= FRESHNESS_MS) || new Date(nextRecord.schedule.nextOccurrenceAt) <= previousAt) return;

    // Only a confirmed activation advancing this imported target may carry its
    // exact due occurrence into the new generation, including a lost grant.
    await client.query(`UPDATE timetag_push_deliveries SET reminder_version=$9,intent_sequence=$10,last_error=$11
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4 AND schedule_id=$5 AND due_at=$6
        AND reminder_version=$7 AND intent_sequence IS NOT DISTINCT FROM $8
        AND state IN ('cancelled','local') AND last_error=$12`, [
      uid, existing.installation_id, existing.reminder_id, existing.record.remote.occurrenceId, existing.schedule_id, previousAt,
      existing.version, existing.intent_sequence, nextRecord.remote.version, nextRecord.remote.intentSequence ?? null,
      LEGACY_IMPORT_ADVANCED, LEGACY_IMPORT_QUEUED,
    ]);
  }
  async function executeReminderCommand(uid, command, key) {
    if (!command || !validInstallationId(command.installationId) || !validId(command.reminderId) || !OPERATIONS.has(command.operation) || (command.taskId !== undefined && !validId(command.taskId)) || (command.expectedVersion !== undefined && !Number.isSafeInteger(command.expectedVersion)) || (command.intentSequence !== undefined && !Number.isSafeInteger(command.intentSequence)) || (command.taskRevision !== undefined && !validSubscriptionVersion(command.taskRevision))) return { status: 400, body: { error: 'invalid-command' } };
    const { installationId, reminderId } = command;
    const cancelling = CANCELLING.has(command.operation);
    const explicitSchedule = (command.operation === 'create' || command.operation === 'update') && command.schedule !== undefined;
    const restoresDeletedTask = command.operation === 'task-undo-delete' || explicitSchedule;
    return withTransaction((client) => {
      let existing;
      let accountTaskDeleted;
      async function authorize(replaying) {
        existing = hydrateReminder(await getReminder(client, uid, installationId, reminderId, 'FOR UPDATE'));
        accountTaskDeleted = existing?.account_task_deleted === true;
        if (cancelling) return;
        const taskId = command.taskId ?? existing?.task_id;
        if (taskId == null || !await usesTaskAuthority(client)) return;
        let task;
        if (!accountTaskDeleted && existing?.task_id != null && existing.task_revision === null) {
          // An older import may have missed a prior deletion. A new link must
          // still establish that the original task is in its first lifetime.
          const previousTask = await getLiveTask(client, uid, existing.task_id);
          if (!previousTask) return taskNotConfirmed();
          accountTaskDeleted = Number(previousTask.first_revision) > 1;
          if (taskId === existing.task_id) task = previousTask;
        }
        // Removing or changing the link cannot turn old work from a deleted
        // task into eligible work on a different task or a standalone reminder.
        if (accountTaskDeleted && command.taskId !== existing.task_id) return taskNotConfirmed();
        if (existing?.task_id && command.operation === 'update' && command.taskId !== existing.task_id
          && command.expectedVersion !== existing.version) {
          return { status: 409, body: { kind: 'conflict', current: existing.record } };
        }
        task ??= await getLiveTask(client, uid, taskId);
        if (command.taskId === undefined && command.operation === 'update' && existing?.task_id) {
          if (!task) return taskNotConfirmed();
          return;
        }
        if (!admitsTaskRevision(task, command.taskRevision)) return taskNotConfirmed();
        if (replaying && accountTaskDeleted && !restoresDeletedTask) return restoreIneligible();
      }
      async function apply() {
        const fence = await client.query('SELECT intent_sequence FROM timetag_push_fences WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 FOR UPDATE', [uid, installationId, reminderId]);
        const requested = command.intentSequence;
        if (fence.rowCount && (requested === undefined || requested <= Number(fence.rows[0].intent_sequence))) return { status: 422, body: { kind: 'rejected', code: 'stale_intent' } };
        if (existing && command.expectedVersion !== undefined && existing.version !== command.expectedVersion) return { status: 409, body: { kind: 'conflict', current: existing.record } };
        const hasNewerIntent = existing && requested !== undefined && (existing.intent_sequence === null || requested > Number(existing.intent_sequence));
        if (existing && requested !== undefined && existing.intent_sequence !== null && requested <= Number(existing.intent_sequence)) return { status: 422, body: { kind: 'rejected', code: 'stale_intent' } };
        if (existing && command.expectedVersion === undefined && !hasNewerIntent) return { status: 409, body: { kind: 'conflict', current: existing.record } };
        if (TASK_LIFECYCLE.has(command.operation) && command.taskId === undefined) return { status: 422, body: { kind: 'rejected', code: 'task_owner_mismatch' } };
        if (!existing && command.operation !== 'create') {
          if (CANCELLING.has(command.operation) && requested !== undefined) {
            const installed = await client.query('SELECT 1 FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [uid, installationId]);
            if (installed.rowCount && !fence.rowCount && await retainedReminderIdentityCount(client, uid) >= MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'storage_limit' }, persist: false };
            if (installed.rowCount) await client.query(`INSERT INTO timetag_push_fences(uid,installation_id,reminder_id,intent_sequence) VALUES($1,$2,$3,$4) ON CONFLICT(uid,installation_id,reminder_id) DO UPDATE SET intent_sequence=GREATEST(timetag_push_fences.intent_sequence,EXCLUDED.intent_sequence)`, [uid, installationId, reminderId, requested]);
          }
          return { status: 422, body: { kind: 'rejected', code: 'reminder_not_found' } };
        }
        let record = existing?.record ?? { id: reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, remote: { state: 'active' } };
        if (!existing && !fence.rowCount && command.operation === 'create' && await retainedReminderIdentityCount(client, uid) >= MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'storage_limit' }, persist: false };
        if (command.operation !== 'update' && command.taskId !== undefined && record.taskId !== command.taskId) return { status: 422, body: { kind: 'rejected', code: 'task_owner_mismatch' } };
        if (command.operation === 'update') record = { ...record, taskId: command.taskId };
        let skippedFirstDueAt;
        if (command.schedule !== undefined) {
          const at = now();
          const schedule = scheduleFrom(command.schedule, at);
          if (!schedule) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
          if (!existing && !fence.rowCount && command.operation === 'create' && command.taskId !== undefined &&
            command.taskRevision !== undefined && schedule.cadence !== 'once' &&
            schedule.nextOccurrenceAt !== command.schedule.nextOccurrenceAt) {
            const freshnessStart = at.valueOf() - FRESHNESS_MS;
            // The original request may be several recurrences old. Use the
            // same calendar rules to find the occurrence skipped at admission.
            const skipped = nextFutureOccurrence(command.schedule, iso(freshnessStart - 1));
            if (skipped && skipped.nextOccurrenceAt >= command.schedule.nextOccurrenceAt &&
              skipped.nextOccurrenceAt < schedule.nextOccurrenceAt) {
              const dueAt = new Date(skipped.nextOccurrenceAt);
              if (dueAt.valueOf() >= freshnessStart && dueAt <= at) skippedFirstDueAt = dueAt;
            }
          }
          record = { ...record, kind: 'scheduled', schedule };
        }
        if (!record.schedule) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
        if (existing && command.scheduleId !== undefined && command.scheduleId !== existing.schedule_id) return { status: 409, body: { kind: 'conflict', current: existing.record } };
        const version = (existing?.version ?? 0) + 1;
        const restoring = RESTORING.has(command.operation);
        const manualDisabled = record.remote?.manualDisabled === true;
        const afterAccountDelete = accountTaskDeleted && !cancelling;
        const consumedOneTimeUpdate = existing && !existing.active && record.schedule?.cadence === 'once' && command.operation === 'update' && command.schedule === undefined;
        if (afterAccountDelete && !restoresDeletedTask) return restoreIneligible();
        if (cancelling) {
          record = { ...record, enabled: false, deleted: command.operation === 'task-delete' };
          await cancelPending(client, uid, installationId, reminderId);
          if (requested !== undefined) await client.query(`INSERT INTO timetag_push_fences(uid,installation_id,reminder_id,intent_sequence) VALUES($1,$2,$3,$4) ON CONFLICT(uid,installation_id,reminder_id) DO UPDATE SET intent_sequence=GREATEST(timetag_push_fences.intent_sequence,EXCLUDED.intent_sequence)`, [uid, installationId, reminderId, requested]);
        }
        let restoredAt;
        if (restoring) {
          if (record.enabled === false && command.operation === 'task-undo-delete' && !record.deleted) return restoreIneligible();
          restoredAt = now();
          const next = nextFutureOccurrence(record.schedule, iso(restoredAt));
          if (!next) return { status: 422, body: { kind: 'rejected', code: 'no-future-occurrence' } };
          record = { ...record, schedule: next };
          if (!manualDisabled && (command.operation === 'task-undo-delete' || record.remote?.cancelledBy === 'task-done')) {
            record = { ...record, enabled: true, deleted: false };
          }
        }
        if (command.operation === 'update' && command.schedule !== undefined) record = { ...record, enabled: true, deleted: false };
        if (consumedOneTimeUpdate) record = { ...record, enabled: false };
        if (afterAccountDelete && command.operation === 'create' && command.schedule !== undefined && !manualDisabled) {
          record = { ...record, enabled: true, deleted: false };
        }
        const reactivating = afterAccountDelete && record.enabled;
        const scheduleId = existing?.schedule_id ?? crypto.randomUUID();
        const linkedTaskId = existing?.task_id ?? record.taskId;
        let activationAt;
        if (existing && record.enabled && (command.schedule !== undefined || (!existing.active && linkedTaskId != null))) {
          // Every linked reactivation needs a future occurrence. An existing
          // active schedule-less edit keeps its current occurrence and lease.
          activationAt = restoredAt ?? now();
          const candidate = linkedTaskId == null ? record.schedule : nextFutureOccurrence(record.schedule, iso(activationAt));
          const next = await nextQueueableOccurrence(client, {
            uid, installation_id: installationId, reminder_id: reminderId, schedule_id: scheduleId, task_id: linkedTaskId,
          }, candidate, activationAt);
          if (!next) return { status: 422, body: { kind: 'rejected', code: 'no-future-occurrence' } };
          record = { ...record, schedule: next };
        }
        if (record.enabled) {
          const sub = await client.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2 FOR UPDATE', [uid, installationId]);
          if (rowSubscription(sub.rows[0]).state !== 'active') return { status: 422, body: { kind: 'rejected', code: 'subscription_inactive' }, persist: false };
          if ((!existing || !existing.active) && await activeReminderCount(client, uid, now()) >= MAX_ACTIVE_REMINDERS_PER_ACCOUNT) return { status: 429, body: { kind: 'rejected', code: 'reminder_limit' }, persist: false };
        }
        const occurrenceId = `${scheduleId}:${record.schedule.nextOccurrenceAt}`;
        const nextRecord = {
          ...record,
          remote: {
            ...(record.remote ?? {}),
            state: cancelling || !record.enabled ? 'cancelled' : 'active',
            scheduleId,
            version,
            occurrenceId,
            ...(requested === undefined ? {} : { intentSequence: requested }),
            ...(cancelling ? { cancelledBy: command.operation } : { cancelledBy: undefined }),
            ...(command.operation === 'cancel' ? { manualDisabled: true } : {}),
            ...(command.operation === 'update' && command.schedule !== undefined ? { manualDisabled: undefined } : {}),
            issuedAt: record.remote?.issuedAt ?? iso(now()),
            pendingOperation: undefined,
            idempotencyKey: undefined,
          },
        };
        const taskRevision = nextRecord.taskId == null ? null
          : cancelling ? existing?.task_revision ?? null : command.taskRevision ?? null;
        if (existing?.task_id != null && nextRecord.taskId == null) {
          // Preserve evidence left by older imports before unlinking makes
          // these rows indistinguishable from standalone delivery history.
          await client.query(`UPDATE timetag_push_deliveries SET last_error=$4
            WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND state='cancelled' AND attempt>0 AND last_error IS NULL`,
          [uid, installationId, reminderId, LEGACY_IMPORT_RETRY]);
        }
        await client.query(`INSERT INTO timetag_push_reminders(uid,installation_id,reminder_id,task_id,schedule_id,record,version,active,intent_sequence,updated_at,task_revision,account_task_deleted)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(uid,installation_id,reminder_id) DO UPDATE SET task_id=EXCLUDED.task_id,schedule_id=EXCLUDED.schedule_id,record=EXCLUDED.record,version=EXCLUDED.version,active=EXCLUDED.active,intent_sequence=EXCLUDED.intent_sequence,updated_at=EXCLUDED.updated_at,task_revision=EXCLUDED.task_revision,account_task_deleted=EXCLUDED.account_task_deleted`, [
          uid, installationId, reminderId, nextRecord.taskId ?? null, scheduleId, nextRecord, version,
          Boolean(record.enabled), nextRecord.remote.intentSequence ?? null, now(), taskRevision,
          Boolean(accountTaskDeleted && !reactivating),
        ]);
        if (record.enabled) {
          // Match the handoff to its new generation before pruning history.
          if (!afterAccountDelete && activationAt && command.schedule === undefined && taskRevision !== null) {
            await retainImportedHandoffAfterActivation(client, uid, existing, nextRecord, activationAt);
          }
          // An unchanged save must retain a currently leased same occurrence.
          // A real reschedule cancels only prior occurrences before enqueueing.
          await cancelPending(client, uid, installationId, reminderId, occurrenceId);
          await enqueue(client, uid, installationId, {
            reminder_id: reminderId, schedule_id: scheduleId, task_id: nextRecord.taskId, record: nextRecord, version,
            intent_sequence: nextRecord.remote.intentSequence ?? null,
          });
          if (command.operation === 'update' && command.schedule === undefined &&
            existing.task_id === (nextRecord.taskId ?? null) && existing.record.remote?.occurrenceId === occurrenceId) {
            // Give fallback the new intent for this occurrence. Leave the
            // started send, its lease and any already-settled outcome alone.
            await client.query(`UPDATE timetag_push_deliveries
              SET reminder_version=$5,intent_sequence=$6
              WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
                AND state='in_flight' AND reminder_version=$7`, [
              uid, installationId, reminderId, occurrenceId, version, nextRecord.remote.intentSequence ?? null, existing.version,
            ]);
          }
          if (skippedFirstDueAt && await usesTaskAuthority(client)) {
            // This occurrence was skipped before it could be queued. Keep its
            // exact ownership alongside the future schedule and bind a local
            // grant to proof of this first reminder generation.
            await client.query(`INSERT INTO timetag_push_deliveries
              (uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,intent_sequence,attempt,next_attempt_at,state,last_error)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$6,
                CASE WHEN EXISTS (SELECT 1 FROM timetag_push_focus WHERE uid=$1 AND installation_id=$2 AND quiet_until>$6)
                  THEN 'suppressed' ELSE 'local' END,$9)
              ON CONFLICT(uid,installation_id,reminder_id,occurrence_id) DO NOTHING`, [
              uid, installationId, reminderId, `${scheduleId}:${iso(skippedFirstDueAt)}`, scheduleId,
              skippedFirstDueAt, version, nextRecord.remote.intentSequence ?? null, FIRST_CREATE_ADVANCED,
            ]);
            await pruneTerminalDeliveries(client, uid);
          }
        }
        return { status: 200, body: { kind: 'success', reminder: nextRecord, nextOccurrenceAt: record.schedule.nextOccurrenceAt } };
      }
      return receipt(client, uid, key, command, apply, authorize);
    });
  }
  async function fallbackBeforeFirstSchedule(client, uid, input, occurredAt, proof) {
    const remote = { status: 200, body: { state: 'remote' } };
    if (!proof || Math.abs(clock() - occurredAt.valueOf()) > FRESHNESS_MS || !await usesTaskAuthority(client)) return remote;
    const task = await getLiveTask(client, uid, proof.taskId);
    if (!task || proof.taskRevision < Number(task.first_revision)) return remote;
    const waitingForRevision = proof.taskRevision > Number(task.revision);
    if (!waitingForRevision && task.status !== 'active') return remote;
    const policy = await client.query(`SELECT i.active, i.expires_at, f.quiet_until,
        EXISTS (SELECT 1 FROM timetag_push_fences
          WHERE uid=i.uid AND installation_id=i.installation_id AND reminder_id=$3) AS retired,
        EXISTS (SELECT 1 FROM timetag_push_deliveries
          WHERE uid=i.uid AND installation_id=i.installation_id AND reminder_id=$3) AS has_delivery
      FROM timetag_push_installations AS i
      LEFT JOIN timetag_push_focus AS f ON f.uid=i.uid AND f.installation_id=i.installation_id
      WHERE i.uid=$1 AND i.installation_id=$2`, [uid, input.installationId, input.reminderId]);
    const row = policy.rows[0];
    const at = now();
    const elapsed = at.valueOf() - occurredAt.valueOf();
    if (Math.abs(elapsed) > FRESHNESS_MS || rowSubscription(row, at).state !== 'active'
      || row.retired || row.has_delivery || (row.quiet_until && new Date(row.quiet_until) > occurredAt)) return remote;

    // A late Create takes this same account lock and accepts only a strictly
    // future schedule. It cannot queue this occurrence after a local grant.
    return { status: 200, body: { state: waitingForRevision || elapsed < 0 ? 'pending' : 'local' } };
  }
  async function fallbackForImportedDelivery(client, uid, reminder, row, at) {
    const remote = { status: 200, body: { state: 'remote' } };
    if (!validId(reminder.task_id) || !matchesLegacyDeliveryGeneration(reminder, row)) return remote;
    const advanced = row.last_error === LEGACY_IMPORT_ADVANCED;
    if (advanced) {
      if (!reminder.active || new Date(reminder.record.schedule.nextOccurrenceAt) <= new Date(row.due_at)) return remote;
    } else if (reminder.active || reminder.task_revision !== null || reminder.record.remote.occurrenceId !== row.occurrence_id) {
      return remote;
    }
    const task = await getLiveTask(client, uid, reminder.task_id);
    if (task?.status !== 'active' || Number(task.first_revision) !== 1
      || (advanced && !admitsTaskRevision(task, Number(reminder.task_revision)))) return remote;
    const sub = await client.query('SELECT active,expires_at,version FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [uid, reminder.installation_id]);
    if (rowSubscription(sub.rows[0], at).state !== 'active') return remote;

    // The row is locked and stays terminal. Keeping the provenance allows a
    // retry after a lost response without reopening this occurrence for Push.
    if (row.state === 'cancelled') {
      await client.query(`UPDATE timetag_push_deliveries SET state='local'
        WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4`,
      [uid, reminder.installation_id, reminder.reminder_id, row.occurrence_id]);
    }
    return { status: 200, body: { state: 'local' } };
  }
  async function fallbackForLocalDelivery(uid, input, taskProof) {
    if (!input || !validInstallationId(input.installationId) || !validId(input.reminderId) || typeof input.occurredAt !== 'string') return { status: 400, body: { error: 'invalid-fallback' } };
    if (taskProof !== undefined && (!validId(taskProof?.taskId) || !validSubscriptionVersion(taskProof.taskRevision))) return { status: 400, body: { error: 'invalid-fallback' } };
    const occurredAt = new Date(input.occurredAt);
    if (Number.isNaN(occurredAt.valueOf()) || occurredAt.toISOString() !== input.occurredAt) return { status: 400, body: { error: 'invalid-fallback' } };
    return withTransaction(async (client) => {
      await lockAccount(client, uid);
      const reminder = hydrateReminder(await getReminder(client, uid, input.installationId, input.reminderId, 'FOR UPDATE'));
      if (!reminder) return fallbackBeforeFirstSchedule(client, uid, input, occurredAt, taskProof);
      const occurrenceId = `${reminder.schedule_id}:${input.occurredAt}`;
      const delivery = await client.query(`SELECT * FROM timetag_push_deliveries
        WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4 FOR UPDATE`, [uid, input.installationId, input.reminderId, occurrenceId]);
      const row = delivery.rows[0];
      if (!row) return { status: 200, body: { state: 'remote' } };

      const at = now();
      const dueAt = new Date(row.due_at);
      if (row.state === 'unknown' && row.last_error === LEGACY_IMPORT_RETRY) return { status: 200, body: { state: 'remote' } };
      // Once dispatch began its outcome may be unknown indefinitely. Neither
      // freshness expiry nor a later edit permits a second local delivery.
      if (row.state === 'unknown' || row.state === 'in_flight') return { status: 200, body: { state: 'pending' } };
      const importedHandoff = (row.state === 'cancelled' || row.state === 'local')
        && (row.last_error === LEGACY_IMPORT_QUEUED || row.last_error === LEGACY_IMPORT_ADVANCED);
      if (['sent', 'suppressed', 'missed'].includes(row.state) || (row.state === 'cancelled' && !importedHandoff)) return { status: 200, body: { state: 'remote' } };
      if (dueAt.valueOf() !== occurredAt.valueOf() || dueAt > at || dueAt < new Date(at.valueOf() - FRESHNESS_MS)) return { status: 200, body: { state: 'remote' } };
      const record = reminder.record;
      const intentMatches = row.intent_sequence === null || String(row.intent_sequence) === String(reminder.intent_sequence);
      if (!record || record.enabled === false || record.deleted || record.remote?.state === 'cancelled' || !intentMatches) return { status: 200, body: { state: 'remote' } };
      if (!importedHandoff && !await canDeliverForTask(client, uid, reminder.task_id, reminder.task_revision)) return { status: 200, body: { state: 'remote' } };
      const focus = await client.query('SELECT quiet_until FROM timetag_push_focus WHERE uid=$1 AND installation_id=$2', [uid, input.installationId]);
      const quietUntil = focus.rows[0]?.quiet_until && new Date(focus.rows[0].quiet_until);
      if (quietUntil && (quietUntil > dueAt || quietUntil > at)) return { status: 200, body: { state: 'remote' } };
      if (importedHandoff) return fallbackForImportedDelivery(client, uid, reminder, row, at);
      if (row.state === 'local' && row.last_error === FIRST_CREATE_ADVANCED) {
        if (!reminder.active || reminder.account_task_deleted || Number(row.reminder_version) !== reminder.version ||
          taskProof?.taskId !== reminder.task_id || taskProof?.taskRevision !== Number(reminder.task_revision)) {
          return { status: 200, body: { state: 'remote' } };
        }
        const task = await getLiveTask(client, uid, reminder.task_id);
        const sub = await client.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [uid, input.installationId]);
        if (task?.status !== 'active' || rowSubscription(sub.rows[0], at).state !== 'active') return { status: 200, body: { state: 'remote' } };
      }
      if (row.state === 'failed' || row.state === 'local') {
        // A terminal grant stays with its reminder version after recurrence advancement.
        const state = Number(row.reminder_version) === reminder.version ? 'local' : 'remote';
        return { status: 200, body: { state } };
      }
      if (row.state !== 'queued' && row.state !== 'leased') return { status: 200, body: { state: 'remote' } };
      const canonical = record.schedule && `${reminder.schedule_id}:${record.schedule.nextOccurrenceAt}`;
      if (!reminder.active || canonical !== row.occurrence_id) return { status: 200, body: { state: 'remote' } };
      if (row.state === 'leased' && row.lease_until && new Date(row.lease_until) >= at) return { status: 200, body: { state: 'pending' } };

      const sub = await client.query('SELECT * FROM timetag_push_installations WHERE uid=$1 AND installation_id=$2', [uid, input.installationId]);
      const worker = await client.query("SELECT heartbeat_at,last_error FROM timetag_push_worker_state WHERE name='push'");
      const workerState = worker.rows[0];
      const workerHealthy = Boolean(workerState?.heartbeat_at && workerState.last_error !== 'PUSH_RUNTIME_UNAVAILABLE'
        && new Date(workerState.heartbeat_at).valueOf() >= at.valueOf() - HEALTHY_HEARTBEAT_MS);
      if (row.state === 'queued' && rowSubscription(sub.rows[0], at).state === 'active' && workerHealthy && at < new Date(dueAt.valueOf() + LOCAL_HANDOFF_MS)) return { status: 200, body: { state: 'pending' } };

      const changed = await client.query(`UPDATE timetag_push_deliveries SET state='local',lease_token=NULL,lease_until=NULL
        WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
          AND state=$5 AND (state='queued' OR lease_until < $6)`, [uid, input.installationId, input.reminderId, occurrenceId, row.state, at]);
      if (!changed.rowCount) return { status: 200, body: { state: 'pending' } };
      await advanceAfterConsumption(client, { ...row, uid }, at);
      await pruneTerminalDeliveries(client, uid);
      return { status: 200, body: { state: 'local' } };
    });
  }
  async function getConfig() { return { applicationServerKey }; }
  async function importLegacy({ dataDir, clockEvidence }) {
    const snapshot = readLegacySnapshot({ dataDir });
    if (!snapshot) return { imported: false, reason: 'missing' };
    const { rows: sourceRows, sourceDigest } = snapshot;

    return withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('timetag_push_legacy_import', 0))");
      const previous = await client.query('SELECT 1 FROM timetag_push_legacy_imports WHERE source_digest=$1', [sourceDigest]);
      if (previous.rowCount) return { imported: false, reason: 'already-imported' };
      const accountIds = [...new Set(sourceRows.subscriptions.map((row) => row.account_id)
        .concat(sourceRows.reminders.map((row) => row.account_id)))].sort();
      for (const uid of accountIds) await lockAccount(client, uid);
      const existing = await client.query(`SELECT (
        (SELECT count(*) FROM timetag_push_installations) +
        (SELECT count(*) FROM timetag_push_focus) +
        (SELECT count(*) FROM timetag_push_reminders) +
        (SELECT count(*) FROM timetag_push_fences) +
        (SELECT count(*) FROM timetag_push_receipts) +
        (SELECT count(*) FROM timetag_push_deliveries)
      )::bigint AS count`);
      if (Number(existing.rows[0].count) !== 0) throw new Error('legacy import requires an empty PostgreSQL push store');
      // SQLite never recorded proof of a linked task's current Sync lifetime.
      // Import its history, leaving pending linked work for explicit renewal.
      const requireTaskProof = await usesTaskAuthority(client);
      const importedAt = now().valueOf();
      const legacyReminders = new Map();
      const receiptOwners = new Map();
      const deliveries = new Map(sourceRows.deliveries.map((row) => [legacyDeliveryKey(row, row.occurrence_id), row]));
      for (const r of sourceRows.subscriptions) {
        const trusted = validSubscription({ endpoint: r.endpoint, keys: { auth: r.auth_key, p256dh: r.p256dh_key } });
        await client.query(`INSERT INTO timetag_push_installations(uid,installation_id,endpoint,expires_at,auth_key,p256dh_key,version,active,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
          r.account_id,
          r.installation_id,
          r.endpoint,
          r.expiration_time === null ? null : new Date(r.expiration_time),
          r.auth_key,
          r.p256dh_key,
          r.version,
          Boolean(r.active) && trusted,
          new Date(r.updated_at),
        ]);
      }
      for (const r of sourceRows.focus) await client.query('INSERT INTO timetag_push_focus(uid,installation_id,quiet_until) VALUES($1,$2,$3)', [r.account_id,r.installation_id,r.quiet_until === null ? null : new Date(r.quiet_until)]);
      for (const r of sourceRows.reminders) {
        const needsProof = requireTaskProof && r.task_id !== null;
        const record = JSON.parse(r.record);
        const task = needsProof ? await getLiveTask(client, r.account_id, r.task_id) : null;
        const accountTaskDeleted = Number(task?.first_revision) > 1;
        const firstLifetimeActive = task?.status === 'active' && Number(task.first_revision) === 1;
        const reminder = { ...r, record, needsProof, firstLifetimeActive };
        legacyReminders.set(legacyReminderKey(r), reminder);
        // Receipts have no installation field. Use one only if its account,
        // reminder and schedule identify exactly one retained installation.
        const ownerKey = legacyReceiptOwnerKey(r.account_id, r.reminder_id, r.schedule_id);
        receiptOwners.set(ownerKey, receiptOwners.has(ownerKey) ? null : reminder);
        if (!deliveries.has(legacyDeliveryKey(reminder, record?.remote?.occurrenceId)) && matchesLegacyReminderGeneration(reminder)) {
          retainPrunedLegacyOccurrence(deliveries, reminder, record);
        }
        await client.query(`INSERT INTO timetag_push_reminders(uid,installation_id,reminder_id,task_id,schedule_id,record,version,active,intent_sequence,updated_at,account_task_deleted)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [r.account_id,r.installation_id,r.reminder_id,r.task_id,r.schedule_id,record,r.version,Boolean(r.active) && !needsProof,r.intent_sequence,new Date(r.updated_at),accountTaskDeleted]);
      }
      for (const r of sourceRows.fences) await client.query('INSERT INTO timetag_push_fences(uid,installation_id,reminder_id,intent_sequence) VALUES($1,$2,$3,$4)', [r.account_id,r.installation_id,r.reminder_id,r.intent_sequence]);
      for (const r of sourceRows.receipts) {
        const body = r.body === null ? null : JSON.parse(r.body);
        await client.query('INSERT INTO timetag_push_receipts(uid,idem_key,fingerprint,status,body,created_at) VALUES($1,$2,$3,$4,$5,$6)', [r.account_id,r.idem_key,r.fingerprint,r.status,body,now()]);
        const record = legacyReceiptReminder(r.status, body);
        if (record?.remote) {
          const owner = receiptOwners.get(legacyReceiptOwnerKey(r.account_id, record.id, record.remote.scheduleId));
          if (owner) retainPrunedLegacyOccurrence(deliveries, owner, record);
        }
      }
      const upperBoundMs = legacyClockUpperBound(clockEvidence, sourceDigest, sourceRows, [...legacyReminders.values()]);
      const consumedOccurrences = [];
      const cancelledAccounts = new Set();
      for (const r of deliveries.values()) {
        const reminder = legacyReminders.get(legacyReminderKey(r));
        const cancelled = reminder?.needsProof === true && r.state === 'queued';
        const leased = r.state === 'leased';
        const ambiguousRetry = r.attempt > 0 && LEGACY_RETRY_EVIDENCE_STATES.has(r.state);
        const occurrenceTime = r.state === 'cancelled' && reminder
          ? legacyOccurrenceTime(reminder.schedule_id, r.occurrence_id) : null;
        const ambiguousCancellation = occurrenceTime !== null
          && !provesLegacyCancellation(reminder, r, occurrenceTime, upperBoundMs, deliveries);
        const ambiguous = leased || ambiguousCancellation || r.pruned === true;
        const state = ambiguous || ambiguousRetry ? 'unknown' : (cancelled ? 'cancelled' : r.state);
        if (cancelled) cancelledAccounts.add(r.account_id);
        let provenance = ambiguous ? LEGACY_AMBIGUOUS_LEASE : null;
        if (ambiguousRetry) {
          // SQLite used the same retry counter for refusals and uncertain sends.
          // A later terminal state cannot establish the earlier send's outcome.
          provenance = LEGACY_IMPORT_RETRY;
        } else if (cancelled && reminder.firstLifetimeActive && r.due_at > importedAt && r.attempt === 0
          && r.next_attempt_at === r.due_at && r.lease_token === null && r.lease_until === null
          && matchesLegacyCurrentOccurrence(reminder, r)) {
          // SQLite retained the task link but no revision. A provable first
          // Sync lifetime supplies the link for this one local handoff only.
          provenance = LEGACY_IMPORT_QUEUED;
        }
        await client.query(`INSERT INTO timetag_push_deliveries(uid,installation_id,reminder_id,occurrence_id,schedule_id,due_at,reminder_version,intent_sequence,attempt,next_attempt_at,state,last_error)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
          r.account_id,
          r.installation_id,
          r.reminder_id,
          r.occurrence_id,
          r.schedule_id,
          new Date(r.due_at),
          r.reminder_version,
          r.intent_sequence,
          r.attempt,
          new Date(r.next_attempt_at),
          state,
          provenance,
        ]);
        if ((ambiguous || (ambiguousRetry && r.state === 'queued')) && reminder && !reminder.needsProof
          && matchesLegacyCurrentOccurrence(reminder, r)) {
          consumedOccurrences.push({
            uid: r.account_id,
            installation_id: r.installation_id,
            reminder_id: r.reminder_id,
            occurrence_id: r.occurrence_id,
          });
        }
      }
      // Advance only after all imported occurrences are available to check for replay.
      for (const delivery of consumedOccurrences) await advanceAfterConsumption(client, delivery, now());
      for (const uid of cancelledAccounts) await pruneTerminalDeliveries(client, uid);
      await client.query('INSERT INTO timetag_push_legacy_imports(source_digest,imported_at) VALUES($1,$2)', [sourceDigest,now()]);
      return { imported: true };
    });
  }
  async function close() {}
  return {
    migrate,
    getSubscription,
    putSubscription,
    deleteSubscription,
    putFocus,
    executeReminderCommand,
    fallbackForLocalDelivery,
    claimDueDeliveries: outbox.claimDueDeliveries,
    recordDeliveryResult: outbox.recordDeliveryResult,
    recordPollFailure: outbox.recordPollFailure,
    heartbeat: outbox.heartbeat,
    health: outbox.health,
    getConfig,
    importLegacy,
    close,
  };
}

function createPostgresPushServiceForTest({ pool, clock, sendPush, requireSyncedTasks } = {}) {
  return createPostgresPushServiceCore({ pool, clock, sendPush, requireSyncedTasks, applicationServerKey: 'test' });
}
function createPostgresPushService({ pool, sendPush, clock, vapid } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('pool is required');
  const configuredVapid = vapid ?? {
    subject: process.env.TIMETAG_PUSH_VAPID_SUBJECT,
    publicKey: process.env.TIMETAG_PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.TIMETAG_PUSH_VAPID_PRIVATE_KEY,
  };
  const sender = sendPush ?? (async (input) => {
    const webPush = require('web-push');
    if (!configuredVapid?.subject || !configuredVapid.publicKey || !configuredVapid.privateKey) throw Object.assign(new Error('push-unavailable'), { code: 'PUSH_DELIVERY_FAILED' });
    webPush.setVapidDetails(configuredVapid.subject, configuredVapid.publicKey, configuredVapid.privateKey);
    return webPush.sendNotification({ endpoint: input.endpoint, keys: input.keys }, JSON.stringify(input.payload), { TTL: 60, timeout: 15_000 });
  });
  return createPostgresPushServiceCore({ pool, clock, sendPush: sender, requireSyncedTasks: true, applicationServerKey: configuredVapid?.publicKey ?? null });
}

module.exports = { createPushService, createPushServiceForTest, createPostgresPushService, createPostgresPushServiceForTest, readLegacySourceDigest, WITHDRAWAL_RECEIPT_PENDING };
