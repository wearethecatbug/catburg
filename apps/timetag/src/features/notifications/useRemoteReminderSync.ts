'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReminderCommandResult, ReminderSchedule, ScheduledReminderRecord } from '@/domain/reminder.contract';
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
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;

type RemoteOperation = 'create' | 'update' | 'cancel' | 'task-done' | 'task-delete' | 'task-undo-delete' | 'task-reopen';

type RemoteCommand = {
  installationId: string;
  operation: RemoteOperation;
  reminderId: string;
  taskId?: string;
  expectedVersion?: number;
  intentSequence?: number;
  scheduleId?: string;
  occurrenceId?: string;
  schedule?: ReminderSchedule;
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
    ...(reminder.taskId === undefined ? {} : { taskId: reminder.taskId }),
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
  return {
    ...local,
    // Task lifecycle cancellation is a temporary delivery suspension. The
    // server records it as disabled/deleted, but the local preference and
    // tombstone determine whether a later Reopen/Undo is eligible.
    ...(automatedCancellation ? {} : { enabled: server.enabled, deleted: server.deleted }),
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
  if (response.status >= 500 || response.status === 408 || response.status === 429) return { kind: 'retryable', code: 'timeout' };
  return { kind: 'rejected', code: 'remote-rejected' };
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

function readSyncedIds(installationId: string): Set<string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(INSTALLATION_SYNC_STORAGE_KEY) ?? 'null') as { installationId?: unknown; reminderIds?: unknown } | null;
    return parsed?.installationId === installationId && Array.isArray(parsed.reminderIds) && parsed.reminderIds.every((id) => typeof id === 'string')
      ? new Set(parsed.reminderIds) : new Set();
  } catch { return new Set(); }
}

function writeSyncedIds(installationId: string, reminderIds: ReadonlySet<string>) {
  try { window.localStorage.setItem(INSTALLATION_SYNC_STORAGE_KEY, JSON.stringify({ installationId, reminderIds: [...reminderIds] })); } catch { /* storage is an optimization only */ }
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
export function useRemoteReminderSync(installationId: string | null, focusMode: boolean): ReadonlySet<string> {
  const { state, reminders, pendingReminderOperations, applyReminderResult, saveReminder } = useTasks();
  const [confirmedIds, setConfirmedIds] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);
  const installationRef = useRef<string | null>(installationId);
  const inFlightRef = useRef(new Set<string>());
  const currentPendingKeyByIdRef = useRef(new Map<string, string | undefined>());
  const preparedKeyByReminderIdRef = useRef(new Map<string, string>());
  const knownSyncedIdsRef = useRef(new Set<string>());
  const commandControllersRef = useRef(new Set<AbortController>());
  const focusValueRef = useRef<string | null | undefined>(undefined);
  const focusQueueRef = useRef(Promise.resolve());
  const retryAttemptsRef = useRef(new Map<string, number>());
  const retryBlockedRef = useRef(new Set<string>());
  const retryTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [retryRevision, setRetryRevision] = useState(0);
  currentPendingKeyByIdRef.current = new Map(reminders.filter((reminder): reminder is ScheduledReminderRecord => reminder.kind === 'scheduled').map((reminder) => [reminder.id, reminder.remote.idempotencyKey]));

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

  useEffect(() => {
    installationRef.current = installationId;
    commandControllersRef.current.forEach((controller) => controller.abort());
    commandControllersRef.current.clear();
    inFlightRef.current.clear();
    retryBlockedRef.current.clear();
    preparedKeyByReminderIdRef.current.clear();
    knownSyncedIdsRef.current = installationId ? readSyncedIds(installationId) : new Set();
    focusValueRef.current = undefined;
    setConfirmedIds(new Set(knownSyncedIdsRef.current));
  }, [installationId]);

  // A backend schedule belongs to exactly one installation. Unsynced active
  // records (or edits restored on a new installation) start with Create even
  // when their snapshot still contains another device's scheduleId/version.
  useEffect(() => {
    if (!installationId) return;
    for (const reminder of reminders) {
      if (reminder.kind !== 'scheduled' || !reminder.enabled || CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')) continue;
      const mustCreate = reminder.remote.state === 'active' || (reminder.remote.state === 'pending' && reminder.remote.pendingOperation !== 'create');
      const preparedKey = preparedKeyByReminderIdRef.current.get(reminder.id);
      if (preparedKey !== undefined && preparedKey !== reminder.remote.idempotencyKey && knownSyncedIdsRef.current.has(reminder.id)) {
        // A later local edit superseded our prepared Create. It belongs to the
        // already-known installation and must retain its update/restore intent.
        preparedKeyByReminderIdRef.current.delete(reminder.id);
      }
      if (!mustCreate || knownSyncedIdsRef.current.has(reminder.id) || preparedKeyByReminderIdRef.current.has(reminder.id)) continue;
      const sequence = (reminder.remote.intentSequence ?? 0) + 1;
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
          idempotencyKey: `create:${reminder.id}:${sequence}`,
          issuedAt,
        },
      };
      if (saveReminder(pending, reminder)) preparedKeyByReminderIdRef.current.set(reminder.id, pending.remote.idempotencyKey!);
    }
  }, [installationId, reminders, saveReminder]);

  useEffect(() => {
    if (!installationId) return;
    for (const reminder of pendingReminderOperations) {
      if (reminder.kind !== 'scheduled') continue;
      const key = reminder.remote.idempotencyKey;
      const preparedKey = preparedKeyByReminderIdRef.current.get(reminder.id);
      // The preparation effect runs before this effect. Do not leak an old
      // installation's pending update while React is committing its Create.
      if (preparedKey !== undefined && preparedKey !== key) continue;
      const command = key && IDEMPOTENCY_KEY.test(key) ? commandFor(installationId, reminder) : null;
      const requestKey = key ? scopedIdempotencyKey(installationId, key) : '';
      if (!key || !command || inFlightRef.current.has(requestKey) || retryBlockedRef.current.has(requestKey)) continue;
      inFlightRef.current.add(requestKey);
      const controller = new AbortController();
      commandControllersRef.current.add(controller);
      void fetch('/api/account/push/reminders/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': requestKey },
        body: JSON.stringify(command),
        signal: controller.signal,
      }).then(async (response) => {
        let body: unknown = null;
        try { body = await response.json(); } catch { /* the status still determines the result */ }
        if (!mountedRef.current || installationRef.current !== installationId || currentPendingKeyByIdRef.current.get(reminder.id) !== key) return;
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
        const result = rejectedNotFound && CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')
          ? cancellationWithoutRemote(reminder) : resultFrom(response, body, reminder);
        applyReminderResult(reminder.id, key, result);
        if (result.kind === 'success') {
          if (preparedKeyByReminderIdRef.current.get(reminder.id) === key) preparedKeyByReminderIdRef.current.delete(reminder.id);
          retryAttemptsRef.current.delete(key);
          if (!CANCELLING_OPERATIONS.has(reminder.remote.pendingOperation ?? '')) {
            knownSyncedIdsRef.current.add(reminder.id);
            writeSyncedIds(installationId, knownSyncedIdsRef.current);
            setConfirmedIds((current) => new Set([...current, reminder.id]));
          } else {
            // A cancellation is still an acknowledged remote identity. Keep it
            // so an enable/Undo/Reopen can target the existing schedule.
            writeSyncedIds(installationId, knownSyncedIdsRef.current);
            setConfirmedIds((current) => {
              const next = new Set(current);
              next.delete(reminder.id);
              return next;
            });
          }
        } else if (result.kind === 'retryable') {
          const attempt = retryAttemptsRef.current.get(key) ?? 0;
          retryAttemptsRef.current.set(key, attempt + 1);
          retryBlockedRef.current.add(requestKey);
          const timer = setTimeout(() => {
            retryTimersRef.current.delete(timer);
            retryBlockedRef.current.delete(requestKey);
            if (mountedRef.current && installationRef.current === installationId) setRetryRevision((revision) => revision + 1);
          }, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
          retryTimersRef.current.add(timer);
        }
      }).catch(() => {
        const attempt = retryAttemptsRef.current.get(key) ?? 0;
        retryAttemptsRef.current.set(key, attempt + 1);
        retryBlockedRef.current.add(requestKey);
        const timer = setTimeout(() => {
          retryTimersRef.current.delete(timer);
          retryBlockedRef.current.delete(requestKey);
          if (mountedRef.current && installationRef.current === installationId) setRetryRevision((revision) => revision + 1);
        }, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
        retryTimersRef.current.add(timer);
      }).finally(() => {
        commandControllersRef.current.delete(controller);
        inFlightRef.current.delete(requestKey);
      });
    }
  }, [applyReminderResult, installationId, pendingReminderOperations, retryRevision, saveReminder]);

  useEffect(() => {
    const retryWhenOnline = () => setRetryRevision((revision) => revision + 1);
    window.addEventListener('online', retryWhenOnline);
    return () => window.removeEventListener('online', retryWhenOnline);
  }, []);

  const quietUntil = useMemo(() => focusQuietUntil(state.tasks, focusMode), [focusMode, state.tasks]);
  useEffect(() => {
    if (!installationId) return;
    if (focusValueRef.current === quietUntil) return;
    focusValueRef.current = quietUntil;
    const key = `focus:${installationId}:${crypto.randomUUID()}`;
    focusQueueRef.current = focusQueueRef.current.catch(() => undefined).then(async () => {
      if (!mountedRef.current || installationRef.current !== installationId) return;
      const response = await fetch(`/api/account/push/focus/${encodeURIComponent(installationId)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ quietUntil }),
      });
      if (!response.ok && installationRef.current === installationId) focusValueRef.current = undefined;
    }).catch(() => {
      // Focus is advisory; a failed update must not change local delivery.
      if (installationRef.current === installationId) focusValueRef.current = undefined;
    });
  }, [installationId, quietUntil]);

  return useMemo(() => new Set([...confirmedIds].filter((id) => reminders.some((reminder) => reminder.id === id && reminder.kind === 'scheduled' && reminder.remote.state === 'active' && reminder.enabled))), [confirmedIds, reminders]);
}
