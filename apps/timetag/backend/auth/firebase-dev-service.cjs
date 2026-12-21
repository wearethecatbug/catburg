const crypto = require('node:crypto');
const { AuthUnavailableError, normalizeDisplayName, normalizeEmail, parseOrigin, validPassword } = require('./service.cjs');
const { createProfileStore } = require('../profile/store.cjs');

const SESSION_TTL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8 * 1000;
const MAX_SESSIONS = 500;
const FIREBASE_EMULATOR_PROJECT_ID = 'demo-timetag-auth';

class FirebaseRequestError extends Error {
  constructor(code) {
    super(code);
    this.name = 'FirebaseRequestError';
    this.code = code;
  }
}

function decodeTokenClaims(idToken) {
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

function parseEmulatorHost(value, projectId) {
  if (!value) return null;
  if (projectId !== FIREBASE_EMULATOR_PROJECT_ID) throw new AuthUnavailableError('Firebase emulator is limited to the TimeTag demo project');
  let url;
  try { url = new URL(`http://${value}`); } catch { throw new AuthUnavailableError('FIREBASE_AUTH_EMULATOR_HOST must be a loopback host and port'); }
  if (url.protocol !== 'http:' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new AuthUnavailableError('FIREBASE_AUTH_EMULATOR_HOST must be a loopback host and port');
  }
  return url.origin;
}

function parseConfiguration(environment) {
  const origin = parseOrigin(environment.TIMETAG_AUTH_ORIGIN);
  const projectId = typeof environment.TIMETAG_FIREBASE_PROJECT_ID === 'string' ? environment.TIMETAG_FIREBASE_PROJECT_ID.trim() : '';
  const webApiKey = typeof environment.TIMETAG_FIREBASE_WEB_API_KEY === 'string' ? environment.TIMETAG_FIREBASE_WEB_API_KEY.trim() : '';
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || !webApiKey) throw new AuthUnavailableError('Firebase Dev credentials are not configured');
  const profileDataDir = typeof environment.TIMETAG_PROFILE_DATA_DIR === 'string' && environment.TIMETAG_PROFILE_DATA_DIR.trim() ? environment.TIMETAG_PROFILE_DATA_DIR.trim() : null;
  return { origin: origin.origin, projectId, webApiKey, emulatorOrigin: parseEmulatorHost(environment.FIREBASE_AUTH_EMULATOR_HOST, projectId), profileDataDir };
}

function firebaseErrorCode(body) {
  const message = body && typeof body === 'object' && body.error && typeof body.error === 'object' && typeof body.error.message === 'string' ? body.error.message : '';
  return message.split(' ')[0] || 'FIREBASE_REQUEST_FAILED';
}

function isRateLimited(code) {
  return ['TOO_MANY_ATTEMPTS_TRY_LATER', 'TOO_MANY_REQUESTS', 'QUOTA_EXCEEDED'].includes(code);
}

function isInvalidCredential(code) {
  return ['EMAIL_NOT_FOUND', 'INVALID_PASSWORD', 'INVALID_LOGIN_CREDENTIALS', 'INVALID_ID_TOKEN', 'TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND'].includes(code);
}

function validFirebasePassword(value) {
  return typeof value === 'string' && value.length >= 6 && value.length <= 256;
}

function safePublicDisplayName(value) {
  if (typeof value !== 'string') return undefined;
  // Firebase data may predate TimeTag's current input limit. It is display
  // data from the identity provider, not new TimeTag input, so retain a
  // bounded, well-formed label instead of rejecting an otherwise valid login.
  const name = Array.from(value.trim()).slice(0, 80).join('').trim();
  return name || undefined;
}

function createFirebaseDevAuthService({ origin, projectId, webApiKey, emulatorOrigin = null, profileDataDir = null, now = () => Date.now(), random = () => crypto.randomBytes(32).toString('base64url'), fetchImpl = fetch } = {}) {
  const config = parseConfiguration({
    TIMETAG_AUTH_ORIGIN: origin,
    TIMETAG_FIREBASE_PROJECT_ID: projectId,
    TIMETAG_FIREBASE_WEB_API_KEY: webApiKey,
    FIREBASE_AUTH_EMULATOR_HOST: emulatorOrigin ? new URL(emulatorOrigin).host : undefined,
    TIMETAG_PROFILE_DATA_DIR: profileDataDir || undefined,
  });
  const sessions = new Map();
  // Firebase identities never touch the local-auth database. This opt-in store
  // is keyed by the verified provider, project and localId instead.
  let profileStore;
  function availableProfileStore() {
    if (!config.profileDataDir) return null;
    try { return profileStore ??= createProfileStore({ dataDir: config.profileDataDir, provider: 'firebase-dev', projectId: config.projectId }); }
    // Profile persistence is optional. A bad or temporarily unavailable profile
    // directory must not take down authentication, current, or logout.
    catch { return null; }
  }
  const apiBase = config.emulatorOrigin
    ? `${config.emulatorOrigin}/identitytoolkit.googleapis.com/v1`
    : 'https://identitytoolkit.googleapis.com/v1';
  const endpoint = (path) => `${apiBase}/${path}?key=${encodeURIComponent(config.webApiKey)}`;

  async function request(path, payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(endpoint(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal, redirect: 'error' });
      let body;
      try { body = await response.json(); } catch { body = null; }
      if (!response.ok) throw new FirebaseRequestError(firebaseErrorCode(body));
      return body;
    } catch (error) {
      if (error instanceof FirebaseRequestError) throw error;
      throw new AuthUnavailableError('Firebase Authentication is unavailable');
    } finally { clearTimeout(timeout); }
  }

  async function accountFor(idToken) {
    const lookup = await request('accounts:lookup', { idToken });
    const user = Array.isArray(lookup?.users) ? lookup.users[0] : null;
    const claims = decodeTokenClaims(idToken);
    const timestampSeconds = Math.floor(now() / 1000);
    if (!user || typeof user.localId !== 'string' || !claims || claims.aud !== config.projectId || claims.iss !== `https://securetoken.google.com/${config.projectId}` || claims.sub !== user.localId || claims.user_id !== user.localId || !Number.isFinite(claims.exp) || claims.exp <= timestampSeconds || !Number.isFinite(claims.auth_time) || claims.auth_time > timestampSeconds + 60) throw new FirebaseRequestError('INVALID_ID_TOKEN');
    const createdAt = Number(user.createdAt);
    const passwordUpdatedAt = Number(user.passwordUpdatedAt);
    // auth_time is only second-granular, whereas Firebase returns password
    // updates in milliseconds. Once a password has changed after creation,
    // equality is ambiguous, so accept only an authentication known to be
    // strictly later. Initial account setup is not a password change.
    const passwordChangedAt = Number.isFinite(createdAt) && Number.isFinite(passwordUpdatedAt) && passwordUpdatedAt > createdAt
      ? passwordUpdatedAt
      : undefined;
    const validSince = Number(user.validSince);
    // Preserve Firebase's provider-wide lower bound even when older/incomplete
    // metadata cannot prove whether passwordUpdatedAt reflects initial setup.
    if (Number.isFinite(validSince) && claims.auth_time < validSince) throw new FirebaseRequestError('TOKEN_EXPIRED');
    if (passwordChangedAt !== undefined && ((Number.isFinite(validSince) && claims.auth_time <= validSince) || claims.auth_time * 1000 <= passwordChangedAt)) {
      throw new FirebaseRequestError('TOKEN_EXPIRED');
    }
    const email = normalizeEmail(user.email);
    if (!email) throw new FirebaseRequestError('INVALID_ID_TOKEN');
    const name = safePublicDisplayName(user.displayName);
    return { id: user.localId, email, emailVerified: user.emailVerified === true, ...(name ? { name } : {}), ...(Number.isFinite(passwordUpdatedAt) ? { passwordUpdatedAt } : {}), expiresAt: claims.exp * 1000 };
  }

  function pruneSessions() {
    const timestamp = now();
    for (const [token, session] of sessions) if (session.expiresAt <= timestamp) sessions.delete(token);
    if (sessions.size <= MAX_SESSIONS) return;
    const ordered = [...sessions.entries()].sort(([, left], [, right]) => left.createdAt - right.createdAt);
    for (const [token] of ordered.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(token);
  }

  async function sessionFromIdToken(idToken) {
    const account = await accountFor(idToken);
    const token = random();
    pruneSessions();
    sessions.set(token, { idToken, passwordUpdatedAt: account.passwordUpdatedAt, expiresAt: Math.min(account.expiresAt, now() + SESSION_TTL_MS), createdAt: now() });
    pruneSessions();
    return { token, account };
  }

  async function current(token) {
    const session = typeof token === 'string' ? sessions.get(token) : null;
    if (!session || session.expiresAt <= now()) {
      if (session) sessions.delete(token);
      return { account: null, capabilities: { passwordReset: true }, clearSession: typeof token === 'string' && token.length > 0 };
    }
    try {
      const account = await accountFor(session.idToken);
      // Re-check object identity after the await: logout may have deleted or
      // replaced this token while Firebase was validating its ID token.
      if (sessions.get(token) !== session || session.expiresAt <= now() || session.passwordUpdatedAt !== account.passwordUpdatedAt) {
        sessions.delete(token);
        return { account: null, capabilities: { passwordReset: true }, clearSession: true };
      }
      const publicAccount = { id: account.id, email: account.email, emailVerified: account.emailVerified, ...(account.name ? { name: account.name } : {}) };
      const store = availableProfileStore();
      let profile;
      try { profile = store?.ensure(publicAccount); } catch { profile = undefined; }
      return { account: publicAccount, capabilities: { passwordReset: true }, ...(profile ? { profile } : {}) };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isInvalidCredential(error.code)) {
        sessions.delete(token);
        return { account: null, capabilities: { passwordReset: true }, clearSession: true };
      }
      throw error;
    }
  }

  async function sendVerification(idToken) {
    try {
      await request('accounts:sendOobCode', { requestType: 'VERIFY_EMAIL', idToken });
      return { state: 'verification-requested' };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isRateLimited(error.code)) return { state: 'quota' };
      if (error instanceof FirebaseRequestError) return { state: 'verification-unavailable' };
      throw error;
    }
  }

  async function register({ email, password, name }) {
    const normalizedEmail = normalizeEmail(email);
    const displayName = normalizeDisplayName(name);
    if (!normalizedEmail || !validPassword(password) || displayName === undefined) return { state: 'invalid-request' };
    let result;
    try { result = await request('accounts:signUp', { email: normalizedEmail, password, displayName, returnSecureToken: true }); }
    catch (error) {
      if (error instanceof FirebaseRequestError && error.code === 'EMAIL_EXISTS') return { state: 'duplicate' };
      if (error instanceof FirebaseRequestError) return { state: 'registration-unavailable' };
      throw error;
    }
    const session = await sessionFromIdToken(result?.idToken);
    let delivery;
    try { delivery = await sendVerification(result.idToken); } catch (error) {
      if (!(error instanceof AuthUnavailableError)) throw error;
      delivery = { state: 'verification-unavailable' };
    }
    return { state: delivery.state === 'verification-requested' ? 'verification-requested' : 'verification-unavailable', token: session.token };
  }

  async function login({ email, password }) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail || !validFirebasePassword(password)) return { state: 'invalid-credentials' };
    try {
      const result = await request('accounts:signInWithPassword', { email: normalizedEmail, password, returnSecureToken: true });
      const session = await sessionFromIdToken(result?.idToken);
      return { state: 'authenticated', token: session.token };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isInvalidCredential(error.code)) return { state: 'invalid-credentials' };
      throw error;
    }
  }

  async function requestVerification(token, expectedAccountId) {
    const session = typeof token === 'string' ? sessions.get(token) : null;
    if (!session || session.expiresAt <= now()) {
      if (session) sessions.delete(token);
      return { state: 'unauthenticated', clearSession: typeof token === 'string' && token.length > 0 };
    }
    try {
      const account = await accountFor(session.idToken);
      if (session.passwordUpdatedAt !== account.passwordUpdatedAt) {
        sessions.delete(token);
        return { state: 'unauthenticated', clearSession: true };
      }
      if (typeof expectedAccountId !== 'string' || expectedAccountId !== account.id) return { state: 'unauthenticated' };
      if (account.emailVerified) return { state: 'verification-request-accepted' };
      return await sendVerification(session.idToken);
    } catch (error) {
      if (error instanceof FirebaseRequestError && isInvalidCredential(error.code)) {
        sessions.delete(token);
        return { state: 'unauthenticated', clearSession: true };
      }
      throw error;
    }
  }

  async function requestPasswordReset({ email }) {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return { state: 'invalid-request' };
    try {
      await request('accounts:sendOobCode', { requestType: 'PASSWORD_RESET', email: normalizedEmail });
      return { state: 'accepted' };
    } catch (error) {
      if (error instanceof FirebaseRequestError && error.code === 'EMAIL_NOT_FOUND') return { state: 'accepted' };
      if (error instanceof FirebaseRequestError && isRateLimited(error.code)) return { state: 'quota' };
      if (error instanceof FirebaseRequestError) return { state: 'unavailable' };
      throw error;
    }
  }

  async function profileAccount(token) {
    const session = typeof token === 'string' ? sessions.get(token) : null;
    if (!session || session.expiresAt <= now()) {
      if (session) sessions.delete(token);
      return { state: 'unauthenticated' };
    }
    try {
      const account = await accountFor(session.idToken);
      if (sessions.get(token) !== session || session.expiresAt <= now() || session.passwordUpdatedAt !== account.passwordUpdatedAt) return { state: 'unauthenticated' };
      return { state: 'authenticated', session, account: { id: account.id, email: account.email, emailVerified: account.emailVerified, ...(account.name ? { name: account.name } : {}) } };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isInvalidCredential(error.code)) { sessions.delete(token); return { state: 'unauthenticated' }; }
      throw error;
    }
  }

  async function updateProfile(token, expectedAccountId, expectedRevision, profile) {
    const result = await profileAccount(token);
    if (result.state !== 'authenticated') return result;
    if (result.account.id !== expectedAccountId) return { state: 'precondition-failed' };
    // profileAccount awaited Firebase. Revalidate the exact session one final
    // time immediately before synchronous SQLite work so logout cannot race a
    // successful profile response.
    if (sessions.get(token) !== result.session || result.session.expiresAt <= now()) return { state: 'unauthenticated' };
    const store = availableProfileStore();
    if (!store) return { state: 'unavailable' };
    let existing;
    try { existing = store.ensure(result.account); } catch { return { state: 'unavailable' }; }
    if (existing.revision !== expectedRevision) return { state: 'conflict', profile: existing };
    let changed;
    try { changed = store.update(result.account.id, expectedRevision, { ...profile, avatar: profile.avatar ?? existing.avatar }); } catch { return { state: 'unavailable' }; }
    if (changed.state === 'conflict') return changed;
    if (changed.state !== 'updated') return { state: 'unavailable' };
    return { state: 'updated', account: result.account, profile: changed.profile };
  }

  async function logout(token, expectedAccountId) {
    const session = typeof token === 'string' ? sessions.get(token) : null;
    if (!session || session.expiresAt <= now()) { if (session) sessions.delete(token); return { state: 'unauthenticated' }; }
    try {
      const account = await accountFor(session.idToken);
      if (sessions.get(token) !== session || session.expiresAt <= now() || session.passwordUpdatedAt !== account.passwordUpdatedAt) return { state: 'unauthenticated' };
      if (account.id !== expectedAccountId) return { state: 'unauthenticated' };
      sessions.delete(token);
      return { state: 'logged-out' };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isInvalidCredential(error.code)) { sessions.delete(token); return { state: 'unauthenticated' }; }
      throw error;
    }
  }

  return { provider: 'firebase-dev', origin: config.origin, sessionCookieName: 'timetag_firebase_dev_session', register, login, current, updateProfile, logout, requestVerification, requestPasswordReset, close: () => { sessions.clear(); profileStore?.close(); } };
}

function createFirebaseDevAuthServiceFromEnvironment(environment = process.env) {
  const config = parseConfiguration(environment);
  return createFirebaseDevAuthService(config);
}

module.exports = { FirebaseRequestError, createFirebaseDevAuthService, createFirebaseDevAuthServiceFromEnvironment };
