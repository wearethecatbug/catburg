'use strict';

async function migratePushSchema(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('timetag_push_schema', 0))");
  // Installation IDs are opaque, case-sensitive keys in SQLite and on the wire.
  await client.query(`CREATE TABLE IF NOT EXISTS timetag_push_installations (
    uid text NOT NULL, installation_id text COLLATE "C" NOT NULL, endpoint text NOT NULL, expires_at timestamptz,
    auth_key text NOT NULL, p256dh_key text NOT NULL, version bigint NOT NULL, active boolean NOT NULL,
    updated_at timestamptz NOT NULL, PRIMARY KEY(uid,installation_id));
  CREATE TABLE IF NOT EXISTS timetag_push_focus (uid text NOT NULL, installation_id text COLLATE "C" NOT NULL, quiet_until timestamptz, PRIMARY KEY(uid,installation_id));
  CREATE TABLE IF NOT EXISTS timetag_push_reminders (uid text NOT NULL, installation_id text COLLATE "C" NOT NULL, reminder_id text NOT NULL,
    task_id text, schedule_id uuid NOT NULL, record jsonb NOT NULL, version bigint NOT NULL, active boolean NOT NULL,
    intent_sequence bigint, updated_at timestamptz NOT NULL, PRIMARY KEY(uid,installation_id,reminder_id));
  ALTER TABLE timetag_push_reminders ADD COLUMN IF NOT EXISTS task_revision bigint;
  ALTER TABLE timetag_push_reminders ADD COLUMN IF NOT EXISTS account_task_deleted boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS timetag_push_reminders_task ON timetag_push_reminders(uid,task_id);
  CREATE TABLE IF NOT EXISTS timetag_push_live_tasks (uid text NOT NULL, task_id text NOT NULL, first_revision bigint NOT NULL, PRIMARY KEY(uid,task_id));
  CREATE TABLE IF NOT EXISTS timetag_push_fences (uid text NOT NULL, installation_id text COLLATE "C" NOT NULL, reminder_id text NOT NULL, intent_sequence bigint NOT NULL, PRIMARY KEY(uid,installation_id,reminder_id));
  CREATE TABLE IF NOT EXISTS timetag_push_receipts (receipt_id bigserial PRIMARY KEY, uid text NOT NULL, idem_key text NOT NULL, fingerprint text NOT NULL, status integer NOT NULL, body jsonb, created_at timestamptz NOT NULL, UNIQUE(uid,idem_key));
  CREATE TABLE IF NOT EXISTS timetag_push_deliveries (uid text NOT NULL, installation_id text COLLATE "C" NOT NULL, reminder_id text NOT NULL, occurrence_id text NOT NULL,
    schedule_id uuid NOT NULL, due_at timestamptz NOT NULL, reminder_version bigint NOT NULL, intent_sequence bigint,
    attempt integer NOT NULL, next_attempt_at timestamptz NOT NULL, state text NOT NULL CHECK(state IN ('queued','leased','in_flight','unknown','sent','failed','cancelled','missed','suppressed','local')),
    lease_token uuid, lease_until timestamptz, last_error text, PRIMARY KEY(uid,installation_id,reminder_id,occurrence_id));
  CREATE INDEX IF NOT EXISTS timetag_push_due_claim ON timetag_push_deliveries(state,next_attempt_at,due_at);
  CREATE TABLE IF NOT EXISTS timetag_push_worker_state (name text PRIMARY KEY, heartbeat_at timestamptz, last_error text);
  CREATE TABLE IF NOT EXISTS timetag_push_legacy_imports (source_digest text PRIMARY KEY, imported_at timestamptz NOT NULL);`);
}

module.exports = { migratePushSchema };
