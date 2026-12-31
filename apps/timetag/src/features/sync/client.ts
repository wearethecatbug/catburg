'use client';

import { decodeSyncResponse, encodeSyncRequest, MAX_ID_LENGTH, type SyncChange, type SyncConflict, type SyncDeleteOperation, type SyncEntity, type SyncErrorCode, type SyncOperation, type SyncRequest, type SyncResponse, type SyncUpsertOperation, type TombstoneSyncChange } from '@/domain/sync-contract/index.cjs';
import { DEFAULT_WORKSPACES, type WorkspaceEntry } from '@/domain/workspaces';
import { createPortableTaskSnapshot, restorePortableTaskSnapshot, type PersistedTaskSnapshot } from '@/store/task.persistence';

export type SyncIdentity = { uid: string; generation: number; verified: true } | { uid: null; generation: number; verified: false };
export type SyncSnapshot = Pick<PersistedTaskSnapshot, 'formatVersion' | 'tasks' | 'reminders' | 'todos'> & { workspaceEntries: readonly WorkspaceEntry[] };

type UnauthorizedSyncError = Error & { status: 401 | 403 };

function unauthorizedSyncError(status: 401 | 403): UnauthorizedSyncError {
  const error = new Error('UNAUTHENTICATED') as UnauthorizedSyncError;
  error.status = status;
  return error;
}

function isUnauthorizedSyncError(error: unknown): error is UnauthorizedSyncError {
  return typeof error === 'object' && error !== null
    && (((error as { status?: unknown }).status === 401) || (error as { status?: unknown }).status === 403);
}
export type SyncStatus = { kind: 'idle' | 'bootstrapping' | 'syncing' | 'paused' | 'conflict' | 'offline'; uid: string | null; generation: number; reason?: SyncErrorCode | 'identity-not-ready' };
/** Evidence for one guest record which the service accepted. `transferredValue`
 * is deliberately the original v2 record, not the reduced wire payload. */
export type GuestTransferAck = { entity: SyncEntity; entityId: string; operationId: string; revision: number; transferredValue: unknown };
type GuestCleanupDigest = { entity: SyncEntity; entityId: string; operationId: string; digest: string };
type GuestTransferReceipt = { rootTransferId: string; generation: number; sourceDigest?: string; acknowledgements: readonly Omit<GuestTransferAck, 'transferredValue'>[]; cleanupDigests?: readonly GuestCleanupDigest[] };
type CreationAcknowledgement = { operationId: string; entity: SyncEntity; entityId: string; revision: number; materializedDeleteOperationId?: string };
type CleanResync = { id: string; phase: 'pending' | 'completed' };
type RecordedSyncConflict = { operation: SyncOperation; serverRecord: SyncChange };

function sameCleanResync(left: CleanResync | undefined, right: CleanResync | undefined): boolean {
  return left?.id === right?.id && left?.phase === right?.phase;
}

export interface SyncDurableState {
  version: 1;
  uid: string;
  generation: number;
  deviceId: string;
  cursor: string | null;
  /** The last verified account projection; it is never written into guest storage. */
  snapshot: SyncSnapshot | null;
  revisions: Record<string, number>;
  /** Highest superseded revision per task, from a deletion or a verified live lifetime. */
  taskDeletionRevisions?: Record<string, number>;
  pending: readonly SyncOperation[];
  deferredDeletes?: readonly { entity: SyncEntity; entityId: string; creationOperationId: string; occurredAt: string }[];
  /** Bounded factual create ACKs; a deferred delete never infers one from a later entity revision. */
  creationAcknowledgements?: readonly CreationAcknowledgement[];
  conflicts: readonly RecordedSyncConflict[];
  /** A 409 requires one clean pull before this immutable outbox can be replayed. */
  needsResync?: boolean;
  /** Distinguishes a destructive server-baseline replacement from ordinary paged pulls. */
  cleanResync?: CleanResync;
  /** Retained operations that exhausted their one post-resync retry stay blocked until explicitly resolved. */
  blockedOperationIds?: readonly string[];
  /** Durable device-only originals and idempotency receipts for explicit copies of retention-expired tasks. */
  expiredTaskCopies?: readonly { originalOperationId: string; originalOperation: SyncOperation; copyOperationId: string; copyTaskId: string }[];
  /** Operations which already consumed their one clean-resync retry. */
  resyncOperationIds?: readonly string[];
  /** Bounded operation tombstones prevent a stale tab from replaying an ACKed outbox entry. */
  settledOperationIds?: readonly string[];
  /** Explicit guest-import work only. It is deliberately separate from the ordinary outbox. */
  guestTransfer?: {
    rootTransferId: string;
    generation: number;
    batches: readonly { transferId: string; operations: readonly SyncOperation[] }[];
    nextBatch: number;
    acknowledgements?: readonly Omit<GuestTransferAck, 'transferredValue'>[];
    sourceDigest?: string;
    cleanupDigests?: readonly GuestCleanupDigest[];
  };
  /** Completed explicit transfer roots are retained so an ACK-lost UI retry is a no-op. */
  completedTransferIds?: readonly string[];
  /** Terminally ended roots must not be revived by a stale tab. They are not completions. */
  abandonedTransferIds?: readonly string[];
  /** Bounded correlations, not guest snapshots. The current consent snapshot
   * reconstructs exact local values when cleanup is attempted. */
  completedTransfers?: readonly GuestTransferReceipt[];
}

export interface SyncTransport { sync(request: SyncRequest): Promise<SyncResponse>; }
export interface SyncCoordinator {
  observeIdentity(identity: SyncIdentity): void;
  isIdentityRejected(identity: SyncIdentity): boolean;
  observeLocalSnapshot(snapshot: SyncSnapshot, cause: 'local' | 'timer'): void;
  subscribe(listener: (status: SyncStatus) => void): () => void;
  getStatus(): SyncStatus;
  getDurableState(): SyncDurableState | null;
  getConfirmedTaskRevision(uid: string, taskId: string): number | undefined;
  /** An unpinned legacy receipt becomes ineligible once any authoritative deletion is observed. */
  isTaskRevisionSuperseded(uid: string, taskId: string, revision?: number): boolean;
  getGuestTransferCompletion(input: { uid: string; generation: number; transferId: string }): { uid: string; generation: number; transferId: string; acknowledgements: readonly GuestTransferAck[] } | null;
  getGuestTransferCompletionForCurrent(snapshot: SyncSnapshot, input: { uid: string; generation: number; transferId: string }): Promise<{ uid: string; generation: number; transferId: string; acknowledgements: readonly GuestTransferAck[] } | null>;
  /** Starts an explicitly confirmed, create-only guest import. It never reads or deletes guest storage. */
  transferGuestSnapshot(snapshot: SyncSnapshot, consent: { uid: string; generation: number; transferId?: string }): Promise<void>;
  /** Explicitly resumes only the immutable batches of an existing consent root. */
  resumeGuestTransfer(currentSnapshot: SyncSnapshot, consent: { uid: string; generation: number; transferId: string }): Promise<void>;
  /** Ends only a Resume which just received a terminal RESYNC_REQUIRED response. */
  endGuestTransfer(input: { uid: string; generation: number; transferId: string }): Promise<void>;
  /** Removes digest-only cleanup evidence after TaskProvider commits local cleanup. */
  acknowledgeGuestCleanup(input: { uid: string; generation: number; transferId: string }): Promise<void>;
  /** Resolves a recorded real conflict only when the displayed account generation and revision still match. */
  resolveConflict(input: { operationId: string; strategy: 'local' | 'server' | 'both'; uid: string; generation: number; serverRevision: number; latestOperationId?: string; entity?: SyncEntity; entityId?: string }): Promise<void>;
  /** Explicitly copies a retention-expired task under a fresh id; it never recreates the old server record. */
  resolveExpiredTask(input: { operationId: string; uid: string; generation: number }): Promise<void>;
  retry(): Promise<void>;
  dispose(): void;
}

export interface SyncCoordinatorOptions {
  transport: SyncTransport;
  deviceId: string | (() => string);
  load: (uid: string) => Promise<SyncDurableState | null>;
  /** A durable adapter may return the atomically reconciled account state.  Void
   * remains valid for existing adapters and focused coordinator fixtures. */
  save: (uid: string, state: SyncDurableState, base?: SyncDurableState | null) => Promise<void | SyncDurableState>;
  /** Serializes explicit guest-transfer work across tabs. Production must supply
   * a fail-closed Web Lock adapter; focused coordinator fixtures may omit it. */
  withGuestTransferLock?: <T>(uid: string, callback: () => Promise<T> | T) => Promise<T>;
  applyRemote: (snapshot: SyncSnapshot) => void;
  clearRemote: () => void;
  now?: () => string;
  requestId?: () => string;
}

const key = (entity: string, id: string) => `${entity}:${id}`;
const requestId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const MAX_SYNC_REQUEST_BYTES = 512 * 1024;
const MAX_WIRE_CURSOR_LENGTH = 2048;
const GUEST_BUDGET_REQUEST_ID = 'a'.repeat(MAX_ID_LENGTH);
// JSON's six-byte control escape is wider than an ordinary UTF-8 cursor.
const GUEST_BUDGET_CURSOR = '\u0000'.repeat(MAX_WIRE_CURSOR_LENGTH);

/** The service limits the encoded wire envelope, not a character or operation
 * count. Keep this beside request construction so both ordinary and explicit
 * guest delivery account for UTF-8, cursor, request and transfer overhead. */
function encodedRequestBytes(request: SyncRequest): number {
  return new TextEncoder().encode(JSON.stringify(encodeSyncRequest(request))).byteLength;
}

function requestFits(request: SyncRequest): boolean {
  try { return encodedRequestBytes(request) <= MAX_SYNC_REQUEST_BYTES; } catch { return false; }
}

/** Keep unsendable legacy records local while validating with the canonical wire contract. */
function isInvalidWireOperation(operation: SyncOperation): boolean {
  try {
    encodeSyncRequest({
      protocolVersion: 1,
      requestId: GUEST_BUDGET_REQUEST_ID,
      expectedUid: GUEST_BUDGET_REQUEST_ID,
      deviceId: GUEST_BUDGET_REQUEST_ID,
      cursor: null,
      operations: [operation],
    });
    return false;
  } catch {
    return true;
  }
}

/** The durable account projection is a business-only copy: no push transport or audio data. */
function businessSnapshot(snapshot: SyncSnapshot): SyncSnapshot {
  const portable = createPortableTaskSnapshot(snapshot.tasks, snapshot.reminders, snapshot.todos);
  const restored = restorePortableTaskSnapshot(portable);
  if (!restored) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
  return { ...restored, workspaceEntries: snapshot.workspaceEntries.map((workspace) => ({ id: workspace.id, label: workspace.label })) };
}

function observedSupersededTaskRevisions(changes: readonly SyncChange[]): Record<string, number> {
  const boundaries: Record<string, number> = {};
  for (const change of changes) {
    if (change.entity !== 'task') continue;
    let supersededThrough = change.revision;
    if (!change.deleted) {
      const first = change.firstLiveRevision;
      if (first === undefined || !Number.isSafeInteger(first) || first <= 1 || first > change.revision) continue;
      // A live lifetime starts at this revision, so only lower proofs are stale.
      supersededThrough = first - 1;
    }
    const taskKey = key('task', change.entityId);
    boundaries[taskKey] = Math.max(boundaries[taskKey] ?? 0, supersededThrough);
  }
  return boundaries;
}

function correlateSyncConflicts(conflicts: readonly SyncConflict[], sent: ReadonlyMap<string, SyncOperation>): RecordedSyncConflict[] {
  return conflicts.flatMap(({ operationId, entityId, baseRevision, serverRecord }) => {
    const operation = sent.get(operationId);
    if (!operation || operation.entityId !== entityId || operation.baseRevision !== baseRevision
      || serverRecord.entity !== operation.entity || serverRecord.entityId !== entityId) return [];
    return [{ operation, serverRecord }];
  });
}

function taskConflictTombstone(conflict: RecordedSyncConflict): TombstoneSyncChange | undefined {
  const operation = conflict?.operation;
  const serverRecord = conflict?.serverRecord;
  if (operation?.entity === 'task' && serverRecord?.entity === 'task' && serverRecord.deleted === true
    && serverRecord.entityId === operation.entityId && serverRecord.revision !== operation.baseRevision
    && Number.isSafeInteger(serverRecord.revision) && serverRecord.revision > 0) return serverRecord;
}

function observedTaskConflictDeletions(conflicts: readonly RecordedSyncConflict[] | null | undefined): Record<string, number> {
  return observedSupersededTaskRevisions((conflicts ?? []).flatMap((conflict) => {
    const tombstone = taskConflictTombstone(conflict);
    return tombstone ? [tombstone] : [];
  }));
}

function wasTaskRevisionSuperseded(state: SyncDurableState, taskId: string, revision: number | undefined): boolean {
  const deletedAtRevision = state.taskDeletionRevisions?.[key('task', taskId)];
  if (typeof deletedAtRevision === 'number' && Number.isSafeInteger(deletedAtRevision) && deletedAtRevision > 0
    && (revision === undefined || deletedAtRevision >= revision)) return true;
  // A conflict persisted before deletion boundaries were recorded still
  // carries the validated task identity and server tombstone.
  return (state.conflicts ?? []).some((conflict) => {
    const tombstone = taskConflictTombstone(conflict);
    return tombstone?.entityId === taskId && (revision === undefined || tombstone.revision >= revision);
  });
}

function retainTaskDeletionRevisions(
  completeProjections: readonly (SyncSnapshot | null | undefined)[] | undefined,
  ...sources: readonly (Record<string, number> | undefined)[]
): Record<string, number> | undefined {
  if (sources.every((source) => !source || Object.keys(source).length === 0)) return undefined;
  // Incomplete pages can temporarily remove both a task and its reminder.
  // Prune only with a complete view, retaining the prior view while its
  // callers may still be handling receipts.
  const relevantTaskKeys = new Set<string>();
  for (const snapshot of completeProjections ?? []) {
    for (const task of snapshot?.tasks ?? []) relevantTaskKeys.add(key('task', task.id));
    for (const reminder of snapshot?.reminders ?? []) {
      if (reminder.kind === 'scheduled' && !reminder.deleted && reminder.taskId !== undefined) relevantTaskKeys.add(key('task', reminder.taskId));
    }
  }
  const retained: Record<string, number> = {};
  for (const source of sources) {
    for (const [taskKey, revision] of Object.entries(source ?? {})) {
      if (completeProjections && !relevantTaskKeys.has(taskKey)) continue;
      if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision > (retained[taskKey] ?? 0)) retained[taskKey] = revision;
    }
  }
  return Object.keys(retained).length ? retained : undefined;
}

function applyChanges(snapshot: SyncSnapshot | null, changes: readonly SyncChange[]): SyncSnapshot {
  const next: SyncSnapshot = snapshot ? structuredClone(snapshot) : { formatVersion: 2, tasks: [], reminders: [], todos: [], workspaceEntries: [...DEFAULT_WORKSPACES] };
  const apply = <T extends { id: string }>(entity: SyncEntity, values: T[], change: SyncChange) => {
    const index = values.findIndex((value) => value.id === change.entityId);
    if (change.deleted) { if (index >= 0) values.splice(index, 1); return; }
    if (change.entity !== entity) return;
    const payload = change.payload as unknown as T;
    if (index >= 0) values[index] = payload; else values.push(payload);
  };
  const applyValue = <T extends { id: string }>(values: T[], entityId: string, value: T) => {
    const index = values.findIndex((entry) => entry.id === entityId);
    if (index >= 0) values[index] = value; else values.push(value);
  };
  changes.forEach((change) => {
    if (change.deleted) {
      if (change.entity === 'task') apply('task', next.tasks, change);
      else if (change.entity === 'todo') apply('todo', next.todos, change);
      else if (change.entity === 'reminder') apply('reminder', next.reminders, change);
      else apply('workspace', next.workspaceEntries as WorkspaceEntry[], change);
      return;
    }
    if (change.entity === 'task' && !change.deleted) {
      applyValue(next.tasks, change.entityId, { ...change.payload, reminders: [] });
    }
    else if (change.entity === 'todo') apply('todo', next.todos, change);
    else if (change.entity === 'reminder' && !change.deleted) {
      if (change.payload.kind === 'legacy-marker') {
        if (change.payload.markerId === undefined || change.payload.taskId === undefined) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
        applyValue(next.reminders, change.entityId, { id: change.payload.id, markerId: change.payload.markerId, taskId: change.payload.taskId, enabled: change.payload.enabled, kind: 'legacy-marker', remote: { state: change.payload.state } });
      }
      else {
        if (change.payload.schedule === undefined) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
        const { state, kind: _kind, ...payload } = change.payload;
        void _kind;
        applyValue(next.reminders, change.entityId, { ...payload, kind: 'scheduled', schedule: change.payload.schedule, remote: { state } });
      }
    }
    else apply('workspace', next.workspaceEntries as WorkspaceEntry[], change);
  });
  return next;
}

function reconcileSnapshotByRevision(base: SyncDurableState | null, current: SyncDurableState, incoming: SyncDurableState, incomingAdvanced: boolean): SyncSnapshot | null {
  const primary = incomingAdvanced ? incoming : current;
  const secondary = incomingAdvanced ? current : incoming;
  const source = primary.snapshot ?? secondary.snapshot;
  if (!source) return null;
  const merge = <T extends { id: string }>(entity: SyncEntity, currentRows: readonly T[], incomingRows: readonly T[], primaryValues: readonly T[], secondaryValues: readonly T[], baseRows: readonly T[]): T[] => {
    const baseValues = new Map(baseRows.map((value) => [value.id, value]));
    const currentValues = new Map(currentRows.map((value) => [value.id, value]));
    const incomingValues = new Map(incomingRows.map((value) => [value.id, value]));
    const primaryIds = new Set(primaryValues.map((value) => value.id));
    const order = [...primaryValues.map((value) => value.id), ...secondaryValues.map((value) => value.id).filter((entityId) => !primaryIds.has(entityId))];
    return order.flatMap((entityId) => {
      const recordKey = key(entity, entityId);
      const currentRevision = current.revisions[recordKey];
      const incomingRevision = incoming.revisions[recordKey];
      const currentValue = currentValues.get(entityId);
      const incomingValue = incomingValues.get(entityId);
      if ((currentRevision ?? -1) > (incomingRevision ?? -1)) return currentValue === undefined ? [] : [currentValue];
      if ((incomingRevision ?? -1) > (currentRevision ?? -1)) return incomingValue === undefined ? [] : [incomingValue];
      // At an equal (or absent) revision, keep the established primary source
      // unless only the current projection changed from the common base. This
      // retains a peer's local pending/delete view without fabricating a merge.
      const baseValue = baseValues.get(entityId);
      if (JSON.stringify(currentValue) !== JSON.stringify(baseValue) && JSON.stringify(incomingValue) === JSON.stringify(baseValue)) {
        return currentValue === undefined ? [] : [currentValue];
      }
      const preferred = primary === incoming ? incomingValue : currentValue;
      return preferred === undefined ? [] : [preferred];
    });
  };
  return structuredClone({
    ...source,
    tasks: merge('task', current.snapshot?.tasks ?? [], incoming.snapshot?.tasks ?? [], primary.snapshot?.tasks ?? [], secondary.snapshot?.tasks ?? [], base?.snapshot?.tasks ?? []),
    todos: merge('todo', current.snapshot?.todos ?? [], incoming.snapshot?.todos ?? [], primary.snapshot?.todos ?? [], secondary.snapshot?.todos ?? [], base?.snapshot?.todos ?? []),
    reminders: merge('reminder', current.snapshot?.reminders ?? [], incoming.snapshot?.reminders ?? [], primary.snapshot?.reminders ?? [], secondary.snapshot?.reminders ?? [], base?.snapshot?.reminders ?? []),
    workspaceEntries: merge('workspace', current.snapshot?.workspaceEntries ?? [], incoming.snapshot?.workspaceEntries ?? [], primary.snapshot?.workspaceEntries ?? [], secondary.snapshot?.workspaceEntries ?? [], base?.snapshot?.workspaceEntries ?? []),
  });
}

function pendingProjection(snapshot: SyncSnapshot | null, operations: readonly SyncOperation[]): SyncSnapshot {
  const source = snapshot ?? { formatVersion: 2 as const, tasks: [], reminders: [], todos: [], workspaceEntries: [...DEFAULT_WORKSPACES] };
  const pendingIds = new Set(operations.filter((operation) => operation.kind === 'upsert').map((operation) => key(operation.entity, operation.entityId)));
  const retainedWorkspaceIds = new Set(['all', ...DEFAULT_WORKSPACES.map((workspace) => workspace.id)]);
  const workspaceEntries = source.workspaceEntries.filter((item) => retainedWorkspaceIds.has(item.id) || pendingIds.has(key('workspace', item.id)));
  DEFAULT_WORKSPACES.forEach((workspace) => {
    if (!workspaceEntries.some((item) => item.id === workspace.id)) workspaceEntries.push({ ...workspace });
  });
  return {
    ...source,
    tasks: source.tasks.filter((item) => pendingIds.has(key('task', item.id))),
    todos: source.todos.filter((item) => pendingIds.has(key('todo', item.id))),
    reminders: source.reminders.filter((item) => pendingIds.has(key('reminder', item.id))),
    workspaceEntries,
  };
}

function changedIds<T extends { operationId: string }>(base: readonly T[] | undefined, next: readonly T[] | undefined): { added: T[]; removed: string[] } {
  const before = new Map((base ?? []).map((entry) => [entry.operationId, entry]));
  const after = new Map((next ?? []).map((entry) => [entry.operationId, entry]));
  return {
    added: [...after.values()].filter((entry) => !before.has(entry.operationId)),
    removed: [...before.keys()].filter((operationId) => !after.has(operationId)),
  };
}

function reconcileIds(base: readonly string[] | undefined, current: readonly string[] | undefined, incoming: readonly string[] | undefined, pending: readonly SyncOperation[]): string[] {
  const delta = changedIds((base ?? []).map((operationId) => ({ operationId })), (incoming ?? []).map((operationId) => ({ operationId })));
  const values = new Set(current ?? []);
  delta.removed.forEach((operationId) => values.delete(operationId));
  delta.added.forEach(({ operationId }) => values.add(operationId));
  const valid = new Set(pending.map((operation) => operation.operationId));
  return [...values].filter((operationId) => valid.has(operationId));
}

function reconcileEntries<T>(base: readonly T[] | undefined, current: readonly T[] | undefined, incoming: readonly T[] | undefined, id: (entry: T) => string): T[] {
  const before = new Map((base ?? []).map((entry) => [id(entry), entry]));
  const next = new Map((incoming ?? []).map((entry) => [id(entry), entry]));
  const values = new Map((current ?? []).map((entry) => [id(entry), entry]));
  before.forEach((_entry, entryId) => { if (!next.has(entryId)) values.delete(entryId); });
  next.forEach((entry, entryId) => { if (!before.has(entryId)) values.set(entryId, structuredClone(entry)); });
  return [...values.values()];
}

function reconcileCreationAcknowledgements(base: readonly CreationAcknowledgement[] | undefined, current: readonly CreationAcknowledgement[] | undefined, incoming: readonly CreationAcknowledgement[] | undefined): CreationAcknowledgement[] {
  const currentById = new Map((current ?? []).map((entry) => [entry.operationId, entry]));
  const incomingById = new Map((incoming ?? []).map((entry) => [entry.operationId, entry]));
  return reconcileEntries(base, current, incoming, (entry) => entry.operationId).map((entry) => {
    const materializedDeleteOperationId = currentById.get(entry.operationId)?.materializedDeleteOperationId
      ?? incomingById.get(entry.operationId)?.materializedDeleteOperationId;
    return materializedDeleteOperationId ? { ...entry, materializedDeleteOperationId } : entry;
  });
}

function provenGuestTransferProgress(transfer: NonNullable<SyncDurableState['guestTransfer']>): NonNullable<SyncDurableState['guestTransfer']> {
  const expected = new Map(transfer.batches.flatMap((batch) => batch.operations.map((operation) => [operation.operationId, operation] as const)));
  const acknowledgements = new Map<string, Omit<GuestTransferAck, 'transferredValue'>>();
  (transfer.acknowledgements ?? []).forEach((acknowledgement) => {
    const operation = expected.get(acknowledgement.operationId);
    if (operation?.entity === acknowledgement.entity && operation.entityId === acknowledgement.entityId) {
      const previous = acknowledgements.get(acknowledgement.operationId);
      if (!previous || acknowledgement.revision > previous.revision) acknowledgements.set(acknowledgement.operationId, acknowledgement);
    }
  });
  let nextBatch = 0;
  for (const batch of transfer.batches) {
    if (!batch.operations.every((operation) => acknowledgements.has(operation.operationId))) break;
    nextBatch += 1;
  }
  return { ...transfer, nextBatch, acknowledgements: [...acknowledgements.values()] };
}

function reconcileGuestTransferProgress(base: SyncDurableState['guestTransfer'], current: NonNullable<SyncDurableState['guestTransfer']>, incoming: NonNullable<SyncDurableState['guestTransfer']>, resolvedConflictIds: ReadonlySet<string>): NonNullable<SyncDurableState['guestTransfer']> {
  // ACKs are the only delivery proof, but an explicit conflict decision is
  // also authoritative: a stale Resume must not put its removed guest row
  // back into the immutable root batch.
  const baseOperationIds = new Set(base?.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)) ?? []);
  const incomingOperationIds = new Set(incoming.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)));
  const removedOperationIds = new Set([...resolvedConflictIds].filter((operationId) => baseOperationIds.has(operationId) && !incomingOperationIds.has(operationId)));
  const batches = current.batches
    .map((batch) => ({ ...batch, operations: batch.operations.filter((operation) => !removedOperationIds.has(operation.operationId)) }))
    .filter((batch) => batch.operations.length > 0);
  const liveOperationIds = new Set(batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)));
  const acknowledgements = [...(current.acknowledgements ?? []), ...(incoming.acknowledgements ?? [])]
    .filter((acknowledgement) => liveOperationIds.has(acknowledgement.operationId));
  return provenGuestTransferProgress({ ...current, batches, acknowledgements, cleanupDigests: current.cleanupDigests?.filter((entry) => liveOperationIds.has(entry.operationId)) });
}

function liveConflicts(conflicts: readonly { operation: SyncOperation; serverRecord: SyncChange }[], pending: readonly SyncOperation[], guestTransfer?: SyncDurableState['guestTransfer']): readonly { operation: SyncOperation; serverRecord: SyncChange }[] {
  const liveOperationIds = new Set([
    ...pending.map((operation) => operation.operationId),
    ...(guestTransfer?.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)) ?? []),
  ]);
  const newestByOperationId = new Map<string, { operation: SyncOperation; serverRecord: SyncChange }>();
  conflicts.forEach((conflict) => {
    if (!liveOperationIds.has(conflict.operation.operationId)) return;
    const existing = newestByOperationId.get(conflict.operation.operationId);
    if (!existing || conflict.serverRecord.revision > existing.serverRecord.revision) newestByOperationId.set(conflict.operation.operationId, conflict);
  });
  return [...newestByOperationId.values()];
}

function sameGuestTransferDefinition(left: NonNullable<SyncDurableState['guestTransfer']>, right: NonNullable<SyncDurableState['guestTransfer']>): boolean {
  return left.rootTransferId === right.rootTransferId
    && left.sourceDigest === right.sourceDigest
    && JSON.stringify(left.batches) === JSON.stringify(right.batches);
}

function guestTransferReceipt(transfer: NonNullable<SyncDurableState['guestTransfer']>, generation: number, acknowledgements: readonly Omit<GuestTransferAck, 'transferredValue'>[] = transfer.acknowledgements ?? []): GuestTransferReceipt | null {
  const proven = provenGuestTransferProgress({ ...transfer, acknowledgements });
  const acknowledgedIds = new Set((proven.acknowledgements ?? []).map((entry) => entry.operationId));
  if (acknowledgedIds.size === 0) return null;
  return {
    rootTransferId: proven.rootTransferId,
    generation,
    sourceDigest: proven.sourceDigest,
    acknowledgements: proven.acknowledgements ?? [],
    cleanupDigests: (proven.cleanupDigests ?? []).filter((entry) => acknowledgedIds.has(entry.operationId)),
  };
}

function sameOperationExceptBaseRevision(left: SyncOperation, right: SyncOperation): boolean {
  if (left.kind !== right.kind || left.operationId !== right.operationId || left.entity !== right.entity || left.entityId !== right.entityId || left.occurredAt !== right.occurredAt) return false;
  return left.kind === 'delete' || (right.kind === 'upsert' && JSON.stringify(left.payload) === JSON.stringify(right.payload));
}

function rebasePendingOperation(base: SyncOperation | undefined, current: SyncOperation, incoming: SyncOperation | undefined): SyncOperation {
  if (!base || !incoming || JSON.stringify(base) === JSON.stringify(incoming) || !sameOperationExceptBaseRevision(base, incoming) || !sameOperationExceptBaseRevision(current, incoming)) return current;
  const revision = Math.max(current.baseRevision ?? 0, incoming.baseRevision ?? 0);
  return current.kind === 'delete' ? { ...current, baseRevision: revision } : { ...current, baseRevision: revision || null };
}

/**
 * Reconcile a stale tab's delta with the latest durable account state.  The
 * caller supplies the state it last read/wrote as `base`; unchanged fields
 * therefore cannot put an ACKed or explicitly resolved operation back.
 */
export function reconcileSyncDurableState(base: SyncDurableState | null, current: SyncDurableState | null, incoming: SyncDurableState): SyncDurableState {
  if (!current) return structuredClone(incoming);
  if (current.uid !== incoming.uid || (base && (base.uid !== incoming.uid || base.deviceId !== incoming.deviceId))) {
    throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
  }
  // The ordinary (one tab) case must retain exact semantics: ACKs clear
  // blocks/transfers and an empty snapshot is a real server baseline.
  if (base && JSON.stringify(base) === JSON.stringify(current)) return structuredClone(incoming);
  const pendingDelta = changedIds(base?.pending, incoming.pending);
  const currentPendingDelta = changedIds(base?.pending, current.pending);
  const basePending = new Map((base?.pending ?? []).map((operation) => [operation.operationId, operation]));
  const valueFor = (source: SyncSnapshot | null | undefined, entity: SyncEntity, entityId: string): unknown => {
    const values = entity === 'task' ? source?.tasks : entity === 'todo' ? source?.todos : entity === 'reminder' ? source?.reminders : source?.workspaceEntries;
    return values?.find((value) => value.id === entityId);
  };
  // An expired-task recovery replaces an intentionally blocked operation with
  // one fresh-id copy.  It is an explicit user decision, unlike a peer ACK,
  // so a stale tab must not put that original back into the outbox.  Conversely
  // a changed blocked payload is a new local edit: reject the stale recovery
  // rather than copying data the user did not choose to recover.
  const baseExpiredCopies = new Map((base?.expiredTaskCopies ?? []).map((entry) => [entry.originalOperationId, entry]));
  const currentExpiredCopies = new Map((current.expiredTaskCopies ?? []).map((entry) => [entry.originalOperationId, entry]));
  const incomingRecoveries = (incoming.expiredTaskCopies ?? []).filter((entry) => !baseExpiredCopies.has(entry.originalOperationId));
  const rejectedRecoveryIds = new Set<string>();
  const rejectedRecoveryKeys = new Set<string>();
  const recoveredOperationIds = new Set<string>();
  incomingRecoveries.forEach((recovery) => {
    const existingRecovery = currentExpiredCopies.get(recovery.originalOperationId);
    const currentOriginal = current.pending.find((operation) => operation.operationId === recovery.originalOperationId);
    const originalKey = key(recovery.originalOperation.entity, recovery.originalOperation.entityId);
    const baseOriginal = basePending.get(recovery.originalOperationId);
    const baseValue = valueFor(base?.snapshot, recovery.originalOperation.entity, recovery.originalOperation.entityId);
    const currentValue = valueFor(current.snapshot, recovery.originalOperation.entity, recovery.originalOperation.entityId);
    const basePendingForEntity = (base?.pending ?? []).filter((operation) => key(operation.entity, operation.entityId) === originalKey);
    const currentPendingForEntity = current.pending.filter((operation) => key(operation.entity, operation.entityId) === originalKey);
    const peerChangedEntity = JSON.stringify(baseValue) !== JSON.stringify(currentValue)
      || (base?.revisions[originalKey] ?? 0) !== (current.revisions[originalKey] ?? 0)
      || JSON.stringify(basePendingForEntity) !== JSON.stringify(currentPendingForEntity);
    // The archive may intentionally contain a newer local edit made before the
    // user confirmed recovery.  Validate the peer-visible base/current record
    // instead: a concurrent same-entity edit, delete, ACK, or prior recovery
    // must leave the current canonical state untouched and reject this stale
    // confirmation rather than deleting or uploading against the old identity.
    if (existingRecovery
      || !baseOriginal
      || !currentOriginal
      || !current.blockedOperationIds?.includes(recovery.originalOperationId)
      || !sameOperationExceptBaseRevision(baseOriginal, currentOriginal)
      || peerChangedEntity) {
      rejectedRecoveryIds.add(recovery.originalOperationId);
      rejectedRecoveryKeys.add(originalKey);
      return;
    }
    recoveredOperationIds.add(recovery.originalOperationId);
  });
  const rejectedCopyOperationIds = new Set(incomingRecoveries
    .filter((recovery) => rejectedRecoveryIds.has(recovery.originalOperationId))
    .map((recovery) => recovery.copyOperationId));
  // A recovery deliberately consumes the whole local chain for its task. If a
  // stale recovery is rejected, its removed peers are still live in the newer
  // writer and must remain pending rather than being mistaken for ACKs.
  const currentPendingIds = new Set(current.pending.map((operation) => operation.operationId));
  const effectiveRemovedOperationIds = new Set(pendingDelta.removed.filter((operationId) => {
    const operation = basePending.get(operationId);
    return !rejectedRecoveryIds.has(operationId)
      && !(operation && currentPendingIds.has(operationId) && rejectedRecoveryKeys.has(key(operation.entity, operation.entityId)));
  }));
  const settled = new Set(current.settledOperationIds ?? []);
  effectiveRemovedOperationIds.forEach((operationId) => settled.add(operationId));
  const incomingPending = new Map(incoming.pending.map((operation) => [operation.operationId, operation]));
  const pending = current.pending
    .filter((operation) => !effectiveRemovedOperationIds.has(operation.operationId)
      || (current.blockedOperationIds?.includes(operation.operationId) && !recoveredOperationIds.has(operation.operationId)))
    .map((operation) => rebasePendingOperation(basePending.get(operation.operationId), operation, incomingPending.get(operation.operationId)));
  const existing = new Set(pending.map((operation) => operation.operationId));
  pendingDelta.added.forEach((operation) => {
    if (!settled.has(operation.operationId) && !rejectedCopyOperationIds.has(operation.operationId) && !existing.has(operation.operationId)) {
      pending.push(structuredClone(operation));
      existing.add(operation.operationId);
    }
  });
  const baseDeferred = new Map((base?.deferredDeletes ?? []).map((entry) => [entry.creationOperationId, entry]));
  const incomingDeferred = new Map((incoming.deferredDeletes ?? []).map((entry) => [entry.creationOperationId, entry]));
  const removedDeferred = [...baseDeferred.keys()].filter((operationId) => !incomingDeferred.has(operationId));
  const addedDeferred = [...incomingDeferred.values()].filter((entry) => !baseDeferred.has(entry.creationOperationId));
  const deferredDeletes = [...(current.deferredDeletes ?? [])].filter((entry) => !removedDeferred.includes(entry.creationOperationId));
  const deferredIds = new Set(deferredDeletes.map((entry) => entry.creationOperationId));
  addedDeferred.forEach((entry) => {
    if (!deferredIds.has(entry.creationOperationId)) deferredDeletes.push(structuredClone(entry));
  });
  const creationAcknowledgements = reconcileCreationAcknowledgements(base?.creationAcknowledgements, current.creationAcknowledgements, incoming.creationAcknowledgements)
    .slice(-500);
  // A delete synthesized from a just-observed create receipt is not the same
  // as an explicit delete at that revision. If the other writer independently
  // added an edit after the common pre-ACK base, retain that original deferred
  // intent rather than letting the synthesized delete hide the edit. The
  // provenance checks deliberately exclude an already-ACKed base and a
  // same-writer edit/delete pair.
  const reconcileMaterializedDelete = (
    deleteBranch: readonly SyncOperation[],
    deleteBranchAcknowledgements: readonly CreationAcknowledgement[] | undefined,
    peerBranch: readonly SyncOperation[],
  ): void => {
    deleteBranch.forEach((operation) => {
      if (operation.kind !== 'delete' || basePending.has(operation.operationId) || peerBranch.some((candidate) => candidate.operationId === operation.operationId)) return;
      const acknowledgement = deleteBranchAcknowledgements?.find((entry) => entry.materializedDeleteOperationId === operation.operationId
        && entry.entity === operation.entity && entry.entityId === operation.entityId && entry.revision === operation.baseRevision);
      const originalCreate = acknowledgement ? basePending.get(acknowledgement.operationId) : undefined;
      const originalDeferred = acknowledgement ? baseDeferred.get(acknowledgement.operationId) : undefined;
      const deferredIntent = acknowledgement
        ? originalDeferred ?? { entity: operation.entity, entityId: operation.entityId, creationOperationId: acknowledgement.operationId, occurredAt: operation.occurredAt }
        : undefined;
      const baseAlreadyAcknowledged = acknowledgement && base?.creationAcknowledgements?.some((entry) => entry.operationId === acknowledgement.operationId);
      const hasNewUpsertOnDeleteBranch = acknowledgement !== undefined && deleteBranch.some((candidate) => candidate.kind === 'upsert'
        && candidate.entity === operation.entity && candidate.entityId === operation.entityId && candidate.baseRevision === acknowledgement.revision
        && !basePending.has(candidate.operationId));
      const hasIndependentPeerEdit = acknowledgement !== undefined && peerBranch.some((candidate) => candidate.kind === 'upsert'
        && candidate.entity === operation.entity && candidate.entityId === operation.entityId && candidate.baseRevision === acknowledgement.revision
        && !basePending.has(candidate.operationId) && !deleteBranch.some((deleteCandidate) => deleteCandidate.operationId === candidate.operationId));
      if (!acknowledgement || !originalCreate || originalCreate.kind !== 'upsert' || originalCreate.baseRevision !== null
        || !deferredIntent || (originalDeferred && originalDeferred.occurredAt !== operation.occurredAt) || baseAlreadyAcknowledged || hasNewUpsertOnDeleteBranch || !hasIndependentPeerEdit) return;
      const pendingIndex = pending.findIndex((candidate) => candidate.operationId === operation.operationId);
      if (pendingIndex === -1) return;
      pending.splice(pendingIndex, 1);
      if (!deferredIds.has(acknowledgement.operationId)) {
        deferredDeletes.push(structuredClone(deferredIntent));
        deferredIds.add(acknowledgement.operationId);
      }
    });
  };
  reconcileMaterializedDelete(incoming.pending, incoming.creationAcknowledgements, current.pending);
  reconcileMaterializedDelete(current.pending, current.creationAcknowledgements, incoming.pending);
  const baseCleanResync = base?.cleanResync;
  const currentCleanResync = current.cleanResync;
  const incomingCleanResync = incoming.cleanResync;
  let cleanResync = currentCleanResync ?? incomingCleanResync;
  let cleanSource: SyncDurableState | null = null;
  if (currentCleanResync && incomingCleanResync) {
    if (currentCleanResync.id === incomingCleanResync.id) {
      if (currentCleanResync.phase !== incomingCleanResync.phase) {
        cleanSource = currentCleanResync.phase === 'completed' ? current : incoming;
        cleanResync = cleanSource.cleanResync;
      }
      // Equal-generation writes are normal refreshes. Their revisions and
      // cursors must use ordinary reconciliation rather than freezing the
      // first clean baseline forever.
    } else if (currentCleanResync.id === baseCleanResync?.id) {
      cleanSource = incoming;
      cleanResync = incomingCleanResync;
    } else if (incomingCleanResync.id === baseCleanResync?.id) {
      cleanSource = current;
      cleanResync = currentCleanResync;
    } else {
      // Two independent resets have no causal order. Retain the durable
      // current baseline and its pending operations; never sort random IDs or
      // publish the other reset's partial projection.
      cleanSource = current;
      cleanResync = currentCleanResync;
    }
  } else if (currentCleanResync) {
    cleanResync = currentCleanResync;
    // An old writer without the marker cannot supersede this baseline.
    cleanSource = current;
  } else if (incomingCleanResync) {
    cleanResync = incomingCleanResync;
    cleanSource = incoming;
  }
  const revisions: Record<string, number> = cleanSource ? { ...cleanSource.revisions } : { ...current.revisions };
  if (!cleanSource) Object.entries(incoming.revisions).forEach(([entry, revision]) => { revisions[entry] = Math.max(revisions[entry] ?? 0, revision); });
  const incomingAdvanced = incoming.cursor !== (base?.cursor ?? null);
  let snapshot = cleanSource ? structuredClone(cleanSource.snapshot) : reconcileSnapshotByRevision(base, current, incoming, incomingAdvanced);
  // Rebase each tab's newly-added outbox operations onto the selected verified
  // server baseline.  Do not reapply operations recorded as settled by either
  // writer.
  const additions = [...currentPendingDelta.added, ...pendingDelta.added].filter((operation, index, all) => pending.some((retained) => retained.operationId === operation.operationId)
    && !settled.has(operation.operationId)
    && !rejectedCopyOperationIds.has(operation.operationId)
    && all.findIndex((candidate) => candidate.operationId === operation.operationId) === index);
  if (snapshot && additions.length) snapshot = applyChanges(snapshot, additions.map((operation) => acknowledgedChange(operation, incoming.revisions[key(operation.entity, operation.entityId)] ?? current.revisions[key(operation.entity, operation.entityId)] ?? 0)));
  const replaceValue = (source: SyncSnapshot, entity: SyncEntity, entityId: string, value: unknown): SyncSnapshot => {
    const replace = <T extends { id: string }>(values: readonly T[]) => value === undefined
      ? values.filter((entry) => entry.id !== entityId)
      : [...values.filter((entry) => entry.id !== entityId), structuredClone(value) as T];
    if (entity === 'task') return { ...source, tasks: replace(source.tasks) };
    if (entity === 'todo') return { ...source, todos: replace(source.todos) };
    if (entity === 'reminder') return { ...source, reminders: replace(source.reminders) };
    return { ...source, workspaceEntries: replace(source.workspaceEntries) };
  };
  // A server/both decision is a deliberate projection change.  Its cursor can
  // equal the base cursor, so reapply the accepted record over a concurrent
  // peer snapshot; never replace a record for which that peer has proved a
  // newer revision.
  if (snapshot && base) {
    (base.conflicts ?? [])
      .filter((conflict) => !(incoming.conflicts ?? []).some((entry) => entry.operation.operationId === conflict.operation.operationId))
      .forEach((conflict) => {
        const serverKey = key(conflict.serverRecord.entity, conflict.serverRecord.entityId);
        const acceptedRevision = incoming.revisions[serverKey];
        const baseRevision = base.revisions[serverKey] ?? 0;
        const currentRevision = current.revisions[serverKey] ?? 0;
        // A local decision removes the rejected operation and adds one fresh
        // same-record operation rebased to the displayed server revision. When
        // that decision arrives from the other tab, its snapshot already
        // contains the chosen local value; replaying the older server record
        // would overwrite it merely because this tab saved an unrelated peer.
        const incomingKeptLocal = pendingDelta.added.some((operation) => operation.entity === conflict.operation.entity
          && operation.entityId === conflict.operation.entityId
          && operation.baseRevision === conflict.serverRecord.revision);
        if (acceptedRevision === undefined || acceptedRevision < conflict.serverRecord.revision || acceptedRevision <= baseRevision || currentRevision > conflict.serverRecord.revision || incomingKeptLocal) return;
        snapshot = applyChanges(snapshot!, [conflict.serverRecord]);
      });
  }
  // A racing tab may have already committed one recovery.  Do not surface the
  // stale contender's second copy merely because its snapshot arrived later.
  if (snapshot && rejectedCopyOperationIds.size) {
    incomingRecoveries
      .filter((recovery) => rejectedRecoveryIds.has(recovery.originalOperationId))
      .forEach((recovery) => {
        snapshot = replaceValue(snapshot!, 'task', recovery.copyTaskId, valueFor(current.snapshot, 'task', recovery.copyTaskId));
      });
  }
  if (snapshot && recoveredOperationIds.size) {
    incomingRecoveries
      .filter((recovery) => recoveredOperationIds.has(recovery.originalOperationId))
      .forEach((recovery) => {
        snapshot = replaceValue(snapshot!, recovery.originalOperation.entity, recovery.originalOperation.entityId, undefined);
      });
  }
  // A blocked operation is deliberately excluded from delivery.  Its current
  // projection can still be a local-only edit (or deletion), so retain that
  // raw snapshot value across a peer/page baseline without re-queuing it.
  // Both writers must retain the same block: a resolved Undo/expired task has
  // removed it and therefore cannot be resurrected here.
  const retainedBlockedOperationIds = new Set([
    ...reconcileIds(base?.blockedOperationIds, current.blockedOperationIds, incoming.blockedOperationIds, pending),
    ...(current.blockedOperationIds ?? []).filter((operationId) => pending.some((operation) => operation.operationId === operationId)),
    ...(cleanSource === current ? incoming.blockedOperationIds ?? [] : []).filter((operationId) => pending.some((operation) => operation.operationId === operationId)),
  ]);
  if (snapshot) {
    let blockedSnapshot: SyncSnapshot = snapshot;
    pending.forEach((operation) => {
      if (!retainedBlockedOperationIds.has(operation.operationId)) return;
      const currentOperation = current.pending.find((candidate) => candidate.operationId === operation.operationId);
      const baseValue = valueFor(base?.snapshot, operation.entity, operation.entityId);
      const currentValue = valueFor(current.snapshot, operation.entity, operation.entityId);
      const incomingValue = valueFor(incoming.snapshot, operation.entity, operation.entityId);
      const localValue = currentOperation && sameOperationExceptBaseRevision(currentOperation, operation) && JSON.stringify(currentValue) !== JSON.stringify(baseValue)
        ? currentValue
        : JSON.stringify(incomingValue) !== JSON.stringify(baseValue) ? incomingValue : undefined;
      if (localValue !== undefined || currentValue === undefined && incomingValue !== undefined || incomingValue === undefined && baseValue !== undefined) blockedSnapshot = replaceValue(blockedSnapshot, operation.entity, operation.entityId, localValue);
    });
    snapshot = blockedSnapshot;
  }
  const materializedDeletes: SyncDeleteOperation[] = [];
  for (let index = deferredDeletes.length - 1; index >= 0; index -= 1) {
    const deferred = deferredDeletes[index];
    const entityKey = key(deferred.entity, deferred.entityId);
    const acknowledgement = creationAcknowledgements.find((entry) => entry.operationId === deferred.creationOperationId
      && entry.entity === deferred.entity && entry.entityId === deferred.entityId);
    const revision = acknowledgement?.revision;
    const alreadyDeleted = pending.some((operation) => operation.kind === 'delete' && operation.entity === deferred.entity && operation.entityId === deferred.entityId);
    // A factual create receipt, not a settled id or equal-looking payload,
    // binds this delete. A later A -> B -> A edit has a higher revision.
    const exactCreation = revision !== undefined && revisions[entityKey] === revision;
    const hasLaterUpsert = pending.some((operation) => operation.operationId !== deferred.creationOperationId
      && operation.entity === deferred.entity && operation.entityId === deferred.entityId && operation.kind === 'upsert');
    if (exactCreation && !alreadyDeleted && !hasLaterUpsert) {
      const materializedDelete = { operationId: operationId(), entity: deferred.entity, kind: 'delete' as const, entityId: deferred.entityId, baseRevision: revision, occurredAt: deferred.occurredAt };
      materializedDeletes.push(materializedDelete);
      const acknowledgementIndex = creationAcknowledgements.findIndex((entry) => entry.operationId === deferred.creationOperationId);
      if (acknowledgementIndex >= 0) creationAcknowledgements[acknowledgementIndex] = { ...creationAcknowledgements[acknowledgementIndex], materializedDeleteOperationId: materializedDelete.operationId };
      deferredDeletes.splice(index, 1);
    }
  }
  if (materializedDeletes.length) {
    pending.push(...materializedDeletes);
    if (snapshot) snapshot = applyChanges(snapshot, materializedDeletes.map((operation) => acknowledgedChange(operation, operation.baseRevision)));
  }
  // A delete of a locally-created item has no server tombstone until its create
  // ACK arrives.  Its durable intent must nevertheless win over a peer's stale
  // projection, while an Undo removes the intent before reaching this point.
  if (snapshot && deferredDeletes.length) snapshot = applyChanges(snapshot, deferredDeletes.filter((entry) => revisions[key(entry.entity, entry.entityId)] === undefined).map((entry) => acknowledgedChange({ operationId: entry.creationOperationId, entity: entry.entity, kind: 'delete', entityId: entry.entityId, baseRevision: 0, occurredAt: entry.occurredAt } as SyncDeleteOperation, 0)));
  const blockedOperationIds = [...retainedBlockedOperationIds];
  const resyncOperationIds = reconcileIds(base?.resyncOperationIds, current.resyncOperationIds, incoming.resyncOperationIds, pending);
  const completedTransferIds = [...new Set([...(current.completedTransferIds ?? []), ...(incoming.completedTransferIds ?? [])])].slice(-20);
  const currentTransfer = current.guestTransfer;
  const baseTransfer = base?.guestTransfer;
  const newlyAbandonedRoots = (incoming.abandonedTransferIds ?? []).filter((rootTransferId) => !(base?.abandonedTransferIds ?? []).includes(rootTransferId));
  const staleEndRoot = currentTransfer && baseTransfer
    && currentTransfer.rootTransferId === baseTransfer.rootTransferId
    && newlyAbandonedRoots.includes(currentTransfer.rootTransferId)
    && incoming.guestTransfer === undefined
    ? currentTransfer.rootTransferId
    : undefined;
  // A stale End may only terminate the exact immutable transfer that the
  // locked peer advanced.  Otherwise it is a no-op: never mix two payloads
  // just because their root IDs collide.
  const acceptStaleEnd = staleEndRoot !== undefined && sameGuestTransferDefinition(currentTransfer!, baseTransfer!);
  const incomingAbandonedTransferIds = acceptStaleEnd || !staleEndRoot
    ? incoming.abandonedTransferIds ?? []
    : (incoming.abandonedTransferIds ?? []).filter((rootTransferId) => rootTransferId !== staleEndRoot);
  const abandonedTransferIds = [...new Set([...(current.abandonedTransferIds ?? []), ...incomingAbandonedTransferIds])].slice(-20);
  const transferChanged = JSON.stringify(base?.guestTransfer ?? null) !== JSON.stringify(incoming.guestTransfer ?? null);
  const incomingTransfer = incoming.guestTransfer && !abandonedTransferIds.includes(incoming.guestTransfer.rootTransferId) ? incoming.guestTransfer : undefined;
  const currentLiveTransfer = currentTransfer && !abandonedTransferIds.includes(currentTransfer.rootTransferId) ? currentTransfer : undefined;
  const resolvedConflictIds = new Set((base?.conflicts ?? [])
    .filter((conflict) => !(incoming.conflicts ?? []).some((entry) => entry.operation.operationId === conflict.operation.operationId))
    .map((conflict) => conflict.operation.operationId));
  const guestTransferRoot = currentLiveTransfer?.rootTransferId ?? incomingTransfer?.rootTransferId;
  const guestTransfer = guestTransferRoot && completedTransferIds.includes(guestTransferRoot) ? undefined : !transferChanged ? currentLiveTransfer : incomingTransfer === undefined && currentLiveTransfer?.rootTransferId === base?.guestTransfer?.rootTransferId ? undefined : !currentLiveTransfer ? (incomingTransfer ? provenGuestTransferProgress(incomingTransfer) : undefined) : currentLiveTransfer.rootTransferId === incomingTransfer?.rootTransferId
    ? reconcileGuestTransferProgress(baseTransfer, currentLiveTransfer, incomingTransfer, resolvedConflictIds)
    : currentLiveTransfer;
  let completedTransfers = reconcileEntries(base?.completedTransfers, current.completedTransfers, incoming.completedTransfers, (entry) => entry.rootTransferId)
    .filter((entry) => !((current.completedTransferIds ?? []).includes(entry.rootTransferId) && !current.guestTransfer && !(current.completedTransfers ?? []).some((currentEntry) => currentEntry.rootTransferId === entry.rootTransferId)))
    // A delayed End started before another tab ended and cleaned this root
    // must not reintroduce its partial receipt during storage reconciliation.
    .filter((entry) => !(abandonedTransferIds.includes(entry.rootTransferId)
      && (current.abandonedTransferIds ?? []).includes(entry.rootTransferId)
      && !(base?.abandonedTransferIds ?? []).includes(entry.rootTransferId)
      && !(current.completedTransfers ?? []).some((currentEntry) => currentEntry.rootTransferId === entry.rootTransferId)))
    .slice(-20);
  if (acceptStaleEnd && currentTransfer) {
    const staleReceipt = incoming.completedTransfers?.find((entry) => entry.rootTransferId === currentTransfer.rootTransferId);
    const receipt = guestTransferReceipt(currentTransfer, current.generation, [...(currentTransfer.acknowledgements ?? []), ...(staleReceipt?.acknowledgements ?? [])]);
    if (receipt) completedTransfers = [...completedTransfers.filter((entry) => entry.rootTransferId !== receipt.rootTransferId), receipt].slice(-20);
  }
  const reconciledExpiredCopies = reconcileEntries(base?.expiredTaskCopies, current.expiredTaskCopies, incoming.expiredTaskCopies, (entry) => entry.originalOperationId)
    .flatMap((entry) => {
      if (!rejectedRecoveryIds.has(entry.originalOperationId)) return [entry];
      const existingRecovery = currentExpiredCopies.get(entry.originalOperationId);
      return existingRecovery ? [structuredClone(existingRecovery)] : [];
    });
  const conflicts = liveConflicts([...(current.conflicts ?? []), ...(incoming.conflicts ?? [])], pending, guestTransfer);
  const needsResync = cleanSource ? (cleanResync?.phase === 'pending' || undefined) : current.needsResync || incoming.needsResync || undefined;
  return {
    ...current,
    generation: incoming.generation,
    cursor: cleanSource ? cleanSource.cursor : acceptStaleEnd ? current.cursor : incomingAdvanced ? incoming.cursor : current.cursor,
    snapshot,
    revisions,
    taskDeletionRevisions: retainTaskDeletionRevisions(
      needsResync ? undefined : [snapshot, current.snapshot, incoming.snapshot, base?.snapshot],
      current.taskDeletionRevisions, incoming.taskDeletionRevisions,
      observedTaskConflictDeletions(current.conflicts), observedTaskConflictDeletions(incoming.conflicts),
    ),
    pending,
    deferredDeletes,
    creationAcknowledgements,
    needsResync,
    cleanResync,
    blockedOperationIds,
    resyncOperationIds,
    conflicts,
    expiredTaskCopies: reconciledExpiredCopies,
    guestTransfer,
    completedTransferIds,
    abandonedTransferIds,
    completedTransfers,
    settledOperationIds: [...settled].slice(-500),
  };
}

function operationId(): string { return globalThis.crypto?.randomUUID?.() ?? requestId(); }

/**
 * The service rolls an entire request back when its first operation conflicts.
 * Consecutive local mutations of that entity therefore share the rejected base
 * revision. Resolve only that observed suffix: a rebased peer operation, a
 * blocked retention operation, or a guest-transfer batch remains somebody
 * else's state and must not be folded into this user's choice.
 */
export function conflictPendingChain(
  pending: readonly SyncOperation[],
  conflict: { operation: SyncOperation },
  blockedOperationIds: readonly string[] = [],
  guestTransfer?: SyncDurableState['guestTransfer'],
): readonly SyncOperation[] {
  const blocked = new Set(blockedOperationIds);
  const guestOperationIds = new Set(guestTransfer?.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)) ?? []);
  const first = pending.findIndex((operation) => operation.operationId === conflict.operation.operationId);
  if (first < 0) {
    // Guest batches are deliberately isolated from the account outbox. A real
    // transfer conflict must still expose its exact live operation, but never
    // fold its uncommitted peers into a normal offline-edit decision.
    const guestOperation = guestTransfer?.batches
      .flatMap((batch) => batch.operations)
      .find((operation) => operation.operationId === conflict.operation.operationId);
    return guestOperation && !blocked.has(guestOperation.operationId) ? [guestOperation] : [];
  }
  const original = pending[first];
  if (blocked.has(original.operationId)) return [];
  const chain = [original];
  for (let index = first + 1; index < pending.length; index += 1) {
    const candidate = pending[index];
    if (candidate.entity !== original.entity || candidate.entityId !== original.entityId) continue;
    // A newer peer revision ends the obsolete history; do not reach past it
    // and accidentally consume an unrelated later operation.
    if (candidate.baseRevision !== original.baseRevision) break;
    if (blocked.has(candidate.operationId) || guestOperationIds.has(candidate.operationId)) break;
    chain.push(candidate);
  }
  return chain;
}

async function guestSnapshotDigest(snapshot: SyncSnapshot): Promise<string> {
  return valueDigest(snapshot);
}

async function valueDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (!globalThis.crypto?.subtle) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function cleanupDigests(snapshot: SyncSnapshot, batches: readonly { operations: readonly SyncOperation[] }[]): Promise<readonly GuestCleanupDigest[]> {
  const operations = batches.flatMap((batch) => batch.operations);
  return Promise.all(operations.map(async (operation) => {
    const value = guestValue(snapshot, operation.entity, operation.entityId);
    if (value === null) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    return { entity: operation.entity, entityId: operation.entityId, operationId: operation.operationId, digest: await valueDigest(value) };
  }));
}

function guestValue(snapshot: SyncSnapshot, entity: SyncEntity, entityId: string): unknown | null {
  const values = entity === 'task' ? snapshot.tasks : entity === 'todo' ? snapshot.todos : entity === 'reminder' ? snapshot.reminders : snapshot.workspaceEntries;
  const value = values.find((item) => item.id === entityId);
  return value === undefined ? null : structuredClone(value);
}

function liveChange(operation: SyncUpsertOperation, entityId: string, revision: number): SyncChange {
  switch (operation.entity) {
    case 'task': return { entity: 'task', entityId, revision, deleted: false, payload: operation.payload };
    case 'todo': return { entity: 'todo', entityId, revision, deleted: false, payload: operation.payload };
    case 'workspace': return { entity: 'workspace', entityId, revision, deleted: false, payload: operation.payload };
    case 'reminder': return { entity: 'reminder', entityId, revision, deleted: false, payload: operation.payload };
  }
}

function acknowledgedChange(operation: SyncOperation, revision: number): SyncChange {
  return operation.kind === 'delete'
    ? { entity: operation.entity, entityId: operation.entityId, revision, deleted: true }
    : liveChange(operation, operation.entityId, revision);
}

function taskWirePayload(task: SyncSnapshot['tasks'][number]) {
  const { reminders, ...payload } = createPortableTaskSnapshot([task], []).tasks[0];
  void reminders;
  return payload;
}

function localOperations(previous: SyncSnapshot | null, next: SyncSnapshot, revisions: Record<string, number>, pending: readonly SyncOperation[], now: string): SyncOperation[] {
  const operations: SyncOperation[] = [];
  const visit = <E extends SyncEntity, T extends { id: string }>(entity: E, before: readonly T[], after: readonly T[], toOperation: (item: T, revision: number | undefined) => SyncOperation, equal: (left: T, right: T) => boolean = (left, right) => JSON.stringify(left) === JSON.stringify(right)) => {
    const previousById = new Map(before.map((item) => [item.id, item]));
    const nextIds = new Set(after.map((item) => item.id));
    after.forEach((item) => {
      const old = previousById.get(item.id);
      if (old && equal(old, item)) return;
      const revision = revisions[key(entity, item.id)];
      operations.push(toOperation(item, revision));
    });
    before.forEach((item) => {
      if (nextIds.has(item.id)) return;
      const revision = revisions[key(entity, item.id)];
      if (revision !== undefined) {
        const operation: SyncDeleteOperation<E> = { operationId: operationId(), entity, kind: 'delete', entityId: item.id, baseRevision: revision, occurredAt: now };
        operations.push(operation);
      }
    });
  };
  const before = previous ?? { formatVersion: 2 as const, tasks: [], reminders: [], todos: [], workspaceEntries: [] };
  visit('task', before.tasks, next.tasks, (item, revision) => ({ operationId: operationId(), entity: 'task', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: taskWirePayload(item) }), (old, item) => {
    if (JSON.stringify(old) === JSON.stringify(item)) return true;
    return JSON.stringify(taskWirePayload(old)) === JSON.stringify(taskWirePayload(item));
  });
  visit('todo', before.todos, next.todos, (item, revision) => ({ operationId: operationId(), entity: 'todo', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: structuredClone(item) }));
  visit('reminder', before.reminders, next.reminders, (item, revision) => { const { remote, ...payload } = item; const state = remote.state === 'pending' ? 'active' : remote.state; return { operationId: operationId(), entity: 'reminder', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: { ...payload, state } }; });
  visit('workspace', before.workspaceEntries.filter((entry) => entry.id !== 'all'), next.workspaceEntries.filter((entry) => entry.id !== 'all'), (item, revision) => ({ operationId: operationId(), entity: 'workspace', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: item }));
  return operations;
}

function transferBatches(snapshot: SyncSnapshot, now: string, rootTransferId: string, accountSnapshot: SyncSnapshot | null, revisions: Record<string, number>, envelope: Omit<SyncRequest, 'operations' | 'transferId'>): readonly { transferId: string; operations: readonly SyncOperation[] }[] {
  /* `null` deliberately makes every import operation create-only.  The server
   * atomically rejects an occupied id instead of overwriting an account item. */
  const operations = localOperations(null, businessSnapshot(snapshot), {}, [], now).filter((operation) => {
    if (isInvalidWireOperation(operation)) return false;
    if (operation.entity !== 'workspace' || operation.kind !== 'upsert' || (operation.entityId !== 'work' && operation.entityId !== 'home')) return true;
    const accountWorkspace = accountSnapshot?.workspaceEntries.find((entry) => entry.id === operation.entityId);
    return revisions[key('workspace', operation.entityId)] === undefined || accountWorkspace?.label !== operation.payload.label;
  });
  if (operations.length === 0) throw Object.assign(new Error('EMPTY_TRANSFER'), { code: 'INVALID_ENVELOPE' });
  const batches: { transferId: string; operations: SyncOperation[] }[] = [];
  let current: SyncOperation[] = [];
  for (const operation of operations) {
    if (current.length === 100) {
      batches.push({ transferId: `${rootTransferId}-${batches.length + 1}`, operations: current });
      current = [];
    }
    const transferId = `${rootTransferId}-${batches.length + 1}`;
    const candidate = [...current, operation];
    if (requestFits({ ...envelope, transferId, operations: candidate })) {
      current = candidate;
      continue;
    }
    if (current.length === 0) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    batches.push({ transferId, operations: current });
    current = [operation];
    const nextTransferId = `${rootTransferId}-${batches.length + 1}`;
    if (!requestFits({ ...envelope, transferId: nextTransferId, operations: current })) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
  }
  if (current.length) batches.push({ transferId: `${rootTransferId}-${batches.length + 1}`, operations: current });
  return batches;
}

function snapshotContainsEntity(snapshot: SyncSnapshot, entity: SyncEntity, entityId: string): boolean {
  const values = entity === 'task' ? snapshot.tasks : entity === 'todo' ? snapshot.todos : entity === 'reminder' ? snapshot.reminders : snapshot.workspaceEntries;
  return values.some((value) => value.id === entityId);
}

/** A retained local-only write must never be conflated with an explicitly consented guest record. */
function hasBlockedGuestOverlap(state: SyncDurableState, guest: SyncSnapshot): boolean {
  const blocked = new Set(state.blockedOperationIds ?? []);
  return state.pending.some((operation) => blocked.has(operation.operationId) && snapshotContainsEntity(guest, operation.entity, operation.entityId));
}

export function createAccountSyncTransport(fetcher: typeof fetch = fetch): SyncTransport {
  return {
    async sync(request) {
      const response = await fetcher('/api/account/sync', {
        method: 'POST', credentials: 'same-origin', headers: {
          'content-type': 'application/json', 'x-timetag-account': encodeURIComponent(request.expectedUid),
          'x-timetag-task-lifetime': '1',
        }, body: JSON.stringify(encodeSyncRequest(request)),
      });
      if (response.status === 401 || response.status === 403) {
        // The body is intentionally ignored: this remains an account denial
        // even when a proxy returns malformed JSON.
        throw unauthorizedSyncError(response.status);
      }
      const value: unknown = await response.json().catch(() => ({ code: 'UNAVAILABLE', retryable: true }));
      if (!response.ok) {
        if (response.status === 409) {
          try { return decodeSyncResponse(value); } catch { /* 409 may be a typed error envelope instead. */ }
        }
        const code = typeof value === 'object' && value !== null && 'code' in value ? (value as { code?: SyncErrorCode }).code : 'UNAVAILABLE';
        const error = new Error(code ?? 'UNAVAILABLE') as Error & { code?: SyncErrorCode };
        error.code = code ?? 'UNAVAILABLE';
        throw error;
      }
      return decodeSyncResponse(value);
    },
  };
}

export function createSyncCoordinator(options: SyncCoordinatorOptions): SyncCoordinator {
  let identity: SyncIdentity = { uid: null, generation: 0, verified: false };
  let durable: SyncDurableState | null = null;
  let persisted: SyncDurableState | null = null;
  // Only the currently denied scope needs fencing. A genuinely fresh identity
  // replaces this marker, so repeated reauthentication cannot retain history.
  let rejectedScope: string | null = null;
  let saveChain: Promise<void> = Promise.resolve();
  // A rejected request must not turn a newer local edit into guest data, but a
  // failed queued write still needs to survive until this same UID verifies
  // again. This never participates in another UID's bootstrap.
  const retainedUnsaved = new Map<string, { base: SyncDurableState | null; state: SyncDurableState }>();
  let projectionReady = false;
  // The UI can remain interactive while a full pull is fenced. Keep its last
  // complete baseline separate from pages accumulated in durable state.
  let publishedProjection: { snapshot: SyncSnapshot; revisions: Record<string, number> } | null = null;
  let disposed = false;
  let activeTransfer: { uid: string; generation: number; transferId: string; promise: Promise<void> } | null = null;
  // A terminal interruption is deliberately session-local.  Reloading requires
  // another explicit Resume before the user can end a retained transfer.
  const terminalGuestTransferResumes = new Set<string>();
  const transferResumeKey = (uid: string, generation: number, transferId: string) => `${uid}:${generation}:${transferId}`;
  /* This is deliberately not receipt data. Retain only the snapshot bound to
   * the current cleanup attempt; a retry after remount supplies it again. */
  let guestSnapshot: { transferId: string; snapshot: SyncSnapshot; isOriginalConsent: boolean } | null = null;
  const running = new Set<string>();
  const applyPublishedProjection = (snapshot: SyncSnapshot, revisions: Record<string, number>): void => {
    const projection = businessSnapshot(snapshot);
    publishedProjection = { snapshot: projection, revisions: { ...revisions } };
    options.applyRemote(projection);
  };
  const listeners = new Set<(status: SyncStatus) => void>();
  let status: SyncStatus = { kind: 'idle', uid: null, generation: 0 };
  const publish = (next: SyncStatus) => { status = next; listeners.forEach((listener) => listener(status)); };
  const current = () => !disposed && identity.verified && durable?.uid === identity.uid && durable.generation === identity.generation;
  const isTaskRevisionSuperseded = (uid: string, taskId: string, revision?: number): boolean => {
    if (!current() || durable?.uid !== uid) return false;
    return wasTaskRevisionSuperseded(durable, taskId, revision)
      || (persisted?.uid === uid && wasTaskRevisionSuperseded(persisted, taskId, revision));
  };
  const save = async (active: SyncIdentity, value: SyncDurableState): Promise<boolean> => {
    if (!activeFor(active) || durable !== value) return false;
    // Capture the matching base at enqueue time.  A later identity/save must
    // never make this queued write reconcile against a different account.
    const base = persisted;
    const payload = structuredClone(value);
    const retained = { base: base ? structuredClone(base) : null, state: payload };
    retainedUnsaved.set(value.uid, retained);
    const write = saveChain.then(() => options.save(value.uid, payload, base));
    saveChain = write.then(() => undefined, () => undefined);
    const committed = await write;
    // Do not clear a later edit's recovery record when this older queued write
    // succeeds. If this save failed, the record intentionally remains.
    if (retainedUnsaved.get(value.uid) === retained) retainedUnsaved.delete(value.uid);
    if (!activeFor(active) || durable !== value) return false;
    const canonical = committed && typeof committed === 'object' && 'uid' in committed && 'pending' in committed && committed.uid === value.uid
      ? committed as SyncDurableState
      : value;
    durable = canonical;
    persisted = canonical;
    // A peer tab may have contributed an outbox entry while this tab was
    // saving.  Project the committed account view before the next local
    // observer compares snapshots, otherwise that observer could create a
    // compensating delete for the peer's edit.
    if (!canonical.needsResync && canonical.snapshot && JSON.stringify(canonical.snapshot) !== JSON.stringify(value.snapshot)) applyPublishedProjection(canonical.snapshot, canonical.revisions);
    return true;
  };
  const retryRetainedUnsaved = async (): Promise<void> => {
    // An authorization denial deliberately leaves no active account.  Its
    // private envelope may nevertheless be retried into local storage; this
    // path never restores it into a projection or starts a remote request.
    if (disposed || identity.verified) return;
    const retained = [...retainedUnsaved.entries()];
    await Promise.all(retained.map(async ([uid, candidate]) => {
      const write = saveChain.then(async () => {
        if (disposed || identity.verified || retainedUnsaved.get(uid) !== candidate) return;
        const deviceId = typeof options.deviceId === 'function' ? options.deviceId() : options.deviceId;
        if (candidate.state.uid !== uid || candidate.state.deviceId !== deviceId) return;
        await options.save(uid, structuredClone(candidate.state), candidate.base ? structuredClone(candidate.base) : null);
        // The identity may have changed while the already-authorized local
        // write was in flight. Clear only this exact generation/device-bound
        // candidate; a newer retained record must remain recoverable.
        if (retainedUnsaved.get(uid) === candidate) retainedUnsaved.delete(uid);
      });
      saveChain = write.then(() => undefined, () => undefined);
      try { await write; } catch { /* Retain the exact private envelope for another local retry. */ }
    }));
  };
  const runKey = (active: SyncIdentity) => `${active.uid ?? 'guest'}:${active.generation}`;
  const activeFor = (active: SyncIdentity) => current() && identity.uid === active.uid && identity.generation === active.generation;
  const identityFor = (active: SyncIdentity) => !disposed && identity.uid === active.uid && identity.generation === active.generation && identity.verified === active.verified;
  const revokeUnauthorizedScope = (active: SyncIdentity): boolean => {
    if (!activeFor(active)) return false;
    // This is deliberately scoped to the request's uid/generation. It cannot
    // clear a newer account, and it never retries the rejected request.
    rejectedScope = runKey(active);
    identity = { uid: null, generation: active.generation, verified: false };
    durable = null; persisted = null; projectionReady = false; publishedProjection = null; activeTransfer = null; guestSnapshot = null;
    options.clearRemote();
    publish({ kind: 'paused', uid: null, generation: active.generation, reason: 'ACTOR_MISMATCH' });
    return true;
  };
  const saveOrPause = async (active: SyncIdentity, value: SyncDurableState): Promise<boolean> => {
    try { return await save(active, value); }
    catch {
      if (activeFor(active) && durable === value) publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'UNAVAILABLE' });
      return false;
    }
  };
  const eligibleOperations = (pending: readonly SyncOperation[], blockedOperationIds: readonly string[] = []): SyncOperation[] => {
    /* Preserve order and send at most one revision per entity per request. */
    const entities = new Set<string>();
    const blocked = new Set(blockedOperationIds);
    return pending.filter((operation) => {
      const entity = key(operation.entity, operation.entityId);
      if (entities.has(entity)) return false;
      entities.add(entity);
      return !blocked.has(operation.operationId);
    });
  };
  const requestBatch = (pending: readonly SyncOperation[], blockedOperationIds: readonly string[] = [], retryOperationIds: readonly string[] = [], envelope?: Omit<SyncRequest, 'operations'>): SyncOperation[] => {
    const retryOnly = new Set(retryOperationIds);
    const eligible = eligibleOperations(pending, blockedOperationIds);
    const retry = eligible.find((operation) => retryOnly.has(operation.operationId));
    const source = retry ? [retry] : eligible;
    if (!envelope) return source.slice(0, 100);
    const batch: SyncOperation[] = [];
    for (const operation of source) {
      if (batch.length === 100) break;
      if (!requestFits({ ...envelope, operations: [...batch, operation] })) break;
      batch.push(operation);
    }
    return batch;
  };

  const run = async (): Promise<void> => {
    if (!current() || !durable || activeTransfer) return;
    const active = identity;
    if (!active.verified) return;
    const unsaved = durable;
    if (unsaved !== persisted && unsaved.pending.length > 0) {
      if (!await saveOrPause(active, unsaved)) return;
    }
    const token = runKey(active);
    if (running.has(token)) return;
    running.add(token);
    let rerun = false;
    let lastFlight: readonly SyncOperation[] = [];
    let lastRequestCleanResync: CleanResync | undefined;
    const activeUid = active.uid;
    try {
      publish({ kind: 'bootstrapping', uid: activeUid, generation: active.generation });
      do {
        const before: SyncDurableState | null = durable;
        if (!before) return;
        if (before.conflicts.length) {
          publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: 'RESYNC_REQUIRED' }); return;
        }
        if (before.pending.length > 0 && persisted !== before) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'UNAVAILABLE' }); return;
        }
        const pullOnly: boolean = before.needsResync === true || before.cleanResync?.phase === 'pending';
        const outgoingRequestId = options.requestId?.() ?? requestId();
        const envelope = { protocolVersion: 1 as const, requestId: outgoingRequestId, expectedUid: activeUid, deviceId: before.deviceId, cursor: before.cursor };
        const flight: SyncOperation[] = pullOnly || !projectionReady ? [] : requestBatch(before.pending, before.blockedOperationIds, before.resyncOperationIds, envelope);
        const firstEligible = !pullOnly && projectionReady ? eligibleOperations(before.pending, before.blockedOperationIds)[0] : undefined;
        if (firstEligible && !requestFits({ ...envelope, operations: [firstEligible] })) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'INVALID_ENVELOPE' });
          return;
        }
        if (!pullOnly && before.pending.length > 0 && flight.length === 0 && before.blockedOperationIds?.length && eligibleOperations(before.pending, before.blockedOperationIds).length === 0) {
          publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: 'RESYNC_REQUIRED' });
          return;
        }
        lastFlight = flight;
        lastRequestCleanResync = before.cleanResync;
        const response = await options.transport.sync({ ...envelope, operations: flight });
        if (!activeFor(active) || !durable) return;
        if (response.requestId !== outgoingRequestId || response.expectedUid !== activeUid || response.deviceId !== before.deviceId) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'ACTOR_MISMATCH' }); return;
        }
        let after: SyncDurableState = durable;
        // A response is valid only for the clean baseline that issued it. A
        // local observer can save a peer reset while this request is in flight;
        // never fold the old cursor, rows, or acknowledgements into that reset.
        if (!sameCleanResync(before.cleanResync, after.cleanResync)) {
          projectionReady = false;
          continue;
        }
        const knownRevisions = { ...after.revisions };
        const revisions: Record<string, number> = { ...after.revisions };
        // Capture both deletion and live-lifetime proof before reducing the page
        // to a final projection, which can contain only the restored task.
        const supersededTaskRevisions = observedSupersededTaskRevisions(response.changes);
        response.changes.forEach((change) => {
          const entityKey = key(change.entity, change.entityId);
          revisions[entityKey] = Math.max(revisions[entityKey] ?? 0, change.revision);
        });
        const flightById = new Map(flight.map((operation) => [operation.operationId, operation]));
        const receivedConflicts = correlateSyncConflicts(response.conflicts, flightById);
        if (receivedConflicts.length !== response.conflicts.length) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'INVALID_ENVELOPE' });
          return;
        }
        const acknowledged = new Map<string, number>();
        response.acknowledgements.forEach((ack) => {
          const operation = flightById.get(ack.operationId);
          if (operation && operation.entityId === ack.entityId && !acknowledged.has(ack.operationId)) {
            acknowledged.set(ack.operationId, ack.revision);
            const entityKey = key(operation.entity, operation.entityId);
            revisions[entityKey] = Math.max(revisions[entityKey] ?? 0, ack.revision);
            if (operation.entity === 'task' && operation.kind === 'delete') {
              supersededTaskRevisions[entityKey] = Math.max(supersededTaskRevisions[entityKey] ?? 0, ack.revision);
            }
          }
        });
        const creationAcknowledgements = [...(after.creationAcknowledgements ?? [])];
        acknowledged.forEach((revision, acknowledgedOperationId) => {
          const operation = flightById.get(acknowledgedOperationId);
          if (!operation || operation.kind !== 'upsert' || operation.baseRevision !== null) return;
          const receipt: CreationAcknowledgement = { operationId: operation.operationId, entity: operation.entity, entityId: operation.entityId, revision };
          const index = creationAcknowledgements.findIndex((entry) => entry.operationId === receipt.operationId);
          if (index >= 0) creationAcknowledgements[index] = receipt;
          else creationAcknowledgements.push(receipt);
        });
        const resyncRejectedIds = response.rejected.filter((rejection) => rejection.code === 'RESYNC_REQUIRED').map((rejection) => rejection.operationId);
        const exhaustedIds = resyncRejectedIds.filter((operationId) => after.resyncOperationIds?.includes(operationId));
        if (exhaustedIds.length) {
          const blockedOperationIds = [...new Set([...(after.blockedOperationIds ?? []), ...exhaustedIds])];
          const blocked = { ...after, blockedOperationIds, needsResync: false };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) return;
          after = durable;
          if (exhaustedIds.length === resyncRejectedIds.length) { rerun = true; continue; }
        }
        if (resyncRejectedIds.length > 0 && !pullOnly) {
          /* Pull an account baseline without replaying the preserved outbox. */
          const retryIds = resyncRejectedIds.filter((operationId) => !exhaustedIds.includes(operationId));
          const resync = { ...after, cursor: null, snapshot: pendingProjection(after.snapshot, after.pending), revisions: {}, needsResync: true, cleanResync: { id: outgoingRequestId, phase: 'pending' as const }, creationAcknowledgements: creationAcknowledgements.slice(-500), resyncOperationIds: [...new Set([...(after.resyncOperationIds ?? []), ...retryIds])] };
          durable = resync;
          if (!await saveOrPause(active, resync)) return;
          continue;
        }
        if (pullOnly && resyncRejectedIds.length > 0) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'RESYNC_REQUIRED' }); return;
        }
        const acknowledgedFlight: Set<string> = new Set(flight.map((operation: SyncOperation) => operation.operationId));
        // A DELETE can race a server-side removal.  That particular
        // non-retryable, recordless conflict confirms the desired absence, so
        // settle it without inventing a revision.  A normal conflict still has
        // a server record and must remain available for the user's choice.
        const recordlessSettledIds = response.rejected
          .filter((rejection) => rejection.code === 'CONFLICT' && !rejection.retryable && !response.conflicts.some((conflict) => conflict.operationId === rejection.operationId))
          .map((rejection) => flightById.get(rejection.operationId))
          .filter((operation): operation is SyncDeleteOperation => operation?.kind === 'delete')
          .map((operation) => operation.operationId);
        const settledIds = new Set([...acknowledged.keys(), ...recordlessSettledIds]);
        const acknowledgedRevisions = new Map<string, number>();
        acknowledged.forEach((revision, operationId) => {
          const operation = flightById.get(operationId);
          if (operation) acknowledgedRevisions.set(key(operation.entity, operation.entityId), revision);
        });
        const stillPending: SyncOperation[] = after.pending
          .filter((operation: SyncOperation) => !(acknowledgedFlight.has(operation.operationId) && settledIds.has(operation.operationId)))
          .map((operation: SyncOperation) => {
            const revision = acknowledgedRevisions.get(key(operation.entity, operation.entityId));
            return revision !== undefined
              ? { ...operation, baseRevision: Math.max(operation.baseRevision ?? 0, revision) }
              : operation;
          });
        const deferredDeletes = [...(after.deferredDeletes ?? [])];
        acknowledged.forEach((revision, acknowledgedOperationId) => {
          const ack = { operationId: acknowledgedOperationId, revision };
          const deferred = deferredDeletes.find((entry) => entry.creationOperationId === ack.operationId);
          if (!deferred) return;
          const values = deferred.entity === 'task' ? after.snapshot?.tasks : deferred.entity === 'todo' ? after.snapshot?.todos : deferred.entity === 'reminder' ? after.snapshot?.reminders : after.snapshot?.workspaceEntries;
          // The local effect may have restored this item while the create was
          // in flight.  Consume the intent, but never turn that undo into a
          // late delete merely because its ACK arrived first.
          if (!values?.some((value) => value.id === deferred.entityId)) {
            const operation: SyncDeleteOperation = { operationId: operationId(), entity: deferred.entity, kind: 'delete', entityId: deferred.entityId, baseRevision: ack.revision, occurredAt: deferred.occurredAt };
            stillPending.push(operation);
            const acknowledgementIndex = creationAcknowledgements.findIndex((entry) => entry.operationId === ack.operationId);
            if (acknowledgementIndex >= 0) creationAcknowledgements[acknowledgementIndex] = { ...creationAcknowledgements[acknowledgementIndex], materializedDeleteOperationId: operation.operationId };
            deferredDeletes.splice(deferredDeletes.indexOf(deferred), 1);
          }
          if (values?.some((value) => value.id === deferred.entityId)) deferredDeletes.splice(deferredDeletes.indexOf(deferred), 1);
        });
        const pendingEntities: Set<string> = new Set(stillPending.map((operation: SyncOperation) => key(operation.entity, operation.entityId)));
        const snapshot = applyChanges(after.snapshot, response.changes.filter((change) => {
          const entityKey = key(change.entity, change.entityId);
          const acknowledgedRevision = acknowledgedRevisions.get(entityKey);
          return !pendingEntities.has(entityKey)
            && (acknowledgedRevision === undefined || change.revision >= acknowledgedRevision)
            && change.revision >= (knownRevisions[entityKey] ?? 0);
        }));
        const conflicts = liveConflicts([...(after.conflicts ?? []), ...receivedConflicts], stillPending, after.guestTransfer);
        const recordlessBlockedIds = response.rejected
          .filter((rejection) => rejection.code === 'CONFLICT' && !rejection.retryable && !response.conflicts.some((conflict) => conflict.operationId === rejection.operationId))
          .map((rejection) => flightById.get(rejection.operationId))
          .filter((operation): operation is SyncUpsertOperation => operation?.kind === 'upsert' && operation.baseRevision !== null)
          .map((operation) => operation.operationId);
        const hasMorePages = response.changes.length === 1000;
        // A clean-resync marker that appeared after this request began belongs
        // to another tab's baseline, so this response cannot complete it.
        const cleanResync = after.cleanResync?.phase === 'pending'
          && before.cleanResync?.id === after.cleanResync.id
          && !hasMorePages
          ? { ...after.cleanResync, phase: 'completed' as const }
          : after.cleanResync;
        const merged: SyncDurableState = { ...after, cursor: response.cursor, snapshot, revisions, pending: stillPending, deferredDeletes, creationAcknowledgements: creationAcknowledgements.slice(-500), needsResync: hasMorePages || undefined, cleanResync, resyncOperationIds: after.resyncOperationIds?.filter((operationId) => stillPending.some((operation) => operation.operationId === operationId)), blockedOperationIds: [...new Set([...(after.blockedOperationIds ?? []), ...recordlessBlockedIds])], settledOperationIds: [...new Set([...(after.settledOperationIds ?? []), ...settledIds])].slice(-500), conflicts,
          taskDeletionRevisions: retainTaskDeletionRevisions(
            hasMorePages ? undefined : [snapshot, publishedProjection?.snapshot], after.taskDeletionRevisions, supersededTaskRevisions,
            // A conflict can prove deletion even though the server rolled back
            // this request and sent neither a delta nor an acknowledgement.
            observedTaskConflictDeletions(after.conflicts), observedTaskConflictDeletions(receivedConflicts),
          ),
        };
        durable = merged;
        if (!await saveOrPause(active, merged)) return;
        // save() may reconcile with another tab which began a clean resync
        // while this request was in flight. Do not publish that tab's pending
        // projection, or dispatch its retained outbox, until its pull finishes.
        if (durable?.needsResync || durable?.cleanResync?.phase === 'pending') {
          projectionReady = false;
          continue;
        }
        /* This is the verified baseline signal, including a deliberately empty account. */
        applyPublishedProjection(durable.snapshot ?? snapshot, durable.revisions);
        projectionReady = true;
        if (recordlessBlockedIds.length) { rerun = true; continue; }
        if (durable?.conflicts.length || response.rejected.some((rejection) => !rejection.retryable && !recordlessSettledIds.includes(rejection.operationId))) { publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: response.rejected[0]?.code ?? 'CONFLICT' }); return; }
        if (!pullOnly && flight.length > 0 && response.acknowledgements.length === 0 && response.changes.length === 0 && response.conflicts.length === 0 && response.rejected.length === 0) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'UNAVAILABLE' }); return;
        }
        if (!durable || durable.pending.length === 0 || (flight.length === 0 && durable.blockedOperationIds?.length && eligibleOperations(durable.pending, durable.blockedOperationIds).length === 0)) break;
      } while (current());
      if (activeFor(active)) publish(durable?.blockedOperationIds?.length
        ? { kind: 'conflict', uid: activeUid, generation: active.generation, reason: 'RESYNC_REQUIRED' }
        : { kind: 'idle', uid: activeUid, generation: active.generation });
    } catch (error) {
      if (isUnauthorizedSyncError(error)) {
        revokeUnauthorizedScope(active);
        return;
      }
      if (activeFor(active)) {
        // The failure belongs to an obsolete request if another tab changed the
        // clean baseline. Resume from the canonical cursor instead of turning a
        // stale RESYNC_REQUIRED (or transport error) into a new local reset.
        if (durable && !sameCleanResync(lastRequestCleanResync, durable.cleanResync)) {
          projectionReady = false;
          rerun = true;
          return;
        }
        const code = (error as { code?: SyncErrorCode }).code ?? 'UNAVAILABLE';
        const retryExhausted = lastFlight.some((operation) => durable?.resyncOperationIds?.includes(operation.operationId));
        if (code === 'RESYNC_REQUIRED' && durable && retryExhausted) {
          const blockedOperationIds = [...new Set([...(durable.blockedOperationIds ?? []), ...lastFlight.map((operation) => operation.operationId)])];
          const blocked = { ...durable, blockedOperationIds, needsResync: false };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) return;
          if (eligibleOperations(blocked.pending, blockedOperationIds).length > 0) {
            rerun = true;
            return;
          }
          publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: code });
          return;
        }
        if (code === 'RESYNC_REQUIRED' && durable && !durable.needsResync) {
          const resync = { ...durable, cursor: null, snapshot: pendingProjection(durable.snapshot, durable.pending), revisions: {}, needsResync: true, cleanResync: { id: requestId(), phase: 'pending' as const }, resyncOperationIds: [...new Set([...(durable.resyncOperationIds ?? []), ...lastFlight.map((operation) => operation.operationId)])] };
          durable = resync;
          if (!await saveOrPause(active, resync)) return;
          rerun = true;
          return;
        }
        publish({ kind: code === 'UNAVAILABLE' ? 'offline' : 'paused', uid: activeUid, generation: active.generation, reason: code });
      }
    } finally {
      running.delete(token);
      if (rerun && activeFor(active)) void run();
    }
  };

  const refreshGuestTransferState = async (active: SyncIdentity, uid: string): Promise<void> => {
    const before = durable;
    if (!activeFor(active) || !before || before.uid !== uid) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    const canonical = await options.load(uid);
    if (!activeFor(active)
      || durable !== before
      || !canonical
      || canonical.uid !== uid
      || canonical.deviceId !== before.deviceId) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    // The envelope is scoped to the UID and device; auth generation is the
    // current tab's session lifetime. `observeIdentity` performs this same
    // rebind after a reload. Do it only after all identity and device guards
    // above, so this lock refresh cannot revive a stale caller or another tab.
    const canonicalForActive = { ...canonical, generation: active.generation };
    // Preserve local fields which the durable reconciliation can prove are newer,
    // but use the just-read envelope as the next write's base. This makes a stale
    // tab observe an End tombstone before it can submit another batch.
    const reconciled = reconcileSyncDurableState(persisted, before, canonicalForActive);
    if (reconciled.uid !== uid || reconciled.generation !== active.generation || reconciled.deviceId !== canonicalForActive.deviceId) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    durable = reconciled;
    persisted = canonicalForActive;
    if (!reconciled.snapshot || reconciled.needsResync || reconciled.cleanResync?.phase === 'pending') {
      // Keep the last complete account on screen, but fence its baseline while
      // a fresh pull completes. No local operation can leave this stale view.
      projectionReady = false;
      void run();
      return;
    }
    const projection = businessSnapshot(reconciled.snapshot);
    const changed = !publishedProjection
      || JSON.stringify(publishedProjection.snapshot) !== JSON.stringify(projection)
      || JSON.stringify(publishedProjection.revisions) !== JSON.stringify(reconciled.revisions);
    if (changed) applyPublishedProjection(reconciled.snapshot, reconciled.revisions);
    projectionReady = true;
  };

  const transferGuestSnapshotLocked = async (guest: SyncSnapshot, consent: { uid: string; generation: number; transferId?: string }, resumeOnly = false): Promise<void> => {
    const active = identity;
    const state = durable;
    if (running.has(runKey(active))) {
      await new Promise<void>((resolve) => {
        const waitForRun = () => running.has(runKey(active)) ? setTimeout(waitForRun, 0) : resolve();
        waitForRun();
      });
      return transferGuestSnapshotLocked(guest, consent, resumeOnly);
    }
    if (state?.conflicts.length) throw Object.assign(new Error('CONFLICT'), { code: 'CONFLICT' });
    const blocked = new Set(state?.blockedOperationIds ?? []);
    const hasUnblockedPending = state?.pending.some((operation) => !blocked.has(operation.operationId)) ?? false;
    const hasBlockedTask = state?.pending.some((operation) => blocked.has(operation.operationId) && operation.entity === 'task') ?? false;
    if (!active.verified || active.uid !== consent.uid || active.generation !== consent.generation || !state || !activeFor(active) || !projectionReady || hasUnblockedPending || hasBlockedTask || hasBlockedGuestOverlap(state, guest) || state.conflicts.length) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    const rootTransferId = consent.transferId ?? requestId();
    if (!resumeOnly && state.abandonedTransferIds?.includes(rootTransferId)) {
      throw Object.assign(new Error('STALE_TRANSFER'), { code: 'CONFLICT' });
    }
    const sourceDigest = await guestSnapshotDigest(guest);
    // Hashing is asynchronous: never resume a transfer under a replaced
    // identity, projection, or durable state after that await.
    if (!activeFor(active) || durable !== state) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    const completedReceipt = state.completedTransfers?.find((entry) => entry.rootTransferId === rootTransferId);
    if (!resumeOnly && completedReceipt?.sourceDigest && completedReceipt.sourceDigest !== sourceDigest) throw Object.assign(new Error('STALE_TRANSFER'), { code: 'CONFLICT' });
    if (!resumeOnly && state.guestTransfer?.sourceDigest && state.guestTransfer.sourceDigest !== sourceDigest) throw Object.assign(new Error('STALE_TRANSFER'), { code: 'CONFLICT' });
    if (resumeOnly && (!state.guestTransfer || state.guestTransfer.rootTransferId !== rootTransferId)) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    // `transferId` is the provider's opaque digest of this consent snapshot.
    // Never replace an already-bound value: a caller must obtain a new digest
    // when local guest data changes.
    if (!guestSnapshot || guestSnapshot.transferId !== rootTransferId || resumeOnly) {
      guestSnapshot = { transferId: rootTransferId, snapshot: guest, isOriginalConsent: !resumeOnly };
    }
    // An earlier request may have reached durable completion while local cleanup
    // failed. Rebind the current digest snapshot and retry cleanup, never upload
    // the acknowledged batch a second time.
    if (state.completedTransferIds?.includes(rootTransferId)) return;
    if (state.guestTransfer && state.guestTransfer.rootTransferId !== rootTransferId) throw Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' });
    const candidate = state.guestTransfer
      ? { ...state, guestTransfer: { ...state.guestTransfer, generation: active.generation } }
      : (() => {
        const batches = transferBatches(guest, options.now?.() ?? new Date().toISOString(), rootTransferId, state.snapshot, state.revisions, {
          protocolVersion: 1,
          requestId: GUEST_BUDGET_REQUEST_ID,
          expectedUid: active.uid,
          deviceId: state.deviceId,
          cursor: GUEST_BUDGET_CURSOR,
        });
        return { ...state, guestTransfer: { rootTransferId, generation: active.generation, sourceDigest, batches, nextBatch: 0, cleanupDigests: undefined as readonly GuestCleanupDigest[] | undefined } };
      })();
    if (!candidate.guestTransfer?.cleanupDigests && !resumeOnly) {
      const digests = await cleanupDigests(guest, candidate.guestTransfer?.batches ?? []);
      if (!activeFor(active) || durable !== state) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
      candidate.guestTransfer = { ...candidate.guestTransfer!, cleanupDigests: digests };
    }
    durable = candidate;
    if (!await saveOrPause(active, candidate)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    while (activeFor(active) && durable?.guestTransfer && durable.guestTransfer.nextBatch < durable.guestTransfer.batches.length) {
      const transfer = durable.guestTransfer;
      const batch = transfer.batches[transfer.nextBatch];
      try {
        const outgoingRequestId = options.requestId?.() ?? requestId();
        const outgoing = { protocolVersion: 1 as const, requestId: outgoingRequestId, expectedUid: active.uid, deviceId: durable.deviceId, cursor: durable.cursor, transferId: batch.transferId, operations: [...batch.operations] };
        const requestCleanResync = durable.cleanResync;
        if (!requestFits(outgoing)) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
        const response = await options.transport.sync(outgoing);
        if (!activeFor(active) || !durable || response.requestId !== outgoingRequestId || response.expectedUid !== active.uid || response.deviceId !== durable.deviceId) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
        // A peer may have installed a clean baseline while this explicitly
        // consented batch was in flight. Its reply belongs to the old baseline:
        // retain the original operation IDs for an idempotent retry, but never
        // turn its ACK or rows into a partial post-reset publication.
        if (!sameCleanResync(requestCleanResync, durable.cleanResync)) {
          // A completed peer baseline is whole and authoritative. Refresh the
          // visible comparison baseline before fencing the old reply, so an
          // immediate local action is retained even if the phase-only pull
          // below is delayed or offline.
          if (!durable.needsResync && durable.cleanResync?.phase === 'completed' && durable.snapshot) {
            applyPublishedProjection(durable.snapshot, durable.revisions);
          }
          projectionReady = false;
          throw Object.assign(new Error('RESYNC_REQUIRED'), { code: 'RESYNC_REQUIRED' });
        }
        if (response.conflicts.length || response.rejected.length) {
          const receivedConflicts = correlateSyncConflicts(
            response.conflicts, new Map(batch.operations.map((operation) => [operation.operationId, operation])),
          );
          if (receivedConflicts.length !== response.conflicts.length) {
            publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'INVALID_ENVELOPE' });
            throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
          }
          const conflicts = [...durable.conflicts, ...receivedConflicts];
          const blocked: SyncDurableState = { ...durable, conflicts, guestTransfer: transfer,
            taskDeletionRevisions: retainTaskDeletionRevisions(
              durable.needsResync ? undefined : [durable.snapshot, publishedProjection?.snapshot],
              durable.taskDeletionRevisions, observedTaskConflictDeletions(conflicts),
            ),
          };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
          publish({ kind: 'conflict', uid: active.uid, generation: active.generation, reason: response.rejected[0]?.code ?? 'CONFLICT' });
          throw Object.assign(new Error(response.rejected[0]?.code ?? 'CONFLICT'), { code: response.rejected[0]?.code ?? 'CONFLICT' });
        }
        if (response.acknowledgements.length !== batch.operations.length) {
          const blocked = { ...durable, guestTransfer: transfer };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
          publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'UNAVAILABLE' });
          throw Object.assign(new Error('INCOMPLETE_TRANSFER_ACK'), { code: 'UNAVAILABLE' });
        }
        if (response.transferId !== batch.transferId) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
        const acknowledgedOperations = new Map<string, number>();
        response.acknowledgements.forEach((ack) => {
          const operation = batch.operations.find((item) => item.operationId === ack.operationId);
          if (operation && operation.entityId === ack.entityId && !acknowledgedOperations.has(ack.operationId)) acknowledgedOperations.set(ack.operationId, ack.revision);
        });
        if (acknowledgedOperations.size !== batch.operations.length) {
          const blocked = { ...durable, guestTransfer: transfer };
          durable = blocked;
          await saveOrPause(active, blocked);
          throw Object.assign(new Error('INCOMPLETE_TRANSFER_ACK'), { code: 'UNAVAILABLE' });
        }
        const knownRevisions = { ...durable.revisions };
        const revisions: Record<string, number> = { ...knownRevisions };
        response.changes.forEach((change) => { revisions[key(change.entity, change.entityId)] = Math.max(revisions[key(change.entity, change.entityId)] ?? 0, change.revision); });
        const pendingEntities = new Set(durable.pending.map((operation) => key(operation.entity, operation.entityId)));
        const acknowledgedRevisions = new Map<string, number>();
        acknowledgedOperations.forEach((revision, operationId) => {
          const operation = batch.operations.find((item) => item.operationId === operationId);
          if (operation) acknowledgedRevisions.set(key(operation.entity, operation.entityId), revision);
        });
        const acknowledgedChanges: SyncChange[] = batch.operations.flatMap((operation) => {
          const revision = acknowledgedOperations.get(operation.operationId)!;
          revisions[key(operation.entity, operation.entityId)] = Math.max(revisions[key(operation.entity, operation.entityId)] ?? 0, revision);
          const entityKey = key(operation.entity, operation.entityId);
          return revisions[entityKey] > revision || pendingEntities.has(entityKey) ? [] : [acknowledgedChange(operation, revision)];
        });
        const snapshot = applyChanges(durable.snapshot, [...response.changes.filter((change) => {
          const entityKey = key(change.entity, change.entityId);
          const acknowledgedRevision = acknowledgedRevisions.get(entityKey);
          return !pendingEntities.has(entityKey)
            && (acknowledgedRevision === undefined || change.revision >= acknowledgedRevision)
            && change.revision >= (knownRevisions[entityKey] ?? 0);
        }), ...acknowledgedChanges]);
        const acknowledgementEvidence = batch.operations.map((operation) => ({
          entity: operation.entity,
          entityId: operation.entityId,
          operationId: operation.operationId,
          revision: acknowledgedOperations.get(operation.operationId)!,
        }));
        const next: SyncDurableState = {
          ...durable,
          // Cursors are opaque. A peer save that advanced this coordinator
          // while the request was held is authoritative; accepting the older
          // reply cursor would make a later pull replay that obsolete page.
          cursor: durable.cursor === outgoing.cursor ? response.cursor : durable.cursor,
          snapshot,
          revisions,
          taskDeletionRevisions: retainTaskDeletionRevisions(
            response.changes.length === 1000 || durable.needsResync ? undefined : [snapshot, publishedProjection?.snapshot],
            durable.taskDeletionRevisions, observedSupersededTaskRevisions(response.changes),
          ),
          guestTransfer: { ...transfer, nextBatch: transfer.nextBatch + 1, acknowledgements: [...(transfer.acknowledgements ?? []), ...acknowledgementEvidence] },
        };
        durable = next;
        if (!await saveOrPause(active, next)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
        // save() may reconcile with a peer which started a clean reset during
        // the write. Keep the accepted evidence durable, but do not project a
        // mixed baseline or clean guest data until an explicit retry resumes.
        if (!durable
          || !sameCleanResync(requestCleanResync, durable.cleanResync)
          || durable.needsResync
          || durable.cleanResync?.phase === 'pending') {
          if (!durable?.needsResync && durable?.cleanResync?.phase === 'completed' && durable.snapshot) {
            applyPublishedProjection(durable.snapshot, durable.revisions);
          }
          projectionReady = false;
          throw Object.assign(new Error('RESYNC_REQUIRED'), { code: 'RESYNC_REQUIRED' });
        }
        applyPublishedProjection(durable.snapshot ?? snapshot, durable.revisions);
      } catch (error) {
        if (isUnauthorizedSyncError(error)) revokeUnauthorizedScope(active);
        const code = (error as { code?: SyncErrorCode }).code ?? 'UNAVAILABLE';
        if (activeFor(active)) publish({ kind: code === 'CONFLICT' ? 'conflict' : code === 'UNAVAILABLE' ? 'offline' : 'paused', uid: active.uid, generation: active.generation, reason: code });
        throw error;
      }
    }
    if (!activeFor(active) || !durable?.guestTransfer) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
    if (durable.guestTransfer.nextBatch >= durable.guestTransfer.batches.length) {
      const completedTransferId = durable.guestTransfer.rootTransferId;
      const incomplete = durable;
      const completedGuestTransfer = incomplete.guestTransfer!;
      const receipt: GuestTransferReceipt = {
        rootTransferId: completedTransferId,
        generation: active.generation,
        acknowledgements: completedGuestTransfer.acknowledgements ?? [],
        sourceDigest: completedGuestTransfer.sourceDigest,
        cleanupDigests: completedGuestTransfer.cleanupDigests,
      };
      const complete = {
        ...incomplete,
        guestTransfer: undefined,
        completedTransferIds: [...new Set([...(incomplete.completedTransferIds ?? []), completedTransferId])].slice(-20),
        completedTransfers: [...(incomplete.completedTransfers ?? []).filter((entry) => entry.rootTransferId !== completedTransferId), receipt].slice(-20),
      };
      durable = complete;
      if (!await saveOrPause(active, complete)) {
        if (activeFor(active) && durable === complete) durable = incomplete;
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      }
      if (activeFor(active) && durable) publish({ kind: 'idle', uid: active.uid, generation: active.generation });
    }
  };

  const transferGuestSnapshotInternal = async (guest: SyncSnapshot, consent: { uid: string; generation: number; transferId?: string }, resumeOnly = false): Promise<void> => {
    if (!options.withGuestTransferLock) return transferGuestSnapshotLocked(guest, consent, resumeOnly);
    return options.withGuestTransferLock(consent.uid, async () => {
      await refreshGuestTransferState(identity, consent.uid);
      return transferGuestSnapshotLocked(guest, consent, resumeOnly);
    });
  };

  const finalizeGuestTransfer = (active: SyncIdentity, promise: Promise<void>, succeeded: boolean): void => {
    if (activeTransfer?.promise !== promise) return;
    activeTransfer = null;
    if (!current() || !activeFor(active) || !durable) return;
    const requiresFreshPull = !projectionReady || durable.needsResync === true || durable.cleanResync?.phase === 'pending';
    const hasNormalWork = succeeded && !durable.guestTransfer && durable.conflicts.length === 0 && durable.pending.length > 0;
    // A failed guest request must not automatically retry guest data.  It may
    // only release the fenced normal coordinator for the peer's pull-only reset.
    if (requiresFreshPull || hasNormalWork) void run();
  };

  const transferGuestSnapshot = (guest: SyncSnapshot, consent: { uid: string; generation: number; transferId?: string }): Promise<void> => {
    const requestedTransferId = consent.transferId ?? durable?.guestTransfer?.rootTransferId;
    if (activeTransfer) {
      if (activeTransfer.uid === consent.uid && activeTransfer.generation === consent.generation && requestedTransferId === activeTransfer.transferId) return activeTransfer.promise;
      return Promise.reject(Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' }));
    }
    const active = identity;
    const promise = transferGuestSnapshotInternal(guest, consent);
    const transferId = durable?.guestTransfer?.rootTransferId ?? consent.transferId ?? '';
    activeTransfer = { uid: consent.uid, generation: consent.generation, transferId, promise };
    void promise.then(() => finalizeGuestTransfer(active, promise, true), () => finalizeGuestTransfer(active, promise, false));
    return promise;
  };

  const resumeGuestTransfer = (guest: SyncSnapshot, consent: { uid: string; generation: number; transferId: string }): Promise<void> => {
    if (activeTransfer) {
      if (activeTransfer.uid === consent.uid && activeTransfer.generation === consent.generation && activeTransfer.transferId === consent.transferId) return activeTransfer.promise;
      return Promise.reject(Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' }));
    }
    const active = identity;
    const promise = transferGuestSnapshotInternal(guest, consent, true);
    activeTransfer = { uid: consent.uid, generation: consent.generation, transferId: consent.transferId, promise };
    void promise.catch((error: unknown) => {
      if ((error as { code?: string }).code === 'RESYNC_REQUIRED') terminalGuestTransferResumes.add(transferResumeKey(consent.uid, consent.generation, consent.transferId));
    });
    void promise.then(() => finalizeGuestTransfer(active, promise, true), () => finalizeGuestTransfer(active, promise, false));
    return promise;
  };

  const endGuestTransferLocked = async ({ uid, generation, transferId }: { uid: string; generation: number; transferId: string }): Promise<void> => {
    const active = identity;
    const state = durable;
    const resumeKey = transferResumeKey(uid, generation, transferId);
    if (activeTransfer || !active.verified || active.uid !== uid || active.generation !== generation || !activeFor(active) || !state || state.uid !== uid || state.generation !== generation || !terminalGuestTransferResumes.has(resumeKey)) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    if (!state.guestTransfer || state.guestTransfer.rootTransferId !== transferId) {
      if (state.abandonedTransferIds?.includes(transferId)) return;
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    const transfer = state.guestTransfer;
    const receipt = guestTransferReceipt(transfer, active.generation);
    const ended: SyncDurableState = {
      ...state,
      guestTransfer: undefined,
      abandonedTransferIds: [...new Set([...(state.abandonedTransferIds ?? []), transferId])].slice(-20),
      completedTransfers: receipt ? [...(state.completedTransfers ?? []).filter((entry) => entry.rootTransferId !== transferId), receipt].slice(-20) : state.completedTransfers,
    };
    durable = ended;
    if (!await saveOrPause(active, ended)) {
      if (activeFor(active) && durable === ended) durable = state;
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    }
    const committed = durable;
    if (!activeFor(active)
      || !committed
      || committed.uid !== uid
      || committed.generation !== generation
      || !committed.abandonedTransferIds?.includes(transferId)
      || committed.guestTransfer) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    publish(committed.conflicts.length
        ? { kind: 'conflict', uid: active.uid, generation: active.generation, reason: 'CONFLICT' }
        : { kind: 'idle', uid: active.uid, generation: active.generation });
  };

  const endGuestTransfer = async (input: { uid: string; generation: number; transferId: string }): Promise<void> => {
    if (!options.withGuestTransferLock) return endGuestTransferLocked(input);
    return options.withGuestTransferLock(input.uid, async () => {
      await refreshGuestTransferState(identity, input.uid);
      return endGuestTransferLocked(input);
    });
  };

  return {
    observeIdentity(next) {
      if (disposed || (next.uid === identity.uid && next.generation === identity.generation && next.verified === identity.verified)) return;
      // clearRemote() may render before the account boundary changes. Do not
      // reactivate this exact rejected uid/generation from that render.
      if (next.verified && rejectedScope === runKey(next)) return;
      if (rejectedScope !== null) rejectedScope = null;
      identity = next; durable = null; persisted = null; projectionReady = false; publishedProjection = null; activeTransfer = null; guestSnapshot = null; options.clearRemote();
      if (!next.verified) { publish({ kind: 'idle', uid: null, generation: next.generation }); return; }
      publish({ kind: 'bootstrapping', uid: next.uid, generation: next.generation });
      const active = next;
      void options.load(next.uid).then((loaded) => {
        if (!identityFor(active)) return;
        const deviceId = typeof options.deviceId === 'function' ? options.deviceId() : options.deviceId;
        if (!identityFor(active)) return;
        if (loaded && loaded.deviceId !== deviceId) { publish({ kind: 'paused', uid: next.uid, generation: next.generation, reason: 'ACTOR_MISMATCH' }); return; }
        const restored = loaded !== null;
        const retained = retainedUnsaved.get(next.uid);
        if (retained && retained.state.deviceId !== deviceId) {
          // A retained outbox belongs to this physical browser installation.
          // Never attach it to a fresh/foreign device when no stored envelope
          // happens to be present yet.
          publish({ kind: 'paused', uid: next.uid, generation: next.generation, reason: 'ACTOR_MISMATCH' });
          return;
        }
        const restoredState: SyncDurableState = restored
          ? { ...loaded, generation: next.generation }
          : { version: 1 as const, uid: next.uid, generation: next.generation, deviceId, cursor: null, snapshot: null, revisions: {}, pending: [], conflicts: [] };
        // Reintroduce private recovery only after a fresh verification of the
        // same UID, and reconcile it with the just-read canonical envelope.
        // A different UID cannot observe or inherit this record.
        durable = retained
          ? reconcileSyncDurableState(retained.base, loaded, { ...retained.state, generation: next.generation })
          : restoredState;
        // Keep the actual read envelope as the next write's CAS/reconcile base.
        // `durable` alone is rebound to this auth generation for local fencing.
        persisted = loaded;
        projectionReady = restored && durable.snapshot !== null && !durable.needsResync;
        if (!activeFor(active) || !durable) return;
        if (durable.snapshot && !durable.needsResync) applyPublishedProjection(durable.snapshot, durable.revisions);
        if (!restored && !retained) { void run(); return; }
        const persistedState = durable;
        void save(active, persistedState).then((saved) => {
          if (!saved || !activeFor(active) || !durable) return;
          if (!durable.needsResync && durable.blockedOperationIds?.length && eligibleOperations(durable.pending, durable.blockedOperationIds).length === 0) {
            publish({ kind: 'conflict', uid: active.uid, generation: active.generation, reason: 'RESYNC_REQUIRED' });
            return;
          }
          void run();
        }).catch(() => {
          if (activeFor(active) && durable) publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'UNAVAILABLE' });
        });
      }).catch(() => { if (identityFor(active)) publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'INVALID_ENVELOPE' }); });
    },
    observeLocalSnapshot(snapshot, cause) {
      if (cause === 'timer' || !current() || !durable) return;
      const beforeLocal = durable;
      const visible = publishedProjection;
      // A full page fence prevents sending against an incomplete remote view,
      // but a previously rendered account may still be edited. Diff only that
      // rendered baseline; unobserved page records are never inferred deleted.
      // A completed peer baseline is safe to edit while a stale guest reply is
      // fenced: `visible` is refreshed from that canonical baseline above.
      // Pending/no-baseline resets remain non-editable until their full pull.
      if (!projectionReady && (!visible || (!beforeLocal.needsResync && beforeLocal.cleanResync?.phase !== 'completed'))) return;
      const localBase = projectionReady ? beforeLocal.snapshot : visible!.snapshot;
      const localRevisions = projectionReady ? beforeLocal.revisions : visible!.revisions;
      const next = businessSnapshot(snapshot);
      const expiredTaskKeys = new Set((beforeLocal.expiredTaskCopies ?? []).map((entry) => key(entry.originalOperation.entity, entry.originalOperation.entityId)));
      const blockedNonTaskKeys = new Set(beforeLocal.pending
        .filter((operation) => operation.entity !== 'task' && beforeLocal.blockedOperationIds?.includes(operation.operationId))
        .map((operation) => key(operation.entity, operation.entityId)));
      const unresolvedConflictBases = new Map((beforeLocal.conflicts ?? [])
        .filter((conflict) => beforeLocal.pending.some((operation) => operation.operationId === conflict.operation.operationId))
        .map((conflict) => [key(conflict.operation.entity, conflict.operation.entityId), conflict.operation.baseRevision]));
      const visibleOperations = localOperations(localBase, next, localRevisions, beforeLocal.pending, options.now?.() ?? new Date().toISOString())
        .map((operation) => {
          const baseRevision = unresolvedConflictBases.get(key(operation.entity, operation.entityId));
          if (baseRevision === undefined || (operation.kind === 'delete' && baseRevision === null)) return operation;
          return { ...operation, baseRevision } as SyncOperation;
        });
      const additions = visibleOperations
        .filter((operation) => !expiredTaskKeys.has(key(operation.entity, operation.entityId)) && !blockedNonTaskKeys.has(key(operation.entity, operation.entityId)) && !isInvalidWireOperation(operation));
      const contains = (entity: SyncEntity, entityId: string): boolean => {
        const items = entity === 'task' ? next.tasks : entity === 'todo' ? next.todos : entity === 'reminder' ? next.reminders : next.workspaceEntries;
        return items.some((item) => item.id === entityId);
      };
      const deferredDeletes = [...(beforeLocal.deferredDeletes ?? [])];
      // An undo/reappearance cancels a create-before-ACK delete intent.  The
      // ACK path repeats this presence check before it can create a delete.
      for (let index = deferredDeletes.length - 1; index >= 0; index -= 1) {
        const deferred = deferredDeletes[index];
        if (contains(deferred.entity, deferred.entityId)) deferredDeletes.splice(index, 1);
      }
      beforeLocal.pending.filter((operation) => operation.kind === 'upsert' && operation.baseRevision === null && !contains(operation.entity, operation.entityId)).forEach((operation) => {
        const hasDelete = beforeLocal.pending.some((candidate) => candidate.kind === 'delete' && candidate.entity === operation.entity && candidate.entityId === operation.entityId);
        if (!hasDelete && !deferredDeletes.some((entry) => entry.entity === operation.entity && entry.entityId === operation.entityId)) deferredDeletes.push({ entity: operation.entity, entityId: operation.entityId, creationOperationId: operation.operationId, occurredAt: options.now?.() ?? new Date().toISOString() });
      });
      // `localOperations` deliberately omits a delete of an unacknowledged
      // create. That is correct for the wire (it becomes deferredDeletes), but
      // not for the held projection: remove this visible record locally while
      // preserving every record not present in the last published baseline.
      const unversionedVisibleDeletes: SyncDeleteOperation[] = [];
      const collectUnversionedDeletes = <E extends SyncEntity>(entity: E, before: readonly { id: string }[], after: readonly { id: string }[]): void => {
        const afterIds = new Set(after.map((entry) => entry.id));
        before.forEach((entry) => {
          if (!afterIds.has(entry.id) && localRevisions[key(entity, entry.id)] === undefined) {
            unversionedVisibleDeletes.push({ operationId: operationId(), entity, kind: 'delete', entityId: entry.id, baseRevision: 0, occurredAt: options.now?.() ?? new Date().toISOString() });
          }
        });
      };
      collectUnversionedDeletes('task', localBase?.tasks ?? [], next.tasks);
      collectUnversionedDeletes('todo', localBase?.todos ?? [], next.todos);
      collectUnversionedDeletes('reminder', localBase?.reminders ?? [], next.reminders);
      collectUnversionedDeletes('workspace', (localBase?.workspaceEntries ?? []).filter((entry) => entry.id !== 'all'), next.workspaceEntries.filter((entry) => entry.id !== 'all'));
      const actualVisibleOperations = [...visibleOperations, ...unversionedVisibleDeletes];
      const accumulatedSnapshot = projectionReady
        ? next
        : applyChanges(beforeLocal.snapshot, actualVisibleOperations.map((operation) => acknowledgedChange(operation, beforeLocal.revisions[key(operation.entity, operation.entityId)] ?? operation.baseRevision ?? 0)));
      if (!projectionReady && visible) publishedProjection = { snapshot: next, revisions: visible.revisions };
      const candidate = { ...beforeLocal, snapshot: accumulatedSnapshot, pending: [...beforeLocal.pending, ...additions], deferredDeletes };
      durable = candidate;
      const active: SyncIdentity = identity;
      void save(active, candidate).then((saved) => { if (saved && activeFor(active) && durable) void run(); }).catch(() => {
        if (activeFor(active) && durable) publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'UNAVAILABLE' });
      });
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getStatus: () => status,
    getDurableState: () => durable,
    getConfirmedTaskRevision(uid, taskId) {
      if (!current() || durable?.uid !== uid || persisted?.uid !== uid || durable.needsResync || persisted.needsResync) return undefined;
      if (!persisted.snapshot?.tasks.some((task) => task.id === taskId && task.status === 'active')
        || !durable.snapshot?.tasks.some((task) => task.id === taskId && task.status === 'active')) return undefined;
      // The snapshot includes optimistic edits. A positive revision alone
      // could be the tombstone preceding an unacknowledged restore.
      if (durable.pending.some((operation) => operation.entity === 'task' && operation.entityId === taskId)
        || persisted.pending.some((operation) => operation.entity === 'task' && operation.entityId === taskId)) return undefined;
      const taskKey = key('task', taskId);
      const revision = persisted.revisions[taskKey];
      return Number.isSafeInteger(revision) && revision > 0 && durable.revisions[taskKey] === revision
        && !isTaskRevisionSuperseded(uid, taskId, revision) ? revision : undefined;
    },
    isTaskRevisionSuperseded,
    getGuestTransferCompletion({ uid, generation, transferId }) {
      if (!current() || !durable || durable.uid !== uid || durable.generation !== generation) return null;
      // Durable state is rebound to the current auth generation on reload; the
      // UID-scoped digest remains the identity of the original consent snapshot.
      const receipt = durable.completedTransfers?.find((entry) => entry.rootTransferId === transferId);
      const snapshot = guestSnapshot?.transferId === transferId && guestSnapshot.isOriginalConsent ? guestSnapshot.snapshot : null;
      // A resumed snapshot is never treated as the original consent snapshot.
      // New callers use the digest-checked asynchronous completion path.
      if (!receipt || !snapshot) return null;
      const acknowledgements: GuestTransferAck[] = [];
      for (const acknowledgement of receipt.acknowledgements) {
        const transferredValue = guestValue(snapshot, acknowledgement.entity, acknowledgement.entityId);
        // A mismatch means the consent snapshot is not the original digest-bound one.
        if (transferredValue === null) return null;
        acknowledgements.push({ ...acknowledgement, transferredValue });
      }
      return { uid, generation, transferId, acknowledgements };
    },
    async getGuestTransferCompletionForCurrent(snapshot, { uid, generation, transferId }) {
      if (!current() || !durable || durable.uid !== uid || durable.generation !== generation) return null;
      const receipt = durable.completedTransfers?.find((entry) => entry.rootTransferId === transferId);
      if (!receipt?.cleanupDigests) return null;
      const expectedByOperation = new Map(receipt.cleanupDigests.map((entry) => [entry.operationId, entry]));
      const acknowledgements: GuestTransferAck[] = [];
      for (const acknowledgement of receipt.acknowledgements) {
        const expected = expectedByOperation.get(acknowledgement.operationId);
        const currentValue = expected && expected.entity === acknowledgement.entity && expected.entityId === acknowledgement.entityId
          ? guestValue(snapshot, acknowledgement.entity, acknowledgement.entityId) : null;
        if (currentValue === null || !expected || await valueDigest(currentValue) !== expected.digest) continue;
        acknowledgements.push({ ...acknowledgement, transferredValue: currentValue });
      }
      if (!current() || !durable || durable.uid !== uid || durable.generation !== generation || !durable.completedTransfers?.some((entry) => entry === receipt)) return null;
      return { uid, generation, transferId, acknowledgements };
    },
    transferGuestSnapshot,
    resumeGuestTransfer,
    endGuestTransfer,
    async acknowledgeGuestCleanup({ uid, generation, transferId }) {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !state || state.uid !== uid || state.generation !== generation || state.guestTransfer || !state.completedTransfers?.some((entry) => entry.rootTransferId === transferId)) {
        throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
      }
      const next = { ...state, completedTransfers: state.completedTransfers.filter((entry) => entry.rootTransferId !== transferId) };
      durable = next;
      if (!await saveOrPause(active, next)) {
        if (activeFor(active) && durable === next) durable = state;
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      }
    },
    async resolveConflict({ operationId, strategy, uid, generation, serverRevision, latestOperationId, entity, entityId }) {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !state || !activeFor(active) || !projectionReady) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      const conflict = state.conflicts.find((entry) => entry.operation.operationId === operationId);
      if (!conflict || conflict.serverRecord.revision !== serverRevision) throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
      if (!state.snapshot) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
      const chain = conflictPendingChain(state.pending, conflict, state.blockedOperationIds, state.guestTransfer);
      const local = chain.at(-1);
      if (!local
        || (entity !== undefined && entity !== conflict.operation.entity)
        || (entityId !== undefined && entityId !== conflict.operation.entityId)
        || (latestOperationId !== undefined && latestOperationId !== local.operationId)) {
        throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
      }
      if (strategy === 'both' && local.kind === 'delete') throw Object.assign(new Error('TOMBSTONE_CANNOT_BE_COPIED'), { code: 'CONFLICT' });
      const remaining = state.conflicts.filter((entry) => entry !== conflict);
      const removedOperationIds = new Set(chain.map((operation) => operation.operationId));
      const transferBatchIndex = state.guestTransfer?.batches.findIndex((batch) => batch.operations.some((operation) => removedOperationIds.has(operation.operationId)));
      let snapshot = strategy === 'local'
        ? applyChanges(state.snapshot, [acknowledgedChange(local, state.revisions[key(local.entity, local.entityId)] ?? 0)])
        : applyChanges(state.snapshot, [conflict.serverRecord]);
      let pending = state.pending.filter((operation) => !removedOperationIds.has(operation.operationId));
      if (strategy !== 'server') {
        if (strategy === 'both') {
          const copiedId = requestId();
          const copy = structuredClone(local) as SyncUpsertOperation;
          copy.entityId = copiedId;
          copy.payload = { ...copy.payload, id: copiedId };
          snapshot = applyChanges(snapshot, [liveChange(copy, copiedId, 0)]);
          pending = [...pending, { ...copy, operationId: requestId(), baseRevision: null, occurredAt: options.now?.() ?? new Date().toISOString() }];
        } else {
          const replacement = { ...local, operationId: requestId(), baseRevision: serverRevision, occurredAt: options.now?.() ?? new Date().toISOString() };
          pending = [...pending, replacement];
        }
      }
      const guestTransfer = transferBatchIndex === undefined || transferBatchIndex < 0 || !state.guestTransfer
        ? state.guestTransfer
        : (() => {
            const replaced = state.guestTransfer.batches.map((batch, index) => index === transferBatchIndex
              ? { ...batch, operations: batch.operations.filter((operation) => !removedOperationIds.has(operation.operationId)) }
              : batch);
            const removedBeforeNext = replaced.slice(0, state.guestTransfer.nextBatch).filter((batch) => batch.operations.length === 0).length;
            const batches = replaced.filter((batch) => batch.operations.length > 0);
            return { ...state.guestTransfer, batches, nextBatch: Math.max(0, state.guestTransfer.nextBatch - removedBeforeNext) };
          })();
      // Every accepted choice has observed the authoritative server revision.
      // The local replacement is intentionally rebased to it, so retaining the
      // obsolete revision would prevent the normal sender from selecting it.
      const revisions = { ...state.revisions, [key(conflict.serverRecord.entity, conflict.serverRecord.entityId)]: Math.max(state.revisions[key(conflict.serverRecord.entity, conflict.serverRecord.entityId)] ?? 0, conflict.serverRecord.revision) };
      const next = { ...state, snapshot, pending, conflicts: remaining, guestTransfer, revisions,
        taskDeletionRevisions: retainTaskDeletionRevisions(
          [snapshot, state.snapshot, publishedProjection?.snapshot], state.taskDeletionRevisions, observedTaskConflictDeletions(state.conflicts),
        ),
      };
      durable = next;
      if (!await saveOrPause(active, next)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      applyPublishedProjection(durable.snapshot ?? snapshot, durable.revisions); void run();
    },
    async resolveExpiredTask({ operationId, uid, generation }) {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !activeFor(active) || !state || state.uid !== uid || state.generation !== generation || !projectionReady) {
        throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      }
      if (state.expiredTaskCopies?.some((entry) => entry.originalOperationId === operationId)) return;
      const original = state.pending.find((operation) => operation.operationId === operationId);
      if (!original || original.entity !== 'task' || original.kind !== 'upsert' || !state.blockedOperationIds?.includes(operationId) || !state.snapshot) {
        throw Object.assign(new Error('STALE_EXPIRED_OPERATION'), { code: 'RESYNC_REQUIRED' });
      }
      const copyTaskId = requestId();
      const currentTask = state.snapshot.tasks.find((task) => task.id === original.entityId);
      // A purged server base can legitimately be absent from a later local
      // projection. The blocked positive-base operation is then the only
      // intact copy; recover from it without replaying that old identity.
      const source = currentTask
        ? createPortableTaskSnapshot([currentTask], []).tasks[0]
        : structuredClone(original.payload) as Record<string, unknown>;
      const { reminders, ...payload } = source;
      void reminders;
      const copy = { operationId: requestId(), entity: 'task' as const, kind: 'upsert' as const, entityId: copyTaskId, baseRevision: null, occurredAt: options.now?.() ?? new Date().toISOString(), payload: { ...payload, id: copyTaskId } } as SyncUpsertOperation;
      const withoutExpiredOriginal = { ...state.snapshot, tasks: state.snapshot.tasks.filter((task) => task.id !== original.entityId) };
      const snapshot = applyChanges(withoutExpiredOriginal, [liveChange(copy, copyTaskId, 0)]);
      const archivedOriginal: SyncOperation = { ...original, payload: structuredClone(payload) } as SyncOperation;
      const next = {
        ...state,
        snapshot,
        pending: [...state.pending.filter((operation) => key(operation.entity, operation.entityId) !== key(original.entity, original.entityId)), copy],
        blockedOperationIds: state.blockedOperationIds.filter((candidate) => candidate !== operationId),
        expiredTaskCopies: [...(state.expiredTaskCopies ?? []), { originalOperationId: operationId, originalOperation: archivedOriginal, copyOperationId: copy.operationId, copyTaskId }],
      };
      durable = next;
      if (!await saveOrPause(active, next)) {
        if (activeFor(active) && durable === next) durable = state;
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      }
      if (!durable?.expiredTaskCopies?.some((entry) => entry.originalOperationId === operationId && entry.copyOperationId === copy.operationId)) {
        throw Object.assign(new Error('STALE_EXPIRED_OPERATION'), { code: 'RESYNC_REQUIRED' });
      }
      if (!activeFor(active) || !durable) return;
      applyPublishedProjection(durable.snapshot ?? snapshot, durable.revisions);
      void run();
    },
    isIdentityRejected(candidate) {
      return candidate.verified && rejectedScope === runKey(candidate);
    },
    retry: async () => {
      if (!current() || !durable) {
        await retryRetainedUnsaved();
        return;
      }
      await run();
    },
    dispose() { disposed = true; listeners.clear(); },
  };
}
