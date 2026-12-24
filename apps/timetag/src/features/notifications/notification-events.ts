import { nextFutureOccurrence, type ReminderRecord, type ReminderSchedule, type ScheduledReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import { reminderText } from '@/features/language/reminderResources';

export type AlertEventKind = 'timer-ended' | 'pomodoro-break-ended' | 'reminder-due';

export interface LocalAlertEvent {
  id: string;
  kind: AlertEventKind;
  taskId?: string;
  reminderId?: string;
  occurredAt?: string;
  title: string;
  soundAllowed: boolean;
  focusQuiet: boolean;
}

/** Derives one logical event from an authoritative timer state transition. */
export function deriveTimerAlertEvents(
  previous: readonly Task[],
  current: readonly Task[],
  boundaries?: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[],
  durationPauseAtByTask?: ReadonlyMap<string, string>,
  language = 'en',
): LocalAlertEvent[] {
  const text = reminderText(language).notification;
  const before = new Map(previous.map((task) => [task.id, task]));
  return current.flatMap<LocalAlertEvent>((task) => {
    const prior = before.get(task.id);
    if (!prior || task.status !== 'active') return [];
    const soundAllowed = task.timerControls?.autoPlay ?? task.pomodoro?.autoPlay ?? false;
    const priorAnchor = Date.parse(prior.lastTimerUpdateAt ?? '');
    const sameDurationEpoch = (
      prior.status === 'active' &&
      prior.timerMode === 'duration' &&
      prior.timerStatus === 'running' &&
      task.timerMode === 'duration' &&
      prior.updatedAt === task.updatedAt
    );
    const pauseSample = durationPauseAtByTask?.get(task.id);
    const hasAuthoritativePauseSample = (
      prior.status === 'active' &&
      prior.timerMode === 'duration' &&
      prior.timerStatus === 'running' &&
      task.timerMode === 'duration' &&
      task.timerStatus === 'paused' &&
      pauseSample === task.updatedAt
    );
    const currentAnchor = Date.parse(
      sameDurationEpoch && (task.timerStatus === 'running' || task.timerStatus === 'expired')
        ? task.lastTimerUpdateAt ?? ''
        : hasAuthoritativePauseSample ? pauseSample ?? '' : '',
    );
    const elapsed = Number.isFinite(priorAnchor) && Number.isFinite(currentAnchor) ? currentAnchor - priorAnchor : 0;
    if ((sameDurationEpoch || hasAuthoritativePauseSample) && prior.remainingSec > 0 && (task.remainingSec <= 0 || (prior.timerControls?.autoReset === true && elapsed >= prior.remainingSec * 1000))) {
      const resetOffsetSec = prior.timerControls?.autoReset && task.originalDurationSec > 0
        ? prior.remainingSec + Math.floor(Math.max(0, elapsed / 1000 - prior.remainingSec) / task.originalDurationSec) * task.originalDurationSec
        : prior.remainingSec;
      const boundary = Number.isFinite(priorAnchor) ? new Date(priorAnchor + resetOffsetSec * 1000).toISOString() : prior.updatedAt;
      return [{ id: `timer:${task.id}:${boundary}`, kind: 'timer-ended' as const, taskId: task.id, occurredAt: boundary, title: text.timerFinished(task.title), soundAllowed, focusQuiet: false }];
    }
    if (boundaries !== undefined || task.timerMode !== 'pomodoro' || !prior.pomodoro || !task.pomodoro) return [];
    const at = task.updatedAt;
    if (!prior.pomodoro.isBreak && task.pomodoro.isBreak) return [{ id: `legacy-pomodoro-work:${task.id}:${at}`, kind: 'timer-ended' as const, taskId: task.id, occurredAt: at, title: text.focusSessionEnded(task.title), soundAllowed, focusQuiet: false }];
    if (prior.pomodoro.isBreak && prior.timerStatus !== 'expired' && (!task.pomodoro.isBreak || task.timerStatus === 'expired')) return [{ id: `legacy-pomodoro-break:${task.id}:${at}`, kind: 'pomodoro-break-ended' as const, taskId: task.id, occurredAt: at, title: text.breakEnded(task.title), soundAllowed, focusQuiet: false }];
    return [];
  }).concat((boundaries ?? []).flatMap((boundary) => {
    const task = current.find((candidate) => candidate.id === boundary.taskId);
    if (!task) return [];
    const soundAllowed = task.timerControls?.autoPlay ?? task.pomodoro?.autoPlay ?? false;
    return [{ id: `pomodoro-${boundary.kind}:${task.id}:${boundary.at}`, kind: boundary.kind === 'work-ended' ? 'timer-ended' as const : 'pomodoro-break-ended' as const, taskId: task.id, occurredAt: boundary.at, title: boundary.kind === 'work-ended' ? text.focusSessionEnded(task.title) : text.breakEnded(task.title), soundAllowed, focusQuiet: false }];
  }));
}

function snoozeEventId(record: ScheduledReminderRecord): string | undefined {
  const snoozedUntil = record.snoozedUntil;
  return typeof snoozedUntil === 'string' && Number.isFinite(Date.parse(snoozedUntil))
    ? `reminder:${record.id}:${snoozedUntil}`
    : undefined;
}

function hasOutstandingSnooze(record: ScheduledReminderRecord): boolean {
  const eventId = snoozeEventId(record);
  return record.snoozedForOccurrenceId !== undefined
    && eventId !== undefined
    && record.lastFiredOccurrenceId !== eventId
    && record.snoozeConsumedOccurrenceId !== eventId;
}

/**
 * A snooze is deliberately local-only. Remote scheduling still owns the
 * canonical occurrence, while this one-off event must keep its local system
 * channel even when the reminder itself has an active remote schedule.
 */
export function isOutstandingReminderSnoozeOccurrence(record: ScheduledReminderRecord, occurrenceAt: string | undefined): boolean {
  return hasOutstandingSnooze(record) && record.snoozedUntil === occurrenceAt;
}

function locallyDeliverable(record: ReminderRecord, tasks: ReadonlyMap<string, Task>): record is ScheduledReminderRecord {
  if (record.kind !== 'scheduled' || !record.enabled || record.deleted) return false;
  if (record.taskId !== undefined && tasks.get(record.taskId)?.status !== 'active') return false;
  if (record.remote.state === 'cancelled' || record.remote.state === 'failed' || (record.remote.state === 'already-delivered' && !hasOutstandingSnooze(record))) return false;
  if (record.remote.state === 'pending' && !['create', 'update', 'task-undo-delete', 'task-reopen'].includes(record.remote.pendingOperation ?? '')) return false;
  return true;
}

export interface ReminderObservation { reminderId: string; schedule: ReminderSchedule; }

/**
 * Selects the first locally observable occurrence without changing the canonical
 * server schedule. Reopen/Undo starts at its issued-at boundary.
 */
export function getReminderObservation(record: ReminderRecord, tasks: readonly Task[], openedAtIso: string): ReminderObservation | null {
  const taskMap = new Map(tasks.map((task) => [task.id, task]));
  if (!locallyDeliverable(record, taskMap)) return null;
  const openedAt = Date.parse(openedAtIso);
  const restoreAt = record.remote.pendingOperation === 'task-undo-delete' || record.remote.pendingOperation === 'task-reopen'
    ? Date.parse(record.remote.issuedAt ?? '') : Number.NaN;
  // A restored schedule resumes from the following eligible recurrence, rather
  // than resurrecting another signal on the restore day.
  const firedAt = Date.parse(record.lastFiredAt ?? '');
  const lowerBound = Math.max(Number.isFinite(openedAt) ? openedAt : Date.now(), Number.isFinite(restoreAt) ? restoreAt : Number.NEGATIVE_INFINITY, Number.isFinite(firedAt) ? firedAt + 1 : Number.NEGATIVE_INFINITY);
  const snoozedUntil = Date.parse(record.snoozedUntil ?? '');
  // A snooze is a single local occurrence. It must not rewrite the wall-clock
  // schedule, otherwise a recurring reminder would permanently change hour.
  const regular = record.schedule.cadence === 'once'
    ? (Date.parse(record.schedule.nextOccurrenceAt) > lowerBound ? record.schedule : null)
    : nextFutureOccurrence(record.schedule, new Date(lowerBound).toISOString());
  // A snooze can belong to an earlier occurrence than a later regular signal
  // already delivered in this tab. Its own event receipt, rather than the
  // record's latest regular occurrence identity, determines consumption.
  // A freshly opened tab may observe a snooze at its exact instant. Once the
  // cursor has passed it, however, skip it rather than repeatedly advancing a
  // stale local event and let the regular schedule provide the next occurrence.
  const snooze = hasOutstandingSnooze(record) && Number.isFinite(snoozedUntil) && snoozedUntil >= lowerBound
    ? { ...record.schedule, nextOccurrenceAt: new Date(snoozedUntil).toISOString() }
    : null;
  // When an old occurrence is snoozed past a newer regular recurrence, deliver
  // the regular recurrence first. The hook advances to the retained snooze
  // after that event, then resumes the canonical recurrence.
  const schedule = snooze && (!regular || snoozedUntil < Date.parse(regular.nextOccurrenceAt))
    ? snooze
    : regular;
  return schedule ? { reminderId: record.id, schedule } : null;
}

/** Selects local, open-tab reminder occurrences without mutating server truth. */
export function deriveDueReminderAlertEvents(reminders: readonly ReminderRecord[], tasks: readonly Task[], nowMs: number, language = 'en'): LocalAlertEvent[] {
  const text = reminderText(language).notification;
  const taskMap = new Map(tasks.map((task) => [task.id, task]));
  const focusWorking = tasks.some((task) => task.status === 'active' && task.timerMode === 'pomodoro' && task.timerStatus === 'running' && task.pomodoro?.isBreak === false);
  return reminders.flatMap<LocalAlertEvent>((record) => {
    if (record.kind !== 'scheduled') return [];
    if (!locallyDeliverable(record, taskMap)) return [];
    const dueAt = Date.parse(record.schedule.nextOccurrenceAt);
    if (!Number.isFinite(dueAt) || dueAt > nowMs) return [];
    const task = record.taskId === undefined ? undefined : taskMap.get(record.taskId);
    const occurrence = record.schedule.nextOccurrenceAt;
    return [{
      id: `reminder:${record.id}:${occurrence}`,
      kind: 'reminder-due' as const,
      taskId: task?.id,
      reminderId: record.id,
      occurredAt: record.schedule.nextOccurrenceAt,
      // Reminder copy is intentionally independent from a linked task title.
      // Linking only supplies task context; the user-written reminder remains
      // the alert they asked to see.
      title: record.title ? text.reminderTitle(record.title) : task ? text.reminderForTask(task.title) : text.reminderDue,
      soundAllowed: true,
      focusQuiet: focusWorking,
    }];
  });
}
