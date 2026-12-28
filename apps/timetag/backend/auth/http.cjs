const { AuthUnavailableError, createAuthServiceFromEnvironment } = require('./service.cjs');
const { createFirebaseDevAuthServiceFromEnvironment } = require('./firebase-dev-service.cjs');
const { createFirebaseProductionAuthServiceFromEnvironment } = require('./firebase-production-service.cjs');
const crypto = require('node:crypto');

const MAX_JSON_BYTES = 8 * 1024;
let cachedService;
let cachedEnvironmentKey;

class RequestRejectedError extends Error {}
class UnauthenticatedError extends Error {}

function json(status, value, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

function readCookie(request, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`).exec(request.headers.get('cookie') ?? '');
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function sessionGeneration(value) {
  return crypto.createHash('sha256')
    .update('timetag-current-session-generation\0')
    .update(value)
    .digest('hex');
}

function isOpaqueSession(value) {
  return typeof value === 'string' && value.length >= 32 && value.length <= 128;
}

function defaultService() {
  const key = `${process.env.TIMETAG_AUTH_PROVIDER ?? 'local'}\n${process.env.TIMETAG_AUTH_ORIGIN ?? ''}\n${process.env.TIMETAG_AUTH_DATA_DIR ?? ''}\n${process.env.TIMETAG_PROFILE_DATA_DIR ?? ''}\n${process.env.TIMETAG_SYNC_DATABASE_URL ?? ''}\n${process.env.TIMETAG_FIREBASE_PROJECT_ID ?? ''}\n${process.env.TIMETAG_FIREBASE_WEB_API_KEY ?? ''}\n${process.env.TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON ?? ''}\n${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? ''}`;
  if (!cachedService || cachedEnvironmentKey !== key) {
    cachedService?.close();
    const provider = process.env.TIMETAG_AUTH_PROVIDER ?? 'local';
    if (provider === 'firebase-dev') cachedService = createFirebaseDevAuthServiceFromEnvironment();
    else if (provider === 'firebase-production') cachedService = createFirebaseProductionAuthServiceFromEnvironment();
    else if (provider === 'local') cachedService = createAuthServiceFromEnvironment();
    else throw new AuthUnavailableError('TIMETAG_AUTH_PROVIDER is not supported');
    cachedEnvironmentKey = key;
  }
  return cachedService;
}

/** Trusted process-lifecycle seam; never route this through HTTP. */
function closeCachedAuthService() {
  cachedService?.close();
  cachedService = undefined;
  cachedEnvironmentKey = undefined;
}

function requireLocalSameOrigin(request, service, needsOrigin) {
  const configured = new URL(service.origin);
  const host = request.headers.get('host');
  // Next may reconstruct Request.url from its bind host (for example localhost)
  // even when the browser supplied the configured 127.0.0.1 Host. Host is the
  // authoritative direct client header here; do not consult forwarded headers.
  if (!host || host.toLowerCase() !== configured.host.toLowerCase()) throw new RequestRejectedError();
  if (needsOrigin && request.headers.get('origin') !== configured.origin) throw new RequestRejectedError();
}

/**
 * Shared account boundary for sibling account-scoped handlers.  This remains
 * deliberately narrower than the account HTTP dispatcher: it never exposes a
 * provider, token, profile, or cookie value.
 */
async function currentAccount(request, { mutation = false } = {}) {
  const service = defaultService();
  requireLocalSameOrigin(request, service, mutation);
  const sessionName = service.sessionCookieName ?? 'timetag_auth_session';
  const result = await service.current(readCookie(request, sessionName));
  if (!result?.account?.id) throw new UnauthenticatedError('No current account');
  return result.account;
}
async function requireCurrentAccount(request, options = {}) {
  const account = await currentAccount(request, options);
  return { accountId: account.id };
}

/**
 * Sync needs a verified identity, but must share the exact session read and
 * same-origin guard used by the rest of the account API.  This deliberately
 * returns no provider or cookie material.
 */
async function requireVerifiedAccount(request, { mutation = false } = {}) {
  const account = await currentAccount(request, { mutation });
  if (account.emailVerified !== true) throw new RequestRejectedError('Email is not verified');
  return { uid: account.id, accountId: account.id, verified: true };
}

async function body(request) {
  const contentType = request.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().startsWith('application/json')) return null;
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isSafeInteger(contentLength) || contentLength > MAX_JSON_BYTES) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      received += next.value.byteLength;
      if (received > MAX_JSON_BYTES) { await reader.cancel(); return null; }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const text = new TextDecoder().decode(bytes);
  try { const parsed = JSON.parse(text); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; }
}

function sessionCookie(token, origin, name = 'timetag_auth_session', maxAge = 86400) {
  const secure = new URL(origin).protocol === 'https:' ? '; Secure' : '';
  // Cookies are host-scoped by the browser, not port-scoped. The configured origin and request checks above prevent this handler from accepting another port.
  return `${name}=${encodeURIComponent(token)}; Path=/api/account; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function normalizedOptionalText(value, maximum) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return Array.from(text).length <= maximum ? text || undefined : null;
}

function profilePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !['displayName', 'nickname', 'firstName', 'lastName', 'avatar'].includes(key))) return null;
  if (typeof value.displayName !== 'string') return null;
  const displayName = value.displayName.trim();
  if (!displayName || Array.from(displayName).length > 80) return null;
  const nickname = normalizedOptionalText(value.nickname, 32);
  const firstName = normalizedOptionalText(value.firstName, 80);
  const lastName = normalizedOptionalText(value.lastName, 80);
  if (nickname === null || firstName === null || lastName === null) return null;
  if (value.avatar === undefined) return { displayName, ...(nickname === undefined ? {} : { nickname }), ...(firstName === undefined ? {} : { firstName }), ...(lastName === undefined ? {} : { lastName }) };
  if (!value.avatar || typeof value.avatar !== 'object' || Array.isArray(value.avatar)) return null;
  const avatarKeys = Object.keys(value.avatar);
  let avatar;
  if (value.avatar.kind === 'initials' && avatarKeys.length === 1) avatar = { kind: 'initials' };
  else if (value.avatar.kind === 'preset' && avatarKeys.length === 2 && typeof value.avatar.id === 'string' && ['sun', 'moon', 'leaf', 'star'].includes(value.avatar.id)) avatar = { kind: 'preset', id: value.avatar.id };
  else return null;
  return { displayName, ...(nickname === undefined ? {} : { nickname }), ...(firstName === undefined ? {} : { firstName }), ...(lastName === undefined ? {} : { lastName }), avatar };
}

// Firebase custom UIDs are opaque provider identifiers (for example
// `customer:42`), so this is only a bounded transport precondition. The
// service must still compare it exactly with the authenticated account.
function validAccountId(value) { return typeof value === 'string' && value.length > 0 && value.length <= 128; }
function validRevision(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value); }

/**
 * The App Router adapter forwards the original Request unchanged. This module
 * intentionally does not create routes, expose the local outbox, or log data.
 */
async function handleAccountRequest(request, { service: injectedService } = {}) {
  try {
    const service = injectedService ?? defaultService();
    const pathname = new URL(request.url).pathname;
    const action = pathname.replace(/^.*\/api\/account/, '') || '/';
    const mutation = request.method === 'POST';
    requireLocalSameOrigin(request, service, mutation);
    const firebaseManaged = service.provider === 'firebase-dev' || service.provider === 'firebase-production';
    const sessionName = service.sessionCookieName ?? 'timetag_auth_session';

    if (request.method === 'POST' && action === '/register') {
      const result = await service.register(await body(request) ?? {});
      if (firebaseManaged) {
        if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
        if (result.state === 'duplicate') return json(202, { state: 'accepted' });
        if (!result.token) return json(503, { error: 'auth-unavailable' });
        return json(201, { state: result.state }, { 'set-cookie': sessionCookie(result.token, service.origin, sessionName, 3600) });
      }
      return result.state === 'invalid-request' ? json(400, { error: 'invalid-request' }) : json(202, result);
    }
    if (request.method === 'POST' && action === '/verification/request') {
      if (!firebaseManaged) return json(202, service.requestVerification(await body(request) ?? {}));
      const payload = await body(request) ?? {};
      const result = await service.requestVerification(readCookie(request, sessionName), payload.expectedAccountId);
      // Do not let a delayed invalid-session response delete a newer session
      // cookie that a different request has already established. The provider
      // token is still removed by the service and later login converges the
      // browser cookie normally.
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'quota') return json(429, { error: 'rate-limited' });
      if (result.state === 'verification-unavailable') return json(503, { error: 'auth-unavailable' });
      return json(202, { state: 'accepted' });
    }
    if (request.method === 'POST' && action === '/verify') {
      if (firebaseManaged) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
      const payload = await body(request) ?? {};
      const current = service.current(readCookie(request, 'timetag_auth_session'));
      // A session for another account must never redeem a link for this one.
      const result = current.account && current.account.email !== String(payload.email ?? '').trim().toLowerCase()
        ? { state: 'verification-unavailable' }
        : service.verify(payload);
      return result.state === 'verified' ? json(200, result) : json(400, result);
    }
    if (request.method === 'POST' && action === '/login') {
      const result = await service.login(await body(request) ?? {});
      return result.state === 'authenticated'
        ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store', 'set-cookie': sessionCookie(result.token, service.origin, sessionName, firebaseManaged ? 3600 : 86400) } })
        : json(401, { error: 'invalid-credentials' });
    }
    if (request.method === 'POST' && action === '/password/reset') {
      if (!firebaseManaged) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
      const result = await service.requestPasswordReset(await body(request) ?? {});
      if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
      if (result.state === 'quota') return json(429, { error: 'rate-limited' });
      if (result.state === 'unavailable') return json(503, { error: 'auth-unavailable' });
      return json(202, { state: 'accepted' });
    }
    if (request.method === 'POST' && action === '/profile') {
      const expectedRevision = request.headers.get('if-match');
      if (expectedRevision === null || expectedRevision === '') return json(428, { error: 'precondition-required' });
      const payload = await body(request);
      const profile = payload && profilePayload(payload.profile);
      if (!payload || Object.keys(payload).some((key) => !['expectedAccountId', 'profile'].includes(key)) || !validAccountId(payload.expectedAccountId) || !validRevision(expectedRevision) || !profile) return json(412, { error: 'precondition-failed' });
      const result = await service.updateProfile(readCookie(request, sessionName), payload.expectedAccountId, expectedRevision, profile);
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'precondition-failed') return json(412, { error: 'precondition-failed' });
      if (result.state === 'conflict') return json(409, { error: 'profile-conflict', profile: result.profile });
      if (result.state !== 'updated') return json(503, { error: 'auth-unavailable' });
      return json(200, { account: result.account, profile: result.profile });
    }
    if (request.method === 'POST' && action === '/logout') {
      const payload = await body(request);
      if (!payload || Object.keys(payload).some((key) => key !== 'expectedAccountId') || !validAccountId(payload.expectedAccountId)) return json(412, { error: 'precondition-failed' });
      const result = await service.logout(readCookie(request, sessionName), payload.expectedAccountId);
      if (result.state === 'unauthenticated') return json(401, { error: 'unauthenticated' });
      if (result.state === 'precondition-failed') return json(412, { error: 'precondition-failed' });
      if (result.state !== 'logged-out') return json(503, { error: 'auth-unavailable' });
      // Do not clear the cookie: fixed-name Firebase cookies may now name a
      // newer session, and local cookies need no browser mutation after revoke.
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    if (request.method === 'GET' && action === '/current') {
      const negotiated = request.headers.get('x-timetag-session-contract') === '1';
      const session = readCookie(request, sessionName);
      const result = await service.current(session);
      const { clearSession, ...response } = result;
      // Existing local/firebase-dev clients retain their byte-for-byte current response until they explicitly negotiate the additive contract.
      if (negotiated && !response.capabilities?.sessionProof) {
        response.capabilities = { ...(response.capabilities ?? { passwordReset: firebaseManaged }), sessionProof: firebaseManaged ? 'firebase-dev-v1' : 'local-v1', sync: response.account?.emailVerified === true };
      }
      // Firebase's fixed cookie name means an old response cannot safely
      // delete it: the browser might already hold a newer opaque session.
      // This marker is intentionally derived from the opaque cookie with a
      // distinct domain label. It lets a negotiated client discard a delayed
      // response for a replaced same-account session without exposing either
      // the cookie or its server lookup digest.
      const headers = negotiated && response.account && isOpaqueSession(session)
        ? { 'x-timetag-session-generation': sessionGeneration(session) }
        : {};
      return json(200, response, headers);
    }
    return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
  } catch (error) {
    if (error instanceof RequestRejectedError) return json(403, { error: 'forbidden' });
    if (error instanceof AuthUnavailableError) return json(503, { error: 'auth-unavailable' });
    return json(503, { error: 'auth-unavailable' });
  }
}

module.exports = { handleAccountRequest, closeCachedAuthService, requireCurrentAccount, requireVerifiedAccount, RequestRejectedError, UnauthenticatedError };
