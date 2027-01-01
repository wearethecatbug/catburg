const crypto = require('crypto');
const {
  SYNC_POLICY,
  createSyncError,
  encodeSyncResponse,
  validateVerifiedActor,
} = require('../../src/domain/sync-contract/index.cjs');
const { pruneTerminalDeliveries } = require('../push/pg-delivery-retention.cjs');
const { migratePushSchema } = require('../push/pg-schema.cjs');
const { applyTaskChange, hasTable } = require('../push/pg-task-lifecycle.cjs');
const { migrateTaskOrder, processTaskOrder, applyOrderMembership, expireOrderPlacement } = require('./task-order.cjs');

const ENTITIES = new Set(['task', 'todo', 'workspace', 'reminder']);

function error(code) {
  const details = createSyncError(code);
  const result = new Error(details.code);
  Object.assign(result, details);
  return result;
}
function fingerprint(operation) {
  return crypto.createHash('sha256').update(JSON.stringify(operation)).digest('hex');
}
function batchFingerprint(request) { return crypto.createHash('sha256').update(JSON.stringify({ deviceId: request.deviceId, operations: request.operations })).digest('hex'); }
function cursor(uid, changeId, generation, bootstrapAfter = undefined) {
  return Buffer.from(JSON.stringify({ uid, changeId, generation, ...(bootstrapAfter === undefined ? {} : { bootstrapAfter }) })).toString('base64url');
}
function readCursor(value, uid) {
  if (value === null) return { changeId: 0, generation: null, bootstrap: true, bootstrapAfter: null };
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (parsed.uid !== uid || !Number.isSafeInteger(parsed.changeId) || parsed.changeId < 0 || !Number.isSafeInteger(parsed.generation) || parsed.generation < 0) throw new Error();
    if (parsed.bootstrapAfter !== undefined && parsed.bootstrapAfter !== null && (!parsed.bootstrapAfter || typeof parsed.bootstrapAfter.entity !== 'string' || typeof parsed.bootstrapAfter.entityId !== 'string')) throw new Error();
    return { changeId: parsed.changeId, generation: parsed.generation, bootstrap: parsed.bootstrapAfter !== undefined, bootstrapAfter: parsed.bootstrapAfter ?? null };
  } catch { throw error('CURSOR_INVALID'); }
}
function asChange(row) {
  const revision = Number(row.revision);
  if (row.deleted) return { entity: row.entity, entityId: row.entity_id, revision, deleted: true };
  const change = { entity: row.entity, entityId: row.entity_id, revision, deleted: false, payload: row.payload };
  const firstLiveRevision = Number(row.first_revision);
  if (row.entity === 'task' && Number.isSafeInteger(firstLiveRevision) && firstLiveRevision > 0 && firstLiveRevision <= revision) {
    change.firstLiveRevision = firstLiveRevision;
  }
  return change;
}

function createSyncService({ pool, now = () => Date.now(), requirePushSchema = false }) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('pool is required');
  async function migrate() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('timetag_sync_schema', 0))");
      await client.query(`CREATE TABLE IF NOT EXISTS timetag_sync_accounts (uid text PRIMARY KEY, created_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS timetag_sync_devices (uid text NOT NULL REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE, device_id text NOT NULL, created_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL, PRIMARY KEY (uid, device_id));
CREATE TABLE IF NOT EXISTS timetag_sync_objects (uid text NOT NULL REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE, entity text NOT NULL, entity_id text NOT NULL, revision bigint NOT NULL, deleted boolean NOT NULL, payload jsonb, updated_at timestamptz NOT NULL, PRIMARY KEY (uid, entity, entity_id), CHECK ((deleted AND payload IS NULL) OR (NOT deleted AND payload IS NOT NULL)));
CREATE TABLE IF NOT EXISTS timetag_sync_changes (change_id bigserial PRIMARY KEY, uid text NOT NULL REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE, entity text NOT NULL, entity_id text NOT NULL, revision bigint NOT NULL, deleted boolean NOT NULL, payload jsonb, created_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS timetag_sync_changes_uid_change ON timetag_sync_changes(uid, change_id);
CREATE TABLE IF NOT EXISTS timetag_sync_retention (uid text PRIMARY KEY REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE, purged_through bigint NOT NULL);
CREATE TABLE IF NOT EXISTS timetag_sync_receipts (uid text NOT NULL, device_id text NOT NULL, operation_id text NOT NULL, fingerprint text NOT NULL, entity_id text NOT NULL, revision bigint NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (uid, device_id, operation_id));
CREATE TABLE IF NOT EXISTS timetag_sync_transfers (uid text NOT NULL, transfer_id text NOT NULL, batch_fingerprint text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (uid, transfer_id));
ALTER TABLE timetag_sync_retention ADD COLUMN IF NOT EXISTS purged_before timestamptz;
ALTER TABLE timetag_sync_retention ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 0;`);
      await migrateTaskOrder(client);
      if (requirePushSchema) await migratePushSchema(client);
      await client.query('COMMIT');
    } catch (cause) { await client.query('ROLLBACK').catch(() => {}); throw cause; } finally { client.release(); }
  }
  async function purge() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cutoff = new Date(now() - SYNC_POLICY.historyDays * 86400000);
      const locked = await client.query(`SELECT uid FROM timetag_sync_changes WHERE created_at < $1
        UNION SELECT uid FROM timetag_sync_objects WHERE deleted=true AND updated_at < $1
        UNION SELECT uid FROM timetag_sync_task_order_receipts WHERE created_at < $1
        UNION SELECT uid FROM timetag_sync_task_order_stages WHERE created_at < $1`, [cutoff]);
      for (const uid of locked.rows.map((row) => row.uid).sort()) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [uid]);
      const removed = await client.query('DELETE FROM timetag_sync_changes WHERE created_at < $1 RETURNING uid, change_id', [cutoff]);
      const watermark = new Map();
      for (const row of removed.rows) watermark.set(row.uid, Math.max(watermark.get(row.uid) ?? 0, Number(row.change_id)));
      for (const [uid, changeId] of watermark) await client.query('INSERT INTO timetag_sync_retention(uid,purged_through,purged_before,generation) VALUES($1,$2,$3,1) ON CONFLICT(uid) DO UPDATE SET purged_through=GREATEST(timetag_sync_retention.purged_through, EXCLUDED.purged_through), purged_before=EXCLUDED.purged_before, generation=timetag_sync_retention.generation+1', [uid, changeId, cutoff]);
      const tombstones = await client.query('DELETE FROM timetag_sync_objects WHERE deleted = true AND updated_at < $1 RETURNING uid,entity,entity_id', [cutoff]);
      await expireOrderPlacement(client, tombstones.rows.filter(({ entity }) => entity === 'task'));
      await client.query('DELETE FROM timetag_sync_receipts WHERE created_at < $1', [cutoff]);
      await client.query('DELETE FROM timetag_sync_transfers WHERE created_at < $1', [cutoff]);
      await client.query('DELETE FROM timetag_sync_task_order_receipts WHERE created_at < $1', [cutoff]);
      await client.query('DELETE FROM timetag_sync_task_order_stages WHERE created_at < $1', [cutoff]);
      await client.query('COMMIT');
      return { changes: removed.rowCount, tombstones: tombstones.rowCount };
    } catch (cause) { await client.query('ROLLBACK'); throw cause; } finally { client.release(); }
  }
  async function sync(actor, envelope, { includeTaskLifetime = false, includeTaskOrder = false } = {}) {
    const orderOptions = { allowTaskOrder: includeTaskOrder === true };
    let request;
    try { request = validateVerifiedActor(envelope, actor, orderOptions); }
    catch (cause) {
      const code = cause?.code ?? 'INVALID_ENVELOPE';
      return { status: code === 'ACTOR_MISMATCH' ? 403 : (code === 'CURSOR_INVALID' || code === 'RESYNC_REQUIRED' || code === 'CONFLICT' ? 409 : 400), body: createSyncError(code) };
    }
    // Reject repeated wire entity keys so a later conflict cannot describe a
    // provisional mutation that this transaction rolls back.
    const objectKeys = new Set();
    for (const operation of request.operations) {
      const key = `${operation.entity}\u0000${operation.entityId}`;
      if (objectKeys.has(key)) return { status: 409, body: createSyncError('CONFLICT') };
      objectKeys.add(key);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Account-level lock keeps cursor order and concurrent cross-device creates deterministic.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [actor.uid]);
      const at = new Date(now());
      await client.query('INSERT INTO timetag_sync_accounts(uid, created_at) VALUES($1,$2) ON CONFLICT DO NOTHING', [actor.uid, at]);
      await client.query('INSERT INTO timetag_sync_devices(uid,device_id,created_at,last_seen_at) VALUES($1,$2,$3,$3) ON CONFLICT(uid,device_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at', [actor.uid, request.deviceId, at]);
      const after = readCursor(request.cursor, actor.uid);
      const retention = await client.query('SELECT purged_through,purged_before,generation FROM timetag_sync_retention WHERE uid=$1', [actor.uid]);
      const generation = retention.rowCount ? Number(retention.rows[0].generation) : 0;
      if (request.cursor !== null && after.generation !== generation) throw error('RESYNC_REQUIRED');
      if (request.cursor !== null && retention.rowCount && after.changeId < Number(retention.rows[0].purged_through)) throw error('RESYNC_REQUIRED');
      const currentHighWater = Number((await client.query('SELECT COALESCE(max(change_id),0)::text AS id FROM timetag_sync_changes WHERE uid=$1', [actor.uid])).rows[0].id);
      const issuedHighWater = Math.max(currentHighWater, retention.rowCount ? Number(retention.rows[0].purged_through) : 0);
      if (request.cursor !== null && after.changeId > issuedHighWater) throw error('CURSOR_INVALID');
      if (request.transferId) {
        const transfer = await client.query('SELECT batch_fingerprint FROM timetag_sync_transfers WHERE uid=$1 AND transfer_id=$2', [actor.uid, request.transferId]);
        if (transfer.rowCount) {
          if (transfer.rows[0].batch_fingerprint !== batchFingerprint(request)) throw error('CONFLICT');
          for (const operation of request.operations) {
            const prior = await client.query('SELECT fingerprint FROM timetag_sync_receipts WHERE uid=$1 AND device_id=$2 AND operation_id=$3', [actor.uid, request.deviceId, operation.operationId]);
            if (!prior.rowCount || prior.rows[0].fingerprint !== fingerprint(operation)) throw error('CONFLICT');
          }
        } else await client.query('INSERT INTO timetag_sync_transfers(uid,transfer_id,batch_fingerprint,created_at) VALUES($1,$2,$3,$4)', [actor.uid, request.transferId, batchFingerprint(request), at]);
      }
      const acknowledgements = [], conflicts = [], rejected = [];
      const taskMembership = new Map();
      const sharesPushSchema = request.operations.some((operation) => operation.entity === 'task') &&
        (requirePushSchema || await hasTable(client, 'timetag_push_reminders'));
      let cancelledPushDeliveries = false;
      for (const operation of request.operations) {
        if (!ENTITIES.has(operation.entity)) throw error('INVALID_FIELD');
        const digest = fingerprint(operation);
        const prior = await client.query('SELECT * FROM timetag_sync_receipts WHERE uid=$1 AND device_id=$2 AND operation_id=$3', [actor.uid, request.deviceId, operation.operationId]);
        if (prior.rowCount) {
          const receipt = prior.rows[0];
          if (receipt.fingerprint !== digest) throw error('CONFLICT');
          acknowledgements.push({ operationId: operation.operationId, entityId: receipt.entity_id, revision: Number(receipt.revision) });
          continue;
        }
        // A receipt remains the idempotent authority even after history has
        // been purged.  An unreceipted null-base write at or before that purge
        // boundary is stale, whether or not the object still exists.
        if (operation.baseRevision === null && retention.rowCount && retention.rows[0].purged_before && new Date(operation.occurredAt) <= new Date(retention.rows[0].purged_before)) throw error('RESYNC_REQUIRED');
        const current = await client.query('SELECT * FROM timetag_sync_objects WHERE uid=$1 AND entity=$2 AND entity_id=$3 FOR UPDATE', [actor.uid, operation.entity, operation.entityId]);
        const row = current.rows[0];
        const stale = operation.kind === 'upsert'
          ? (operation.baseRevision === null ? !!row : !row || Number(row.revision) !== operation.baseRevision)
          : !row || Number(row.revision) !== operation.baseRevision;
        if (stale) {
          if (row) {
            const serverRecord = asChange(row);
            conflicts.push({ operationId: operation.operationId, entityId: operation.entityId, baseRevision: operation.baseRevision, serverRecord });
          } else {
            rejected.push({ operationId: operation.operationId, ...createSyncError('CONFLICT') });
          }
          continue;
        }
        const revisionFloor = retention.rowCount ? Number(retention.rows[0].purged_through) + 1 : 1;
        const revision = row ? Number(row.revision) + 1 : revisionFloor;
        const deleted = operation.kind === 'delete';
        const payload = deleted ? null : operation.payload;
        await client.query('INSERT INTO timetag_sync_objects(uid,entity,entity_id,revision,deleted,payload,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(uid,entity,entity_id) DO UPDATE SET revision=EXCLUDED.revision,deleted=EXCLUDED.deleted,payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at', [actor.uid,operation.entity,operation.entityId,revision,deleted,payload,at]);
        if (sharesPushSchema && operation.entity === 'task') {
          const cancelled = await applyTaskChange(client, actor.uid, operation.entityId, row, revision, deleted);
          cancelledPushDeliveries = cancelledPushDeliveries || cancelled;
        }
        if (operation.entity === 'task' && Boolean(row && !row.deleted) !== !deleted) {
          // Legacy wire IDs can resolve to one stored task, whose paired flips cancel.
          const id = row?.entity_id ?? operation.entityId;
          if (!taskMembership.delete(id)) taskMembership.set(id, { id, live: !deleted });
        }
        await client.query('INSERT INTO timetag_sync_changes(uid,entity,entity_id,revision,deleted,payload,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [actor.uid,operation.entity,operation.entityId,revision,deleted,payload,at]);
        await client.query('INSERT INTO timetag_sync_receipts(uid,device_id,operation_id,fingerprint,entity_id,revision,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [actor.uid,request.deviceId,operation.operationId,digest,operation.entityId,revision,at]);
        acknowledgements.push({ operationId: operation.operationId, entityId: operation.entityId, revision });
      }
      if (conflicts.length || rejected.length) {
        const body = encodeSyncResponse({ protocolVersion: 1, requestId: request.requestId, expectedUid: actor.uid, deviceId: request.deviceId, cursor: cursor(actor.uid, after.changeId, generation), changes: [], acknowledgements: [], conflicts, rejected });
        await client.query('ROLLBACK');
        return { status: 409, body };
      }
      if (cancelledPushDeliveries) await pruneTerminalDeliveries(client, actor.uid, at);
      // Legacy clients also update order membership in the same task transaction.
      if (taskMembership.size) await applyOrderMembership(client, actor.uid, [...taskMembership.values()], error);
      const taskOrder = includeTaskOrder === true
        ? await processTaskOrder(client, actor.uid, request.deviceId, at, request.taskOrder, error)
        : undefined;
      let pulled, next;
      if (after.bootstrap) {
        // The first snapshot page must fence its own mutations. Later pages
        // retain that immutable high-water so concurrent writes are replayed
        // after the snapshot rather than skipped between pages.
        const firstBootstrapPage = after.bootstrapAfter === null;
        const responseHighWater = firstBootstrapPage
          ? Number((await client.query('SELECT COALESCE(max(change_id),0)::text AS id FROM timetag_sync_changes WHERE uid=$1', [actor.uid])).rows[0].id)
          : after.changeId;
        const base = Math.max(responseHighWater, retention.rowCount ? Number(retention.rows[0].purged_through) : 0);
        const key = after.bootstrapAfter;
        const readTaskLifetime = includeTaskLifetime === true && await hasTable(client, 'timetag_push_live_tasks');
        pulled = await client.query(`SELECT 0::bigint AS change_id,o.entity,o.entity_id,o.revision,o.deleted,o.payload${readTaskLifetime ? ',p.first_revision::text AS first_revision' : ''}
          FROM timetag_sync_objects AS o
          ${readTaskLifetime ? `LEFT JOIN timetag_push_live_tasks AS p
            ON p.uid=o.uid AND p.task_id=o.entity_id AND o.entity='task' AND o.deleted=false` : ''}
          WHERE o.uid=$1 AND ($2::text IS NULL OR (o.entity,o.entity_id) > ($2,$3))
          ORDER BY o.entity,o.entity_id LIMIT 1000`, [actor.uid, key?.entity ?? null, key?.entityId ?? null]);
        const tail = pulled.rows.at(-1);
        next = cursor(actor.uid, base, generation, pulled.rowCount === 1000 ? { entity: tail.entity, entityId: tail.entity_id } : undefined);
      } else {
        pulled = await client.query('SELECT change_id,entity,entity_id,revision,deleted,payload FROM timetag_sync_changes WHERE uid=$1 AND change_id>$2 ORDER BY change_id LIMIT 1000', [actor.uid, after.changeId]);
        next = cursor(actor.uid, Number(pulled.rows.at(-1)?.change_id ?? after.changeId), generation);
      }
      const body = encodeSyncResponse({ protocolVersion: 1, requestId: request.requestId, expectedUid: actor.uid, deviceId: request.deviceId, cursor: next, changes: pulled.rows.map(asChange), acknowledgements, conflicts, rejected, ...(request.transferId ? { transferId: request.transferId } : {}), ...(taskOrder ? { taskOrder } : {}) }, orderOptions);
      await client.query('COMMIT');
      return { status: conflicts.length || rejected.length ? 409 : 200, body };
    } catch (cause) {
      try { await client.query('ROLLBACK'); } catch {}
      if (cause.code === '40001' || cause.code === 'UNAVAILABLE') return { status: 503, body: createSyncError('UNAVAILABLE') };
      if (['ACTOR_MISMATCH', 'CURSOR_INVALID', 'RESYNC_REQUIRED', 'CONFLICT', 'INVALID_ENVELOPE', 'UNSUPPORTED_PROTOCOL', 'UNKNOWN_FIELD', 'INVALID_FIELD', 'DUPLICATE_OPERATION'].includes(cause.code)) return { status: cause.code === 'ACTOR_MISMATCH' ? 403 : (['CURSOR_INVALID', 'RESYNC_REQUIRED', 'CONFLICT'].includes(cause.code) ? 409 : 400), body: createSyncError(cause.code) };
      throw cause;
    } finally { client.release(); }
  }
  return { migrate, sync, purge };
}
module.exports = { createSyncService };
