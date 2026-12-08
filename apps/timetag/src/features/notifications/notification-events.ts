import { nextFutureOccurrence, type ReminderRecord, type ReminderSchedule, type ScheduledReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';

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
): LocalAlertEvent[] {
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
      return [{ id: `timer:${task.id}:${boundary}`, kind: 'timer-ended' as const, taskId: task.id, occurredAt: boundary, title: `Timer finished: ${task.title}`, soundAllowed, focusQuiet: false }];
    }
    if (boundaries !== undefined || task.timerMode !== 'pomodoro' || !prior.pomodoro || !task.pomodoro) return [];
    const at = task.updatedAt;
    if (!prior.pomodoro.isBreak && task.pomodoro.isBreak) return [{ id: `legacy-pomodoro-work:${task.id}:${at}`, kind: 'timer-ended' as const, taskId: task.id, occurredAt: at, title: `Focus session ended: ${task.title}`, soundAllowed, focusQuiet: false }];
    if (prior.pomodoro.isBreak && prior.timerStatus !== 'expired' && (!task.pomodoro.isBreak || task.timerStatus === 'expired')) return [{ id: `legacy-pomodoro-break:${task.id}:${at}`, kind: 'pomodoro-break-ended' as const, taskId: task.id, occurredAt: at, title: `Break ended: ${task.title}`, soundAllowed, focusQuiet: false }];
    return [];
  }).concat((boundaries ?? []).flatMap((boundary) => {
    const task = current.find((candidate) => candidate.id === boundary.taskId);
    if (!task) return [];
    const soundAllowed = task.timerControls?.autoPlay ?? task.pomodoro?.autoPlay ?? false;
    return [{ id: `pomodoro-${boundary.kind}:${task.id}:${boundary.at}`, kind: boundary.kind === 'work-ended' ? 'timer-ended' as const : 'pomodoro-break-ended' as const, taskId: task.id, occurredAt: boundary.at, title: boundary.kind === 'work-ended' ? `Focus session ended: ${task.title}` : `Break ended: ${task.title}`, soundAllowed, focusQuiet: false }];
  }));
}

function locallyDeliverable(record: ReminderRecord, tasks: ReadonlyMap<string, Task>): record is ScheduledReminderRecord {
  if (record.kind !== 'scheduled' || !record.enabled) return false;
  if (record.taskId !== undefined && tasks.get(record.taskId)?.status !== 'active') return false;
  if (record.remote.state === 'cancelled' || record.remote.state === 'failed' || record.remote.state === 'already-delivered') return false;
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
  const lowerBound = Math.max(Number.isFinite(openedAt) ? openedAt : Date.now(), Number.isFinite(restoreAt) ? restoreAt : Number.NEGATIVE_INFINITY);
  const schedule = record.schedule.cadence === 'once'
    ? (Date.parse(record.schedule.nextOccurrenceAt) > lowerBound ? record.schedule : null)
    : nextFutureOccurrence(record.schedule, new Date(lowerBound).toISOString());
  return schedule ? { reminderId: record.id, schedule } : null;
}

/** Selects local, open-tab reminder occurrences without mutating server truth. */
export function deriveDueReminderAlertEvents(reminders: readonly ReminderRecord[], tasks: readonly Task[], nowMs: number): LocalAlertEvent[] {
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
      title: task ? `Reminder: ${task.title}` : 'Reminder due',
      soundAllowed: true,
      focusQuiet: focusWorking,
    }];
  });
}
