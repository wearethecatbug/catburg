import {
  buildReminderSchedule,
  nextFutureOccurrence,
  type ReminderCadence,
  type ReminderRecord,
  type ScheduledReminderRecord,
} from '@/domain/reminder.contract';
import { reminderText } from '@/features/language/reminderResources';

export interface ReminderDraftInput {
  id: string;
  title: string;
  taskId?: string;
  cadence: ReminderCadence;
  missingDatePolicy?: import('@/domain/reminder.contract').MissingDatePolicy;
  /** Stable user-selected ordinal for a calendar cadence. */
  anchorDate?: string;
  localDate: string;
  localTime: string;
  timeZone: string;
  nowIso: string;
  idempotencyKey: string;
}

export const MAX_REMINDER_TITLE_LENGTH = 10_000;

export type ReminderDraftResult =
  | { ok: true; reminder: ScheduledReminderRecord; preservesDeliveryReceipt: boolean }
  | { ok: false; message: string };

function withoutDeliveryReceipt(record: ScheduledReminderRecord) {
  const value = { ...record };
  delete value.lastFiredOccurrenceId;
  delete value.lastFiredAt;
  delete value.snoozeConsumedOccurrenceId;
  return value;
}

/**
 * Compares the user-owned recurrence intent. nextOccurrenceAt is a derived
 * cursor, so a delivery advance must not look like a user reschedule.
 */
export function sameReminderScheduleIntent(left: ScheduledReminderRecord['schedule'], right: ScheduledReminderRecord['schedule']) {
  return left.cadence === right.cadence
    && left.localDate === right.localDate
    && left.localTime === right.localTime
    && left.timeZone === right.timeZone
    && left.anchorDate === right.anchorDate
    && left.missingDatePolicy === right.missingDatePolicy;
}

/**
 * Rebases an editor save over a concurrently persisted firing receipt without
 * allowing the receipt to survive a schedule or owner reset.
 */
export function rebaseReminderEditorSave(
  record: ScheduledReminderRecord,
  expected: ScheduledReminderRecord,
  current: ScheduledReminderRecord,
  preservesDeliveryReceipt = false,
): { record: ScheduledReminderRecord; expected: ScheduledReminderRecord } | null {
  if (JSON.stringify(withoutDeliveryReceipt(current)) !== JSON.stringify(withoutDeliveryReceipt(expected))) return null;
  const draftWithoutReceipt = withoutDeliveryReceipt(record);
  const keepsReceipt = record.taskId === expected.taskId
    && (sameReminderScheduleIntent(record.schedule, expected.schedule) || preservesDeliveryReceipt);
  return {
    record: keepsReceipt
      ? {
        ...draftWithoutReceipt,
        ...(current.lastFiredOccurrenceId === undefined ? {} : { lastFiredOccurrenceId: current.lastFiredOccurrenceId }),
        ...(current.lastFiredAt === undefined ? {} : { lastFiredAt: current.lastFiredAt }),
        ...(current.snoozeConsumedOccurrenceId === undefined ? {} : { snoozeConsumedOccurrenceId: current.snoozeConsumedOccurrenceId }),
      }
      : draftWithoutReceipt,
    expected: current,
  };
}

/** Pure bridge from the form's wall-clock fields to the shared reminder contract. */
export function buildReminderDraft(input: ReminderDraftInput, existing?: ReminderRecord): ReminderDraftResult {
  if (existing?.kind === 'legacy-marker') return { ok: false, message: 'This older reminder cannot be edited as a schedule.' };
  const unchangedLegacyTitle = typeof existing?.title === 'string'
    && existing.title.length > MAX_REMINDER_TITLE_LENGTH
    && input.title === existing.title;
  const title = unchangedLegacyTitle ? existing.title : typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) return { ok: false, message: 'Enter a reminder.' };
  if (!unchangedLegacyTitle && title.length > MAX_REMINDER_TITLE_LENGTH) return { ok: false, message: 'A reminder title is too long.' };
  const preserveExistingAnchor = existing?.kind === 'scheduled'
    && (input.cadence === 'monthly' || input.cadence === 'yearly')
    && existing.schedule.cadence === input.cadence
    && existing.schedule.localDate === input.localDate;
  const anchoredInput: ReminderDraftInput = {
    ...input,
    ...(input.anchorDate !== undefined ? {} : preserveExistingAnchor && existing?.kind === 'scheduled' && existing.schedule.anchorDate !== undefined
      ? { anchorDate: existing.schedule.anchorDate }
      : {}),
  };
  const changedMissingDatePolicy = existing?.kind === 'scheduled'
    && (anchoredInput.cadence === 'monthly' || anchoredInput.cadence === 'yearly')
    && existing.schedule.cadence === anchoredInput.cadence
    && existing.schedule.missingDatePolicy !== anchoredInput.missingDatePolicy;
  // A policy change can make a skipped occurrence eligible again. Search from
  // the stable user-selected anchor rather than from the previously persisted
  // future occurrence, which may already have skipped that calendar month.
  const scheduleInput = changedMissingDatePolicy && anchoredInput.anchorDate !== undefined
    ? { ...anchoredInput, localDate: anchoredInput.anchorDate }
    : anchoredInput;
  const sameWallSchedule = existing?.kind === 'scheduled'
    && existing.schedule.cadence === anchoredInput.cadence
    && existing.schedule.localDate === anchoredInput.localDate
    && existing.schedule.localTime === anchoredInput.localTime
    && existing.schedule.timeZone === anchoredInput.timeZone
    && existing.schedule.anchorDate === anchoredInput.anchorDate
    && existing.schedule.missingDatePolicy === anchoredInput.missingDatePolicy;
  // A task relink does not change the selected wall-clock occurrence. In
  // particular, keep a persisted later fall-back-fold instant instead of
  // resolving the ambiguous local time again. Receipt preservation remains
  // intentionally stricter below because the owner did change.
  const unchangedSchedule = sameWallSchedule && existing.taskId === anchoredInput.taskId;
  const schedule = sameWallSchedule
    ? nextFutureOccurrence(existing.schedule, input.nowIso)
    : buildReminderSchedule(scheduleInput, input.nowIso);
  if (!schedule) return { ok: false, message: 'Choose a valid future date, time, and time zone.' };
  const existingRemote = existing?.remote;
  // A local draft has no server schedule identity yet. It must stay a Create
  // even if the user edits it before a real receipt arrives.
  // A disabled/cancelled record can still be annotated locally, but editing it
  // must not replace its outstanding cancellation with a new create/update.
  // Only an explicit enable action is allowed to issue a fresh scheduling intent.
  const preserveRemoteIntent = existing?.kind === 'scheduled' && (!existing.enabled || existing.deleted);
  const operation = existing?.remote.scheduleId === undefined ? 'create' : 'update';
  const reminder: ScheduledReminderRecord = {
      id: input.id,
      title,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      enabled: existing?.kind === 'scheduled' ? existing.enabled : true,
      ...(existing?.kind === 'scheduled' && existing.deleted ? { deleted: true } : {}),
      ...(existing?.kind === 'scheduled' && unchangedSchedule ? {
        ...(existing.snoozedUntil === undefined ? {} : { snoozedUntil: existing.snoozedUntil }),
        ...(existing.lastFiredOccurrenceId === undefined ? {} : { lastFiredOccurrenceId: existing.lastFiredOccurrenceId }),
        ...(existing.lastFiredAt === undefined ? {} : { lastFiredAt: existing.lastFiredAt }),
        ...(existing.snoozedForOccurrenceId === undefined ? {} : { snoozedForOccurrenceId: existing.snoozedForOccurrenceId }),
        ...(existing.snoozeConsumedOccurrenceId === undefined ? {} : { snoozeConsumedOccurrenceId: existing.snoozeConsumedOccurrenceId }),
      } : {}),
      kind: 'scheduled',
      schedule,
      remote: preserveRemoteIntent && existing?.kind === 'scheduled'
        ? existing.remote
        : {
            state: 'pending',
            pendingOperation: operation,
            idempotencyKey: input.idempotencyKey,
            intentSequence: (existingRemote?.intentSequence ?? 0) + 1,
            issuedAt: input.nowIso,
            ...(existingRemote?.scheduleId !== undefined ? { scheduleId: existingRemote.scheduleId } : {}),
            ...(existingRemote?.version !== undefined ? { version: existingRemote.version } : {}),
            ...(existingRemote?.occurrenceId !== undefined ? { occurrenceId: existingRemote.occurrenceId } : {}),
          },
  };
  return {
    ok: true,
    reminder,
    preservesDeliveryReceipt: Boolean(unchangedSchedule),
  };
}

/** Creates a transport-safe local intent without pretending a server delivered it. */
export function buildReminderEnabled(record: ScheduledReminderRecord, enabled: boolean, nowIso: string, idempotencyKey: string): ScheduledReminderRecord | null {
  if (!enabled) return buildReminderCancellation(record, nowIso, idempotencyKey);
  const schedule = nextFutureOccurrence(record.schedule, nowIso);
  if (!schedule) return null;
  return {
    ...record,
    enabled: true,
    deleted: false,
    snoozedUntil: undefined,
    schedule,
    remote: {
      ...record.remote,
      state: 'pending',
      pendingOperation: record.remote.scheduleId === undefined ? 'create' : 'update',
      idempotencyKey,
      intentSequence: (record.remote.intentSequence ?? 0) + 1,
      issuedAt: nowIso,
    },
  };
}

/** Hides a reminder locally while retaining its cancellation intent for a future transport. */
export function buildReminderDeletion(record: ScheduledReminderRecord, nowIso: string, idempotencyKey: string): ScheduledReminderRecord {
  return { ...buildReminderCancellation(record, nowIso, idempotencyKey), deleted: true };
}

/** Snooze changes only the next locally observed occurrence, never the recurrence anchor. */
export function buildReminderSnooze(record: ScheduledReminderRecord, nowIso: string, _idempotencyKey: string): ScheduledReminderRecord {
  const now = Date.parse(nowIso);
  const snoozedUntil = new Date((Number.isFinite(now) ? now : Date.now()) + 10 * 60_000).toISOString();
  return {
    ...record,
    enabled: true,
    deleted: false,
    snoozedUntil,
    snoozedForOccurrenceId: record.lastFiredOccurrenceId ?? record.remote.occurrenceId ?? `server:${record.id}:${record.schedule.nextOccurrenceAt}`,
    // Snooze is a device-only occurrence. It intentionally preserves an
    // already-active remote schedule and never turns an unchanged schedule
    // into an update carrying a past once occurrence.
    remote: record.remote,
  };
}

export function buildReminderCancellation(record: ScheduledReminderRecord, nowIso: string, idempotencyKey: string): ScheduledReminderRecord {
  return {
    ...record,
    enabled: false,
    remote: {
      ...record.remote,
      state: 'pending',
      pendingOperation: 'cancel',
      idempotencyKey,
      intentSequence: (record.remote.intentSequence ?? 0) + 1,
      issuedAt: nowIso,
    },
  };
}

type ReminderStatusCopy = Pick<ReturnType<typeof reminderText>['reminder'],
  'statusLegacy' | 'statusCancellationPending' | 'statusRestorationPending' | 'statusSavedLocally' | 'statusSavedLocallyExhausted' | 'statusSyncPending' | 'statusConfirmed' | 'statusCancelled' | 'statusFailed' | 'alreadyDelivered'>;

/**
 * Create and update become server-facing only while their confirmed
 * installation has an actual request in flight. This keeps local retries and
 * unsynced reminders truthful while preserving lifecycle status wording.
 */
export function reminderStatusText(
  record: ReminderRecord,
  copy: ReminderStatusCopy = reminderText('en').reminder,
  pendingRemoteReminderKeys?: ReadonlyMap<string, string>,
  localDeliveryAvailable?: boolean,
): string {
  if (record.kind === 'legacy-marker') return copy.statusLegacy;
  if (record.remote.state === 'pending') {
    const localSavedStatus = localDeliveryAvailable === false ? copy.statusSavedLocallyExhausted : copy.statusSavedLocally;
    return record.remote.pendingOperation === 'cancel' || record.remote.pendingOperation === 'task-done' || record.remote.pendingOperation === 'task-delete'
      ? copy.statusCancellationPending
      : record.remote.pendingOperation === 'task-reopen' || record.remote.pendingOperation === 'task-undo-delete'
        ? copy.statusRestorationPending
        : record.remote.pendingOperation === 'create' || record.remote.pendingOperation === 'update'
          ? record.remote.idempotencyKey !== undefined && pendingRemoteReminderKeys?.get(record.id) === record.remote.idempotencyKey
            ? copy.statusSyncPending
            : localSavedStatus
          : localSavedStatus;
  }
  // Account sync may project an accepted remote state before this browser has
  // the exact schedule revision accepted for its own push installation. Keep
  // that local state truthful rather than claiming a delivery confirmation.
  if (record.remote.state === 'active') {
    return record.remote.scheduleId !== undefined && record.remote.version !== undefined
      ? copy.statusConfirmed
      : localDeliveryAvailable === false ? copy.statusSavedLocallyExhausted : copy.statusSavedLocally;
  }
  if (record.remote.state === 'cancelled') return copy.statusCancelled;
  if (record.remote.state === 'failed') return copy.statusFailed;
  return copy.alreadyDelivered;
}
