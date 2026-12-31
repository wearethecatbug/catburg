'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hasCoherentSchedule, nextFutureOccurrence, type ReminderCommandResult, type ReminderSchedule, type ScheduledReminderRecord } from '@/domain/reminder.contract';
import { useSyncCoordinator, useSyncStatus } from '@/features/sync/provider';
import { useTasks } from '@/store/task.store';

const REMINDER_OPERATIONS = new Set([
  'create', 'update', 'cancel', 'task-done', 'task-delete', 'task-undo-delete', 'task-reopen',
]);
const CANCELLING_OPERATIONS = new Set(['cancel', 'task-done', 'task-delete']);
const RESTORING_OPERATIONS = new Set(['task-undo-delete', 'task-reopen']);
const REMOTE_STATES = new Set(['pending', 'active', 'cancelled', 'failed', 'already-delivered']);
const REMINDER_CADENCES = new Set(['once', 'daily', 'weekly', 'monthly', 'monthly-last-day', 'yearly']);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9:._-]{1,200}$/;
const RECORD_ID = /^[A-Za-z0-9:._-]{1,160}$/;
const INSTALLATION_SYNC_STORAGE_KEY = 'timetag-push-synced-reminders';
const LEGACY_RECONFIRMATION_KEY_PREFIX = 'reconfirm:';
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;
const FOCUS_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;
export const TIMELY_REMINDER_WINDOW_MS = 75_000;

type RemoteOperation = 'create' | 'update' | 'cancel' | 'task-done' | 'task-delete' | 'task-undo-delete' | 'task-reopen';

type RemoteCommand = {
  installationId: string;
  operation: RemoteOperation;
  reminderId: string;
  taskId?: string;
  taskRevision?: number;
  expectedVersion?: number;
  intentSequence?: number;
  scheduleId?: string;
  occurrenceId?: string;
  schedule?: ReminderSchedule;
};

type LegacyRenewalResult =
  | { kind: 'acknowledged'; reminder: ScheduledReminderRecord }
  | { kind: 'key-conflict' }
  | { kind: 'rejected' }
  | { kind: 'retryable' };

type LinkedReminderIntent = {
  key: string;
  taskId: string;
  taskRevision: number;
  intentSequence?: number;
  schedule?: ReminderSchedule;
  awaitingReceipt?: boolean;
  deliverySchedule?: ReminderSchedule;
  operation?: 'create';
};

export type PendingLinkedCreateOccurrence = {
  kind: 'create';
  key: string;
  taskId: string;
  taskRevision: number;
};

type RejectedLinkedCreate = {
  accountId: string;
  installationId: string;
  proof: PendingLinkedCreateOccurrence;
  intentSequence?: number;
  schedule: ReminderSchedule;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

const rejectedLinkedCreates = new Map<string, RejectedLinkedCreate>();

export type LegacyRenewalTarget = {
  key: string;
  scheduleId: string;
  previousVersion: number;
  taskRevision?: number;
};

type PendingLinkedOccurrence = PendingLinkedCreateOccurrence | { kind: 'activation' }
  | { kind: 'legacy-renewal'; target: LegacyRenewalTarget };

type SkippedLinkedCreateOccurrence = {
  proof: PendingLinkedCreateOccurrence;
  schedule: ReminderSchedule;
};

type SkippedLegacyRenewalOccurrence = {
  target: LegacyRenewalTarget & { taskRevision: number };
  schedule: ReminderSchedule;
};

type SyncedReminder = {
  id: string;
  confirmed: boolean;
  active: boolean;
  taskId?: string;
  taskRevision?: number;
  linkedIntent?: LinkedReminderIntent;
  legacyReconfirmationRejected?: true;
  schedule?: ReminderSchedule;
  scheduleId?: string;
  version?: number;
  occurrenceId?: string;
  intentSequence?: number;
};

type RetiredReminder = SyncedReminder & {
  retired: true;
  /** Whether the cancellation acknowledged a durable remote record. */
  remoteExists: boolean;
  /** The cancellation fence has been durably recorded but still needs dispatch. */
  pendingRetirement?: boolean;
  /** Keep an explicit lifecycle cancellation distinct from a manual disable across reload. */
  retirementOperation?: 'cancel' | 'task-done' | 'task-delete';
};

type StoredLedger = {
  reminders: Map<string, SyncedReminder>;
  retired: Map<string, RetiredReminder>;
  serialized?: string;
};

type InFlightReminder = {
  installationId: string;
  accountId: string;
  idempotencyKey: string;
};

type SentPreprojectionUpdate = {
  idempotencyKey: string;
  /**
   * A lifecycle cancellation whose N + 2 fence depends on this sent N + 1
   * update while account projection is unavailable.
   */
  dependentCancellationKey?: string;
  taskId?: string;
  scheduleId: string;
  version: number;
  intentSequence: number;
  schedule: ReminderSchedule;
};

export type RemoteReminderSyncState = {
  remotelyScheduledReminderIds: ReadonlySet<string>;
  pendingReminderKeys: ReadonlyMap<string, string>;
};

function isRemoteOperation(value: unknown): value is RemoteOperation {
  return typeof value === 'string' && REMINDER_OPERATIONS.has(value);
}

function scopedIdempotencyKey(installationId: string, localKey: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < localKey.length; index += 1) {
    hash ^= localKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `sync:${installationId}:${(hash >>> 0).toString(16)}`;
}

function commandFor(installationId: string, reminder: ScheduledReminderRecord): RemoteCommand | null {
  const operation = reminder.remote.pendingOperation;
  if (!isRemoteOperation(operation) || !RECORD_ID.test(reminder.id) || (reminder.taskId !== undefined && !RECORD_ID.test(reminder.taskId))) return null;
  return {
    installationId,
    operation,
    reminderId: reminder.id,
    // Cancel targets the stable reminder id; a restored copy may have been
    // reassigned locally, while lifecycle commands remain task-bound.
    ...(operation === 'cancel' || reminder.taskId === undefined ? {} : { taskId: reminder.taskId }),
    ...(reminder.remote.version === undefined ? {} : { expectedVersion: reminder.remote.version }),
    ...(reminder.remote.intentSequence === undefined ? {} : { intentSequence: reminder.remote.intentSequence }),
    ...(reminder.remote.scheduleId === undefined ? {} : { scheduleId: reminder.remote.scheduleId }),
    ...(reminder.remote.occurrenceId === undefined ? {} : { occurrenceId: reminder.remote.occurrenceId }),
    // The service owns no reminder copy. This deliberately excludes title and
    // local delivery receipts, while still supplying the schedule for create
    // and an edited schedule for update.
    ...((operation === 'create' || operation === 'update' || reminder.remote.scheduleId === undefined) ? { schedule: reminder.schedule } : {}),
  };
}

function isServerScheduledReminder(value: unknown): value is ScheduledReminderRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const remote = record.remote;
  const schedule = record.schedule;
  const scheduleRecord = schedule as Record<string, unknown> | null;
  const remoteRecord = remote as Record<string, unknown> | null;
  const optionalString = (item: unknown) => item === undefined || typeof item === 'string';
  const optionalInteger = (item: unknown) => item === undefined || (typeof item === 'number' && Number.isSafeInteger(item));
  return record.kind === 'scheduled' && typeof record.id === 'string' && typeof record.enabled === 'boolean'
    && (record.taskId === undefined || typeof record.taskId === 'string') && (record.deleted === undefined || typeof record.deleted === 'boolean')
    && !!scheduleRecord && REMINDER_CADENCES.has(scheduleRecord.cadence as string)
    && typeof scheduleRecord.localDate === 'string' && typeof scheduleRecord.localTime === 'string'
    && typeof scheduleRecord.timeZone === 'string' && typeof scheduleRecord.nextOccurrenceAt === 'string'
    && optionalString(scheduleRecord.anchorDate) && (scheduleRecord.missingDatePolicy === undefined || scheduleRecord.missingDatePolicy === 'skip' || scheduleRecord.missingDatePolicy === 'last-day')
    && !!remoteRecord && typeof remoteRecord.state === 'string' && REMOTE_STATES.has(remoteRecord.state)
    && optionalString(remoteRecord.scheduleId) && optionalInteger(remoteRecord.version) && optionalString(remoteRecord.occurrenceId)
    && optionalInteger(remoteRecord.intentSequence) && optionalString(remoteRecord.issuedAt);
}

function mergeServerReminder(local: ScheduledReminderRecord, server: ScheduledReminderRecord): ScheduledReminderRecord {
  const operation = local.remote.pendingOperation;
  const automatedCancellation = operation === 'task-done' || operation === 'task-delete';
  const deletionCancellation = operation === 'cancel' && local.deleted === true;
  return {
    ...local,
    // Task lifecycle cancellation is a temporary delivery suspension. The
    // server records it as disabled/deleted, but the local preference and
    // tombstone determine whether a later Reopen/Undo is eligible.
    ...(automatedCancellation
      ? {}
      : {
        enabled: server.enabled,
        // A user deletion is a local tombstone. The server acknowledges a
        // normal cancel as enabled:false and deleted:false, so do not turn a
        // confirmed deletion back into a disabled visible reminder.
        deleted: deletionCancellation ? true : server.deleted,
      }),
    // A restore may advance a recurrence; a cancellation must not replace the
    // local schedule or device-only delivery receipts with a server snapshot.
    ...(automatedCancellation ? {} : { schedule: server.schedule }),
    remote: {
      ...local.remote,
      state: server.remote.state,
      scheduleId: server.remote.scheduleId,
      version: server.remote.version,
      occurrenceId: server.remote.occurrenceId,
      intentSequence: server.remote.intentSequence,
      issuedAt: server.remote.issuedAt,
      pendingOperation: undefined,
      idempotencyKey: undefined,
    },
  };
}

function isRetryableCommandResponse(response: Response): boolean {
  return response.status >= 500 || response.status === 408 || response.status === 429;
}

function resultFrom(response: Response, body: unknown, local: ScheduledReminderRecord): ReminderCommandResult {
  if (response.status === 409 && body && typeof body === 'object' && 'current' in body) {
    const current = (body as { current: unknown }).current;
    if (!isServerScheduledReminder(current)) return { kind: 'rejected', code: 'remote-rejected' };
    return { kind: 'conflict', current: mergeServerReminder(local, current) };
  }
  if (response.ok && body && typeof body === 'object' && (body as { kind?: unknown }).kind === 'success') {
    const received = (body as { reminder?: unknown }).reminder;
    if (received === undefined) return { kind: 'success' };
    if (!isServerScheduledReminder(received)) return { kind: 'rejected', code: 'remote-rejected' };
    return { kind: 'success', reminder: mergeServerReminder(local, received) };
  }
  if (isRetryableCommandResponse(response)) return { kind: 'retryable', code: 'timeout' };
  return { kind: 'rejected', code: 'remote-rejected' };
}

function legacyRenewalResult(response: Response, body: unknown, command: RemoteCommand, schedule: ReminderSchedule): LegacyRenewalResult {
  if (response.status === 409 && body && typeof body === 'object'
    && 'error' in body && body.error === 'idempotency-key-reused') return { kind: 'key-conflict' };
  if (!response.ok) return { kind: isRetryableCommandResponse(response) ? 'retryable' : 'rejected' };
  const received = body && typeof body === 'object' && 'kind' in body && body.kind === 'success' && 'reminder' in body
    ? body.reminder : undefined;
  // A success status alone cannot settle this pin. The command may have
  // committed, so replay its exact receipt when the body cannot prove the result.
  if (!isServerScheduledReminder(received) || received.id !== command.reminderId || received.taskId !== command.taskId
    || received.remote.scheduleId !== command.scheduleId || received.remote.version !== (command.expectedVersion ?? 0) + 1
    || received.remote.intentSequence !== command.intentSequence || !hasCoherentSchedule(received.schedule)
    || received.remote.occurrenceId !== `${command.scheduleId}:${received.schedule.nextOccurrenceAt}`
    || !sameSchedule(nextFutureOccurrence(schedule, new Date(Date.parse(received.schedule.nextOccurrenceAt) - 1).toISOString()) ?? undefined, received.schedule)) {
    return { kind: 'retryable' };
  }
  if (received.remote.state === 'active' && received.enabled && !received.deleted) return { kind: 'acknowledged', reminder: received };
  if (received.remote.state === 'cancelled' && !received.enabled) return { kind: 'rejected' };
  return { kind: 'retryable' };
}

function isInvalidScheduleRejection(response: Response, body: unknown): boolean {
  return response.status === 422 && body !== null && typeof body === 'object'
    && 'kind' in body && body.kind === 'rejected' && 'code' in body && body.code === 'invalid-schedule';
}

function cancellationWithoutRemote(local: ScheduledReminderRecord): ReminderCommandResult {
  return {
    kind: 'success',
    reminder: {
      ...local,
      remote: {
        ...local.remote,
        state: 'cancelled',
        pendingOperation: undefined,
        idempotencyKey: undefined,
        // A no-remote cancellation has no server revision. This only gives the
        // local receipt a monotonic acknowledgement so it cannot be replayed.
        version: (local.remote.version ?? 0) + 1,
      },
    },
  };
}

function restoreAsCreate(local: ScheduledReminderRecord): ScheduledReminderRecord {
  const sequence = (local.remote.intentSequence ?? 0) + 1;
  return {
    ...local,
    remote: {
      ...local.remote,
      state: 'pending',
      pendingOperation: 'create',
      scheduleId: undefined,
      version: undefined,
      occurrenceId: undefined,
      intentSequence: sequence,
      idempotencyKey: `create:${local.id}:${sequence}`,
      issuedAt: new Date().toISOString(),
    },
  };
}

function syncedReminder(record: ScheduledReminderRecord, confirmed = true): SyncedReminder {
  return {
    id: record.id,
    confirmed,
    active: record.remote.state === 'active',
    ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
    schedule: { ...record.schedule },
    ...(record.remote.scheduleId === undefined ? {} : { scheduleId: record.remote.scheduleId }),
    ...(record.remote.version === undefined ? {} : { version: record.remote.version }),
    ...(record.remote.occurrenceId === undefined ? {} : { occurrenceId: record.remote.occurrenceId }),
    ...(record.remote.intentSequence === undefined ? {} : { intentSequence: record.remote.intentSequence }),
  };
}

function isStoredSchedule(schedule: unknown): boolean {
  const scheduleRecord = schedule as Record<string, unknown> | null;
  return schedule === undefined || (!!scheduleRecord && typeof schedule === 'object' && !Array.isArray(schedule)
    && REMINDER_CADENCES.has(scheduleRecord.cadence as string)
    && typeof scheduleRecord.localDate === 'string' && typeof scheduleRecord.localTime === 'string'
    && typeof scheduleRecord.timeZone === 'string' && typeof scheduleRecord.nextOccurrenceAt === 'string'
    && (scheduleRecord.anchorDate === undefined || typeof scheduleRecord.anchorDate === 'string')
    && (scheduleRecord.missingDatePolicy === undefined || scheduleRecord.missingDatePolicy === 'skip' || scheduleRecord.missingDatePolicy === 'last-day'));
}

function isPositiveRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isLinkedReminderIntent(value: unknown): value is LinkedReminderIntent {
  if (!value || typeof value !== 'object') return false;
  const intent = value as Record<string, unknown>;
  return typeof intent.key === 'string' && IDEMPOTENCY_KEY.test(intent.key)
    && typeof intent.taskId === 'string' && RECORD_ID.test(intent.taskId)
    && (intent.intentSequence === undefined || isPositiveRevision(intent.intentSequence))
    && (intent.awaitingReceipt === undefined || typeof intent.awaitingReceipt === 'boolean')
    && (intent.operation === undefined || intent.operation === 'create')
    && isPositiveRevision(intent.taskRevision) && isStoredSchedule(intent.schedule) && isStoredSchedule(intent.deliverySchedule);
}

function isSyncedReminder(value: unknown): value is SyncedReminder {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  const optionalString = (item: unknown) => item === undefined || typeof item === 'string';
  const optionalInteger = (item: unknown) => item === undefined || (typeof item === 'number' && Number.isSafeInteger(item));
  return typeof candidate.id === 'string' && typeof candidate.confirmed === 'boolean' && typeof candidate.active === 'boolean' && optionalString(candidate.taskId)
    && (candidate.taskRevision === undefined || isPositiveRevision(candidate.taskRevision))
    && (candidate.linkedIntent === undefined || isLinkedReminderIntent(candidate.linkedIntent))
    && (candidate.legacyReconfirmationRejected === undefined || candidate.legacyReconfirmationRejected === true)
    && isStoredSchedule(candidate.schedule) && optionalString(candidate.scheduleId) && optionalInteger(candidate.version)
    && optionalString(candidate.occurrenceId) && optionalInteger(candidate.intentSequence);
}

function isRetiredReminder(value: unknown): value is RetiredReminder {
  if (!isSyncedReminder(value)
    || (value as Record<string, unknown>).retired !== true
    || typeof (value as Record<string, unknown>).remoteExists !== 'boolean'
    || ((value as Record<string, unknown>).pendingRetirement !== undefined && typeof (value as Record<string, unknown>).pendingRetirement !== 'boolean')) return false;
  const record = value as Record<string, unknown>;
  const operation = record.retirementOperation;
  return operation === undefined || operation === 'cancel' || (
    (operation === 'task-done' || operation === 'task-delete')
      && typeof record.taskId === 'string'
      && typeof record.scheduleId === 'string'
      && Number.isSafeInteger(record.version)
      && (record.version as number) >= 0
      && Number.isSafeInteger(record.intentSequence)
      && (record.intentSequence as number) > 0
  );
}

function readSyncedReminders(installationId: string, accountId: string): StoredLedger {
  try {
    const serialized = window.localStorage.getItem(INSTALLATION_SYNC_STORAGE_KEY);
    if (serialized === null) return { reminders: new Map(), retired: new Map() };
    const parsed = JSON.parse(serialized) as { installationId?: unknown; accountId?: unknown; reminders?: unknown; retired?: unknown } | null;
    if (parsed?.installationId !== installationId || parsed.accountId !== accountId || !Array.isArray(parsed.reminders)) return { reminders: new Map(), retired: new Map() };
    const reminders: unknown[] = parsed.reminders.map((value) => {
      const reminder = value as Record<string, unknown>;
      // Earlier ledgers had no acknowledgement/active-state markers. Their
      // versioned identity may still be reconciled, but never suppresses local
      // delivery until a positive active acknowledgement is observed.
      if (typeof reminder?.scheduleId === 'string' && typeof reminder.version === 'number') {
        return {
          ...reminder,
          ...(reminder.confirmed === undefined ? { confirmed: true } : {}),
          ...(reminder.active === undefined ? { active: false } : {}),
        };
      }
      return reminder;
    });
    if (!reminders.every(isSyncedReminder)) return { reminders: new Map(), retired: new Map() };
    const syncedReminders = reminders as SyncedReminder[];
    const retired = parsed.retired === undefined ? [] : parsed.retired;
    if (!Array.isArray(retired) || !retired.every(isRetiredReminder)) return { reminders: new Map(), retired: new Map() };
    return {
      reminders: new Map(syncedReminders.map((reminder) => [reminder.id, reminder])),
      retired: new Map((retired as RetiredReminder[]).map((reminder) => [reminder.id, reminder])),
      serialized,
    };
  } catch { return { reminders: new Map(), retired: new Map() }; }
}

function writeSyncedReminders(installationId: string, accountId: string, reminders: ReadonlyMap<string, SyncedReminder>, retired: ReadonlyMap<string, RetiredReminder>): string | undefined {
  try {
    const serialized = JSON.stringify({ installationId, accountId, reminders: [...reminders.values()], retired: [...retired.values()] });
    window.localStorage.setItem(INSTALLATION_SYNC_STORAGE_KEY, serialized);
    return serialized;
  } catch { return undefined; }
}

function reuseUnchangedReceipts<T extends SyncedReminder>(incoming: Map<string, T>, previous: ReadonlyMap<string, T>): Map<string, T> {
  for (const [id, receipt] of incoming) {
    const prior = previous.get(id);
    if (prior && JSON.stringify(prior) === JSON.stringify(receipt)) incoming.set(id, prior);
  }
  return incoming;
}

function confirmedReminderIds(reminders: ReadonlyMap<string, SyncedReminder>): ReadonlySet<string> {
  return new Set([...reminders.values()].filter((reminder) => reminder.confirmed && reminder.active
    && (reminder.taskId === undefined || reminder.taskRevision !== undefined)).map((reminder) => reminder.id));
}

function retirementKey(reminder: SyncedReminder): string {
  return `${reminder.id}:${reminder.intentSequence ?? 'current'}:${reminder.version ?? 'versionless'}:${reminder.scheduleId ?? 'scheduleless'}`;
}

function sameSchedule(left: ReminderSchedule | undefined, right: ReminderSchedule): boolean {
  return left !== undefined && left.cadence === right.cadence && left.localDate === right.localDate
    && left.localTime === right.localTime && left.timeZone === right.timeZone
    && left.anchorDate === right.anchorDate && left.missingDatePolicy === right.missingDatePolicy
    && left.nextOccurrenceAt === right.nextOccurrenceAt;
}

function isActivePortableProjection(reminder: ScheduledReminderRecord): boolean {
  return reminder.enabled && !reminder.deleted && reminder.remote.state === 'active'
    && reminder.remote.pendingOperation === undefined && reminder.remote.idempotencyKey === undefined
    && reminder.remote.scheduleId === undefined && reminder.remote.version === undefined
    && reminder.remote.occurrenceId === undefined && reminder.remote.intentSequence === undefined;
}

function isSameLinkedIntentKey(originalKey: string, candidateKey: string): boolean {
  return candidateKey === originalKey || candidateKey.startsWith(`${originalKey}:rebase:`);
}

function projectedLinkedCreate(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord): LinkedReminderIntent | undefined {
  const sent = known?.linkedIntent;
  if (!known || !sent?.schedule || sent.operation !== 'create'
    || sent.taskId !== reminder.taskId || known.taskId !== reminder.taskId || sent.intentSequence !== known.intentSequence
    || !isActivePortableProjection(reminder) || !sameSchedule(sent.schedule, reminder.schedule)) return;
  return sent;
}

function projectedPendingLinkedCreate(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord): LinkedReminderIntent | undefined {
  if (known?.confirmed !== false || isRetiredReminder(known) || known.scheduleId !== undefined
    || known.version !== undefined) return;
  const sent = projectedLinkedCreate(known, reminder);
  if (sent?.awaitingReceipt === true) return sent;
}

function isAcknowledgedLinkedCreate(known: SyncedReminder, sent: LinkedReminderIntent): boolean {
  const schedule = known.schedule;
  // A fresh Create after task restoration can advance an existing row's version.
  // Its exact intent sequence identifies the receipt across a portable projection.
  if (!schedule || !sent.schedule || !known.active || !hasReconciliationIdentity(known)
    || known.intentSequence !== sent.intentSequence || known.taskRevision !== sent.taskRevision || sent.awaitingReceipt !== false) return false;
  if (sameSchedule(sent.schedule, schedule)) return true;
  if (sent.schedule.cadence === 'once') return false;
  const at = Date.parse(schedule.nextOccurrenceAt);
  if (!Number.isFinite(at) || at <= Date.parse(sent.schedule.nextOccurrenceAt)) return false;
  const occurrence = nextFutureOccurrence(sent.schedule, new Date(at - 1).toISOString());
  return occurrence !== null && sameSchedule(occurrence, schedule);
}

function withNewerCreateFiring(reminder: ScheduledReminderRecord, previous: ScheduledReminderRecord | undefined, sent: LinkedReminderIntent, known: SyncedReminder): ScheduledReminderRecord {
  if (!previous || !sent.schedule || previous.taskId !== sent.taskId || !previous.enabled || previous.deleted) return reminder;
  const previousCreate = previous.remote.state === 'pending' && previous.remote.pendingOperation === 'create'
    && previous.remote.idempotencyKey === sent.key && sameSchedule(sent.schedule, previous.schedule);
  const previousAck = previous.remote.state === 'active' && previous.remote.pendingOperation === undefined
    && previous.remote.scheduleId === known.scheduleId && previous.remote.version === known.version
    && hasReconciliationIdentity(known) && sameSchedule(known.schedule, previous.schedule);
  if (!previousCreate && !previousAck) return reminder;
  const at = Date.parse(previous.lastFiredAt ?? '');
  const incomingAt = Date.parse(reminder.lastFiredAt ?? '');
  if (previous.lastFiredAt === undefined || !Number.isFinite(at) || at < Date.parse(sent.schedule.nextOccurrenceAt)
    || (Number.isFinite(incomingAt) && incomingAt >= at)
    || previous.lastFiredOccurrenceId !== `reminder:${reminder.id}:${previous.lastFiredAt}`
    || nextFutureOccurrence(sent.schedule, new Date(at - 1).toISOString())?.nextOccurrenceAt !== previous.lastFiredAt) return reminder;
  return { ...reminder, lastFiredAt: previous.lastFiredAt, lastFiredOccurrenceId: previous.lastFiredOccurrenceId };
}

function rejectedCreateKey(installationId: string, accountId: string, reminderId: string): string {
  return JSON.stringify([installationId, accountId, reminderId]);
}

function rememberRejectedLinkedCreate(installationId: string, accountId: string, reminder: ScheduledReminderRecord, sent: LinkedReminderIntent): void {
  const schedule = sent.schedule;
  if (sent.operation !== 'create' || schedule?.cadence !== 'once' || !sameSchedule(schedule, reminder.schedule)
    || !hasCoherentSchedule(schedule)) return;
  const dueAt = Date.parse(schedule.nextOccurrenceAt);
  const now = Date.now();
  if (Math.abs(dueAt - now) > TIMELY_REMINDER_WINDOW_MS) return;
  const expiresAt = dueAt + TIMELY_REMINDER_WINDOW_MS;
  const lookup = rejectedCreateKey(installationId, accountId, reminder.id);
  const previous = rejectedLinkedCreates.get(lookup);
  if (previous) clearTimeout(previous.timer);
  // The browser clock can be just behind the server at rejection. Keep this
  // exact send until its observation window closes, outside the remote ledger.
  const timer = setTimeout(() => rejectedLinkedCreates.delete(lookup), expiresAt - now + 1);
  rejectedLinkedCreates.set(lookup, {
    accountId, installationId, intentSequence: sent.intentSequence, schedule, expiresAt, timer,
    proof: { kind: 'create', key: sent.key, taskId: sent.taskId, taskRevision: sent.taskRevision },
  });
}

export function getRejectedLinkedCreateProof(installationId: string, accountId: string, reminder: ScheduledReminderRecord): PendingLinkedCreateOccurrence | undefined {
  if (!reminder.enabled || reminder.deleted || reminder.remote.state !== 'failed' || reminder.remote.pendingOperation !== undefined
    || reminder.remote.scheduleId !== undefined || reminder.remote.version !== undefined) return;
  const receipt = rejectedLinkedCreates.get(rejectedCreateKey(installationId, accountId, reminder.id));
  if (receipt && Date.now() <= receipt.expiresAt && reminder.remote.idempotencyKey === receipt.proof.key
    && reminder.taskId === receipt.proof.taskId && reminder.remote.intentSequence === receipt.intentSequence
    && sameSchedule(receipt.schedule, reminder.schedule)) return receipt.proof;
}

/** A sent activation owns this occurrence until the fallback arbiter says otherwise. */
export function getPendingLinkedOccurrence(installationId: string, accountId: string, reminder: ScheduledReminderRecord, occurredAt: string): PendingLinkedOccurrence | undefined {
  if (reminder.taskId === undefined || !reminder.enabled || reminder.deleted) return;
  const ledger = readSyncedReminders(installationId, accountId);
  const known = ledger.reminders.get(reminder.id) ?? ledger.retired.get(reminder.id);
  const sent = known?.linkedIntent;
  // The old target can still own a due or started occurrence, including while
  // task proof is unavailable and after a renewal has been refused.
  const legacy = matchingUnpinnedLegacyRenewal(known, reminder) !== undefined || matchedLegacyReconfirmation(known, reminder) !== undefined;
  if (!legacy && (!sent || sent.taskId !== reminder.taskId || sent.awaitingReceipt === false || isLegacyReconfirmationKey(sent.key))) return;
  const matchesPendingIntent = sent !== undefined && reminder.remote.state === 'pending' && reminder.remote.idempotencyKey === sent.key
    && !CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '');
  // Restored account projections strip the private command identity. Only
  // rejoin a send to its exact task and schedule.
  const matchesRestoredIntent = sent !== undefined && reminder.remote.state === 'active' && reminder.remote.scheduleId === undefined
    && (sent.awaitingReceipt === true || known?.confirmed === false)
    && sameSchedule(sent.schedule ?? known?.schedule, reminder.schedule);
  if (!legacy && !matchesPendingIntent && !matchesRestoredIntent) return;
  const schedule = legacy ? known?.schedule : sent?.schedule ?? sent?.deliverySchedule;
  const at = Date.parse(occurredAt);
  if (!schedule || !Number.isFinite(at) || at < Date.parse(schedule.nextOccurrenceAt)
    || nextFutureOccurrence(schedule, new Date(at - 1).toISOString())?.nextOccurrenceAt !== occurredAt) return;
  if (legacy && known && hasReconciliationIdentity(known) && schedule.nextOccurrenceAt === occurredAt) {
    return { kind: 'legacy-renewal', target: {
      key: sent?.key ?? legacyRenewalKey(reminder.id, (known.intentSequence ?? 0) + 1),
      scheduleId: known.scheduleId,
      previousVersion: known.version,
      taskRevision: sent?.taskRevision,
    } };
  }
  if (!legacy && sent && ((matchesPendingIntent && reminder.remote.pendingOperation === 'create')
    || (matchesRestoredIntent && projectedPendingLinkedCreate(known, reminder) === sent))) {
    return { kind: 'create', key: sent.key, taskId: sent.taskId, taskRevision: sent.taskRevision };
  }
  return { kind: 'activation' };
}

/** Finds the timely occurrence immediately before the recurrence acknowledged by this Create. */
export function getSkippedLinkedCreateOccurrence(
  installationId: string,
  accountId: string,
  reminder: ScheduledReminderRecord,
  notBefore: number,
  expected?: PendingLinkedCreateOccurrence,
): SkippedLinkedCreateOccurrence | undefined {
  if (reminder.taskId === undefined || !reminder.enabled || reminder.deleted
    || reminder.remote.state !== 'active' || reminder.remote.pendingOperation !== undefined) return;
  const known = readSyncedReminders(installationId, accountId).reminders.get(reminder.id);
  const sent = known?.linkedIntent;
  if (!known || !known.active || !known.schedule || !hasReconciliationIdentity(known)
    || known.taskId !== reminder.taskId
    || !sent?.schedule || sent.schedule.cadence === 'once' || sent.awaitingReceipt !== false || sent.taskId !== reminder.taskId
    || sent.taskRevision !== known.taskRevision || sent.intentSequence !== known.intentSequence) return;
  const attached = known.scheduleId === reminder.remote.scheduleId && known.version === reminder.remote.version
    && known.intentSequence === reminder.remote.intentSequence && sameSchedule(known.schedule, reminder.schedule);
  if (!attached && (projectedLinkedCreate(known, reminder) !== sent || !isAcknowledgedLinkedCreate(known, sent))) return;
  if (expected === undefined ? sent.operation !== 'create'
    : expected.key !== sent.key || expected.taskId !== sent.taskId || expected.taskRevision !== sent.taskRevision) return;
  const lowerBound = Math.max(notBefore, Date.parse(sent.schedule.nextOccurrenceAt));
  if (!Number.isFinite(lowerBound)) return;
  // A delayed Create can skip multiple occurrences. Include the freshness boundary,
  // and require the recovered occurrence to immediately precede the acknowledged one.
  const skipped = nextFutureOccurrence(sent.schedule, new Date(lowerBound - 1).toISOString());
  if (skipped === null) return;
  const next = nextFutureOccurrence(skipped, skipped.nextOccurrenceAt);
  if (next === null || !sameSchedule(next, known.schedule)) return;
  return {
    schedule: skipped,
    proof: { kind: 'create', key: sent.key, taskId: sent.taskId, taskRevision: sent.taskRevision },
  };
}

function hasReconciliationIdentity(reminder: SyncedReminder): reminder is SyncedReminder & Required<Pick<SyncedReminder, 'scheduleId' | 'version'>> {
  return reminder.confirmed && reminder.scheduleId !== undefined && reminder.version !== undefined;
}

/** The acknowledged renewal and this device's previous cursor identify an exact fallback candidate. */
export function getSkippedLegacyRenewalOccurrence(
  installationId: string,
  accountId: string,
  reminder: ScheduledReminderRecord,
  notBefore: number,
  expected?: LegacyRenewalTarget,
): SkippedLegacyRenewalOccurrence | undefined {
  if (reminder.taskId === undefined || !reminder.enabled || reminder.deleted || !Number.isFinite(notBefore)) return;
  const ledger = readSyncedReminders(installationId, accountId);
  const known = ledger.reminders.get(reminder.id);
  const sent = known?.linkedIntent;
  const schedule = sent?.deliverySchedule;
  if (!known?.active || !hasReconciliationIdentity(known) || ledger.retired.has(reminder.id) || !known.schedule
    || !sent || sent.awaitingReceipt !== false || sent.schedule !== undefined || sent.operation !== undefined
    || known.taskId !== reminder.taskId || sent.taskId !== reminder.taskId || sent.taskRevision !== known.taskRevision
    || !isPositiveRevision(sent.intentSequence) || sent.intentSequence !== known.intentSequence
    || sent.key !== legacyRenewalKey(reminder.id, sent.intentSequence)
    || known.version < 1 || !schedule || schedule.cadence === 'once' || !(Date.parse(schedule.nextOccurrenceAt) >= notBefore)
    || !hasCoherentSchedule(schedule)
    || !sameSchedule(nextFutureOccurrence(schedule, schedule.nextOccurrenceAt) ?? undefined, known.schedule)) return;
  const target = { key: sent.key, scheduleId: known.scheduleId, previousVersion: known.version - 1, taskRevision: sent.taskRevision };
  if (expected && (expected.key !== target.key || expected.scheduleId !== target.scheduleId
    || expected.previousVersion !== target.previousVersion)) return;
  const remote = reminder.remote;
  const portable = isActivePortableProjection(reminder);
  const attached = remote.state === 'active' && remote.pendingOperation === undefined
    && remote.scheduleId === known.scheduleId && remote.version === known.version && remote.intentSequence === known.intentSequence
    && remote.occurrenceId === known.occurrenceId;
  const reflectsAcknowledgement = (attached || portable) && sameSchedule(known.schedule, reminder.schedule);
  // A grant can resolve after the ledger is committed but before React renders the ACK.
  const stillRenderingSend = expected !== undefined && sameSchedule(schedule, reminder.schedule)
    && (portable || (remote.state === 'pending' && remote.pendingOperation === 'task-reopen'
      && remote.idempotencyKey === target.key && remote.scheduleId === target.scheduleId
      && remote.version === target.previousVersion && remote.intentSequence === known.intentSequence));
  if (reflectsAcknowledgement || stillRenderingSend) return { target, schedule };
}

function isPendingLegacyReconfirmation(reminder: ScheduledReminderRecord): boolean {
  return reminder.remote.state === 'pending' && isLegacyReconfirmationKey(reminder.remote.idempotencyKey);
}

function isLegacyReconfirmationKey(key: string | undefined): boolean {
  return key?.startsWith(LEGACY_RECONFIRMATION_KEY_PREFIX) === true;
}

function legacyRenewalKey(reminderId: string, sequence: number): string {
  return `${LEGACY_RECONFIRMATION_KEY_PREFIX}${reminderId}:${sequence}`;
}

function legacyTarget(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord) {
  if (known && hasReconciliationIdentity(known) && !isRetiredReminder(known) && known.taskRevision === undefined
    && known.taskId !== undefined && known.taskId === reminder.taskId && reminder.enabled && !reminder.deleted
    && sameSchedule(known.schedule, reminder.schedule)) return known;
}

function matchingUnpinnedLegacyRenewal(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord) {
  const target = legacyTarget(known, reminder);
  if (!target?.active || target.linkedIntent !== undefined) return;
  const { scheduleId, version, occurrenceId, state, pendingOperation, idempotencyKey, intentSequence } = reminder.remote;
  const sequence = (target.intentSequence ?? 0) + 1;
  if (isActivePortableProjection(reminder)) return target;
  if (scheduleId !== target.scheduleId || version !== target.version || occurrenceId !== target.occurrenceId) return;
  if (state === 'active' && pendingOperation === undefined && idempotencyKey === undefined && (intentSequence ?? 0) < sequence) return target;
  if (state === 'pending' && (pendingOperation === 'task-reopen' || pendingOperation === 'update') && intentSequence === sequence
    && idempotencyKey === legacyRenewalKey(reminder.id, sequence)) return target;
}

function matchedLegacyReconfirmation(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord): LinkedReminderIntent | undefined {
  const target = legacyTarget(known, reminder);
  const sent = target?.linkedIntent;
  if (!target || !sent || !isLegacyReconfirmationKey(sent.key) || !isPositiveRevision(sent.intentSequence)
    || sent.schedule !== undefined || (sent.awaitingReceipt !== true && !target.legacyReconfirmationRejected)
    || sent.taskId !== reminder.taskId) return;
  if (isActivePortableProjection(reminder)) return sent;
  const { scheduleId, version, occurrenceId, intentSequence, pendingOperation, state, idempotencyKey } = reminder.remote;
  if (scheduleId !== target.scheduleId || version !== target.version || occurrenceId !== target.occurrenceId) return;
  if (state === 'pending' && (pendingOperation === 'task-reopen' || pendingOperation === 'update')
    && idempotencyKey === sent.key && intentSequence === sent.intentSequence) return sent;
  if (state === 'active' && pendingOperation === undefined && idempotencyKey === undefined
    && (intentSequence ?? 0) <= sent.intentSequence) return sent;
}

function pendingLegacyReconfirmation(
  reminder: ScheduledReminderRecord,
  known: SyncedReminder,
  operation: 'update' | 'task-reopen',
  key: string,
  sequence: number,
): ScheduledReminderRecord {
  return {
    ...reminder,
    remote: {
      ...reminder.remote,
      state: 'pending',
      pendingOperation: operation,
      idempotencyKey: key,
      scheduleId: known.scheduleId,
      version: known.version,
      occurrenceId: known.occurrenceId,
      intentSequence: sequence,
      issuedAt: reminder.remote.issuedAt ?? new Date().toISOString(),
    },
  };
}

function hasFutureLegacyOccurrence(reminder: ScheduledReminderRecord): boolean {
  if (!hasCoherentSchedule(reminder.schedule)) return false;
  const future = nextFutureOccurrence(reminder.schedule, new Date().toISOString());
  return future !== null && future.nextOccurrenceAt > (reminder.lastFiredAt ?? '');
}

function rejectLegacyReconfirmation(known: SyncedReminder, sent: LinkedReminderIntent): SyncedReminder {
  return {
    ...known,
    active: false,
    legacyReconfirmationRejected: true,
    intentSequence: Math.max(known.intentSequence ?? 0, sent.intentSequence ?? 0),
    linkedIntent: { ...sent, awaitingReceipt: false },
  };
}

function acknowledgedLegacyRenewal(known: SyncedReminder | undefined, reminder: ScheduledReminderRecord): ScheduledReminderRecord | undefined {
  const intent = known?.linkedIntent;
  if (!known?.confirmed || !known.active || !hasReconciliationIdentity(known) || !known.schedule || !hasCoherentSchedule(known.schedule)
    || known.taskRevision === undefined || known.taskId !== reminder.taskId
    || !intent || !isLegacyReconfirmationKey(intent.key) || intent.awaitingReceipt !== false
    || intent.taskId !== known.taskId || intent.taskRevision !== known.taskRevision
    || intent.intentSequence !== known.intentSequence || intent.schedule !== undefined
    || !reminder.enabled || reminder.deleted) return;
  const { remote } = reminder;
  const matchesPending = isPendingLegacyReconfirmation(reminder) && remote.idempotencyKey === intent.key
    && remote.intentSequence === intent.intentSequence && remote.scheduleId === known.scheduleId
    && remote.version === known.version - 1;
  const matchesPortable = isActivePortableProjection(reminder) && !sameSchedule(known.schedule, reminder.schedule);
  if ((!matchesPending && !matchesPortable) || known.schedule.nextOccurrenceAt < reminder.schedule.nextOccurrenceAt
    || !sameSchedule(nextFutureOccurrence(reminder.schedule, new Date(Date.parse(known.schedule.nextOccurrenceAt) - 1).toISOString()) ?? undefined, known.schedule)) return;
  return {
    ...reminder,
    schedule: known.schedule,
    remote: {
      ...remote,
      state: 'active',
      scheduleId: known.scheduleId,
      version: known.version,
      occurrenceId: known.occurrenceId,
      intentSequence: known.intentSequence,
      pendingOperation: undefined,
      idempotencyKey: undefined,
    },
  };
}

function isExplicitRetainedCancellation(known: SyncedReminder, retained: ScheduledReminderRecord | null): boolean {
  if (!retained || !known.active || !hasReconciliationIdentity(known)) return false;
  const operation = retained.remote.pendingOperation;
  if (operation !== 'cancel' && operation !== 'task-done' && operation !== 'task-delete') return false;
  if (retained.remote.state !== 'pending' || !retained.remote.idempotencyKey) return false;
  if (retained.taskId !== known.taskId || retained.remote.scheduleId !== known.scheduleId || retained.remote.version !== known.version) return false;
  if (retained.remote.intentSequence !== (known.intentSequence ?? 0) + 1) return false;
  return sameSchedule(known.schedule, retained.schedule);
}

function isExactLifecycleCancellation(known: SyncedReminder | undefined, command: RemoteCommand, reminder: ScheduledReminderRecord): boolean {
  return (command.operation === 'task-done' || command.operation === 'task-delete')
    && known?.active === true
    && hasReconciliationIdentity(known)
    && known.taskId !== undefined
    && reminder.remote.state === 'pending'
    && reminder.remote.pendingOperation === command.operation
    && reminder.taskId === known.taskId
    && reminder.remote.scheduleId === known.scheduleId
    && reminder.remote.version === known.version
    && reminder.remote.intentSequence === (known.intentSequence ?? 0) + 1
    && sameSchedule(known.schedule, reminder.schedule);
}

function isProvenUpdateThenLifecycleCancellation(known: SyncedReminder | undefined, sentUpdate: SentPreprojectionUpdate | undefined, command: RemoteCommand, reminder: ScheduledReminderRecord): boolean {
  return (command.operation === 'task-done' || command.operation === 'task-delete')
    && known?.active === true
    && hasReconciliationIdentity(known)
    && known.taskId !== undefined
    && sentUpdate?.taskId === known.taskId
    && sentUpdate.scheduleId === known.scheduleId
    && sentUpdate.version === known.version
    && sentUpdate.intentSequence === (known.intentSequence ?? 0) + 1
    && reminder.remote.state === 'pending'
    && reminder.remote.pendingOperation === command.operation
    && reminder.taskId === known.taskId
    && reminder.remote.scheduleId === known.scheduleId
    && reminder.remote.version === known.version
    && reminder.remote.intentSequence === sentUpdate.intentSequence + 1
    && sameSchedule(sentUpdate.schedule, reminder.schedule);
}

function isExactLifecycleCancellationConflict(reminder: ScheduledReminderRecord, current: ScheduledReminderRecord): boolean {
  const currentSequence = current.remote.intentSequence;
  return current.id === reminder.id
    && reminder.remote.state === 'pending'
    && (reminder.remote.pendingOperation === 'task-done' || reminder.remote.pendingOperation === 'task-delete')
    && reminder.taskId !== undefined
    && reminder.remote.scheduleId !== undefined
    && current.remote.state === 'active'
    && current.taskId === reminder.taskId
    && current.remote.scheduleId === reminder.remote.scheduleId
    && current.remote.version !== undefined
    && reminder.remote.version !== undefined
    && current.remote.version > reminder.remote.version
    && sameSchedule(reminder.schedule, current.schedule)
    && reminder.remote.intentSequence !== undefined
    && (currentSequence === undefined || currentSequence <= reminder.remote.intentSequence);
}

function isExplicitAcknowledgedUpdate(known: SyncedReminder | undefined, command: RemoteCommand, reminder: ScheduledReminderRecord): boolean {
  return command.operation === 'update'
    && known?.active === true
    && hasReconciliationIdentity(known)
    && known.taskId === reminder.taskId
    && reminder.remote.state === 'pending'
    && reminder.remote.pendingOperation === 'update'
    && reminder.remote.scheduleId === known.scheduleId
    && reminder.remote.version === known.version
    && reminder.remote.intentSequence !== undefined
    && reminder.remote.intentSequence === (known.intentSequence ?? 0) + 1;
}

function isExactLifecycleRestoration(known: SyncedReminder | undefined, command: RemoteCommand, reminder: ScheduledReminderRecord): boolean {
  return (command.operation === 'task-reopen' || command.operation === 'task-undo-delete')
    && known?.confirmed === true
    && known.active === false
    // A completed retirement intentionally stores only its server fence, not
    // its former task or schedule body. Rejoin that compact receipt to the
    // current local restore intent; both schedule ID and version must match.
    && reminder.taskId !== undefined
    && command.taskId === reminder.taskId
    && known.scheduleId !== undefined
    && known.version !== undefined
    && (known.taskId === undefined || known.taskId === reminder.taskId)
    && (known.schedule === undefined || sameSchedule(known.schedule, reminder.schedule))
    && (!isRetiredReminder(known) || known.pendingRetirement !== true)
    && command.scheduleId === known.scheduleId
    && command.expectedVersion === known.version
    && reminder.remote.scheduleId === known.scheduleId
    && reminder.remote.version === known.version
    && reminder.remote.intentSequence === (known.intentSequence ?? 0) + 1
    && reminder.remote.state === 'pending';
}

function retainedCancellationOperation(retained: ScheduledReminderRecord | null): RetiredReminder['retirementOperation'] {
  const operation = retained?.remote.pendingOperation;
  return operation === 'cancel' || operation === 'task-done' || operation === 'task-delete' ? operation : undefined;
}

function focusQuietUntil(reminders: ReturnType<typeof useTasks>['state']['tasks'], focusMode: boolean): string | null {
  if (!focusMode) return null;
  const task = reminders.find((candidate) => candidate.status === 'active' && candidate.timerMode === 'pomodoro' && candidate.timerStatus === 'running' && candidate.pomodoro?.isBreak === false);
  if (!task?.lastTimerUpdateAt || !Number.isFinite(Date.parse(task.lastTimerUpdateAt)) || !Number.isFinite(task.remainingSec) || task.remainingSec <= 0) return null;
  return new Date(Date.parse(task.lastTimerUpdateAt) + task.remainingSec * 1000).toISOString();
}

/**
 * Replays the existing local reminder intent stream for one confirmed push
 * installation. It never turns an unavailable push service into a local
 * failure: pending local reminders remain eligible for local delivery.
 */
export function useRemoteReminderSync(installationId: string | null, accountId: string | null, focusMode: boolean): RemoteReminderSyncState {
  const { state, reminders, pendingReminderOperations, applyReminderResult, saveReminder, persistence, isGuestReminderRetained, getRetainedGuestCancellation, guestReminderRetentionVersion, remoteProjectionAccountId } = useTasks();
  const syncCoordinator = useSyncCoordinator();
  const syncStatus = useSyncStatus();
  const isSupersededTaskProof = useCallback((taskId: string | undefined, revision: number | undefined) => (
    accountId !== null && taskId !== undefined && revision !== undefined
    && syncCoordinator.isTaskRevisionSuperseded(accountId, taskId, revision)
  ), [accountId, syncCoordinator]);
  const isSupersededScheduleReceipt = useCallback((known: SyncedReminder | undefined, taskId: string | undefined) => (
    known !== undefined && known.taskId === taskId && (known.active || !known.confirmed)
    && isSupersededTaskProof(known.taskId, known.taskRevision)
  ), [isSupersededTaskProof]);
  const hasCurrentRemoteProjection = accountId !== null && remoteProjectionAccountId === accountId;
  const [confirmedIds, setConfirmedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inFlightReminders, setInFlightReminders] = useState<ReadonlyMap<string, InFlightReminder>>(() => new Map());
  const mountedRef = useRef(true);
  const installationRef = useRef<string | null>(installationId);
  const accountRef = useRef<string | null>(accountId);
  const inFlightRef = useRef(new Set<string>());
  const currentProjectionRef = useRef({
    reminders: new Map<string, ScheduledReminderRecord>(),
    activeTaskIds: new Set<string>(),
  });
  const lastAttachedRemindersRef = useRef(new Map<string, ScheduledReminderRecord>());
  const preparedKeyByReminderIdRef = useRef(new Map<string, string>());
  const knownSyncedRemindersRef = useRef(new Map<string, SyncedReminder>());
  const retiredSyncedRemindersRef = useRef(new Map<string, RetiredReminder>());
  const serializedLedgerRef = useRef<string | undefined>(undefined);
  const sentPreprojectionUpdatesRef = useRef(new Map<string, SentPreprojectionUpdate>());
  const retiringReminderIdsRef = useRef(new Set<string>());
  const retirementAttemptsRef = useRef(new Map<string, number>());
  const ledgerWriteAttemptsRef = useRef(new Map<string, number>());
  const commandControllersRef = useRef(new Set<AbortController>());
  const focusValueRef = useRef<string | null | undefined>(undefined);
  const focusQueueRef = useRef(Promise.resolve());
  const focusRetriesRef = useRef(new Map<string, number>());
  const retryAttemptsRef = useRef(new Map<string, number>());
  const retryBlockedRef = useRef(new Set<string>());
  const retryTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [retryRevision, setRetryRevision] = useState(0);
  currentProjectionRef.current = {
    reminders: new Map(reminders.filter((reminder): reminder is ScheduledReminderRecord => reminder.kind === 'scheduled').map((reminder) => [reminder.id, reminder])),
    activeTaskIds: new Set(state.tasks.filter((task) => task.status === 'active').map((task) => task.id)),
  };

  useEffect(() => {
    mountedRef.current = true;
    const controllers = commandControllersRef.current;
    const retryTimers = retryTimersRef.current;
    return () => {
      mountedRef.current = false;
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
      retryTimers.forEach((timer) => clearTimeout(timer));
      retryTimers.clear();
    };
  }, []);

  const currentConnection = useCallback(
    (expectedInstallationId: string, expectedAccountId: string) =>
      mountedRef.current && installationRef.current === expectedInstallationId && accountRef.current === expectedAccountId,
    [],
  );

  const persistLedger = useCallback((installation: string, account: string, reminders: ReadonlyMap<string, SyncedReminder>, retired: ReadonlyMap<string, RetiredReminder>): boolean => {
    const serialized = writeSyncedReminders(installation, account, reminders, retired);
    if (serialized === undefined) return false;
    serializedLedgerRef.current = serialized;
    return true;
  }, []);

  const withLedger = useCallback((installation: string, account: string, action: (shared: boolean) => void): Promise<void> => {
    const run = (locked: boolean) => {
      if (!currentConnection(installation, account)) return;
      const ledger = readSyncedReminders(installation, account);
      if (ledger.serialized !== undefined && ledger.serialized !== serializedLedgerRef.current) {
        knownSyncedRemindersRef.current = reuseUnchangedReceipts(ledger.reminders, knownSyncedRemindersRef.current);
        retiredSyncedRemindersRef.current = reuseUnchangedReceipts(ledger.retired, retiredSyncedRemindersRef.current);
        serializedLedgerRef.current = ledger.serialized;
        setConfirmedIds(confirmedReminderIds(ledger.reminders));
      }
      action(locked && ledger.serialized !== undefined);
    };
    const locks = navigator.locks;
    if (!locks?.request) {
      run(false);
      return Promise.resolve();
    }
    // The shared ledger spans all reminders on this installation. The lock
    // protects the read and writes, while network calls settle separately.
    let entered = false;
    return locks.request(INSTALLATION_SYNC_STORAGE_KEY, () => {
      entered = true;
      run(true);
    }).catch((error: unknown) => {
      if (entered) throw error;
      run(false);
    });
  }, [currentConnection]);

  const runLedgerEffect = useCallback((installation: string, account: string, action: (shared: boolean) => void) => {
    let live = true;
    void withLedger(installation, account, (shared) => {
      if (live) action(shared);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [withLedger]);

  useEffect(() => {
    installationRef.current = installationId;
    accountRef.current = accountId;
    commandControllersRef.current.forEach((controller) => controller.abort());
    commandControllersRef.current.clear();
    inFlightRef.current.clear();
    retryBlockedRef.current.clear();
    preparedKeyByReminderIdRef.current.clear();
    retiringReminderIdsRef.current.clear();
    retirementAttemptsRef.current.clear();
    ledgerWriteAttemptsRef.current.clear();
    sentPreprojectionUpdatesRef.current.clear();
    lastAttachedRemindersRef.current.clear();
    const ledger: StoredLedger = installationId && accountId ? readSyncedReminders(installationId, accountId) : { reminders: new Map(), retired: new Map() };
    knownSyncedRemindersRef.current = ledger.reminders;
    retiredSyncedRemindersRef.current = ledger.retired;
    serializedLedgerRef.current = ledger.serialized;
    focusValueRef.current = undefined;
    focusRetriesRef.current.clear();
    setConfirmedIds(confirmedReminderIds(ledger.reminders));
    setInFlightReminders(new Map());
    const sharedLedgerChanged = (event: StorageEvent) => {
      if (event.key === INSTALLATION_SYNC_STORAGE_KEY && event.newValue !== serializedLedgerRef.current) {
        setRetryRevision((revision) => revision + 1);
      }
    };
    if (installationId && accountId) window.addEventListener('storage', sharedLedgerChanged);
    return () => {
      window.removeEventListener('storage', sharedLedgerChanged);
      for (const [key, receipt] of rejectedLinkedCreates) {
        if (receipt.accountId !== accountId || receipt.installationId !== installationId) continue;
        clearTimeout(receipt.timer);
        rejectedLinkedCreates.delete(key);
      }
    };
  }, [accountId, installationId]);

  // Portable restores deliberately retain only the local delivery state. When
  // this installation has a confirmed ledger identity, restore its remote
  // ownership after hydration instead of treating a matching id as proof that
  // the restored schedule is still current. This neither subscribes nor asks
  // for permission: it only reconciles an existing opted-in installation.
  useEffect(() => {
    if (!installationId || !accountId || !hasCurrentRemoteProjection || persistence.kind !== 'ready') return;
    return runLedgerEffect(installationId, accountId, (shared) => {
      const previouslyAttached = lastAttachedRemindersRef.current;
      const attachedThisRender = new Map<string, ScheduledReminderRecord>();
      lastAttachedRemindersRef.current = attachedThisRender;
      for (const reminder of reminders) {
        if (reminder.kind !== 'scheduled') continue;
        const known = retiredSyncedRemindersRef.current.get(reminder.id) ?? knownSyncedRemindersRef.current.get(reminder.id);
        const retired = known !== undefined && isRetiredReminder(known);
        const task = reminder.taskId === undefined ? undefined : state.tasks.find((candidate) => candidate.id === reminder.taskId);
        const manuallyOff = !reminder.enabled || reminder.deleted === true;
        const taskIneligible = reminder.taskId !== undefined && task?.status !== 'active';
        const sent = known?.linkedIntent;
        const staleReceipt = isSupersededScheduleReceipt(known, reminder.taskId);
        const staleSend = sent !== undefined && sent.taskId === reminder.taskId && isSupersededTaskProof(sent.taskId, sent.taskRevision);
        const peerAcknowledgement = !retired && !taskIneligible && !staleReceipt && !staleSend
          ? acknowledgedLegacyRenewal(known, reminder) : undefined;
        if (peerAcknowledgement) {
          if (saveReminder(peerAcknowledgement, reminder)) preparedKeyByReminderIdRef.current.delete(reminder.id);
          continue;
        }
        const legacyReconfirmation = matchedLegacyReconfirmation(known, reminder);
        if (known && legacyReconfirmation && !taskIneligible) {
          let baseline = known;
          if (staleSend && !known.legacyReconfirmationRejected) {
            if (!shared) continue;
            baseline = rejectLegacyReconfirmation(known, legacyReconfirmation);
            const ledger = new Map(knownSyncedRemindersRef.current);
            ledger.set(reminder.id, baseline);
            if (!persistLedger(installationId, accountId, ledger, retiredSyncedRemindersRef.current)) continue;
            knownSyncedRemindersRef.current = ledger;
            setConfirmedIds((current) => new Set([...current].filter((id) => id !== reminder.id)));
          }
          const operation = baseline.legacyReconfirmationRejected ? 'update' : 'task-reopen';
          if ((reminder.remote.state !== 'pending' || reminder.remote.pendingOperation !== operation)
            && legacyReconfirmation.intentSequence !== undefined) {
            saveReminder(pendingLegacyReconfirmation(reminder, baseline, operation, legacyReconfirmation.key, legacyReconfirmation.intentSequence), reminder);
          }
          continue;
        }
        if (!manuallyOff && !taskIneligible && (staleReceipt || staleSend)) {
          // A portable edit or obsolete renewal cannot turn a proof for an old
          // task lifetime into a new schedule. Explicit newer intents keep their key.
          if (isLegacyReconfirmationKey(sent?.key) && (isActivePortableProjection(reminder) || isPendingLegacyReconfirmation(reminder))) continue;
          // Keep the old sequence fence, but never attach or edit its canceled
          // schedule. A partial projection cannot authorize a replacement.
          if (staleReceipt && known?.active && !retired) {
            const ledger = knownSyncedRemindersRef.current;
            ledger.set(reminder.id, { ...known, confirmed: false, active: false });
            persistLedger(installationId, accountId, ledger, retiredSyncedRemindersRef.current);
            setConfirmedIds((current) => {
              if (!current.has(reminder.id)) return current;
              const next = new Set(current);
              next.delete(reminder.id);
              return next;
            });
          }
          const { pendingOperation, idempotencyKey, intentSequence, scheduleId, version } = reminder.remote;
          const pendingActivation = pendingOperation !== undefined && !CANCELLING_OPERATIONS.has(pendingOperation);
          const matchesSent = sent !== undefined && sent.taskId === reminder.taskId && idempotencyKey !== undefined
            && isSameLinkedIntentKey(sent.key, idempotencyKey);
          const awaitingCurrentReceipt = matchesSent && !staleSend;
          const priorSequence = Math.max(known?.intentSequence ?? 0, sent?.intentSequence ?? 0);
          const preparedCurrentCreate = pendingOperation === 'create' && idempotencyKey !== undefined && !matchesSent
            && scheduleId === undefined && version === undefined && (intentSequence ?? 0) > priorSequence;
          if (task && syncCoordinator.getConfirmedTaskRevision(accountId, task.id) !== undefined
            && !(retired && known.pendingRetirement) && !awaitingCurrentReceipt && !preparedCurrentCreate
            && (reminder.remote.state === 'active' || pendingActivation)) {
            const schedule = nextFutureOccurrence(reminder.schedule, new Date().toISOString());
            const sequence = Math.max(intentSequence ?? 0, priorSequence);
            const refreshed: ScheduledReminderRecord = schedule === null
              ? { ...reminder, remote: { state: 'cancelled', intentSequence: sequence } }
              : restoreAsCreate({ ...reminder, schedule, remote: { state: 'active', intentSequence: sequence } });
            if (saveReminder(refreshed, reminder) && refreshed.remote.idempotencyKey !== undefined) {
              preparedKeyByReminderIdRef.current.set(reminder.id, refreshed.remote.idempotencyKey);
            }
          } else if (staleReceipt && reminder.remote.state === 'active' && pendingOperation === undefined
            && scheduleId !== undefined && version !== undefined && scheduleId === known?.scheduleId && version === known.version) {
            saveReminder({
              ...reminder,
              remote: { ...reminder.remote, scheduleId: undefined, version: undefined, occurrenceId: undefined },
            }, reminder);
          }
          continue;
        }
        const projectedCreate = retired ? undefined : projectedLinkedCreate(known, reminder);
        const previous = previouslyAttached.get(reminder.id);
        attachedThisRender.set(reminder.id, projectedCreate && previous ? previous : reminder);
        const unprovenTarget = matchingUnpinnedLegacyRenewal(known, reminder);
        if (unprovenTarget && task?.status === 'active') {
          const sequence = (unprovenTarget.intentSequence ?? 0) + 1;
          const key = legacyRenewalKey(reminder.id, sequence);
          const canRenew = syncStatus.uid === accountId && syncCoordinator.getConfirmedTaskRevision(accountId, task.id) !== undefined
            && hasFutureLegacyOccurrence(reminder);
          const operation = canRenew ? 'task-reopen' : 'update';
          // Hold the historical CAS identity for edits and arbitration while
          // the task proof is unavailable. The staged update cannot dispatch.
          if (isPositiveRevision(sequence) && (reminder.remote.pendingOperation !== operation || reminder.remote.idempotencyKey !== key)
            && saveReminder(pendingLegacyReconfirmation(reminder, unprovenTarget, operation, key, sequence), reminder)) {
            preparedKeyByReminderIdRef.current.set(reminder.id, key);
          }
          continue;
        }
        // Only portable data has this stripped identity. Do not reinterpret a
        // normal acknowledged cancellation as a fresh cancellation on each
        // render.
        if (reminder.remote.pendingOperation !== undefined
          || reminder.remote.scheduleId !== undefined || reminder.remote.version !== undefined) continue;
        const hasRetirementFloor = retired && known.intentSequence !== undefined;
        if (!known || (!hasReconciliationIdentity(known) && !hasRetirementFloor) || preparedKeyByReminderIdRef.current.has(reminder.id)) continue;
        // A portable reload drops the command result from the reminder itself,
        // but this installation's ledger still records its acknowledged inactive
        // schedule. Do not turn that acknowledgement into a new cancellation on
        // every reload. A later explicit re-enable remains below as an active
        // record with `known.active === false` and is therefore reconciled.
        if (known.confirmed && !known.active && (manuallyOff || taskIneligible)) continue;
        if (retired && (manuallyOff || taskIneligible)) continue;
        const sameOwner = known.taskId === reminder.taskId;
        // A business ACK can echo the originally sent cursor after Create has
        // already advanced it. Restore that exact acknowledgement without sending
        // an edit or losing a newer firing already seen for the same Create.
        const reattachCreate = !taskIneligible && projectedCreate !== undefined && isAcknowledgedLinkedCreate(known, projectedCreate);
        const matchesSchedule = sameSchedule(known.schedule, reminder.schedule) || reattachCreate;
        const operation: RemoteOperation | null = manuallyOff
          ? 'cancel'
          : taskIneligible
            ? sameOwner ? task?.status === 'done' ? 'task-done' : 'task-delete' : 'cancel'
            : reminder.remote.state === 'active' && (!known.active || !matchesSchedule || !sameOwner)
              ? (retired && !known.remoteExists ? 'create' : 'update')
              : null;
        if (!operation) {
          // A matching active portable schedule can safely recover its identity
          // without a network write, so later edits retain versioned ownership.
          if (reminder.remote.state !== 'active' || !known.active || !matchesSchedule || !sameOwner) continue;
          const current = reattachCreate ? withNewerCreateFiring(reminder, previous, projectedCreate, known) : reminder;
          saveReminder({
            ...current,
            schedule: reattachCreate ? known.schedule ?? current.schedule : current.schedule,
            remote: {
              ...reminder.remote,
              scheduleId: known.scheduleId,
              version: known.version,
              occurrenceId: known.occurrenceId,
              intentSequence: Math.max(reminder.remote.intentSequence ?? 0, known.intentSequence ?? 0),
            },
          }, reminder);
          continue;
        }
        const sequence = Math.max(reminder.remote.intentSequence ?? 0, known.intentSequence ?? 0) + 1;
        const pending: ScheduledReminderRecord = {
          ...reminder,
          remote: {
            ...reminder.remote,
            state: 'pending',
            pendingOperation: operation,
            ...(operation === 'create' ? {} : { scheduleId: known.scheduleId, version: known.version, occurrenceId: known.occurrenceId }),
            intentSequence: sequence,
            idempotencyKey: `${operation}:${reminder.id}:${operation === 'create' ? 'restored' : known.scheduleId ?? 'unversioned'}:${sequence}`,
            issuedAt: new Date().toISOString(),
          },
        };
        if (saveReminder(pending, reminder)) preparedKeyByReminderIdRef.current.set(reminder.id, pending.remote.idempotencyKey!);
      }
    });
  }, [accountId, hasCurrentRemoteProjection, installationId, isSupersededScheduleReceipt, isSupersededTaskProof, persistence.kind, persistLedger, reminders, retryRevision, runLedgerEffect, saveReminder, state.tasks, syncCoordinator, syncStatus]);

  // A backend schedule belongs to exactly one installation. Unsynced active
  // records (or edits restored on a new installation) start with Create even
  // when their snapshot still contains another device's scheduleId/version.
  useEffect(() => {
    if (!installationId || !accountId || !hasCurrentRemoteProjection) return;
    return runLedgerEffect(installationId, accountId, () => {
      for (const reminder of reminders) {
        if (reminder.kind !== 'scheduled' || !reminder.enabled || CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')) continue;
        const task = reminder.taskId === undefined ? undefined : state.tasks.find((candidate) => candidate.id === reminder.taskId);
        const known = knownSyncedRemindersRef.current.get(reminder.id);
        if (isSupersededScheduleReceipt(known, reminder.taskId)) continue;
        // An archive freezes the task but intentionally retains the reminder
        // preference. A new installation must not recreate remote delivery, and
        // a persisted archive suspends the known schedule after hydration.
        if (task?.status === 'archived') {
          if (reminder.deleted === true) continue;
          if (!known?.active || !hasReconciliationIdentity(known) || reminder.remote.pendingOperation !== undefined) continue;
          const sequence = Math.max(reminder.remote.intentSequence ?? 0, known.intentSequence ?? 0) + 1;
          const pending: ScheduledReminderRecord = {
            ...reminder,
            remote: {
              ...reminder.remote,
              state: 'pending',
              pendingOperation: 'task-delete',
              scheduleId: known.scheduleId,
              version: known.version,
              occurrenceId: known.occurrenceId,
              intentSequence: sequence,
              idempotencyKey: `task-delete:${reminder.id}:${known.scheduleId}:${sequence}`,
              issuedAt: new Date().toISOString(),
            },
          };
          if (saveReminder(pending, reminder)) preparedKeyByReminderIdRef.current.set(reminder.id, pending.remote.idempotencyKey!);
          continue;
        }
        const mustCreate = reminder.remote.state === 'active' || (reminder.remote.state === 'pending' && reminder.remote.pendingOperation !== 'create');
        const preparedKey = preparedKeyByReminderIdRef.current.get(reminder.id);
        const retired = retiredSyncedRemindersRef.current.get(reminder.id);
        if (preparedKey !== undefined && preparedKey !== reminder.remote.idempotencyKey
          && (knownSyncedRemindersRef.current.has(reminder.id) || retired !== undefined)) {
          // A later local edit superseded our prepared Create. It belongs to the
          // already-known installation and must retain its update/restore intent.
          preparedKeyByReminderIdRef.current.delete(reminder.id);
        }
        if (!mustCreate || (known !== undefined && hasReconciliationIdentity(known)) || retired !== undefined || preparedKeyByReminderIdRef.current.has(reminder.id)) continue;
        // The portable record drops the command key. Leave a live request to
        // its receipt handler, or restore the original identity for a retry.
        const restoredCreate = known?.occurrenceId === undefined ? projectedPendingLinkedCreate(known, reminder) : undefined;
        const inFlight = inFlightReminders.get(reminder.id);
        if (restoredCreate && inFlight?.idempotencyKey === restoredCreate.key
          && inFlight.installationId === installationId && inFlight.accountId === accountId) continue;
        const sequence = restoredCreate ? restoredCreate.intentSequence : (reminder.remote.intentSequence ?? 0) + 1;
        const key = restoredCreate?.key ?? `create:${reminder.id}:${sequence}`;
        const issuedAt = new Date().toISOString();
        const pending: ScheduledReminderRecord = {
          ...reminder,
          remote: {
            ...reminder.remote,
            state: 'pending',
            pendingOperation: 'create',
            scheduleId: undefined,
            version: undefined,
            occurrenceId: undefined,
            intentSequence: sequence,
            idempotencyKey: key,
            issuedAt,
          },
        };
        if (saveReminder(pending, reminder)) preparedKeyByReminderIdRef.current.set(reminder.id, key);
      }
    });
  }, [accountId, hasCurrentRemoteProjection, inFlightReminders, installationId, isSupersededScheduleReceipt, reminders, retryRevision, runLedgerEffect, saveReminder, state.tasks]);

  useEffect(() => {
    if (!installationId || !accountId) return;
    return runLedgerEffect(installationId, accountId, (shared) => {
      for (const reminder of pendingReminderOperations) {
        if (reminder.kind !== 'scheduled') continue;
        if (currentProjectionRef.current.reminders.get(reminder.id) !== reminder) continue;
        const key = reminder.remote.idempotencyKey;
        const preparedKey = preparedKeyByReminderIdRef.current.get(reminder.id);
        // The preparation effect runs before this effect. Do not leak an old
        // installation's pending update while React is committing its Create.
        if (preparedKey !== undefined && preparedKey !== key) continue;
        const pendingCommand = key && IDEMPOTENCY_KEY.test(key) ? commandFor(installationId, reminder) : null;
        const requestKey = key ? scopedIdempotencyKey(installationId, key) : '';
        if (!key || !pendingCommand || inFlightRef.current.has(requestKey) || retryBlockedRef.current.has(requestKey)) continue;
        // A completed retirement remains the authoritative suspended identity
        // until a later exact restore. Consult it as well as an active ledger;
        // otherwise Undo/Reopen cannot cross a temporary projection outage.
        const knownBeforeDispatch = knownSyncedRemindersRef.current.get(reminder.id)
          ?? retiredSyncedRemindersRef.current.get(reminder.id);
        const sentPreprojectionUpdate = sentPreprojectionUpdatesRef.current.get(reminder.id);
        // A full account projection normally establishes the baseline before any
        // remote command leaves this device. Exceptions below are limited to an
        // already acknowledged identity on this installation: its explicit
        // cancellation, lifecycle transition, restoration, or one versioned
        // schedule update. Creates and unrelated records remain projected-only.
        const knownExplicitManualCancellation = pendingCommand.operation === 'cancel'
          && knownBeforeDispatch?.active === true
          && hasReconciliationIdentity(knownBeforeDispatch)
          && pendingCommand.scheduleId === knownBeforeDispatch.scheduleId
          && pendingCommand.expectedVersion === knownBeforeDispatch.version;
        // A completed/deleted task may retire only the exact active schedule
        // already acknowledged for this UID. The sole edited-schedule exception
        // is the immediately following command after a proven sent update.
        const knownExplicitLifecycleCancellation = isExactLifecycleCancellation(knownBeforeDispatch, pendingCommand, reminder)
          || isProvenUpdateThenLifecycleCancellation(knownBeforeDispatch, sentPreprojectionUpdate, pendingCommand, reminder);
        // Editing an already acknowledged schedule is safe before account
        // projection only when its identity, owner, version fence and sent
        // sequence all derive from this installation's confirmed ledger.
        const knownExplicitUpdate = isExplicitAcknowledgedUpdate(knownBeforeDispatch, pendingCommand, reminder);
        const linkedTaskIsActive = pendingCommand.taskId !== undefined
          && state.tasks.some((task) => task.id === pendingCommand.taskId && task.status === 'active');
        const legacyReconfirmation = isPendingLegacyReconfirmation(reminder);
        if (legacyReconfirmation && (!shared || retiredSyncedRemindersRef.current.has(reminder.id) || pendingCommand.operation !== 'task-reopen'
          || !hasCurrentRemoteProjection || !linkedTaskIsActive || pendingCommand.taskId === undefined
          || knownBeforeDispatch?.active !== true
          || syncStatus.uid !== accountId || syncCoordinator.getConfirmedTaskRevision(accountId, pendingCommand.taskId) === undefined
          || (matchedLegacyReconfirmation(knownBeforeDispatch, reminder)?.awaitingReceipt !== true
            && (!matchingUnpinnedLegacyRenewal(knownBeforeDispatch, reminder) || !hasFutureLegacyOccurrence(reminder))))) continue;
        const restorationStillEligible = reminder.enabled
          && reminder.deleted !== true
          && (reminder.schedule.cadence !== 'once' || (
            reminder.remote.state !== 'already-delivered'
            && Number.isFinite(Date.parse(reminder.schedule.nextOccurrenceAt))
            && Date.parse(reminder.schedule.nextOccurrenceAt) > Date.now()
          ));
        const knownExplicitLifecycleRestoration = linkedTaskIsActive
          && restorationStillEligible
          && isExactLifecycleRestoration(knownBeforeDispatch, pendingCommand, reminder);
        if (!hasCurrentRemoteProjection && !knownExplicitManualCancellation && !knownExplicitLifecycleCancellation && !knownExplicitLifecycleRestoration && !knownExplicitUpdate) continue;
        let linkedIntent: LinkedReminderIntent | undefined;
        if (pendingCommand.taskId !== undefined && !CANCELLING_OPERATIONS.has(pendingCommand.operation)) {
          if (!linkedTaskIsActive || !reminder.enabled || reminder.deleted === true) continue;
          const pinned = knownBeforeDispatch?.linkedIntent;
          const sameIntent = pinned?.taskId === pendingCommand.taskId && isSameLinkedIntentKey(pinned.key, key);
          const targetsPriorSchedule = pendingCommand.operation !== 'create'
            || pendingCommand.scheduleId !== undefined || pendingCommand.expectedVersion !== undefined;
          const staleReceipt = isSupersededScheduleReceipt(knownBeforeDispatch, pendingCommand.taskId);
          const staleSend = pinned?.taskId === pendingCommand.taskId && isSupersededTaskProof(pinned.taskId, pinned.taskRevision);
          if (!sameIntent && targetsPriorSchedule && (staleReceipt || staleSend)) continue;
          // A Create retry still needs a confirmed live task, but the server must
          // see the original revision to fence a replay from an older lifetime.
          if (sameIntent && pendingCommand.operation === 'create'
            && (syncStatus.uid !== accountId || syncCoordinator.getConfirmedTaskRevision(accountId, pendingCommand.taskId) === undefined)) continue;
          const sentSequence = Math.max(knownBeforeDispatch?.intentSequence ?? 0, pinned?.intentSequence ?? 0);
          if (!sameIntent && pendingCommand.intentSequence !== undefined && pendingCommand.intentSequence < sentSequence) continue;
          const taskRevision = sameIntent ? pinned.taskRevision
            : (syncStatus.uid === accountId ? syncCoordinator.getConfirmedTaskRevision(accountId, pendingCommand.taskId) : undefined)
              ?? (!hasCurrentRemoteProjection && knownExplicitUpdate && knownBeforeDispatch?.taskId === pendingCommand.taskId
                ? knownBeforeDispatch.taskRevision : undefined);
          if (taskRevision === undefined || isSupersededTaskProof(pendingCommand.taskId, taskRevision)) continue;

          // Never upload an occurrence that could already have fired while the
          // reminder was local. Retries must keep the originally sent cursor.
          const schedule = sameIntent ? pinned.schedule
            : pendingCommand.operation === 'create' ? nextFutureOccurrence(reminder.schedule, new Date().toISOString())
              : pendingCommand.schedule;
          if (schedule === null) continue;
          const deliverySchedule = schedule === undefined
            ? (sameIntent ? pinned.deliverySchedule : nextFutureOccurrence(reminder.schedule, new Date().toISOString()) ?? undefined)
            : undefined;
          linkedIntent = {
            key, taskId: pendingCommand.taskId, taskRevision, intentSequence: pendingCommand.intentSequence,
            schedule, awaitingReceipt: true, deliverySchedule,
            ...(pendingCommand.operation === 'create' ? { operation: 'create' } : {}),
          };
          if (pinned?.key !== key) {
            const known = knownSyncedRemindersRef.current;
            const retired = retiredSyncedRemindersRef.current;
            const nextKnown = new Map(known);
            const nextRetired = new Map(retired);
            if (!targetsPriorSchedule && (staleReceipt || staleSend)
              && !(knownBeforeDispatch && isRetiredReminder(knownBeforeDispatch) && knownBeforeDispatch.pendingRetirement)) {
              // A new lifetime owns a provisional Create. Do not let the old
              // acknowledged row block a portable projection from joining it.
              nextKnown.set(reminder.id, { ...syncedReminder(reminder, false), linkedIntent });
              nextRetired.delete(reminder.id);
            } else if (knownBeforeDispatch && isRetiredReminder(knownBeforeDispatch) && !known.has(reminder.id)) {
              nextRetired.set(reminder.id, { ...knownBeforeDispatch, linkedIntent });
            } else {
              nextKnown.set(reminder.id, { ...(knownBeforeDispatch ?? syncedReminder(reminder, false)), linkedIntent });
            }
            // A lost response or reload must never bind this key to a newer
            // task lifetime. Keep local delivery if the pin cannot be saved.
            if (!persistLedger(installationId, accountId, nextKnown, nextRetired)) continue;
            knownSyncedRemindersRef.current = nextKnown;
            retiredSyncedRemindersRef.current = nextRetired;
          }
        }
        const command = linkedIntent === undefined ? pendingCommand
          : { ...pendingCommand, taskRevision: linkedIntent.taskRevision, schedule: linkedIntent.schedule };
        if (command.operation === 'create' && linkedIntent === undefined && knownBeforeDispatch?.confirmed !== true) {
          // Keep a non-confirmed identity before the request leaves this page.
          // If the user clears local data or the page closes before the response,
          // the next owner can still fence this ordered Create without suppressing
          // local delivery as though remote acknowledgement had happened.
          knownSyncedRemindersRef.current.set(reminder.id, syncedReminder(reminder, false));
          persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
        }
        const sentLegacyReconfirmation = legacyReconfirmation && knownBeforeDispatch !== undefined
          && command.intentSequence === (knownBeforeDispatch.intentSequence ?? 0) + 1;
        if ((knownExplicitUpdate && !hasCurrentRemoteProjection) || sentLegacyReconfirmation) {
          // This is sent provenance, not an acknowledgement. Keep the last
          // confirmed ledger untouched so the identical pending update can retry.
          sentPreprojectionUpdatesRef.current.set(reminder.id, {
            idempotencyKey: key,
            ...(reminder.taskId === undefined ? {} : { taskId: reminder.taskId }),
            scheduleId: reminder.remote.scheduleId!,
            version: reminder.remote.version!,
            intentSequence: reminder.remote.intentSequence!,
            schedule: reminder.schedule,
          });
        }
        if (!hasCurrentRemoteProjection
          && sentPreprojectionUpdate !== undefined
          && isProvenUpdateThenLifecycleCancellation(knownBeforeDispatch, sentPreprojectionUpdate, command, reminder)) {
          // The cancellation's N + 2 fence is valid only because this exact
          // update supplied N + 1 provenance. Retain that proof through its
          // retry lifecycle; an update completion may be stale by this point.
          sentPreprojectionUpdatesRef.current.set(reminder.id, {
            ...sentPreprojectionUpdate,
            dependentCancellationKey: key,
          });
        }
        inFlightRef.current.add(requestKey);
        // Pending UI belongs to this connection and exact operation, not merely this reminder.
        setInFlightReminders((current) => new Map(current).set(reminder.id, { installationId, accountId, idempotencyKey: key }));
        const controller = new AbortController();
        commandControllersRef.current.add(controller);
        const retryCommand = () => {
          if (!currentConnection(installationId, accountId)) return;
          const attempt = retryAttemptsRef.current.get(key) ?? 0;
          retryAttemptsRef.current.set(key, attempt + 1);
          retryBlockedRef.current.add(requestKey);
          const timer = setTimeout(() => {
            retryTimersRef.current.delete(timer);
            retryBlockedRef.current.delete(requestKey);
            if (currentConnection(installationId, accountId)) setRetryRevision((revision) => revision + 1);
          }, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
          retryTimersRef.current.add(timer);
        };
        void fetch('/api/account/push/reminders/commands', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'Idempotency-Key': requestKey, 'X-TimeTag-Account': encodeURIComponent(accountId) },
          body: JSON.stringify(command),
          signal: controller.signal,
        }).then(async (response) => {
          let body: unknown = null;
          try { body = await response.json(); } catch { /* The receipt body was unavailable. */ }
          return withLedger(installationId, accountId, (shared) => {
            if (controller.signal.aborted) return;
            // A receipt describes admission before the observed deletion, even if
            // its key still matches the local record. Cancellation has no live proof.
            if (linkedIntent && isSupersededTaskProof(linkedIntent.taskId, linkedIntent.taskRevision)) return;
            const currentProjection = currentProjectionRef.current;
            const currentRecord = currentProjection.reminders.get(reminder.id);
            const currentLedger = knownSyncedRemindersRef.current.get(reminder.id);
            if (legacyReconfirmation) {
              const matched = currentRecord && !retiredSyncedRemindersRef.current.has(reminder.id)
                ? matchedLegacyReconfirmation(currentLedger, currentRecord) : undefined;
              if (!shared || !currentRecord || !currentLedger || !linkedIntent || !matched || matched.awaitingReceipt !== true
                || matched.key !== key || matched.taskRevision !== linkedIntent.taskRevision
                || matched.intentSequence === undefined || matched.intentSequence !== command.intentSequence
                || currentLedger.scheduleId !== command.scheduleId || currentLedger.version !== command.expectedVersion
                || currentLedger.occurrenceId !== command.occurrenceId
                || !currentProjection.activeTaskIds.has(matched.taskId)) return;
              const result = legacyRenewalResult(response, body, command, currentRecord.schedule);
              if (result.kind === 'retryable') {
                retryCommand();
                return;
              }
              // This response says only that a different request used the key.
              // The recorded request and its eventual receipt still own it.
              if (result.kind === 'key-conflict') return;
              const nextLedger = new Map(knownSyncedRemindersRef.current);
              if (result.kind === 'acknowledged') {
                const acknowledged = mergeServerReminder(currentRecord, result.reminder);
                const previousSchedule = currentRecord.schedule;
                const next = previousSchedule.cadence === 'once' ? null : nextFutureOccurrence(previousSchedule, previousSchedule.nextOccurrenceAt);
                // Keep the skipped cursor for local arbitration while scheduling the ACK's future occurrence.
                const deliverySchedule = sameSchedule(next ?? undefined, acknowledged.schedule) ? previousSchedule : undefined;
                nextLedger.set(reminder.id, {
                  ...syncedReminder(acknowledged),
                  taskRevision: matched.taskRevision,
                  linkedIntent: { ...matched, awaitingReceipt: false, deliverySchedule },
                });
                if (!persistLedger(installationId, accountId, nextLedger, retiredSyncedRemindersRef.current)) {
                  retryCommand();
                  return;
                }
                knownSyncedRemindersRef.current = nextLedger;
                const hasPendingKey = currentRecord.remote.idempotencyKey === key;
                if (hasPendingKey) applyReminderResult(reminder.id, key, { kind: 'success', reminder: acknowledged });
                else if (!saveReminder(acknowledged, currentRecord)) setRetryRevision((revision) => revision + 1);
                setConfirmedIds((current) => new Set([...current, reminder.id]));
              } else {
                // Keep the historical target available for an explicit edit or
                // arbitration without rebasing this rejected renewal.
                const rejected = rejectLegacyReconfirmation(currentLedger, matched);
                nextLedger.set(reminder.id, rejected);
                if (!persistLedger(installationId, accountId, nextLedger, retiredSyncedRemindersRef.current)) {
                  retryCommand();
                  return;
                }
                knownSyncedRemindersRef.current = nextLedger;
                setConfirmedIds((current) => new Set([...current].filter((id) => id !== reminder.id)));
                saveReminder(pendingLegacyReconfirmation(currentRecord, rejected, 'update', matched.key, matched.intentSequence), currentRecord);
              }
              if (preparedKeyByReminderIdRef.current.get(reminder.id) === key) preparedKeyByReminderIdRef.current.delete(reminder.id);
              retryAttemptsRef.current.delete(key);
              return;
            }
            if (currentRecord?.remote.idempotencyKey !== key) {
              const lateReminder = body && typeof body === 'object' ? (body as { reminder?: unknown }).reminder : undefined;
              const projectedCreate = currentRecord && !retiredSyncedRemindersRef.current.has(reminder.id)
                ? projectedPendingLinkedCreate(currentLedger, currentRecord) : undefined;
              if (command.operation === 'create' && linkedIntent && currentRecord && currentLedger
                && projectedCreate?.key === key && projectedCreate.intentSequence === linkedIntent.intentSequence
                && projectedCreate.taskId === linkedIntent.taskId && projectedCreate.taskRevision === linkedIntent.taskRevision
                && sameSchedule(linkedIntent.schedule, currentRecord.schedule)
                && currentProjection.activeTaskIds.has(linkedIntent.taskId)) {
                if (response.ok && body && typeof body === 'object' && 'kind' in body && body.kind === 'success'
                  && isServerScheduledReminder(lateReminder) && lateReminder.id === reminder.id
                  && lateReminder.taskId === linkedIntent.taskId && lateReminder.enabled && !lateReminder.deleted
                  && lateReminder.remote.intentSequence === linkedIntent.intentSequence) {
                  const settled = { ...linkedIntent, awaitingReceipt: false };
                  const acknowledged = { ...syncedReminder(lateReminder), taskRevision: linkedIntent.taskRevision, linkedIntent: settled };
                  if (isAcknowledgedLinkedCreate(acknowledged, settled)) {
                    const current = withNewerCreateFiring(currentRecord, lastAttachedRemindersRef.current.get(reminder.id), linkedIntent, currentLedger);
                    saveReminder(mergeServerReminder(current, lateReminder), currentRecord);
                    knownSyncedRemindersRef.current.set(reminder.id, acknowledged);
                    persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
                    setConfirmedIds((ids) => new Set([...ids, reminder.id]));
                    if (preparedKeyByReminderIdRef.current.get(reminder.id) === key) preparedKeyByReminderIdRef.current.delete(reminder.id);
                    retryAttemptsRef.current.delete(key);
                    return;
                  }
                }
                if (response.status === 422 && linkedIntent.schedule?.cadence === 'once'
                  && command.scheduleId === undefined && command.expectedVersion === undefined) {
                  const current = withNewerCreateFiring(currentRecord, lastAttachedRemindersRef.current.get(reminder.id), linkedIntent, currentLedger);
                  const failed: ScheduledReminderRecord = {
                    ...current,
                    remote: { ...current.remote, state: 'failed', idempotencyKey: key, intentSequence: linkedIntent.intentSequence },
                  };
                  if (saveReminder(failed, currentRecord)) {
                    if (isInvalidScheduleRejection(response, body)) rememberRejectedLinkedCreate(installationId, accountId, failed, linkedIntent);
                    knownSyncedRemindersRef.current.delete(reminder.id);
                    persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
                    if (preparedKeyByReminderIdRef.current.get(reminder.id) === key) preparedKeyByReminderIdRef.current.delete(reminder.id);
                    retryAttemptsRef.current.delete(key);
                  }
                  return;
                }
              }
              if (command.operation === 'create' && currentLedger?.confirmed === false
                && currentLedger.intentSequence === reminder.remote.intentSequence
                && isServerScheduledReminder(lateReminder) && lateReminder.id === reminder.id) {
                knownSyncedRemindersRef.current.set(reminder.id, {
                  ...syncedReminder(lateReminder, false),
                  taskRevision: currentLedger.taskRevision,
                  linkedIntent: currentLedger.linkedIntent,
                });
                persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
              }
              return;
            }
            const rejectedNotFound = response.status === 422 && body && typeof body === 'object' && (body as { code?: unknown }).code === 'reminder_not_found';
            if (rejectedNotFound && RESTORING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')) {
              // An acknowledged cancellation can legitimately outlive its remote
              // schedule. Keep the user's restored preference and create it again
              // on this installation instead of replaying a stale restore command.
              const create = restoreAsCreate(reminder);
              if (saveReminder(create, reminder)) {
                preparedKeyByReminderIdRef.current.set(reminder.id, create.remote.idempotencyKey!);
                retryAttemptsRef.current.delete(key);
                return;
              }
            }
            let result = rejectedNotFound && CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')
              ? cancellationWithoutRemote(reminder) : resultFrom(response, body, reminder);
            if (response.status === 409 && (command.operation === 'task-done' || command.operation === 'task-delete')) {
              const current = body && typeof body === 'object' ? (body as { current?: unknown }).current : undefined;
              if (!isServerScheduledReminder(current)
                || (!hasCurrentRemoteProjection && !knownExplicitLifecycleCancellation)
                || !isExactLifecycleCancellationConflict(reminder, current)) {
                // A changed target must not turn this local lifecycle choice into
                // a rebased command against another schedule or task.
                result = { kind: 'rejected', code: 'remote-rejected' };
              } else {
                const confirmed = syncedReminder(current);
                const sentSequenceFloor = Math.max(
                  confirmed.intentSequence ?? 0,
                  knownBeforeDispatch?.intentSequence ?? 0,
                  command.intentSequence ?? 0,
                );
                knownSyncedRemindersRef.current.set(reminder.id, {
                  ...confirmed,
                  taskRevision: knownBeforeDispatch?.taskRevision,
                  linkedIntent: knownBeforeDispatch?.linkedIntent,
                  // Keep the server's validated schedule/version and never lower
                  // this installation's sent-sequence floor. The existing reducer
                  // then rebases the exact local cancellation from this baseline.
                  intentSequence: sentSequenceFloor,
                });
                persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
              }
            }
            if (result.kind === 'rejected' && isInvalidScheduleRejection(response, body)
              && command.operation === 'create' && linkedIntent && !knownBeforeDispatch?.confirmed
              && (!knownBeforeDispatch || !isRetiredReminder(knownBeforeDispatch))
              && command.scheduleId === undefined && command.expectedVersion === undefined) {
              rememberRejectedLinkedCreate(installationId, accountId, reminder, linkedIntent);
            }
            applyReminderResult(reminder.id, key, result);
            if (result.kind !== 'retryable'
              && sentPreprojectionUpdatesRef.current.get(reminder.id)?.dependentCancellationKey === key) {
              // Acknowledgement, rejection, or a 409 rebase has settled the exact
              // dependent cancellation. A retry must keep the proof instead.
              sentPreprojectionUpdatesRef.current.delete(reminder.id);
            }
            if (result.kind === 'success') {
              if (preparedKeyByReminderIdRef.current.get(reminder.id) === key) preparedKeyByReminderIdRef.current.delete(reminder.id);
              retryAttemptsRef.current.delete(key);
              const acknowledged = result.reminder?.kind === 'scheduled' ? result.reminder : reminder;
              if (!CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')) {
                knownSyncedRemindersRef.current.set(reminder.id, {
                  ...syncedReminder(acknowledged),
                  taskRevision: command.taskRevision,
                  linkedIntent: linkedIntent && { ...linkedIntent, awaitingReceipt: false },
                });
                retiredSyncedRemindersRef.current.delete(reminder.id);
                persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
                setConfirmedIds((current) => new Set([...current, reminder.id]));
              } else {
                // A cancellation is still an acknowledged remote identity. Keep it
                // so an enable/Undo/Reopen can target the existing schedule.
                const taskRevision = knownBeforeDispatch?.taskId === acknowledged.taskId ? knownBeforeDispatch?.taskRevision : undefined;
                knownSyncedRemindersRef.current.set(reminder.id, {
                  ...syncedReminder(acknowledged),
                  taskRevision,
                  linkedIntent: knownBeforeDispatch?.linkedIntent && { ...knownBeforeDispatch.linkedIntent, awaitingReceipt: false },
                });
                persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
                setConfirmedIds((current) => {
                  const next = new Set(current);
                  next.delete(reminder.id);
                  return next;
                });
              }
            } else if (result.kind === 'retryable') {
              retryCommand();
            } else if (command.operation === 'create'
              && knownSyncedRemindersRef.current.get(reminder.id)?.confirmed === false
              && knownSyncedRemindersRef.current.get(reminder.id)?.intentSequence === reminder.remote.intentSequence) {
              // A non-retryable response means this Create was not accepted. Its
              // provisional identity would otherwise block a later fresh intent.
              knownSyncedRemindersRef.current.delete(reminder.id);
              persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current);
            }
          });
        }).catch(retryCommand).finally(() => {
          // The update may finish after an N + 2 lifecycle cancellation has
          // started. Its completion is then stale, so only release proof that
          // has no exact dependent cancellation.
          const sentUpdate = sentPreprojectionUpdatesRef.current.get(reminder.id);
          if (sentUpdate?.idempotencyKey === key
            && sentUpdate.dependentCancellationKey === undefined
            // A retryable update remains the exact N + 1 proof while its
            // backoff is pending. A lifecycle cancellation may be created
            // before that timer releases the identical update for retry.
            && !retryBlockedRef.current.has(requestKey)) {
            sentPreprojectionUpdatesRef.current.delete(reminder.id);
          }
          commandControllersRef.current.delete(controller);
          inFlightRef.current.delete(requestKey);
          if (currentConnection(installationId, accountId)) {
            setInFlightReminders((current) => {
              // A stale completion must not clear a newer operation's pending state.
              if (current.get(reminder.id)?.idempotencyKey !== key) return current;
              const next = new Map(current);
              next.delete(reminder.id);
              return next;
            });
          }
        });
      }
    });
  }, [accountId, applyReminderResult, currentConnection, hasCurrentRemoteProjection, installationId, isSupersededScheduleReceipt, isSupersededTaskProof, pendingReminderOperations, persistLedger, retryRevision, runLedgerEffect, saveReminder, state.tasks, syncCoordinator, syncStatus, withLedger]);

  useEffect(() => {
    const retryWhenOnline = () => {
      retirementAttemptsRef.current.clear();
      setRetryRevision((revision) => revision + 1);
    };
    window.addEventListener('online', retryWhenOnline);
    return () => window.removeEventListener('online', retryWhenOnline);
  }, []);

  // Local data deletion removes reminder records before the worker can see a
  // normal cancellation intent. Retire identities attributable to this exact
  // account-installation pair, including a provisional Create that may be
  // acknowledged after the planner snapshot is cleared. Wait until the
  // planner has hydrated a stable snapshot.
  useEffect(() => {
    if (!installationId || !accountId || !hasCurrentRemoteProjection || persistence.kind !== 'ready') return;
    return runLedgerEffect(installationId, accountId, () => {
      const currentIds = new Set(reminders.filter((reminder): reminder is ScheduledReminderRecord => reminder.kind === 'scheduled').map((reminder) => reminder.id));
      const persistRetirementLedger = (retryKey: string, onPersisted?: () => void): boolean => {
        if (persistLedger(installationId, accountId, knownSyncedRemindersRef.current, retiredSyncedRemindersRef.current)) {
          ledgerWriteAttemptsRef.current.delete(retryKey);
          onPersisted?.();
          return true;
        }
        const attempt = ledgerWriteAttemptsRef.current.get(retryKey) ?? 0;
        if (attempt >= RETRY_DELAYS_MS.length) return false;
        ledgerWriteAttemptsRef.current.set(retryKey, attempt + 1);
        const timer = setTimeout(() => {
          retryTimersRef.current.delete(timer);
          void withLedger(installationId, accountId, () => { persistRetirementLedger(retryKey, onPersisted); }).catch(() => undefined);
        }, RETRY_DELAYS_MS[attempt]);
        retryTimersRef.current.add(timer);
        return false;
      };
      const candidates = new Map(knownSyncedRemindersRef.current);
      for (const [reminderId, retired] of retiredSyncedRemindersRef.current) {
        if (retired.pendingRetirement) candidates.set(reminderId, retired);
      }
      for (const [reminderId, candidate] of candidates) {
        if (currentIds.has(reminderId) || retiringReminderIdsRef.current.has(reminderId)) continue;
        const resumingRetirement = isRetiredReminder(candidate) && candidate.pendingRetirement === true;
        const retainedCancellation = !isRetiredReminder(candidate)
          ? getRetainedGuestCancellation(reminderId, accountId)
          : null;
        const explicitRetainedCancellation = !isRetiredReminder(candidate)
          && isExplicitRetainedCancellation(candidate, retainedCancellation);
        // An empty account projection may temporarily hide a guest reminder
        // without a user cancellation, deletion, or task lifecycle transition.
        // Its existing device schedule must remain intact until an explicit
        // move/retirement intent makes this absence authoritative.
        if (isGuestReminderRetained(reminderId) && !resumingRetirement && !explicitRetainedCancellation) continue;
        let known: SyncedReminder | RetiredReminder = candidate;
        if (!resumingRetirement) {
          const sequence = (candidate.intentSequence ?? 0) + 1;
          const floor: RetiredReminder = {
            id: reminderId,
            confirmed: true,
            active: false,
            retired: true,
            remoteExists: true,
            pendingRetirement: true,
            ...(candidate.scheduleId === undefined ? {} : { scheduleId: candidate.scheduleId }),
            ...(candidate.version === undefined ? {} : { version: candidate.version }),
            ...(candidate.occurrenceId === undefined ? {} : { occurrenceId: candidate.occurrenceId }),
            ...(candidate.taskId === undefined ? {} : { taskId: candidate.taskId }),
            ...(candidate.schedule === undefined ? {} : { schedule: { ...candidate.schedule } }),
            ...(explicitRetainedCancellation ? { retirementOperation: retainedCancellationOperation(retainedCancellation) } : {}),
            intentSequence: sequence,
          };
          const nextKnown = new Map(knownSyncedRemindersRef.current);
          const nextRetired = new Map(retiredSyncedRemindersRef.current);
          nextKnown.delete(reminderId);
          nextRetired.set(reminderId, floor);
          if (!persistLedger(installationId, accountId, nextKnown, nextRetired)) {
            const storageKey = `retire-floor:${retirementKey(candidate)}`;
            const writeAttempt = ledgerWriteAttemptsRef.current.get(storageKey) ?? 0;
            if (writeAttempt < RETRY_DELAYS_MS.length) {
              ledgerWriteAttemptsRef.current.set(storageKey, writeAttempt + 1);
              const timer = setTimeout(() => {
                retryTimersRef.current.delete(timer);
                if (currentConnection(installationId, accountId)) setRetryRevision((revision) => revision + 1);
              }, RETRY_DELAYS_MS[writeAttempt]);
              retryTimersRef.current.add(timer);
            }
            continue;
          }
          ledgerWriteAttemptsRef.current.delete(`retire-floor:${retirementKey(candidate)}`);
          knownSyncedRemindersRef.current = nextKnown;
          retiredSyncedRemindersRef.current = nextRetired;
          known = floor;
        }
        const knownKey = retirementKey(known);
        const attempt = retirementAttemptsRef.current.get(knownKey) ?? 0;
        if (attempt >= RETRY_DELAYS_MS.length) continue;
        retiringReminderIdsRef.current.add(reminderId);
        const sequence = known.intentSequence;
        const localKey = `retire:${knownKey}`;
        const requestKey = scopedIdempotencyKey(installationId, localKey);
        const controller = new AbortController();
        const retirementStillApplies = () => {
          const currentKnown = knownSyncedRemindersRef.current.get(reminderId);
          const currentFloor = retiredSyncedRemindersRef.current.get(reminderId);
          return currentKnown === known || (
            currentKnown?.confirmed === false && currentKnown.intentSequence === known.intentSequence
          ) || currentFloor === known;
        };
        const retryRetirement = () => {
          retirementAttemptsRef.current.set(knownKey, attempt + 1);
          const timer = setTimeout(() => {
            retryTimersRef.current.delete(timer);
            if (currentConnection(installationId, accountId)) setRetryRevision((revision) => revision + 1);
          }, RETRY_DELAYS_MS[attempt]);
          retryTimersRef.current.add(timer);
        };
        commandControllersRef.current.add(controller);
        const operation = isRetiredReminder(known) ? known.retirementOperation ?? 'cancel' : 'cancel';
        const command: RemoteCommand = {
          installationId,
          operation,
          reminderId,
          ...(known.taskId === undefined ? {} : { taskId: known.taskId }),
          ...(sequence === undefined ? {} : { intentSequence: sequence }),
          ...(known.scheduleId === undefined ? {} : { scheduleId: known.scheduleId }),
          ...(known.version === undefined ? {} : { expectedVersion: known.version }),
          ...(known.occurrenceId === undefined ? {} : { occurrenceId: known.occurrenceId }),
        };
        void fetch('/api/account/push/reminders/commands', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'Idempotency-Key': requestKey, 'X-TimeTag-Account': encodeURIComponent(accountId) },
          body: JSON.stringify(command),
          signal: controller.signal,
        }).then(async (response) => {
          let body: unknown = null;
          try { body = await response.json(); } catch { /* status remains authoritative */ }
          return withLedger(installationId, accountId, () => {
            if (controller.signal.aborted || !retirementStillApplies()) return;
            if (response.ok || (response.status === 422 && body && typeof body === 'object' && (body as { code?: unknown }).code === 'reminder_not_found')) {
              const serverReminder = body && typeof body === 'object' ? (body as { reminder?: unknown }).reminder : undefined;
              // Keep only the ordered cancellation identity. It is enough to
              // restore a portable copy above the server fence without retaining
              // reminder fields or a schedule in the active ledger.
              const acknowledged = isServerScheduledReminder(serverReminder) && serverReminder.id === reminderId
                ? syncedReminder(serverReminder)
                : known;
              retiredSyncedRemindersRef.current.set(reminderId, {
                id: reminderId,
                confirmed: true,
                active: false,
                retired: true,
                remoteExists: response.ok,
                pendingRetirement: false,
                ...(response.ok && acknowledged.scheduleId !== undefined ? { scheduleId: acknowledged.scheduleId } : {}),
                ...(response.ok && acknowledged.version !== undefined ? { version: acknowledged.version } : {}),
                ...(response.ok && acknowledged.occurrenceId !== undefined ? { occurrenceId: acknowledged.occurrenceId } : {}),
                ...(sequence === undefined ? {} : { intentSequence: sequence }),
              });
              knownSyncedRemindersRef.current.delete(reminderId);
              retirementAttemptsRef.current.delete(knownKey);
              persistRetirementLedger(`retire-complete:${knownKey}`);
              setConfirmedIds((current) => {
                const next = new Set(current);
                next.delete(reminderId);
                return next;
              });
              return;
            }
            const current = body && typeof body === 'object' ? (body as { current?: unknown }).current : undefined;
            if (response.status === 409 && isServerScheduledReminder(current) && current.id === reminderId) {
              const currentSequence = current.remote.intentSequence;
              const lifecycleFloor: RetiredReminder | null = isRetiredReminder(known)
                && (known.retirementOperation === 'task-done' || known.retirementOperation === 'task-delete')
                ? known
                : null;
              const manualFloor: RetiredReminder | null = isRetiredReminder(known)
                && known.retirementOperation === 'cancel'
                ? known
                : null;
              const exactFloor: RetiredReminder | null = lifecycleFloor ?? manualFloor;
              const canRefreshRetirement = exactFloor !== null
                && exactFloor.active === false
                && exactFloor.scheduleId !== undefined
                && exactFloor.schedule !== undefined
                && current.remote.state === 'active'
                && current.taskId === exactFloor.taskId
                && current.remote.scheduleId === exactFloor.scheduleId
                && sameSchedule(exactFloor.schedule, current.schedule)
                && sequence !== undefined
                && (currentSequence === undefined || currentSequence < sequence);
              if (exactFloor !== null && !canRefreshRetirement) {
                // A 409 may expose a reassignment, a new schedule, or a newer
                // intent. Keep the old floor as a non-dispatching receipt rather
                // than degrading it into a manual cancellation against that record.
                retiredSyncedRemindersRef.current.set(reminderId, {
                  ...exactFloor,
                  pendingRetirement: false,
                  remoteExists: true,
                });
                knownSyncedRemindersRef.current.delete(reminderId);
                retirementAttemptsRef.current.delete(knownKey);
                persistRetirementLedger(`retire-conflict-rejected:${knownKey}`);
                return;
              }
              const refreshed = syncedReminder(current);
              retiredSyncedRemindersRef.current.set(reminderId, {
                ...(exactFloor !== null ? {
                  ...exactFloor,
                  version: refreshed.version,
                  occurrenceId: refreshed.occurrenceId,
                  // Preserve the operation and original task/schedule identity;
                  // only the server's concurrency token may advance on retry.
                  ...(lifecycleFloor !== null ? { retirementOperation: lifecycleFloor.retirementOperation } : {}),
                } : refreshed),
                active: false,
                retired: true,
                remoteExists: true,
                pendingRetirement: true,
                ...(sequence === undefined ? {} : { intentSequence: sequence }),
              });
              knownSyncedRemindersRef.current.delete(reminderId);
              // A retry must observe its refreshed floor after a reload. Do not
              // issue it until that exact operation and identity are durable.
              persistRetirementLedger(`retire-conflict:${knownKey}`, retryRetirement);
              return;
            }
            const retryable = response.status === 409 || response.status === 408 || response.status === 429 || response.status >= 500;
            if (!retryable) return;
            retryRetirement();
          });
        }).catch(() => {
          if (!currentConnection(installationId, accountId) || !retirementStillApplies()) return;
          retryRetirement();
        }).finally(() => {
          commandControllersRef.current.delete(controller);
          if (currentConnection(installationId, accountId)) retiringReminderIdsRef.current.delete(reminderId);
        });
      }
    });
  }, [accountId, currentConnection, getRetainedGuestCancellation, guestReminderRetentionVersion, hasCurrentRemoteProjection, installationId, isGuestReminderRetained, persistence.kind, persistLedger, reminders, retryRevision, runLedgerEffect, withLedger]);

  const quietUntil = useMemo(() => focusQuietUntil(state.tasks, focusMode), [focusMode, state.tasks]);
  useEffect(() => {
    if (!installationId || !accountId) return;
    if (focusValueRef.current === quietUntil) return;
    focusValueRef.current = quietUntil;
    const key = `focus:${installationId}:${crypto.randomUUID()}`;
    const retryKey = quietUntil ?? 'clear';
    focusQueueRef.current = focusQueueRef.current.catch(() => undefined).then(async () => {
      if (!currentConnection(installationId, accountId)) return;
      const response = await fetch(`/api/account/push/focus/${encodeURIComponent(installationId)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json', 'Idempotency-Key': key, 'X-TimeTag-Account': encodeURIComponent(accountId) }, body: JSON.stringify({ quietUntil }),
      });
      if (response.ok) {
        focusRetriesRef.current.delete(retryKey);
        return;
      }
      throw new Error('focus-unavailable');
    }).catch(() => {
      // Focus is advisory; a failed update must not change local delivery.
      if (!currentConnection(installationId, accountId)) return;
      focusValueRef.current = undefined;
      const attempt = focusRetriesRef.current.get(retryKey) ?? 0;
      if (attempt >= FOCUS_RETRY_DELAYS_MS.length) return;
      focusRetriesRef.current.set(retryKey, attempt + 1);
      const timer = setTimeout(() => {
        retryTimersRef.current.delete(timer);
        if (currentConnection(installationId, accountId)) setRetryRevision((revision) => revision + 1);
      }, FOCUS_RETRY_DELAYS_MS[attempt]);
      retryTimersRef.current.add(timer);
    });
  }, [accountId, currentConnection, installationId, quietUntil, retryRevision]);

  const remotelyScheduledReminderIds = useMemo(() => new Set([...confirmedIds].filter((id) => reminders.some((reminder) => {
    if (reminder.id !== id || reminder.kind !== 'scheduled' || !reminder.enabled || reminder.deleted) return false;
    const known = knownSyncedRemindersRef.current.get(id);
    return known !== undefined && hasReconciliationIdentity(known) && known.active && reminder.remote.state === 'active'
      && (known.taskId === undefined || known.taskRevision !== undefined)
      && sameSchedule(known.schedule, reminder.schedule)
      && known.taskId === reminder.taskId
      && !(syncStatus.uid === accountId && isSupersededTaskProof(known.taskId, known.taskRevision));
  }))), [accountId, confirmedIds, isSupersededTaskProof, reminders, syncStatus]);
  const pendingReminderKeys = useMemo(() => {
    const keys = new Map<string, string>();
    if (!installationId || !accountId) return keys;
    // Expose only this installation-account's keys; rows compare the exact key before showing pending.
    inFlightReminders.forEach((operation, reminderId) => {
      if (operation.installationId === installationId && operation.accountId === accountId) keys.set(reminderId, operation.idempotencyKey);
    });
    return keys;
  }, [accountId, inFlightReminders, installationId]);
  return { remotelyScheduledReminderIds, pendingReminderKeys };
}
