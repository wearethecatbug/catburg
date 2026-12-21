const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AuthUnavailableError, fallbackDisplayName } = require('../auth/service.cjs');

function openProfileStore(dataDir) {
  if (!path.isAbsolute(dataDir)) throw new AuthUnavailableError('TIMETAG_PROFILE_DATA_DIR must be an absolute private directory');
  let stat;
  try {
    if (fs.lstatSync(dataDir).isSymbolicLink()) throw new AuthUnavailableError('TIMETAG_PROFILE_DATA_DIR must not be a symbolic link');
    stat = fs.statSync(dataDir);
  } catch (error) {
    if (error instanceof AuthUnavailableError) throw error;
    throw new AuthUnavailableError('TIMETAG_PROFILE_DATA_DIR must already exist');
  }
  if (!stat.isDirectory()) throw new AuthUnavailableError('TIMETAG_PROFILE_DATA_DIR must name a directory');
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { throw new AuthUnavailableError('The configured profile store requires Node with node:sqlite support'); }
  const databasePath = path.join(dataDir, 'timetag-profile.sqlite');
  if (fs.existsSync(databasePath) && fs.lstatSync(databasePath).isSymbolicLink()) throw new AuthUnavailableError('The profile database must not be a symbolic link');
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS profiles (
        provider TEXT NOT NULL,
        project_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        nickname TEXT,
        first_name TEXT,
        last_name TEXT,
        avatar_kind TEXT NOT NULL,
        avatar_id TEXT,
        revision TEXT NOT NULL UNIQUE,
        PRIMARY KEY (provider, project_id, account_id)
      ) STRICT;
    `);
  } catch (error) { database.close(); throw new AuthUnavailableError('The configured profile store is unavailable'); }
  return database;
}

function createProfileStore({ dataDir, provider, projectId, random = () => crypto.randomBytes(24).toString('base64url') } = {}) {
  if (provider !== 'firebase-dev' || typeof projectId !== 'string' || !projectId) throw new AuthUnavailableError('The configured profile store is unavailable');
  const database = openProfileStore(dataDir);
  const transaction = (work) => {
    database.exec('BEGIN IMMEDIATE');
    try { const result = work(); database.exec('COMMIT'); return result; }
    catch (error) { try { database.exec('ROLLBACK'); } catch { /* preserve original */ } throw error; }
  };
  const toProfile = (row) => ({ displayName: row.display_name, ...(row.nickname === null ? {} : { nickname: row.nickname }), ...(row.first_name === null ? {} : { firstName: row.first_name }), ...(row.last_name === null ? {} : { lastName: row.last_name }), avatar: row.avatar_kind === 'preset' ? { kind: 'preset', id: row.avatar_id } : { kind: 'initials' }, revision: row.revision });
  const select = database.prepare('SELECT display_name, nickname, first_name, last_name, avatar_kind, avatar_id, revision FROM profiles WHERE provider = ? AND project_id = ? AND account_id = ?');
  const create = database.prepare('INSERT INTO profiles (provider, project_id, account_id, display_name, nickname, first_name, last_name, avatar_kind, avatar_id, revision) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?)');

  function ensure(account) {
    return transaction(() => {
      let row = select.get(provider, projectId, account.id);
      if (!row) {
        create.run(provider, projectId, account.id, fallbackDisplayName(account.name) ?? fallbackDisplayName(account.email), 'initials', random());
        row = select.get(provider, projectId, account.id);
      }
      return toProfile(row);
    });
  }

  function update(accountId, expectedRevision, profile) {
    return transaction(() => {
      const row = select.get(provider, projectId, accountId);
      if (!row) return { state: 'unavailable' };
      if (row.revision !== expectedRevision) return { state: 'conflict', profile: toProfile(row) };
      const revision = random();
      const changed = database.prepare('UPDATE profiles SET display_name = ?, nickname = ?, first_name = ?, last_name = ?, avatar_kind = ?, avatar_id = ?, revision = ? WHERE provider = ? AND project_id = ? AND account_id = ? AND revision = ?').run(profile.displayName, profile.nickname ?? null, profile.firstName ?? null, profile.lastName ?? null, profile.avatar.kind, profile.avatar.kind === 'preset' ? profile.avatar.id : null, revision, provider, projectId, accountId, expectedRevision);
      if (changed.changes !== 1) return { state: 'unavailable' };
      return { state: 'updated', profile: { ...profile, revision } };
    });
  }
  return { ensure, update, close: () => database.close() };
}

module.exports = { createProfileStore };
