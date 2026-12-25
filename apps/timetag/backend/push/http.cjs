const { createPushService } = require('./service.cjs');
const { requireCurrentAccount, RequestRejectedError, UnauthenticatedError } = require('../auth/http.cjs');

const MAX_JSON_BYTES = 8 * 1024;
const PREFIX = '/api/account/push';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(status, value, headers = {}) {
  return new Response(value === null ? null : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function methodNotAllowed(allow) { return json(405, { error: 'method-not-allowed' }, { allow }); }

async function readJson(request) {
  const contentType = request.headers.get('content-type');
  const declared = request.headers.get('content-length');
  if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return null;
  if (declared !== null && (!Number.isSafeInteger(Number(declared)) || Number(declared) < 0 || Number(declared) > MAX_JSON_BYTES)) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_JSON_BYTES) return null;
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function idempotencyKey(request) {
  const value = request.headers.get('idempotency-key');
  return typeof value === 'string' && /^[A-Za-z0-9:._-]{1,200}$/.test(value) ? value : null;
}

function parsePath(request) {
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith(PREFIX)) return null;
  return pathname.slice(PREFIX.length).split('/').filter(Boolean);
}

function isHealthy(service) { return typeof service.health !== 'function' || service.health().healthy === true; }

function environmentService() {
  return createPushService({
    dataDir: process.env.TIMETAG_PUSH_DATA_DIR,
    vapid: { subject: process.env.TIMETAG_PUSH_VAPID_SUBJECT, publicKey: process.env.TIMETAG_PUSH_VAPID_PUBLIC_KEY, privateKey: process.env.TIMETAG_PUSH_VAPID_PRIVATE_KEY },
  });
}

function only(value, keys) { return value && Object.keys(value).every((key) => keys.has(key)); }

function validCommandShape(value) {
  const allowed = new Set(['installationId', 'operation', 'reminderId', 'taskId', 'expectedVersion', 'intentSequence', 'scheduleId', 'occurrenceId', 'schedule']);
  return only(value, allowed) && UUID.test(value.installationId ?? '');
}

function validFallbackShape(value) {
  return only(value, new Set(['installationId', 'reminderId', 'occurredAt']))
    && UUID.test(value.installationId ?? '') && typeof value.reminderId === 'string' && typeof value.occurredAt === 'string';
}

function requestIsBoundToAccount(request, accountId) {
  return request.headers.get('x-timetag-account') === encodeURIComponent(accountId);
}

function createPushHttpHandler({ service, requireCurrentAccount: account = requireCurrentAccount }) {
  return async function handleRequest(request) {
    try {
      const path = parsePath(request);
      if (!path) return json(404, { error: 'not-found' });
      const current = await account(request, { mutation: request.method !== 'GET' });
      if (!current?.accountId) return json(401, { error: 'unauthenticated' });
      const [area, target, trailing] = path;

      if (area === 'config' && !target) {
        if (request.method !== 'GET') return methodNotAllowed('GET');
        return isHealthy(service) ? json(200, service.getConfig()) : json(503, { error: 'push-unavailable' });
      }

      if (area === 'subscriptions' || area === 'focus') {
        if (!target || trailing || !UUID.test(target)) return json(400, { error: 'invalid-installation-id' });
        if (area === 'subscriptions') {
          if (request.method === 'GET') return json(200, service.getSubscription(current.accountId, target));
          if (request.method !== 'PUT' && request.method !== 'DELETE') return methodNotAllowed('GET, PUT, DELETE');
          if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
          const key = idempotencyKey(request);
          if (!key) return json(400, { error: 'invalid-idempotency-key' });
          if (request.method === 'DELETE') { const result = service.deleteSubscription(current.accountId, target, key); return json(result.status, result.body); }
          if (!isHealthy(service)) return json(503, { error: 'push-unavailable' });
          const body = await readJson(request);
          if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'consent') || !Object.hasOwn(body, 'subscription')) return json(400, { error: 'invalid-request' });
          const result = service.putSubscription(current.accountId, target, body, key);
          return json(result.status, result.body);
        }
        if (request.method !== 'PUT') return methodNotAllowed('PUT');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const key = idempotencyKey(request);
        if (!key) return json(400, { error: 'invalid-idempotency-key' });
        const body = await readJson(request);
        if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'quietUntil') || (body.quietUntil !== null && typeof body.quietUntil !== 'string')) return json(400, { error: 'invalid-request' });
        const result = service.putFocus(current.accountId, target, body.quietUntil, key);
        return json(result.status, result.body);
      }

      if (area === 'reminders' && target === 'commands' && !trailing) {
        if (request.method !== 'POST') return methodNotAllowed('POST');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const key = idempotencyKey(request);
        if (!key) return json(400, { error: 'invalid-idempotency-key' });
        const body = await readJson(request);
        if (!validCommandShape(body)) return json(400, { error: 'invalid-command' });
        const result = service.executeReminderCommand(current.accountId, body, key);
        return json(result.status, result.body);
      }
      if (area === 'reminders' && target === 'fallback' && !trailing) {
        if (request.method !== 'POST') return methodNotAllowed('POST');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const body = await readJson(request);
        if (!validFallbackShape(body)) return json(400, { error: 'invalid-fallback' });
        const result = service.fallbackForLocalDelivery(current.accountId, body);
        return json(result.status, result.body);
      }
      return json(404, { error: 'not-found' });
    } catch (error) {
      if (error instanceof UnauthenticatedError) return json(401, { error: 'unauthenticated' });
      if (error instanceof RequestRejectedError) return json(403, { error: 'forbidden' });
      return json(503, { error: 'push-unavailable' });
    }
  };
}

let cachedHandler;
async function handlePushRequest(request) {
  try {
    if (!cachedHandler) cachedHandler = createPushHttpHandler({ service: environmentService() });
    return cachedHandler(request);
  } catch {
    return json(503, { error: 'push-unavailable' });
  }
}

module.exports = { createPushHttpHandler, handlePushRequest };
