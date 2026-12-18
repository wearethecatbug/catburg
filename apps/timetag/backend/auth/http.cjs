const { AuthUnavailableError, createAuthServiceFromEnvironment } = require('./service.cjs');
const { createFirebaseDevAuthServiceFromEnvironment } = require('./firebase-dev-service.cjs');

const MAX_JSON_BYTES = 8 * 1024;
let cachedService;
let cachedEnvironmentKey;

class RequestRejectedError extends Error {}

function json(status, value, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

function readCookie(request, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`).exec(request.headers.get('cookie') ?? '');
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function defaultService() {
  const key = `${process.env.TIMETAG_AUTH_PROVIDER ?? 'local'}\n${process.env.TIMETAG_AUTH_ORIGIN ?? ''}\n${process.env.TIMETAG_AUTH_DATA_DIR ?? ''}\n${process.env.TIMETAG_FIREBASE_PROJECT_ID ?? ''}\n${process.env.TIMETAG_FIREBASE_WEB_API_KEY ?? ''}\n${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? ''}`;
  if (!cachedService || cachedEnvironmentKey !== key) {
    cachedService?.close();
    const provider = process.env.TIMETAG_AUTH_PROVIDER ?? 'local';
    if (provider === 'firebase-dev') cachedService = createFirebaseDevAuthServiceFromEnvironment();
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

/**
 * The App Router adapter forwards the original Request unchanged. This module
 * intentionally does not create routes, expose the local outbox, or log data.
 */
async function handleAccountRequest(request) {
  try {
    const service = defaultService();
    const pathname = new URL(request.url).pathname;
    const action = pathname.replace(/^.*\/api\/account/, '') || '/';
    const mutation = request.method === 'POST';
    requireLocalSameOrigin(request, service, mutation);
    const firebaseDev = service.provider === 'firebase-dev';
    const sessionName = service.sessionCookieName ?? 'timetag_auth_session';

    if (request.method === 'POST' && action === '/register') {
      const result = await service.register(await body(request) ?? {});
      if (firebaseDev) {
        if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
        if (result.state === 'duplicate') return json(202, { state: 'accepted' });
        if (!result.token) return json(503, { error: 'auth-unavailable' });
        return json(201, { state: result.state }, { 'set-cookie': sessionCookie(result.token, service.origin, sessionName, 3600) });
      }
      return result.state === 'invalid-request' ? json(400, { error: 'invalid-request' }) : json(202, result);
    }
    if (request.method === 'POST' && action === '/verification/request') {
      if (!firebaseDev) return json(202, service.requestVerification(await body(request) ?? {}));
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
      if (firebaseDev) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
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
        ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store', 'set-cookie': sessionCookie(result.token, service.origin, sessionName, firebaseDev ? 3600 : 86400) } })
        : json(401, { error: 'invalid-credentials' });
    }
    if (request.method === 'POST' && action === '/password/reset') {
      if (!firebaseDev) return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
      const result = await service.requestPasswordReset(await body(request) ?? {});
      if (result.state === 'invalid-request') return json(400, { error: 'invalid-request' });
      if (result.state === 'quota') return json(429, { error: 'rate-limited' });
      if (result.state === 'unavailable') return json(503, { error: 'auth-unavailable' });
      return json(202, { state: 'accepted' });
    }
    if (request.method === 'GET' && action === '/current') {
      const result = await service.current(readCookie(request, sessionName));
      const { clearSession, ...response } = result;
      // Firebase's fixed cookie name means an old response cannot safely
      // delete it: the browser might already hold a newer opaque session.
      return json(200, response);
    }
    return json(405, { error: 'method-not-allowed' }, { allow: 'GET, POST' });
  } catch (error) {
    if (error instanceof RequestRejectedError) return json(403, { error: 'forbidden' });
    if (error instanceof AuthUnavailableError) return json(503, { error: 'auth-unavailable' });
    return json(503, { error: 'auth-unavailable' });
  }
}

module.exports = { handleAccountRequest, closeCachedAuthService };
