"use strict";

// Trusted-process backup support. This module deliberately has no HTTP export.
const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const path = require("node:path");

const ENVELOPE_FORMAT = 1;
const PAYLOAD_FORMAT = 2;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_LOCK_TIMEOUT_MS = 2 * 1000;
const SNAPSHOT_STATEMENT_TIMEOUT_MS = 30 * 1000;
const FIXTURE_SCHEMA = /^timetag_sync_fixture_[a-f0-9]{24}$/;
const ARTIFACT = /^backup-(\d{13})-([a-f0-9-]{36})\.ttb$/;

// Keep this list explicit: an added server table is not silently copied until its
// owner has admitted it to the recovery contract.
const LEGACY_TABLES = Object.freeze([
  "timetag_sync_accounts",
  "timetag_sync_devices",
  "timetag_sync_objects",
  "timetag_sync_changes",
  "timetag_sync_retention",
  "timetag_sync_receipts",
  "timetag_sync_transfers",
  "timetag_auth_identities",
  "timetag_auth_profiles",
]);
const TABLES = Object.freeze([
  ...LEGACY_TABLES,
  "timetag_sync_task_order",
  "timetag_sync_task_order_receipts",
]);
const SESSION_TABLE = "timetag_auth_sessions";
const ORDER_STAGE_TABLE = "timetag_sync_task_order_stages";
const RESTORE_TARGET_TABLES = Object.freeze([...TABLES, ORDER_STAGE_TABLE, SESSION_TABLE]);
const CHANGE_SEQUENCE = "timetag_sync_changes_change_id_seq";

function backupError(message) {
  const error = new Error(`TimeTag backup refused: ${message}`);
  error.code = "TIMETAG_BACKUP_REFUSED";
  return error;
}

function requireKey(key) {
  const value = Buffer.isBuffer(key) ? Buffer.from(key) : null;
  if (!value || value.length !== 32) throw backupError("key must be an independent 32-byte AES-256-GCM key");
  return value;
}

async function requirePrivateDirectory(directory) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) throw backupError("directory must be an absolute private path");
  let stat;
  try { stat = await fsp.lstat(directory); } catch { throw backupError("directory must already exist"); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw backupError("directory must be a non-symlink directory");
  const resolved = path.resolve(directory);
  if (process.platform === "win32") {
    const rawUserTemp = process.env.LOCALAPPDATA || process.env.TEMP;
    if (!rawUserTemp) throw backupError("Windows local user temp area is unavailable");
    const userTemp = path.resolve(rawUserTemp);
    if (resolved !== userTemp && !resolved.startsWith(`${userTemp}${path.sep}`)) throw backupError("Windows directory must be within the current user's local temp area");
  } else if ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw backupError("directory must be user-owned with no group or other permissions");
  }
  return resolved;
}

function validArtifactId(id) {
  return typeof id === "string" && /^[0-9]{13}-[a-f0-9-]{36}$/.test(id);
}

function encrypt(key, payload) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.from(JSON.stringify({
    format: ENVELOPE_FORMAT,
    algorithm: "aes-256-gcm",
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  }), "utf8");
}

function decrypt(key, encoded) {
  let envelope;
  try { envelope = JSON.parse(encoded.toString("utf8")); } catch { throw backupError("artifact envelope is invalid"); }
  if (!envelope || envelope.format !== ENVELOPE_FORMAT || envelope.algorithm !== "aes-256-gcm") throw backupError("artifact format is unsupported");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
  } catch { throw backupError("artifact authentication failed"); }
}

async function currentIdentity(client) {
  const { rows } = await client.query("SELECT current_database() AS database, current_schema() AS schema, current_user AS username");
  const value = rows[0];
  if (!value || typeof value.database !== "string" || typeof value.schema !== "string") throw backupError("database identity is unavailable");
  return value;
}

async function tableColumns(client, schema, table) {
  const { rows } = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position",
    [schema, table],
  );
  const columns = rows.map((row) => row.column_name);
  if (columns.length === 0 || columns.some((column) => !/^[a-z_][a-z0-9_]*$/.test(column))) throw backupError(`unknown shape for ${table}`);
  return columns;
}

function sameColumns(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((column, index) => column === expected[index]);
}

async function sourceSnapshot(pool, createdAt) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // These are transaction-local so a cancelled snapshot cannot leave a
    // pooled connection with a relaxed timeout for later work.
    await client.query(`SET LOCAL lock_timeout = '${SNAPSHOT_LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${SNAPSHOT_STATEMENT_TIMEOUT_MS}ms'`);
    const identity = await currentIdentity(client);
    const tables = {};
    for (const table of TABLES) {
      const columns = await tableColumns(client, identity.schema, table);
      // Table name is an allowlisted module constant, never artifact input.
      // Keep PostgreSQL's JSON text, rather than decoding it in JavaScript: that
      // retains bigint digits, timestamp precision and jsonb semantics exactly.
      const { rows } = await client.query(`SELECT row_to_json(t)::text AS row FROM ${table} AS t`);
      const serializedRows = [];
      for (const result of rows) {
        let row;
        try { row = JSON.parse(result.row); } catch { throw backupError(`unknown row shape for ${table}`); }
        if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== columns.length || !columns.every((column) => Object.hasOwn(row, column))) {
          throw backupError(`unknown row shape for ${table}`);
        }
        serializedRows.push(result.row);
      }
      tables[table] = { columns, rows: serializedRows };
    }
    const sequence = await client.query(`SELECT last_value::text AS last_value, is_called FROM ${CHANGE_SEQUENCE}`);
    if (sequence.rows.length !== 1 || !/^-?[0-9]+$/.test(sequence.rows[0].last_value) || typeof sequence.rows[0].is_called !== "boolean") {
      throw backupError("sync change sequence has an unknown shape");
    }
    await client.query("COMMIT");
    return { format: PAYLOAD_FORMAT, createdAt, source: { database: identity.database, schema: identity.schema }, tables, sequence: sequence.rows[0] };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function syncDirectory(directory) {
  // Windows does not support opening a directory for FileHandle.sync(). Do not
  // claim directory-entry durability there; the artifact file itself is synced.
  if (process.platform === "win32") return;
  const handle = await fsp.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function validatePayload(payload) {
  if (!payload || (payload.format !== 1 && payload.format !== PAYLOAD_FORMAT) || !validArtifactId(payload.artifactId) || !Number.isSafeInteger(payload.createdAt) || !payload.source || typeof payload.source.database !== "string" || typeof payload.source.schema !== "string") throw backupError("artifact payload is invalid");
  const tables = payload.format === 1 ? LEGACY_TABLES : TABLES;
  if (!payload.tables || Object.keys(payload.tables).length !== tables.length || !tables.every((table) => Object.hasOwn(payload.tables, table))) throw backupError("artifact table set is invalid");
  for (const table of tables) {
    const entry = payload.tables[table];
    if (!entry || !Array.isArray(entry.columns) || !Array.isArray(entry.rows) || entry.columns.length === 0 || entry.columns.some((column) => !/^[a-z_][a-z0-9_]*$/.test(column))) throw backupError(`artifact shape is invalid for ${table}`);
    for (const encodedRow of entry.rows) {
      let row;
      try { row = JSON.parse(encodedRow); } catch { throw backupError(`artifact row is invalid for ${table}`); }
      if (typeof encodedRow !== "string" || !row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== entry.columns.length || !entry.columns.every((column) => Object.hasOwn(row, column))) throw backupError(`artifact row is invalid for ${table}`);
    }
  }
  if (!payload.sequence || !/^-?[0-9]+$/.test(payload.sequence.last_value) || typeof payload.sequence.is_called !== "boolean") throw backupError("artifact sequence is invalid");
  return payload;
}

async function readArtifact(directory, key, artifactId) {
  if (!validArtifactId(artifactId)) throw backupError("artifact id is invalid");
  const match = /^([0-9]{13})-([a-f0-9-]{36})$/.exec(artifactId);
  const safeFile = path.join(directory, `backup-${match[1]}-${match[2]}.ttb`);
  let encoded;
  try { encoded = await fsp.readFile(safeFile); }
  catch (error) {
    const refusal = backupError("artifact is unavailable");
    refusal.ioCode = error?.code;
    throw refusal;
  }
  let payload;
  try { payload = JSON.parse(decrypt(key, encoded).toString("utf8")); } catch (error) { if (error.code === "TIMETAG_BACKUP_REFUSED") throw error; throw backupError("artifact payload is invalid"); }
  const valid = validatePayload(payload);
  if (valid.artifactId !== artifactId) throw backupError("artifact identity does not match its name");
  return { file: safeFile, payload: valid };
}

async function writeArtifact(directory, key, payload, artifactId) {
  const parsed = /^([0-9]{13})-([a-f0-9-]{36})$/.exec(artifactId);
  const finalPath = path.join(directory, `backup-${parsed[1]}-${parsed[2]}.ttb`);
  try { await fsp.access(finalPath); throw backupError("artifact id already exists"); }
  catch (error) {
    if (error.code === "TIMETAG_BACKUP_REFUSED") throw error;
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = path.join(directory, `.backup-${crypto.randomUUID()}.tmp`);
  try {
    const handle = await fsp.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(encrypt(key, Buffer.from(JSON.stringify(payload), "utf8")));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temporary, finalPath);
    await syncDirectory(directory);
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  }
  return finalPath;
}

function quoteSchema(schema) {
  if (!FIXTURE_SCHEMA.test(schema)) throw backupError("restore target schema is invalid");
  return `"${schema}"`;
}

async function ensureEmptyFixtureTarget(targetPool, source, expectedTables) {
  const client = await targetPool.connect();
  try {
    const parameters = client.connectionParameters;
    if (!parameters || !["127.0.0.1", "::1"].includes(parameters.host) || parameters.database !== "timetag_disposable" || parameters.user !== "timetag_fixture") {
      throw backupError("restore target client is not the exact disposable fixture connection");
    }
    const identity = await currentIdentity(client);
    if (!FIXTURE_SCHEMA.test(identity.schema) || identity.database !== "timetag_disposable" || identity.username !== "timetag_fixture") throw backupError("restore target is not an owned fixture schema");
    if (identity.database === source.database && identity.schema === source.schema) throw backupError("restore target equals backup source");
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path TO ${quoteSchema(identity.schema)}, pg_catalog`);
    await client.query(`LOCK TABLE ${RESTORE_TARGET_TABLES.join(", ")} IN ACCESS EXCLUSIVE MODE`);
    for (const table of TABLES) {
      const columns = await tableColumns(client, identity.schema, table);
      if (expectedTables[table] && !sameColumns(columns, expectedTables[table].columns)) throw backupError(`restore target shape differs for ${table}`);
      const result = await client.query(`SELECT count(*)::text AS count FROM ${table}`);
      if (result.rows[0]?.count !== "0") throw backupError(`restore target is not empty: ${table}`);
    }
    const stagedOrders = await client.query(`SELECT count(*)::text AS count FROM ${ORDER_STAGE_TABLE}`);
    if (stagedOrders.rows[0]?.count !== "0") throw backupError("restore target has staged account orders");
    const sessions = await client.query(`SELECT count(*)::text AS count FROM ${SESSION_TABLE}`);
    if (sessions.rows[0]?.count !== "0") throw backupError("restore target session table is not empty");
    return client;
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); client.release(); throw error; }
}

async function pruneOwnedArtifacts(directory, key, now) {
  let deleted = 0;
  let retentionWarnings = 0;
  let cleanupWarnings = 0;
  let names;
  try { names = await fsp.readdir(directory); }
  catch { return Object.freeze({ deleted, retentionWarnings, cleanupWarnings: cleanupWarnings + 1 }); }
  for (const name of names) {
    const match = ARTIFACT.exec(name);
    if (!match) continue;
    const artifactId = `${match[1]}-${match[2]}`;
    let payload;
    try {
      ({ payload } = await readArtifact(directory, key, artifactId));
      if (payload.createdAt !== Number(match[1]) || payload.artifactId !== artifactId) throw backupError("artifact identity does not match retention name");
    } catch (error) {
      if (error?.code !== "TIMETAG_BACKUP_REFUSED") {
        cleanupWarnings += 1;
      } else if (error.ioCode === "ENOENT") {
        // Another owner removed it after readdir; it was not pruned here.
      } else if (error.ioCode) {
        cleanupWarnings += 1;
      } else {
        retentionWarnings += 1;
      }
      continue;
    }
    if (now - payload.createdAt > RETENTION_MS) {
      try {
        await fsp.unlink(path.join(directory, name));
        deleted += 1;
      } catch (error) {
        // A concurrent removal needs no operator action; all other cleanup I/O
        // failures are reported without invalidating the newly published backup.
        if (error?.code !== "ENOENT") cleanupWarnings += 1;
      }
    }
  }
  return Object.freeze({ deleted, retentionWarnings, cleanupWarnings });
}

function createBackupService({ pool, directory, key, now = () => Date.now() } = {}) {
  if (!pool || typeof pool.connect !== "function") throw new TypeError("pool is required");
  const cipherKey = requireKey(key);
  if (typeof now !== "function") throw new TypeError("now is required");
  let resolvedDirectory;
  const ready = async () => resolvedDirectory ??= await requirePrivateDirectory(directory);

  async function runScheduled() {
    const targetDirectory = await ready();
    const createdAt = now();
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw backupError("now must return epoch milliseconds");
    const artifactId = `${String(createdAt).padStart(13, "0")}-${crypto.randomUUID()}`;
    const payload = await sourceSnapshot(pool, createdAt);
    payload.artifactId = artifactId;
    await writeArtifact(targetDirectory, cipherKey, payload, artifactId);
    const retention = await pruneOwnedArtifacts(targetDirectory, cipherKey, createdAt);
    return Object.freeze({ artifactId, createdAt, retainedDays: 7, pruned: retention.deleted, retentionWarnings: retention.retentionWarnings, cleanupWarnings: retention.cleanupWarnings });
  }

  async function restoreDrill({ artifactId, targetPool } = {}) {
    if (!targetPool || typeof targetPool.connect !== "function") throw new TypeError("targetPool is required");
    const targetDirectory = await ready();
    const { payload } = await readArtifact(targetDirectory, cipherKey, artifactId);
    const client = await ensureEmptyFixtureTarget(targetPool, payload.source, payload.tables);
    try {
      // ensureEmptyFixtureTarget has already started the locked transaction.
      const tables = payload.format === 1 ? LEGACY_TABLES : TABLES;
      for (const table of tables) {
        for (const row of payload.tables[table].rows) {
          // The table type and statement are constants. Artifact content is data only.
          await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [row]);
        }
      }
      const sessions = await client.query(`SELECT count(*)::text AS count FROM ${SESSION_TABLE}`);
      if (sessions.rows[0]?.count !== "0") throw backupError("restore attempted to revive sessions");
      // setval is non-transactional; do it only after every rejection check.
      await client.query(`SELECT setval('${CHANGE_SEQUENCE}', $1::bigint, $2::boolean)`, [payload.sequence.last_value, payload.sequence.is_called]);
      await client.query("COMMIT");
      return Object.freeze({ artifactId, restoredAt: now(), tables: tables.length, sessionsRestored: 0 });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  return Object.freeze({ runScheduled, restoreDrill });
}

module.exports = { createBackupService, backupError, TABLES };
