'use client';

import { MAX_PROJECTION_ACKNOWLEDGEMENTS, reconcileSyncDurableState, savedWorkspaceTaskKey, type SyncDurableState, type UpdateLockedSyncState } from './client';
import { decodeSyncResponse, encodeSyncRequest, MAX_ID_LENGTH, type SyncOperation } from '@/domain/sync-contract/index.cjs';
import { validateTaskOrderState, type TaskOrderDurableState, type TaskOrderStorage, type TaskOrderStorageIsolation } from './account-order';

const prefix = 'timetag-sync-v1:';
const safeUid = (uid: string) => `${prefix}${encodeURIComponent(uid)}`;
const orderKey = (uid: string) => `timetag-task-order-v1:${encodeURIComponent(uid)}`;
const retainedOrderKey = (uid: string, deviceId: string) => `${orderKey(uid)}:retained:${encodeURIComponent(deviceId)}`;
const accountLock = (uid: string) => `timetag-sync-account:${encodeURIComponent(uid)}`;
const forbiddenKeys = new Set(['audio', 'credential', 'credentials', 'password', 'firebase', 'cookie', 'pushsubscription', 'authorization', 'token']);
const syncEntities = new Set(['task', 'todo', 'workspace', 'reminder']);
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const validId = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= MAX_ID_LENGTH;

function validIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(validId) && new Set(value).size === value.length;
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

function validProjectionAcknowledgements(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_PROJECTION_ACKNOWLEDGEMENTS) return false;
  const targets = new Set<string>();
  const operationIds = new Set<string>();
  for (const receipt of value) {
    if (!isRecord(receipt) || Object.keys(receipt).length !== 5
      || (receipt.entity !== 'task' && receipt.entity !== 'todo')
      || !validId(receipt.entityId) || !validId(receipt.operationId)
      || (receipt.kind !== 'upsert' && receipt.kind !== 'delete')
      || typeof receipt.revision !== 'number' || !Number.isSafeInteger(receipt.revision) || receipt.revision <= 0) return false;
    const target = `${receipt.entity}:${receipt.entityId}`;
    if (targets.has(target) || operationIds.has(receipt.operationId)) return false;
    targets.add(target);
    operationIds.add(receipt.operationId);
  }
  return true;
}

function validDigest(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validRevision(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validCleanupDigests(value: unknown, allowSourceTask = false): boolean {
  return Array.isArray(value) && value.every((entry) => isRecord(entry) &&
    typeof entry.entity === 'string' && syncEntities.has(entry.entity) && typeof entry.entityId === 'string' &&
    typeof entry.operationId === 'string' && validDigest(entry.digest) &&
    (entry.sourceEntityId === undefined || ((entry.entity === 'reminder' || (allowSourceTask && entry.entity === 'task'))
      && validId(entry.sourceEntityId) && entry.sourceEntityId !== entry.entityId)));
}

function validGuestTaskLinks(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const sourceIds = new Set<string>();
  const operationIds = new Set<string>();
  for (const link of value) {
    if (!isRecord(link) || !validId(link.sourceTaskId) || !validId(link.targetTaskId)
      || (link.sourceTaskTitle !== undefined && typeof link.sourceTaskTitle !== 'string')
      || sourceIds.has(link.sourceTaskId) || (link.revision !== undefined && !validRevision(link.revision))) return false;
    if (link.taskOperationId === undefined) {
      if (link.targetTaskId !== link.sourceTaskId || !validRevision(link.revision)) return false;
    } else {
      if (!validId(link.taskOperationId) || operationIds.has(link.taskOperationId)) return false;
      operationIds.add(link.taskOperationId);
    }
    if (link.sourceCleanupDigest !== undefined && (!validDigest(link.sourceCleanupDigest)
      || link.taskOperationId === undefined || link.sourceTaskId === link.targetTaskId)) return false;
    sourceIds.add(link.sourceTaskId);
  }
  return true;
}

function validPreparedGuestReminderLinks(value: unknown, reminderTargets: ReadonlyMap<string, string>): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const link of value) {
    if (!isRecord(link) || !validId(link.operationId) || !validId(link.taskId) || !validRevision(link.revision)
      || (link.sourceTaskId !== undefined && !validId(link.sourceTaskId))
      || seen.has(link.operationId) || reminderTargets.get(link.operationId) !== link.taskId) return false;
    seen.add(link.operationId);
  }
  return true;
}

function validExpiredRecordResolutions(value: unknown, drafts: unknown, scope: { uid: string; deviceId: string }): boolean {
  if (value === undefined) return drafts === undefined;
  if (!Array.isArray(value)) return false;
  const originals = new Set<string>();
  const retainedTasks = new Map<string, string>();
  const encode = (operations: SyncOperation[]) => encodeSyncRequest({ protocolVersion: 1, requestId: 'storage-expired-record', expectedUid: scope.uid, deviceId: scope.deviceId, cursor: null, operations });
  for (const receipt of value) {
    if (!isRecord(receipt) || !isRecord(receipt.original) || !Array.isArray(receipt.replacements) || !validIds(receipt.retiredOperationIds)) return false;
    const { original, reassignment, replacements, retiredOperationIds } = receipt;
    if (!validId(original.operationId) || !validId(original.entityId) || originals.has(original.operationId) || !retiredOperationIds.includes(original.operationId)
      || original.kind !== 'upsert' || (original.entity !== 'todo' && original.entity !== 'reminder' && original.entity !== 'workspace')) return false;
    const [{ occurredAt }] = encode([original as SyncOperation]).operations;
    originals.add(original.operationId);
    const replacementIds = new Set<string>();
    const replacementTargets = new Set<string>();
    for (const replacement of replacements) {
      if (!isRecord(replacement) || !validId(replacement.operationId) || retiredOperationIds.includes(replacement.operationId) || !validId(replacement.entityId)
        || replacementIds.has(replacement.operationId) || replacementTargets.has(replacement.entityId)) return false;
      replacementIds.add(replacement.operationId);
      replacementTargets.add(replacement.entityId);
    }
    if (original.entity !== 'workspace') {
      if (reassignment !== undefined || replacements.length !== 1 || replacementTargets.has(original.entityId)) return false;
      continue;
    }
    if (!isRecord(reassignment) || !validId(reassignment.destinationWorkspaceId) || reassignment.destinationWorkspaceId === 'all'
      || reassignment.destinationWorkspaceId === original.entityId || !Array.isArray(reassignment.linkedTasks) || reassignment.linkedTasks.length !== replacements.length) return false;
    if (reassignment.retainedTasks !== undefined && !Array.isArray(reassignment.retainedTasks)) return false;
    if (reassignment.retainedTasksDetached !== undefined
      && (reassignment.retainedTasksDetached !== true || !reassignment.retainedTasks?.length)) return false;
    if (reassignment.removedTaskIds !== undefined && !validIds(reassignment.removedTaskIds)) return false;
    const affectedTasks = new Set(reassignment.removedTaskIds ?? []);
    if (affectedTasks.size !== (reassignment.removedTaskIds?.length ?? 0)) return false;
    const linksToSource = new Set(reassignment.linkedTasks);
    const retiredIds = new Set(retiredOperationIds);
    const draftOperationIds = new Set<string>();
    for (const link of [...reassignment.linkedTasks, ...(reassignment.retainedTasks ?? [])]) {
      if (!isRecord(link) || !validId(link.id) || !isRecord(link.payload) || affectedTasks.has(link.id)) return false;
      if ((linksToSource.has(link) || !reassignment.retainedTasksDetached) && link.payload.workspace !== original.entityId) return false;
      encode([{ operationId: original.operationId, entity: 'task', entityId: link.id, kind: 'upsert', baseRevision: null, occurredAt: original.occurredAt, payload: link.payload } as SyncOperation]);
      if (link.origin !== undefined) {
        const { origin } = link;
        if (linksToSource.has(link) || !reassignment.retainedTasksDetached || !isRecord(origin)
          || !validIds(origin.operationIds) || origin.operationIds.length === 0
          || (origin.superseded !== undefined && origin.superseded !== true)
          || (origin.baseRevision !== null && (typeof origin.baseRevision !== 'number'
            || !Number.isSafeInteger(origin.baseRevision) || origin.baseRevision <= 0))) return false;
        for (const id of origin.operationIds) {
          if (id === original.operationId || !retiredIds.has(id) || draftOperationIds.has(id)) return false;
          draftOperationIds.add(id);
        }
      }
      if (reassignment.retainedTasksDetached && !linksToSource.has(link)) {
        retainedTasks.set(savedWorkspaceTaskKey(original.operationId, link.id), occurredAt);
      }
      affectedTasks.add(link.id);
    }
    if (reassignment.linkedTasks.some((link) => !replacementTargets.delete(link.id))) return false;
  }
  if (drafts === undefined) return true;
  if (!Array.isArray(drafts)) return false;
  for (const draft of drafts) {
    if (!isRecord(draft) || !validId(draft.sourceOperationId) || !validId(draft.id)
      || !validIds(draft.appliedOperationIds) || draft.appliedOperationIds.length === 0) return false;
    const key = savedWorkspaceTaskKey(draft.sourceOperationId, draft.id);
    const occurredAt = retainedTasks.get(key);
    if (occurredAt === undefined) return false;
    encode([{ operationId: draft.sourceOperationId, entity: 'task', entityId: draft.id, kind: 'upsert', baseRevision: null, occurredAt, payload: draft.payload } as SyncOperation]);
    retainedTasks.delete(key);
  }
  return true;
}

function validHeldWorkspaceTaskRecords(value: unknown, uid: string, deviceId: string, revisions: Record<string, unknown>): boolean {
  if (!Array.isArray(value)) return false;
  const targets = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || entry.entity !== 'task' || !validId(entry.entityId) || targets.has(entry.entityId)
      || entry.revision !== revisions[`task:${entry.entityId}`]) return false;
    decodeSyncResponse({ protocolVersion: 1, requestId: 'storage-held-task', expectedUid: uid, deviceId,
      cursor: 'storage-held-task', changes: [entry], acknowledgements: [], rejected: [], conflicts: [] });
    targets.add(entry.entityId);
  }
  return true;
}

function validWorkspaceRecoveryAccountEdits(value: unknown, pending: unknown[], resolutions: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const operations = new Map(pending.filter(isRecord).map((operation) => [operation.operationId, operation]));
  const receipts = new Map(Array.isArray(resolutions) ? resolutions.filter(isRecord)
    .flatMap(({ original, reassignment }) => isRecord(original) && isRecord(reassignment)
      && reassignment.retainedTasksDetached === true && Array.isArray(reassignment.retainedTasks)
      ? [[original.operationId, new Set(reassignment.retainedTasks.filter(isRecord).map(({ id }) => id))] as const] : []) : []);
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || !validId(entry.operationId) || !validId(entry.sourceOperationId) || seen.has(entry.operationId)) return false;
    const operation = operations.get(entry.operationId);
    if (operation?.entity !== 'task' || operation.baseRevision === null) return false;
    const source = operations.get(entry.sourceOperationId);
    if (!(source?.entity === 'workspace' && source.kind === 'upsert')
      && !receipts.get(entry.sourceOperationId)?.has(operation.entityId)) return false;
    seen.add(entry.operationId);
  }
  return true;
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
      const reminderTargets = new Map<string, string>();
      if (typeof transfer.rootTransferId !== 'string' || !Number.isSafeInteger(transfer.generation) || typeof nextBatch !== 'number' || !Number.isSafeInteger(nextBatch) || !Array.isArray(batches) || nextBatch < 0 || nextBatch > batches.length) return false;
      if (transfer.requiresExplicitResume !== undefined && transfer.requiresExplicitResume !== true) return false;
      for (const [index, batch] of batches.entries()) {
        if (!isRecord(batch) || typeof batch.transferId !== 'string' || !Array.isArray(batch.operations) || batch.operations.length === 0 || batch.operations.length > 100) return false;
        if (batch.preparedAttempted !== undefined && typeof batch.preparedAttempted !== 'boolean') return false;
        if (batch.conditionalReminder !== undefined) {
          const [reminder] = batch.operations;
          if (batch.conditionalReminder !== true || batch.operations.length !== 1 || !isRecord(reminder)
            || reminder.entity !== 'reminder' || reminder.kind !== 'upsert' || !validRevision(reminder.baseRevision)) return false;
        }
        encodeSyncRequest({ protocolVersion: 1, requestId: `storage-transfer-validation-${index}`, expectedUid: uid, deviceId: value.deviceId, cursor: value.cursor,
          ...(batch.conditionalReminder ? {} : { transferId: batch.transferId }), operations: batch.operations });
        if (transfer.preparedReminderLinks !== undefined) for (const operation of batch.operations as SyncOperation[]) {
          if (operation.entity === 'reminder' && operation.kind === 'upsert' && operation.payload.taskId) reminderTargets.set(operation.operationId, operation.payload.taskId);
        }
      }
      if (transfer.acknowledgements !== undefined && !validAcknowledgements(transfer.acknowledgements)) return false;
      if (transfer.cleanupDigests !== undefined && !validCleanupDigests(transfer.cleanupDigests)) return false;
      if (transfer.taskLinks !== undefined && !validGuestTaskLinks(transfer.taskLinks)) return false;
      if (transfer.preparedReminderLinks !== undefined && !validPreparedGuestReminderLinks(transfer.preparedReminderLinks, reminderTargets)) return false;
      if (transfer.reminderCollisionBatchId !== undefined && (!validId(transfer.reminderCollisionBatchId)
        || !batches.some((batch) => batch.transferId === transfer.reminderCollisionBatchId
          && batch.operations.some(({ operationId }: SyncOperation) => reminderTargets.has(operationId))))) return false;
    }
    if (value.completedTransferIds !== undefined && (!Array.isArray(value.completedTransferIds) || value.completedTransferIds.length > 20 || value.completedTransferIds.some((id) => typeof id !== 'string'))) return false;
    if (value.abandonedTransferIds !== undefined && (!Array.isArray(value.abandonedTransferIds) || value.abandonedTransferIds.length > 20 || value.abandonedTransferIds.some((id) => typeof id !== 'string'))) return false;
    if (value.completedTransfers !== undefined) {
      if (!Array.isArray(value.completedTransfers) || value.completedTransfers.length > 20) return false;
      for (const receipt of value.completedTransfers) {
        if (!isRecord(receipt) || typeof receipt.rootTransferId !== 'string' || !Number.isSafeInteger(receipt.generation) || (receipt.sourceDigest !== undefined && typeof receipt.sourceDigest !== 'string') || !validAcknowledgements(receipt.acknowledgements) || (receipt.cleanupDigests !== undefined && !validCleanupDigests(receipt.cleanupDigests, true))) return false;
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
    if (value.historyExpiredOperationIds !== undefined && !validIds(value.historyExpiredOperationIds)) return false;
    if (!validExpiredRecordResolutions(value.expiredRecordResolutions, value.savedWorkspaceTaskDrafts, { uid, deviceId: value.deviceId })) return false;
    if (value.workspaceRecoveryAccountEdits !== undefined
      && !validWorkspaceRecoveryAccountEdits(value.workspaceRecoveryAccountEdits, value.pending, value.expiredRecordResolutions)) return false;
    if (value.heldWorkspaceTaskRecords !== undefined
      && !validHeldWorkspaceTaskRecords(value.heldWorkspaceTaskRecords, uid, value.deviceId, value.revisions)) return false;
    if (value.detachedWorkspaceTaskOperationIds !== undefined) {
      if (!validIds(value.detachedWorkspaceTaskOperationIds) || !Array.isArray(value.blockedOperationIds)) return false;
      const blocked = new Set(value.blockedOperationIds);
      const taskOperations = new Set(value.pending.filter((operation) => isRecord(operation) && operation.entity === 'task' && operation.kind === 'delete').map((operation) => operation.operationId));
      if (value.detachedWorkspaceTaskOperationIds.some((id) => !blocked.has(id) || !taskOperations.has(id))) return false;
    }
    return true;
  } catch { return false; }
}

function validatedState(uid: string, value: unknown): SyncDurableState | null {
  if (!isValidSyncState(uid, value)) return null;
  // A damaged provenance marker cannot establish previous order. Keep the durable outbox readable.
  const uncertainOrderProvenance = value.accountSnapshotRefreshed !== undefined && value.accountSnapshotRefreshed !== true;
  const invalidProjectionReceipts = value.projectionAcknowledgements !== undefined
    && !validProjectionAcknowledgements(value.projectionAcknowledgements);
  if (!uncertainOrderProvenance && !invalidProjectionReceipts) return value;
  const state = { ...value };
  if (uncertainOrderProvenance) state.accountSnapshotRefreshed = true;
  if (invalidProjectionReceipts) delete state.projectionAcknowledgements;
  return state;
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
    const state = validatedState(uid, JSON.parse(raw));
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

function invalidOrder(): never {
  throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
}

type StoredTaskOrder = { kind: 'current'; state: TaskOrderDurableState | null }
  | { kind: 'unreadable'; raw: string }
  | { kind: TaskOrderStorageIsolation };

function readTaskOrder(storage: Storage, uid: string, deviceId: string): StoredTaskOrder {
  const raw = storage.getItem(orderKey(uid));
  if (raw === null) return { kind: 'current', state: null };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { kind: 'unreadable', raw }; }
  if (isRecord(value)) {
    if ((typeof value.uid === 'string' && value.uid.length > 0 && value.uid !== uid)
      || (typeof value.deviceId === 'string' && value.deviceId.length > 0 && value.deviceId !== deviceId)) return { kind: 'foreign-order' };
    if (typeof value.version === 'number' && value.version > 1) return { kind: 'newer-order' };
  }
  return validateTaskOrderState(value, uid, deviceId) ? { kind: 'current', state: value } : { kind: 'unreadable', raw };
}

function persistedTaskOrder(storage: Storage, uid: string, deviceId: string): TaskOrderDurableState | null {
  const result = readTaskOrder(storage, uid, deviceId);
  if (result.kind === 'current') return result.state;
  if (result.kind === 'foreign-order') throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
  if (result.kind === 'newer-order') return unavailable();
  return invalidOrder();
}

function writeTaskOrder(storage: Storage, uid: string, deviceId: string, next: TaskOrderDurableState): TaskOrderDurableState {
  if (!validateTaskOrderState(next, uid, deviceId)) return invalidOrder();
  storage.setItem(orderKey(uid), JSON.stringify(next));
  return next;
}

type RetainedTaskOrder = { kind: 'absent' }
  | { kind: 'retained'; ids: string[] | null }
  | { kind: 'unreadable'; raw: string };

function readRetainedOrder(storage: Storage, uid: string, deviceId: string): RetainedTaskOrder {
  const raw = storage.getItem(retainedOrderKey(uid, deviceId));
  if (raw === null) return { kind: 'absent' };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { kind: 'unreadable', raw }; }
  if (isRecord(value) && value.version === 1 && value.uid === uid && value.deviceId === deviceId
    && (value.ids === null || (validIds(value.ids) && value.ids.length > 0))
    && (value.unreadableRetainedOrder === undefined || typeof value.unreadableRetainedOrder === 'string')) return { kind: 'retained', ids: value.ids };
  return { kind: 'unreadable', raw };
}

function checkOrderRecoveryScope(storage: Storage, uid: string, deviceId: string, needsStoredAccount: boolean): void {
  const raw = storage.getItem(safeUid(uid));
  if (raw === null && !needsStoredAccount) return;
  if (raw === null) return invalidOrder();
  const state = validatedState(uid, JSON.parse(raw));
  if (!state || state.deviceId !== deviceId) return invalidOrder();
}

// Task order has a separate device envelope. Its updates share the per-account Web Lock
// used by outbox updates.
export const browserTaskOrderStorage: TaskOrderStorage = {
  async read(uid, deviceId) {
    if (typeof window === 'undefined') return unavailable();
    return persistedTaskOrder(window.localStorage, uid, deviceId);
  },
  async update(uid, deviceId, change) {
    const locks = lockManager();
    if (typeof window === 'undefined' || !locks) return unavailable();
    return locks.request(accountLock(uid), () => {
      const storage = window.localStorage;
      const current = persistedTaskOrder(storage, uid, deviceId);
      const next = change(current);
      return next === current ? next : writeTaskOrder(storage, uid, deviceId, next);
    });
  },
  async captureInitial(uid, deviceId, previousIds, assertCurrent, change) {
    const locks = lockManager();
    if (typeof window === 'undefined' || !locks) return unavailable();
    return locks.request(accountLock(uid), () => {
      assertCurrent();
      const storage = window.localStorage;
      const entry = readTaskOrder(storage, uid, deviceId);
      if (entry.kind === 'current' && entry.state) {
        const next = change(entry.state);
        return { state: next === entry.state ? next : writeTaskOrder(storage, uid, deviceId, next) };
      }

      const retained = readRetainedOrder(storage, uid, deviceId);
      // A missing history can use the sequence captured before this session's
      // first pull. An explicit null or a damaged checkpoint cannot be rebuilt
      // from a later account snapshot.
      let prior: readonly string[] | null = retained.kind === 'retained' ? retained.ids : null;
      if (retained.kind === 'absent' && previousIds?.length) prior = previousIds;
      if (entry.kind !== 'current' || retained.kind === 'unreadable') {
        checkOrderRecoveryScope(storage, uid, deviceId, retained.kind === 'absent' && prior !== null);
      }

      if (entry.kind !== 'current' && entry.kind !== 'unreadable') {
        // Preserve the opaque side-copy bytes even when the prior order is
        // lost. A durable null prevents the next login from inferring one.
        if (retained.kind !== 'retained') {
          storage.setItem(retainedOrderKey(uid, deviceId), JSON.stringify({
            version: 1, uid, deviceId, ids: prior,
            unreadableRetainedOrder: retained.kind === 'unreadable' ? retained.raw : undefined,
          }));
        }
        return { isolation: entry.kind };
      }

      // One setItem commits the raw archive and the prior sequence together.
      const next = change({ version: 1, uid, deviceId, legacyCandidate: prior, queue: [],
        ...(entry.kind === 'unreadable' ? { unreadableOrder: entry.raw } : {}),
      });
      const state = writeTaskOrder(storage, uid, deviceId, next);
      if (entry.kind === 'current') return { state };
      return { state, recovered: prior ? 'with-previous-order' : 'without-previous-order' };
    });
  },
};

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

const updateLockedSyncState: UpdateLockedSyncState = async (uid, selectUpdate) => {
  if (typeof window === 'undefined') return unavailable();
  const locks = lockManager();
  // A whole account envelope cannot safely be read-modify-written across tabs
  // without an origin-wide lock.  Refuse a potentially lossy fallback.
  if (!locks) return unavailable();
  return locks.request(accountLock(uid), () => {
    const raw = window.localStorage.getItem(safeUid(uid));
    let current: SyncDurableState | null = null;
    if (raw !== null) {
      try { current = validatedState(uid, JSON.parse(raw)); } catch { return unavailable(); }
      if (!current) return unavailable();
    }
    const next = selectUpdate(current);
    if (!next) return { state: current, applied: false };
    const checked = validatedState(uid, scrub(next));
    if (!checked) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    window.localStorage.setItem(safeUid(uid), JSON.stringify(checked));
    return { state: checked, applied: true };
  });
};

export const writeSyncState = Object.assign(
  async (uid: string, state: SyncDurableState, base: SyncDurableState | null = null): Promise<SyncDurableState | void> => {
    if (typeof window === 'undefined' || state.uid !== uid) return;
    const clean = validatedState(uid, scrub(state));
    if (!clean) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    const result = await updateLockedSyncState(uid, (current) => reconcileSyncDurableState(base, current, clean));
    return result.state ?? undefined;
  },
  { updateLocked: updateLockedSyncState },
);
