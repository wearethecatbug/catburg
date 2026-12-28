'use client';

import { reconcileSyncDurableState, type SyncDurableState } from './client';
import { encodeSyncRequest, type SyncOperation } from '@/domain/sync-contract/index.cjs';

const prefix = 'timetag-sync-v1:';
const safeUid = (uid: string) => `${prefix}${encodeURIComponent(uid)}`;
const forbiddenKeys = new Set(['audio', 'credential', 'credentials', 'password', 'firebase', 'cookie', 'pushsubscription', 'authorization', 'token']);
const syncEntities = new Set(['task', 'todo', 'workspace', 'reminder']);
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validAcknowledgements(value: unknown): boolean {
  return Array.isArray(value) && value.every((acknowledgement) => isRecord(acknowledgement) &&
    typeof acknowledgement.entity === 'string' && syncEntities.has(acknowledgement.entity) &&
    typeof acknowledgement.entityId === 'string' && typeof acknowledgement.operationId === 'string' && Number.isSafeInteger(acknowledgement.revision));
}

function validCreationAcknowledgements(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 500 && value.every((acknowledgement) => isRecord(acknowledgement) &&
    typeof acknowledgement.entity === 'string' && syncEntities.has(acknowledgement.entity) &&
    typeof acknowledgement.entityId === 'string' && typeof acknowledgement.operationId === 'string' && Number.isSafeInteger(acknowledgement.revision) &&
    (acknowledgement.materializedDeleteOperationId === undefined || typeof acknowledgement.materializedDeleteOperationId === 'string'));
}

function validCleanupDigests(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => isRecord(entry) &&
    typeof entry.entity === 'string' && syncEntities.has(entry.entity) && typeof entry.entityId === 'string' &&
    typeof entry.operationId === 'string' && typeof entry.digest === 'string' && /^[a-f0-9]{64}$/.test(entry.digest));
}

function isValidSyncState(uid: string, value: unknown): value is SyncDurableState {
  if (!isRecord(value) || value.version !== 1 || value.uid !== uid || typeof value.deviceId !== 'string' || typeof value.generation !== 'number' ||
    !(value.cursor === null || typeof value.cursor === 'string') || !isRecord(value.revisions) || !Array.isArray(value.pending) || !Array.isArray(value.conflicts) ||
    !(value.snapshot === null || isRecord(value.snapshot))) return false;
  try {
    for (let offset = 0; offset < value.pending.length; offset += 100) {
      encodeSyncRequest({ protocolVersion: 1, requestId: `storage-validation-${offset}`, expectedUid: uid, deviceId: value.deviceId, cursor: value.cursor, operations: value.pending.slice(offset, offset + 100) });
    }
    if (value.guestTransfer !== undefined) {
      const transfer = value.guestTransfer;
      if (!isRecord(transfer)) return false;
      const nextBatch = transfer.nextBatch;
      const batches = transfer.batches;
      if (typeof transfer.rootTransferId !== 'string' || !Number.isSafeInteger(transfer.generation) || typeof nextBatch !== 'number' || !Number.isSafeInteger(nextBatch) || !Array.isArray(batches) || nextBatch < 0 || nextBatch > batches.length) return false;
      for (const [index, batch] of batches.entries()) {
        if (!isRecord(batch) || typeof batch.transferId !== 'string' || !Array.isArray(batch.operations) || batch.operations.length === 0 || batch.operations.length > 100) return false;
        encodeSyncRequest({ protocolVersion: 1, requestId: `storage-transfer-validation-${index}`, expectedUid: uid, deviceId: value.deviceId, cursor: value.cursor, transferId: batch.transferId, operations: batch.operations });
      }
      if (transfer.acknowledgements !== undefined && !validAcknowledgements(transfer.acknowledgements)) return false;
      if (transfer.cleanupDigests !== undefined && !validCleanupDigests(transfer.cleanupDigests)) return false;
    }
    if (value.completedTransferIds !== undefined && (!Array.isArray(value.completedTransferIds) || value.completedTransferIds.length > 20 || value.completedTransferIds.some((id) => typeof id !== 'string'))) return false;
    if (value.abandonedTransferIds !== undefined && (!Array.isArray(value.abandonedTransferIds) || value.abandonedTransferIds.length > 20 || value.abandonedTransferIds.some((id) => typeof id !== 'string'))) return false;
    if (value.completedTransfers !== undefined) {
      if (!Array.isArray(value.completedTransfers) || value.completedTransfers.length > 20) return false;
      for (const receipt of value.completedTransfers) {
        if (!isRecord(receipt) || typeof receipt.rootTransferId !== 'string' || !Number.isSafeInteger(receipt.generation) || (receipt.sourceDigest !== undefined && typeof receipt.sourceDigest !== 'string') || !validAcknowledgements(receipt.acknowledgements) || (receipt.cleanupDigests !== undefined && !validCleanupDigests(receipt.cleanupDigests))) return false;
      }
    }
    if (value.settledOperationIds !== undefined && (!Array.isArray(value.settledOperationIds) || value.settledOperationIds.length > 500 || value.settledOperationIds.some((id) => typeof id !== 'string'))) return false;
    // Older envelopes have no factual create receipts and remain readable; they
    // simply cannot synthesize a deferred delete after reload.
    if (value.creationAcknowledgements !== undefined && !validCreationAcknowledgements(value.creationAcknowledgements)) return false;
    if (value.cleanResync !== undefined && (!isRecord(value.cleanResync) || typeof value.cleanResync.id !== 'string' || (value.cleanResync.phase !== 'pending' && value.cleanResync.phase !== 'completed'))) return false;
    if (value.expiredTaskCopies !== undefined) {
      if (!Array.isArray(value.expiredTaskCopies)) return false;
      for (const [index, entry] of value.expiredTaskCopies.entries()) {
        if (!isRecord(entry) || typeof entry.originalOperationId !== 'string' || typeof entry.copyOperationId !== 'string' || typeof entry.copyTaskId !== 'string') return false;
        encodeSyncRequest({ protocolVersion: 1, requestId: `storage-expired-copy-validation-${index}`, expectedUid: uid, deviceId: value.deviceId, cursor: value.cursor, operations: [entry.originalOperation as SyncOperation] });
      }
    }
    return true;
  } catch { return false; }
}

function validatedState(uid: string, value: unknown): SyncDurableState | null {
  return isValidSyncState(uid, value) ? value : null;
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => !forbiddenKeys.has(name.toLowerCase())).map(([name, child]) => [name, scrub(child)]));
}

export async function readSyncState(uid: string): Promise<SyncDurableState | null> {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(safeUid(uid));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const state = validatedState(uid, value);
    if (state) return state;
  } catch { /* report corrupt durable state instead of treating it as absent */ }
  const error = new Error('INVALID_ENVELOPE') as Error & { code?: 'INVALID_ENVELOPE' };
  error.code = 'INVALID_ENVELOPE';
  throw error;
}

function lockManager(): LockManagerLike | null {
  const browserNavigator = globalThis.navigator as (Navigator & { locks?: LockManagerLike }) | undefined;
  const locks = browserNavigator?.locks;
  return locks && typeof locks.request === 'function' ? locks : null;
}

function unavailable(): never {
  throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
}

/**
 * Guest-import requests need a separate origin-wide critical section.  It must
 * not share the account-envelope lock below: transfer work writes durable
 * state, and nesting the same Web Lock is not re-entrant.
 */
export async function withGuestTransferLock<T>(uid: string, callback: () => Promise<T> | T): Promise<T> {
  const locks = lockManager();
  if (!locks) return unavailable();
  return locks.request(`timetag-sync-guest-transfer:${encodeURIComponent(uid)}`, callback);
}

export async function writeSyncState(uid: string, state: SyncDurableState, base: SyncDurableState | null = null): Promise<SyncDurableState | void> {
  if (typeof window === 'undefined' || state.uid !== uid) return;
  const clean = validatedState(uid, scrub(state));
  if (!clean) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
  const locks = lockManager();
  // A whole account envelope cannot safely be read-modify-written across tabs
  // without an origin-wide lock.  Refuse a potentially lossy fallback.
  if (!locks) return unavailable();
  return locks.request(`timetag-sync-account:${encodeURIComponent(uid)}`, async () => {
    const raw = window.localStorage.getItem(safeUid(uid));
    let current: SyncDurableState | null = null;
    if (raw !== null) {
      try { current = validatedState(uid, JSON.parse(raw)); } catch { return unavailable(); }
      if (!current) return unavailable();
    }
    const reconciled = reconcileSyncDurableState(base, current, clean);
    const checked = validatedState(uid, scrub(reconciled));
    if (!checked) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    window.localStorage.setItem(safeUid(uid), JSON.stringify(checked));
    return checked;
  });
}
