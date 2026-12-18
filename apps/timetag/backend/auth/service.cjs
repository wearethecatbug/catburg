const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const TOKEN_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const RESEND_WINDOW_MS = 15 * 60 * 1000;
const RESEND_LIMIT = 3;
const MAX_EMAIL_LENGTH = 254;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
const MAX_DISPLAY_NAME_LENGTH = 80;

class AuthUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthUnavailableError';
  }
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return null;
  // This deliberately accepts the broadly useful local form without claiming
  // full RFC mailbox parsing or sending a real message.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function validPassword(value) {
  return typeof value === 'string' && value.length >= MIN_PASSWORD_LENGTH && value.length <= MAX_PASSWORD_LENGTH;
}

function normalizeDisplayName(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= MAX_DISPLAY_NAME_LENGTH ? name : undefined;
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

async function passwordHash(password, salt) {
  return (await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })).toString('base64');
}

function parseOrigin(value) {
  let origin;
  try { origin = new URL(value); } catch { throw new AuthUnavailableError('TIMETAG_AUTH_ORIGIN must be an absolute loopback origin'); }
  if (!['http:', 'https:'].includes(origin.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new AuthUnavailableError('TIMETAG_AUTH_ORIGIN must be a plain loopback origin');
  }
  return origin;
}

function openDatabase(dataDir) {
  if (!path.isAbsolute(dataDir)) throw new AuthUnavailableError('TIMETAG_AUTH_DATA_DIR must be an absolute private directory');
  let stat;
  try {
    if (fs.lstatSync(dataDir).isSymbolicLink()) throw new AuthUnavailableError('TIMETAG_AUTH_DATA_DIR must not be a symbolic link');
    stat = fs.statSync(dataDir);
  } catch (error) {
    if (error instanceof AuthUnavailableError) throw error;
    throw new AuthUnavailableError('TIMETAG_AUTH_DATA_DIR must already exist');
  }
  if (!stat.isDirectory()) throw new AuthUnavailableError('TIMETAG_AUTH_DATA_DIR must name a directory');

  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { throw new AuthUnavailableError('The configured local auth store requires Node with node:sqlite support'); }
  if (typeof DatabaseSync !== 'function') throw new AuthUnavailableError('The configured local auth store requires Node with node:sqlite support');

  const databasePath = path.join(dataDir, 'timetag-auth.sqlite');
  if (fs.existsSync(databasePath) && fs.lstatSync(databasePath).isSymbolicLink()) throw new AuthUnavailableError('The local auth database must not be a symbolic link');
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
    timeout: 5000,
    defensive: true,
  });
  try {
    database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        email_verified_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS verification_tokens (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        invalidated_at INTEGER,
        redeemed_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS verification_tokens_account_active ON verification_tokens(account_id, redeemed_at, invalidated_at);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_email_outbox (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        recipient_email TEXT NOT NULL,
        verification_url TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    const accountColumns = database.prepare('PRAGMA table_info(accounts)').all();
    if (!accountColumns.some((column) => column.name === 'display_name')) {
      try {
        database.exec('ALTER TABLE accounts ADD COLUMN display_name TEXT');
      } catch (error) {
        // Separate local processes can both observe an older database before
        // one completes this additive migration. The second ALTER is harmless.
        if (!String(error && error.message).includes('duplicate column name: display_name')) throw error;
      }
    }
  } catch (error) {
    try { database.close(); } catch { /* preserve schema initialization failure */ }
    throw error;
  }
  return database;
}

function createAuthService({ origin, dataDir, now = () => Date.now(), random = randomToken } = {}) {
  const configuredOrigin = parseOrigin(origin);
  let database;
  const db = () => database ??= openDatabase(dataDir);
  const withTransaction = (work) => {
    const connection = db();
    connection.exec('BEGIN IMMEDIATE');
    try { const result = work(connection); connection.exec('COMMIT'); return result; }
    catch (error) { try { connection.exec('ROLLBACK'); } catch { /* preserve original failure */ } throw error; }
  };
  const verificationUrl = (email, token) => `${configuredOrigin.origin}/verify-email#${new URLSearchParams({ email, token }).toString()}`;
  const issueVerification = (connection, account, timestamp) => {
    const active = connection.prepare('SELECT created_at FROM verification_tokens WHERE account_id = ? AND redeemed_at IS NULL AND invalidated_at IS NULL ORDER BY created_at DESC LIMIT 1').get(account.id);
    const recent = connection.prepare('SELECT COUNT(*) AS count FROM verification_tokens WHERE account_id = ? AND created_at >= ?').get(account.id, timestamp - RESEND_WINDOW_MS);
    if (active && timestamp - active.created_at < RESEND_COOLDOWN_MS) return false;
    if (recent.count >= RESEND_LIMIT) return false;
    connection.prepare('UPDATE verification_tokens SET invalidated_at = ? WHERE account_id = ? AND redeemed_at IS NULL AND invalidated_at IS NULL').run(timestamp, account.id);
    const token = random();
    const messageId = crypto.randomUUID();
    connection.prepare('INSERT INTO verification_tokens (id, account_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(crypto.randomUUID(), account.id, digest(token), timestamp + TOKEN_TTL_MS, timestamp);
    // The outbox is intentionally a private filesystem capability, never an HTTP response.
    connection.prepare('INSERT INTO local_email_outbox (id, account_id, recipient_email, verification_url, created_at) VALUES (?, ?, ?, ?, ?)').run(messageId, account.id, account.email, verificationUrl(account.email, token), timestamp);
    // This is a short-lived local test/development sink, never a mail archive.
    connection.prepare('DELETE FROM local_email_outbox WHERE created_at < ?').run(timestamp - 24 * 60 * 60 * 1000);
    connection.exec('DELETE FROM local_email_outbox WHERE id IN (SELECT id FROM local_email_outbox ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 500)');
    return true;
  };

  async function register({ email, password, name }) {
    const normalizedEmail = normalizeEmail(email);
    const displayName = normalizeDisplayName(name);
    if (!normalizedEmail || !validPassword(password) || displayName === undefined) return { state: 'invalid-request' };
    const salt = crypto.randomBytes(16).toString('base64');
    const hash = await passwordHash(password, salt);
    const timestamp = now();
    const account = { id: crypto.randomUUID(), email: normalizedEmail, displayName, salt, hash };
    return withTransaction((connection) => {
      try {
        connection.prepare('INSERT INTO accounts (id, email, display_name, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(account.id, account.email, account.displayName, account.salt, account.hash, timestamp);
      } catch (error) {
        if (String(error && error.message).includes('UNIQUE constraint failed: accounts.email')) return { state: 'verification-required' };
        throw error;
      }
      issueVerification(connection, account, timestamp);
      return { state: 'verification-required' };
    });
  }

  function requestVerification({ email }) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return { state: 'verification-request-accepted' };
    return withTransaction((connection) => {
      const account = connection.prepare('SELECT id, email FROM accounts WHERE email = ? AND email_verified_at IS NULL').get(normalizedEmail);
      if (account) issueVerification(connection, account, now());
      return { state: 'verification-request-accepted' };
    });
  }

  function verify({ email, token }) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail || typeof token !== 'string' || token.length < 32 || token.length > 128) return { state: 'verification-unavailable' };
    return withTransaction((connection) => {
      // Read time after BEGIN IMMEDIATE so expiry is evaluated at redemption.
      const timestamp = now();
      const account = connection.prepare('SELECT id, email_verified_at FROM accounts WHERE email = ?').get(normalizedEmail);
      if (!account || account.email_verified_at !== null) return { state: 'verification-unavailable' };
      const claimed = connection.prepare('UPDATE verification_tokens SET redeemed_at = ? WHERE account_id = ? AND token_hash = ? AND redeemed_at IS NULL AND invalidated_at IS NULL AND expires_at > ?').run(timestamp, account.id, digest(token), timestamp);
      if (claimed.changes !== 1) return { state: 'verification-unavailable' };
      const updated = connection.prepare('UPDATE accounts SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL').run(timestamp, account.id);
      if (updated.changes !== 1) throw new AuthUnavailableError('Verification state changed during redemption');
      return { state: 'verified' };
    });
  }

  async function login({ email, password }) {
    const normalizedEmail = normalizeEmail(email);
    const valid = validPassword(password);
    const account = normalizedEmail ? db().prepare('SELECT id, email, password_salt, password_hash, email_verified_at FROM accounts WHERE email = ?').get(normalizedEmail) : null;
    // Keep a comparable KDF path when lookup/input fails without exposing account state.
    const calculated = await passwordHash(typeof password === 'string' ? password : '', account?.password_salt ?? 'local-auth-invalid-salt');
    const matches = account && valid && crypto.timingSafeEqual(Buffer.from(calculated), Buffer.from(account.password_hash));
    if (!matches || account.email_verified_at === null) return { state: 'invalid-credentials' };
    const token = random();
    const timestamp = now();
    withTransaction((connection) => connection.prepare('INSERT INTO sessions (id, account_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(crypto.randomUUID(), account.id, digest(token), timestamp + SESSION_TTL_MS, timestamp));
    return { state: 'authenticated', token };
  }

  function current(sessionToken) {
    if (typeof sessionToken !== 'string' || sessionToken.length < 32 || sessionToken.length > 128) return { account: null };
    const account = db().prepare(`SELECT accounts.id, accounts.email, accounts.display_name AS displayName FROM sessions JOIN accounts ON accounts.id = sessions.account_id WHERE sessions.token_hash = ? AND sessions.revoked_at IS NULL AND sessions.expires_at > ? AND accounts.email_verified_at IS NOT NULL`).get(digest(sessionToken), now());
    return { account: account ? { id: account.id, email: account.email, ...(account.displayName === null ? {} : { name: account.displayName }), emailVerified: true } : null };
  }

  // Trusted local/test seam. It is deliberately not exported by the HTTP surface.
  function readLocalOutbox() {
    return db().prepare('SELECT id, account_id AS accountId, recipient_email AS recipientEmail, verification_url AS verificationUrl, created_at AS createdAt FROM local_email_outbox ORDER BY created_at, id').all();
  }

  function close() {
    if (database) {
      database.close();
      database = undefined;
    }
  }

  return { register, requestVerification, verify, login, current, readLocalOutbox, close, origin: configuredOrigin.origin };
}

function createAuthServiceFromEnvironment(environment = process.env) {
  const origin = environment.TIMETAG_AUTH_ORIGIN;
  const dataDir = environment.TIMETAG_AUTH_DATA_DIR;
  if (!origin || !dataDir) throw new AuthUnavailableError('Local account service is not configured');
  return createAuthService({ origin, dataDir });
}

module.exports = {
  AuthUnavailableError,
  createAuthService,
  createAuthServiceFromEnvironment,
  normalizeEmail,
  normalizeDisplayName,
  validPassword,
  parseOrigin,
  constants: { TOKEN_TTL_MS, SESSION_TTL_MS, RESEND_COOLDOWN_MS, RESEND_WINDOW_MS, RESEND_LIMIT, MAX_DISPLAY_NAME_LENGTH },
};
