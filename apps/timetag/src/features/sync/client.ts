'use client';

import { decodeSyncResponse, encodeSyncRequest, MAX_ID_LENGTH, type LiveSyncChange, type ReminderSyncPayload, type SyncChange, type SyncConflict, type SyncDeleteOperation, type SyncEntity, type SyncErrorCode, type SyncOperation, type SyncRequest, type SyncResponse, type SyncUpsertOperation, type TaskOrderRequest, type TaskSyncPayload, type TombstoneSyncChange } from '@/domain/sync-contract/index.cjs';
import type { Task } from '@/domain/task.types';
import type { ReminderRecord } from '@/domain/reminder.contract';
import { tickTimerWithBoundaries } from '@/domain/timer.logic';
import { DEFAULT_WORKSPACES, type WorkspaceEntry } from '@/domain/workspaces';
import { createPortableTaskSnapshot, restorePortableTaskSnapshot, type PersistedTaskSnapshot } from '@/store/task.persistence';
import { createAccountOrder, type PreviousTaskOrderInput, type TaskOrderChoiceInput, type TaskOrderMoveInput, type TaskOrderScope, type TaskOrderStorage, type TaskOrderView } from './account-order';
import { browserTaskOrderStorage } from './storage';

export type { PreviousTaskOrderInput, TaskOrderChoiceInput, TaskOrderMoveInput, TaskOrderPreview, TaskOrderScope, TaskOrderStorage, TaskOrderView } from './account-order';

export type SyncIdentity = { uid: string; generation: number; verified: true } | { uid: null; generation: number; verified: false };
export type SyncSnapshot = Pick<PersistedTaskSnapshot, 'formatVersion' | 'tasks' | 'reminders' | 'todos'> & { workspaceEntries: readonly WorkspaceEntry[] };

interface LocalProjectionAck {
  revision: number;
  kind: 'upsert' | 'delete';
}

export interface ProjectionAcknowledgement extends LocalProjectionAck {
  operationId: string;
  entity: 'task' | 'todo';
  entityId: string;
}

export const MAX_PROJECTION_ACKNOWLEDGEMENTS = 500;

/**
 * TaskProvider uses this evidence to retain interaction state across a local acknowledgement
 * and invalidate it after a newer peer change or an unproven resync.
 */
export interface SyncProjectionEvidence {
  completedResyncId?: string;
  revisions: Readonly<Record<string, number>>;
  localAcknowledgements: ReadonlyMap<string, LocalProjectionAck>;
  pendingBases: ReadonlyMap<string, number | null>;
  unverifiedTargets: ReadonlySet<string>;
}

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
export type SyncStatus = { kind: 'idle' | 'bootstrapping' | 'syncing' | 'paused' | 'conflict' | 'offline'; uid: string | null; generation: number; reason?: SyncErrorCode | 'identity-not-ready'; retryingAccountChanges?: true };
type GuestTransferAcknowledgement = { entity: SyncEntity; entityId: string; operationId: string; revision: number };
/**
 * Cleanup compares transferredValue with the original guest record, including its
 * original task link when a reminder was relinked during transfer.
 */
export type GuestTransferAck = GuestTransferAcknowledgement & { transferredValue: unknown };
type GuestCleanupDigest = { entity: SyncEntity; entityId: string; operationId: string; digest: string; sourceEntityId?: string };
type GuestTransferReceipt = { rootTransferId: string; generation: number; sourceDigest?: string; acknowledgements: readonly GuestTransferAcknowledgement[]; cleanupDigests?: readonly GuestCleanupDigest[] };
type GuestTaskLink = {
  sourceTaskId: string;
  sourceTaskTitle?: string;
  targetTaskId: string;
  taskOperationId?: string;
  revision?: number;
  sourceCleanupDigest?: string;
};
type GuestTransferBatch = {
  transferId: string;
  operations: readonly SyncOperation[];
  conditionalReminder?: true;
  preparedAttempted?: boolean;
};
type GuestTransfer = {
  rootTransferId: string;
  generation: number;
  batches: readonly GuestTransferBatch[];
  nextBatch: number;
  acknowledgements?: readonly GuestTransferAcknowledgement[];
  sourceDigest?: string;
  cleanupDigests?: readonly GuestCleanupDigest[];
  taskLinks?: readonly GuestTaskLink[];
  preparedReminderLinks?: readonly PreparedGuestReminderLink[];
  requiresExplicitResume?: true;
  reminderCollisionBatchId?: string;
};
export type GuestReminderLinkChoice = { operationId: string; taskId: string; revision: number };
type PreparedGuestReminderLink = GuestReminderLinkChoice & { sourceTaskId?: string };
type GuestTransferConsent = { uid: string; generation: number; transferId?: string; initialOnly?: true };
type SyncConflictChoice = { operationId: string; strategy: 'local' | 'server' | 'both'; uid: string; generation: number; serverRevision: number; latestOperationId?: string; entity?: SyncEntity; entityId?: string };
type CreationAcknowledgement = { operationId: string; entity: SyncEntity; entityId: string; revision: number; materializedDeleteOperationId?: string };
type CleanResync = { id: string; phase: 'pending' | 'completed' };
type RecordedSyncConflict = { operation: SyncOperation; serverRecord: SyncChange };
type WorkspaceTaskRecord = LiveSyncChange<'task'> | TombstoneSyncChange<'task'>;
type ExpiredRecordSource =
  | { entity: 'todo'; payload: SyncUpsertOperation<'todo'>['payload'] }
  | { entity: 'reminder'; payload: ReminderRecord }
  | { entity: 'workspace'; payload: WorkspaceEntry };
export type LinkedWorkspaceTask = { id: string; payload: SyncUpsertOperation<'task'>['payload'] };
type RetainedWorkspaceTask = LinkedWorkspaceTask & {
  origin?: { baseRevision: number | null; operationIds: readonly string[]; superseded?: true };
};
type WorkspaceReassignment = {
  destinationWorkspaceId: string;
  linkedTasks: readonly LinkedWorkspaceTask[];
  retainedTasks?: readonly RetainedWorkspaceTask[];
  retainedTasksDetached?: true;
  removedTaskIds?: readonly string[];
};
type ExpiredRecordResolution = {
  original: SyncUpsertOperation<'todo' | 'reminder' | 'workspace'>;
  retiredOperationIds: readonly string[];
  replacements: readonly { operationId: string; entityId: string }[];
  reassignment?: WorkspaceReassignment;
};

type SavedWorkspaceTaskDraft = LinkedWorkspaceTask & {
  sourceOperationId: string;
  appliedOperationIds: readonly string[];
};

type WorkspaceRecoveryAccountEdit = { operationId: string; sourceOperationId: string };

type UnseenWorkspaceTaskDraft = RetainedWorkspaceTask & {
  sourceOperationId: string;
};

export function savedWorkspaceTaskKey(sourceOperationId: string, taskId: string): string {
  return JSON.stringify([sourceOperationId, taskId]);
}

interface ExpiredRecordConsent {
  operationId: string;
  uid: string;
  generation: number;
  expectedPayload: unknown;
  destinationWorkspaceId?: string;
  expectedLinkedTasks?: readonly LinkedWorkspaceTask[];
  expectedRetainedTasks?: readonly LinkedWorkspaceTask[];
}

type ExpiredRecordChoice = ExpiredRecordSource & {
  operationId: string;
  linkedTasks: readonly LinkedWorkspaceTask[];
  retainedTasks: readonly LinkedWorkspaceTask[];
  removedTaskIds: readonly string[];
  destinations: readonly WorkspaceEntry[];
};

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
  /** The device cache has incorporated a server response and cannot seed previous task order. */
  accountSnapshotRefreshed?: true;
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
  /** Terminal history refusals and explicit device-only archives for other records. */
  historyExpiredOperationIds?: readonly string[];
  expiredRecordResolutions?: readonly ExpiredRecordResolution[];
  /** Device-only edits to retained task drafts, separate from confirmation receipts and the outbox. */
  savedWorkspaceTaskDrafts?: readonly SavedWorkspaceTaskDraft[];
  /** Server rows withheld from the editable projection while workspace changes are held. */
  heldWorkspaceTaskRecords?: readonly WorkspaceTaskRecord[];
  /** Detached delete intents, excluded from the live task's sync chain. */
  detachedWorkspaceTaskOperationIds?: readonly string[];
  /** Independent pending Account edits that met a held workspace task chain. */
  workspaceRecoveryAccountEdits?: readonly WorkspaceRecoveryAccountEdit[];
  /** Operations which already consumed their one clean-resync retry. */
  resyncOperationIds?: readonly string[];
  /** Bounded operation tombstones prevent a stale tab from replaying an ACKed outbox entry. */
  settledOperationIds?: readonly string[];
  /** Server receipts for the latest acknowledged task or To-do operation on each target. */
  projectionAcknowledgements?: readonly ProjectionAcknowledgement[];
  /** Explicit guest-import work only. It is deliberately separate from the ordinary outbox. */
  guestTransfer?: GuestTransfer;
  /** Completed explicit transfer roots are retained so an ACK-lost UI retry is a no-op. */
  completedTransferIds?: readonly string[];
  /** Terminally ended roots must not be revived by a stale tab. They are not completions. */
  abandonedTransferIds?: readonly string[];
  /** Bounded correlations, not guest snapshots. The current consent snapshot
   * reconstructs exact local values when cleanup is attempted. */
  completedTransfers?: readonly GuestTransferReceipt[];
}

interface SyncTransportOptions { taskOrder?: boolean }

export interface SyncTransport {
  taskOrder?: true;
  sync(request: SyncRequest, options?: SyncTransportOptions): Promise<SyncResponse>;
}
export interface SyncEnvironment { visible: boolean; online: boolean }
export interface SyncScheduler { setTimeout(callback: () => void, delayMs: number): () => void }
type SyncRunTrigger = 'account' | 'local' | 'scheduled' | 'resume' | 'storage' | 'explicit' | 'order';
type SyncCadence = { kind: 'healthy'; dueAt: number } | { kind: 'retry'; step: number; dueAt: number };
interface SyncResponseSettlement {
  committedAt?: number;
  blockedRecords: boolean;
  rejectedOperationIds: readonly string[];
  conflictReason: SyncErrorCode;
  emptyWriteResponse: boolean;
}
interface LocalSyncObservation {
  previous: SyncSnapshot;
  timerTickAt?: string;
}

export interface SyncCoordinator {
  observeIdentity(identity: SyncIdentity): void;
  observeEnvironment(environment: SyncEnvironment): void;
  refresh(): void;
  isIdentityRejected(identity: SyncIdentity): boolean;
  observeLocalSnapshot(snapshot: SyncSnapshot, cause: 'local' | 'timer', observation?: LocalSyncObservation): void;
  subscribe(listener: (status: SyncStatus) => void): () => void;
  getStatus(): SyncStatus;
  getDurableState(): SyncDurableState | null;
  getTaskOrder(): TaskOrderView;
  moveTaskOrder(input: TaskOrderMoveInput): Promise<void>;
  chooseTaskOrder(input: TaskOrderChoiceInput): Promise<void>;
  restorePreviousTaskOrder(input: PreviousTaskOrderInput): Promise<void>;
  retryTaskOrder(scope: TaskOrderScope): Promise<void>;
  getConfirmedTaskRevision(uid: string, taskId: string): number | undefined;
  /** An unpinned legacy receipt becomes ineligible once any authoritative deletion is observed. */
  isTaskRevisionSuperseded(uid: string, taskId: string, revision?: number): boolean;
  getGuestTransferCompletion(input: { uid: string; generation: number; transferId: string }): { uid: string; generation: number; transferId: string; acknowledgements: readonly GuestTransferAck[] } | null;
  getGuestTransferCompletionForCurrent(snapshot: SyncSnapshot, input: { uid: string; generation: number; transferId: string }): Promise<{ uid: string; generation: number; transferId: string; acknowledgements: readonly GuestTransferAck[] } | null>;
  /** Starts an explicitly confirmed, create-only guest import. It never reads or deletes guest storage. */
  transferGuestSnapshot(snapshot: SyncSnapshot, consent: GuestTransferConsent): Promise<void>;
  /** Explicitly resumes only the immutable batches of an existing consent root. */
  resumeGuestTransfer(currentSnapshot: SyncSnapshot, consent: { uid: string; generation: number; transferId: string }, choices?: readonly GuestReminderLinkChoice[]): Promise<void>;
  /** Ends only a Resume which just received a terminal RESYNC_REQUIRED response. */
  endGuestTransfer(input: { uid: string; generation: number; transferId: string }): Promise<void>;
  /** Removes digest-only cleanup evidence after TaskProvider commits local cleanup. */
  acknowledgeGuestCleanup(input: { uid: string; generation: number; transferId: string }): Promise<void>;
  /** Resolves a recorded real conflict only when the displayed account generation and revision still match. */
  resolveConflict(input: SyncConflictChoice): Promise<void>;
  /** Explicitly copies a retention-expired task under a fresh id; it never recreates the old server record. */
  resolveExpiredTask(input: { operationId: string; uid: string; generation: number }): Promise<void>;
  resolveExpiredRecord(input: ExpiredRecordConsent): Promise<void>;
  retryStorage(): Promise<void>;
  retry(): Promise<void>;
  dispose(): void;
}

export interface SyncCoordinatorOptions {
  transport: SyncTransport;
  deviceId: string | (() => string);
  load: (uid: string) => Promise<SyncDurableState | null>;
  /** A durable adapter may return the atomically reconciled account state.  Void
   * remains valid for existing adapters and focused coordinator fixtures. */
  save: {
    (uid: string, state: SyncDurableState, base?: SyncDurableState | null): Promise<void | SyncDurableState>;
    /** Required for recovery decisions, which must observe and consume the same locked state. */
    updateLocked?: UpdateLockedSyncState;
  };
  /** Serializes explicit guest-transfer work across tabs. Production must supply
   * a fail-closed Web Lock adapter; focused coordinator fixtures may omit it. */
  withGuestTransferLock?: <T>(uid: string, callback: () => Promise<T> | T) => Promise<T>;
  applyRemote: (snapshot: SyncSnapshot, evidence: SyncProjectionEvidence) => void;
  clearRemote: () => void;
  now?: () => string;
  requestId?: () => string;
  scheduler?: SyncScheduler;
  taskOrderStorage?: TaskOrderStorage;
}

export type UpdateLockedSyncState = (
  uid: string,
  selectUpdate: (current: SyncDurableState | null) => SyncDurableState | null,
) => Promise<{ applied: true; state: SyncDurableState } | { applied: false; state: SyncDurableState | null }>;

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
  return new TextEncoder().encode(JSON.stringify(encodeSyncRequest(request, { allowTaskOrder: request.taskOrder !== undefined }))).byteLength;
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
    tasks: source.tasks.filter((item) => pendingIds.has(key('task', item.id)) || pendingIds.has(key('workspace', item.workspace))),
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

function sameCreationReceipt(left: CreationAcknowledgement, right: CreationAcknowledgement): boolean {
  return left.operationId === right.operationId && left.entity === right.entity
    && left.entityId === right.entityId && left.revision === right.revision;
}

function matchesBoundDelete(creation: CreationAcknowledgement, operation: SyncOperation | ProjectionAcknowledgement | undefined): boolean {
  return operation?.kind === 'delete' && operation.operationId === creation.materializedDeleteOperationId
    && operation.entity === creation.entity && operation.entityId === creation.entityId;
}

function reconcileCreationAcknowledgements(base: readonly CreationAcknowledgement[] | undefined, current: readonly CreationAcknowledgement[] | undefined, incoming: readonly CreationAcknowledgement[] | undefined): CreationAcknowledgement[] {
  const currentById = new Map((current ?? []).map((entry) => [entry.operationId, entry]));
  const incomingById = new Map((incoming ?? []).map((entry) => [entry.operationId, entry]));
  return reconcileEntries(base, current, incoming, (entry) => entry.operationId).map((entry) => {
    const currentReceipt = currentById.get(entry.operationId);
    const incomingReceipt = incomingById.get(entry.operationId);
    const materializedDeleteOperationId = (currentReceipt && sameCreationReceipt(entry, currentReceipt) ? currentReceipt.materializedDeleteOperationId : undefined)
      ?? (incomingReceipt && sameCreationReceipt(entry, incomingReceipt) ? incomingReceipt.materializedDeleteOperationId : undefined);
    return materializedDeleteOperationId ? { ...entry, materializedDeleteOperationId } : entry;
  });
}

function provenGuestTransferProgress(transfer: GuestTransfer): GuestTransfer {
  const expected = new Map(transfer.batches.flatMap((batch) => batch.operations.map((operation) => [operation.operationId, operation] as const)));
  const acknowledgements = new Map<string, GuestTransferAcknowledgement>();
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

function reconcileGuestTransferProgress(base: GuestTransfer | undefined, current: GuestTransfer, incoming: GuestTransfer, resolvedConflictIds: ReadonlySet<string>): GuestTransfer {
  // ACKs are the only delivery proof, but an explicit conflict decision is
  // also authoritative: a stale Resume must not put its removed guest row
  // back into the immutable root batch.
  const baseOperationIds = new Set(base?.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)) ?? []);
  const incomingOperationIds = new Set(incoming.batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)));
  const removedOperationIds = new Set([...resolvedConflictIds].filter((operationId) => baseOperationIds.has(operationId) && !incomingOperationIds.has(operationId)));
  // Only a writer based on the locked definition can install a new batch
  // payload. A peer's ordinary save may contribute ACKs without replacing it.
  const definition = base && sameGuestTransferDefinition(base, current) ? incoming : current;
  const batches = definition.batches
    .map((batch) => ({ ...batch, operations: batch.operations.filter((operation) => !removedOperationIds.has(operation.operationId)) }))
    .filter((batch) => batch.operations.length > 0);
  const liveOperationIds = new Set(batches.flatMap((batch) => batch.operations.map((operation) => operation.operationId)));
  const acknowledgements = [...(current.acknowledgements ?? []), ...(incoming.acknowledgements ?? [])]
    .filter((acknowledgement) => liveOperationIds.has(acknowledgement.operationId));
  const taskLinks = definition.taskLinks?.map((link) => {
    const confirmed = [current, incoming].flatMap((transfer) => transfer.taskLinks ?? []).find((candidate) =>
      candidate.sourceTaskId === link.sourceTaskId && candidate.targetTaskId === link.targetTaskId
      && candidate.taskOperationId === link.taskOperationId && candidate.revision !== undefined);
    return confirmed && link.revision === undefined ? { ...link, revision: confirmed.revision } : link;
  });
  return provenGuestTransferProgress({
    ...definition, batches, acknowledgements, taskLinks,
    cleanupDigests: definition.cleanupDigests?.filter((entry) => liveOperationIds.has(entry.operationId)),
    preparedReminderLinks: definition.preparedReminderLinks?.filter((entry) => liveOperationIds.has(entry.operationId)),
  });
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

function sameGuestTransferDefinition(left: GuestTransfer, right: GuestTransfer): boolean {
  return left.rootTransferId === right.rootTransferId
    && left.sourceDigest === right.sourceDigest
    && sameSyncValue(left.batches, right.batches)
    && left.requiresExplicitResume === right.requiresExplicitResume
    && left.reminderCollisionBatchId === right.reminderCollisionBatchId
    && sameSyncValue(left.preparedReminderLinks, right.preparedReminderLinks)
    && sameSyncValue(left.taskLinks?.map(({ revision: _revision, ...link }) => link),
      right.taskLinks?.map(({ revision: _revision, ...link }) => link));
}

function guestTransferReceipt(transfer: GuestTransfer, generation: number, acknowledgements: readonly GuestTransferAcknowledgement[] = transfer.acknowledgements ?? []): GuestTransferReceipt {
  const proven = provenGuestTransferProgress({ ...transfer, acknowledgements });
  const acknowledgedIds = new Set((proven.acknowledgements ?? []).map((entry) => entry.operationId));
  const receiptAcknowledgements = [...(proven.acknowledgements ?? [])];
  const digests = (proven.cleanupDigests ?? []).filter((entry) => acknowledgedIds.has(entry.operationId));
  for (const link of proven.taskLinks ?? []) {
    if (!link.taskOperationId || !link.sourceCleanupDigest || link.revision === undefined) continue;
    receiptAcknowledgements.push({ entity: 'task', entityId: link.targetTaskId, operationId: link.taskOperationId, revision: link.revision });
    digests.push({ entity: 'task', entityId: link.targetTaskId, sourceEntityId: link.sourceTaskId, operationId: link.taskOperationId, digest: link.sourceCleanupDigest });
  }
  return {
    rootTransferId: proven.rootTransferId,
    generation,
    sourceDigest: proven.sourceDigest,
    acknowledgements: receiptAcknowledgements,
    cleanupDigests: proven.cleanupDigests || digests.length ? digests : undefined,
  };
}

function guestLinkTaskRevisions(state: SyncDurableState): Map<string, number> {
  const revisions = new Map<string, number>();
  if (state.needsResync || state.cleanResync?.phase === 'pending' || !state.snapshot) return revisions;
  const unsettledTasks = new Set([...accountPending(state), ...state.conflicts.map(({ operation }) => operation)]
    .filter(({ entity }) => entity === 'task').map(({ entityId }) => entityId));
  for (const { id } of state.snapshot.tasks) {
    const revision = state.revisions[key('task', id)];
    if (Number.isSafeInteger(revision) && revision > 0 && !unsettledTasks.has(id)
      && !wasTaskRevisionSuperseded(state, id, revision)) revisions.set(id, revision);
  }
  return revisions;
}

type GuestReminderLinkRequirement = {
  operationId: string;
  reminder: ReminderSyncPayload;
  sourceTaskTitle?: string;
  automatic?: GuestReminderLinkChoice;
};

export function guestReminderTransferNeedsEnd(state: SyncDurableState): boolean {
  const transfer = state.guestTransfer;
  const batch = transfer?.batches[transfer.nextBatch];
  if (!transfer || !batch) return false;
  if (transfer.reminderCollisionBatchId === batch.transferId) return true;
  // Older prepared front batches have no send marker. They may have reached
  // the server, while a later batch cannot run until this one is acknowledged.
  if (batch.preparedAttempted === false || !state.snapshot || state.needsResync || state.cleanResync?.phase === 'pending') return false;
  const operationIds = new Set(batch.operations.map(({ operationId }) => operationId));
  const acknowledgedIds = new Set(transfer.acknowledgements?.map(({ operationId }) => operationId));
  const unacknowledgedLinks = transfer.preparedReminderLinks?.filter(({ operationId }) =>
    operationIds.has(operationId) && !acknowledgedIds.has(operationId));
  if (!unacknowledgedLinks?.length) return false;
  const revisions = guestLinkTaskRevisions(state);
  return unacknowledgedLinks.some(({ taskId, revision }) => revisions.get(taskId) !== revision);
}

export function guestReminderLinkRequirements(state: SyncDurableState, onlyBatch?: number): GuestReminderLinkRequirement[] {
  const transfer = state.guestTransfer;
  if (!transfer) return [];
  const tasks = new Map<string, { operation: SyncUpsertOperation<'task'>; batchIndex: number }>();
  transfer.batches.forEach(({ operations }, batchIndex) => {
    for (const operation of operations) {
      if (operation.entity === 'task' && operation.kind === 'upsert') tasks.set(operation.entityId, { operation, batchIndex });
    }
  });
  const acknowledged = new Map((transfer.acknowledgements ?? []).map((receipt) => [receipt.operationId, receipt]));
  const decisions = new Map((transfer.taskLinks ?? []).map((link) => [link.sourceTaskId, link]));
  const prepared = new Map((transfer.preparedReminderLinks ?? []).map((link) => [link.operationId, link]));
  const taskRevisions = guestLinkTaskRevisions(state);
  const requirements: GuestReminderLinkRequirement[] = [];
  transfer.batches.forEach(({ operations }, batchIndex) => {
    if (batchIndex < transfer.nextBatch || (onlyBatch !== undefined && batchIndex !== onlyBatch)) return;
    for (const operation of operations) {
      if (operation.entity !== 'reminder' || operation.kind !== 'upsert' || !operation.payload.taskId
        || acknowledged.has(operation.operationId)) continue;
      const { operationId, payload } = operation;
      const prior = prepared.get(operationId);
      const taskId = operation.payload.taskId;
      const sourceTaskId = prior?.sourceTaskId ?? taskId;
      const sourceTaskTitle = decisions.get(sourceTaskId)?.sourceTaskTitle ?? tasks.get(sourceTaskId)?.operation.payload.title;
      const requirement = { operationId, reminder: payload, sourceTaskTitle };
      if (prior) {
        if (prior.taskId !== taskId || taskRevisions.get(taskId) !== prior.revision) requirements.push(requirement);
        continue;
      }
      const decision = decisions.get(taskId);
      if (decision) {
        const revision = taskRevisions.get(decision.targetTaskId);
        const automatic = revision !== undefined && revision === decision.revision
          ? { operationId, taskId: decision.targetTaskId, revision } : undefined;
        requirements.push({ ...requirement, automatic });
        continue;
      }
      const original = tasks.get(taskId);
      const acknowledgement = original && acknowledged.get(original.operation.operationId);
      if (original && original.batchIndex <= batchIndex) {
        if (!acknowledgement && original.batchIndex >= transfer.nextBatch) continue;
        if (acknowledgement && taskRevisions.get(taskId) === acknowledgement.revision) continue;
      }
      // Legacy conflict choices removed the source operation and recorded no
      // destination. The remaining reminder cannot distinguish those choices.
      requirements.push(requirement);
    }
  });
  return requirements;
}

type GuestReminderTaskOption = { task: TaskSyncPayload; revision: number };

export function guestReminderTaskOptions(state: SyncDurableState): GuestReminderTaskOption[] {
  const revisions = guestLinkTaskRevisions(state);
  return (state.snapshot?.tasks ?? []).flatMap((task) => {
    const revision = revisions.get(task.id);
    return revision === undefined ? [] : [{ task: taskWirePayload(task), revision }];
  });
}

function prepareGuestReminderLinks(state: SyncDurableState, transfer: GuestTransfer, choices: readonly GuestReminderLinkChoice[]): GuestTransfer | null {
  const supplied = new Map(choices.map((choice) => [choice.operationId, choice]));
  if (supplied.size !== choices.length) return null;
  const taskRevisions = guestLinkTaskRevisions(state);
  const selected = new Map<string, GuestReminderLinkChoice>();
  for (const requirement of guestReminderLinkRequirements(state)) {
    const choice = requirement.automatic ?? supplied.get(requirement.operationId);
    const revision = choice && taskRevisions.get(choice.taskId);
    if (!choice || revision === undefined || revision !== choice.revision) return null;
    if (!requirement.automatic) supplied.delete(requirement.operationId);
    selected.set(requirement.operationId, choice);
  }
  if (supplied.size > 0) return null;
  if (selected.size === 0) return transfer;
  const preparedReminderLinks = (transfer.preparedReminderLinks ?? []).filter(({ operationId }) => !selected.has(operationId));
  const priorLinks = new Map(transfer.preparedReminderLinks?.map((link) => [link.operationId, link]));
  const replacedIds = new Map<string, string>();
  const batches = transfer.batches.flatMap((batch) => {
    const operations = batch.operations.map((operation) => {
      const choice = selected.get(operation.operationId);
      if (!choice || operation.entity !== 'reminder' || operation.kind !== 'upsert') return operation;
      const operationId = requestId();
      replacedIds.set(operation.operationId, operationId);
      preparedReminderLinks.push({ ...choice, operationId, sourceTaskId: priorLinks.get(operation.operationId)?.sourceTaskId ?? operation.payload.taskId });
      return { ...operation, operationId, payload: { ...operation.payload, taskId: choice.taskId } };
    });
    if (operations.every((operation, index) => operation === batch.operations[index])) return [batch];
    if (batch.conditionalReminder) return [{ ...batch, transferId: requestId(), operations, preparedAttempted: false }];
    // A changed create batch has a new fingerprint. Unchanged peers keep their
    // operation IDs and bytes so the server can still recognize prior ACKs.
    return budgetGuestBatches(operations, () => requestId(), {
      protocolVersion: 1, requestId: GUEST_BUDGET_REQUEST_ID, expectedUid: state.uid, deviceId: state.deviceId, cursor: GUEST_BUDGET_CURSOR,
    }).map((replacement) => ({ ...replacement, preparedAttempted: false }));
  });
  return { ...transfer, batches, preparedReminderLinks, cleanupDigests: transfer.cleanupDigests?.map((entry) => {
    const operationId = replacedIds.get(entry.operationId);
    return operationId ? { ...entry, operationId } : entry;
  }) };
}

function acknowledgeGuestTaskLinks(transfer: GuestTransfer | undefined, flight: ReadonlyMap<string, SyncOperation>, acknowledgements: ReadonlyMap<string, number>): GuestTransfer | undefined {
  if (!transfer?.taskLinks?.length) return transfer;
  let changed = false;
  const taskLinks = transfer.taskLinks.map((link) => {
    if (link.revision !== undefined || !link.taskOperationId) return link;
    const operation = flight.get(link.taskOperationId);
    const revision = acknowledgements.get(link.taskOperationId);
    if (revision === undefined || operation?.entity !== 'task' || operation.kind !== 'upsert' || operation.entityId !== link.targetTaskId) return link;
    changed = true;
    return { ...link, revision };
  });
  return changed ? { ...transfer, taskLinks } : transfer;
}

function guestReminderLinkError(message = 'GUEST_REMINDER_LINK_REQUIRED'): Error & { code: 'CONFLICT' } {
  return Object.assign(new Error(message), { code: 'CONFLICT' as const });
}

function interruptedGuestReminderTransfer(): Error & { code: 'RESYNC_REQUIRED' } {
  return Object.assign(new Error('GUEST_REMINDER_TRANSFER_INTERRUPTED'), { code: 'RESYNC_REQUIRED' as const });
}

function sameOperationExceptBaseRevision(left: SyncOperation, right: SyncOperation): boolean {
  if (left.kind !== right.kind || left.operationId !== right.operationId || left.entity !== right.entity || left.entityId !== right.entityId || left.occurredAt !== right.occurredAt) return false;
  return left.kind === 'delete' || (right.kind === 'upsert' && JSON.stringify(left.payload) === JSON.stringify(right.payload));
}

function rebasePendingOperation(base: SyncOperation | undefined, current: SyncOperation, incoming: SyncOperation | undefined): SyncOperation {
  if (isPlacementPeerConflict(current) || isRecoveryDeviceRetry(current)) return current;
  if (!base || !incoming || JSON.stringify(base) === JSON.stringify(incoming) || !sameOperationExceptBaseRevision(base, incoming) || !sameOperationExceptBaseRevision(current, incoming)) return current;
  const revision = Math.max(current.baseRevision ?? 0, incoming.baseRevision ?? 0);
  return current.kind === 'delete' ? { ...current, baseRevision: revision } : { ...current, baseRevision: revision || null };
}

function retainProjectionAcknowledgements(
  revisions: Readonly<Record<string, number>>,
  current: readonly ProjectionAcknowledgement[] = [],
  incoming: readonly ProjectionAcknowledgement[] = [],
): readonly ProjectionAcknowledgement[] | undefined {
  if (current.length === 0 && incoming.length === 0) return undefined;
  const receipts = new Map<string, ProjectionAcknowledgement>();
  for (const receipt of [...current, ...incoming]) {
    const target = key(receipt.entity, receipt.entityId);
    if (receipt.revision < (revisions[target] ?? 0)) continue;
    const previous = receipts.get(target);
    if (previous && previous.revision >= receipt.revision) {
      if (previous.revision === receipt.revision && (previous.operationId !== receipt.operationId || previous.kind !== receipt.kind)) receipts.delete(target);
      continue;
    }
    receipts.delete(target);
    receipts.set(target, receipt);
  }
  return receipts.size ? [...receipts.values()].slice(-MAX_PROJECTION_ACKNOWLEDGEMENTS) : undefined;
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
  const accountSnapshotRefreshed = current.accountSnapshotRefreshed
    ?? (current.deviceId === incoming.deviceId ? incoming.accountSnapshotRefreshed : undefined);
  // The ordinary (one tab) case must retain exact semantics: ACKs clear
  // blocks/transfers and an empty snapshot is a real server baseline.
  if (base && JSON.stringify(base) === JSON.stringify(current)) {
    return structuredClone(accountSnapshotRefreshed ? { ...incoming, accountSnapshotRefreshed } : incoming);
  }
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
  const recordResolutions = new Map((current.expiredRecordResolutions ?? []).map((receipt) => [receipt.original.operationId, receipt]));
  const baseRecordResolutions = new Set((base?.expiredRecordResolutions ?? []).map(({ original }) => original.operationId));
  const acceptedRecordResolutions: ExpiredRecordResolution[] = [];
  const rejectedRecordResolutions: ExpiredRecordResolution[] = [];
  for (const receipt of incoming.expiredRecordResolutions ?? []) {
    const id = receipt.original.operationId;
    if (baseRecordResolutions.has(id)) continue;
    const existing = recordResolutions.get(id);
    if (existing && sameSyncValue(existing, receipt)) continue;
    if (existing || !recoveryStillApplies(base, current, receipt)) {
      receipt.retiredOperationIds.forEach((operationId) => rejectedRecoveryIds.add(operationId));
      receipt.replacements.forEach(({ operationId }) => rejectedCopyOperationIds.add(operationId));
      rejectedRecordResolutions.push(receipt);
    } else {
      recordResolutions.set(id, receipt);
      receipt.retiredOperationIds.forEach((operationId) => recoveredOperationIds.add(operationId));
      acceptedRecordResolutions.push(receipt);
    }
  }
  const savedDrafts = new Map((current.savedWorkspaceTaskDrafts ?? [])
    .map((draft) => [savedWorkspaceTaskKey(draft.sourceOperationId, draft.id), draft]));
  const baseDrafts = new Map((base?.savedWorkspaceTaskDrafts ?? [])
    .map((draft) => [savedWorkspaceTaskKey(draft.sourceOperationId, draft.id), draft]));
  const incomingReceipts = new Map((incoming.expiredRecordResolutions ?? [])
    .map((receipt) => [receipt.original.operationId, receipt]));
  for (const draft of incoming.savedWorkspaceTaskDrafts ?? []) {
    const key = savedWorkspaceTaskKey(draft.sourceOperationId, draft.id);
    const receipt = recordResolutions.get(draft.sourceOperationId);
    const original = receipt?.reassignment?.retainedTasks?.find(({ id }) => id === draft.id);
    if (!original || !receipt?.reassignment?.retainedTasksDetached || !sameSyncValue(receipt, incomingReceipts.get(draft.sourceOperationId))) continue;
    const saved = savedDrafts.get(key);
    const applied = new Set(saved?.appliedOperationIds);
    if (draft.appliedOperationIds.every((id) => applied.has(id))) continue;
    const before = baseDrafts.get(key)?.payload ?? original.payload;
    const payload = saved ? mergePeerTaskEdit(before, saved.payload, draft.payload).payload : draft.payload;
    savedDrafts.set(key, { ...draft, payload, appliedOperationIds: [...new Set([...applied, ...draft.appliedOperationIds])] });
  }
  // A recovery deliberately consumes the whole local chain for its task. If a
  // stale recovery is rejected, its removed peers are still live in the newer
  // writer and must remain pending rather than being mistaken for ACKs.
  const currentPendingIds = new Set(current.pending.map((operation) => operation.operationId));
  const currentHeldTaskOperationIds = heldWorkspaceTaskOperationIds(current);
  const incomingSettledIds = new Set(incoming.settledOperationIds);
  const obsoleteHeldAcknowledgements = new Set(current.pending.flatMap((operation) => {
    if (operation.entity !== 'task' || operation.kind !== 'upsert' || !currentHeldTaskOperationIds.has(operation.operationId)
      || !incomingSettledIds.has(operation.operationId) || recoveredOperationIds.has(operation.operationId)) return [];
    const revision = current.revisions[key('task', operation.entityId)];
    const acknowledgement = incoming.projectionAcknowledgements?.find((receipt) => receipt.operationId === operation.operationId
      && receipt.entity === 'task' && receipt.entityId === operation.entityId && receipt.kind === 'upsert');
    // An older writer's ACK can remove the operation without replacing the
    // optimistic row retained alongside the locked writer's newer revision.
    return revision !== undefined && (!acknowledgement || acknowledgement.revision < revision) ? [operation.operationId] : [];
  }));
  const effectiveRemovedOperationIds = new Set(pendingDelta.removed.filter((operationId) => {
    const operation = basePending.get(operationId);
    return !rejectedRecoveryIds.has(operationId) && !obsoleteHeldAcknowledgements.has(operationId)
      && !(operation && currentPendingIds.has(operationId) && rejectedRecoveryKeys.has(key(operation.entity, operation.entityId)));
  }));
  const settled = new Set(current.settledOperationIds ?? []);
  const retiredRecordIds = new Set([...recordResolutions.values()].flatMap((receipt) => receipt.retiredOperationIds));
  const reassignmentIds = workspaceReassignmentIds([...recordResolutions.values()]);
  const retiredAckTargets = new Set((base?.pending ?? []).flatMap((operation) => operation.kind === 'upsert'
    && retiredRecordIds.has(operation.operationId) && incomingSettledIds.has(operation.operationId)
    ? [key(operation.entity, operation.entityId)] : []));
  effectiveRemovedOperationIds.forEach((operationId) => settled.add(operationId));
  const incomingPending = new Map(incoming.pending.map((operation) => [operation.operationId, operation]));
  const detachedIds = new Set(current.detachedWorkspaceTaskOperationIds);
  const pending = current.pending
    .filter((operation) => !retiredRecordIds.has(operation.operationId) && (!effectiveRemovedOperationIds.has(operation.operationId)
      || (current.blockedOperationIds?.includes(operation.operationId) && !recoveredOperationIds.has(operation.operationId))))
    .map((operation) => detachedIds.has(operation.operationId) || reassignmentIds.has(operation.operationId)
      || currentHeldTaskOperationIds.has(operation.operationId)
      || (operation.kind === 'delete' && retiredAckTargets.has(key(operation.entity, operation.entityId)))
      ? operation
      : rebasePendingOperation(basePending.get(operation.operationId), operation, incomingPending.get(operation.operationId)));
  const existing = new Set(pending.map((operation) => operation.operationId));
  const unseenResolutions = (current.expiredRecordResolutions ?? []).filter(({ original, reassignment }) => reassignment && !baseRecordResolutions.has(original.operationId));
  const trackedRecoveryIds = new Set([...(current.workspaceRecoveryAccountEdits ?? []), ...(incoming.workspaceRecoveryAccountEdits ?? [])]
    .map(({ operationId }) => operationId));
  const hasWorkspaceRecovery = unseenResolutions.length > 0 || trackedRecoveryIds.size > 0;
  const baseTasks = new Map(hasWorkspaceRecovery ? base?.snapshot?.tasks.map((task) => [task.id, task]) : []);
  const currentTasks = new Map(hasWorkspaceRecovery ? current.snapshot?.tasks.map((task) => [task.id, task]) : []);
  const incomingTasks = new Map(hasWorkspaceRecovery ? incoming.snapshot?.tasks.map((task) => [task.id, task]) : []);
  const unseenMoves = new Map<string, { sourceId: string; destinationId: string }>();
  const unconfirmedLinks = new Map<string, string>();
  const unseenDetachedTasks = new Map<string, UnseenWorkspaceTaskDraft[]>();
  const incomingDetached = new Set(incoming.detachedWorkspaceTaskOperationIds);
  const detachedTasks = new Set([...recordResolutions.values()].flatMap(({ reassignment }) =>
    reassignment?.retainedTasksDetached ? (reassignment.retainedTasks ?? []).map(({ id }) => id) : []));
  for (const operation of incoming.pending) {
    if (operation.entity === 'task' && operation.kind === 'delete' && detachedTasks.has(operation.entityId)
      && incomingDetached.has(operation.operationId)) detachedIds.add(operation.operationId);
  }
  for (const { original, reassignment } of unseenResolutions) {
    if (!reassignment) continue;
    for (const { id } of reassignment.linkedTasks) {
      if (baseTasks.get(id)?.workspace === original.entityId) {
        unseenMoves.set(id, { sourceId: original.entityId, destinationId: reassignment.destinationWorkspaceId });
      }
    }
    for (const task of reassignment.retainedTasks ?? []) {
      if (!reassignment.retainedTasksDetached) {
        unconfirmedLinks.set(task.id, original.entityId);
        continue;
      }
      const candidates = unseenDetachedTasks.get(task.id) ?? [];
      candidates.push({ ...task, sourceOperationId: original.operationId });
      unseenDetachedTasks.set(task.id, candidates);
    }
    for (const id of reassignment.removedTaskIds ?? []) unconfirmedLinks.set(id, original.entityId);
  }
  const draftEdits = new Map<string, UnseenWorkspaceTaskDraft>();
  const projectedDraftTasks = new Set<string>();
  for (const [taskId, candidates] of unseenDetachedTasks) {
    const baseTask = baseTasks.get(taskId);
    const baseOperation = base ? pendingForTarget(base, 'task', taskId).findLast((operation) =>
      matchingWorkspaceTaskDraft(candidates, baseTask, operation) !== undefined) : undefined;
    const incomingOperations = pendingForTarget(incoming, 'task', taskId);
    const draft = matchingWorkspaceTaskDraft(candidates, baseTask, baseOperation);
    if (draft && baseOperation) {
      const anchor = incomingOperations.findIndex(({ operationId }) => operationId === baseOperation.operationId);
      if (anchor >= 0) {
        for (const operation of incomingOperations.slice(anchor + 1)) {
          if (operation.baseRevision !== baseOperation.baseRevision) continue;
          draftEdits.set(operation.operationId, draft);
          if (operation.kind === 'delete') break;
        }
      }
    }
    const projectedOperation = incomingOperations.at(-1);
    const projectedTask = incomingTasks.get(taskId);
    if (matchingWorkspaceTaskDraft(candidates, projectedTask, projectedOperation)
      || (projectedOperation?.kind === 'upsert' && draftEdits.has(projectedOperation.operationId)
        && projectedTask && sameSyncValue(taskWirePayload(projectedTask), projectedOperation.payload))) {
      projectedDraftTasks.add(taskId);
    }
  }
  // A later deletion fences the account projection without identifying a draft.
  const projectsObsoleteAccountTask = (operation: SyncOperation) => operation.entity === 'task'
    && (unseenDetachedTasks.has(operation.entityId) || trackedRecoveryIds.has(operation.operationId))
    && wasTaskRevisionSuperseded(current, operation.entityId, operation.baseRevision ?? undefined);
  const heldPeerEdits = new Set<string>();
  const heldPeerTasks = new Set<string>();
  const peerEditIds = new Map<string, string>();
  const mergedTaskPayloads = new Map<string, TaskSyncPayload>();
  const previousPeerEdits = new Map<string, SyncUpsertOperation<'task'>>();
  pendingDelta.added.forEach((operation) => {
    const id = operation.operationId;
    const move = operation.entity === 'task' ? unseenMoves.get(operation.entityId) : undefined;
    const draft = draftEdits.get(id);
    const previous = previousPeerEdits.get(operation.entityId);
    const previousPeerPayload = previous?.baseRevision === operation.baseRevision ? previous.payload : undefined;
    if ((move || draft) && operation.entity === 'task' && operation.kind === 'upsert') previousPeerEdits.set(operation.entityId, operation);
    if (settled.has(id) || retiredRecordIds.has(id) || rejectedCopyOperationIds.has(id) || existing.has(id)) return;
    let admitted = operation;
    const unconfirmedSource = operation.entity === 'task' ? unconfirmedLinks.get(operation.entityId) : undefined;
    if (operation.entity === 'task' && draft) {
      if (operation.kind === 'upsert') {
        // The stale tab edited the obsolete lifetime. Fold its changed fields
        // into the device draft before the operation can enter the outbox.
        heldPeerTasks.add(operation.entityId);
        const draftKey = savedWorkspaceTaskKey(draft.sourceOperationId, draft.id);
        const saved = savedDrafts.get(draftKey);
        if (!saved?.appliedOperationIds.includes(id)) {
          const baseTask = baseTasks.get(draft.id);
          const before = previousPeerPayload ?? (baseTask ? taskWirePayload(baseTask) : draft.payload);
          const { payload } = mergePeerTaskEdit(before, saved?.payload ?? draft.payload, operation.payload);
          savedDrafts.set(draftKey, { id: draft.id, sourceOperationId: draft.sourceOperationId, payload,
            appliedOperationIds: [...(saved?.appliedOperationIds ?? []), id] });
        }
        return;
      }
      detachedIds.add(id);
      heldPeerEdits.add(id);
    } else if (projectsObsoleteAccountTask(operation)) {
      heldPeerTasks.add(operation.entityId);
    } else if (operation.kind === 'upsert' && operation.entity === 'task' && unconfirmedSource !== undefined
      && (operation.payload.workspace === unconfirmedSource || baseTasks.get(operation.entityId)?.workspace === unconfirmedSource)) {
      heldPeerEdits.add(id);
    } else if (move && operation.entity === 'task' && !isRecoveryDeviceRetry(operation)) {
      const { entityId } = operation;
      const before = baseTasks.get(entityId);
      const task = currentTasks.get(entityId);
      const revision = current.revisions[key('task', entityId)];
      const newerLifetime = wasTaskRevisionSuperseded(current, entityId, operation.baseRevision ?? undefined);
      if (newerLifetime || (operation.kind === 'upsert' && (!task || pending.some((entry) => entry.entity === 'task' && entry.entityId === entityId && entry.kind === 'delete')))) {
        heldPeerEdits.add(id);
      } else if (operation.kind === 'upsert' && before && task) {
        const canonical = mergedTaskPayloads.get(entityId) ?? taskWirePayload(task);
        const { payload, overlaps } = mergePeerTaskEdit(previousPeerPayload ?? taskWirePayload(before), canonical, operation.payload, move);
        const predecessors = pending.filter((entry) => entry.entity === 'task' && entry.entityId === entityId);
        const unresolved = predecessors.find(isPlacementPeerConflict);
        const requiresChoice = overlaps || unresolved !== undefined || isPlacementPeerConflict(operation);
        const operationId = isPlacementPeerConflict(operation) ? id : placementPeerEditId(id, requiresChoice);
        // A pending predecessor can make the projection newer than its proven
        // server value. Let its actual ACK advance a compatible edit.
        let baseRevision = operation.baseRevision;
        if (unresolved) baseRevision = unresolved.baseRevision;
        else if (!requiresChoice && predecessors.length === 0) baseRevision = revision ?? baseRevision;
        const revised = { ...operation, payload, baseRevision, operationId };
        if (isInvalidWireOperation(revised)) heldPeerEdits.add(id);
        else {
          // A new payload has its own identity. The confirmed placement and
          // any replay of its lost ACK retain their original operation ID.
          if (operationId !== id) {
            settled.add(id);
            if (settled.has(operationId) || existing.has(operationId)) return;
          }
          admitted = revised;
          peerEditIds.set(id, operationId);
          mergedTaskPayloads.set(entityId, payload);
        }
      }
    }
    if (heldPeerEdits.has(id)) heldPeerTasks.add(operation.entityId);
    pending.push(structuredClone(admitted));
    existing.add(admitted.operationId);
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
  // Two tabs can synthesize different IDs before either sees the locked save.
  // Keep the already committed binding and discard the contender before its
  // queued delete can hide a newer projection or be sent with a rebased revision.
  const currentCreations = new Map((current.deviceId === incoming.deviceId ? current.creationAcknowledgements ?? [] : [])
    .map((entry) => [entry.operationId, entry]));
  for (const creation of incoming.creationAcknowledgements ?? []) {
    const id = creation.materializedDeleteOperationId;
    if (!id || basePending.has(id) || currentPendingIds.has(id)) continue;
    const operation = incomingPending.get(id);
    if (!matchesBoundDelete(creation, operation) || operation?.baseRevision !== creation.revision) continue;
    const pendingIndex = pending.findIndex((candidate) => candidate.operationId === id);
    if (pendingIndex === -1) continue;

    const previous = currentCreations.get(creation.operationId);
    const canonical = previous && sameCreationReceipt(previous, creation) ? previous : undefined;
    const canonicalId = canonical?.materializedDeleteOperationId;
    const alreadyBound = canonical && canonicalId !== undefined && (
      settled.has(canonicalId)
      || current.pending.some((candidate) => matchesBoundDelete(canonical, candidate))
      || current.projectionAcknowledgements?.some((receipt) => matchesBoundDelete(canonical, receipt) && receipt.revision > canonical.revision)
    );
    const rejected = alreadyBound || revisions[key(creation.entity, creation.entityId)] !== creation.revision;
    const acknowledgementIndex = creationAcknowledgements.findIndex((entry) => sameCreationReceipt(entry, creation));
    if (rejected) pending.splice(pendingIndex, 1);
    if (acknowledgementIndex !== -1) {
      creationAcknowledgements[acknowledgementIndex] = rejected
        ? canonical ?? { ...creation, materializedDeleteOperationId: undefined }
        : creation;
    }
  }
  const incomingAdvanced = incoming.cursor !== (base?.cursor ?? null);
  let snapshot = cleanSource ? structuredClone(cleanSource.snapshot) : reconcileSnapshotByRevision(base, current, incoming, incomingAdvanced);
  const replaceValue = (source: SyncSnapshot, entity: SyncEntity, entityId: string, value: unknown): SyncSnapshot => {
    const replace = <T extends { id: string }>(values: readonly T[]) => {
      if (value === undefined) return values.filter((entry) => entry.id !== entityId);
      const replacement = structuredClone(value) as T;
      return values.some((entry) => entry.id === entityId)
        ? values.map((entry) => entry.id === entityId ? replacement : entry)
        : [...values, replacement];
    };
    if (entity === 'task') return { ...source, tasks: replace(source.tasks) };
    if (entity === 'todo') return { ...source, todos: replace(source.todos) };
    if (entity === 'reminder') return { ...source, reminders: replace(source.reminders) };
    return { ...source, workspaceEntries: replace(source.workspaceEntries) };
  };
  if (snapshot) {
    for (const [taskId, { sourceId }] of unseenMoves) {
      const taskKey = key('task', taskId);
      // A stale projection can arrive with an unrelated cursor advance. Keep
      // the canonical placement (or absence) until a newer task row proves it.
      const incomingTask = incomingTasks.get(taskId);
      if ((!incomingTask || incomingTask.workspace === sourceId || heldPeerTasks.has(taskId))
        && (incoming.revisions[taskKey] ?? 0) <= (current.revisions[taskKey] ?? 0)) {
        snapshot = replaceValue(snapshot, 'task', taskId, currentTasks.get(taskId));
      }
    }
    for (const taskId of new Set([...unconfirmedLinks.keys(), ...unseenDetachedTasks.keys(), ...heldPeerTasks])) {
      const taskKey = key('task', taskId);
      const sourceId = unconfirmedLinks.get(taskId);
      const staleDraft = projectedDraftTasks.has(taskId);
      if ((staleDraft || (sourceId !== undefined && incomingTasks.get(taskId)?.workspace === sourceId) || heldPeerTasks.has(taskId))
        && cleanSource !== incoming
        && (cleanSource === current || (incoming.revisions[taskKey] ?? 0) <= (current.revisions[taskKey] ?? 0))) {
        snapshot = replaceValue(snapshot, 'task', taskId, currentTasks.get(taskId));
      } else if (staleDraft) {
        const record = workspaceTaskRecord(incoming, taskId);
        snapshot = record && (!cleanSource || cleanSource === incoming) && record.revision === revisions[taskKey]
          ? applyChanges(snapshot, [record])
          : replaceValue(snapshot, 'task', taskId, undefined);
      }
    }
  }
  // Project the operations admitted by the locked merge, including any new
  // peer edit identity, so the next local observation sees the same values.
  const pendingById = new Map(pending.map((operation) => [operation.operationId, operation]));
  const additionIds = new Set([...currentPendingDelta.added, ...pendingDelta.added].map(({ operationId }) => peerEditIds.get(operationId) ?? operationId));
  const additions = [...additionIds].flatMap((id) => {
    const operation = pendingById.get(id);
    return operation && !settled.has(id) && !rejectedCopyOperationIds.has(id) && !heldPeerEdits.has(id) && !detachedIds.has(id)
      && !projectsObsoleteAccountTask(operation)
      ? [operation] : [];
  });
  if (snapshot && additions.length) snapshot = applyChanges(snapshot, additions.map((operation) => acknowledgedChange(operation, incoming.revisions[key(operation.entity, operation.entityId)] ?? current.revisions[key(operation.entity, operation.entityId)] ?? 0)));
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
  if (snapshot) {
    for (const receipt of rejectedRecordResolutions) {
      const { entity, entityId } = receipt.original;
      snapshot = replaceValue(snapshot, entity, entityId, valueFor(current.snapshot, entity, entityId));
      const replacementEntity = receipt.reassignment ? 'task' : entity;
      for (const replacement of receipt.replacements) {
        snapshot = replaceValue(snapshot, replacementEntity, replacement.entityId, valueFor(current.snapshot, replacementEntity, replacement.entityId));
      }
    }
    for (const receipt of recordResolutions.values()) {
      const { entity, entityId } = receipt.original;
      // A stale writer cannot put the obsolete local identity back into the
      // projection. A later server record with that ID remains authoritative.
      if (acceptedRecordResolutions.includes(receipt) || (!baseRecordResolutions.has(receipt.original.operationId)
        && valueFor(current.snapshot, entity, entityId) === undefined && revisions[key(entity, entityId)] === undefined)) {
        snapshot = replaceValue(snapshot, entity, entityId, undefined);
      }
    }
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
    ...heldPeerEdits,
  ]);
  for (const receipt of acceptedRecordResolutions) {
    if (!receipt.reassignment?.retainedTasksDetached) continue;
    const chains = workspaceTaskChains(current, receipt.original.entityId);
    for (const { id } of receipt.reassignment.retainedTasks ?? []) {
      for (const operation of chains.get(id)?.operations ?? []) {
        if (operation.kind !== 'delete') continue;
        detachedIds.add(operation.operationId);
        retainedBlockedOperationIds.add(operation.operationId);
      }
    }
  }
  if (snapshot) {
    let blockedSnapshot: SyncSnapshot = snapshot;
    pending.forEach((operation) => {
      if (!retainedBlockedOperationIds.has(operation.operationId) || heldPeerEdits.has(operation.operationId)
        || detachedIds.has(operation.operationId)) return;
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
    for (const receipt of acceptedRecordResolutions) {
      if (!receipt.reassignment?.retainedTasksDetached) continue;
      const changes = (receipt.reassignment.retainedTasks ?? []).map(({ id }) => releaseRetainedWorkspaceTask(current, id));
      snapshot = applyChanges(snapshot, changes);
    }
  }
  const materializedDeletes: SyncDeleteOperation[] = [];
  for (let index = deferredDeletes.length - 1; index >= 0; index -= 1) {
    const deferred = deferredDeletes[index];
    const entityKey = key(deferred.entity, deferred.entityId);
    const acknowledgement = creationAcknowledgements.find((entry) => entry.operationId === deferred.creationOperationId
      && entry.entity === deferred.entity && entry.entityId === deferred.entityId);
    const revision = acknowledgement?.revision;
    const boundId = acknowledgement?.materializedDeleteOperationId;
    if (boundId && (settled.has(boundId) || pending.some((operation) => matchesBoundDelete(acknowledgement, operation)))) {
      deferredDeletes.splice(index, 1);
      continue;
    }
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
  const historyExpiredOperationIds = [...new Set([...(current.historyExpiredOperationIds ?? []), ...(incoming.historyExpiredOperationIds ?? [])])]
    .filter((operationId) => retainedBlockedOperationIds.has(operationId));
  const holds = { pending, revisions, blockedOperationIds, resyncOperationIds, historyExpiredOperationIds };
  const heldTaskIds = new Set(heldWorkspaceTaskChains(holds).map(({ anchor }) => anchor.entityId));
  const heldWorkspaceTaskRecords = retainWorkspaceTaskRecords(
    holds,
    (cleanSource ?? current).heldWorkspaceTaskRecords, cleanSource ? undefined : incoming.heldWorkspaceTaskRecords,
    accountTaskRecordsWithoutPending(cleanSource ?? current, heldTaskIds),
    cleanSource ? undefined : accountTaskRecordsWithoutPending(incoming, heldTaskIds),
  );
  const currentTransfer = current.guestTransfer;
  const baseTransfer = base?.guestTransfer;
  const endAgainstLiveTransfer = currentTransfer && baseTransfer
    && currentTransfer.rootTransferId === baseTransfer.rootTransferId
    && incoming.abandonedTransferIds?.includes(currentTransfer.rootTransferId)
    && !base?.abandonedTransferIds?.includes(currentTransfer.rootTransferId)
    && incoming.guestTransfer === undefined
    ? { current: currentTransfer, base: baseTransfer }
    : undefined;
  const acceptStaleEnd = endAgainstLiveTransfer && sameGuestTransferDefinition(endAgainstLiveTransfer.current, endAgainstLiveTransfer.base);
  const rejectStaleEnd = endAgainstLiveTransfer !== undefined && !acceptStaleEnd;
  // End retires the live transfer and records any cleanup proof together.
  // Reject the whole End delta when a peer changed the transfer definition.
  const completedTransferIds = rejectStaleEnd ? current.completedTransferIds ?? []
    : [...new Set([...(current.completedTransferIds ?? []), ...(incoming.completedTransferIds ?? [])])].slice(-20);
  const abandonedTransferIds = rejectStaleEnd ? current.abandonedTransferIds ?? []
    : [...new Set([...(current.abandonedTransferIds ?? []), ...(incoming.abandonedTransferIds ?? [])])].slice(-20);
  const transferChanged = !rejectStaleEnd && JSON.stringify(baseTransfer ?? null) !== JSON.stringify(incoming.guestTransfer ?? null);
  const incomingTransfer = incoming.guestTransfer && !abandonedTransferIds.includes(incoming.guestTransfer.rootTransferId) ? incoming.guestTransfer : undefined;
  const currentLiveTransfer = currentTransfer && !abandonedTransferIds.includes(currentTransfer.rootTransferId) ? currentTransfer : undefined;
  const resolvedConflictIds = new Set((base?.conflicts ?? [])
    .filter((conflict) => !(incoming.conflicts ?? []).some((entry) => entry.operation.operationId === conflict.operation.operationId))
    .map((conflict) => conflict.operation.operationId));
  const guestTransferRoot = currentLiveTransfer?.rootTransferId ?? incomingTransfer?.rootTransferId;
  const guestTransfer = guestTransferRoot && completedTransferIds.includes(guestTransferRoot) ? undefined : !transferChanged ? currentLiveTransfer : incomingTransfer === undefined && currentLiveTransfer?.rootTransferId === base?.guestTransfer?.rootTransferId ? undefined : !currentLiveTransfer ? (incomingTransfer ? provenGuestTransferProgress(incomingTransfer) : undefined) : currentLiveTransfer.rootTransferId === incomingTransfer?.rootTransferId
    ? reconcileGuestTransferProgress(baseTransfer, currentLiveTransfer, incomingTransfer, resolvedConflictIds)
    : currentLiveTransfer;
  let completedTransfers = rejectStaleEnd ? current.completedTransfers ?? []
    : reconcileEntries(base?.completedTransfers, current.completedTransfers, incoming.completedTransfers, (entry) => entry.rootTransferId)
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
    if (receipt.acknowledgements.length) completedTransfers = [...completedTransfers.filter((entry) => entry.rootTransferId !== receipt.rootTransferId), receipt].slice(-20);
  }
  const reconciledExpiredCopies = reconcileEntries(base?.expiredTaskCopies, current.expiredTaskCopies, incoming.expiredTaskCopies, (entry) => entry.originalOperationId)
    .flatMap((entry) => {
      if (!rejectedRecoveryIds.has(entry.originalOperationId)) return [entry];
      const existingRecovery = currentExpiredCopies.get(entry.originalOperationId);
      return existingRecovery ? [structuredClone(existingRecovery)] : [];
    });
  const conflicts = liveConflicts([...(current.conflicts ?? []), ...(incoming.conflicts ?? [])],
    pending.filter(({ operationId }) => !detachedIds.has(operationId)), guestTransfer);
  const needsResync = cleanSource ? (cleanResync?.phase === 'pending' || undefined) : current.needsResync || incoming.needsResync || undefined;
  const reconciled: SyncDurableState = {
    ...current,
    ...(accountSnapshotRefreshed && { accountSnapshotRefreshed }),
    generation: incoming.generation,
    cursor: cleanSource ? cleanSource.cursor : endAgainstLiveTransfer ? current.cursor : incomingAdvanced ? incoming.cursor : current.cursor,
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
    historyExpiredOperationIds,
    expiredRecordResolutions: [...recordResolutions.values()],
    savedWorkspaceTaskDrafts: savedDrafts.size ? [...savedDrafts.values()] : undefined,
    heldWorkspaceTaskRecords,
    detachedWorkspaceTaskOperationIds: detachedIds.size ? pending
      .filter(({ operationId }) => detachedIds.has(operationId)).map(({ operationId }) => operationId) : undefined,
    conflicts,
    expiredTaskCopies: reconciledExpiredCopies,
    guestTransfer,
    completedTransferIds,
    abandonedTransferIds,
    completedTransfers,
    settledOperationIds: [...settled].slice(-500),
    projectionAcknowledgements: retainProjectionAcknowledgements(
      revisions,
      current.deviceId === incoming.deviceId ? current.projectionAcknowledgements : undefined,
      incoming.projectionAcknowledgements,
    ),
  };
  const unseenAccountEdits = pendingDelta.added.flatMap((operation) => {
    if (operation.entity !== 'task' || draftEdits.has(operation.operationId)) return [];
    const matches = (unseenDetachedTasks.get(operation.entityId) ?? []).filter(({ sourceOperationId, origin }) =>
      basePending.has(sourceOperationId) && origin
      && isLaterWorkspaceTaskEdit(reconciled, operation, origin.baseRevision, origin.superseded));
    return matches.length === 1 ? [{ operationId: operation.operationId, sourceOperationId: matches[0].sourceOperationId }] : [];
  });
  reconciled.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(reconciled,
    current.workspaceRecoveryAccountEdits, incoming.workspaceRecoveryAccountEdits, unseenAccountEdits,
    workspaceAccountEditsDuringHold(current), workspaceAccountEditsDuringHold(reconciled));
  return { ...reconciled, ...projectWorkspaceRecoveryConflicts(reconciled, [], cleanSource ? [cleanSource] : [current, incoming]) };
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

function taskWirePayload(task: Task) {
  const { reminders, ...payload } = createPortableTaskSnapshot([task], []).tasks[0];
  void reminders;
  return payload;
}

// The outbox keeps this identity across tabs and reloads. An earlier ACK must
// not advance its stale base before the server has checked the new operation.
const PLACEMENT_PEER_CONFLICT_PREFIX = 'placement-conflict:';
const RECOVERY_DEVICE_RETRY_PREFIX = 'recovery-device-retry:';

function isPlacementPeerConflict(operation: SyncOperation): boolean {
  return operation.entity === 'task' && operation.operationId.startsWith(PLACEMENT_PEER_CONFLICT_PREFIX);
}

function isRecoveryDeviceRetry(operation: SyncOperation): boolean {
  return operation.entity === 'task' && operation.operationId.startsWith(RECOVERY_DEVICE_RETRY_PREFIX);
}

function placementPeerEditId(originalId: string, requiresChoice = false): string {
  return `${requiresChoice ? PLACEMENT_PEER_CONFLICT_PREFIX : 'placement-edit:'}${originalId}`;
}

function taskEditFields({ id, createdAt, updatedAt, title, workspace, pinned, ...timer }: TaskSyncPayload) {
  return { id, createdAt, updatedAt, title, workspace, pinned, timer };
}

function mergePeerTaskEdit(before: TaskSyncPayload, canonical: TaskSyncPayload, edited: TaskSyncPayload, placement?: { sourceId: string; destinationId: string }) {
  let overlaps = false;
  const merge = <T,>(original: T, current: T, local: T): T => {
    if (sameSyncValue(original, local)) return current;
    if (!sameSyncValue(original, current) && !sameSyncValue(current, local)) overlaps = true;
    return local;
  };
  const original = taskEditFields(before);
  const current = taskEditFields(canonical);
  const local = taskEditFields(edited);
  const normalizeWorkspace = (workspace: string) => placement?.sourceId === workspace ? placement.destinationId : workspace;
  // Detect the peer's move on its own snapshot before mapping the expired list.
  const peerMoved = original.workspace !== local.workspace;
  const accountWorkspace = normalizeWorkspace(current.workspace);
  const workspace = peerMoved ? normalizeWorkspace(local.workspace) : accountWorkspace;
  if (peerMoved && accountWorkspace !== normalizeWorkspace(original.workspace) && accountWorkspace !== workspace) overlaps = true;
  const title = merge(original.title, current.title, local.title);
  const pinned = merge(original.pinned, current.pinned, local.pinned);
  // A title/list edit can carry an elapsed sample from the editor. Treat a
  // provable ordinary tick as display state, while keeping explicit timer
  // changes and phase/lifecycle transitions as whole versions.
  const sample = edited.timerMode === 'deadline' ? edited.updatedAt : edited.lastTimerUpdateAt;
  if (sample && before.status === 'active' && before.timerMode === edited.timerMode && before.timerStatus === edited.timerStatus
    && !sameSyncValue(original.timer, local.timer)) {
    const { patch, boundaries } = tickTimerWithBoundaries({ ...before, reminders: [] }, sample);
    if (patch && boundaries.length === 0 && sameSyncValue(taskEditFields({ ...before, ...patch }).timer, local.timer)) local.timer = original.timer;
  }
  const timer = merge(original.timer, current.timer, local.timer);
  const updatedAt = original.updatedAt === local.updatedAt ? current.updatedAt : local.updatedAt;
  const payload: TaskSyncPayload = { ...timer, id: current.id, createdAt: current.createdAt, updatedAt, title, workspace, ...(pinned === undefined ? {} : { pinned }) };
  return { payload, overlaps };
}

function reminderWirePayload(reminder: ReminderRecord) {
  const { remote, ...payload } = reminder;
  return { ...payload, state: remote.state === 'pending' ? 'active' as const : remote.state };
}

function pendingForTarget(state: SyncDurableState, entity: SyncEntity, entityId: string): readonly SyncOperation[] {
  return state.pending.filter((operation) => operation.entity === entity && operation.entityId === entityId);
}

function matchingWorkspaceTaskDraft(
  candidates: readonly UnseenWorkspaceTaskDraft[],
  task: Task | undefined,
  operation: SyncOperation | undefined,
): UnseenWorkspaceTaskDraft | undefined {
  if (!task || operation?.entity !== 'task' || operation.kind !== 'upsert'
    || !sameSyncValue(taskWirePayload(task), operation.payload)) return undefined;
  const matches = candidates.filter(({ origin }) => origin?.baseRevision === operation.baseRevision
    && origin.operationIds.includes(operation.operationId));
  return matches.length === 1 ? matches[0] : undefined;
}

export function accountPending(state: SyncDurableState): readonly SyncOperation[] {
  if (!state.detachedWorkspaceTaskOperationIds?.length) return state.pending;
  const detached = new Set(state.detachedWorkspaceTaskOperationIds);
  return state.pending.filter(({ operationId }) => !detached.has(operationId));
}

function hasBlockedAccountOperations(state: SyncDurableState): boolean {
  if (!state.blockedOperationIds?.length) return false;
  const blocked = new Set(state.blockedOperationIds);
  return accountPending(state).some(({ operationId }) => blocked.has(operationId));
}

type WorkspaceHoldState = Pick<SyncDurableState, 'pending' | 'blockedOperationIds' | 'resyncOperationIds' | 'historyExpiredOperationIds'>;

type WorkspaceTaskChain = {
  anchor: SyncUpsertOperation<'task'>;
  operations: readonly SyncOperation[];
  latest: SyncUpsertOperation<'task'>;
};

function heldWorkspaceOperations(state: WorkspaceHoldState): readonly SyncUpsertOperation<'workspace'>[] {
  const expired = new Set(state.historyExpiredOperationIds);
  const retries = new Set(state.resyncOperationIds);
  const blocked = new Set(state.blockedOperationIds);
  return state.pending.filter((operation): operation is SyncUpsertOperation<'workspace'> =>
    operation.entity === 'workspace' && operation.kind === 'upsert'
    && (expired.has(operation.operationId) || (retries.has(operation.operationId) && !blocked.has(operation.operationId))));
}

function workspaceTaskChains(state: WorkspaceHoldState, sourceId: string): ReadonlyMap<string, WorkspaceTaskChain> {
  const chains = new Map<string, WorkspaceTaskChain>();
  const pending = new Map<string, SyncOperation[]>();
  for (const operation of state.pending) {
    if (operation.entity !== 'task') continue;
    const entries = pending.get(operation.entityId) ?? [];
    entries.push(operation);
    pending.set(operation.entityId, entries);
  }
  for (const [taskId, entries] of pending) {
    const sourceUpsert = (operation: SyncOperation): operation is SyncUpsertOperation<'task'> =>
      operation.entity === 'task' && operation.kind === 'upsert' && operation.payload.workspace === sourceId;
    const anchor = entries.filter(sourceUpsert).reduce<SyncUpsertOperation<'task'> | undefined>(earlierTaskUpsert, undefined);
    if (!anchor) continue;
    // A later edit of the held row keeps the anchor's original precondition,
    // even if that edit changes its list. Another observed base is a separate
    // conditional chain, even if both versions have the same task ID.
    const sameBase = entries.filter((operation) => operation.baseRevision === anchor.baseRevision);
    const anchorIndex = sameBase.indexOf(anchor);
    const start = sameBase.slice(0, anchorIndex).findLastIndex(({ kind }) => kind === 'delete') + 1;
    let end = sameBase.findIndex(({ kind }, index) => index > anchorIndex && kind === 'delete');
    const operations = sameBase.slice(start, end < 0 ? undefined : end + 1);
    // A delete ends implicit inheritance. A later upsert that explicitly
    // links back to this still-held source establishes a new segment.
    while (end >= 0) {
      const next = sameBase.findIndex((operation, index) => index > end && sourceUpsert(operation));
      if (next < 0) break;
      end = sameBase.findIndex(({ kind }, index) => index > next && kind === 'delete');
      operations.push(...sameBase.slice(next, end < 0 ? undefined : end + 1));
    }
    const latest = operations.findLast((operation): operation is SyncUpsertOperation<'task'> => operation.kind === 'upsert');
    if (latest) chains.set(taskId, { anchor, operations, latest });
  }
  return chains;
}

function heldWorkspaceTaskChains(state: WorkspaceHoldState): readonly WorkspaceTaskChain[] {
  return heldWorkspaceOperations(state).flatMap(({ entityId }) => [...workspaceTaskChains(state, entityId).values()]);
}

function heldWorkspaceTaskOperationIds(state: WorkspaceHoldState): ReadonlySet<string> {
  return new Set(heldWorkspaceTaskChains(state).flatMap(({ operations }) => operations.map(({ operationId }) => operationId)));
}

function retainWorkspaceTaskRecords(
  state: WorkspaceHoldState & Pick<SyncDurableState, 'revisions'>,
  ...sources: readonly (readonly SyncChange[] | undefined)[]
): readonly WorkspaceTaskRecord[] | undefined {
  const held = new Set(heldWorkspaceTaskChains(state).map(({ anchor }) => anchor.entityId));
  if (!held.size) return undefined;
  const records = new Map<string, WorkspaceTaskRecord>();
  for (const changes of sources) {
    for (const change of changes ?? []) {
      if (change.entity !== 'task' || !held.has(change.entityId)
        || change.revision !== state.revisions[key('task', change.entityId)]) continue;
      records.set(change.entityId, { ...change, entity: 'task' });
    }
  }
  return records.size ? [...records.values()] : undefined;
}

function workspaceTaskRecord(state: SyncDurableState, taskId: string): SyncChange | undefined {
  const revision = state.revisions[key('task', taskId)];
  const withheld = state.heldWorkspaceTaskRecords?.find((record) => record.entityId === taskId && record.revision === revision);
  if (withheld) return withheld;
  const conflict = state.conflicts.find(({ operation, serverRecord }) => operation.entity === 'task'
    && operation.entityId === taskId && serverRecord.entity === 'task' && serverRecord.entityId === taskId
    && serverRecord.revision === revision);
  return conflict?.serverRecord;
}

function accountTaskRecordsWithoutPending(state: SyncDurableState, targets: ReadonlySet<string>): readonly WorkspaceTaskRecord[] {
  if (!targets.size || !state.snapshot) return [];
  const pending = new Set(accountPending(state).filter(({ entity }) => entity === 'task').map(({ entityId }) => entityId));
  const tasks = new Map(state.snapshot.tasks.map((task) => [task.id, task]));
  return [...targets].flatMap((entityId): WorkspaceTaskRecord[] => {
    const target = key('task', entityId);
    const revision = state.revisions[target];
    if (pending.has(entityId) || revision === undefined) return [];
    const task = tasks.get(entityId);
    if (task) return [{ entity: 'task', entityId, deleted: false, revision, payload: taskWirePayload(task) }];
    // Absence alone can be a local overlay. A matching deletion revision proves the peer's tombstone.
    return state.taskDeletionRevisions?.[target] === revision ? [{ entity: 'task', entityId, deleted: true, revision }] : [];
  });
}

function releaseRetainedWorkspaceTask(state: SyncDurableState, taskId: string): SyncChange {
  const revision = state.revisions[key('task', taskId)];
  const held = heldWorkspaceTaskOperationIds(state);
  const independent = accountPending(state).findLast((operation) => operation.entity === 'task' && operation.entityId === taskId
    && operation.baseRevision === revision && !held.has(operation.operationId)
    && !state.blockedOperationIds?.includes(operation.operationId));
  if (independent && revision !== undefined && !state.conflicts.some(({ operation }) =>
    operation.entity === 'task' && operation.entityId === taskId)) return acknowledgedChange(independent, revision);
  return workspaceTaskRecord(state, taskId) ?? { entity: 'task', entityId: taskId, deleted: true, revision: 0 };
}

function workspaceReassignmentIds(resolutions: readonly ExpiredRecordResolution[] = []): ReadonlySet<string> {
  return new Set(resolutions.flatMap(({ reassignment, replacements }) => reassignment ? replacements.map(({ operationId }) => operationId) : []));
}

function isWorkspaceRecoveryAccountOperation(state: SyncDurableState, operation: SyncOperation): boolean {
  return operation.entity === 'task' && Boolean(state.workspaceRecoveryAccountEdits?.some(({ operationId }) =>
    operationId === operation.operationId));
}

function isLaterWorkspaceTaskEdit(state: SyncDurableState, operation: SyncOperation, baseRevision: number | null, superseded = false): boolean {
  return operation.entity === 'task' && operation.baseRevision !== null
    && (baseRevision === null || (operation.baseRevision > baseRevision
      && (superseded || wasTaskRevisionSuperseded(state, operation.entityId, baseRevision))));
}

function workspaceAccountEditsDuringHold(state: SyncDurableState): readonly WorkspaceRecoveryAccountEdit[] {
  const edits: WorkspaceRecoveryAccountEdit[] = [];
  for (const source of heldWorkspaceOperations(state)) {
    const chains = workspaceTaskChains(state, source.entityId);
    for (const operation of state.pending) {
      const chain = operation.entity === 'task' ? chains.get(operation.entityId) : undefined;
      if (chain && isLaterWorkspaceTaskEdit(state, operation, chain.anchor.baseRevision)) {
        edits.push({ operationId: operation.operationId, sourceOperationId: source.operationId });
      }
    }
  }
  return edits;
}

function retainWorkspaceRecoveryAccountEdits(state: SyncDurableState, ...provenance: readonly (readonly WorkspaceRecoveryAccountEdit[] | undefined)[]):
readonly WorkspaceRecoveryAccountEdit[] | undefined {
  if (!provenance.some((entries) => entries?.length)) return undefined;
  const pending = new Map(state.pending.map((operation) => [operation.operationId, operation]));
  const receipts = new Map(state.expiredRecordResolutions?.map((receipt) => [receipt.original.operationId, receipt]));
  const detached = new Set(state.detachedWorkspaceTaskOperationIds);
  const retained = new Map<string, WorkspaceRecoveryAccountEdit>();
  for (const entries of provenance) {
    for (const entry of entries ?? []) {
      const operation = pending.get(entry.operationId);
      if (operation?.entity !== 'task' || detached.has(entry.operationId) || retained.has(entry.operationId)) continue;
      const source = pending.get(entry.sourceOperationId);
      const receipt = receipts.get(entry.sourceOperationId);
      if ((source?.entity === 'workspace' && source.kind === 'upsert')
        || (receipt?.reassignment?.retainedTasksDetached
          && receipt.reassignment.retainedTasks?.some(({ id }) => id === operation.entityId))) retained.set(entry.operationId, entry);
    }
  }
  return retained.size ? [...retained.values()] : undefined;
}

function recoveryConflicts(state: SyncDurableState): ReadonlySet<string> {
  if (!state.conflicts.length) return new Set();
  const reassignmentIds = workspaceReassignmentIds(state.expiredRecordResolutions);
  const pendingIds = new Set(state.pending.map(({ operationId }) => operationId));
  return new Set(state.conflicts.flatMap(({ operation }) => pendingIds.has(operation.operationId)
    && (reassignmentIds.has(operation.operationId) || isPlacementPeerConflict(operation)
      || isWorkspaceRecoveryAccountOperation(state, operation) || isRecoveryDeviceRetry(operation)) ? [operation.operationId] : []));
}

function projectWorkspaceRecoveryConflicts(
  state: SyncDurableState,
  changes: readonly SyncChange[] = [],
  peers: readonly SyncDurableState[] = [],
):
Pick<SyncDurableState, 'snapshot' | 'revisions' | 'conflicts'> {
  const unchanged = { snapshot: state.snapshot, revisions: state.revisions, conflicts: state.conflicts };
  const recoveryIds = recoveryConflicts(state);
  if (!recoveryIds.size) return unchanged;
  const guardedTasks = state.conflicts.filter(({ operation }) => recoveryIds.has(operation.operationId));
  const affected = new Set(guardedTasks.map(({ operation }) => operation.entityId));
  const restoredAccountTasks = new Set(guardedTasks.filter(({ operation }) => isWorkspaceRecoveryAccountOperation(state, operation))
    .map(({ operation }) => operation.entityId));
  const peerRecords = peers.flatMap((peer) => [
    ...accountTaskRecordsWithoutPending(peer, affected),
    ...(peer.heldWorkspaceTaskRecords ?? []),
  ]);
  const records = new Map<string, SyncChange>();
  for (const record of [...peerRecords, ...changes, ...state.conflicts.map(({ serverRecord }) => serverRecord)]) {
    if (record.entity !== 'task' || !affected.has(record.entityId)
      || record.revision < (state.revisions[key('task', record.entityId)] ?? 0)
      || record.revision < (records.get(record.entityId)?.revision ?? 0)) continue;
    records.set(record.entityId, record);
  }
  if (!records.size) return unchanged;
  const revisions = { ...state.revisions };
  for (const record of records.values()) revisions[key('task', record.entityId)] = record.revision;
  const conflicts = state.conflicts.map((conflict) => {
    if (!recoveryIds.has(conflict.operation.operationId)) return conflict;
    const record = records.get(conflict.operation.entityId);
    return record && record.revision > conflict.serverRecord.revision ? { ...conflict, serverRecord: record } : conflict;
  });
  // Keep the editable Device projection for live reassignment and placement choices.
  // An authoritative tombstone still hides the Account row while the Device chain stays pending.
  const accountChanges = [...records.values()].filter((record) => record.deleted || restoredAccountTasks.has(record.entityId));
  return { snapshot: accountChanges.length ? applyChanges(state.snapshot, accountChanges) : state.snapshot, revisions, conflicts };
}

function earlierTaskUpsert(previous: SyncUpsertOperation<'task'> | undefined, operation: SyncUpsertOperation<'task'>): SyncUpsertOperation<'task'> {
  if (!previous) return operation;
  if (operation.baseRevision === null) {
    return previous.baseRevision !== null || operation.occurredAt < previous.occurredAt ? operation : previous;
  }
  return previous.baseRevision !== null && operation.baseRevision < previous.baseRevision ? operation : previous;
}

function existingWorkspace(state: SyncDurableState, sourceId: string, destinationId: string): boolean {
  return destinationId !== sourceId && destinationId !== 'all'
    && Boolean(state.snapshot?.workspaceEntries.some((workspace) => workspace.id === destinationId))
    && (DEFAULT_WORKSPACES.some((workspace) => workspace.id === destinationId) || (state.revisions[key('workspace', destinationId)] ?? 0) > 0)
    && !pendingForTarget(state, 'workspace', destinationId).some((operation) => operation.kind === 'delete'
      || state.blockedOperationIds?.includes(operation.operationId));
}

export function expiredRecordChoice(state: SyncDurableState, operation: SyncOperation): ExpiredRecordChoice | null {
  const { entity, entityId, operationId } = operation;
  if (state.needsResync || state.cleanResync?.phase === 'pending' || entity === 'task' || operation.kind !== 'upsert'
    || !state.historyExpiredOperationIds?.includes(operationId) || !state.blockedOperationIds?.includes(operationId)
    || state.revisions[key(entity, entityId)] !== undefined || !state.snapshot
    || pendingForTarget(state, entity, entityId).some((candidate) => candidate.kind === 'delete')
    || state.deferredDeletes?.some((candidate) => candidate.entity === entity && candidate.entityId === entityId)) return null;
  const common = { operationId, linkedTasks: [], retainedTasks: [], removedTaskIds: [], destinations: [] };
  switch (entity) {
    case 'todo': {
      const payload = state.snapshot.todos.find(({ id }) => id === entityId);
      return payload ? { ...common, entity, payload } : null;
    }
    case 'reminder': {
      const payload = state.snapshot.reminders.find(({ id }) => id === entityId);
      return payload && !(payload.kind === 'scheduled' && payload.deleted)
        && !(operation.payload.kind === 'scheduled' && operation.payload.deleted) ? { ...common, entity, payload } : null;
    }
    case 'workspace': {
      const payload = state.snapshot.workspaceEntries.find(({ id }) => id === entityId);
      if (!payload || entityId === 'all' || DEFAULT_WORKSPACES.some(({ id }) => id === entityId)) return null;
      const visible = new Map(state.snapshot.tasks.map((task) => [task.id, task]));
      const chains = workspaceTaskChains(state, entityId);
      const pendingLinks = new Map<string, LinkedWorkspaceTask>();
      for (const [id, { latest }] of chains) {
        pendingLinks.set(id, { id, payload: latest.payload });
      }
      for (const task of visible.values()) {
        if (task.workspace === entityId && !chains.has(task.id)) pendingLinks.set(task.id, { id: task.id, payload: taskWirePayload(task) });
      }
      const linkedTasks: LinkedWorkspaceTask[] = [];
      const retainedTasks: LinkedWorkspaceTask[] = [];
      const removedTaskIds: string[] = [];
      for (const link of pendingLinks.values()) {
        const task = visible.get(link.id);
        const chain = chains.get(link.id);
        const deletePending = chain?.operations.at(-1)?.kind === 'delete' || state.deferredDeletes?.some((entry) =>
          entry.entity === 'task' && entry.entityId === link.id
          && chain?.operations.some(({ operationId }) => operationId === entry.creationOperationId));
        const superseded = chain && wasTaskRevisionSuperseded(state, link.id, chain.anchor.baseRevision ?? undefined);
        if (!task && deletePending && !superseded) removedTaskIds.push(link.id);
        else if (task?.workspace === entityId && workspaceTaskBasis(state, link.id, entityId, chain)) linkedTasks.push(link);
        else retainedTasks.push(link);
      }
      const destinations = state.snapshot.workspaceEntries.filter(({ id }) => existingWorkspace(state, entityId, id));
      return { operationId, entity, payload, linkedTasks, retainedTasks, removedTaskIds, destinations };
    }
  }
}

function sameLinkedTasks(actual: readonly LinkedWorkspaceTask[], expected: readonly LinkedWorkspaceTask[] | undefined): boolean {
  if (!expected || actual.length !== expected.length) return false;
  const expectedById = new Map(expected.map(({ id, payload }) => [id, payload]));
  return expectedById.size === expected.length && actual.every(({ id, payload }) => sameSyncValue(payload, expectedById.get(id)));
}

function captureRetainedWorkspaceTask(state: SyncDurableState, task: LinkedWorkspaceTask, chain: WorkspaceTaskChain | undefined): RetainedWorkspaceTask {
  const pending = chain?.operations ?? [];
  const lastUpsert = pending.findLastIndex((operation) => operation.kind === 'upsert');
  const anchor = pending[lastUpsert];
  if (anchor?.entity !== 'task' || anchor.kind !== 'upsert' || !sameSyncValue(anchor.payload, task.payload)) return task;

  // Only the source upserts on this side of the delete identify the draft
  // which supplied the shown payload.
  const operationIds: string[] = [];
  for (let index = lastUpsert; index >= 0; index -= 1) {
    const operation = pending[index];
    if (operation.kind !== 'upsert' || operation.baseRevision !== anchor.baseRevision) break;
    operationIds.push(operation.operationId);
  }
  const superseded = wasTaskRevisionSuperseded(state, task.id, anchor.baseRevision ?? undefined);
  return { ...task, origin: { baseRevision: anchor.baseRevision, operationIds, ...(superseded ? { superseded: true } : {}) } };
}

function isExpiredRecordRetry(state: SyncDurableState, operation: SyncOperation): boolean {
  return operation.kind === 'upsert' && operation.entity !== 'task' && state.cleanResync?.phase === 'completed'
    && !state.needsResync && Boolean(state.resyncOperationIds?.includes(operation.operationId))
    && state.revisions[key(operation.entity, operation.entityId)] === undefined;
}

function workspaceTaskBasis(state: SyncDurableState, taskId: string, sourceId: string, chain: WorkspaceTaskChain | undefined): { baseRevision: number | null; occurredAt?: string } | undefined {
  const pending = chain?.operations ?? pendingForTarget(state, 'task', taskId);
  const revision = state.revisions[key('task', taskId)];
  if (wasTaskRevisionSuperseded(state, taskId, revision)
    || state.deferredDeletes?.some((entry) => entry.entity === 'task' && entry.entityId === taskId)) return undefined;
  let earliest: SyncUpsertOperation<'task'> | undefined;
  for (const operation of pending) {
    if (operation.entity !== 'task' || operation.kind !== 'upsert' || operation.payload.workspace !== sourceId
      || state.blockedOperationIds?.includes(operation.operationId)) return undefined;
    earliest = earlierTaskUpsert(earliest, operation);
  }
  if (!earliest) return revision === undefined ? undefined : { baseRevision: revision };

  // The pull can advance the revision while leaving the held payload visible.
  // Choosing a different list leaves that payload's existing precondition in force.
  const { baseRevision, occurredAt } = earliest;
  if (wasTaskRevisionSuperseded(state, taskId, baseRevision ?? undefined)) return undefined;
  if (revision === undefined) {
    // Retain a creation's age so the server's retention fence still applies.
    return baseRevision === null ? { baseRevision, occurredAt } : undefined;
  }
  return { baseRevision };
}

export function expiredRecordOperation(operation: SyncOperation, source: ExpiredRecordSource): ExpiredRecordResolution['original'] {
  const common = { operationId: operation.operationId, entityId: operation.entityId, baseRevision: operation.baseRevision, occurredAt: operation.occurredAt, kind: 'upsert' as const };
  if (source.entity === 'reminder') return { ...common, entity: source.entity, payload: reminderWirePayload(source.payload) };
  if (source.entity === 'todo') return { ...common, entity: source.entity, payload: source.payload };
  return { ...common, entity: source.entity, payload: source.payload };
}

function recoveryStillApplies(base: SyncDurableState | null, current: SyncDurableState, resolution: ExpiredRecordResolution): boolean {
  const { original, reassignment } = resolution;
  const source = current.pending.find(({ operationId }) => operationId === original.operationId);
  if (!base || base.deviceId !== current.deviceId || !source || !sameCleanResync(base.cleanResync, current.cleanResync)) return false;
  const choice = expiredRecordChoice(current, source);
  if (!choice || !sameSyncValue(original, expiredRecordOperation(source, choice))) return false;
  const pendingChanged = (entity: SyncEntity, id: string) => !sameSyncValue(pendingForTarget(base, entity, id), pendingForTarget(current, entity, id))
    || base.revisions[key(entity, id)] !== current.revisions[key(entity, id)];
  if (pendingChanged(original.entity, original.entityId)) return false;
  if (!reassignment) return original.entity !== 'workspace';
  const chains = workspaceTaskChains(current, original.entityId);
  const baseChains = workspaceTaskChains(base, original.entityId);
  const deferred = (state: SyncDurableState, id: string, chain?: WorkspaceTaskChain) => state.deferredDeletes?.find((entry) =>
    entry.entity === 'task' && entry.entityId === id
    && (!chain || chain.operations.some(({ operationId }) => operationId === entry.creationOperationId)));
  return original.entity === 'workspace' && sameLinkedTasks(choice.linkedTasks, reassignment.linkedTasks)
    && sameLinkedTasks(choice.retainedTasks, reassignment.retainedTasks ?? [])
    && (reassignment.retainedTasks ?? []).every((task) => !task.origin
      || sameSyncValue(task.origin, captureRetainedWorkspaceTask(current, task, chains.get(task.id)).origin))
    && sameSyncValue([...choice.removedTaskIds].sort(), [...(reassignment.removedTaskIds ?? [])].sort())
    && existingWorkspace(current, original.entityId, reassignment.destinationWorkspaceId)
    && [...choice.linkedTasks.map(({ id }) => id), ...choice.removedTaskIds].every((id) =>
      !pendingChanged('task', id) && sameSyncValue(deferred(base, id), deferred(current, id)))
    && (reassignment.retainedTasks ?? []).every(({ id, origin }) => {
      const baseChain = baseChains.get(id);
      const chain = chains.get(id);
      return (origin ? sameSyncValue(baseChain?.operations, chain?.operations) : !pendingChanged('task', id))
        && sameSyncValue(deferred(base, id, baseChain), deferred(current, id, chain));
    });
}

function sameSyncValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => sameSyncValue(value, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  return Object.keys(leftRecord).every((key) => sameSyncValue(leftRecord[key], rightRecord[key]))
    && Object.keys(rightRecord).every((key) => Object.hasOwn(leftRecord, key) || rightRecord[key] === undefined);
}

function sameObservedTask(previous: Task, next: Task, timerTickAt?: string): boolean {
  if (sameSyncValue(previous, next)) return true;
  if (previous.status !== 'active' || previous.timerMode !== next.timerMode || previous.timerStatus !== next.timerStatus) return false;
  const sample = next.timerMode === 'deadline' ? timerTickAt : next.lastTimerUpdateAt;
  if (!sample) return false;
  // A running anchor identifies the whole-second sample for this task. Replay
  // it so an edited timer or a Pomodoro boundary remains a real mutation.
  const { patch, boundaries } = tickTimerWithBoundaries(previous, sample);
  return patch !== null && boundaries.length === 0 && sameSyncValue({ ...previous, ...patch }, next);
}

function localOperations(previous: SyncSnapshot | null, next: SyncSnapshot, revisions: Record<string, number>, now: string): SyncOperation[] {
  const operations: SyncOperation[] = [];
  const visit = <E extends SyncEntity, T extends { id: string }>(entity: E, before: readonly T[], after: readonly T[], toOperation: (item: T, revision: number | undefined) => SyncOperation, equal: (left: T, right: T) => boolean = sameSyncValue) => {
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
  visit('task', before.tasks, next.tasks, (item, revision) => ({ operationId: operationId(), entity: 'task', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: taskWirePayload(item) }), (old, item) => sameSyncValue(old, item) || sameSyncValue(taskWirePayload(old), taskWirePayload(item)));
  visit('todo', before.todos, next.todos, (item, revision) => ({ operationId: operationId(), entity: 'todo', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: structuredClone(item) }));
  visit('reminder', before.reminders, next.reminders, (item, revision) => ({ operationId: operationId(), entity: 'reminder', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: reminderWirePayload(item) }));
  visit('workspace', before.workspaceEntries.filter((entry) => entry.id !== 'all'), next.workspaceEntries.filter((entry) => entry.id !== 'all'), (item, revision) => ({ operationId: operationId(), entity: 'workspace', kind: 'upsert', entityId: item.id, baseRevision: revision ?? null, occurredAt: now, payload: item }));
  return operations;
}

function transferBatches(snapshot: SyncSnapshot, now: string, rootTransferId: string, accountSnapshot: SyncSnapshot | null, revisions: Record<string, number>, envelope: Omit<SyncRequest, 'operations' | 'transferId'>): readonly GuestTransferBatch[] {
  /* `null` deliberately makes every import operation create-only.  The server
   * atomically rejects an occupied id instead of overwriting an account item. */
  const operations = localOperations(null, businessSnapshot(snapshot), {}, now).filter((operation) => {
    if (isInvalidWireOperation(operation)) return false;
    if (operation.entity !== 'workspace' || operation.kind !== 'upsert' || (operation.entityId !== 'work' && operation.entityId !== 'home')) return true;
    const accountWorkspace = accountSnapshot?.workspaceEntries.find((entry) => entry.id === operation.entityId);
    return revisions[key('workspace', operation.entityId)] === undefined || accountWorkspace?.label !== operation.payload.label;
  });
  if (operations.length === 0) throw Object.assign(new Error('EMPTY_TRANSFER'), { code: 'INVALID_ENVELOPE' });
  return budgetGuestBatches(operations, (index) => `${rootTransferId}-${index + 1}`, envelope);
}

function budgetGuestBatches(operations: readonly SyncOperation[], newId: (index: number) => string, envelope: Omit<SyncRequest, 'operations' | 'transferId'>): GuestTransferBatch[] {
  const batches: GuestTransferBatch[] = [];
  let current: SyncOperation[] = [];
  let transferId = newId(0);
  for (const operation of operations) {
    const candidate = [...current, operation];
    if (candidate.length <= 100 && requestFits({ ...envelope, transferId, operations: candidate })) {
      current = candidate;
      continue;
    }
    if (current.length === 0) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
    batches.push({ transferId, operations: current });
    current = [operation];
    transferId = newId(batches.length);
    if (!requestFits({ ...envelope, transferId, operations: current })) throw Object.assign(new Error('INVALID_ENVELOPE'), { code: 'INVALID_ENVELOPE' });
  }
  if (current.length) batches.push({ transferId, operations: current });
  return batches;
}

function snapshotContainsEntity(snapshot: SyncSnapshot, entity: SyncEntity, entityId: string): boolean {
  const values = entity === 'task' ? snapshot.tasks : entity === 'todo' ? snapshot.todos : entity === 'reminder' ? snapshot.reminders : snapshot.workspaceEntries;
  return values.some((value) => value.id === entityId);
}

/** A retained local-only write must never be conflated with an explicitly consented guest record. */
export function hasBlockedGuestOverlap(state: SyncDurableState, guest: SyncSnapshot): boolean {
  const retainedIds = new Set([...(state.blockedOperationIds ?? []), ...(state.detachedWorkspaceTaskOperationIds ?? [])]);
  if (!retainedIds.size) return false;
  const retainedEntities = new Set(state.pending.filter(({ operationId }) => retainedIds.has(operationId))
    .map(({ entity, entityId }) => key(entity, entityId)));
  if (!retainedEntities.size) return false;
  return guest.tasks.some(({ id }) => retainedEntities.has(key('task', id)))
    || guest.todos.some(({ id }) => retainedEntities.has(key('todo', id)))
    || guest.reminders.some(({ id }) => retainedEntities.has(key('reminder', id)))
    || guest.workspaceEntries.some(({ id }) => retainedEntities.has(key('workspace', id)));
}

class SyncTransportError extends Error {
  constructor(readonly code: SyncErrorCode, readonly retryable: boolean, options?: ErrorOptions) { super(code, options); }
}

// The healthy interval starts when the response is durably committed.
// Each retry delay starts when the failed attempt is handled.
const FOREGROUND_REFRESH_MS = 30_000;
const SERVER_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
const browserSyncScheduler: SyncScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export function createAccountSyncTransport(fetcher: typeof fetch = fetch): SyncTransport {
  return {
    taskOrder: true,
    async sync(request, options) {
      const allowTaskOrder = options?.taskOrder === true || request.taskOrder !== undefined;
      const fetchResponse = fetcher('/api/account/sync', {
        method: 'POST', credentials: 'same-origin', headers: {
          'content-type': 'application/json', 'x-timetag-account': encodeURIComponent(request.expectedUid),
          'x-timetag-task-lifetime': '1',
          ...(allowTaskOrder ? { 'x-timetag-task-order': '1' } : {}),
        }, body: JSON.stringify(encodeSyncRequest(request, { allowTaskOrder })),
      });
      // Fetch reports connection failures through its promise. Encoding and
      // synchronous invocation failures stay outside this retry classification.
      const response = await fetchResponse.catch((error: unknown) => {
        if (error instanceof TypeError) throw new SyncTransportError('UNAVAILABLE', true, { cause: error });
        throw error;
      });
      if (response.status === 401 || response.status === 403) {
        // The body is intentionally ignored: this remains an account denial
        // even when a proxy returns malformed JSON.
        throw unauthorizedSyncError(response.status);
      }
      const value: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409) {
          try { return decodeSyncResponse(value); } catch { /* 409 may be a typed error envelope instead. */ }
        }
        const code = typeof value === 'object' && value !== null && 'code' in value ? (value as { code?: SyncErrorCode }).code : 'UNAVAILABLE';
        const retryable = response.status === 503 && code === 'UNAVAILABLE'
          && typeof value === 'object' && value !== null && 'retryable' in value && value.retryable === true;
        throw new SyncTransportError(code ?? 'UNAVAILABLE', retryable);
      }
      try {
        return decodeSyncResponse(value, { allowTaskOrder });
      } catch (cause) {
        // A corrupt optional probe result cannot become an order ACK or stop
        // an otherwise valid entity pull. Explicit order requests stay strict.
        if (!allowTaskOrder || request.taskOrder || !value || typeof value !== 'object' || !('taskOrder' in value)) throw cause;
        const { taskOrder: invalidOrder, ...entities } = value;
        void invalidOrder;
        return decodeSyncResponse(entities);
      }
    },
  };
}

export function createSyncCoordinator(options: SyncCoordinatorOptions): SyncCoordinator {
  let identity: SyncIdentity = { uid: null, generation: 0, verified: false };
  let durable: SyncDurableState | null = null;
  let persisted: SyncDurableState | null = null;
  let accountReady = false;
  let environment: SyncEnvironment | null = null;
  let orderCatchup = false;
  let orderRunWaiting = false;
  const scheduler = options.scheduler ?? browserSyncScheduler;
  const syncTime = () => options.now ? Date.parse(options.now()) : performance.now();
  let cancelTimer: (() => void) | null = null;
  let resumeAfterFlight = false;
  let retryStorageAfterFlight = false;
  let cadence: SyncCadence | null = null;
  let pendingSettlement: SyncResponseSettlement | null = null;
  const retryingOperations = new Set<string>();
  const canSend = () => environment === null || (environment.visible && environment.online);
  const clearTimer = () => { cancelTimer?.(); cancelTimer = null; };
  const resetSchedule = () => {
    clearTimer();
    resumeAfterFlight = false;
    retryStorageAfterFlight = false;
    cadence = null;
    pendingSettlement = null;
    retryingOperations.clear();
    orderCatchup = false;
    orderRunWaiting = false;
  };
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
  let publishedProjection: { snapshot: SyncSnapshot; revisions: Record<string, number>; completedResyncId?: string } | null = null;
  const localOperationsById = new Map<string, Pick<ProjectionAcknowledgement, 'entity' | 'entityId' | 'kind'>>();
  const localDeferredDeletes = new Map<string, Pick<ProjectionAcknowledgement, 'entity' | 'entityId'>>();
  const localAcknowledgements = new Map<string, LocalProjectionAck>();
  const unprovedDeletions = new Set<string>();
  const rememberLocalOperation = ({ operationId, entity, entityId, kind }: Pick<SyncOperation, 'operationId' | 'entity' | 'entityId' | 'kind'>): void => {
    if (entity === 'task' || entity === 'todo') localOperationsById.set(operationId, { entity, entityId, kind });
  };
  const rememberLocalAcknowledgement = ({ operationId, entity, entityId, kind, revision }: ProjectionAcknowledgement): void => {
    const operation = localOperationsById.get(operationId);
    if (!operation || operation.entity !== entity || operation.entityId !== entityId || operation.kind !== kind) return;
    localOperationsById.delete(operationId);
    const target = key(entity, entityId);
    if (revision < (localAcknowledgements.get(target)?.revision ?? 0)) return;
    localAcknowledgements.set(target, { kind, revision });
    unprovedDeletions.delete(target);
  };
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
  const applyPublishedProjection = (snapshot: SyncSnapshot, baseline: SyncDurableState): void => {
    if (localDeferredDeletes.size > 0 && baseline.projectionAcknowledgements?.length) {
      const receiptsById = new Map(baseline.projectionAcknowledgements.map((receipt) => [receipt.operationId, receipt]));
      for (const creation of baseline.creationAcknowledgements ?? []) {
        const localDelete = localDeferredDeletes.get(creation.operationId);
        if (!localDelete || creation.entity !== localDelete.entity || creation.entityId !== localDelete.entityId
          || !creation.materializedDeleteOperationId) continue;
        const receipt = receiptsById.get(creation.materializedDeleteOperationId);
        // The derived delete is conditional on the create revision. Only its
        // exact resulting tombstone can confirm this tab's deferred intent.
        if (!receipt || !matchesBoundDelete(creation, receipt) || receipt.revision <= creation.revision
          || baseline.revisions[key(receipt.entity, receipt.entityId)] !== receipt.revision
          || snapshotContainsEntity(snapshot, receipt.entity, receipt.entityId)) continue;
        rememberLocalOperation(receipt);
        localDeferredDeletes.delete(creation.operationId);
      }
    }
    baseline.projectionAcknowledgements?.forEach(rememberLocalAcknowledgement);
    const projection = businessSnapshot(snapshot);
    for (const task of projection.tasks) unprovedDeletions.delete(key('task', task.id));
    for (const todo of projection.todos) unprovedDeletions.delete(key('todo', todo.id));
    const pendingBases = new Map<string, number | null>();
    const unverifiedTargets = new Set(unprovedDeletions);
    const blocked = new Set(baseline.blockedOperationIds);
    const detached = new Set(baseline.detachedWorkspaceTaskOperationIds);
    for (const { entity, entityId, operationId, baseRevision } of baseline.pending) {
      if (detached.has(operationId)) continue;
      const entityKey = key(entity, entityId);
      if (blocked.has(operationId)) unverifiedTargets.add(entityKey);
      if (!pendingBases.has(entityKey)) pendingBases.set(entityKey, baseRevision);
    }
    for (const { operation } of baseline.conflicts) unverifiedTargets.add(key(operation.entity, operation.entityId));
    const retired = new Set(baseline.expiredRecordResolutions?.flatMap(({ retiredOperationIds }) => retiredOperationIds));
    for (const { entity, entityId, creationOperationId } of baseline.deferredDeletes ?? []) {
      if (retired.has(creationOperationId)) unverifiedTargets.add(key(entity, entityId));
    }
    const completedResyncId = baseline.cleanResync?.phase === 'completed' ? baseline.cleanResync.id : undefined;
    publishedProjection = { snapshot: projection, revisions: { ...baseline.revisions }, completedResyncId };
    options.applyRemote(projection, {
      completedResyncId,
      revisions: publishedProjection.revisions,
      localAcknowledgements: new Map(localAcknowledgements),
      pendingBases,
      unverifiedTargets,
    });
  };
  const listeners = new Set<(status: SyncStatus) => void>();
  let status: SyncStatus = { kind: 'idle', uid: null, generation: 0 };
  const order = createAccountOrder({
    storage: options.taskOrderStorage ?? (options.transport.taskOrder && typeof window !== 'undefined' ? browserTaskOrderStorage : undefined),
    operationId,
    changed: () => listeners.forEach((listener) => listener(status)),
    requestSync: () => { void run('order'); },
  });
  const observeOrderMembership = (snapshot: SyncSnapshot | null | undefined, revisions: Record<string, number> | undefined, complete: boolean) => {
    const ids = [...new Set(snapshot?.tasks.map(({ id }) => id))];
    order.setMembership(ids, complete, ids.filter((id) => revisions?.[key('task', id)] === undefined));
  };
  let pausedForStorage = false;
  const hasRetryingChanges = () => retryingOperations.size > 0 && persisted !== null
    && accountPending(persisted).some(({ operationId }) => retryingOperations.has(operationId));
  const publish = (next: Omit<SyncStatus, 'retryingAccountChanges'>, storagePause = false) => {
    pausedForStorage = storagePause;
    if (next.kind === 'paused' || next.kind === 'conflict') {
      clearTimer();
      resumeAfterFlight = false;
      if (!storagePause) {
        retryStorageAfterFlight = false;
        cadence = null;
        pendingSettlement = null;
        retryingOperations.clear();
      }
      status = next;
    } else {
      status = hasRetryingChanges() ? { ...next, retryingAccountChanges: true } : next;
    }
    listeners.forEach((listener) => listener(status));
  };
  const pauseForStorage = (active: Extract<SyncIdentity, { verified: true }>) => {
    if (status.kind === 'paused' && !pausedForStorage) return;
    publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'UNAVAILABLE' }, true);
  };
  const storageRecovered = () => pausedForStorage && durable !== null && persisted === durable && !retainedUnsaved.has(durable.uid);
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
    const settlement = pendingSettlement;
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
    const canonical = committed && typeof committed === 'object' && 'uid' in committed && 'pending' in committed && committed.uid === value.uid && committed.deviceId === value.deviceId
      ? committed as SyncDurableState
      : value;
    if (canonical !== value) {
      const canonicalPending = new Map(canonical.pending.map((operation) => [operation.operationId, operation]));
      for (const operation of value.pending) {
        if (operation.entity !== 'task' || operation.kind !== 'upsert' || !localOperationsById.has(operation.operationId)) continue;
        const replacement = canonicalPending.get(placementPeerEditId(operation.operationId))
          ?? canonicalPending.get(placementPeerEditId(operation.operationId, true));
        if (replacement?.entity !== 'task' || replacement.entityId !== operation.entityId) continue;
        localOperationsById.delete(operation.operationId);
        rememberLocalOperation(replacement);
      }
    }
    durable = canonical;
    persisted = canonical;
    // A later local edit can carry this response in its own serialized write.
    if (settlement && pendingSettlement === settlement) settlement.committedAt ??= syncTime();
    // A peer tab may have contributed an outbox entry while this tab was
    // saving.  Project the committed account view before the next local
    // observer compares snapshots, otherwise that observer could create a
    // compensating delete for the peer's edit.
    if (!canonical.needsResync && canonical.cleanResync?.phase !== 'pending' && canonical.snapshot && (
      !sameSyncValue(canonical.snapshot, value.snapshot)
      || !sameSyncValue(canonical.revisions, value.revisions)
      || !sameSyncValue(canonical.projectionAcknowledgements, value.projectionAcknowledgements)
      || (localDeferredDeletes.size > 0 && !sameSyncValue(canonical.creationAcknowledgements, value.creationAcknowledgements))
      || !sameCleanResync(canonical.cleanResync, value.cleanResync)
      || !sameSyncValue(canonical.blockedOperationIds, value.blockedOperationIds)
      || !sameSyncValue(canonical.historyExpiredOperationIds, value.historyExpiredOperationIds)
      || !sameSyncValue(canonical.conflicts, value.conflicts)
    )) applyPublishedProjection(canonical.snapshot, canonical);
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
    resetSchedule();
    accountReady = false;
    identity = { uid: null, generation: active.generation, verified: false };
    order.reset();
    durable = null; persisted = null; projectionReady = false; publishedProjection = null; activeTransfer = null; guestSnapshot = null;
    localOperationsById.clear();
    localDeferredDeletes.clear();
    localAcknowledgements.clear();
    unprovedDeletions.clear();
    options.clearRemote();
    publish({ kind: 'paused', uid: null, generation: active.generation, reason: 'ACTOR_MISMATCH' });
    return true;
  };
  const saveOrPause = async (active: SyncIdentity, value: SyncDurableState): Promise<boolean> => {
    try { return await save(active, value); }
    catch {
      if (active.verified && activeFor(active) && durable === value) pauseForStorage(active);
      return false;
    }
  };
  const applyConflictChoice = (state: SyncDurableState, conflict: RecordedSyncConflict, chain: readonly SyncOperation[], local: SyncOperation, strategy: 'local' | 'server' | 'both') => {
    const remaining = state.conflicts.filter((entry) => entry.operation.operationId !== conflict.operation.operationId);
    const removedOperationIds = new Set(chain.map((operation) => operation.operationId));
    const transferBatchIndex = state.guestTransfer?.batches.findIndex((batch) => batch.operations.some((operation) => removedOperationIds.has(operation.operationId)));
    const holdGuestReminder = transferBatchIndex !== undefined && transferBatchIndex >= 0 && local.entity === 'reminder' && local.kind === 'upsert';
    const sourceLink = holdGuestReminder ? state.guestTransfer?.preparedReminderLinks?.find(({ operationId }) => operationId === local.operationId) : undefined;
    let snapshot = strategy === 'local' && !holdGuestReminder
      ? applyChanges(state.snapshot, [acknowledgedChange(local, state.revisions[key(local.entity, local.entityId)] ?? 0)])
      : applyChanges(state.snapshot, [conflict.serverRecord]);
    let pending = state.pending.filter((operation) => !removedOperationIds.has(operation.operationId));
    let continuedAccountEdit: WorkspaceRecoveryAccountEdit | undefined;
    let replacement: SyncOperation | undefined;
    if (strategy !== 'server') {
      if (strategy === 'both') {
        const copiedId = requestId();
        const copy = structuredClone(local) as SyncUpsertOperation;
        copy.entityId = copiedId;
        copy.payload = { ...copy.payload, id: copiedId };
        if (!holdGuestReminder) snapshot = applyChanges(snapshot, [liveChange(copy, copiedId, 0)]);
        replacement = { ...copy, operationId: requestId(), baseRevision: null, occurredAt: options.now?.() ?? new Date().toISOString() };
      } else {
        const retryId = requestId();
        // The new operation keeps the recovery guard and chosen base across reloads and further conflicts.
        const operationId = recoveryConflicts(state).has(conflict.operation.operationId)
          ? `${RECOVERY_DEVICE_RETRY_PREFIX}${retryId}` : retryId;
        replacement = { ...local, operationId, baseRevision: conflict.serverRecord.revision, occurredAt: options.now?.() ?? new Date().toISOString() };
        const origin = state.workspaceRecoveryAccountEdits?.find(({ operationId }) => operationId === conflict.operation.operationId);
        if (origin) continuedAccountEdit = { ...origin, operationId };
      }
    }
    if (replacement && !holdGuestReminder) pending = [...pending, replacement];
    const guestTransfer = transferBatchIndex === undefined || transferBatchIndex < 0 || !state.guestTransfer
      ? state.guestTransfer
      : (() => {
          const replaced = state.guestTransfer.batches.map((batch, index) => index === transferBatchIndex
            ? { ...batch, operations: batch.operations.filter((operation) => !removedOperationIds.has(operation.operationId)) }
            : batch);
          const heldReminder = holdGuestReminder && replacement?.entity === 'reminder' && replacement.kind === 'upsert'
            ? { ...replacement, payload: { ...replacement.payload, taskId: sourceLink?.sourceTaskId ?? replacement.payload.taskId } }
            : undefined;
          if (heldReminder) {
            // This logical batch stays in the consent root. Positive-base
            // reminder updates use the ordinary wire envelope on explicit Resume.
            replaced.splice(transferBatchIndex + 1, 0, {
              transferId: requestId(), operations: [heldReminder],
              ...(heldReminder.baseRevision === null ? {} : { conditionalReminder: true as const }),
            });
          }
          const removedBeforeNext = replaced.slice(0, state.guestTransfer.nextBatch).filter((batch) => batch.operations.length === 0).length;
          const batches = replaced.filter((batch) => batch.operations.length > 0);
          const taskLinks = state.guestTransfer.taskLinks;
          const hasLinkedReminder = local.entity === 'task' && local.kind === 'upsert' && batches.some((batch) =>
            batch.operations.some((operation) => operation.kind === 'upsert' && operation.entity === 'reminder' && operation.payload.taskId === local.entityId));
          const sourceCleanupDigest = strategy === 'both' ? state.guestTransfer.cleanupDigests?.find((entry) =>
            entry.entity === 'task' && entry.entityId === local.entityId && entry.operationId === local.operationId)?.digest : undefined;
          const link = hasLinkedReminder ? {
            sourceTaskId: local.entityId, targetTaskId: replacement?.entityId ?? local.entityId,
            sourceTaskTitle: local.kind === 'upsert' && local.entity === 'task' ? local.payload.title : undefined,
            taskOperationId: replacement?.operationId, revision: strategy === 'server' ? conflict.serverRecord.revision : undefined,
            sourceCleanupDigest,
          } : undefined;
          const cleanupDigests = state.guestTransfer.cleanupDigests?.flatMap((entry) => {
            if (!removedOperationIds.has(entry.operationId)) return [entry];
            if (!heldReminder || entry.operationId !== local.operationId) return [];
            const sourceEntityId = entry.sourceEntityId ?? entry.entityId;
            return [{ ...entry, entityId: heldReminder.entityId, operationId: heldReminder.operationId,
              sourceEntityId: sourceEntityId === heldReminder.entityId ? undefined : sourceEntityId }];
          });
          return { ...state.guestTransfer, batches, nextBatch: Math.max(0, state.guestTransfer.nextBatch - removedBeforeNext),
            taskLinks: link ? [...(taskLinks ?? []).filter((entry) => entry.sourceTaskId !== link.sourceTaskId), link] : taskLinks,
            cleanupDigests,
            preparedReminderLinks: state.guestTransfer.preparedReminderLinks?.filter(({ operationId }) => !removedOperationIds.has(operationId)),
          };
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
    next.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(next,
      state.workspaceRecoveryAccountEdits, continuedAccountEdit ? [continuedAccountEdit] : undefined);
    return next;
  };

  const eligibleOperations = (state: SyncDurableState): SyncOperation[] => {
    /* Preserve order and send at most one revision per entity per request. */
    const entities = new Set<string>();
    const blocked = new Set(state.blockedOperationIds);
    const held = heldWorkspaceTaskOperationIds(state);
    const detached = new Set(state.detachedWorkspaceTaskOperationIds);
    const conflicted = new Set(state.conflicts.map(({ operation }) => key(operation.entity, operation.entityId)));
    return state.pending.filter((operation) => {
      if (detached.has(operation.operationId) || held.has(operation.operationId)) return false;
      const entity = key(operation.entity, operation.entityId);
      if (entities.has(entity)) return false;
      entities.add(entity);
      return !blocked.has(operation.operationId) && !conflicted.has(entity);
    });
  };
  const requestBatch = (eligible: readonly SyncOperation[], retryOperationIds: readonly string[] | undefined, envelope: Omit<SyncRequest, 'operations'>): SyncOperation[] => {
    const retryOnly = new Set(retryOperationIds);
    const retry = eligible.find((operation) => retryOnly.has(operation.operationId));
    const source = retry ? [retry] : eligible;
    const batch: SyncOperation[] = [];
    for (const operation of source) {
      if (batch.length === 100) break;
      if (!requestFits({ ...envelope, operations: [...batch, operation] })) break;
      batch.push(operation);
    }
    return batch;
  };

  const canRefresh = () => status.kind === 'idle' || status.kind === 'offline' || status.kind === 'bootstrapping';
  // Keep paging a read after hide/resume even when its task projection is not
  // complete. Only the later prepare gate can admit an order write.
  const canServiceOrderWithHeldRecords = (state: SyncDurableState) => state.snapshot !== null && state.conflicts.length === 0
    && hasBlockedAccountOperations(state) && order.canProbeWhileHeld();
  const canRefreshHeldOrder = () => status.kind === 'conflict' && durable !== null
    && canServiceOrderWithHeldRecords(durable) && (!projectionReady || eligibleOperations(durable).length === 0);

  const trackBackedOffChanges = (): void => {
    if (cadence?.kind === 'retry' && persisted && !activeTransfer && (pausedForStorage || canRefresh())) {
      for (const { operationId } of eligibleOperations(persisted)) retryingOperations.add(operationId);
    }
  };

  const refreshRetryStatus = (): void => {
    if (!canRefresh()) return;
    const retrying = hasRetryingChanges();
    if (retrying === Boolean(status.retryingAccountChanges)) return;
    const next = { ...status };
    if (retrying) next.retryingAccountChanges = true;
    else delete next.retryingAccountChanges;
    publish(next);
  };

  const scheduleNext = (): void => {
    if (environment === null || !canSend() || !current() || !accountReady || activeTransfer || cancelTimer || running.has(runKey(identity))) return;
    let delay = status.kind === 'idle' || canRefreshHeldOrder() ? FOREGROUND_REFRESH_MS : undefined;
    if ((status.kind === 'idle' && cadence?.kind === 'healthy') || (status.kind === 'offline' && cadence?.kind === 'retry')) {
      delay = Math.max(0, Math.ceil(cadence.dueAt - syncTime()));
    }
    if (delay === undefined) return;
    const active = identity;
    const cancel = scheduler.setTimeout(() => {
      if (cancelTimer !== cancel || !activeFor(active)) return;
      cancelTimer = null;
      void run('scheduled');
    }, delay);
    cancelTimer = cancel;
  };

  const publishSettledStatus = (active: Extract<SyncIdentity, { verified: true }>, state: SyncDurableState): void => {
    const scope = { uid: active.uid, generation: active.generation };
    publish(state.conflicts.length
      ? { ...scope, kind: 'conflict', reason: 'CONFLICT' }
      : hasBlockedAccountOperations(state)
        ? { ...scope, kind: 'conflict', reason: 'RESYNC_REQUIRED' }
        : { ...scope, kind: 'idle' });
  };

  const settleResponse = (active: Extract<SyncIdentity, { verified: true }>, state: SyncDurableState): boolean => {
    const settlement = pendingSettlement;
    if (settlement?.committedAt === undefined || persisted !== state) return false;
    pendingSettlement = null;
    // An ACK can expose the next queued revision of the same entity.
    trackBackedOffChanges();
    cadence = { kind: 'healthy', dueAt: settlement.committedAt + FOREGROUND_REFRESH_MS };
    if (!hasRetryingChanges()) retryingOperations.clear();
    const scope = { uid: active.uid, generation: active.generation };
    // A peer tab may have started a clean pull while this response was saving.
    if (!state.snapshot || state.needsResync || state.cleanResync?.phase === 'pending') {
      projectionReady = false;
      if (pausedForStorage) publish({ ...scope, kind: 'bootstrapping' });
      return true;
    }
    applyPublishedProjection(state.snapshot, state);
    projectionReady = true;
    if (!settlement.blockedRecords) {
      const unresolved = recoveryConflicts(state);
      if (state.conflicts.length > unresolved.size || settlement.rejectedOperationIds.some((id) => !unresolved.has(id))) {
        publish({ ...scope, kind: 'conflict', reason: settlement.conflictReason });
        return false;
      }
      if (settlement.emptyWriteResponse) {
        publish({ ...scope, kind: 'paused', reason: 'UNAVAILABLE' });
        return false;
      }
    }
    if (settlement.blockedRecords || eligibleOperations(state).length > 0) {
      if (pausedForStorage) publish({ ...scope, kind: 'bootstrapping' });
      else refreshRetryStatus();
      return true;
    }
    publishSettledStatus(active, state);
    return false;
  };

  const run = async (trigger: SyncRunTrigger = 'account'): Promise<void> => {
    if (!current() || !durable || !accountReady || activeTransfer || order.blocksInitialPull()
      || (!canSend() && trigger !== 'explicit' && pendingSettlement?.committedAt === undefined)) return;
    if (trigger === 'scheduled' && !canRefresh() && !canRefreshHeldOrder()) return;
    if (trigger === 'local' && environment !== null && !pendingSettlement
      && (cadence?.kind === 'retry' || status.kind === 'paused')) return;
    const active = identity;
    if (!active.verified) return;
    const token = runKey(active);
    if (running.has(token)) {
      if (trigger === 'storage' && pausedForStorage) retryStorageAfterFlight = true;
      if (trigger === 'order') orderRunWaiting = true;
      return;
    }
    running.add(token);
    clearTimer();
    const requiresSave = (state: SyncDurableState) => persisted !== state && (retainedUnsaved.has(state.uid) || state.pending.length > 0
      || !sameSyncValue(state.savedWorkspaceTaskDrafts, persisted?.savedWorkspaceTaskDrafts));
    let rerun = false;
    let lastFlight: readonly SyncOperation[] = [];
    let lastRequestCleanResync: CleanResync | undefined;
    let lastOrderRequest: TaskOrderRequest | undefined;
    const activeUid = active.uid;
    try {
      if (order.shouldProbe()) await order.refreshStorage(active);
      if (!activeFor(active) || !durable) return;
      if (requiresSave(durable)) {
        // A local observation may already be committing this edit. Its
        // canonical result can replace the in-memory envelope while we wait.
        await saveChain;
        if (!activeFor(active) || !durable) return;
        if (requiresSave(durable) && !await saveOrPause(active, durable)) return;
      }
      if (!activeFor(active) || !durable) return;
      if (pendingSettlement && !settleResponse(active, durable)) return;
      if (!canSend()) return;
      if (cadence?.kind === 'retry') {
        const waiting = environment !== null && trigger !== 'resume' && trigger !== 'explicit' && syncTime() < cadence.dueAt;
        if (pausedForStorage || (waiting && status.kind !== 'offline')) {
          trackBackedOffChanges();
          publish({ kind: 'offline', uid: activeUid, generation: active.generation, reason: 'UNAVAILABLE' });
        }
        if (waiting) return;
      }
      if (!canRefreshHeldOrder()) publish({ kind: 'bootstrapping', uid: activeUid, generation: active.generation });
      do {
        lastOrderRequest = undefined;
        if (!activeFor(active) || !canSend()) return;
        const before: SyncDurableState | null = durable;
        if (!before) return;
        if (before.conflicts.length > recoveryConflicts(before).size) {
          publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: 'RESYNC_REQUIRED' }); return;
        }
        if (requiresSave(before)) {
          pauseForStorage(active);
          return;
        }
        const pullOnly: boolean = before.needsResync === true || before.cleanResync?.phase === 'pending';
        const outgoingRequestId = options.requestId?.() ?? requestId();
        const envelope = { protocolVersion: 1 as const, requestId: outgoingRequestId, expectedUid: activeUid, deviceId: before.deviceId, cursor: before.cursor };
        const eligible = pullOnly || !projectionReady ? [] : eligibleOperations(before);
        const flight = requestBatch(eligible, before.resyncOperationIds, envelope);
        const firstEligible = eligible[0];
        if (firstEligible && !requestFits({ ...envelope, operations: [firstEligible] })) {
          publish({ kind: 'paused', uid: activeUid, generation: active.generation, reason: 'INVALID_ENVELOPE' });
          return;
        }
        const optIn = order.shouldProbe();
        const catchingUpOrder = optIn && orderCatchup && !pullOnly && before.cursor !== null;
        if (!pullOnly && projectionReady && eligible.length === 0) {
          if (before.conflicts.length) break;
          if (hasBlockedAccountOperations(before) && !canServiceOrderWithHeldRecords(before)) break;
        }
        if (optIn && !catchingUpOrder && !pullOnly && projectionReady && !flight.length) {
          lastOrderRequest = await order.prepare(active);
          if (!activeFor(active) || !canSend()) return;
          if (durable !== before) continue;
        }
        const outgoing: SyncRequest = { ...envelope, operations: flight, ...(lastOrderRequest ? { taskOrder: lastOrderRequest } : {}) };
        if (lastOrderRequest && !requestFits(outgoing)) {
          order.transportFailed(active);
          lastOrderRequest = undefined;
          publishSettledStatus(active, before);
          return;
        }
        lastFlight = flight;
        lastRequestCleanResync = before.cleanResync;
        const response = await options.transport.sync(outgoing, optIn ? { taskOrder: true } : undefined);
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
          const previous = creationAcknowledgements[index];
          // A replay confirms the same create and must retain its derived delete.
          if (!previous) creationAcknowledgements.push(receipt);
          else if (previous.entity !== receipt.entity || previous.entityId !== receipt.entityId || previous.revision !== receipt.revision) {
            creationAcknowledgements[index] = receipt;
          }
        });
        const guestTransfer = acknowledgeGuestTaskLinks(after.guestTransfer, flightById, acknowledged);
        const resyncRejectedIds = response.rejected.filter((rejection) => rejection.code === 'RESYNC_REQUIRED' && flightById.has(rejection.operationId)).map((rejection) => rejection.operationId);
        const exhaustedIds = resyncRejectedIds.filter((operationId) => after.resyncOperationIds?.includes(operationId));
        if (exhaustedIds.length) {
          const blockedOperationIds = [...new Set([...(after.blockedOperationIds ?? []), ...exhaustedIds])];
          const confirmedExpiry = flight.filter((operation) => exhaustedIds.includes(operation.operationId) && isExpiredRecordRetry(after, operation));
          const historyExpiredOperationIds = [...new Set([...(after.historyExpiredOperationIds ?? []), ...confirmedExpiry.map(({ operationId }) => operationId)])];
          const blocked = { ...after, guestTransfer, blockedOperationIds, historyExpiredOperationIds, needsResync: false };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) return;
          after = durable;
          if (exhaustedIds.length === resyncRejectedIds.length) {
            if (publishedProjection && after.snapshot && !after.needsResync && after.cleanResync?.phase !== 'pending') {
              applyPublishedProjection(after.snapshot, after);
            }
            rerun = true;
            continue;
          }
        }
        if (resyncRejectedIds.length > 0 && !pullOnly) {
          /* Pull an account baseline without replaying the preserved outbox. */
          const retryIds = resyncRejectedIds.filter((operationId) => !exhaustedIds.includes(operationId));
          const resync = { ...after, guestTransfer, cursor: null, snapshot: pendingProjection(after.snapshot, accountPending(after)), revisions: {}, heldWorkspaceTaskRecords: undefined, needsResync: true, cleanResync: { id: outgoingRequestId, phase: 'pending' as const }, creationAcknowledgements: creationAcknowledgements.slice(-500), resyncOperationIds: [...new Set([...(after.resyncOperationIds ?? []), ...retryIds])] };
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
        const recordlessSettled = response.rejected
          .filter((rejection) => rejection.code === 'CONFLICT' && !rejection.retryable && !response.conflicts.some((conflict) => conflict.operationId === rejection.operationId))
          .map((rejection) => flightById.get(rejection.operationId))
          .filter((operation): operation is SyncDeleteOperation => operation?.kind === 'delete');
        const recordlessSettledIds = recordlessSettled.map((operation) => operation.operationId);
        const settledIds = new Set([...acknowledged.keys(), ...recordlessSettledIds]);
        const acknowledgedRevisions = new Map<string, number>();
        const projectionReceipts: ProjectionAcknowledgement[] = [];
        acknowledged.forEach((revision, operationId) => {
          const operation = flightById.get(operationId);
          if (!operation) return;
          const entityKey = key(operation.entity, operation.entityId);
          acknowledgedRevisions.set(entityKey, revision);
          if (operation.entity === 'task' || operation.entity === 'todo') {
            const receipt = { operationId, entity: operation.entity, entityId: operation.entityId, kind: operation.kind, revision } satisfies ProjectionAcknowledgement;
            projectionReceipts.push(receipt);
            rememberLocalAcknowledgement(receipt);
          }
        });
        for (const operation of recordlessSettled) unprovedDeletions.add(key(operation.entity, operation.entityId));
        const reassignmentIds = workspaceReassignmentIds(after.expiredRecordResolutions);
        const retiredIds = new Set(after.expiredRecordResolutions?.flatMap(({ retiredOperationIds }) => retiredOperationIds));
        const detached = new Set(after.detachedWorkspaceTaskOperationIds);
        const held = heldWorkspaceTaskOperationIds(after);
        const acknowledgedTasks = new Map(flight.filter((operation) => operation.entity === 'task' && acknowledged.has(operation.operationId))
          .map((operation) => [operation.entityId, operation]));
        const retiredAckTargets = new Set(flight.filter(({ operationId }) => retiredIds.has(operationId) && acknowledged.has(operationId))
          .map(({ entity, entityId }) => key(entity, entityId)));
        const stillPending: SyncOperation[] = after.pending
          .filter((operation: SyncOperation) => !(acknowledgedFlight.has(operation.operationId) && settledIds.has(operation.operationId)))
          .map((operation: SyncOperation) => {
            const revision = acknowledgedRevisions.get(key(operation.entity, operation.entityId));
            const acknowledgedTask = operation.entity === 'task' ? acknowledgedTasks.get(operation.entityId) : undefined;
            const separateWorkspaceChain = acknowledgedTask && (held.has(operation.operationId)
              || held.has(acknowledgedTask.operationId) || retiredIds.has(acknowledgedTask.operationId)
              || ((isWorkspaceRecoveryAccountOperation(after, operation) || isWorkspaceRecoveryAccountOperation(after, acknowledgedTask))
                && operation.baseRevision !== acknowledgedTask.baseRevision));
            return revision !== undefined && !detached.has(operation.operationId) && !reassignmentIds.has(operation.operationId)
              && !isPlacementPeerConflict(operation) && !isRecoveryDeviceRetry(operation) && !separateWorkspaceChain
              && !(operation.kind === 'delete' && retiredAckTargets.has(key(operation.entity, operation.entityId)))
              ? { ...operation, baseRevision: Math.max(operation.baseRevision ?? 0, revision) }
              : operation;
          });
        const deferredDeletes = [...(after.deferredDeletes ?? [])];
        const materializedDeletes: SyncDeleteOperation[] = [];
        acknowledged.forEach((revision, creationOperationId) => {
          const deferred = deferredDeletes.find((entry) => entry.creationOperationId === creationOperationId);
          if (!deferred) return;
          const { entity, entityId, occurredAt } = deferred;
          const acknowledgementIndex = creationAcknowledgements.findIndex((entry) => entry.operationId === creationOperationId
            && entry.entity === entity && entry.entityId === entityId && entry.revision === revision);
          if (acknowledgementIndex === -1) return;
          if (!retiredIds.has(creationOperationId) && after.snapshot && snapshotContainsEntity(after.snapshot, entity, entityId)) {
            deferredDeletes.splice(deferredDeletes.indexOf(deferred), 1);
            return;
          }
          const boundId = creationAcknowledgements[acknowledgementIndex].materializedDeleteOperationId;
          if (revisions[key(entity, entityId)] !== revision
            || (boundId !== undefined && after.settledOperationIds?.includes(boundId))
            || stillPending.some((operation) => operation.kind === 'delete' && operation.entity === entity && operation.entityId === entityId)) return;
          // This candidate supports a single writer too. Ownership follows the
          // binding returned by the save, which may select a peer's delete ID.
          const operation: SyncDeleteOperation = { operationId: operationId(), entity, kind: 'delete', entityId, baseRevision: revision, occurredAt };
          stillPending.push(operation);
          if (retiredIds.has(creationOperationId)) materializedDeletes.push(operation);
          creationAcknowledgements[acknowledgementIndex] = { ...creationAcknowledgements[acknowledgementIndex], materializedDeleteOperationId: operation.operationId };
          deferredDeletes.splice(deferredDeletes.indexOf(deferred), 1);
        });
        const pendingEntities = new Set(stillPending.filter(({ operationId }) => !detached.has(operationId))
          .map(({ entity, entityId }) => key(entity, entityId)));
        const accountChanges = response.changes.filter((change) => {
          const entityKey = key(change.entity, change.entityId);
          const acknowledgedRevision = acknowledgedRevisions.get(entityKey);
          return !pendingEntities.has(entityKey)
            && (acknowledgedRevision === undefined || change.revision >= acknowledgedRevision)
            && change.revision >= (knownRevisions[entityKey] ?? 0);
        });
        const snapshot = applyChanges(after.snapshot, [...accountChanges,
          ...materializedDeletes.map((operation) => acknowledgedChange(operation, operation.baseRevision)),
        ]);
        const conflicts = liveConflicts([...(after.conflicts ?? []), ...receivedConflicts],
          stillPending.filter(({ operationId }) => !detached.has(operationId)), after.guestTransfer);
        const recordlessBlockedIds = response.rejected
          .filter((rejection) => rejection.code === 'CONFLICT' && !rejection.retryable && !response.conflicts.some((conflict) => conflict.operationId === rejection.operationId))
          .map((rejection) => flightById.get(rejection.operationId))
          .filter((operation): operation is SyncUpsertOperation => operation?.kind === 'upsert' && operation.baseRevision !== null)
          .map((operation) => operation.operationId);
        const confirmedExpiry = flight.filter((operation) => recordlessBlockedIds.includes(operation.operationId)
          && isExpiredRecordRetry(after, operation) && revisions[key(operation.entity, operation.entityId)] === undefined);
        const pendingIds = new Set(stillPending.map(({ operationId }) => operationId));
        const historyExpiredOperationIds = [...new Set([...(after.historyExpiredOperationIds ?? []), ...confirmedExpiry.map(({ operationId }) => operationId)])]
          .filter((operationId) => pendingIds.has(operationId));
        const hasMorePages = response.changes.length === 1000;
        const successfulPull = !response.conflicts.length && !response.rejected.length;
        if (optIn && successfulPull) {
          if (response.taskOrder && (before.cursor === null || pullOnly)) orderCatchup = true;
          if (!response.taskOrder || (catchingUpOrder && !hasMorePages)) orderCatchup = false;
        }
        // A clean-resync marker that appeared after this request began belongs
        // to another tab's baseline, so this response cannot complete it.
        const cleanResync = after.cleanResync?.phase === 'pending'
          && before.cleanResync?.id === after.cleanResync.id
          && !hasMorePages
          ? { ...after.cleanResync, phase: 'completed' as const }
          : after.cleanResync;
        const merged: SyncDurableState = { ...after, cursor: response.cursor, snapshot, revisions, pending: stillPending, deferredDeletes, creationAcknowledgements: creationAcknowledgements.slice(-500), needsResync: hasMorePages || undefined, cleanResync, resyncOperationIds: after.resyncOperationIds?.filter((operationId) => pendingIds.has(operationId)), blockedOperationIds: [...new Set([...(after.blockedOperationIds ?? []), ...recordlessBlockedIds])], historyExpiredOperationIds, settledOperationIds: [...new Set([...(after.settledOperationIds ?? []), ...settledIds])].slice(-500), conflicts,
          accountSnapshotRefreshed: true,
          guestTransfer,
          detachedWorkspaceTaskOperationIds: after.detachedWorkspaceTaskOperationIds?.filter((id) => pendingIds.has(id)),
          projectionAcknowledgements: retainProjectionAcknowledgements(revisions, after.projectionAcknowledgements, projectionReceipts),
          taskDeletionRevisions: retainTaskDeletionRevisions(
            hasMorePages ? undefined : [snapshot, publishedProjection?.snapshot], after.taskDeletionRevisions, supersededTaskRevisions,
            // A conflict can prove deletion even though the server rolled back
            // this request and sent neither a delta nor an acknowledgement.
            observedTaskConflictDeletions(after.conflicts), observedTaskConflictDeletions(receivedConflicts),
          ),
        };
        merged.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(merged,
          after.workspaceRecoveryAccountEdits, workspaceAccountEditsDuringHold(merged));
        Object.assign(merged, projectWorkspaceRecoveryConflicts(merged, response.changes));
        const independentAcknowledgements = [...acknowledgedTasks.values()].flatMap((operation) => {
          const revision = acknowledged.get(operation.operationId);
          return revision === undefined || held.has(operation.operationId) || retiredIds.has(operation.operationId)
            ? [] : [acknowledgedChange(operation, revision)];
        });
        merged.heldWorkspaceTaskRecords = retainWorkspaceTaskRecords(merged,
          after.heldWorkspaceTaskRecords, independentAcknowledgements, response.changes);
        pendingSettlement = {
          blockedRecords: recordlessBlockedIds.length > 0,
          rejectedOperationIds: response.rejected
            .filter((rejection) => !rejection.retryable && !recordlessSettledIds.includes(rejection.operationId))
            .map((rejection) => rejection.operationId),
          conflictReason: response.rejected[0]?.code ?? 'CONFLICT',
          emptyWriteResponse: !pullOnly && flight.length > 0 && response.acknowledgements.length === 0
            && response.changes.length === 0 && response.conflicts.length === 0 && response.rejected.length === 0,
        };
        durable = merged;
        if (!await saveOrPause(active, merged)) return;
        if (!activeFor(active) || !durable) return;
        const entityWork = settleResponse(active, durable);
        if (successfulPull) {
          observeOrderMembership(publishedProjection?.snapshot, publishedProjection?.revisions, projectionReady && !orderCatchup);
        }
        if (optIn && successfulPull) {
          await order.accept(active, lastOrderRequest, response.taskOrder);
          if (!activeFor(active) || !durable) return;
        }
        if (!entityWork && !orderCatchup && !order.hasWork()) return;
      } while (activeFor(active));
      if (activeFor(active) && durable) publishSettledStatus(active, durable);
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
        if (lastOrderRequest && code !== 'RESYNC_REQUIRED' && code !== 'CURSOR_INVALID' && durable) {
          order.transportFailed(active);
          publishSettledStatus(active, durable);
          return;
        }
        const retryExhausted = lastFlight.some((operation) => durable?.resyncOperationIds?.includes(operation.operationId));
        if (code === 'RESYNC_REQUIRED' && durable && retryExhausted) {
          const blockedOperationIds = [...new Set([...(durable.blockedOperationIds ?? []), ...lastFlight.map((operation) => operation.operationId)])];
          const confirmedExpiry = lastFlight.filter((operation) => isExpiredRecordRetry(durable!, operation));
          const historyExpiredOperationIds = [...new Set([...(durable.historyExpiredOperationIds ?? []), ...confirmedExpiry.map(({ operationId }) => operationId)])];
          const blocked = { ...durable, blockedOperationIds, historyExpiredOperationIds, needsResync: false };
          durable = blocked;
          if (!await saveOrPause(active, blocked)) return;
          if (publishedProjection && durable.snapshot && !durable.needsResync && durable.cleanResync?.phase !== 'pending') {
            applyPublishedProjection(durable.snapshot, durable);
          }
          if (eligibleOperations(durable).length > 0) {
            rerun = true;
            return;
          }
          publish({ kind: 'conflict', uid: activeUid, generation: active.generation, reason: code });
          rerun = canRefreshHeldOrder();
          return;
        }
        if (code === 'RESYNC_REQUIRED' && durable && !durable.needsResync) {
          const resync = { ...durable, cursor: null, snapshot: pendingProjection(durable.snapshot, accountPending(durable)), revisions: {}, heldWorkspaceTaskRecords: undefined, needsResync: true, cleanResync: { id: requestId(), phase: 'pending' as const }, resyncOperationIds: [...new Set([...(durable.resyncOperationIds ?? []), ...lastFlight.map((operation) => operation.operationId)])] };
          durable = resync;
          if (!await saveOrPause(active, resync)) return;
          rerun = true;
          return;
        }
        const transportFailure = error instanceof SyncTransportError ? error : null;
        if (transportFailure?.retryable) {
          const step = Math.min((cadence?.kind === 'retry' ? cadence.step : 0) + 1, SERVER_RETRY_DELAYS_MS.length);
          cadence = { kind: 'retry', step, dueAt: syncTime() + SERVER_RETRY_DELAYS_MS[step - 1] };
          // The retry delay also applies to work saved while this request was held.
          trackBackedOffChanges();
          resumeAfterFlight = false;
        } else {
          cadence = null;
          retryingOperations.clear();
        }
        const offline = code === 'UNAVAILABLE' && (!transportFailure || transportFailure.retryable);
        if (!offline || !pausedForStorage) publish({ kind: offline ? 'offline' : 'paused', uid: activeUid, generation: active.generation, reason: code });
      }
    } finally {
      running.delete(token);
      if (activeFor(active)) {
        const resume = resumeAfterFlight && (status.kind === 'idle' || canRefreshHeldOrder());
        const resumeOrder = orderRunWaiting;
        const retryStorage = retryStorageAfterFlight && pausedForStorage && trigger !== 'storage';
        resumeAfterFlight = false;
        orderRunWaiting = false;
        retryStorageAfterFlight = false;
        const settlementReady = pendingSettlement?.committedAt !== undefined && persisted === durable;
        if (settlementReady || (canSend() && (retryStorage || storageRecovered()))) void run('storage');
        else if ((rerun || resume || resumeOrder) && canSend()) void run();
        else scheduleNext();
      }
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
    const reconciled = reconcileSyncDurableState(persisted, canonicalForActive, before);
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
      || JSON.stringify(publishedProjection.revisions) !== JSON.stringify(reconciled.revisions)
      || publishedProjection.completedResyncId !== reconciled.cleanResync?.id;
    if (changed) applyPublishedProjection(reconciled.snapshot, reconciled);
    projectionReady = true;
  };

  const transferGuestSnapshotLocked = async (guest: SyncSnapshot, consent: GuestTransferConsent, resumeOnly: boolean, choices: readonly GuestReminderLinkChoice[], knownTransfer?: GuestTransfer): Promise<void> => {
    const active = identity;
    const state = durable;
    if (running.has(runKey(active))) {
      await new Promise<void>((resolve) => {
        const waitForRun = () => running.has(runKey(active)) ? setTimeout(waitForRun, 0) : resolve();
        waitForRun();
      });
      return transferGuestSnapshotLocked(guest, consent, resumeOnly, choices, knownTransfer);
    }
    if (state?.conflicts.length) throw Object.assign(new Error('CONFLICT'), { code: 'CONFLICT' });
    const blocked = new Set(state?.blockedOperationIds);
    const accountWorkBlocksTransfer = state && accountPending(state).some((operation) =>
      !blocked.has(operation.operationId) || operation.entity === 'task');
    if (!active.verified || active.uid !== consent.uid || active.generation !== consent.generation || !state || !activeFor(active) || !projectionReady || accountWorkBlocksTransfer || hasBlockedGuestOverlap(state, guest)) {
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
    if (resumeOnly && state.completedTransferIds?.includes(rootTransferId)) {
      if (choices.length) throw guestReminderLinkError();
      return;
    }
    if (resumeOnly && (!state.guestTransfer || state.guestTransfer.rootTransferId !== rootTransferId)) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    if (!resumeOnly && state.guestTransfer && (consent.initialOnly || !knownTransfer || !sameGuestTransferDefinition(knownTransfer, state.guestTransfer))) {
      throw Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' });
    }
    if (resumeOnly && guestReminderTransferNeedsEnd(state)) throw interruptedGuestReminderTransfer();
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
    const candidate: SyncDurableState & { guestTransfer: GuestTransfer } = state.guestTransfer
      ? { ...state, guestTransfer: { ...state.guestTransfer, generation: active.generation } }
      : (() => {
        const batches = transferBatches(guest, options.now?.() ?? new Date().toISOString(), rootTransferId, state.snapshot, state.revisions, {
          protocolVersion: 1,
          requestId: GUEST_BUDGET_REQUEST_ID,
          expectedUid: active.uid,
          deviceId: state.deviceId,
          cursor: GUEST_BUDGET_CURSOR,
        });
        return { ...state, guestTransfer: { rootTransferId, generation: active.generation, sourceDigest, batches, nextBatch: 0 } };
      })();
    if (!state.guestTransfer && !resumeOnly) {
      const digests = await cleanupDigests(guest, candidate.guestTransfer.batches);
      if (!activeFor(active) || durable !== state) throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
      candidate.guestTransfer = { ...candidate.guestTransfer, cleanupDigests: digests };
    }
    if (resumeOnly) {
      const prepared = prepareGuestReminderLinks(candidate, candidate.guestTransfer, choices);
      if (!prepared) throw guestReminderLinkError();
      candidate.guestTransfer = prepared;
    } else if (state.guestTransfer && (state.guestTransfer.requiresExplicitResume || state.guestTransfer.preparedReminderLinks?.length || guestReminderLinkRequirements(candidate).length)) {
      throw guestReminderLinkError();
    }
    if (candidate.guestTransfer.nextBatch < candidate.guestTransfer.batches.length && order.blocksInitialPull()) {
      // An explicit guest retry can preserve the old order before any batch replaces the cache.
      const retrySucceeded = await order.retryTaskOrder(active).then(() => true, () => false);
      if (!activeFor(active)) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      if (!retrySucceeded || durable !== state || order.blocksInitialPull()) {
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      }
    }
    durable = candidate;
    if (!await saveOrPause(active, candidate)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    while (activeFor(active) && durable?.guestTransfer && durable.guestTransfer.nextBatch < durable.guestTransfer.batches.length) {
      // A peer save can leave a batch pending during local finalization.
      if (order.blocksInitialPull()) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      try {
        let transfer: GuestTransfer = durable.guestTransfer;
        let batch = transfer.batches[transfer.nextBatch];
        if (guestReminderTransferNeedsEnd(durable)) throw interruptedGuestReminderTransfer();
        if (batch.operations.some((operation) => operation.entity === 'reminder')
          && guestReminderLinkRequirements(durable, transfer.nextBatch).length) throw guestReminderLinkError();
        const prepared = new Set(transfer.preparedReminderLinks?.map(({ operationId }) => operationId));
        if (batch.preparedAttempted === false && batch.operations.some(({ operationId }) => prepared.has(operationId))) {
          const next = { ...durable, guestTransfer: {
            ...transfer, batches: transfer.batches.map((item) => item === batch ? { ...item, preparedAttempted: true } : item),
          } };
          durable = next;
          if (!await saveOrPause(active, next)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
          if (!activeFor(active) || !durable?.guestTransfer || durable.needsResync || durable.cleanResync?.phase === 'pending'
            || !sameGuestTransferDefinition(next.guestTransfer, durable.guestTransfer) || transfer.nextBatch !== durable.guestTransfer.nextBatch) {
            throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
          }
          transfer = durable.guestTransfer;
          batch = transfer.batches[transfer.nextBatch];
          if (guestReminderTransferNeedsEnd(durable)) throw interruptedGuestReminderTransfer();
        }
        const outgoingRequestId = options.requestId?.() ?? requestId();
        const outgoing = { protocolVersion: 1 as const, requestId: outgoingRequestId, expectedUid: active.uid, deviceId: durable.deviceId, cursor: durable.cursor,
          ...(batch.conditionalReminder ? {} : { transferId: batch.transferId }), operations: [...batch.operations] };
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
            applyPublishedProjection(durable.snapshot, durable);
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
          if ((!batch.conditionalReminder && receivedConflicts.some(({ operation }) => prepared.has(operation.operationId)))
            || response.rejected.some(({ operationId }) => prepared.has(operationId))) {
            const interrupted = { ...durable, guestTransfer: { ...transfer, reminderCollisionBatchId: batch.transferId } };
            durable = interrupted;
            if (!await saveOrPause(active, interrupted)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
            throw interruptedGuestReminderTransfer();
          }
          const rejectedTransfer: GuestTransfer = { ...transfer,
            requiresExplicitResume: batch.operations.some(({ entity }) => entity === 'reminder') ? true : transfer.requiresExplicitResume,
            batches: transfer.batches.map((item) => item === batch ? { ...item, preparedAttempted: false } : item),
          };
          const conflicts = [...durable.conflicts, ...receivedConflicts];
          const blocked: SyncDurableState = { ...durable, conflicts, guestTransfer: rejectedTransfer,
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
        if (response.transferId !== outgoing.transferId) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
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
        const pendingEntities = new Set(accountPending(durable).map((operation) => key(operation.entity, operation.entityId)));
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
          accountSnapshotRefreshed: true,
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
            applyPublishedProjection(durable.snapshot, durable);
          }
          projectionReady = false;
          throw Object.assign(new Error('RESYNC_REQUIRED'), { code: 'RESYNC_REQUIRED' });
        }
        applyPublishedProjection(durable.snapshot ?? snapshot, durable);
      } catch (error) {
        if (isUnauthorizedSyncError(error)) revokeUnauthorizedScope(active);
        const code = (error as { code?: SyncErrorCode }).code ?? 'UNAVAILABLE';
        const hasConflict = code === 'CONFLICT' && Boolean(durable?.conflicts.length);
        if (activeFor(active)) publish({ kind: hasConflict ? 'conflict' : code === 'UNAVAILABLE' ? 'offline' : 'paused', uid: active.uid, generation: active.generation, reason: code });
        throw error;
      }
    }
    if (!activeFor(active) || !durable?.guestTransfer) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
    if (durable.guestTransfer.nextBatch >= durable.guestTransfer.batches.length) {
      const completedTransferId = durable.guestTransfer.rootTransferId;
      const incomplete = durable;
      const completedGuestTransfer = incomplete.guestTransfer!;
      const receipt = guestTransferReceipt(completedGuestTransfer, active.generation);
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

  const transferGuestSnapshotInternal = async (guest: SyncSnapshot, consent: GuestTransferConsent, resumeOnly = false, choices: readonly GuestReminderLinkChoice[] = [], knownTransfer?: GuestTransfer): Promise<void> => {
    if (!options.withGuestTransferLock) return transferGuestSnapshotLocked(guest, consent, resumeOnly, choices, knownTransfer);
    return options.withGuestTransferLock(consent.uid, async () => {
      await refreshGuestTransferState(identity, consent.uid);
      return transferGuestSnapshotLocked(guest, consent, resumeOnly, choices, knownTransfer);
    });
  };

  const finalizeGuestTransfer = (active: SyncIdentity, promise: Promise<void>, succeeded: boolean): void => {
    if (activeTransfer?.promise !== promise) return;
    activeTransfer = null;
    if (!current() || !activeFor(active) || !durable) return;
    const requiresFreshPull = !projectionReady || durable.needsResync === true || durable.cleanResync?.phase === 'pending';
    const hasNormalWork = succeeded && !durable.guestTransfer && durable.conflicts.length === 0 && accountPending(durable).length > 0;
    // A failed guest request must not automatically retry guest data.  It may
    // only release the fenced normal coordinator for the peer's pull-only reset.
    if (pendingSettlement?.committedAt !== undefined && persisted === durable) void run('storage');
    else if (requiresFreshPull || hasNormalWork) void run();
    else scheduleNext();
  };

  const transferGuestSnapshot = (guest: SyncSnapshot, consent: GuestTransferConsent): Promise<void> => {
    const requestedTransferId = consent.transferId ?? durable?.guestTransfer?.rootTransferId;
    if (activeTransfer) {
      if (!consent.initialOnly && activeTransfer.uid === consent.uid && activeTransfer.generation === consent.generation && requestedTransferId === activeTransfer.transferId) return activeTransfer.promise;
      return Promise.reject(Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' }));
    }
    const active = identity;
    const promise = transferGuestSnapshotInternal(guest, consent, false, [], durable?.guestTransfer);
    const transferId = durable?.guestTransfer?.rootTransferId ?? consent.transferId ?? '';
    activeTransfer = { uid: consent.uid, generation: consent.generation, transferId, promise };
    clearTimer();
    void promise.then(() => finalizeGuestTransfer(active, promise, true), () => finalizeGuestTransfer(active, promise, false));
    return promise;
  };

  const resumeGuestTransfer = (guest: SyncSnapshot, consent: { uid: string; generation: number; transferId: string }, choices: readonly GuestReminderLinkChoice[] = []): Promise<void> => {
    if (activeTransfer) {
      if (activeTransfer.uid === consent.uid && activeTransfer.generation === consent.generation && activeTransfer.transferId === consent.transferId) return activeTransfer.promise;
      return Promise.reject(Object.assign(new Error('TRANSFER_IN_PROGRESS'), { code: 'CONFLICT' }));
    }
    const active = identity;
    const promise = transferGuestSnapshotInternal(guest, consent, true, choices);
    activeTransfer = { uid: consent.uid, generation: consent.generation, transferId: consent.transferId, promise };
    clearTimer();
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
    if (activeTransfer || !active.verified || active.uid !== uid || active.generation !== generation || !activeFor(active) || !state || state.uid !== uid || state.generation !== generation
      || (!terminalGuestTransferResumes.has(resumeKey) && (state.guestTransfer?.rootTransferId !== transferId || !guestReminderTransferNeedsEnd(state)))) {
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
      completedTransfers: receipt.acknowledgements.length ? [...(state.completedTransfers ?? []).filter((entry) => entry.rootTransferId !== transferId), receipt].slice(-20) : state.completedTransfers,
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

  const resolveConflict = async (input: SyncConflictChoice): Promise<void> => {
    const { operationId, strategy, uid, generation, serverRevision, latestOperationId, entity, entityId } = input;
    const guestConflictRoot = (state: SyncDurableState | null): string | undefined => {
      const transfer = state?.guestTransfer;
      return transfer?.batches.some(({ operations }) => operations.some((operation) => operation.operationId === operationId))
        ? transfer.rootTransferId : undefined;
    };
    const transferRoot = guestConflictRoot(durable);
    const resolve = async (): Promise<void> => {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !state || !activeFor(active) || !projectionReady) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      const conflict = state.conflicts.find((entry) => entry.operation.operationId === operationId);
      if (!conflict || conflict.serverRecord.revision !== serverRevision) throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
      if (isWorkspaceRecoveryAccountOperation(state, conflict.operation)
        && (state.revisions[key('task', conflict.operation.entityId)] ?? 0) > serverRevision) {
        throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
      }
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
      if (transferRoot !== undefined && guestConflictRoot(state) !== transferRoot) {
        throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
      }
      const recoveryChoice = recoveryConflicts(state).has(operationId);
      if (recoveryChoice || (transferRoot !== undefined && options.save.updateLocked)) {
        const updateLocked = options.save.updateLocked;
        if (!updateLocked) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
        const matchesChoice = (candidate: SyncDurableState | null): candidate is SyncDurableState => {
          if (!candidate?.snapshot || candidate.uid !== uid || candidate.deviceId !== state.deviceId
            || candidate.needsResync || candidate.cleanResync?.phase === 'pending'
            || !sameCleanResync(candidate.cleanResync, state.cleanResync)
            || (candidate.revisions[key(conflict.operation.entity, conflict.operation.entityId)] ?? 0) > serverRevision
            || (recoveryChoice && !recoveryConflicts(candidate).has(operationId))
            || (transferRoot !== undefined && guestConflictRoot(candidate) !== transferRoot)) return false;
          const currentConflict = candidate.conflicts.find((entry) => entry.operation.operationId === operationId);
          if (!currentConflict || !sameSyncValue(currentConflict, conflict)) return false;
          const currentChain = conflictPendingChain(candidate.pending, currentConflict, candidate.blockedOperationIds, candidate.guestTransfer);
          if (!sameSyncValue(currentChain, chain)) return false;
          const held = heldWorkspaceTaskOperationIds(candidate);
          return currentChain.every(({ operationId }) => !held.has(operationId)
            && !candidate.detachedWorkspaceTaskOperationIds?.includes(operationId));
        };
        const write = saveChain.then(async () => {
          const result = await updateLocked(uid, (locked) => {
            if (!activeFor(active) || !projectionReady || !matchesChoice(durable) || !matchesChoice(locked)) return null;
            // Consume the choice and retire its chain under the lock that checked both versions.
            const next = applyConflictChoice(locked, conflict, chain, local, strategy);
            const settled = new Set([...(locked.settledOperationIds ?? []), ...chain.map((operation) => operation.operationId)]);
            return { ...next, generation, settledOperationIds: [...settled].slice(-500) };
          });
          if (!activeFor(active) || !durable) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
          let localChangesWaiting = false;
          if (result.state?.uid === uid && result.state.deviceId === state.deviceId) {
            // Refresh the chooser from the lock while keeping edits made in this tab during the wait.
            const canonical = result.state.generation === generation ? result.state : { ...result.state, generation };
            const reconciled = durable === persisted ? canonical : reconcileSyncDurableState(persisted, canonical, durable);
            localChangesWaiting = !sameSyncValue(reconciled, canonical);
            durable = localChangesWaiting ? reconciled : canonical;
            persisted = canonical;
            projectionReady = Boolean(durable.snapshot && !durable.needsResync && durable.cleanResync?.phase !== 'pending');
            if (projectionReady && durable.snapshot) applyPublishedProjection(durable.snapshot, durable);
            if (!result.applied && projectionReady) {
              const reason = durable.conflicts.length ? 'CONFLICT' : hasBlockedAccountOperations(durable) ? 'RESYNC_REQUIRED' : undefined;
              publish({ kind: reason ? 'conflict' : 'idle', uid, generation, reason });
            }
          }
          return { applied: result.applied, localChangesWaiting };
        });
        saveChain = write.then(() => undefined, () => undefined);
        const { applied, localChangesWaiting } = await write;
        if (applied || localChangesWaiting) void run();
        if (!applied) throw Object.assign(new Error('STALE_CONFLICT'), { code: 'CONFLICT' });
        return;
      }
      const next = applyConflictChoice(state, conflict, chain, local, strategy);
      durable = next;
      if (!await saveOrPause(active, next)) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      applyPublishedProjection(durable.snapshot ?? next.snapshot, durable); void run();
    };
    if (transferRoot !== undefined && options.withGuestTransferLock && identity.verified
      && identity.uid === uid && identity.generation === generation) {
      await options.withGuestTransferLock(uid, async () => {
        await refreshGuestTransferState(identity, uid);
        await resolve();
      });
      return;
    }
    await resolve();
  };

  return {
    observeEnvironment(next) {
      if (disposed) return;
      const wasEligible = environment !== null && canSend();
      environment = next;
      order.setOnline(next.online);
      if (!canSend()) {
        clearTimer();
        resumeAfterFlight = false;
        retryStorageAfterFlight = false;
      } else if (!wasEligible && current() && !activeTransfer) {
        if (storageRecovered()) void run('storage');
        else if (canRefresh() || canRefreshHeldOrder()) {
          if (running.has(runKey(identity))) resumeAfterFlight = true;
          else void run('resume');
        }
      }
    },
    refresh() {
      if ((status.kind === 'idle' && projectionReady) || canRefreshHeldOrder()) void run('scheduled');
    },
    observeIdentity(next) {
      if (disposed || (next.uid === identity.uid && next.generation === identity.generation && next.verified === identity.verified)) return;
      // clearRemote() may render before the account boundary changes. Do not
      // reactivate this exact rejected uid/generation from that render.
      if (next.verified && rejectedScope === runKey(next)) return;
      if (rejectedScope !== null) rejectedScope = null;
      resetSchedule();
      accountReady = false;
      identity = next; durable = null; persisted = null; projectionReady = false; publishedProjection = null; activeTransfer = null; guestSnapshot = null; options.clearRemote();
      order.reset();
      localOperationsById.clear();
      localDeferredDeletes.clear();
      localAcknowledgements.clear();
      unprovedDeletions.clear();
      if (!next.verified) { publish({ kind: 'idle', uid: null, generation: next.generation }); return; }
      publish({ kind: 'bootstrapping', uid: next.uid, generation: next.generation });
      const active = next;
      void options.load(next.uid).then(async (loaded) => {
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
        // Only a cache that predates the order-aware account snapshot can seed previous order.
        const previousOrderIds = loaded?.accountSnapshotRefreshed ? null : loaded?.snapshot?.tasks.map(({ id }) => id) ?? null;
        await order.open(active, deviceId, previousOrderIds);
        if (!activeFor(active) || !durable) return;
        if (durable.snapshot && !durable.needsResync && durable.cleanResync?.phase !== 'pending') {
          applyPublishedProjection(durable.snapshot, durable);
          observeOrderMembership(durable.snapshot, durable.revisions, true);
        }
        if (!restored && !retained) { accountReady = true; void run(); return; }
        const persistedState = durable;
        void save(active, persistedState).then((saved) => {
          if (!activeFor(active) || !durable) return;
          accountReady = true;
          if (!saved && persisted !== durable) return;
          if (!durable.needsResync && hasBlockedAccountOperations(durable) && eligibleOperations(durable).length === 0) {
            publish({ kind: 'conflict', uid: active.uid, generation: active.generation, reason: 'RESYNC_REQUIRED' });
            if (!canRefreshHeldOrder()) return;
          }
          void run();
        }).catch(() => {
          if (activeFor(active) && durable) {
            accountReady = true;
            pauseForStorage(active);
          }
        });
      }).catch(() => { if (identityFor(active)) publish({ kind: 'paused', uid: active.uid, generation: active.generation, reason: 'INVALID_ENVELOPE' }); });
    },
    observeLocalSnapshot(snapshot, cause, observation) {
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
      const localRevisions = { ...(projectionReady ? beforeLocal.revisions : visible!.revisions) };
      const projectedTasks = new Map(localBase?.tasks.map((task) => [task.id, task]));
      for (const { anchor: { entityId, baseRevision }, latest } of heldWorkspaceTaskChains(beforeLocal)) {
        const projected = projectedTasks.get(entityId);
        const account = workspaceTaskRecord(beforeLocal, entityId);
        if (!projected || !sameSyncValue(taskWirePayload(projected), latest.payload)
          || (account && !account.deleted && account.revision !== baseRevision
            && sameSyncValue(account.payload, latest.payload))) continue;
        const target = key('task', entityId);
        if (baseRevision === null) delete localRevisions[target];
        else localRevisions[target] = baseRevision;
      }
      const unchangedTasks = new Set<string>();
      if (observation) {
        const previous = observation.previous;
        const previousTasks = new Map(previous.tasks.map((task) => [task.id, task]));
        for (const task of snapshot.tasks) {
          const last = previousTasks.get(task.id);
          if (last && sameObservedTask(last, task, observation.timerTickAt)) unchangedTasks.add(task.id);
        }
        if (snapshot.tasks.length === previous.tasks.length
          && snapshot.tasks.every((task, index) => task.id === previous.tasks[index].id && unchangedTasks.has(task.id))
          && sameSyncValue(snapshot.reminders, previous.reminders)
          && sameSyncValue(snapshot.todos, previous.todos)
          && sameSyncValue(snapshot.workspaceEntries, previous.workspaceEntries)) return;
      }
      const now = options.now?.() ?? new Date().toISOString();
      if (projectionReady) observeOrderMembership(snapshot, beforeLocal.revisions, !orderCatchup);
      const next = businessSnapshot(snapshot);
      const baseTasks = new Map(localBase?.tasks.map((task) => [task.id, task]));
      // Keep elapsed display values out of both the outbox and its durable
      // baseline so a peer timer update can still win independently.
      next.tasks = next.tasks.map((task) => {
        const base = baseTasks.get(task.id);
        if (!base) return task;
        const unchanged = observation ? unchangedTasks.has(task.id) : sameObservedTask(base, task, now);
        return unchanged ? base : task;
      });
      const archivedKeys = new Set((beforeLocal.expiredTaskCopies ?? []).map((entry) => key(entry.originalOperation.entity, entry.originalOperation.entityId)));
      const archivedTaskWorkspaces = new Map<string, string>();
      for (const { original, reassignment } of beforeLocal.expiredRecordResolutions ?? []) {
        const target = key(original.entity, original.entityId);
        if (beforeLocal.revisions[target] !== undefined) continue;
        archivedKeys.add(target);
        if (!reassignment?.retainedTasksDetached) {
          for (const { id } of reassignment?.retainedTasks ?? []) archivedTaskWorkspaces.set(id, original.entityId);
        }
        for (const id of reassignment?.removedTaskIds ?? []) archivedTaskWorkspaces.set(id, original.entityId);
      }
      const blockedNonTaskKeys = new Set(beforeLocal.pending
        .filter((operation) => operation.entity !== 'task' && beforeLocal.blockedOperationIds?.includes(operation.operationId))
        .map((operation) => key(operation.entity, operation.entityId)));
      const unresolvedConflictBases = new Map((beforeLocal.conflicts ?? [])
        .filter((conflict) => beforeLocal.pending.some((operation) => operation.operationId === conflict.operation.operationId))
        .filter(({ operation }) => !isWorkspaceRecoveryAccountOperation(beforeLocal, operation))
        .map((conflict) => [key(conflict.operation.entity, conflict.operation.entityId), conflict.operation.baseRevision]));
      const placementConflictBases = new Map(beforeLocal.pending.filter(isPlacementPeerConflict)
        .map((operation) => [key(operation.entity, operation.entityId), operation.baseRevision]));
      const visibleOperations = localOperations(localBase, next, localRevisions, now)
        .map((operation) => {
          const target = key(operation.entity, operation.entityId);
          const placementBase = placementConflictBases.get(target);
          const baseRevision = placementBase === undefined ? unresolvedConflictBases.get(target) : placementBase;
          if (baseRevision === undefined || (operation.kind === 'delete' && baseRevision === null)) return operation;
          const operationId = placementBase === undefined ? operation.operationId : placementPeerEditId(operation.operationId, true);
          return { ...operation, baseRevision, operationId } as SyncOperation;
        });
      const additions = visibleOperations
        .filter((operation) => {
          if (archivedKeys.has(key(operation.entity, operation.entityId)) || blockedNonTaskKeys.has(key(operation.entity, operation.entityId))) return false;
          const source = operation.entity === 'task' ? archivedTaskWorkspaces.get(operation.entityId) : undefined;
          if (operation.entity === 'task' && source !== undefined && (baseTasks.get(operation.entityId)?.workspace === source
            || (operation.kind === 'upsert' && operation.payload.workspace === source))) return false;
          return !isInvalidWireOperation(operation);
        });
      additions.forEach(rememberLocalOperation);
      const contains = (entity: SyncEntity, entityId: string): boolean => {
        const items = entity === 'task' ? next.tasks : entity === 'todo' ? next.todos : entity === 'reminder' ? next.reminders : next.workspaceEntries;
        return items.some((item) => item.id === entityId);
      };
      for (const [creationOperationId, { entity, entityId }] of localDeferredDeletes) {
        if (contains(entity, entityId)) localDeferredDeletes.delete(creationOperationId);
      }
      const deferredDeletes = [...(beforeLocal.deferredDeletes ?? [])];
      const retired = new Set(beforeLocal.expiredRecordResolutions?.flatMap(({ retiredOperationIds }) => retiredOperationIds));
      // An undo/reappearance cancels a create-before-ACK delete intent.  The
      // ACK path repeats this presence check before it can create a delete.
      for (let index = deferredDeletes.length - 1; index >= 0; index -= 1) {
        const deferred = deferredDeletes[index];
        if (!retired.has(deferred.creationOperationId) && contains(deferred.entity, deferred.entityId)) {
          deferredDeletes.splice(index, 1);
        }
      }
      beforeLocal.pending.filter((operation) => operation.kind === 'upsert' && operation.baseRevision === null && !contains(operation.entity, operation.entityId)).forEach((operation) => {
        const hasDelete = beforeLocal.pending.some((candidate) => candidate.kind === 'delete' && candidate.entity === operation.entity && candidate.entityId === operation.entityId);
        if (!hasDelete && !deferredDeletes.some((entry) => entry.entity === operation.entity && entry.entityId === operation.entityId)) {
          deferredDeletes.push({ entity: operation.entity, entityId: operation.entityId, creationOperationId: operation.operationId, occurredAt: options.now?.() ?? new Date().toISOString() });
          if (operation.entity === 'task' || operation.entity === 'todo') {
            localDeferredDeletes.set(operation.operationId, { entity: operation.entity, entityId: operation.entityId });
          }
        }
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
      if (!projectionReady && visible) publishedProjection = { ...visible, snapshot: next };
      if (additions.length === 0 && sameSyncValue(accumulatedSnapshot, beforeLocal.snapshot)
        && sameSyncValue(deferredDeletes, beforeLocal.deferredDeletes ?? [])) return;
      const candidate: SyncDurableState = { ...beforeLocal, snapshot: accumulatedSnapshot, pending: [...beforeLocal.pending, ...additions], deferredDeletes };
      const continuations = additions.flatMap((operation) => {
        if (operation.entity !== 'task' || !beforeLocal.workspaceRecoveryAccountEdits?.length) return [];
        const previous = pendingForTarget(beforeLocal, 'task', operation.entityId).at(-1);
        if (previous?.kind !== 'upsert' || previous.baseRevision !== operation.baseRevision) return [];
        const origin = beforeLocal.workspaceRecoveryAccountEdits.find(({ operationId }) => operationId === previous.operationId);
        return origin ? [{ ...origin, operationId: operation.operationId }] : [];
      });
      candidate.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(candidate,
        beforeLocal.workspaceRecoveryAccountEdits, continuations, workspaceAccountEditsDuringHold(candidate));
      durable = candidate;
      const active: SyncIdentity = identity;
      void save(active, candidate).then((saved) => {
        if (!saved || !activeFor(active)) return;
        trackBackedOffChanges();
        refreshRetryStatus();
        void run(pausedForStorage ? 'storage' : 'local');
      }).catch(() => {
        if (active.verified && activeFor(active) && durable === candidate) pauseForStorage(active);
      });
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getStatus: () => status,
    getDurableState: () => durable,
    getTaskOrder: order.getTaskOrder,
    moveTaskOrder: order.moveTaskOrder,
    chooseTaskOrder: order.chooseTaskOrder,
    restorePreviousTaskOrder: order.restorePreviousTaskOrder,
    retryTaskOrder: order.retryTaskOrder,
    getConfirmedTaskRevision(uid, taskId) {
      if (!current() || durable?.uid !== uid || persisted?.uid !== uid || durable.needsResync || persisted.needsResync) return undefined;
      if (!persisted.snapshot?.tasks.some((task) => task.id === taskId && task.status === 'active')
        || !durable.snapshot?.tasks.some((task) => task.id === taskId && task.status === 'active')) return undefined;
      // The snapshot includes optimistic edits. A positive revision alone
      // could be the tombstone preceding an unacknowledged restore.
      if (accountPending(durable).some((operation) => operation.entity === 'task' && operation.entityId === taskId)
        || accountPending(persisted).some((operation) => operation.entity === 'task' && operation.entityId === taskId)) return undefined;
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
        const source = receipt.cleanupDigests?.find((entry) => entry.operationId === acknowledgement.operationId
          && entry.entity === acknowledgement.entity && entry.entityId === acknowledgement.entityId);
        const entityId = source?.sourceEntityId ?? acknowledgement.entityId;
        const transferredValue = guestValue(snapshot, acknowledgement.entity, entityId);
        // A mismatch means the consent snapshot is not the original digest-bound one.
        if (transferredValue === null) return null;
        acknowledgements.push({ ...acknowledgement, entityId, transferredValue });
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
        const entityId = expected?.sourceEntityId ?? acknowledgement.entityId;
        const currentValue = expected && expected.entity === acknowledgement.entity && expected.entityId === acknowledgement.entityId
          ? guestValue(snapshot, acknowledgement.entity, entityId) : null;
        if (currentValue === null || !expected || await valueDigest(currentValue) !== expected.digest) continue;
        acknowledgements.push({ ...acknowledgement, entityId, transferredValue: currentValue });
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
    resolveConflict,
    async resolveExpiredTask({ operationId, uid, generation }) {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !activeFor(active) || !state || state.uid !== uid || state.generation !== generation || !projectionReady) {
        throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      }
      if (state.expiredTaskCopies?.some((entry) => entry.originalOperationId === operationId)) return;
      const actionable = accountPending(state);
      const original = actionable.find((operation) => operation.operationId === operationId);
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
      const replaced = new Set(actionable.filter(({ entity, entityId }) => entity === original.entity && entityId === original.entityId)
        .map(({ operationId }) => operationId));
      const next = {
        ...state,
        snapshot,
        pending: [...state.pending.filter(({ operationId }) => !replaced.has(operationId)), copy],
        blockedOperationIds: state.blockedOperationIds.filter((candidate) => candidate !== operationId),
        expiredTaskCopies: [...(state.expiredTaskCopies ?? []), { originalOperationId: operationId, originalOperation: archivedOriginal, copyOperationId: copy.operationId, copyTaskId }],
      };
      next.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(next, state.workspaceRecoveryAccountEdits);
      durable = next;
      if (!await saveOrPause(active, next)) {
        if (activeFor(active) && durable === next) durable = state;
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      }
      if (!durable?.expiredTaskCopies?.some((entry) => entry.originalOperationId === operationId && entry.copyOperationId === copy.operationId)) {
        throw Object.assign(new Error('STALE_EXPIRED_OPERATION'), { code: 'RESYNC_REQUIRED' });
      }
      if (!activeFor(active) || !durable) return;
      applyPublishedProjection(durable.snapshot ?? snapshot, durable);
      void run();
    },
    async resolveExpiredRecord({ operationId: sourceId, uid, generation, expectedPayload, destinationWorkspaceId, expectedLinkedTasks, expectedRetainedTasks }) {
      const active = identity;
      const state = durable;
      if (!active.verified || active.uid !== uid || active.generation !== generation || !activeFor(active) || !state) {
        throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      }
      if (state.expiredRecordResolutions?.some(({ original }) => original.operationId === sourceId)) return;
      const stale = () => Object.assign(new Error('STALE_EXPIRED_OPERATION'), { code: 'RESYNC_REQUIRED' });
      const operation = state.pending.find(({ operationId }) => operationId === sourceId);
      const choice = operation && expiredRecordChoice(state, operation);
      if (!projectionReady || activeTransfer || !state.snapshot || !operation || !choice || !sameSyncValue(choice.payload, expectedPayload)) throw stale();

      const original = expiredRecordOperation(operation, choice);
      const occurredAt = options.now?.() ?? new Date().toISOString();
      const retired = new Set(pendingForTarget(state, original.entity, original.entityId).map(({ operationId }) => operationId));
      const replacements: SyncUpsertOperation[] = [];
      const blocked = new Set(state.blockedOperationIds);
      const detached = new Set(state.detachedWorkspaceTaskOperationIds);
      let reassignment: WorkspaceReassignment | undefined;
      if (choice.entity === 'workspace') {
        if (!choice.linkedTasks.length || !destinationWorkspaceId || !choice.destinations.some(({ id }) => id === destinationWorkspaceId)
          || !sameLinkedTasks(choice.linkedTasks, expectedLinkedTasks)
          || (expectedRetainedTasks !== undefined && !sameLinkedTasks(choice.retainedTasks, expectedRetainedTasks))) throw stale();
        const chains = workspaceTaskChains(state, original.entityId);
        for (const { id, payload } of choice.linkedTasks) {
          const chain = chains.get(id);
          const basis = workspaceTaskBasis(state, id, original.entityId, chain);
          if (basis === undefined) throw stale();
          chain?.operations.forEach(({ operationId }) => retired.add(operationId));
          replacements.push({ operationId: operationId(), entity: 'task', kind: 'upsert', entityId: id, occurredAt, ...basis, payload: { ...payload, workspace: destinationWorkspaceId } });
        }
        const removed = new Set(choice.removedTaskIds);
        const retained = new Set(choice.retainedTasks.map(({ id }) => id));
        for (const id of new Set([...removed, ...retained])) {
          for (const operation of chains.get(id)?.operations ?? []) {
            if (operation.kind === 'upsert') retired.add(operation.operationId);
            else if (retained.has(id)) {
              blocked.add(operation.operationId);
              detached.add(operation.operationId);
            }
          }
        }
        reassignment = { destinationWorkspaceId, linkedTasks: choice.linkedTasks,
          ...(choice.retainedTasks.length ? {
            retainedTasks: choice.retainedTasks.map((task) => captureRetainedWorkspaceTask(state, task, chains.get(task.id))),
            retainedTasksDetached: true as const,
          } : {}),
          ...(choice.removedTaskIds.length ? { removedTaskIds: choice.removedTaskIds } : {}),
        };
      } else {
        if (destinationWorkspaceId !== undefined || expectedLinkedTasks !== undefined || expectedRetainedTasks !== undefined) throw stale();
        const entityId = requestId();
        const fields = { operationId: operationId(), entityId, kind: 'upsert' as const, baseRevision: null, occurredAt };
        if (choice.entity === 'todo') replacements.push({ ...fields, entity: choice.entity, payload: { ...choice.payload, id: entityId } });
        else {
          const reminder = choice.payload;
          const payload = {
            id: entityId, enabled: false, state: 'cancelled' as const,
            ...(reminder.taskId === undefined ? {} : { taskId: reminder.taskId }),
            ...(reminder.kind === 'legacy-marker' ? { kind: reminder.kind, markerId: reminder.markerId } : {
              kind: reminder.kind, schedule: reminder.schedule, ...(reminder.title === undefined ? {} : { title: reminder.title }),
            }),
          };
          replacements.push({ ...fields, entity: choice.entity, payload });
        }
      }
      if (replacements.some(isInvalidWireOperation)) throw stale();
      const receipt: ExpiredRecordResolution = {
        original, retiredOperationIds: [...retired], reassignment,
        replacements: replacements.map(({ operationId, entityId }) => ({ operationId, entityId })),
      };
      const snapshot = applyChanges(state.snapshot, [
        { entity: original.entity, entityId: original.entityId, deleted: true, revision: 0 },
        ...replacements.map((replacement) => liveChange(replacement, replacement.entityId, 0)),
        ...(reassignment?.retainedTasks ?? []).map(({ id }) => releaseRetainedWorkspaceTask(state, id)),
      ]);
      const next: SyncDurableState = {
        ...state, snapshot,
        pending: [...state.pending.filter(({ operationId }) => !retired.has(operationId)), ...replacements],
        blockedOperationIds: [...blocked].filter((id) => !retired.has(id)),
        historyExpiredOperationIds: state.historyExpiredOperationIds?.filter((id) => !retired.has(id)),
        resyncOperationIds: state.resyncOperationIds?.filter((id) => !retired.has(id)),
        conflicts: state.conflicts.filter(({ operation }) => !retired.has(operation.operationId) && !detached.has(operation.operationId)),
        expiredRecordResolutions: [...(state.expiredRecordResolutions ?? []), receipt],
        detachedWorkspaceTaskOperationIds: detached.size ? [...detached].filter((id) => !retired.has(id)) : undefined,
      };
      next.workspaceRecoveryAccountEdits = retainWorkspaceRecoveryAccountEdits(next,
        state.workspaceRecoveryAccountEdits, workspaceAccountEditsDuringHold(state));
      next.heldWorkspaceTaskRecords = retainWorkspaceTaskRecords(next, state.heldWorkspaceTaskRecords);
      durable = next;
      if (!await saveOrPause(active, next)) {
        if (activeFor(active) && durable === next) {
          durable = state;
          throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
        }
        if (!activeFor(active)) throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
      }
      if (!durable?.expiredRecordResolutions?.some((candidate) => sameSyncValue(candidate, receipt))) throw stale();
      replacements.forEach(rememberLocalOperation);
      if (durable.snapshot) applyPublishedProjection(durable.snapshot, durable);
      void run();
    },
    isIdentityRejected(candidate) {
      return candidate.verified && rejectedScope === runKey(candidate);
    },
    async retryStorage() {
      if (!identity.verified) {
        await retryRetainedUnsaved();
      } else if (pausedForStorage) {
        await run('storage');
      }
    },
    retry: async () => {
      if (!current() || !durable) {
        await retryRetainedUnsaved();
        return;
      }
      await run('explicit');
    },
    dispose() { disposed = true; resetSchedule(); listeners.clear(); order.reset(); },
  };
}
