const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { hasCoherentSchedule, nextFutureOccurrence } = require('../../src/domain/reminder.contract.ts');

const MAX_ATTEMPTS = 3;
const RETRIES_MS = [10_000, 30_000];
const LEASE_MS = 60_000;
const FRESHNESS_MS = 75_000;
const HEALTHY_HEARTBEAT_MS = 45_000;
const LOCAL_HANDOFF_MS = 70_000;
const MAX_ACTIVE_REMINDERS_PER_ACCOUNT = 256;
const MAX_RECEIPTS_PER_ACCOUNT = 1_024;
const MAX_STORED_INSTALLATIONS_PER_ACCOUNT = 256;
const MAX_RETAINED_REMINDER_IDENTITIES_PER_ACCOUNT = 4_096;
const MAX_TERMINAL_DELIVERIES_PER_ACCOUNT = 4_096;
const OPERATIONS = new Set(['create', 'update', 'cancel', 'task-done', 'task-delete', 'task-undo-delete', 'task-reopen']);
const CANCELLING = new Set(['cancel', 'task-done', 'task-delete']);
const RESTORING = new Set(['task-undo-delete', 'task-reopen']);
const TASK_LIFECYCLE = new Set(['task-done', 'task-delete', 'task-undo-delete', 'task-reopen']);

function iso(value) { return new Date(value).toISOString(); }
function validId(value) { return typeof value === 'string' && /^[A-Za-z0-9:._-]{1,160}$/.test(value); }
function validInstallationId(value) { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function fingerprint(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function encodedKey(value, bytes) { try { const decoded = Buffer.from(value, 'base64url'); return decoded.length === bytes ? decoded : null; } catch { return null; } }
function validP256dh(value) {
  const key = encodedKey(value, 65);
  if (!key || key[0] !== 4) return false;
  try { return crypto.ECDH.convertKey(key, 'prime256v1', undefined, undefined, 'uncompressed').length === 65; } catch { return false; }
}
function validEndpoint(value) {
  return typeof value === 'string' && /^https:\/\/fcm\.googleapis\.com\/fcm\/send\/[A-Za-z0-9_:-]{16,4096}$/.test(value);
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
  return row ? { state: active ? 'active' : 'inactive', subscriptionVersion: active ? row.version : null, expiresAt: active && row.expiration_time !== null ? iso(row.expiration_time) : null } : { state: 'missing', subscriptionVersion: null, expiresAt: null };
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
  function receipt(accountId, idempotencyKey, input, work, shouldPersist = () => true) {
    if (!validId(idempotencyKey)) return { status: 400, body: { error: 'invalid-idempotency-key' } };
    const hash = fingerprint(input);
    return transaction(() => {
      const old = db.prepare('SELECT * FROM receipts WHERE account_id=? AND idem_key=?').get(accountId, idempotencyKey);
      if (old) return old.fingerprint === hash ? { status: old.status, body: old.body === null ? null : JSON.parse(old.body) } : { status: 409, body: { error: 'idempotency-key-reused' } };
      const result = work();
      if (!shouldPersist(result)) return result;
      db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)').run(accountId, idempotencyKey, hash, result.status, result.body === null ? null : JSON.stringify(result.body));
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
  function putSubscription(accountId, installationId, payload, idempotencyKey) {
    if (!validInstallationId(installationId) || !payload || payload.consent !== true) return { status: 400, body: { error: 'invalid-subscription' } };
    if (!validSubscription(payload.subscription)) return { status: 422, body: { error: 'invalid-subscription' } };
    return receipt(accountId, idempotencyKey, { installationId, payload }, () => {
      const now = clock(); const old = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND installation_id=?').get(accountId, installationId);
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
    }, (result) => result.body?.error !== 'reminder_limit' && result.body?.error !== 'storage_limit');
  }
  function deleteSubscription(accountId, installationId, idempotencyKey) {
    return receipt(accountId, idempotencyKey, { installationId, delete: true }, () => {
      const now = clock();
      db.prepare('UPDATE subscriptions SET active=0,version=version+1,updated_at=? WHERE account_id=? AND installation_id=?').run(now, accountId, installationId);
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
    });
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
module.exports = { createPushService, createPushServiceForTest };
