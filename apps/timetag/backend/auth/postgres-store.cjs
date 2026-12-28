/**
 * Shared production-auth schema seam.  It deliberately does not add foreign
 * keys into backend/sync: sync owns its independently migratable UID tables.
 * Backup/restore retains identities and profiles; opaque sessions are excluded.
 */
async function migrateAuth(pool) {
  if (!pool || typeof pool.query !== "function")
    throw new TypeError("pool.query is required");
  await pool.query(`CREATE TABLE IF NOT EXISTS timetag_auth_identities (
    uid text PRIMARY KEY, email text NOT NULL, email_verified boolean NOT NULL DEFAULT false,
    display_name text, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
  );
  DROP INDEX IF EXISTS timetag_auth_identities_email;
  CREATE TABLE IF NOT EXISTS timetag_auth_profiles (
    uid text PRIMARY KEY REFERENCES timetag_auth_identities(uid) ON DELETE CASCADE,
    display_name text NOT NULL, nickname text, first_name text, last_name text,
    avatar_kind text NOT NULL CHECK (avatar_kind IN ('initials','preset')), avatar_id text,
    revision text NOT NULL UNIQUE, updated_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS timetag_auth_sessions (
    id uuid PRIMARY KEY, token_hash char(64) NOT NULL UNIQUE,
    uid text NOT NULL REFERENCES timetag_auth_identities(uid) ON DELETE CASCADE,
    firebase_auth_time timestamptz NOT NULL, expires_at timestamptz NOT NULL,
    revoked_at timestamptz, created_at timestamptz NOT NULL, last_checked_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS timetag_auth_sessions_active_lookup ON timetag_auth_sessions(token_hash, expires_at) WHERE revoked_at IS NULL;
  CREATE INDEX IF NOT EXISTS timetag_auth_sessions_expired_cleanup ON timetag_auth_sessions(expires_at) WHERE revoked_at IS NULL;
  CREATE INDEX IF NOT EXISTS timetag_auth_sessions_revoked_cleanup ON timetag_auth_sessions(revoked_at) WHERE revoked_at IS NOT NULL;`);
}

module.exports = { migrateAuth };
