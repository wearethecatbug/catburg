const { setTimeout: delay } = require('node:timers/promises');
const {
  requireCurrentAccount, requireVerifiedAccount, requireSubscriptionWriteGuard, subscriptionAdmissionEnabled,
  pushRuntimeAllowed, RequestRejectedError, UnauthenticatedError,
} = require('../auth/http.cjs');
const { AdmissionUnavailableError } = require('../auth/admission.cjs');
const { createPushRuntimeFromEnvironment } = require('./runtime.cjs');
const { WITHDRAWAL_RECEIPT_PENDING } = require('./service.cjs');

const MAX_JSON_BYTES = 8 * 1024;
const PREFIX = '/api/account/push';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WITHDRAWAL_RECEIPT_WAIT_MS = 2_500;
const WITHDRAWAL_RECEIPT_POLL_MS = 50;

function json(status, value, headers = {}) {
  return new Response(value === null ? null : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function methodNotAllowed(allow) { return json(405, { error: 'method-not-allowed' }, { allow }); }

async function waitForWithdrawalReceipt(attempt, signal) {
  let result = await attempt();
  const deadline = performance.now() + WITHDRAWAL_RECEIPT_WAIT_MS;
  while (result === WITHDRAWAL_RECEIPT_PENDING && !signal.aborted) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    // Each attempt has released its transaction before waiting for the owner.
    try {
      await delay(Math.min(remaining, WITHDRAWAL_RECEIPT_POLL_MS), undefined, { signal });
    } catch (error) {
      if (error.name === 'AbortError' && signal.aborted) break;
      throw error;
    }
    if (signal.aborted || performance.now() >= deadline) break;
    result = await attempt();
  }
  return result === WITHDRAWAL_RECEIPT_PENDING
    ? { status: 409, body: { error: 'invalid-push-permit' } }
    : result;
}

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

async function isHealthy(service) { return typeof service.health !== 'function' || (await service.health()).healthy === true; }

function only(value, keys) { return value && Object.keys(value).every((key) => keys.has(key)); }

function validCommandShape(value) {
  const allowed = new Set(['installationId', 'operation', 'reminderId', 'taskId', 'taskRevision', 'expectedVersion', 'intentSequence', 'scheduleId', 'occurrenceId', 'schedule']);
  return only(value, allowed) && UUID.test(value.installationId ?? '')
    && (value.taskRevision === undefined || (Number.isSafeInteger(value.taskRevision) && value.taskRevision > 0));
}

function validFallbackShape(value) {
  return only(value, new Set(['installationId', 'reminderId', 'occurredAt']))
    && UUID.test(value.installationId ?? '') && typeof value.reminderId === 'string' && typeof value.occurredAt === 'string';
}

function pendingTaskProof(headers) {
  const encodedTask = headers.get('x-timetag-pending-task');
  const revision = headers.get('x-timetag-task-revision');
  if (encodedTask === null && revision === null) return undefined;
  if (encodedTask === null || revision === null || !/^[1-9][0-9]{0,15}$/.test(revision)) return null;
  const taskRevision = Number(revision);
  if (!Number.isSafeInteger(taskRevision)) return null;
  try {
    const taskId = decodeURIComponent(encodedTask);
    return /^[A-Za-z0-9:._-]{1,160}$/.test(taskId) && encodeURIComponent(taskId) === encodedTask
      ? { taskId, taskRevision }
      : null;
  } catch { return null; }
}

function requestIsBoundToAccount(request, accountId) {
  return request.headers.get('x-timetag-account') === encodeURIComponent(accountId);
}

function createPushHttpHandler({ service, requireCurrentAccount: account = requireCurrentAccount, requireAdmission = false }) {
  return async function handleRequest(request) {
    try {
      const path = parsePath(request);
      if (!path) return json(404, { error: 'not-found' });
      const [area, target, trailing] = path;
      const guardedSubscription = area === 'subscriptions' && (request.method === 'PUT' || request.method === 'DELETE') &&
        (requireAdmission || subscriptionAdmissionEnabled());
      const accountOptions = { mutation: request.method !== 'GET' };
      if (guardedSubscription) accountOptions.subscriptionWrite = true;
      const current = await account(request, accountOptions);
      if (!current?.accountId) return json(401, { error: 'unauthenticated' });

      if (area === 'config' && !target) {
        if (request.method !== 'GET') return methodNotAllowed('GET');
        return await isHealthy(service) ? json(200, await service.getConfig()) : json(503, { error: 'push-unavailable' });
      }

      if (area === 'subscriptions' || area === 'focus') {
        if (!target || trailing || !UUID.test(target)) return json(400, { error: 'invalid-installation-id' });
        if (area === 'subscriptions') {
          if (request.method === 'GET') {
            if (request.headers.has('x-timetag-account') && !requestIsBoundToAccount(request, current.accountId)) {
              return json(403, { error: 'account-mismatch' });
            }
            return json(200, await service.getSubscription(current.accountId, target));
          }
          if (request.method !== 'PUT' && request.method !== 'DELETE') return methodNotAllowed('GET, PUT, DELETE');
          if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
          const key = idempotencyKey(request);
          if (!key) return json(400, { error: 'invalid-idempotency-key' });
          const guard = guardedSubscription ? [requireSubscriptionWriteGuard(current)] : [];
          if (request.method === 'DELETE') {
            const pendingCreate = request.headers.get('x-timetag-pending-create');
            if (pendingCreate !== null && pendingCreate !== '1') return json(400, { error: 'invalid-pending-create' });
            const result = await waitForWithdrawalReceipt(
              () => service.deleteSubscription(current.accountId, target, key, pendingCreate === '1', ...guard), request.signal,
            );
            return json(result.status, result.body);
          }
          if (!await isHealthy(service)) return json(503, { error: 'push-unavailable' });
          const ifMatch = request.headers.get('if-match');
          let expectedVersion;
          if (ifMatch !== null) {
            const version = /^"([1-9][0-9]*)"$/.exec(ifMatch);
            expectedVersion = Number(version?.[1]);
            if (!Number.isSafeInteger(expectedVersion)) return json(400, { error: 'invalid-subscription-version' });
          }
          const body = await readJson(request);
          if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'consent') || !Object.hasOwn(body, 'subscription')) return json(400, { error: 'invalid-request' });
          const result = await service.putSubscription(current.accountId, target, body, key, expectedVersion, ...guard);
          return json(result.status, result.body);
        }
        if (request.method !== 'PUT') return methodNotAllowed('PUT');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const key = idempotencyKey(request);
        if (!key) return json(400, { error: 'invalid-idempotency-key' });
        const body = await readJson(request);
        if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'quietUntil') || (body.quietUntil !== null && typeof body.quietUntil !== 'string')) return json(400, { error: 'invalid-request' });
        const result = await service.putFocus(current.accountId, target, body.quietUntil, key);
        return json(result.status, result.body);
      }

      if (area === 'reminders' && target === 'commands' && !trailing) {
        if (request.method !== 'POST') return methodNotAllowed('POST');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const key = idempotencyKey(request);
        if (!key) return json(400, { error: 'invalid-idempotency-key' });
        const body = await readJson(request);
        if (!validCommandShape(body)) return json(400, { error: 'invalid-command' });
        const result = await service.executeReminderCommand(current.accountId, body, key);
        return json(result.status, result.body);
      }
      if (area === 'reminders' && target === 'fallback' && !trailing) {
        if (request.method !== 'POST') return methodNotAllowed('POST');
        if (!requestIsBoundToAccount(request, current.accountId)) return json(403, { error: 'account-mismatch' });
        const body = await readJson(request);
        if (!validFallbackShape(body)) return json(400, { error: 'invalid-fallback' });
        const taskProof = pendingTaskProof(request.headers);
        if (taskProof === null) return json(400, { error: 'invalid-fallback' });
        const result = await service.fallbackForLocalDelivery(current.accountId, body, taskProof);
        return json(result.status, result.body);
      }
      return json(404, { error: 'not-found' });
    } catch (error) {
      if (error instanceof UnauthenticatedError) return json(401, { error: 'unauthenticated' });
      if (error instanceof RequestRejectedError) return json(403, { error: 'forbidden' });
      if (error instanceof AdmissionUnavailableError) return json(503, { error: 'admission-unavailable' });
      return json(503, { error: 'push-unavailable' });
    }
  };
}

let cachedHandler;
let cachedHandlerPromise;
let cachedRuntime;
async function handlePushRequest(request) {
  try {
    if (!pushRuntimeAllowed(request)) return json(503, { error: 'admission-unavailable' });
    if (!cachedHandlerPromise) cachedHandlerPromise = (async () => {
      const runtime = await createPushRuntimeFromEnvironment();
      cachedRuntime = runtime;
      cachedHandler = createPushHttpHandler({
        service: runtime.service,
        requireAdmission: true,
        requireCurrentAccount: runtime.database === 'postgres' ? requireVerifiedAccount : requireCurrentAccount,
      });
      return cachedHandler;
    })().catch(async (error) => {
      cachedHandlerPromise = undefined;
      const runtime = cachedRuntime;
      cachedRuntime = undefined;
      await runtime?.close().catch(() => {});
      throw error;
    });
    await cachedHandlerPromise;
    return cachedHandler(request);
  } catch {
    return json(503, { error: 'push-unavailable' });
  }
}

async function closeCachedPushRuntime() {
  const runtime = cachedRuntime;
  cachedRuntime = undefined;
  cachedHandler = undefined;
  cachedHandlerPromise = undefined;
  await runtime?.close();
}

module.exports = { createPushHttpHandler, handlePushRequest, closeCachedPushRuntime };
