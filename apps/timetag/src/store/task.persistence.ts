'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { persistenceMessages } from '@/features/language/translations';
import { isCanonicalIsoTimestamp } from '@/domain/task.date';
import type { PomodoroConfig, Task, TaskStatus, TimerControls, TimerMode, TimerStatus } from '@/domain/task.types';
import { shouldTickTimer } from '@/domain/timer.logic';
import { reminderMarker, type ReminderRecord } from '@/domain/reminder.contract';
import type { TodoItem } from '@/domain/todo.types';
import {
  onPlannerStorageChange,
  getActivePlannerGenerationStrict,
  readLocalDeletionJournalStrict,
  readPlannerValueStrict,
  withPlannerWrite,
  writePlannerValuesUnderLock,
} from '@/features/data/planner-storage';
import { DEFAULT_WORKSPACES, WORKSPACE_STORAGE_KEY, type WorkspaceEntry } from '@/domain/workspaces';
import { planGuestCleanup } from '@/features/sync/guestCleanup';
import type { GuestTransferAck, SyncSnapshot } from '@/features/sync/client';

export const TASK_STORAGE_KEY = 'timetag-tasks';
export const TASK_RECOVERY_KEY = 'timetag-tasks-recovery';
export const TASK_V2_REFERENCE_KEY = 'timetag-tasks-v2-recovery-reference';
const TASK_LOCK_NAME = TASK_STORAGE_KEY;

export type TaskPersistenceStatus =
  | { kind: 'ready' }
  | { kind: 'unsaved'; reason: 'invalid' | 'read' | 'recovery' | 'replace' | 'write'; message: string }
  | { kind: 'conflict'; message: string; localTasks: Task[]; externalTasks: Task[] }
  | { kind: 'unsupported'; message: string };

type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };
export interface DecodedTasks { tasks: Task[]; reminders: ReminderRecord[]; todos: TodoItem[]; migrated: boolean }
export interface PersistedTaskSnapshot { formatVersion: 2; tasks: Task[]; reminders: ReminderRecord[]; todos: TodoItem[]; }
export interface PortableReminderRecord {
  id: string;
  title?: string;
  taskId?: string;
  /** Retains cancelled history after its task has been deleted. */
  detached?: boolean;
  enabled: boolean;
  snoozedUntil?: string;
  lastFiredOccurrenceId?: string;
  lastFiredAt?: string;
  snoozedForOccurrenceId?: string;
  snoozeConsumedOccurrenceId?: string;
  deleted?: boolean;
  kind: 'scheduled' | 'legacy-marker';
  schedule?: {
    cadence: 'once' | 'daily' | 'weekly' | 'monthly' | 'monthly-last-day' | 'yearly';
    localDate: string;
    localTime: string;
    timeZone: string;
    anchorDate?: string;
    missingDatePolicy?: 'skip' | 'last-day';
    nextOccurrenceAt: string;
  };
  markerId?: string;
  /** Local display/lifecycle state. Pending transport is deliberately excluded. */
  state: 'active' | 'cancelled' | 'failed' | 'already-delivered';
}

export interface PortableTaskSnapshot {
  tasks: Task[];
  reminders: PortableReminderRecord[];
  todos: TodoItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function isString(value: unknown): value is string { return typeof value === 'string'; }
function isFiniteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function isIntegerIn(value: unknown, minimum: number, maximum: number): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= minimum && value <= maximum;
}
function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T { return typeof value === 'string' && values.includes(value as T); }
function isCanonicalLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText); const month = Number(monthText); const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function isTodoItem(value: unknown): value is TodoItem {
  return isRecord(value) && hasOnlyKeys(value, ['id', 'title', 'createdAt', 'updatedAt', 'completedAt']) &&
    isString(value.id) && value.id.length > 0 && isString(value.title) && value.title.trim().length > 0 &&
    isCanonicalIsoTimestamp(value.createdAt) && isCanonicalIsoTimestamp(value.updatedAt) &&
    (value.completedAt === null || (isString(value.completedAt) && isCanonicalIsoTimestamp(value.completedAt)));
}
function isTimerControls(value: unknown): value is TimerControls {
  return isRecord(value) && ['autoStart', 'autoPlay', 'autoReset', 'allowOverdue'].every((field) => typeof value[field] === 'boolean');
}
function isPomodoro(value: unknown): value is PomodoroConfig {
  if (!isRecord(value) || !isIntegerIn(value.cycles, 1, 10) || !isIntegerIn(value.workDurationMin, 1, 240) ||
    !isIntegerIn(value.shortBreakMin, 1, 120) || !isIntegerIn(value.longBreakMin, 1, 240)) return false;
  return (value.currentCycle === undefined || isIntegerIn(value.currentCycle, 0, value.cycles)) &&
    (value.isBreak === undefined || typeof value.isBreak === 'boolean') &&
    (value.autoStart === undefined || typeof value.autoStart === 'boolean') &&
    (value.autoPlay === undefined || typeof value.autoPlay === 'boolean') &&
    (value.autoStartBreakAfterFocus === undefined || typeof value.autoStartBreakAfterFocus === 'boolean') &&
    (value.autoStartFocusAfterBreak === undefined || typeof value.autoStartFocusAfterBreak === 'boolean');
}
function isTask(value: unknown): value is Task {
  if (!isRecord(value) || !isString(value.id) || !isString(value.title) || !isString(value.workspace) ||
    !isOneOf<TaskStatus>(value.status, ['active', 'done', 'archived']) ||
    !isOneOf<TimerMode>(value.timerMode, ['duration', 'pomodoro', 'deadline']) ||
    !isFiniteNumber(value.remainingSec) || !isFiniteNumber(value.originalDurationSec) ||
    !isOneOf<TimerStatus>(value.timerStatus, ['running', 'paused', 'idle', 'expired']) ||
    !Array.isArray(value.reminders) || !isCanonicalIsoTimestamp(value.createdAt) || !isCanonicalIsoTimestamp(value.updatedAt)) return false;
  if ((value.targetAt !== undefined && !isCanonicalIsoTimestamp(value.targetAt)) ||
    (value.dueAt !== undefined && !isCanonicalIsoTimestamp(value.dueAt)) ||
    (value.lastTimerUpdateAt !== undefined && !isCanonicalIsoTimestamp(value.lastTimerUpdateAt)) ||
    (value.pausedTimerRemainderMs !== undefined && !isIntegerIn(value.pausedTimerRemainderMs, 0, 999)) ||
    (value.timerControls !== undefined && !isTimerControls(value.timerControls)) ||
    (value.pomodoro !== undefined && !isPomodoro(value.pomodoro)) ||
    (value.pinned !== undefined && typeof value.pinned !== 'boolean') ||
    (value.timerMode === 'deadline' && value.dueAt !== undefined)) return false;
  return value.reminders.every((reminder) => isRecord(reminder) && isString(reminder.id) && typeof reminder.enabled === 'boolean');
}

/** Complete compatible records remain opaque except the required all → work migration. */
const reminderOperations = ['create', 'update', 'cancel', 'task-done', 'task-delete', 'task-undo-delete', 'task-reopen'] as const;

function isReminderRemote(value: unknown, legacy: boolean): boolean {
  if (!isRecord(value) || !isOneOf(value.state, ['pending', 'active', 'cancelled', 'failed', 'already-delivered'])) return false;
  if (legacy) {
    // A historical marker has no dispatchable schedule or remote command.
    return value.state !== 'pending' && value.state !== 'active' &&
      value.scheduleId === undefined && value.version === undefined && value.pendingOperation === undefined &&
      value.idempotencyKey === undefined && value.occurrenceId === undefined && value.intentSequence === undefined && value.issuedAt === undefined;
  }
  if ((value.scheduleId !== undefined && !isString(value.scheduleId)) ||
    (value.version !== undefined && !isIntegerIn(value.version, 1, Number.MAX_SAFE_INTEGER)) ||
    (value.pendingOperation !== undefined && !isOneOf(value.pendingOperation, reminderOperations)) ||
    (value.idempotencyKey !== undefined && !isString(value.idempotencyKey)) ||
    (value.occurrenceId !== undefined && !isString(value.occurrenceId)) ||
    (value.intentSequence !== undefined && !isIntegerIn(value.intentSequence, 1, Number.MAX_SAFE_INTEGER)) ||
    (value.issuedAt !== undefined && !isCanonicalIsoTimestamp(value.issuedAt))) return false;
  // Only a pending record can describe an outstanding operation. Complete
  // snapshots may retain their issued-at/sequence or a rejected key, because
  // those are emitted by existing receipt handling and are inert off pending.
  return value.state !== 'pending' || (
    value.pendingOperation !== undefined && value.idempotencyKey !== undefined && value.idempotencyKey.length > 0 &&
    value.intentSequence !== undefined && value.issuedAt !== undefined
  );
}

function isReminderRecord(value: unknown): value is ReminderRecord {
  if (!isRecord(value) || !isString(value.id) || typeof value.enabled !== 'boolean') return false;
  if (value.kind === 'legacy-marker') return isString(value.markerId) && isString(value.taskId) && isReminderRemote(value.remote, true);
  if (!isReminderRemote(value.remote, false)) return false;
  if (value.kind !== 'scheduled' || !isRecord(value.schedule) || (value.title !== undefined && !isString(value.title)) || (value.taskId !== undefined && !isString(value.taskId)) ||
    (value.snoozedUntil !== undefined && !isCanonicalIsoTimestamp(value.snoozedUntil)) || (value.lastFiredOccurrenceId !== undefined && !isString(value.lastFiredOccurrenceId)) ||
    (value.lastFiredAt !== undefined && !isCanonicalIsoTimestamp(value.lastFiredAt)) || (value.snoozedForOccurrenceId !== undefined && !isString(value.snoozedForOccurrenceId)) ||
    (value.snoozeConsumedOccurrenceId !== undefined && !isString(value.snoozeConsumedOccurrenceId)) || (value.deleted !== undefined && typeof value.deleted !== 'boolean')) return false;
  if (!isOneOf(value.schedule.cadence, ['once', 'daily', 'weekly', 'monthly', 'monthly-last-day', 'yearly']) || !isString(value.schedule.localDate) || !isString(value.schedule.localTime) || !isString(value.schedule.timeZone) || !isCanonicalIsoTimestamp(value.schedule.nextOccurrenceAt)) return false;
  if ((value.schedule.anchorDate !== undefined && !isString(value.schedule.anchorDate)) || (value.schedule.missingDatePolicy !== undefined && !isOneOf(value.schedule.missingDatePolicy, ['skip', 'last-day']))) return false;
  try { new Intl.DateTimeFormat(undefined, { timeZone: value.schedule.timeZone }); } catch { return false; }
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.schedule.localDate); const timeMatch = /^(\d{2}):(\d{2})$/.exec(value.schedule.localTime);
  if (!dateMatch || !timeMatch) return false;
  const [year, month, day] = dateMatch.slice(1).map(Number); const [hour, minute] = timeMatch.slice(1).map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day)); if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day || hour > 23 || minute > 59) return false;
  if (value.schedule.anchorDate !== undefined && !isCanonicalLocalDate(value.schedule.anchorDate)) return false;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: value.schedule.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value.schedule.nextOccurrenceAt));
  const get = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}` === value.schedule.localDate && `${get('hour')}:${get('minute')}` === value.schedule.localTime;
}
function legacyRecords(tasks: Task[]): ReminderRecord[] {
  return tasks.flatMap((task) => task.reminders.map((marker, index) => ({ id: `legacy:${JSON.stringify([task.id, marker.id, index])}`, markerId: marker.id, taskId: task.id, enabled: marker.enabled, kind: 'legacy-marker' as const, remote: { state: 'cancelled' as const } })));
}
export function projectTaskReminders(tasks: Task[], reminders: ReminderRecord[]): Task[] {
  const byTask = new Map<string, Task['reminders']>();
  reminders.forEach((reminder) => {
    // A deleted scheduled record remains canonical until its cancellation is
    // reconciled, but it is no longer a task-visible reminder marker.
    if (reminder.taskId === undefined || (reminder.kind === 'scheduled' && reminder.deleted)) return;
    byTask.set(reminder.taskId, [...(byTask.get(reminder.taskId) ?? []), reminderMarker(reminder)]);
  });
  return tasks.map((task) => ({ ...task, reminders: byTask.get(task.id) ?? [] }));
}
export function canonicalTaskSnapshot(tasks: Task[], reminders: ReminderRecord[], todos: TodoItem[] = []): PersistedTaskSnapshot {
  const canonical = { tasks: tasks.map((task) => ({ ...task, reminders: [] })), reminders: [...reminders].sort((left, right) => left.id.localeCompare(right.id)) };
  return { formatVersion: 2, ...canonical, todos: todos.map((todo) => ({ ...todo })) };
}

const portableTaskKeys = [
  'id', 'title', 'workspace', 'status', 'timerMode', 'targetAt', 'dueAt',
  'remainingSec', 'originalDurationSec', 'lastTimerUpdateAt',
  'pausedTimerRemainderMs', 'timerStatus', 'timerControls', 'pomodoro',
  'pinned', 'createdAt', 'updatedAt', 'reminders',
] as const;

function clonePortableTask(task: Task): Task {
  return {
    id: task.id,
    title: task.title,
    workspace: task.workspace,
    status: task.status,
    timerMode: task.timerMode,
    ...(task.targetAt === undefined ? {} : { targetAt: task.targetAt }),
    ...(task.dueAt === undefined ? {} : { dueAt: task.dueAt }),
    remainingSec: task.remainingSec,
    originalDurationSec: task.originalDurationSec,
    ...(task.lastTimerUpdateAt === undefined ? {} : { lastTimerUpdateAt: task.lastTimerUpdateAt }),
    ...(task.pausedTimerRemainderMs === undefined ? {} : { pausedTimerRemainderMs: task.pausedTimerRemainderMs }),
    timerStatus: task.timerStatus,
    ...(task.timerControls === undefined ? {} : { timerControls: { ...task.timerControls } }),
    ...(task.pomodoro === undefined ? {} : { pomodoro: { ...task.pomodoro } }),
    reminders: [],
    ...(task.pinned === undefined ? {} : { pinned: task.pinned }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function portableReminderState(reminder: ReminderRecord): PortableReminderRecord['state'] {
  // A portable file restores only local scheduling. It never carries a command
  // that another device could replay after import.
  if (reminder.kind === 'legacy-marker') return 'cancelled';
  if (reminder.remote.state !== 'pending') return reminder.remote.state;
  return ['cancel', 'task-done', 'task-delete'].includes(reminder.remote.pendingOperation ?? '')
    ? 'cancelled'
    : 'active';
}

function portableReminderEnabled(reminder: ReminderRecord): boolean {
  if (reminder.kind !== 'scheduled' || reminder.remote.state !== 'pending') return reminder.enabled;
  // task-done suspends local delivery while the task is done, but its enabled
  // flag is what lets the normal task-reopen contract resume that schedule.
  return ['cancel', 'task-delete'].includes(reminder.remote.pendingOperation ?? '')
    ? false
    : reminder.enabled;
}

/** Removes all transport credentials and requests from a portable backup. */
export function createPortableTaskSnapshot(tasks: Task[], reminders: ReminderRecord[], todos: TodoItem[] = []): PortableTaskSnapshot {
  const taskIds = new Set(tasks.map((task) => task.id));
  return {
    tasks: tasks.map(clonePortableTask),
    reminders: reminders.map((reminder) => reminder.kind === 'legacy-marker'
      ? { id: reminder.id, taskId: reminder.taskId, ...(taskIds.has(reminder.taskId) ? {} : { detached: true }), enabled: reminder.enabled, kind: 'legacy-marker', markerId: reminder.markerId, state: 'cancelled' }
      : {
        id: reminder.id,
        ...(reminder.title === undefined ? {} : { title: reminder.title }),
        ...(reminder.taskId === undefined ? {} : { taskId: reminder.taskId }),
        ...(reminder.taskId === undefined || taskIds.has(reminder.taskId) ? {} : { detached: true }),
        enabled: portableReminderEnabled(reminder),
        ...(reminder.snoozedUntil === undefined ? {} : { snoozedUntil: reminder.snoozedUntil }),
        ...(reminder.lastFiredOccurrenceId === undefined ? {} : { lastFiredOccurrenceId: reminder.lastFiredOccurrenceId }),
        ...(reminder.lastFiredAt === undefined ? {} : { lastFiredAt: reminder.lastFiredAt }),
        ...(reminder.snoozedForOccurrenceId === undefined ? {} : { snoozedForOccurrenceId: reminder.snoozedForOccurrenceId }),
        ...(reminder.snoozeConsumedOccurrenceId === undefined ? {} : { snoozeConsumedOccurrenceId: reminder.snoozeConsumedOccurrenceId }),
        ...(reminder.deleted === undefined ? {} : { deleted: reminder.deleted }),
        kind: 'scheduled',
        schedule: { ...reminder.schedule },
        state: portableReminderState(reminder),
       }),
    todos: todos.map((todo) => ({ ...todo })),
  };
}

function isPortableTask(value: unknown): value is Task {
  if (!isRecord(value) || !hasOnlyKeys(value, portableTaskKeys) || !isTask(value)) return false;
  if (value.reminders.length !== 0) return false;
  if (value.timerControls !== undefined && (!isRecord(value.timerControls) || !hasOnlyKeys(value.timerControls, ['autoStart', 'autoPlay', 'autoReset', 'allowOverdue']))) return false;
  if (value.pomodoro !== undefined && (!isRecord(value.pomodoro) || !hasOnlyKeys(value.pomodoro, ['cycles', 'workDurationMin', 'shortBreakMin', 'longBreakMin', 'currentCycle', 'isBreak', 'autoStart', 'autoPlay', 'autoStartBreakAfterFocus', 'autoStartFocusAfterBreak']))) return false;
  return true;
}

function portableReminderToStored(value: unknown, taskIds: Set<string>): ReminderRecord | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['id', 'title', 'taskId', 'detached', 'enabled', 'snoozedUntil', 'lastFiredOccurrenceId', 'lastFiredAt', 'snoozedForOccurrenceId', 'snoozeConsumedOccurrenceId', 'deleted', 'kind', 'schedule', 'markerId', 'state']) || !isString(value.id) || typeof value.enabled !== 'boolean' || !isOneOf(value.state, ['active', 'cancelled', 'failed', 'already-delivered'])) return null;
  // Detached records keep only a former, valid task reference. Do not let a
  // malformed owner masquerade as a deletion tombstone.
  if (value.taskId !== undefined && !isString(value.taskId)) return null;
  const missingTask = value.taskId !== undefined && !taskIds.has(value.taskId);
  if (missingTask && (value.detached !== true || value.state === 'active')) return null;
  if (!missingTask && value.detached !== undefined) return null;
  if (value.kind === 'legacy-marker') {
    if (!isString(value.taskId) || !isString(value.markerId) || value.schedule !== undefined) return null;
    return { id: value.id, taskId: value.taskId, markerId: value.markerId, enabled: value.enabled, kind: 'legacy-marker', remote: { state: 'cancelled' } };
  }
  if (value.kind !== 'scheduled' || !isRecord(value.schedule) || !hasOnlyKeys(value.schedule, ['cadence', 'localDate', 'localTime', 'timeZone', 'anchorDate', 'missingDatePolicy', 'nextOccurrenceAt'])) return null;
  const candidate = {
    id: value.id,
    ...(value.title === undefined ? {} : { title: value.title }),
    ...(value.taskId === undefined ? {} : { taskId: value.taskId }),
    enabled: value.enabled,
    ...(value.snoozedUntil === undefined ? {} : { snoozedUntil: value.snoozedUntil }),
    ...(value.lastFiredOccurrenceId === undefined ? {} : { lastFiredOccurrenceId: value.lastFiredOccurrenceId }),
    ...(value.lastFiredAt === undefined ? {} : { lastFiredAt: value.lastFiredAt }),
    ...(value.snoozedForOccurrenceId === undefined ? {} : { snoozedForOccurrenceId: value.snoozedForOccurrenceId }),
    ...(value.snoozeConsumedOccurrenceId === undefined ? {} : { snoozeConsumedOccurrenceId: value.snoozeConsumedOccurrenceId }),
    ...(value.deleted === undefined ? {} : { deleted: value.deleted }),
    kind: 'scheduled' as const,
    schedule: value.schedule,
    remote: { state: 'cancelled' as const },
  };
  if (!isReminderRecord(candidate)) return null;
  return { ...candidate, remote: { state: value.state } };
}

/** Strictly validates an external snapshot without accepting internal storage. */
export function decodePortableTaskSnapshot(value: unknown): PortableTaskSnapshot | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['tasks', 'reminders', 'todos']) || !Array.isArray(value.tasks) || !Array.isArray(value.reminders) || (value.todos !== undefined && (!Array.isArray(value.todos) || !value.todos.every(isTodoItem) || new Set(value.todos.map((todo) => todo.id)).size !== value.todos.length)) || !value.tasks.every(isPortableTask)) return null;
  const tasks = value.tasks.map(clonePortableTask);
  const taskIds = new Set(tasks.map((task) => task.id));
  if (taskIds.size !== tasks.length) return null;
  const reminders = value.reminders.map((reminder) => portableReminderToStored(reminder, taskIds));
  if (reminders.some((reminder) => reminder === null)) return null;
  const stored = reminders as ReminderRecord[];
  return new Set(stored.map((reminder) => reminder.id)).size === stored.length
    ? { tasks, reminders: createPortableTaskSnapshot(tasks, stored, value.todos as TodoItem[]).reminders, todos: Array.isArray(value.todos) ? value.todos.map((todo) => ({ ...todo })) : [] }
    : null;
}

/** Rebuilds internal reminder records after the external snapshot was accepted. */
export function restorePortableTaskSnapshot(value: unknown): PersistedTaskSnapshot | null {
  const portable = decodePortableTaskSnapshot(value);
  if (!portable) return null;
  const taskIds = new Set(portable.tasks.map((task) => task.id));
  const reminders = portable.reminders.map((reminder) => portableReminderToStored(reminder, taskIds));
  if (reminders.some((reminder) => reminder === null)) return null;
  return canonicalTaskSnapshot(portable.tasks, reminders as ReminderRecord[], portable.todos);
}
export function decodeTaskStorage(raw: string): DecodedTasks | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (Array.isArray(parsed)) {
    if (!parsed.every(isTask) || new Set(parsed.map((task) => task.id)).size !== parsed.length) return null;
    const tasks = parsed.map((task) => task.workspace === 'all' ? { ...task, workspace: 'work' } : task);
    const reminders = legacyRecords(tasks);
    return { tasks: projectTaskReminders(tasks, reminders), reminders, todos: [], migrated: true };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.reminders) || !parsed.tasks.every(isTask) || !parsed.reminders.every(isReminderRecord) || new Set(parsed.tasks.map((task) => task.id)).size !== parsed.tasks.length || new Set(parsed.reminders.map((reminder) => reminder.id)).size !== parsed.reminders.length) return null;
  if (parsed.formatVersion !== 1 && parsed.formatVersion !== 2) return null;
  if (parsed.formatVersion === 1 && !hasOnlyKeys(parsed, ['formatVersion', 'tasks', 'reminders'])) return null;
  if (parsed.formatVersion === 2 && (!Array.isArray(parsed.todos) || !parsed.todos.every(isTodoItem) || new Set((parsed.todos as TodoItem[]).map((todo) => todo.id)).size !== parsed.todos.length || !hasOnlyKeys(parsed, ['formatVersion', 'tasks', 'reminders', 'todos']))) return null;
  const migrated = parsed.tasks.some((task) => task.workspace === 'all' || task.reminders.length > 0);
  const tasks = parsed.tasks.map((task) => task.workspace === 'all' ? { ...task, workspace: 'work' } : task);
  return { tasks: projectTaskReminders(tasks, parsed.reminders), reminders: parsed.reminders, todos: parsed.formatVersion === 2 ? (parsed.todos as TodoItem[]).map((todo) => ({ ...todo })) : [], migrated: migrated || parsed.formatVersion === 1 };
}

function locks(): LockManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const candidate = (navigator as Navigator & { locks?: LockManagerLike }).locks;
  return candidate && typeof candidate.request === 'function' ? candidate : null;
}
function sameSnapshots(left: PersistedTaskSnapshot, right: PersistedTaskSnapshot): boolean { return JSON.stringify(left) === JSON.stringify(right); }
function message(kind: TaskPersistenceStatus['kind']): string {
  if (kind === 'unsupported') return 'Safe local synchronization is unavailable. Your changes remain only in this tab.';
  if (kind === 'conflict') return 'Tasks changed in another tab. Reload to use that version; this tab was not overwritten.';
  return 'Tasks could not be safely saved. Your stored data was left unchanged.';
}
function recoveryKeySuffix(raw: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${raw.length}-${(hash >>> 0).toString(16)}`;
}
export function legacyRecoveryKey(raw: string): string { return `${TASK_RECOVERY_KEY}-${recoveryKeySuffix(raw)}`; }

function preservedRecoveryKey(raw: string, sourceGeneration: string | null): string {
  // Retain the legacy cleanup shape while binding non-default generations into
  // the digest. The stored payload itself remains the original raw value.
  return sourceGeneration === null ? legacyRecoveryKey(raw) : legacyRecoveryKey(`${sourceGeneration}:${raw}`);
}

export function preserveTaskRecoveryRawUnderLock(raw: string, expectedGeneration: string | null): boolean {
  try {
    if (getActivePlannerGenerationStrict() !== expectedGeneration) return false;
    const key = preservedRecoveryKey(raw, expectedGeneration);
    // A pending delete owns its recorded keys. Never recreate one while its
    // cleanup may still remove it on a retry.
    if (readLocalDeletionJournalStrict()?.cleanupKeys.includes(key)) return false;
    const existing = window.localStorage.getItem(key);
    if (existing === raw) return true;
    if (existing !== null) return false;
    window.localStorage.setItem(key, raw);
    return getActivePlannerGenerationStrict() === expectedGeneration && window.localStorage.getItem(key) === raw;
  } catch { return false; }
}

interface V2RecoveryMarker {
  version: 1;
  next: string;
  fallback: string | null;
  /** Whether the fallback key already existed before this publication. */
  fallbackWasPresent: boolean;
}

function recoveryRawAtKey(key: string | null): string | null {
  if (key === null || !new RegExp(`^${TASK_RECOVERY_KEY}-\\d+-[0-9a-f]+$`).test(key)) return null;
  const raw = window.localStorage.getItem(key);
  let parsed: unknown;
  try { parsed = raw === null ? null : JSON.parse(raw); } catch { return null; }
  return raw !== null && isRecord(parsed) && parsed.formatVersion === 2 && decodeTaskStorage(raw) && legacyRecoveryKey(raw) === key ? raw : null;
}

function rawFormatVersion(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed.formatVersion === 'number' ? parsed.formatVersion : undefined;
  }
  catch { return undefined; }
}

function v2RecoveryMarker(nextRaw: string, currentRaw: string | null, currentVersion: number | undefined): string {
  const fallback = currentRaw !== null && currentVersion === 2 ? legacyRecoveryKey(currentRaw) : null;
  const marker: V2RecoveryMarker = {
    version: 1,
    next: legacyRecoveryKey(nextRaw),
    fallback,
    fallbackWasPresent: fallback !== null && window.localStorage.getItem(fallback) !== null,
  };
  return JSON.stringify(marker);
}

function isV2RecoveryMarker(value: unknown): value is V2RecoveryMarker {
  return isRecord(value) && value.version === 1 && typeof value.next === 'string' &&
    (typeof value.fallback === 'string' || value.fallback === null) &&
    typeof value.fallbackWasPresent === 'boolean';
}

function readV2RecoveryReference(generation: string | null): string | null {
  if (getActivePlannerGenerationStrict() !== generation)
    throw new Error('Planner data changed while reading the v2 recovery reference.');
  const rawReference = readPlannerValueStrict(TASK_V2_REFERENCE_KEY);
  if (rawReference === null) return null;
  // Historical releases stored the raw recovery key directly. Keep that
  // portable-restore form readable, but new writes use the bounded marker.
  const historical = recoveryRawAtKey(rawReference);
  if (historical !== null) {
    if (getActivePlannerGenerationStrict() !== generation)
      throw new Error('Planner data changed while reading the v2 recovery reference.');
    return historical;
  }
  let marker: unknown;
  try { marker = JSON.parse(rawReference); } catch { return null; }
  if (!isV2RecoveryMarker(marker)) return null;
  const fallback = recoveryRawAtKey(marker.fallback);
  const next = recoveryRawAtKey(marker.next);
  // If the prior v2 copy appeared after this marker, a legacy peer displaced
  // it before the proposed next value became active. Prefer that predecessor
  // over an older, already-present next key (for example, after undo).
  // If both keys predate the marker, localStorage has no ordering signal; the
  // proposed next remains the conservative choice rather than auto-restoring
  // an already-stale predecessor.
  const raw = fallback !== null && (!marker.fallbackWasPresent || next === null)
    ? fallback
    : next;
  if (getActivePlannerGenerationStrict() !== generation)
    throw new Error('Planner data changed while reading the v2 recovery reference.');
  return raw;
}
function normalizeLegacyRunningTasks(tasks: Task[], nowIso: string): { tasks: Task[]; changed: boolean } {
  let changed = false;
  const normalized = tasks.map((task) => {
    if (task.status !== 'active' || !shouldTickTimer(task) || task.timerMode === 'deadline' || task.lastTimerUpdateAt !== undefined) return task;
    changed = true;
    return { ...task, lastTimerUpdateAt: nowIso };
  });
  return { tasks: normalized, changed };
}

export interface TaskPersistenceController {
  persistence: TaskPersistenceStatus;
  isTaskPersistenceCurrent: () => boolean;
  registerLocalSnapshot: (snapshot: PersistedTaskSnapshot) => void;
  persist: () => void;
  retry: () => void;
  reload: () => void;
  recover: () => void;
  commitGuestCleanup: (acknowledgements: readonly GuestTransferAck[], isCurrent: () => boolean) => Promise<SyncSnapshot>;
}

export function useTaskPersistence(applyExternal: (snapshot: DecodedTasks, clearSelection: boolean, live: boolean) => void): TaskPersistenceController {
  const [persistence, setPersistence] = useState<TaskPersistenceStatus>({ kind: 'ready' });
  const confirmedTasksRef = useRef<PersistedTaskSnapshot>({ formatVersion: 2, tasks: [], reminders: [], todos: [] });
  const rawRef = useRef<string | null>(null);
  const desiredRef = useRef<PersistedTaskSnapshot>({ formatVersion: 2, tasks: [], reminders: [], todos: [] });
  const generationRef = useRef(0);
  // Raw task JSON can be identical before and after a complete restore. Keep
  // the storage generation alongside it so an already queued local intent
  // cannot be written into the replacement generation.
  const plannerGenerationRef = useRef<string | null>(null);
  const intentRef = useRef(false);
  const migrationRef = useRef(false);
  const normalizingRef = useRef(false);
  const blockedRef = useRef(false);
  const recoveryRawRef = useRef<string | null>(null);
  const recoveryReplacementRawRef = useRef<string | null>(null);
  const drainingRef = useRef(false);
  const mountedRef = useRef(true);

  const fail = useCallback((status: TaskPersistenceStatus) => {
    blockedRef.current = status.kind !== 'ready';
    if (mountedRef.current) setPersistence(status);
  }, []);
  const preserveRawUnderLock = useCallback((raw: string, expectedGeneration: string | null): boolean => {
    return preserveTaskRecoveryRawUnderLock(raw, expectedGeneration);
  }, []);
  const preserveRaw = useCallback(async (raw: string, expectedGeneration: string | null): Promise<boolean> => {
    const lockManager = locks();
    if (!lockManager) return false;
    try {
      return await lockManager.request(TASK_LOCK_NAME, () => preserveRawUnderLock(raw, expectedGeneration));
    } catch { return false; }
  }, [preserveRawUnderLock]);
  const publishExternal = useCallback((tasks: Task[], reminders: ReminderRecord[], todos: TodoItem[], raw: string | null, clearSelection: boolean, live = false) => {
    // The Provider updates its synchronous state owner before this raw value can
    // become the baseline for a later local compare-and-swap.
    const snapshot = canonicalTaskSnapshot(tasks, reminders, todos);
    applyExternal({ tasks: projectTaskReminders(snapshot.tasks, snapshot.reminders), reminders: snapshot.reminders, todos: snapshot.todos, migrated: false }, clearSelection, live);
    generationRef.current += 1;
    rawRef.current = raw;
    confirmedTasksRef.current = snapshot;
    desiredRef.current = snapshot;
    intentRef.current = false;
  }, [applyExternal]);
  const legacyPeerWouldDropTodos = useCallback((decoded: DecodedTasks, raw: string | null) =>
    decoded.migrated && raw !== rawRef.current && desiredRef.current.todos.length > 0, []);

  const drain = useCallback(() => {
    if (drainingRef.current || blockedRef.current) return;
    const lockManager = locks();
    if (!lockManager) {
      fail({ kind: 'unsupported', message: message('unsupported') });
      return;
    }
    drainingRef.current = true;
    void (async () => {
      try {
        while (!blockedRef.current) {
          const queuedGeneration = generationRef.current;
          const queuedPlannerGeneration = plannerGenerationRef.current;
          await lockManager.request(TASK_LOCK_NAME, async () => {
            // A held lock may allow add/delete/undo/reload. Only the latest
            // generation is eligible once exclusive access actually begins.
            if (blockedRef.current || queuedGeneration !== generationRef.current) return;
            if (getActivePlannerGenerationStrict() !== queuedPlannerGeneration) {
              const currentRaw = readPlannerValueStrict(TASK_STORAGE_KEY);
              const decoded = currentRaw === null
                ? { tasks: [] as Task[], reminders: [] as ReminderRecord[], todos: [] as TodoItem[] }
                : decodeTaskStorage(currentRaw);
              fail({
                kind: 'conflict',
                message: message('conflict'),
                localTasks: projectTaskReminders(desiredRef.current.tasks, desiredRef.current.reminders),
                externalTasks: decoded?.tasks ?? [],
              });
              return;
            }
            const currentRaw = readPlannerValueStrict(TASK_STORAGE_KEY);
            if (currentRaw !== rawRef.current) {
              const decoded = currentRaw === null ? { tasks: [] as Task[], reminders: [] as ReminderRecord[], todos: [] as TodoItem[], migrated: false } : decodeTaskStorage(currentRaw);
              if (decoded && legacyPeerWouldDropTodos(decoded, currentRaw)) {
                const recovered = currentRaw !== null && preserveRawUnderLock(currentRaw, queuedPlannerGeneration);
                recoveryRawRef.current = recovered ? currentRaw : null;
                recoveryReplacementRawRef.current = null;
                fail(recovered
                  ? { kind: 'unsaved', reason: 'replace', message: persistenceMessages[document.documentElement.lang.startsWith('ru') ? 'ru' : 'en'].legacyTabReplacement }
                  : { kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
                return;
              }
              if (decoded && normalizingRef.current && !intentRef.current) {
                const normalized = normalizeLegacyRunningTasks(decoded.tasks, new Date().toISOString());
                const requiresWrite = decoded.migrated || normalized.changed;
                if (requiresWrite && currentRaw !== null && !preserveRawUnderLock(currentRaw, queuedPlannerGeneration)) {
                  publishExternal(normalized.tasks, decoded.reminders, decoded.todos, currentRaw, false, true);
                  migrationRef.current = true;
                  normalizingRef.current = normalized.changed;
                  fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
                  return;
                }
                blockedRef.current = false;
                recoveryRawRef.current = null;
                migrationRef.current = requiresWrite;
                normalizingRef.current = normalized.changed;
                publishExternal(normalized.tasks, decoded.reminders, decoded.todos, currentRaw, false, true);
                if (!requiresWrite && mountedRef.current) setPersistence({ kind: 'ready' });
                return;
              }
              fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: decoded?.tasks ?? [] });
              return;
            }
            const latestDesired = desiredRef.current;
            if (!migrationRef.current && sameSnapshots(latestDesired, confirmedTasksRef.current)) {
              intentRef.current = false;
              if (mountedRef.current) setPersistence({ kind: 'ready' });
              return;
            }
            if (queuedGeneration !== generationRef.current) return;
            const nextRaw = JSON.stringify(latestDesired);
            // Never replace a readable pre-v2 payload until its exact bytes are
            // durably recoverable under the same generation and lock.
            const currentVersion = rawFormatVersion(currentRaw);
            if (currentRaw !== null) {
              if (currentVersion !== 2 && !preserveRawUnderLock(currentRaw, queuedPlannerGeneration)) {
                fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
                return;
              }
            }
            const reference = v2RecoveryMarker(nextRaw, currentRaw, currentVersion);
            if (getActivePlannerGenerationStrict() !== queuedPlannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== currentRaw) {
              fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks, desiredRef.current.reminders), externalTasks: [] });
              return;
            }
            writePlannerValuesUnderLock({ [TASK_V2_REFERENCE_KEY]: reference, [TASK_STORAGE_KEY]: nextRaw });
            rawRef.current = nextRaw;
            confirmedTasksRef.current = latestDesired;
            migrationRef.current = false;
            normalizingRef.current = false;
            intentRef.current = false;
            if (mountedRef.current) setPersistence({ kind: 'ready' });
          });
          if (blockedRef.current || queuedGeneration === generationRef.current) break;
        }
      } catch {
        fail({ kind: 'unsaved', reason: 'write', message: message('unsaved') });
      } finally {
        drainingRef.current = false;
        if (!blockedRef.current && (!sameSnapshots(desiredRef.current, confirmedTasksRef.current) || migrationRef.current)) drain();
      }
    })();
  }, [fail, legacyPeerWouldDropTodos, preserveRawUnderLock, publishExternal]);

  const readLive = useCallback(async (source: 'snapshot' | 'live' | 'activation' | 'reload') => {
    if (typeof window === 'undefined') return;
    const reload = source === 'activation' || source === 'reload';
    const live = source === 'live';
    const allowLegacyPeerReplacement = source === 'reload';
    try {
      const readStateGeneration = generationRef.current;
      const plannerGeneration = getActivePlannerGenerationStrict();
      const raw = readPlannerValueStrict(TASK_STORAGE_KEY);
        const decoded = raw === null ? { tasks: [] as Task[], reminders: [] as ReminderRecord[], todos: [] as TodoItem[], migrated: false } : decodeTaskStorage(raw);
      if (!decoded) {
        const recovered = raw !== null && await preserveRaw(raw, plannerGeneration);
        if (generationRef.current !== readStateGeneration) {
          if (!intentRef.current) void readLive(source);
          return;
        }
        if (getActivePlannerGenerationStrict() !== plannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== raw) {
          void readLive(source);
          return;
        }
        recoveryRawRef.current = recovered ? raw : null;
        recoveryReplacementRawRef.current = null;
        fail({ kind: 'unsaved', reason: recovered ? 'invalid' : 'recovery', message: message('unsaved') });
        if (reload) publishExternal([], [], [], raw, true);
        return;
      }
      const hasLocalIntent = intentRef.current || !sameSnapshots(desiredRef.current, confirmedTasksRef.current);
      if (!reload && hasLocalIntent) {
        if (plannerGeneration !== plannerGenerationRef.current || raw !== rawRef.current) {
          fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks, desiredRef.current.reminders), externalTasks: decoded.tasks });
          return;
        }
        if (migrationRef.current && raw !== null) {
          const recovered = await preserveRaw(raw, plannerGeneration);
          if (generationRef.current !== readStateGeneration) {
            if (!intentRef.current) void readLive(source);
            return;
          }
          if (getActivePlannerGenerationStrict() !== plannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== raw) {
            void readLive(source);
            return;
          }
          if (!recovered) {
            fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
            return;
          }
        }
        blockedRef.current = false;
        drain();
        return;
      }
      const normalized = raw === rawRef.current && migrationRef.current
        ? { tasks: confirmedTasksRef.current.tasks, changed: normalizingRef.current }
        : normalizeLegacyRunningTasks(decoded.tasks, new Date().toISOString());
      // A legacy peer can only decode v1 and would silently erase the v2-only
      // collection. Automatic reads keep the confirmed v2 state in memory and
      // require the existing conflict resolution; an explicit user reload may
      // deliberately accept that replacement.
      const displacedV2 = !allowLegacyPeerReplacement && decoded.migrated && sameSnapshots(desiredRef.current, confirmedTasksRef.current)
        ? readV2RecoveryReference(plannerGeneration)
        : null;
      if (displacedV2 !== null) {
        const recovered = raw !== null && await preserveRaw(raw, plannerGeneration);
        if (
          generationRef.current !== readStateGeneration ||
          getActivePlannerGenerationStrict() !== plannerGeneration ||
          readPlannerValueStrict(TASK_STORAGE_KEY) !== raw ||
          readV2RecoveryReference(plannerGeneration) !== displacedV2 ||
          window.localStorage.getItem(legacyRecoveryKey(displacedV2)) !== displacedV2
        ) {
          void readLive(source);
          return;
        }
        recoveryRawRef.current = recovered ? raw : null;
        recoveryReplacementRawRef.current = recovered ? displacedV2 : null;
        fail(recovered
          ? { kind: 'unsaved', reason: 'replace', message: persistenceMessages[document.documentElement.lang.startsWith('ru') ? 'ru' : 'en'].displacedV2Recovery }
          : { kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
        return;
      }
      if (!allowLegacyPeerReplacement && legacyPeerWouldDropTodos(decoded, raw)) {
        const recovered = raw !== null && await preserveRaw(raw, plannerGeneration);
        if (generationRef.current !== readStateGeneration || getActivePlannerGenerationStrict() !== plannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== raw) {
          void readLive(source);
          return;
        }
        recoveryRawRef.current = recovered ? raw : null;
        recoveryReplacementRawRef.current = null;
        fail(recovered
          ? { kind: 'unsaved', reason: 'replace', message: persistenceMessages[document.documentElement.lang.startsWith('ru') ? 'ru' : 'en'].legacyTabReplacement }
          : { kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
        return;
      }
      const requiresWrite = migrationRef.current || decoded.migrated || normalized.changed;
      if (requiresWrite && raw !== null) {
        const recovered = await preserveRaw(raw, plannerGeneration);
        if (generationRef.current !== readStateGeneration) {
          if (!intentRef.current) void readLive(source);
          return;
        }
        if (getActivePlannerGenerationStrict() !== plannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== raw) {
          void readLive(source);
          return;
        }
        if (!recovered) {
          publishExternal(normalized.tasks, decoded.reminders, decoded.todos, raw, reload, live);
          migrationRef.current = true;
          normalizingRef.current = normalized.changed;
          fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
          return;
        }
      }
      blockedRef.current = false;
      recoveryRawRef.current = null;
      recoveryReplacementRawRef.current = null;
      migrationRef.current = requiresWrite;
      normalizingRef.current = normalized.changed;
      publishExternal(normalized.tasks, decoded.reminders, decoded.todos, raw, reload, live);
      plannerGenerationRef.current = plannerGeneration;
      if (requiresWrite) drain();
      else setPersistence({ kind: 'ready' });
    } catch {
      fail({ kind: 'unsaved', reason: 'read', message: message('unsaved') });
    }
  }, [drain, fail, legacyPeerWouldDropTodos, preserveRaw, publishExternal]);

  useEffect(() => {
    mountedRef.current = true;
    void readLive('snapshot');
    return () => { mountedRef.current = false; };
  }, [readLive]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || (event.key !== TASK_STORAGE_KEY && event.key !== null)) return;
      // A delayed event may describe the already-confirmed raw value. Do not
      // turn a pending local edit into a conflict for an unchanged snapshot.
      // Blocked states still reread it so recovery retries are never swallowed.
      try {
        if (!blockedRef.current && readPlannerValueStrict(TASK_STORAGE_KEY) === rawRef.current) return;
      } catch {
        // readLive reports the storage failure through the visible status.
      }
      void readLive('live');
    };
    window.addEventListener('storage', onStorage);
    const unsubscribe = onPlannerStorageChange((change) => {
      // A pointer activation replaces the planner snapshot. It clears stale
      // selection/undo state but never replays historical timer boundaries.
      if (change.activated === true) {
        void readLive('activation');
        return;
      }
      if (change.keys.length > 0 && !change.keys.includes(TASK_STORAGE_KEY)) return;
      // writePlannerValuesUnderLock emits to this tab after a successful local
      // write. Re-reading that exact generation/raw snapshot republishes it as
      // an external replacement and discards lifecycle undo history.
      // Keep blocked states observable so retry/recovery semantics remain.
      try {
        if (
          !blockedRef.current &&
          getActivePlannerGenerationStrict() === plannerGenerationRef.current &&
          readPlannerValueStrict(TASK_STORAGE_KEY) === rawRef.current
        ) return;
      } catch {
        // readLive reports the storage failure through the visible status.
      }
      void readLive('live');
    });
    return () => {
      window.removeEventListener('storage', onStorage);
      unsubscribe();
    };
  }, [readLive]);

  const registerLocalSnapshot = useCallback((snapshot: PersistedTaskSnapshot) => {
    desiredRef.current = snapshot;
    // A fresh local edit supersedes only a displaced-v2 replacement. Keep the
    // active raw recovery target so Recover can publish this newest intent.
    recoveryReplacementRawRef.current = null;
    try { plannerGenerationRef.current = getActivePlannerGenerationStrict(); } catch { /* drain reports the unavailable storage */ }
    generationRef.current += 1;
    intentRef.current = true;
  }, []);
  const persist = useCallback(() => drain(), [drain]);
  const retry = useCallback(() => {
    if (persistence.kind === 'conflict') {
      try {
        if (getActivePlannerGenerationStrict() === plannerGenerationRef.current && readPlannerValueStrict(TASK_STORAGE_KEY) === rawRef.current) {
          blockedRef.current = false;
          drain();
          return;
        }
      } catch {
        // readLive below reports the storage failure.
      }
      void readLive('snapshot');
      return;
    }
    if (persistence.kind === 'unsaved' && persistence.reason !== 'write') {
      if (persistence.reason === 'replace') return;
      void readLive('snapshot');
      return;
    }
    blockedRef.current = false;
    drain();
  }, [drain, persistence, readLive]);
  const reload = useCallback(() => {
    generationRef.current += 1;
    intentRef.current = false;
    blockedRef.current = false;
    recoveryReplacementRawRef.current = null;
    void readLive('reload');
  }, [readLive]);

  const recover = useCallback(() => {
    const expectedRaw = recoveryRawRef.current;
    const expectedReplacementRaw = recoveryReplacementRawRef.current;
    const recoveryGeneration = generationRef.current;
    let recoveryPlannerGeneration: string | null;
    try { recoveryPlannerGeneration = getActivePlannerGenerationStrict(); }
    catch {
      fail({ kind: 'unsaved', reason: 'read', message: message('unsaved') });
      return;
    }
    const lockManager = locks();
    if (expectedRaw === null) return;
    if (!lockManager) {
      fail({ kind: 'unsupported', message: message('unsupported') });
      return;
    }
    void lockManager.request(TASK_LOCK_NAME, async () => {
      try {
        if (
          recoveryRawRef.current !== expectedRaw ||
          generationRef.current !== recoveryGeneration ||
          getActivePlannerGenerationStrict() !== recoveryPlannerGeneration
        ) {
          if (getActivePlannerGenerationStrict() !== recoveryPlannerGeneration) {
            const currentRaw = readPlannerValueStrict(TASK_STORAGE_KEY);
            const decoded = currentRaw === null ? { tasks: [] as Task[], reminders: [] as ReminderRecord[] } : decodeTaskStorage(currentRaw);
            fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: decoded?.tasks ?? [] });
          }
          return;
        }
        const currentRaw = readPlannerValueStrict(TASK_STORAGE_KEY);
        if (currentRaw !== expectedRaw || recoveryRawRef.current !== expectedRaw) {
          const decoded = currentRaw === null ? { tasks: [] as Task[], reminders: [] as ReminderRecord[] } : decodeTaskStorage(currentRaw);
          fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: decoded?.tasks ?? [] });
          return;
        }
        if (!preserveRawUnderLock(expectedRaw, recoveryPlannerGeneration)) {
          fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
          return;
        }
        if (recoveryReplacementRawRef.current !== expectedReplacementRaw) {
          fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: [] });
          return;
        }
        const replacementRaw = expectedReplacementRaw ?? JSON.stringify(desiredRef.current);
        const replacement = decodeTaskStorage(replacementRaw);
        if (!replacement) {
          fail({ kind: 'unsaved', reason: 'recovery', message: message('unsaved') });
          return;
        }
        if (expectedReplacementRaw !== null &&
          (readV2RecoveryReference(recoveryPlannerGeneration) !== replacementRaw ||
            window.localStorage.getItem(legacyRecoveryKey(replacementRaw)) !== replacementRaw)) {
          fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: replacement.tasks });
          return;
        }
        if (getActivePlannerGenerationStrict() !== recoveryPlannerGeneration || readPlannerValueStrict(TASK_STORAGE_KEY) !== expectedRaw) {
          fail({ kind: 'conflict', message: message('conflict'), localTasks: projectTaskReminders(desiredRef.current.tasks ?? [], desiredRef.current.reminders ?? []), externalTasks: replacement.tasks });
          return;
        }
        writePlannerValuesUnderLock({
          [TASK_V2_REFERENCE_KEY]: v2RecoveryMarker(replacementRaw, currentRaw, rawFormatVersion(currentRaw)),
          [TASK_STORAGE_KEY]: replacementRaw,
        });
        publishExternal(replacement.tasks, replacement.reminders, replacement.todos, replacementRaw, false);
        migrationRef.current = false;
        intentRef.current = false;
        recoveryRawRef.current = null;
        recoveryReplacementRawRef.current = null;
        blockedRef.current = false;
        if (mountedRef.current) setPersistence({ kind: 'ready' });
      } catch {
        if (generationRef.current !== recoveryGeneration) return;
        fail({ kind: 'unsaved', reason: 'replace', message: message('unsaved') });
      }
    }).catch(() => {
      if (generationRef.current !== recoveryGeneration) return;
      fail({ kind: 'unsaved', reason: 'replace', message: message('unsaved') });
    });
  }, [fail, preserveRawUnderLock, publishExternal]);

  const isTaskPersistenceCurrent = useCallback(
    () => !blockedRef.current && !intentRef.current && !migrationRef.current,
    [],
  );

  const commitGuestCleanup = useCallback(async (acknowledgements: readonly GuestTransferAck[], isCurrent: () => boolean): Promise<SyncSnapshot> => {
    if (!isTaskPersistenceCurrent() || !isCurrent()) throw new Error('Guest cleanup is no longer current.');
    const expectedGeneration = getActivePlannerGenerationStrict();
    return withPlannerWrite(() => {
      if (!isTaskPersistenceCurrent() || !isCurrent() || getActivePlannerGenerationStrict() !== expectedGeneration)
        throw new Error('Guest cleanup is no longer current.');
      const generation = getActivePlannerGenerationStrict();
      const raw = readPlannerValueStrict(TASK_STORAGE_KEY);
      // A guest containing only custom workspaces legitimately has no task
      // value. Treat that absence as the empty current snapshot, while an
      // actual malformed or legacy value remains a hard failure below.
      const decoded = raw === null
        ? { tasks: [] as Task[], reminders: [] as ReminderRecord[], todos: [] as TodoItem[], migrated: false }
        : decodeTaskStorage(raw);
      // Malformed or legacy task storage must remain untouched.
      if (!decoded || decoded.migrated) throw new Error('Guest cleanup requires current v2 task storage.');
      const workspaceRaw = readPlannerValueStrict(WORKSPACE_STORAGE_KEY);
      let workspaceEntries: readonly WorkspaceEntry[];
      try {
        const parsed: unknown = workspaceRaw === null ? DEFAULT_WORKSPACES : JSON.parse(workspaceRaw);
        if (!Array.isArray(parsed) || !parsed.every((entry) => Boolean(entry) && typeof entry.id === 'string' && entry.id !== 'all' && typeof entry.label === 'string'))
          throw new Error('invalid workspace registry');
        workspaceEntries = parsed as WorkspaceEntry[];
      } catch {
        throw new Error('Guest cleanup requires a valid workspace registry.');
      }
      const current: SyncSnapshot = { ...canonicalTaskSnapshot(decoded.tasks, decoded.reminders, decoded.todos), workspaceEntries };
      const residual = planGuestCleanup(current, acknowledgements);
      const removed = residual.tasks.length !== current.tasks.length ||
        residual.reminders.length !== current.reminders.length ||
        residual.todos.length !== current.todos.length ||
        residual.workspaceEntries.length !== current.workspaceEntries.length;
      // A missing workspace key decodes to the defaults. Never materialize it,
      // refresh the v2 marker, or disturb persistence baselines merely because
      // no acknowledged record was eligible for deletion.
      if (!removed) return current;
      const nextRaw = raw === null ? null : JSON.stringify(canonicalTaskSnapshot(residual.tasks, residual.reminders, residual.todos));
      const nextWorkspaceRaw = JSON.stringify(residual.workspaceEntries);
      if (!isTaskPersistenceCurrent() || getActivePlannerGenerationStrict() !== expectedGeneration || getActivePlannerGenerationStrict() !== generation || readPlannerValueStrict(TASK_STORAGE_KEY) !== raw || readPlannerValueStrict(WORKSPACE_STORAGE_KEY) !== workspaceRaw || !isCurrent())
        throw new Error('Guest cleanup storage changed before commit.');
      if (nextRaw !== raw || nextWorkspaceRaw !== workspaceRaw) {
        writePlannerValuesUnderLock({
          ...(nextRaw === null ? {} : {
            [TASK_V2_REFERENCE_KEY]: v2RecoveryMarker(nextRaw, raw, 2),
            [TASK_STORAGE_KEY]: nextRaw,
          }),
          [WORKSPACE_STORAGE_KEY]: nextWorkspaceRaw,
        });
      }
      rawRef.current = nextRaw;
      confirmedTasksRef.current = canonicalTaskSnapshot(residual.tasks, residual.reminders, residual.todos);
      desiredRef.current = confirmedTasksRef.current;
      intentRef.current = false;
      migrationRef.current = false;
      normalizingRef.current = false;
      return residual;
    });
  }, [isTaskPersistenceCurrent]);

  return { persistence, isTaskPersistenceCurrent, registerLocalSnapshot, persist, retry, reload, recover, commitGuestCleanup };
}
