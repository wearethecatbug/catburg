'use strict';

const { createHash } = require('node:crypto');
const { TASK_ORDER_PAGE_SIZE: PAGE_SIZE } = require('../../src/domain/sync-contract/index.cjs');

async function migrateTaskOrder(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS timetag_sync_task_order (
      uid text PRIMARY KEY REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE,
      revision bigint NOT NULL CHECK (revision >= 0),
      initialized boolean NOT NULL,
      slots text[] NOT NULL,
      placement jsonb NOT NULL
    );
    CREATE TABLE IF NOT EXISTS timetag_sync_task_order_receipts (
      uid text NOT NULL REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE,
      device_id text NOT NULL,
      operation_id text NOT NULL,
      fingerprints text[] NOT NULL,
      accepted_revision bigint NOT NULL CHECK (accepted_revision > 0),
      created_at timestamptz NOT NULL,
      PRIMARY KEY (uid, device_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS timetag_sync_task_order_stages (
      uid text NOT NULL REFERENCES timetag_sync_accounts(uid) ON DELETE CASCADE,
      device_id text NOT NULL,
      operation_id text NOT NULL,
      expected_revision bigint NOT NULL CHECK (expected_revision >= 0),
      parts bigint NOT NULL CHECK (parts >= 2),
      fingerprints text[] NOT NULL,
      ids text[] NOT NULL,
      created_at timestamptz NOT NULL,
      PRIMARY KEY (uid, device_id, operation_id)
    );`);
}

// Call under the same account lock used by normal task writes. Reading on an
// older account lazily seeds a deterministic view without claiming an order.
async function getTaskOrder(client, uid, { seed = false } = {}) {
  const result = await client.query('SELECT * FROM timetag_sync_task_order WHERE uid=$1', [uid]);
  if (result.rowCount || !seed) return result.rows[0];
  const inserted = await client.query(`INSERT INTO timetag_sync_task_order(uid,revision,initialized,slots,placement)
    SELECT $1,0,false,ARRAY(SELECT entity_id FROM timetag_sync_objects WHERE uid=$1 AND entity='task' AND NOT deleted ORDER BY entity_id),'{}'::jsonb
    RETURNING *`, [uid]);
  return inserted.rows[0];
}

function nextRevision(order, error) {
  const revision = Number(order.revision) + 1;
  if (!Number.isSafeInteger(revision)) throw error('UNAVAILABLE');
  return revision;
}

function retainPlacement(deletions, history) {
  return deletions.length ? { deletions, history: history.filter(({ revision }) => revision >= deletions[0].revision) } : {};
}

// Store only affected slots while a retained deletion can still be undone.
// Replaying these changes backwards recovers its original successor order.
function undoOrderChange(slots, { previous, inserted }) {
  const insertedIds = new Set(inserted);
  const unaffected = slots.filter((id) => !insertedIds.has(id));
  const previousSlots = new Map(previous);
  let index = 0;
  return Array.from({ length: unaffected.length + previous.length }, (_, position) =>
    previousSlots.get(position) ?? unaffected[index++]);
}

// Restore each task before its next surviving neighbor from the order at
// deletion time, or at the end if none survives.
function insertRestoredTasks(slots, basis, restoredIds, error) {
  const survivors = new Set(slots);
  const insertions = new Map();
  let next = null;
  for (let i = basis.length - 1; i >= 0; i--) {
    const id = basis[i];
    if (survivors.has(id)) next = id;
    else if (restoredIds.delete(id)) {
      if (!insertions.has(next)) insertions.set(next, []);
      insertions.get(next).push(id);
    }
  }
  if (restoredIds.size) throw error('UNAVAILABLE');
  return [...slots.flatMap((id) => [...(insertions.get(id)?.reverse() ?? []), id]), ...(insertions.get(null)?.reverse() ?? [])];
}

async function applyOrderMembership(client, uid, membership, error) {
  const order = await getTaskOrder(client, uid);
  if (!order) return;
  const revision = nextRevision(order, error);
  const removed = new Set(membership.filter(({ live }) => !live).map(({ id }) => id));
  const inserted = membership.filter(({ live }) => live).map(({ id }) => id);
  const front = new Set(inserted);
  const { deletions: priorDeletions = [], history = [] } = order.placement;
  const restoring = new Map();
  const remainingDeletions = [];
  for (const deletion of priorDeletions) {
    if (front.delete(deletion.id)) {
      if (!restoring.has(deletion.revision)) restoring.set(deletion.revision, new Set());
      restoring.get(deletion.revision).add(deletion.id);
    } else remainingDeletions.push(deletion);
  }
  let slots = order.slots.filter((id) => !removed.has(id));
  let basis = order.slots;
  for (let i = history.length - 1; i >= 0 && restoring.size; i--) {
    const step = history[i];
    basis = undoOrderChange(basis, step);
    const restoredIds = restoring.get(step.revision);
    if (restoredIds) {
      slots = insertRestoredTasks(slots, basis, restoredIds, error);
      restoring.delete(step.revision);
    }
  }
  if (restoring.size) throw error('UNAVAILABLE');
  const previous = order.slots.flatMap((id, index) => removed.has(id) ? [[index, id]] : []);
  const placement = retainPlacement(
    [...remainingDeletions, ...Array.from(removed, (id) => ({ id, revision }))],
    [...history, { revision, previous, inserted }],
  );
  await client.query('UPDATE timetag_sync_task_order SET slots=$2,placement=$3,revision=$4 WHERE uid=$1',
    [uid, [...Array.from(front).reverse(), ...slots], JSON.stringify(placement), revision]);
}

// A changed revision restarts the series at page zero.
function pageOf(order, read) {
  const revision = Number(order.revision);
  const offset = read?.revision === revision ? read.offset : 0;
  const ids = order.slots;
  const page = ids.slice(offset, offset + PAGE_SIZE);
  return { revision, initialized: order.initialized, ids: page, nextOffset: offset + page.length < ids.length ? offset + page.length : null };
}

function permuteSlots(slots, idsInOrder) {
  const selected = new Set(idsInOrder);
  let index = 0;
  return slots.map((id) => selected.has(id) ? idsInOrder[index++] : id);
}

function orderFingerprint(write) {
  return createHash('sha256').update(JSON.stringify([
    write.expectedRevision, write.part ?? 0, write.parts ?? 1, write.idsInOrder,
  ])).digest('hex');
}

// Check committed receipts before the revision so clients can recover a lost
// ACK after the order advances. The final part commits the permutation and
// its receipt together.
async function applyOrderWrite(client, uid, deviceId, at, order, write, error) {
  const { operationId, expectedRevision, idsInOrder, part = 0, parts = 1 } = write;
  const key = [uid, deviceId, operationId];
  const fingerprint = orderFingerprint(write);
  const finalPart = part === parts - 1;
  const staged = { kind: 'staged', operationId, part };
  const ack = (acceptedRevision) => ({ kind: 'ack', operationId, acceptedRevision });
  const prior = (await client.query(`SELECT fingerprints,accepted_revision FROM timetag_sync_task_order_receipts
    WHERE uid=$1 AND device_id=$2 AND operation_id=$3`, key)).rows[0];
  if (prior) {
    if (prior.fingerprints[part] !== fingerprint) throw error('CONFLICT');
    return finalPart ? ack(Number(prior.accepted_revision)) : staged;
  }
  const stage = (await client.query(`SELECT expected_revision,parts,fingerprints,ids FROM timetag_sync_task_order_stages
    WHERE uid=$1 AND device_id=$2 AND operation_id=$3`, key)).rows[0];
  if (stage && (Number(stage.expected_revision) !== expectedRevision || Number(stage.parts) !== parts
    || (part < stage.fingerprints.length && stage.fingerprints[part] !== fingerprint))) throw error('CONFLICT');
  if (Number(order.revision) !== expectedRevision) return { kind: 'stale', operationId };
  const fingerprints = stage?.fingerprints ?? [];
  if (part < fingerprints.length) return staged;
  if (part !== fingerprints.length) throw error('CONFLICT');
  const live = new Set(order.slots);
  const proposedIds = [...(stage?.ids ?? []), ...idsInOrder];
  if (parts > Math.ceil(live.size / PAGE_SIZE) && parts > 1) throw error('INVALID_FIELD');
  if (new Set(proposedIds).size !== proposedIds.length || proposedIds.some((id) => !live.has(id))) throw error('INVALID_FIELD');
  const acceptedFingerprints = [...fingerprints, fingerprint];
  if (!finalPart) {
    await client.query(`INSERT INTO timetag_sync_task_order_stages(uid,device_id,operation_id,expected_revision,parts,fingerprints,ids,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(uid,device_id,operation_id) DO UPDATE SET fingerprints=EXCLUDED.fingerprints,ids=EXCLUDED.ids`,
      [...key, expectedRevision, parts, acceptedFingerprints, proposedIds, at]);
    return staged;
  }
  const revision = nextRevision(order, error);
  const slots = permuteSlots(order.slots, proposedIds);
  const { deletions = [], history = [] } = order.placement;
  const previous = deletions.length ? order.slots.flatMap((id, index) => id === slots[index] ? [] : [[index, id]]) : [];
  const placement = previous.length
    ? { deletions, history: [...history, { revision, previous, inserted: previous.map(([index]) => slots[index]) }] }
    : order.placement;
  await client.query('UPDATE timetag_sync_task_order SET revision=$2,initialized=true,slots=$3,placement=$4 WHERE uid=$1',
    [uid, revision, slots, JSON.stringify(placement)]);
  await client.query(`INSERT INTO timetag_sync_task_order_receipts(uid,device_id,operation_id,fingerprints,accepted_revision,created_at)
    VALUES($1,$2,$3,$4,$5,$6)`, [...key, acceptedFingerprints, revision, at]);
  if (stage) await client.query('DELETE FROM timetag_sync_task_order_stages WHERE uid=$1 AND device_id=$2 AND operation_id=$3', key);
  Object.assign(order, { revision, initialized: true, slots, placement });
  return ack(revision);
}

async function processTaskOrder(client, uid, deviceId, at, request, error) {
  const order = await getTaskOrder(client, uid, { seed: true });
  const write = request?.write ? await applyOrderWrite(client, uid, deviceId, at, order, request.write, error) : undefined;
  return { version: 1, page: pageOf(order, request?.read), ...(write ? { write } : {}) };
}

async function expireOrderPlacement(client, removedTasks) {
  const removedByAccount = new Map();
  for (const { uid, entity_id } of removedTasks) {
    if (!removedByAccount.has(uid)) removedByAccount.set(uid, new Set());
    removedByAccount.get(uid).add(entity_id);
  }
  for (const [uid, ids] of removedByAccount) {
    const order = await getTaskOrder(client, uid);
    if (!order) continue;
    const { deletions = [], history = [] } = order.placement;
    const retained = deletions.filter(({ id }) => !ids.has(id));
    if (retained.length === deletions.length) continue;
    await client.query('UPDATE timetag_sync_task_order SET placement=$2 WHERE uid=$1',
      [uid, JSON.stringify(retainPlacement(retained, history))]);
  }
}

module.exports = { migrateTaskOrder, processTaskOrder, applyOrderMembership, expireOrderPlacement };
