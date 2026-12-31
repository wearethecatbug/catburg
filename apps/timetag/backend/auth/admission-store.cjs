const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ADMISSION_SCOPE_TABLE = 'timetag_admission_proof_scopes';
const PUBLICATION_TABLE = 'timetag_account_publications';
const BROWSER_AUTHORITY_TABLE = 'timetag_browser_admission_authorities';
const BROWSER_ROOT_TABLE = 'timetag_browser_admission_roots';
const BROWSER_ALIAS_TABLE = 'timetag_browser_admission_aliases';
const EFFECT_TABLE = 'timetag_browser_admission_effects';
const MAX_BROWSER_ADMISSION_CANDIDATES = 8;
const STORE_LOCK_TIMEOUT_MS = 150;
const publicationSchema = `CREATE TABLE IF NOT EXISTS ${PUBLICATION_TABLE} (
  origin TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  publication TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (origin, scope_hash)
)`;
const effectSchema = `CREATE TABLE IF NOT EXISTS ${EFFECT_TABLE} (
  origin TEXT NOT NULL, scope_hash TEXT NOT NULL, effect TEXT NOT NULL,
  PRIMARY KEY (origin, scope_hash)
)`;
const admissionTables = [ADMISSION_SCOPE_TABLE, PUBLICATION_TABLE, BROWSER_AUTHORITY_TABLE, BROWSER_ROOT_TABLE, BROWSER_ALIAS_TABLE, EFFECT_TABLE];
const publicationCredentials = [
  { field: 'selected', index: 'timetag_account_publications_selected_credential' },
  { field: 'bootstrapDeparture', index: 'timetag_account_publications_departed_credential' },
];
const sqlitePublicationField = (field, key) => `json_extract(publication, '$.${field}.${key}')`;
const postgresPublicationField = (field, key) => `publication::jsonb #>> '{${field},${key}}'`;

function credentialIndexSchema(publicationField) {
  return publicationCredentials.map(({ field, index }) => `CREATE INDEX IF NOT EXISTS ${index}
    ON ${PUBLICATION_TABLE} (origin, (${publicationField(field, 'slot')}), (${publicationField(field, 'tokenHash')}))`).join(';\n');
}

function credentialRootLookup(origin, credentials, bootstrapNow, { publicationField, postgres = false }) {
  const slots = [0, 1].filter((slot) => credentials[slot]);
  const fields = bootstrapNow ? publicationCredentials : publicationCredentials.slice(0, 1);
  const parameters = [];
  const bind = (value) => {
    parameters.push(value);
    return postgres ? `$${parameters.length}` : '?';
  };
  // Separate index seeks keep every match so browserScope can reject conflicting roots.
  const branches = fields.flatMap(({ field }) => {
    const expiry = field === 'bootstrapDeparture'
      ? `COALESCE(${publicationField(field, 'expiresAt')}, ${postgres ? "'0'" : '0'})`
      : 'NULL';
    return slots.map((slot) => `SELECT r.scope_hash, r.scope_key, 1 AS publication_present, ${expiry} AS bootstrap_expires_at
      FROM ${PUBLICATION_TABLE} p JOIN ${BROWSER_ROOT_TABLE} r USING (origin, scope_hash)
      WHERE p.origin = ${bind(origin)} AND (${publicationField(field, 'slot')}) = ${postgres ? `'${slot}'` : slot}
        AND (${publicationField(field, 'tokenHash')}) = ${bind(credentials[slot])}`);
  });
  return { sql: branches.join('\nUNION ALL\n'), parameters };
}

function isAdmissionToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function hashAdmissionToken(value) {
  return createHash('sha256').update(value).digest('hex');
}

function scopeKey({ origin, scope }) {
  if (!isAdmissionToken(scope) || new URL(origin).origin !== origin) throw new TypeError('Invalid admission scope');
  return [origin, hashAdmissionToken(scope)];
}

function scopeSchema(integerType) {
  return `CREATE TABLE IF NOT EXISTS ${ADMISSION_SCOPE_TABLE} (
    origin TEXT NOT NULL,
    scope_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    owner_hash TEXT,
    expires_at ${integerType},
    PRIMARY KEY (origin, scope_hash),
    CHECK ((state = 'idle' AND owner_hash IS NULL AND expires_at IS NULL)
      OR (state = 'reserved' AND owner_hash IS NOT NULL AND expires_at IS NOT NULL)
      OR (state IN ('signing-in', 'awaiting-cookie', 'armed', 'started') AND owner_hash IS NOT NULL AND expires_at IS NULL))
  )`;
}

function browserSchema(integerType, strict = '') {
  return `CREATE TABLE IF NOT EXISTS ${BROWSER_AUTHORITY_TABLE} (
    origin TEXT PRIMARY KEY NOT NULL, authority_hash TEXT NOT NULL
  )${strict};
  CREATE TABLE IF NOT EXISTS ${BROWSER_ROOT_TABLE} (
    origin TEXT NOT NULL, scope_hash TEXT NOT NULL, scope_key TEXT NOT NULL,
    PRIMARY KEY (origin, scope_hash)
  )${strict};
  CREATE TABLE IF NOT EXISTS ${BROWSER_ALIAS_TABLE} (
    origin TEXT NOT NULL, alias_hash TEXT NOT NULL, scope_hash TEXT NOT NULL, expires_at ${integerType} NOT NULL,
    PRIMARY KEY (origin, alias_hash),
    FOREIGN KEY (origin, scope_hash) REFERENCES ${BROWSER_ROOT_TABLE}(origin, scope_hash)
  )${strict};
  CREATE INDEX IF NOT EXISTS timetag_browser_admission_alias_scope
    ON ${BROWSER_ALIAS_TABLE}(origin, scope_hash, expires_at);`;
}

function browserAuthority({ origin, authority }) {
  if (!isAdmissionToken(authority) || new URL(origin).origin !== origin) throw new TypeError('Invalid browser authority');
  return { origin, authorityHash: hashAdmissionToken(authority) };
}

function browserScope(presented, rows, bootstrapNow) {
  if (bootstrapNow) {
    // Apply the departure deadline after the read, including confirmation under the scope locks.
    const at = bootstrapNow();
    rows = rows.filter((row) => row.bootstrap_expires_at == null || Number(row.bootstrap_expires_at) > at);
  }
  if (rows.some((row) => !row.scope_key || !row.publication_present)) throw new Error('Missing browser binding');
  const roots = new Map(rows.map((row) => [row.scope_hash, row.scope_key]));
  if (roots.size > 1) return { invalid: true };
  const [scopeHash, scope] = roots.entries().next().value ?? [];
  const matched = new Set(rows.map((row) => row.alias_hash));
  const unbound = presented.candidates.filter((candidate) => !matched.has(candidate.hash));
  if ((!scope && presented.hasCredential) || unbound.some((candidate) => candidate.matchesScope && !candidate.matchesScope(scopeHash))) {
    return { invalid: true };
  }
  return { scopeHash, scope, unbound };
}

function sqliteBrowserAuthority(db, { origin, authorityHash }) {
  const row = db.prepare(`SELECT authority_hash FROM ${BROWSER_AUTHORITY_TABLE} WHERE origin = ?`).get(origin);
  if (row?.authority_hash !== authorityHash) throw new Error('Browser authority is unavailable');
}

function sqliteAdmissionTableCount(db) {
  return db.prepare(`SELECT count(*) AS total FROM sqlite_schema WHERE type = 'table'
    AND name IN (SELECT value FROM json_each(?))`).get(JSON.stringify(admissionTables)).total;
}

function sqliteCredentialRoots(db, origin, credentials, bootstrapNow) {
  if (!credentials.some(Boolean)) return [];
  const { sql, parameters } = credentialRootLookup(origin, credentials, bootstrapNow, { publicationField: sqlitePublicationField });
  return db.prepare(sql).all(...parameters);
}

function sqliteBrowserScope(db, origin, presented, { accountOnly = false, bootstrapNow } = {}) {
  if (accountOnly && !presented.candidates.length) {
    return browserScope(presented, sqliteCredentialRoots(db, origin, presented.credentials));
  }

  let aliases;
  try {
    aliases = db.prepare(`SELECT a.alias_hash, a.scope_hash, r.scope_key, p.scope_hash IS NOT NULL AS publication_present
      FROM ${BROWSER_ALIAS_TABLE} a
      LEFT JOIN ${BROWSER_ROOT_TABLE} r USING (origin, scope_hash)
      LEFT JOIN ${PUBLICATION_TABLE} p USING (origin, scope_hash)
      WHERE a.origin = ? AND a.alias_hash IN (SELECT value FROM json_each(?))`).all(
      origin, JSON.stringify(presented.candidates.map((candidate) => candidate.hash)));
  } catch (error) {
    if (!accountOnly) throw error;
    const roots = sqliteCredentialRoots(db, origin, presented.credentials);
    if (!roots.length) throw error;
    return browserScope({ ...presented, candidates: [] }, roots);
  }
  const roots = sqliteCredentialRoots(db, origin, presented.credentials, bootstrapNow);
  return browserScope(presented, [...aliases, ...roots], bootstrapNow);
}

function readState(row) {
  return { state: row.state, ownerHash: row.owner_hash, expiresAt: row.expires_at === null ? null : Number(row.expires_at) };
}

function openSqlite({ databasePath }) {
  if (!path.isAbsolute(databasePath)) throw new TypeError('Admission requires an absolute SQLite file path');
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(databasePath, { timeout: STORE_LOCK_TIMEOUT_MS });
}

function sqliteTransaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

function sqlitePublication(db, key) {
  const row = db.prepare(`SELECT publication FROM ${PUBLICATION_TABLE} WHERE origin = ? AND scope_hash = ?`).get(...key);
  return row ? JSON.parse(row.publication) : null;
}

function updateSqlitePublication(db, key, publication) {
  db.prepare(`UPDATE ${PUBLICATION_TABLE} SET publication = ? WHERE origin = ? AND scope_hash = ?`)
    .run(JSON.stringify(publication), ...key);
}

function sqliteEffect(db, key) {
  const row = db.prepare(`SELECT effect FROM ${EFFECT_TABLE} WHERE origin = ? AND scope_hash = ?`).get(...key);
  return row ? JSON.parse(row.effect) : {};
}

function updateSqliteEffect(db, key, effect) {
  db.prepare(`INSERT INTO ${EFFECT_TABLE} (origin, scope_hash, effect) VALUES (?, ?, ?)
    ON CONFLICT (origin, scope_hash) DO UPDATE SET effect = excluded.effect`).run(...key, JSON.stringify(effect));
}

function sqliteScope(db, identity, key, publication) {
  if (identity.authorityHash) sqliteBrowserAuthority(db, identity);
  const row = db.prepare(`SELECT state, owner_hash, expires_at FROM ${ADMISSION_SCOPE_TABLE}
    WHERE origin = ? AND scope_hash = ?`).get(...key);
  if (!row) return null;
  const account = publication ? sqlitePublication(db, key) : null;
  return publication && !account ? null : { row: readState(row), account };
}

function createSqlitePublicationStore(options) {
  const db = openSqlite(options);
  return {
    initialize() { db.exec(`${publicationSchema} STRICT; ${credentialIndexSchema(sqlitePublicationField)}`); },
    createScope(identity) {
      db.prepare(`INSERT INTO ${PUBLICATION_TABLE} (origin, scope_hash) VALUES (?, ?) ON CONFLICT DO NOTHING`).run(...scopeKey(identity));
    },
    read(identity) { return sqlitePublication(db, scopeKey(identity)); },
    readBrowserScope(identity, presented, options) {
      return sqliteBrowserScope(db, identity.origin, presented, options);
    },
    withScope(identity, decide) {
      const key = scopeKey(identity);
      return sqliteTransaction(db, () => {
        const publication = sqlitePublication(db, key);
        const decision = publication && decide(publication);
        if (decision?.publication) updateSqlitePublication(db, key, decision.publication);
        return decision?.result ?? null;
      });
    },
    close() { db.close(); },
  };
}

function createSqliteAdmissionStore(options) {
  const db = openSqlite(options);

  return {
    initialize() {
      db.exec(`${scopeSchema('INTEGER')} STRICT; ${browserSchema('INTEGER', ' STRICT')} ${effectSchema} STRICT`);
    },
    createScope(identity) {
      db.prepare(`INSERT INTO ${ADMISSION_SCOPE_TABLE} (origin, scope_hash, state) VALUES (?, ?, 'idle')
        ON CONFLICT (origin, scope_hash) DO NOTHING`).run(...scopeKey(identity));
    },
    provisionBrowserAuthority(identity) {
      const provisioned = browserAuthority(identity);
      sqliteTransaction(db, () => {
        db.prepare(`INSERT INTO ${BROWSER_AUTHORITY_TABLE} (origin, authority_hash) VALUES (?, ?) ON CONFLICT DO NOTHING`)
          .run(provisioned.origin, provisioned.authorityHash);
        sqliteBrowserAuthority(db, provisioned);
      });
    },
    checkBrowserAuthority(identity) {
      sqliteBrowserAuthority(db, identity);
      if (options.verifySchema && sqliteAdmissionTableCount(db) !== admissionTables.length) throw new Error('Admission schema is incomplete');
    },
    confirmBrowserScope(identity, presented, proposedScope, now) {
      const { origin } = identity;
      return sqliteTransaction(db, () => {
        sqliteBrowserAuthority(db, identity);
        const resolution = sqliteBrowserScope(db, origin, presented, { bootstrapNow: now });
        const at = now();
        if (resolution.invalid || presented.candidates.some((candidate) => candidate.expiresAt <= at)) return false;
        const scope = resolution.scope ?? proposedScope;
        const key = scopeKey({ origin, scope });
        const count = db.prepare(`SELECT count(*) AS total FROM ${BROWSER_ALIAS_TABLE}
          WHERE origin = ? AND scope_hash = ? AND expires_at > ?`).get(...key, at).total;
        if (count + resolution.unbound.length > MAX_BROWSER_ADMISSION_CANDIDATES) return false;
        if (resolution.scope) {
          const existing = db.prepare(`SELECT 1 FROM ${ADMISSION_SCOPE_TABLE} WHERE origin = ? AND scope_hash = ?`).get(...key);
          if (!existing) throw new Error('Missing admission scope');
        } else {
          db.prepare(`INSERT INTO ${BROWSER_ROOT_TABLE} (origin, scope_hash, scope_key) VALUES (?, ?, ?)`).run(...key, scope);
          db.prepare(`INSERT INTO ${ADMISSION_SCOPE_TABLE} (origin, scope_hash, state) VALUES (?, ?, 'idle')`).run(...key);
          db.prepare(`INSERT INTO ${PUBLICATION_TABLE} (origin, scope_hash) VALUES (?, ?)`).run(...key);
        }
        db.prepare(`DELETE FROM ${BROWSER_ALIAS_TABLE} WHERE origin = ? AND scope_hash = ? AND expires_at <= ?`).run(...key, at);
        const insert = db.prepare(`INSERT INTO ${BROWSER_ALIAS_TABLE} (origin, scope_hash, alias_hash, expires_at) VALUES (?, ?, ?, ?)`);
        for (const candidate of resolution.unbound) insert.run(...key, candidate.hash, candidate.expiresAt);
        return true;
      });
    },
    withScope(identity, decide, { publication = false, effects = false } = {}) {
      const key = scopeKey(identity);
      return sqliteTransaction(db, () => {
        const scope = sqliteScope(db, identity, key, publication);
        const decision = scope && decide(scope.row, scope.account, effects ? sqliteEffect(db, key) : undefined);
        if (decision?.next) {
          const { state, ownerHash, expiresAt } = decision.next;
          db.prepare(`UPDATE ${ADMISSION_SCOPE_TABLE} SET state = ?, owner_hash = ?, expires_at = ?
            WHERE origin = ? AND scope_hash = ?`).run(state, ownerHash, expiresAt, ...key);
        }
        if (decision?.publication) updateSqlitePublication(db, key, decision.publication);
        if (decision?.effect) updateSqliteEffect(db, key, decision.effect);
        return decision?.result ?? null;
      });
    },
    withAccountExecution({ origin, scopeHash }, decide) {
      const key = [origin, scopeHash];
      return sqliteTransaction(db, () => {
        const scope = sqliteScope(db, { origin }, key, true);
        const publication = scope && decide(scope.row, scope.account);
        if (!publication) return false;
        updateSqlitePublication(db, key, publication);
        return true;
      });
    },
    readSubscriptionScope(db, identity, { effects = false } = {}) {
      const key = scopeKey(identity);
      const scope = sqliteScope(db, identity, key, true);
      const root = db.prepare(`SELECT scope_key FROM ${BROWSER_ROOT_TABLE} WHERE origin = ? AND scope_hash = ?`).get(...key);
      if (!scope || root?.scope_key !== identity.scope) return null;
      return effects ? { ...scope, effect: sqliteEffect(db, key), updateEffect: (effect) => updateSqliteEffect(db, key, effect) } : scope;
    },
    close() { db.close(); },
  };
}

async function postgresTransaction(pool, action) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${STORE_LOCK_TIMEOUT_MS}ms'; SET LOCAL statement_timeout = '500ms'`);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function postgresPublication(connection, key, lock = false) {
  const { rows } = await connection.query(`SELECT publication FROM ${PUBLICATION_TABLE}
    WHERE origin = $1 AND scope_hash = $2${lock ? ' FOR UPDATE' : ''}`, key);
  return rows.length ? JSON.parse(rows[0].publication) : null;
}

async function updatePostgresPublication(connection, key, publication) {
  await connection.query(`UPDATE ${PUBLICATION_TABLE} SET publication = $1 WHERE origin = $2 AND scope_hash = $3`,
    [JSON.stringify(publication), ...key]);
}

async function postgresEffect(client, key) {
  const { rows } = await client.query(`SELECT effect FROM ${EFFECT_TABLE} WHERE origin = $1 AND scope_hash = $2`, key);
  return rows.length ? JSON.parse(rows[0].effect) : {};
}

function updatePostgresEffect(client, key, effect) {
  return client.query(`INSERT INTO ${EFFECT_TABLE} (origin, scope_hash, effect) VALUES ($1, $2, $3)
    ON CONFLICT (origin, scope_hash) DO UPDATE SET effect = excluded.effect`, [...key, JSON.stringify(effect)]);
}

async function postgresScope(client, identity, key, publication) {
  if (identity.authorityHash) await postgresBrowserAuthority(client, identity, 'FOR SHARE');
  // Account-only operations take the publication lock alone.
  const selected = await client.query(`SELECT state, owner_hash, expires_at FROM ${ADMISSION_SCOPE_TABLE}
    WHERE origin = $1 AND scope_hash = $2 FOR UPDATE`, key);
  if (!selected.rowCount) return null;
  const account = publication ? await postgresPublication(client, key, true) : null;
  return publication && !account ? null : { row: readState(selected.rows[0]), account };
}

async function postgresSubscriptionScope(client, identity, effects) {
  const key = scopeKey(identity);
  const scope = await postgresScope(client, identity, key, true);
  const root = await client.query(`SELECT scope_key FROM ${BROWSER_ROOT_TABLE}
    WHERE origin = $1 AND scope_hash = $2 FOR SHARE`, key);
  if (!scope || root.rows[0]?.scope_key !== identity.scope) return null;
  return effects ? { ...scope, effect: await postgresEffect(client, key), updateEffect: (effect) => updatePostgresEffect(client, key, effect) } : scope;
}

async function postgresBrowserAuthority(client, { origin, authorityHash }, lock) {
  const { rows } = await client.query(`SELECT authority_hash FROM ${BROWSER_AUTHORITY_TABLE}
    WHERE origin = $1 ${lock}`, [origin]);
  if (rows[0]?.authority_hash !== authorityHash) throw new Error('Browser authority is unavailable');
}

async function postgresAdmissionTableCount(client) {
  const { rowCount } = await client.query(
    'SELECT name FROM unnest($1::text[]) AS names(name) WHERE to_regclass(name) IS NOT NULL', [admissionTables]);
  return rowCount;
}

async function postgresCredentialRoots(client, origin, credentials, bootstrapNow) {
  if (!credentials.some(Boolean)) return [];
  const { sql, parameters } = credentialRootLookup(origin, credentials, bootstrapNow, {
    publicationField: postgresPublicationField, postgres: true,
  });
  const { rows } = await client.query(sql, parameters);
  return rows;
}

async function postgresBrowserScope(client, origin, presented, { accountOnly = false, bootstrapNow } = {}) {
  if (accountOnly && !presented.candidates.length) {
    return browserScope(presented, await postgresCredentialRoots(client, origin, presented.credentials));
  }

  let aliases;
  try {
    aliases = await client.query(`SELECT a.alias_hash, a.scope_hash, r.scope_key, p.scope_hash IS NOT NULL AS publication_present
      FROM ${BROWSER_ALIAS_TABLE} a
      LEFT JOIN ${BROWSER_ROOT_TABLE} r USING (origin, scope_hash)
      LEFT JOIN ${PUBLICATION_TABLE} p USING (origin, scope_hash)
      WHERE a.origin = $1 AND a.alias_hash = ANY($2::text[])`, [origin, presented.candidates.map((candidate) => candidate.hash)]);
  } catch (error) {
    if (!accountOnly) throw error;
    const roots = await postgresCredentialRoots(client, origin, presented.credentials);
    if (!roots.length) throw error;
    return browserScope({ ...presented, candidates: [] }, roots);
  }
  const roots = await postgresCredentialRoots(client, origin, presented.credentials, bootstrapNow);
  return browserScope(presented, [...aliases.rows, ...roots], bootstrapNow);
}

function createPostgresPublicationStore({ pool }) {
  return {
    async initialize() { await pool.query(`${publicationSchema}; ${credentialIndexSchema(postgresPublicationField)}`); },
    async createScope(identity) {
      await pool.query(`INSERT INTO ${PUBLICATION_TABLE} (origin, scope_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING`, scopeKey(identity));
    },
    read(identity) { return postgresPublication(pool, scopeKey(identity)); },
    readBrowserScope(identity, presented, options) {
      return postgresBrowserScope(pool, identity.origin, presented, options);
    },
    withScope(identity, decide) {
      const key = scopeKey(identity);
      return postgresTransaction(pool, async (client) => {
        const publication = await postgresPublication(client, key, true);
        const decision = publication && decide(publication);
        if (decision?.publication) await updatePostgresPublication(client, key, decision.publication);
        return decision?.result ?? null;
      });
    },
  };
}

function createPostgresAdmissionStore({ pool, verifySchema = false }) {
  return {
    async initialize() {
      await pool.query(`${scopeSchema('BIGINT')}; ${browserSchema('BIGINT')} ${effectSchema}`);
    },
    async createScope(identity) {
      await pool.query(`INSERT INTO ${ADMISSION_SCOPE_TABLE} (origin, scope_hash, state) VALUES ($1, $2, 'idle')
        ON CONFLICT (origin, scope_hash) DO NOTHING`, scopeKey(identity));
    },
    provisionBrowserAuthority(identity) {
      const provisioned = browserAuthority(identity);
      return postgresTransaction(pool, async (client) => {
        await client.query(`INSERT INTO ${BROWSER_AUTHORITY_TABLE} (origin, authority_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [provisioned.origin, provisioned.authorityHash]);
        await postgresBrowserAuthority(client, provisioned, 'FOR UPDATE');
      });
    },
    async checkBrowserAuthority(identity) {
      await postgresBrowserAuthority(pool, identity, '');
      if (verifySchema && await postgresAdmissionTableCount(pool) !== admissionTables.length) throw new Error('Admission schema is incomplete');
    },
    confirmBrowserScope(identity, presented, proposedScope, now) {
      const { origin } = identity;
      return postgresTransaction(pool, async (client) => {
        // The authority row serializes competing first confirmations even
        // before any of their candidate or canonical scope rows exist.
        await postgresBrowserAuthority(client, identity, 'FOR UPDATE');
        const options = { bootstrapNow: now };
        let resolution = await postgresBrowserScope(client, origin, presented, options);
        if (resolution.invalid || presented.candidates.some((candidate) => candidate.expiresAt <= now())) return false;
        const scope = resolution.scope ?? proposedScope;
        const key = scopeKey({ origin, scope });
        if (resolution.scope) {
          const existing = await client.query(`SELECT 1 FROM ${ADMISSION_SCOPE_TABLE}
            WHERE origin = $1 AND scope_hash = $2 FOR UPDATE`, key);
          if (!existing.rowCount || !await postgresPublication(client, key, true)) throw new Error('Missing admission scope');
          resolution = await postgresBrowserScope(client, origin, presented, options);
          if (resolution.scope !== scope) return false;
        }
        const at = now();
        if (presented.candidates.some((candidate) => candidate.expiresAt <= at)) return false;
        const { rows } = await client.query(`SELECT count(*) AS total FROM ${BROWSER_ALIAS_TABLE}
          WHERE origin = $1 AND scope_hash = $2 AND expires_at > $3`, [...key, at]);
        if (Number(rows[0].total) + resolution.unbound.length > MAX_BROWSER_ADMISSION_CANDIDATES) return false;
        if (!resolution.scope) {
          await client.query(`INSERT INTO ${BROWSER_ROOT_TABLE} (origin, scope_hash, scope_key) VALUES ($1, $2, $3)`, [...key, scope]);
          await client.query(`INSERT INTO ${ADMISSION_SCOPE_TABLE} (origin, scope_hash, state) VALUES ($1, $2, 'idle')`, key);
          await client.query(`INSERT INTO ${PUBLICATION_TABLE} (origin, scope_hash) VALUES ($1, $2)`, key);
        }
        await client.query(`DELETE FROM ${BROWSER_ALIAS_TABLE} WHERE origin = $1 AND scope_hash = $2 AND expires_at <= $3`, [...key, at]);
        for (const candidate of resolution.unbound) {
          await client.query(`INSERT INTO ${BROWSER_ALIAS_TABLE} (origin, scope_hash, alias_hash, expires_at) VALUES ($1, $2, $3, $4)`,
            [...key, candidate.hash, candidate.expiresAt]);
        }
        return true;
      });
    },
    withScope(identity, decide, { publication = false, effects = false } = {}) {
      const key = scopeKey(identity);
      return postgresTransaction(pool, async (client) => {
        const scope = await postgresScope(client, identity, key, publication);
        const decision = scope && decide(scope.row, scope.account, effects ? await postgresEffect(client, key) : undefined);
        if (decision?.next) {
          const { state, ownerHash, expiresAt } = decision.next;
          await client.query(`UPDATE ${ADMISSION_SCOPE_TABLE} SET state = $1, owner_hash = $2, expires_at = $3
            WHERE origin = $4 AND scope_hash = $5`, [state, ownerHash, expiresAt, ...key]);
        }
        if (decision?.publication) await updatePostgresPublication(client, key, decision.publication);
        if (decision?.effect) await updatePostgresEffect(client, key, decision.effect);
        return decision?.result ?? null;
      });
    },
    withAccountExecution({ origin, scopeHash }, decide) {
      const key = [origin, scopeHash];
      return postgresTransaction(pool, async (client) => {
        const scope = await postgresScope(client, { origin }, key, true);
        const publication = scope && decide(scope.row, scope.account);
        if (!publication) return false;
        await updatePostgresPublication(client, key, publication);
        return true;
      });
    },
    readSubscriptionScope(client, identity, { effects = false } = {}) {
      if (typeof client.query !== 'function') throw new TypeError('Subscription admission requires a PostgreSQL transaction');
      return postgresSubscriptionScope(client, identity, effects);
    },
  };
}

function admissionDatabase(environment) {
  const url = environment.TIMETAG_SYNC_DATABASE_URL;
  if (url) {
    if (typeof url !== 'string' || /[\r\n]/.test(url) || !['postgres:', 'postgresql:'].includes(new URL(url).protocol)) {
      throw new TypeError('Invalid admission database configuration');
    }
    return { url };
  }
  const directory = environment.TIMETAG_PUSH_DATA_DIR;
  if (environment.TIMETAG_AUTH_PROVIDER === 'firebase-production' || !directory ||
      !path.isAbsolute(directory) || !fs.statSync(directory).isDirectory()) {
    throw new TypeError('Invalid admission database configuration');
  }
  return { databasePath: path.join(directory, 'timetag-push.sqlite') };
}

function admissionPool(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 500, statement_timeout: 500 });
  pool.on('error', () => console.error('timetag.auth.admission.pool-error'));
  return pool;
}

// Account reads and the admission ledger use the same storage, but startup
// never creates tables or enrolls an authority on the request path.
function openAdmissionStores(environment) {
  const { databasePath, url } = admissionDatabase(environment);
  if (url) {
    const pool = admissionPool(url);
    return { store: createPostgresAdmissionStore({ pool, verifySchema: true }), publicationStore: createPostgresPublicationStore({ pool }), close: () => pool.end() };
  }
  if (!fs.statSync(databasePath).isFile()) throw new Error('Admission database is unavailable');
  const store = createSqliteAdmissionStore({ databasePath, verifySchema: true });
  try {
    const publicationStore = createSqlitePublicationStore({ databasePath });
    return {
      store, publicationStore,
      close() {
        try { store.close(); }
        finally { publicationStore.close(); }
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

function provisioningOrigin(environment) {
  if (environment.TIMETAG_PUSH_ADMISSION_MODE !== 'required') throw new TypeError('Explicit required admission mode is needed');
  const origin = new URL(environment.TIMETAG_AUTH_ORIGIN);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.href !== origin.origin + '/' || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback))) {
    throw new TypeError('Invalid admission origin');
  }
  return browserAuthority({ origin: origin.origin, authority: environment.TIMETAG_PUSH_ADMISSION_AUTHORITY });
}

async function provisionBrowserAdmissionFromEnvironment({ environment = process.env, pool: injectedPool } = {}) {
  const identity = provisioningOrigin(environment);
  const { databasePath, url } = admissionDatabase(environment);
  if (url) {
    const pool = injectedPool ?? admissionPool(url);
    try {
      await postgresTransaction(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(52241582)');
        const existing = await postgresAdmissionTableCount(client);
        if (existing === 0) {
          await client.query(`${scopeSchema('BIGINT')}; ${publicationSchema}; ${browserSchema('BIGINT')} ${effectSchema}`);
          await client.query(`INSERT INTO ${BROWSER_AUTHORITY_TABLE} (origin, authority_hash) VALUES ($1, $2)`,
            [identity.origin, identity.authorityHash]);
        } else if (existing !== admissionTables.length) {
          throw new Error('Admission schema is incomplete');
        }
        await postgresBrowserAuthority(client, identity, 'FOR UPDATE');
        // Index creation can scan retained history. Only explicit provisioning gets this budget.
        await client.query("SET LOCAL statement_timeout = '5min'");
        await client.query(credentialIndexSchema(postgresPublicationField));
      });
    } finally {
      if (!injectedPool) await pool.end();
    }
    return;
  }
  if (injectedPool) throw new TypeError('Unexpected admission pool');
  const db = openSqlite({ databasePath });
  try {
    sqliteTransaction(db, () => {
      const total = sqliteAdmissionTableCount(db);
      if (total === 0) {
        db.exec(`${scopeSchema('INTEGER')} STRICT; ${publicationSchema} STRICT;
          ${browserSchema('INTEGER', ' STRICT')} ${effectSchema} STRICT`);
        db.prepare(`INSERT INTO ${BROWSER_AUTHORITY_TABLE} (origin, authority_hash) VALUES (?, ?)`).run(identity.origin, identity.authorityHash);
      } else if (total !== admissionTables.length) {
        throw new Error('Admission schema is incomplete');
      }
      sqliteBrowserAuthority(db, identity);
      db.exec(credentialIndexSchema(sqlitePublicationField));
    });
  } finally {
    db.close();
  }
}

module.exports = {
  ADMISSION_SCOPE_TABLE, createSqliteAdmissionStore, createPostgresAdmissionStore,
  createSqlitePublicationStore, createPostgresPublicationStore, hashAdmissionToken, isAdmissionToken, MAX_BROWSER_ADMISSION_CANDIDATES,
  openAdmissionStores, provisionBrowserAdmissionFromEnvironment,
};
