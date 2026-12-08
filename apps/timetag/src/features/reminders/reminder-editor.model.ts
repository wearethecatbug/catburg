import {
  buildReminderSchedule,
  nextFutureOccurrence,
  type ReminderCadence,
  type ReminderRecord,
  type ScheduledReminderRecord,
} from '@/domain/reminder.contract';

export interface ReminderDraftInput {
  id: string;
  taskId?: string;
  cadence: ReminderCadence;
  localDate: string;
  localTime: string;
  timeZone: string;
  nowIso: string;
  idempotencyKey: string;
}

export type ReminderDraftResult =
  | { ok: true; reminder: ScheduledReminderRecord }
  | { ok: false; message: string };

/** Pure bridge from the form's wall-clock fields to the shared reminder contract. */
export function buildReminderDraft(input: ReminderDraftInput, existing?: ReminderRecord): ReminderDraftResult {
  if (existing?.kind === 'legacy-marker') return { ok: false, message: 'This older reminder cannot be edited as a schedule.' };
  const unchangedSchedule = existing?.kind === 'scheduled'
    && existing.schedule.cadence === input.cadence
    && existing.schedule.localDate === input.localDate
    && existing.schedule.localTime === input.localTime
    && existing.schedule.timeZone === input.timeZone;
  const schedule = unchangedSchedule
    ? nextFutureOccurrence(existing.schedule, input.nowIso)
    : buildReminderSchedule(input, input.nowIso);
  if (!schedule) return { ok: false, message: 'Choose a valid future date, time, and time zone.' };
  const existingRemote = existing?.remote;
  // A local draft has no server schedule identity yet. It must stay a Create
  // even if the user edits it before a real receipt arrives.
  const operation = existing?.remote.scheduleId === undefined ? 'create' : 'update';
  return {
    ok: true,
    reminder: {
      id: input.id,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      enabled: true,
      kind: 'scheduled',
      schedule,
      remote: {
        state: 'pending',
        pendingOperation: operation,
        idempotencyKey: input.idempotencyKey,
        intentSequence: (existingRemote?.intentSequence ?? 0) + 1,
        issuedAt: input.nowIso,
        ...(existingRemote?.scheduleId !== undefined ? { scheduleId: existingRemote.scheduleId } : {}),
        ...(existingRemote?.version !== undefined ? { version: existingRemote.version } : {}),
        ...(existingRemote?.occurrenceId !== undefined ? { occurrenceId: existingRemote.occurrenceId } : {}),
      },
    },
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

export function reminderStatusText(record: ReminderRecord): string {
  if (record.kind === 'legacy-marker') return 'Existing reminder marker';
  if (record.remote.state === 'pending') {
    return record.remote.pendingOperation === 'cancel' || record.remote.pendingOperation === 'task-done' || record.remote.pendingOperation === 'task-delete'
      ? 'Cancellation pending'
      : record.remote.pendingOperation === 'task-reopen' || record.remote.pendingOperation === 'task-undo-delete'
        ? 'Restoration pending server confirmation'
      : 'Saved locally — awaiting server confirmation';
  }
  if (record.remote.state === 'active') return 'Confirmed';
  if (record.remote.state === 'cancelled') return 'Cancelled';
  if (record.remote.state === 'failed') return 'Failed';
  return 'Already delivered';
}
