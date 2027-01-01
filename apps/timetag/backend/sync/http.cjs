const { createSyncService } = require('./service.cjs');
const { createSyncError, validateVerifiedActor } = require('../../src/domain/sync-contract/index.cjs');
const { requireVerifiedAccount, RequestRejectedError, UnauthenticatedError } = require('../auth/http.cjs');
const MAX_JSON_BYTES = 512 * 1024;
function json(status, value, headers = {}) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } }); }
async function readJson(request) {
  const reader = request.body?.getReader();
  if (!reader) { const err = new Error('invalid-json'); err.code = 'INVALID_ENVELOPE'; throw err; }
  let size = 0;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON_BYTES) { await reader.cancel(); const err = new Error('too-large'); err.code = 'TOO_LARGE'; throw err; }
    chunks.push(value);
  }
  try { return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))); }
  catch { const err = new Error('invalid-json'); err.code = 'INVALID_ENVELOPE'; throw err; }
}
let defaultService;
let defaultMigration;
async function environmentService() {
  if (!process.env.TIMETAG_SYNC_DATABASE_URL?.trim()) { const err = new Error('sync database unavailable'); err.code = 'UNAVAILABLE'; throw err; }
  if (!defaultService) {
    const { Pool } = require('pg');
    defaultService = createSyncService({ pool: new Pool({ connectionString: process.env.TIMETAG_SYNC_DATABASE_URL }), requirePushSchema: true });
    defaultMigration = defaultService.migrate();
  }
  try { await defaultMigration; } catch (cause) { defaultService = undefined; defaultMigration = undefined; throw cause; }
  return defaultService;
}
async function handleSyncRequest(request, { service, requireVerifiedAccount: account = requireVerifiedAccount } = {}) {
  try {
    if (new URL(request.url).pathname !== '/api/account/sync') return json(404, { error: 'not-found' });
    if (request.method !== 'POST') return json(405, { error: 'method-not-allowed' }, { allow: 'POST' });
    const actor = await account(request, { mutation: true });
    if (!actor?.uid) return json(401, createSyncError('ACTOR_MISMATCH'));
    if (actor.verified !== true) return json(403, createSyncError('ACTOR_MISMATCH'));
    if (request.headers.get('x-timetag-account') !== encodeURIComponent(actor.uid)) return json(403, createSyncError('ACTOR_MISMATCH'));
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return json(400, createSyncError('INVALID_ENVELOPE'));
    const envelope = await readJson(request);
    const includeTaskOrder = request.headers.get('x-timetag-task-order') === '1';
    // Fail actor/envelope binding before any default database initialization.
    validateVerifiedActor(envelope, actor, { allowTaskOrder: includeTaskOrder });
    const resolvedService = service ?? await environmentService();
    const includeTaskLifetime = request.headers.get('x-timetag-task-lifetime') === '1';
    const result = await resolvedService.sync(actor, envelope, { includeTaskLifetime, ...(includeTaskOrder ? { includeTaskOrder } : {}) });
    return json(result.status, result.body);
  } catch (cause) {
    if (cause instanceof UnauthenticatedError) return json(401, createSyncError('ACTOR_MISMATCH'));
    if (cause instanceof RequestRejectedError) return json(403, createSyncError('ACTOR_MISMATCH'));
    if (cause.code === 'TOO_LARGE') return json(413, createSyncError('INVALID_ENVELOPE'));
    if (['INVALID_ENVELOPE', 'UNSUPPORTED_PROTOCOL', 'UNKNOWN_FIELD', 'INVALID_FIELD', 'DUPLICATE_OPERATION', 'ACTOR_MISMATCH', 'RESYNC_REQUIRED', 'CONFLICT', 'UNAVAILABLE'].includes(cause.code)) return json(cause.code === 'ACTOR_MISMATCH' ? 403 : (cause.code === 'RESYNC_REQUIRED' || cause.code === 'CONFLICT' ? 409 : cause.code === 'UNAVAILABLE' ? 503 : 400), createSyncError(cause.code));
    return json(503, createSyncError('UNAVAILABLE'));
  }
}
module.exports = { handleSyncRequest };
