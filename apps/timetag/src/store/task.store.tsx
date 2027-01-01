'use client';

import React, {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Task,
  TaskStatus,
  WorkspaceType,
  CreateTaskInput,
  FilterState,
  SortState,
} from '@/domain/task.types';
import { applyPipeline, projectAccountTaskOrder, type TaskOrderRestore } from '@/domain/task.pipeline';
import {
  getDeadlineRemainingSec,
  getActivePomodoroConfig,
  toggleTimerState,
  toggleTimerWithBoundaries,
  resetTimerState,
  shouldTickTimer,
  tickTimer,
  tickTimerWithBoundaries,
  recoverPomodoroBoundariesFromSnapshot,
} from '@/domain/timer.logic';
import {
  DEFAULT_TIMER_RUNTIME,
  getSelectedTimerActions,
  isStartableWorkingTimer,
  isTimerRuntime,
  isWorkingTimer,
  readTimerRuntime,
  TIMER_RUNTIME_STORAGE_KEY,
  type SelectedTimerActions,
  type TimerRuntime,
} from '@/domain/timer.runtime';
import { generateId } from '@/domain/helpers';
import type { TodoItem } from '@/domain/todo.types';
import { isCanonicalIsoTimestamp } from '@/domain/task.date';
import { applyReminderCommandResult, type ReminderCommand, type ReminderCommandResult, type ReminderRecord, type ScheduledReminderRecord } from '@/domain/reminder.contract';
import { canonicalTaskSnapshot, createPortableTaskSnapshot, decodeTaskStorage, projectTaskReminders, useTaskPersistence, type DecodedTasks, type TaskPersistenceStatus } from './task.persistence';
import type { GuestTransferAck, SyncProjectionEvidence, SyncSnapshot, TaskOrderView } from '@/features/sync/client';
import {
  createWorkspaceId,
  DEFAULT_WORKSPACES,
  isBuiltInWorkspaceId,
  normalizeWorkspaceLabel,
  WORKSPACE_STORAGE_KEY,
  type WorkspaceEntry,
} from '@/domain/workspaces';
import {
  capturePlannerWriteIntent,
  onPlannerStorageChange,
  readPlannerValue,
  reconcilePlannerWriteIntent,
  updatePlannerValues,
  writePlannerValue,
} from '@/features/data/planner-storage';

const EMPTY_DURATION_PAUSE_SAMPLES: ReadonlyMap<string, string> = new Map();

// ============================================================================
// State
// ============================================================================

interface TaskState {
  tasks: Task[];
  reminders: ReminderRecord[];
  todos: TodoItem[];
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  accountTaskOrder?: TaskOrderView;
  accountOrderRestores?: readonly TaskOrderRestore[];
  searchQuery: string;
  selectedIds: Set<string>;
  /** Ephemeral page state; never part of the persisted task snapshot. */
  taskPageNumber: number;
  undoGeneration: number;
  interactionEpoch: number;
  lifecyclePointers: Map<string, number>;
  nextLifecycleToken: number;
  viewTarget: TransientTaskView | null;
  workspaceEntries: readonly WorkspaceEntry[];
  timerRuntime: TimerRuntime;
  /** Nonpersistent sample for all query consumers; never changes task data. */
  queryNowMs?: number;
  /** Transient marker for each timer advance, including live peer reconciliation. */
  timerTickRevision?: number;
  /** Exact wall-clock sample of the latest local interval tick. */
  lastTimerTickAt?: string;
  timerPhaseBoundaries?: Array<{ taskId: string; kind: 'work-ended' | 'break-ended'; at: string }>;
  durationPauseAtByTask?: ReadonlyMap<string, string>;
}

type WorkspaceRegistryFailure = Exclude<WorkspaceRegistryMutationResult, { ok: true }>['reason'];

class WorkspaceRegistryMutationError extends Error {
  constructor(readonly reason: WorkspaceRegistryFailure) {
    super(reason);
  }
}

function normalizeWorkspaceEntries(raw: string | null): readonly WorkspaceEntry[] | null {
  if (raw === null) return DEFAULT_WORKSPACES;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((entry): entry is WorkspaceEntry => Boolean(entry) && typeof entry.id === 'string' && typeof entry.label === 'string' && entry.id !== 'all');
}

function applyWorkspaceRegistryMutation(
  entries: readonly WorkspaceEntry[],
  mutation: WorkspaceRegistryMutation,
): { entries: readonly WorkspaceEntry[]; createdId?: WorkspaceType } {
  if (mutation.kind === 'remove') {
    const target = entries.find((entry) => entry.id === mutation.id);
    if (!target || target.label !== mutation.expectedLabel) throw new WorkspaceRegistryMutationError('storage');
    return { entries: entries.filter((entry) => entry.id !== mutation.id) };
  }

  const label = mutation.label.trim();
  if (!label) throw new WorkspaceRegistryMutationError('empty');

  const normalizedLabel = normalizeWorkspaceLabel(label);
  const reserved = mutation.reservedLabels.some((value) => normalizeWorkspaceLabel(value) === normalizedLabel);
  if (reserved) throw new WorkspaceRegistryMutationError('reserved');

  const duplicate = entries.some((entry) =>
    entry.id !== (mutation.kind === 'rename' ? mutation.id : undefined)
    && normalizeWorkspaceLabel(entry.label) === normalizedLabel,
  );
  if (duplicate) throw new WorkspaceRegistryMutationError('duplicate');

  if (mutation.kind === 'rename') {
    if (isBuiltInWorkspaceId(mutation.id)) throw new WorkspaceRegistryMutationError('built-in');
    const target = entries.find((entry) => entry.id === mutation.id);
    if (!target || target.label !== mutation.expectedLabel) throw new WorkspaceRegistryMutationError('storage');
    return { entries: entries.map((entry) => entry.id === mutation.id ? { ...entry, label } : entry) };
  }

  const id = createWorkspaceId(label, generateId);
  if (id === 'all') throw new WorkspaceRegistryMutationError('reserved');
  if (entries.some((entry) => entry.id === id)) throw new WorkspaceRegistryMutationError('duplicate');
  return { entries: [...entries, { id, label }], createdId: id };
}

interface SavedListView {
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  searchQuery: string;
  taskPageNumber: number;
}

interface SingleTaskView {
  id: string;
  status: TaskStatus;
  /** Carries the original group receipt context through a singleton receipt view. */
  savedView?: SavedListView;
}

interface TaskGroupView {
  ids: string[];
  status: TaskStatus;
  savedView: SavedListView;
}

type TransientTaskView = SingleTaskView | TaskGroupView;

interface SyncInteractionChanges {
  changedTaskIds: ReadonlySet<string>;
  fullResync: boolean;
}

type ProjectionReplacement = {
  workspaceEntries: readonly WorkspaceEntry[];
  interaction: 'identity' | SyncInteractionChanges;
};

interface LifecycleRecord {
  before: Task;
  after: Task;
  token: number;
  previousToken: number | null;
}

interface DeletedRecord {
  task: Task;
  order: number;
  lifecyclePointer: number | null;
}

// ============================================================================
// Actions
// ============================================================================

type TaskAction =
  | { type: 'SET_TASKS'; payload: Task[] }
  | { type: 'UPSERT_REMINDER'; payload: ReminderRecord; expected?: ReminderRecord | null }
  | { type: 'APPLY_REMINDER_RESULT'; payload: { reminderId: string; idempotencyKey: string; result: ReminderCommandResult } }
  | { type: 'REPLACE_PERSISTED_TASKS'; payload: Task[]; reminders?: ReminderRecord[]; todos?: TodoItem[]; clearSelection: boolean; projection?: ProjectionReplacement; liveTimerBoundaries?: Array<{ taskId: string; kind: 'work-ended' | 'break-ended'; at: string }> }
  | { type: 'RECONCILE_SYNC_INTERACTION'; changes: SyncInteractionChanges }
  | { type: 'ADD_TODO'; payload: { id: string; title: string; nowIso: string } }
  | { type: 'UPDATE_TODO'; payload: { id: string; title: string; expectedUpdatedAt: string; nowIso: string } }
  | { type: 'SET_TODO_COMPLETED'; payload: { id: string; completed: boolean; expectedUpdatedAt: string; nowIso: string } }
  | { type: 'DELETE_TODO'; payload: { id: string; expectedUpdatedAt: string } }
  | { type: 'UNDO_TODO'; payload: { before: TodoItem | null; after: TodoItem | null; generation: number } }
  | { type: 'ADD_TASK'; payload: CreateTaskInput; nowIso?: string }
  | { type: 'UPDATE_TASK'; payload: { id: string; updates: Partial<Task>; nowIso: string } }
  | { type: 'SET_PINNED'; payload: { id: string; pinned: boolean } }
  | { type: 'DELETE_TASK'; payload: string | { id: string; nowIso: string } }
  | { type: 'DELETE_SELECTED'; payload?: { nowIso: string } }
  | { type: 'TOGGLE_TIMER'; payload: { id: string; nowIso: string } }
  | { type: 'RESET_TIMER'; payload: { id: string; nowIso: string } }
  | { type: 'TICK_TIMERS'; payload: { nowIso: string } }
  | { type: 'SET_TIMER_RUNTIME'; payload: TimerRuntime }
  | { type: 'SET_WORKSPACE'; payload: WorkspaceType }
  | { type: 'SET_WORKSPACE_ENTRIES'; payload: readonly WorkspaceEntry[] }
  | { type: 'REFRESH_QUERY_CLOCK'; payload: number }
  | { type: 'SET_FILTER'; payload: Partial<FilterState> }
  | { type: 'CLEAR_FILTERS' }
  | { type: 'SET_SORT'; payload: SortState }
  | { type: 'SET_ACCOUNT_TASK_ORDER'; payload: TaskOrderView }
  | {
    type: 'MOVE_TASK_IN_ORDER';
    payload: {
      taskId: string;
      targetId: string;
      placement: TaskOrderPlacement;
      pageTaskIds: readonly string[];
      eligibleTaskIds: readonly string[];
    };
  }
  | { type: 'SET_SEARCH'; payload: string }
  | { type: 'CLEAR_SEARCH_AND_FILTERS' }
  | { type: 'SET_TASK_PAGE'; payload: number }
  | { type: 'TOGGLE_SELECT'; payload: string }
  | { type: 'SELECT_ALL' }
  | { type: 'CLEAR_SELECTION' }
  | { type: 'PAUSE_SELECTED'; payload: { nowIso: string } }
  | { type: 'PLAY_SELECTED'; payload: { nowIso: string } }
  | { type: 'RESET_SELECTED'; payload: { nowIso: string } }
  | { type: 'MARK_DONE_SELECTED'; payload: { nowIso: string } }
  | { type: 'ARCHIVE_SELECTED'; payload: { nowIso: string } }
  | { type: 'TRANSITION_TASKS'; payload: { ids: string[]; status: TaskStatus; nowIso: string } }
  | { type: 'UNDO_LIFECYCLE'; payload: { records: LifecycleRecord[]; generation: number; nowIso?: string } }
  | { type: 'SHOW_TARGET'; payload: { id: string; status: TaskStatus } }
  | { type: 'SHOW_TARGETS'; payload: { ids: string[]; status: TaskStatus } }
  | { type: 'RETURN_TO_SAVED_VIEW' }
  | { type: 'UNDO_DELETE'; payload: { records: DeletedRecord[]; currentOrders: Record<string, number>; generation: number; nowIso?: string; accountOrderRestores?: readonly TaskOrderRestore[] } };

/** A user query change and its wall-clock sample must publish atomically. */
type QueryStampedAction = TaskAction & { queryNowMs?: number };

// ============================================================================
// Defaults
// ============================================================================

const initialFilter: FilterState = {
  status: 'active',
  urgency: { normal: true, warn: true, danger: true, overdue: true },
  approachingRed: { enabled: false, windowMinutes: 10 },
  mode: { duration: true, pomodoro: true, deadline: true },
  hasReminders: 'any',
};

const initialSort: SortState = { field: 'createdAt', direction: 'desc' };
const TASK_PAGE_SIZE = 10;

type TaskOrderPlacement = 'before' | 'after';

interface TaskPage {
  number: number;
  total: number;
  size: number;
  items: Task[];
  start: number;
  end: number;
}

const initialState: TaskState = {
  tasks: [],
  reminders: [],
  todos: [],
  workspace: 'all',
  filter: initialFilter,
  sort: initialSort,
  searchQuery: '',
  selectedIds: new Set(),
  taskPageNumber: 1,
  undoGeneration: 0,
  interactionEpoch: 0,
  lifecyclePointers: new Map(),
  nextLifecycleToken: 0,
  viewTarget: null,
  workspaceEntries: DEFAULT_WORKSPACES,
  timerRuntime: DEFAULT_TIMER_RUNTIME,
};

const nonPersistentActionTypes = new Set<TaskAction['type']>([
  'REPLACE_PERSISTED_TASKS',
  'TICK_TIMERS',
  'SET_TIMER_RUNTIME',
  'SET_WORKSPACE',
  'SET_WORKSPACE_ENTRIES',
  'REFRESH_QUERY_CLOCK',
  'SET_FILTER',
  'CLEAR_FILTERS',
  'SET_SORT',
  'SET_ACCOUNT_TASK_ORDER',
  'SET_SEARCH',
  'CLEAR_SEARCH_AND_FILTERS',
  'SET_TASK_PAGE',
  'TOGGLE_SELECT',
  'SELECT_ALL',
  'CLEAR_SELECTION',
  'SHOW_TARGET',
  'SHOW_TARGETS',
  'RETURN_TO_SAVED_VIEW',
]);

// ============================================================================
// Task Factory
// ============================================================================

function createTask(input: CreateTaskInput, now = new Date().toISOString()): Task | null {

  // For deadline mode: calculate remainingSec from targetAt
  // For other modes: use durationSec with default fallback
  const timerMode = input.timerMode ?? 'duration';
  const isDeadlineMode = timerMode === 'deadline';
  if (isDeadlineMode && !isCanonicalIsoTimestamp(input.targetAt)) return null;
  if (!isDeadlineMode && input.dueAt !== undefined && !isCanonicalIsoTimestamp(input.dueAt)) return null;
  const pomodoro = timerMode === 'pomodoro'
    ? getActivePomodoroConfig(input.pomodoro)
    : null;

  const timerControls = input.timerControls ?? {
    autoStart: pomodoro?.autoStart ?? false,
    autoPlay: false,
    autoReset: false,
    allowOverdue: false,
  };
  let durationSec: number;
  if (isDeadlineMode) {
    // Seed from the same instant used for creation, so a past target is never
    // briefly presented as idle/zero before the next clock reconciliation.
    durationSec = getDeadlineRemainingSec(input.targetAt, now, timerControls.allowOverdue) ?? 0;
  } else if (pomodoro) {
    durationSec = pomodoro.workDurationMin * 60;
  } else {
    durationSec = input.durationSec ?? 25 * 60;
  }
  const shouldAutoStart = input.timerControls?.autoStart ?? pomodoro?.autoStart ?? false;

  return {
    id: generateId(),
    title: input.title,
    workspace: input.workspace === 'all' ? 'work' : (input.workspace ?? 'work'),
    status: 'active',
    timerMode,
    targetAt: input.targetAt,
    dueAt: isDeadlineMode ? undefined : input.dueAt,
    remainingSec: durationSec,
    originalDurationSec: isDeadlineMode ? Math.max(0, durationSec) : durationSec,
    // A Deadline is an absolute date/time and never occupies a working timer
    // slot, including when the General Auto Start preference is enabled.
    timerStatus: isDeadlineMode ? (durationSec <= 0 ? 'expired' : 'idle') : shouldAutoStart ? 'running' : 'idle',
    lastTimerUpdateAt: !isDeadlineMode && shouldAutoStart ? now : undefined,
    timerControls,
    pomodoro: pomodoro
      ? { ...pomodoro, currentCycle: 0, isBreak: false }
      : input.pomodoro,
    reminders: input.reminders ?? [],
    createdAt: now,
    updatedAt: now,
  };
}

function requestLinkedReminderOperation(reminders: ReminderRecord[], taskIds: Set<string>, operation: 'task-done' | 'task-delete' | 'task-undo-delete' | 'task-reopen', nowIso: string): ReminderRecord[] {
  const now = Date.parse(nowIso);
  return reminders.map((reminder) => {
    if (reminder.kind !== 'scheduled' || reminder.taskId === undefined || !taskIds.has(reminder.taskId) || !reminder.enabled || reminder.deleted === true) return reminder;
    const restoring = operation === 'task-undo-delete' || operation === 'task-reopen';
    const pastOccurrence = Date.parse(reminder.schedule.nextOccurrenceAt) <= now;
    // A past/delivered single occurrence cannot come back. Recurrences are
    // deliberately sent to the contract: it advances them to one future
    // occurrence without replaying anything that was missed.
    if (restoring && reminder.schedule.cadence === 'once' && (pastOccurrence || reminder.remote.state === 'already-delivered')) return reminder;
    if (!restoring && reminder.remote.state === 'already-delivered') return reminder;
    return {
      ...reminder,
      remote: {
        ...reminder.remote,
        state: 'pending',
        pendingOperation: operation,
        intentSequence: (reminder.remote.intentSequence ?? 0) + 1,
        issuedAt: nowIso,
        idempotencyKey: `${operation}:${reminder.id}:${reminder.remote.version ?? 0}:${(reminder.remote.intentSequence ?? 0) + 1}`,
      },
    };
  });
}

function lifecycleNowIso(action: QueryStampedAction): string | null {
  if (action.type === 'DELETE_TASK') return typeof action.payload === 'string' ? null : action.payload.nowIso;
  if (action.type === 'DELETE_SELECTED') return action.payload?.nowIso ?? null;
  if (action.type === 'UNDO_DELETE' || action.type === 'UNDO_LIFECYCLE') return action.payload.nowIso ?? null;
  if (action.type === 'MARK_DONE_SELECTED' || action.type === 'ARCHIVE_SELECTED' || action.type === 'TRANSITION_TASKS' || action.type === 'UPDATE_TASK') return action.payload.nowIso;
  return null;
}

function storedLifecycleTimestamp(previous: TaskState, next: TaskState, ids: ReadonlySet<string>): string | null {
  for (const id of ids) {
    const task = next.tasks.find((candidate) => candidate.id === id) ?? previous.tasks.find((candidate) => candidate.id === id);
    if (task && isCanonicalIsoTimestamp(task.updatedAt)) return task.updatedAt;
  }
  return null;
}

function shouldReconcileReminders(action: QueryStampedAction): boolean {
  return action.type === 'SET_TASKS' ||
    (action.type === 'REPLACE_PERSISTED_TASKS' && action.reminders === undefined) ||
    action.type === 'ADD_TASK' || action.type === 'DELETE_TASK' || action.type === 'DELETE_SELECTED' || action.type === 'UNDO_DELETE' ||
    action.type === 'MARK_DONE_SELECTED' || action.type === 'ARCHIVE_SELECTED' || action.type === 'TRANSITION_TASKS' || action.type === 'UNDO_LIFECYCLE' || action.type === 'UPDATE_TASK';
}

function legacyMarkerRecordId(taskId: string, markerId: string, index: number): string {
  return `legacy:${JSON.stringify([taskId, markerId, index])}`;
}

function legacyMarkerRecords(task: Task): ReminderRecord[] {
  return (task.reminders ?? []).map((marker, index) => ({
    id: legacyMarkerRecordId(task.id, marker.id, index),
    markerId: marker.id,
    taskId: task.id,
    enabled: marker.enabled,
    kind: 'legacy-marker' as const,
    remote: { state: 'cancelled' as const },
  }));
}

function ensureCanonicalReminderRecords(tasks: Task[], reminders: ReminderRecord[]): ReminderRecord[] {
  const existing = new Set(reminders.filter((reminder) => reminder.kind === 'legacy-marker').map((reminder) => reminder.id));
  const additions: ReminderRecord[] = [];
  tasks.forEach((task) => legacyMarkerRecords(task).forEach((record) => {
    if (!existing.has(record.id)) additions.push(record);
  }));
  return additions.length === 0 ? reminders : [...reminders, ...additions];
}

function replaceCanonicalLegacyReminderRecords(reminders: ReminderRecord[], task: Task): ReminderRecord[] {
  const projectionCounts = new Map<string, number>();
  reminders
    .filter((reminder) => reminder.kind === 'scheduled' && reminder.taskId === task.id)
    .forEach((reminder) => {
      const key = JSON.stringify([reminder.id, reminder.enabled]);
      projectionCounts.set(key, (projectionCounts.get(key) ?? 0) + 1);
    });
  const markers = (task.reminders ?? []).filter((marker) => {
    const key = JSON.stringify([marker.id, marker.enabled]);
    const remaining = projectionCounts.get(key) ?? 0;
    if (remaining === 0) return true;
    projectionCounts.set(key, remaining - 1);
    return false;
  });
  return [
    ...reminders.filter((reminder) => reminder.kind !== 'legacy-marker' || reminder.taskId !== task.id),
    ...legacyMarkerRecords({ ...task, reminders: markers }),
  ];
}

function reconcileLegacyReminderRecords(previous: TaskState, next: TaskState, action: QueryStampedAction, reminders: ReminderRecord[]): ReminderRecord[] {
  if (action.type === 'ADD_TASK') {
    const previousIds = new Set(previous.tasks.map((task) => task.id));
    return ensureCanonicalReminderRecords(next.tasks.filter((task) => !previousIds.has(task.id)), reminders);
  }
  if (action.type === 'UPDATE_TASK' && Object.hasOwn(action.payload.updates, 'reminders')) {
    const task = next.tasks.find((candidate) => candidate.id === action.payload.id);
    return task ? replaceCanonicalLegacyReminderRecords(reminders, task) : reminders;
  }
  if (action.type === 'SET_TASKS' || (action.type === 'REPLACE_PERSISTED_TASKS' && action.reminders === undefined)) {
    return ensureCanonicalReminderRecords(next.tasks, reminders);
  }
  return reminders;
}

/**
 * A sync snapshot is intentionally portable, so it cannot carry the browser
 * installation's schedule/version or an in-flight command.  Compare the same
 * portable representation before carrying that private state forward: a
 * server-side business edit must win rather than inheriting stale delivery
 * metadata from this device.
 */
function stableSnapshotValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSnapshotValue).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableSnapshotValue(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Sync restores portable records, whose optional fields can be present with
// `undefined` after decoding although JSON omitted them originally. That is
// the same wire projection, unlike the reminder business comparator above.
function stableSyncProjectionValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSyncProjectionValue).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${stableSyncProjectionValue(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * A sync acknowledgement can contain an optimistic non-timer mutation made on
 * this device while an unrelated running timer has advanced locally.  It is
 * safe to retain that advance only when replaying the incoming timer at the
 * exact local interval tick produces the current task.  In particular, this
 * is not a field-ignore comparison: every other task field, every collection,
 * and task ordering must still match exactly.
 */
function isTimerDerivedSyncAcknowledgement(
  state: TaskState,
  incomingTasks: readonly Task[],
  reminders: readonly ReminderRecord[],
  todos: readonly TodoItem[],
  workspaceEntries: readonly WorkspaceEntry[],
): boolean {
  if (!state.lastTimerTickAt || state.tasks.length !== incomingTasks.length) return false;
  if (stableSyncProjectionValue({ reminders: state.reminders, todos: state.todos, workspaceEntries: state.workspaceEntries })
    !== stableSyncProjectionValue({ reminders, todos, workspaceEntries })) return false;

  return incomingTasks.every((incoming, index) => {
    const current = state.tasks[index];
    return current?.id === incoming.id && sameProjectedTask(current, incoming, state.lastTimerTickAt);
  });
}

function sameProjectedTask(current: Task, incoming: Task, timerTickAt?: string): boolean {
  const expected = stableSyncProjectionValue(current);
  if (stableSyncProjectionValue(incoming) === expected) return true;
  const patch = timerTickAt ? tickTimer(incoming, timerTickAt) : null;
  return patch !== null && stableSyncProjectionValue({ ...incoming, ...patch }) === expected;
}

function syncTargetKey(entity: 'task' | 'todo', id: string): string {
  return `${entity}:${id}`;
}

function changedSyncTargets(
  state: TaskState,
  incoming: SyncSnapshot,
  previous: SyncProjectionEvidence | null,
  evidence: SyncProjectionEvidence,
  trackedKeys: Iterable<string>,
  fullResync: boolean,
): Set<string> {
  const changed = new Set<string>();
  const currentTasks = new Map(state.tasks.map((task) => [syncTargetKey('task', task.id), task]));
  const incomingTasks = new Map(incoming.tasks.map((task) => [syncTargetKey('task', task.id), task]));
  const currentTodos = new Map(state.todos.map((todo) => [syncTargetKey('todo', todo.id), todo]));
  const incomingTodos = new Map(incoming.todos.map((todo) => [syncTargetKey('todo', todo.id), todo]));
  const keys = new Set([
    ...currentTasks.keys(), ...incomingTasks.keys(), ...currentTodos.keys(), ...incomingTodos.keys(), ...trackedKeys,
  ]);
  for (const key of keys) {
    const revision = evidence.revisions[key];
    const before = previous?.revisions[key];
    const acknowledgement = evidence.localAcknowledgements.get(key);
    const acknowledgedHere = acknowledgement !== undefined && acknowledgement.revision === revision;
    const currentTask = currentTasks.get(key);
    const incomingTask = incomingTasks.get(key);
    const incomingTodo = incomingTodos.get(key);
    const isPresent = incomingTask !== undefined || incomingTodo !== undefined;
    const pendingAgrees = evidence.pendingBases.has(key) && evidence.pendingBases.get(key) === (revision ?? null);
    const sameValue = currentTask && incomingTask
      ? sameProjectedTask(currentTask, incomingTask, state.lastTimerTickAt)
      : currentTask === incomingTask && stableSyncProjectionValue(currentTodos.get(key)) === stableSyncProjectionValue(incomingTodo);
    // Projection absence can be optimistic, a confirmed tombstone, or loss of
    // history. Only the first two can support this device's delete receipt.
    const provenAfterReset = isPresent
      ? revision !== undefined || pendingAgrees
      : (revision !== undefined && pendingAgrees) || (acknowledgedHere && acknowledgement.kind === 'delete');
    if (!sameValue || evidence.unverifiedTargets.has(key)
      || (revision !== before && !acknowledgedHere)
      || (fullResync && !provenAfterReset)) changed.add(key);
  }
  return changed;
}

function sameReminderBusiness(left: unknown, right: unknown): boolean {
  return stableSnapshotValue(left) === stableSnapshotValue(right);
}

function preserveLocalReminderTransport(
  previous: readonly ReminderRecord[],
  previousTasks: readonly Task[],
  incoming: readonly ReminderRecord[],
  incomingTasks: readonly Task[],
): ReminderRecord[] {
  const previousById = new Map(previous.map((reminder) => [reminder.id, reminder]));
  // Reuse the canonical portable mapper once per collection. Besides avoiding
  // a second definition of pending/task-done semantics, passing each full
  // task collection retains the attached-versus-detached distinction.
  const previousPortableById = new Map(createPortableTaskSnapshot([...previousTasks], [...previous]).reminders.map((reminder) => [reminder.id, reminder]));
  const incomingPortableById = new Map(createPortableTaskSnapshot([...incomingTasks], [...incoming]).reminders.map((reminder) => [reminder.id, reminder]));
  return incoming.map((reminder) => {
    const local = previousById.get(reminder.id);
    if (!local || local.kind !== 'scheduled' || reminder.kind !== 'scheduled') return reminder;

    // A portable pull is allowed to retain private transport only when it is
    // the same business record. This also preserves a pending create echo
    // (portable pending is canonically active), but a real server edit or a
    // detached/deleted related task wins rather than being cancelled locally.
    return sameReminderBusiness(previousPortableById.get(reminder.id), incomingPortableById.get(reminder.id))
      ? { ...reminder, remote: { ...local.remote } }
      : reminder;
  });
}

function applyReminderLifecycle(previous: TaskState, next: TaskState, action: QueryStampedAction): TaskState {
  // Existing reducer fixtures and older in-memory callers predate canonical
  // reminders. Preserve their exact task-only shape until Provider hydration.
  if (!Array.isArray(previous.reminders) && !Array.isArray(next.reminders)) return next;
  const before = new Map(previous.tasks.map((task) => [task.id, task]));
  const after = new Map(next.tasks.map((task) => [task.id, task]));
  const removed = new Set([...before.keys()].filter((id) => !after.has(id)));
  const restored = new Set([...after.keys()].filter((id) => !before.has(id)));
  const done = new Set([...after.entries()].filter(([id, task]) => task.status === 'done' && before.get(id)?.status !== 'done').map(([id]) => id));
  const archived = new Set([...after.entries()].filter(([id, task]) => task.status === 'archived' && before.get(id)?.status === 'active').map(([id]) => id));
  // Archive → active restores a schedule suspended by archive. It remains
  // separate from completed-task Reopen and deleted-task Undo.
  const reopened = new Set([...after.entries()].filter(([id, task]) => task.status === 'active' && before.get(id)?.status === 'done' && !restored.has(id)).map(([id]) => id));
  const unarchived = new Set([...after.entries()].filter(([id, task]) => task.status === 'active' && before.get(id)?.status === 'archived' && !restored.has(id)).map(([id]) => id));
  const affectedIds = new Set([...removed, ...done, ...archived, ...restored, ...reopened, ...unarchived]);
  // Legacy direct reducer callers did not carry an intent clock. Their stored
  // task revision is deterministic, unlike sampling wall time inside reducer.
  const nowIso = lifecycleNowIso(action) ?? storedLifecycleTimestamp(previous, next, affectedIds);
  let reminders = reconcileLegacyReminderRecords(previous, next, action, next.reminders ?? previous.reminders ?? []);
  if (nowIso) {
    if (removed.size) reminders = requestLinkedReminderOperation(reminders, removed, 'task-delete', nowIso);
    if (done.size) reminders = requestLinkedReminderOperation(reminders, done, 'task-done', nowIso);
    if (archived.size) reminders = requestLinkedReminderOperation(reminders, archived, 'task-delete', nowIso);
    const restoredActive = new Set([...restored].filter((id) => after.get(id)?.status === 'active'));
    if (restoredActive.size) reminders = requestLinkedReminderOperation(reminders, restoredActive, 'task-undo-delete', nowIso);
    if (reopened.size) reminders = requestLinkedReminderOperation(reminders, reopened, 'task-reopen', nowIso);
    if (unarchived.size) reminders = requestLinkedReminderOperation(reminders, unarchived, 'task-undo-delete', nowIso);
  }
  return reminders === next.reminders ? next : { ...next, reminders, tasks: projectTaskReminders(next.tasks, reminders) };
}

function taskUpdatesPreserveDateInvariants(task: Task, updates: Partial<Task>): boolean {
  const nextMode = updates.timerMode ?? task.timerMode;
  if (nextMode !== 'deadline') {
    return updates.dueAt === undefined || isCanonicalIsoTimestamp(updates.dueAt);
  }
  const nextTargetAt = Object.hasOwn(updates, 'targetAt') ? updates.targetAt : task.targetAt;

  // Old releases could persist a Deadline without a target. Keep that record
  // readable and operable until its date/mode is actually changed.
  if (task.timerMode === 'deadline' && task.targetAt === undefined && nextTargetAt === undefined) return true;
  return isCanonicalIsoTimestamp(nextTargetAt);
}

function withoutDeadlineDueAt(task: Task, updates: Partial<Task>): Partial<Task> {
  if ((updates.timerMode ?? task.timerMode) !== 'deadline' || (task.dueAt === undefined && !Object.hasOwn(updates, 'dueAt'))) return updates;
  const remainingUpdates = { ...updates };
  return { ...remainingUpdates, dueAt: undefined };
}

function freezeTask(task: Task, status: TaskStatus, nowIso: string): Task {
  const deadlineAt = task.targetAt ? new Date(task.targetAt).getTime() : Number.NaN;
  const shouldReconcileDeadline =
    task.timerMode === 'deadline' && task.status === 'active' && Number.isFinite(deadlineAt);
  // Deadline derives from its actual target even for legacy `running` and
  // `expired` snapshots; never let that stored status suppress the freeze.
  const timerPatch = shouldReconcileDeadline
    ? tickTimer(task, nowIso) ?? {}
    : task.timerStatus === 'running'
      ? toggleTimerState(task, nowIso)
      : {};

  return {
    ...task,
    ...timerPatch,
    status,
    timerStatus:
      task.timerMode === 'deadline'
        ? timerPatch.timerStatus ?? task.timerStatus
        : task.timerStatus === 'expired' || timerPatch.timerStatus === 'expired' ? 'expired' : 'paused',
    lastTimerUpdateAt: undefined,
    ...(task.pinned ? { pinned: false } : {}),
    updatedAt: nowIso,
  };
}

function isRunnableTask(task: Task): boolean {
  return task.status === 'active';
}

interface TimerPauseObservation {
  boundaries: Array<{ taskId: string; kind: 'work-ended' | 'break-ended'; at: string }>;
  didAdvance: boolean;
  durationPauseAtByTask: Map<string, string>;
}

function pauseWorkingTimer(task: Task, nowIso: string, observation?: TimerPauseObservation): Task {
  if (task.status !== 'active' || !isWorkingTimer(task) || task.timerStatus !== 'running') return task;
  if (!observation) return { ...task, ...toggleTimerState(task, nowIso) };
  const result = toggleTimerWithBoundaries(task, nowIso);
  if (result.didAdvance) {
    observation.didAdvance = true;
    result.boundaries.forEach((boundary) => observation.boundaries.push({ taskId: task.id, ...boundary }));
    if (task.timerMode === 'duration' && result.patch.timerStatus === 'paused') {
      observation.durationPauseAtByTask.set(task.id, nowIso);
    }
  }
  return { ...task, ...result.patch };
}

function createTimerPauseObservation(): TimerPauseObservation {
  return { boundaries: [], didAdvance: false, durationPauseAtByTask: new Map() };
}

function observeUserTimerAdvance(
  state: TaskState,
  advance: (observation: TimerPauseObservation) => Task[],
): TaskState {
  const observation = createTimerPauseObservation();
  const tasks = advance(observation);
  if (!observation.didAdvance) return { ...state, tasks };
  return {
    ...state,
    tasks,
    timerTickRevision: (state.timerTickRevision ?? 0) + 1,
    timerPhaseBoundaries: observation.boundaries,
    durationPauseAtByTask: observation.durationPauseAtByTask,
  };
}

function pauseSelectedTimers(
  state: TaskState,
  shouldPause: (task: Task) => boolean,
  nowIso: string,
): TaskState {
  return observeUserTimerAdvance(state, (observation) => state.tasks.map((task) => (
    shouldPause(task) ? pauseWorkingTimer(task, nowIso, observation) : task
  )));
}

function startWorkingTimers(
  tasks: Task[],
  ids: ReadonlySet<string>,
  timerRuntime: TimerRuntime,
  nowIso: string,
  observation?: TimerPauseObservation,
): Task[] {
  const starters = new Set(tasks.filter((task) => ids.has(task.id) && isStartableWorkingTimer(task)).map((task) => task.id));
  if (starters.size === 0) return tasks;
  const shouldPauseOthers = timerRuntime === 'one';
  return tasks.map((task) => {
    if (starters.has(task.id)) return { ...task, ...toggleTimerState(task, nowIso) };
    return shouldPauseOthers ? pauseWorkingTimer(task, nowIso, observation) : task;
  });
}

/**
 * Restores retain their exact snapshots unless One timer would revive a second
 * working clock. Existing running work is never changed by an indirect restore.
 */
function reconcileRestoredWorkingTimers(
  tasks: Task[],
  restoredIds: ReadonlySet<string>,
  timerRuntime: TimerRuntime,
  nowIso: string | undefined,
): Task[] {
  if (!nowIso) return tasks;
  const restoredRunning = tasks.filter((task) => (
    restoredIds.has(task.id) && task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'
  ));
  if (restoredRunning.length === 0) return tasks;
  if (timerRuntime !== 'one') return tasks;
  const hasIncumbent = tasks.some((task) => (
    !restoredIds.has(task.id) && task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'
  ));
  if (!hasIncumbent && restoredRunning.length === 1) return tasks;
  return tasks.map((task) => restoredIds.has(task.id) ? pauseWorkingTimer(task, nowIso) : task);
}

function isGroupView(viewTarget: TransientTaskView | null): viewTarget is TaskGroupView {
  return viewTarget != null && 'ids' in viewTarget;
}

function hasWorkspaceScope(workspace: WorkspaceType, entries?: readonly WorkspaceEntry[]): boolean {
  // Legacy state fixtures can lack a registry snapshot; retain their saved
  // workspace until a live entries array establishes that it was removed.
  return workspace === 'all' || entries?.some((entry) => entry.id === workspace) !== false;
}

/** Scoped receipt views deliberately bypass saved filters but retain their saved sort order. */
function selectRenderedTasks(state: TaskState): Task[] {
  const viewTarget = state.viewTarget;
  const order = state.accountTaskOrder;
  const accountOrder = order && order.kind !== 'inactive'
    ? { accountOrderIds: order.ids, accountOrderRestores: state.accountOrderRestores }
    : undefined;
  if (viewTarget) {
    if (isGroupView(viewTarget)) {
      const ids = new Set(viewTarget.ids);
      return applyPipeline(state.tasks.filter((task) => ids.has(task.id) && task.status === viewTarget.status), {
        workspace: 'all',
        filter: { ...initialFilter, status: viewTarget.status },
        sort: viewTarget.savedView.sort,
        searchQuery: '',
        workspaceEntries: state.workspaceEntries,
        nowMs: state.queryNowMs,
        ...accountOrder,
      });
    }
    const target = state.tasks.find((task) => task.id === viewTarget.id && task.status === viewTarget.status);
    if (target) {
      return applyPipeline([target], {
        workspace: 'all',
        filter: { ...initialFilter, status: viewTarget.status },
        sort: state.sort,
        searchQuery: '',
        workspaceEntries: state.workspaceEntries,
        nowMs: state.queryNowMs,
      });
    }
  }
  return applyPipeline(state.tasks, {
    workspace: state.workspace,
    filter: state.filter,
    sort: state.sort,
    searchQuery: state.searchQuery,
    workspaceEntries: state.workspaceEntries,
    nowMs: state.queryNowMs,
    ...accountOrder,
  });
}

function getTaskPageNumber(state: TaskState): number {
  return Number.isInteger(state.taskPageNumber) && state.taskPageNumber > 0 ? state.taskPageNumber : 1;
}

function selectTaskPage(state: TaskState, tasks = selectRenderedTasks(state)): TaskPage {
  const total = Math.max(1, Math.ceil(tasks.length / TASK_PAGE_SIZE));
  const number = Math.min(getTaskPageNumber(state), total);
  const offset = (number - 1) * TASK_PAGE_SIZE;
  const items = tasks.slice(offset, offset + TASK_PAGE_SIZE);
  return {
    number,
    total,
    size: TASK_PAGE_SIZE,
    items,
    start: items.length === 0 ? 0 : offset + 1,
    end: offset + items.length,
  };
}

function selectVisibleTasks(state: TaskState): Task[] {
  return selectTaskPage(state).items;
}

function selectSelectedVisibleTasks(state: TaskState, status?: TaskStatus): Task[] {
  return selectVisibleTasks(state).filter((task) => state.selectedIds.has(task.id) && (!status || task.status === status));
}

function sameTaskIdOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sameManualOrderQuery(left: TaskState, right: TaskState): boolean {
  return left.interactionEpoch === right.interactionEpoch && left.workspace === right.workspace
    && left.filter === right.filter && left.sort === right.sort && left.searchQuery === right.searchQuery
    && left.viewTarget === right.viewTarget && left.taskPageNumber === right.taskPageNumber
    && left.workspaceEntries === right.workspaceEntries;
}

/**
 * Manual order owns only the current page's eligible rows. The caller's page
 * snapshot must still be current so delayed drag/dialog submissions cannot
 * reorder a newer query, page, or filter result.
 */
function moveTaskInCurrentOrder(
  state: TaskState,
  taskId: string,
  targetId: string,
  placement: TaskOrderPlacement,
  pageTaskIds: readonly string[],
  eligibleTaskIds: readonly string[],
): TaskState {
  if (state.accountTaskOrder || state.sort.field !== 'myOrder' || state.viewTarget || taskId === targetId) return state;

  const currentPageTaskIds = selectVisibleTasks(state).map((task) => task.id);
  if (!sameTaskIdOrder(pageTaskIds, currentPageTaskIds)) return state;

  const eligibleIds = [...eligibleTaskIds];
  const eligibleSet = new Set(eligibleIds);
  if (eligibleIds.length < 2 || eligibleSet.size !== eligibleIds.length) return state;

  const pageIndexes = new Map(currentPageTaskIds.map((id, index) => [id, index]));
  let previousIndex = -1;
  for (const id of eligibleIds) {
    const pageIndex = pageIndexes.get(id);
    if (pageIndex === undefined || pageIndex <= previousIndex) return state;
    previousIndex = pageIndex;
  }
  if (!eligibleSet.has(taskId) || !eligibleSet.has(targetId)) return state;

  const reorderedIds = eligibleIds.filter((id) => id !== taskId);
  const targetIndex = reorderedIds.indexOf(targetId);
  reorderedIds.splice(targetIndex + (placement === 'after' ? 1 : 0), 0, taskId);
  if (sameTaskIdOrder(eligibleIds, reorderedIds)) return state;

  const slots = state.tasks.reduce<Array<{ index: number; id: string }>>((result, task, index) => {
    if (eligibleSet.has(task.id)) result.push({ index, id: task.id });
    return result;
  }, []);
  if (slots.length !== eligibleIds.length || !sameTaskIdOrder(slots.map((slot) => slot.id), eligibleIds)) return state;

  const tasksById = new Map(state.tasks.map((task) => [task.id, task]));
  const tasks = [...state.tasks];
  slots.forEach(({ index }, slotIndex) => {
    tasks[index] = tasksById.get(reorderedIds[slotIndex])!;
  });
  return { ...state, tasks };
}

function reconcileVisibleSelection(next: TaskState): TaskState {
  if (next.selectedIds.size === 0) return next;
  const visibleIds = new Set(selectVisibleTasks(next).map((task) => task.id));
  const selectedIds = new Set([...next.selectedIds].filter((id) => visibleIds.has(id)));
  if (selectedIds.size === next.selectedIds.size) return next;
  return { ...next, selectedIds };
}

function reconcileTaskPage(next: TaskState): TaskState {
  // Page one is valid without asking the expensive rendered-task selector to
  // rerun filter and sort work on timer ticks. Keep legacy callers' absent
  // value referentially stable for rejected actions as well.
  if (next.taskPageNumber === undefined || next.taskPageNumber === 1) return next;
  const page = selectTaskPage(next);
  return page.number === next.taskPageNumber ? next : { ...next, taskPageNumber: page.number };
}

function reconcileTransientView(state: TaskState, next: TaskState): TaskState {
  const target = next.viewTarget;
  if (isGroupView(target)) return next;
  if (target && next.tasks.some((task) => task.id === target.id && task.status === target.status)) return next;
  if (!state.viewTarget && !target) return next;
  return target ? { ...next, viewTarget: null } : next;
}

function reconcileSyncInteraction(state: TaskState, { changedTaskIds, fullResync }: SyncInteractionChanges): TaskState {
  const lifecyclePointers = new Map(state.lifecyclePointers);
  for (const id of changedTaskIds) lifecyclePointers.delete(id);
  const viewTarget = state.viewTarget;
  return {
    ...state,
    lifecyclePointers,
    selectedIds: fullResync ? new Set([...state.selectedIds].filter((id) => !changedTaskIds.has(id))) : state.selectedIds,
    viewTarget: viewTarget && !isGroupView(viewTarget) && changedTaskIds.has(viewTarget.id) ? null : viewTarget,
  };
}

function replaceWorkspaceEntries(state: TaskState, entries: readonly WorkspaceEntry[]): TaskState {
  if (hasWorkspaceScope(state.workspace, entries)) return { ...state, workspaceEntries: entries };
  return { ...state, workspace: 'all', workspaceEntries: entries, taskPageNumber: 1, selectedIds: new Set() };
}

function matchesLifecycleRecord(current: Task | undefined, pointer: number | undefined, record: LifecycleRecord): boolean {
  return current !== undefined && current.status === record.after.status && pointer === record.token;
}

const lineageManagedActions = new Set<TaskAction['type']>([
  'TRANSITION_TASKS',
  'UNDO_LIFECYCLE',
  'DELETE_TASK',
  'DELETE_SELECTED',
  'UNDO_DELETE',
  'REPLACE_PERSISTED_TASKS',
  'TICK_TIMERS',
]);

function invalidateChangedLifecyclePointers(previous: TaskState, next: TaskState): TaskState {
  if (previous.tasks === next.tasks || !next.lifecyclePointers || next.lifecyclePointers.size === 0) return next;
  const previousById = new Map(previous.tasks.map((task) => [task.id, task]));
  const nextById = new Map(next.tasks.map((task) => [task.id, task]));
  const lifecyclePointers = new Map(next.lifecyclePointers ?? []);
  let changed = false;
  for (const id of lifecyclePointers.keys()) {
    const before = previousById.get(id);
    const after = nextById.get(id);
    if (!after || !before || (before !== after && JSON.stringify(before) !== JSON.stringify(after))) {
      lifecyclePointers.delete(id);
      changed = true;
    }
  }
  return changed ? { ...next, lifecyclePointers } : next;
}

// ============================================================================
// Reducer (delegates to domain functions)
// ============================================================================

function reduceTaskAction(state: TaskState, action: QueryStampedAction): TaskState {
  switch (action.type) {
    case 'SET_TASKS':
      return { ...state, tasks: action.payload };

    case 'UPSERT_REMINDER': {
      const index = state.reminders.findIndex((reminder) => reminder.id === action.payload.id);
      const current = index < 0 ? null : state.reminders[index];
      if (action.expected !== undefined && JSON.stringify(current) !== JSON.stringify(action.expected)) return state;
      const reminders = index < 0 ? [...state.reminders, action.payload] : state.reminders.map((reminder, current) => current === index ? action.payload : reminder);
      return { ...state, reminders, tasks: projectTaskReminders(state.tasks, reminders) };
    }

    case 'APPLY_REMINDER_RESULT': {
      let changed = false;
      const reminders = state.reminders.map((reminder) => {
        if (reminder.id !== action.payload.reminderId || reminder.kind !== 'scheduled' || reminder.remote.idempotencyKey !== action.payload.idempotencyKey) return reminder;
        const { result } = action.payload;
        if (result.kind === 'success' && result.reminder && (
          result.reminder.id !== reminder.id || result.reminder.taskId !== reminder.taskId ||
          result.reminder.kind !== 'scheduled' ||
          (reminder.remote.scheduleId !== undefined && result.reminder.remote.scheduleId !== reminder.remote.scheduleId)
        )) return reminder;
        if (result.kind === 'conflict' && (
          result.current.id !== reminder.id || result.current.taskId !== reminder.taskId ||
          result.current.kind !== 'scheduled' ||
          (reminder.remote.scheduleId !== undefined && result.current.remote.scheduleId !== reminder.remote.scheduleId)
        )) return reminder;
        const command = {
          operation: reminder.remote.pendingOperation ?? 'update', reminderId: reminder.id,
          ...(reminder.taskId !== undefined ? { taskId: reminder.taskId } : {}),
          ...(reminder.remote.scheduleId !== undefined ? { scheduleId: reminder.remote.scheduleId } : {}),
          ...(reminder.remote.version !== undefined ? { expectedVersion: reminder.remote.version } : {}),
          ...(reminder.remote.occurrenceId !== undefined ? { occurrenceId: reminder.remote.occurrenceId } : {}),
          idempotencyKey: action.payload.idempotencyKey,
          issuedAt: reminder.remote.issuedAt ?? new Date(0).toISOString(),
        } as ReminderCommand;
        const applied = applyReminderCommandResult(reminder, command, result);
        changed = applied !== reminder;
        return applied;
      });
      return changed ? { ...state, reminders, tasks: projectTaskReminders(state.tasks, reminders) } : state;
    }

    case 'REPLACE_PERSISTED_TASKS': {
      const interaction = action.projection?.interaction;
      const reconciled = interaction && interaction !== 'identity'
        ? reconcileSyncInteraction(state, interaction)
        : {
          ...state,
          selectedIds: action.clearSelection ? new Set<string>() : state.selectedIds,
          undoGeneration: state.undoGeneration + 1,
          interactionEpoch: interaction === 'identity' ? state.interactionEpoch + 1 : state.interactionEpoch,
          ...(interaction === 'identity' ? { searchQuery: '', taskPageNumber: 1, accountTaskOrder: undefined, accountOrderRestores: undefined } : {}),
          lifecyclePointers: new Map<string, number>(),
          viewTarget: interaction !== 'identity' && isGroupView(state.viewTarget) ? state.viewTarget : null,
        };
      const replaced = {
        ...reconciled,
        ...(action.liveTimerBoundaries !== undefined ? {
          timerTickRevision: (state.timerTickRevision ?? 0) + 1,
          timerPhaseBoundaries: action.liveTimerBoundaries,
          durationPauseAtByTask: new Map(),
        } : {}),
        // A subsequent acknowledgement may only retain timer drift produced
        // after this accepted projection.
        lastTimerTickAt: undefined,
        tasks: action.reminders ? projectTaskReminders(action.payload, action.reminders) : action.payload,
        reminders: action.reminders ?? state.reminders,
        todos: action.todos ?? state.todos,
      };
      return action.projection ? replaceWorkspaceEntries(replaced, action.projection.workspaceEntries) : replaced;
    }

    case 'RECONCILE_SYNC_INTERACTION':
      return reconcileSyncInteraction(state, action.changes);

    case 'SET_ACCOUNT_TASK_ORDER': {
      const order = action.payload;
      if (order.kind === 'inactive') {
        return state.accountTaskOrder ? { ...state, accountTaskOrder: undefined, accountOrderRestores: undefined } : state;
      }
      if (state.accountTaskOrder === order) return state;
      const ids = new Set(order.ids);
      const live = new Set(state.tasks.map((task) => task.id));
      return {
        ...state,
        accountTaskOrder: order,
        accountOrderRestores: state.accountOrderRestores?.filter(({ id }) => live.has(id) && !ids.has(id)),
      };
    }

    case 'ADD_TODO': {
      const id = action.payload.id.trim();
      const title = action.payload.title.trim();
      if (!id || !title || !isCanonicalIsoTimestamp(action.payload.nowIso) || state.todos.some((todo) => todo.id === id)) return state;
      const todo: TodoItem = {
        id,
        title,
        createdAt: action.payload.nowIso,
        updatedAt: action.payload.nowIso,
        completedAt: null,
      };
      return { ...state, todos: [...state.todos, todo] };
    }

    case 'UPDATE_TODO': {
      const title = action.payload.title.trim();
      if (!title || !isCanonicalIsoTimestamp(action.payload.nowIso)) return state;
      let changed = false;
      const todos = state.todos.map((todo) => {
        if (todo.id !== action.payload.id) return todo;
        if (todo.updatedAt !== action.payload.expectedUpdatedAt || todo.title === title) return todo;
        changed = true;
        return { ...todo, title, updatedAt: action.payload.nowIso };
      });
      return changed ? { ...state, todos } : state;
    }

    case 'SET_TODO_COMPLETED': {
      if (!isCanonicalIsoTimestamp(action.payload.nowIso)) return state;
      let changed = false;
      const todos = state.todos.map((todo) => {
        if (todo.id !== action.payload.id) return todo;
        if (todo.updatedAt !== action.payload.expectedUpdatedAt || (todo.completedAt !== null) === action.payload.completed) return todo;
        changed = true;
        return { ...todo, updatedAt: action.payload.nowIso, completedAt: action.payload.completed ? action.payload.nowIso : null };
      });
      return changed ? { ...state, todos } : state;
    }

    case 'DELETE_TODO': {
      const current = state.todos.find((todo) => todo.id === action.payload.id);
      if (!current || current.updatedAt !== action.payload.expectedUpdatedAt) return state;
      return { ...state, todos: state.todos.filter((todo) => todo.id !== current.id) };
    }

    case 'UNDO_TODO': {
      if (action.payload.generation !== state.undoGeneration) return state;
      const { before, after } = action.payload;
      if (before === null && after === null) return state;
      const current = after === null ? undefined : state.todos.find((todo) => todo.id === after.id);
      if (after === null) {
        if (!before || state.todos.some((todo) => todo.id === before.id)) return state;
        return { ...state, todos: [...state.todos, before] };
      }
      if (!current || stableSyncProjectionValue(current) !== stableSyncProjectionValue(after)) return state;
      if (before === null) return { ...state, todos: state.todos.filter((todo) => todo.id !== after.id) };
      return { ...state, todos: state.todos.map((todo) => todo.id === before.id ? before : todo) };
    }

    case 'ADD_TASK': {
      const task = createTask(action.payload, action.nowIso);
      if (!task) return state;
      const shouldStart = task.timerStatus === 'running';
      const created = shouldStart ? { ...task, timerStatus: 'idle' as const, lastTimerUpdateAt: undefined } : task;
      const tasks = [created, ...state.tasks];
      if (!shouldStart) return { ...state, queryNowMs: Date.parse(created.createdAt), tasks };
      return {
        ...observeUserTimerAdvance(state, (observation) => (
          startWorkingTimers(tasks, new Set([created.id]), state.timerRuntime, created.createdAt, observation)
        )),
        queryNowMs: Date.parse(created.createdAt),
      };
    }

    case 'UPDATE_TASK': {
      const { id, updates, nowIso } = action.payload;
      return {
        ...state,
        queryNowMs: Date.parse(nowIso),
        tasks: state.tasks.map((t) => {
          if (t.id !== id) return t;
          if (!taskUpdatesPreserveDateInvariants(t, updates)) return t;
          const safeUpdates = withoutDeadlineDueAt(t, updates);
          if (!safeUpdates.status || safeUpdates.status === 'active') {
            const updatedTask = { ...t, ...safeUpdates, updatedAt: nowIso };
            if (updatedTask.timerMode === 'deadline' && updatedTask.status === 'active') {
              const deadlinePatch = tickTimer(updatedTask, nowIso) ?? {};
              const targetWasExplicitlyChanged = Object.hasOwn(safeUpdates, 'targetAt');
              const remainingSec = deadlinePatch.remainingSec ?? updatedTask.remainingSec;
              return {
                ...updatedTask,
                ...deadlinePatch,
                ...(targetWasExplicitlyChanged ? { originalDurationSec: Math.max(0, remainingSec) } : {}),
              };
            }
            if (
              safeUpdates.status === 'active' &&
              !isRunnableTask(t) &&
              updatedTask.timerStatus === 'running' &&
              updatedTask.timerMode !== 'deadline'
            ) {
              return { ...updatedTask, lastTimerUpdateAt: nowIso };
            }
            return updatedTask;
          }

          const frozen = freezeTask(t, safeUpdates.status, nowIso);
          return {
            ...frozen,
            ...safeUpdates,
            timerStatus: frozen.timerStatus,
            lastTimerUpdateAt: undefined,
            updatedAt: nowIso,
          };
        }),
      };
    }

    case 'TRANSITION_TASKS': {
      const ids = new Set(action.payload.ids);
      if (ids.size === 0) return state;
      const restoredIds = action.payload.status === 'active'
        ? new Set(state.tasks.filter((task) => ids.has(task.id) && task.status !== 'active').map((task) => task.id))
        : new Set<string>();
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      let nextLifecycleToken = state.nextLifecycleToken ?? 0;
      state.tasks.forEach((task) => {
        if (ids.has(task.id) && task.status !== action.payload.status)
          lifecyclePointers.set(task.id, ++nextLifecycleToken);
      });
      const tasks = state.tasks.map((task) => {
        if (!ids.has(task.id) || task.status === action.payload.status) return task;
        if (action.payload.status === 'active') {
          const reopened: Task = { ...task, status: 'active', updatedAt: action.payload.nowIso };
          if (reopened.timerMode === 'deadline') {
            return { ...reopened, ...(tickTimer(reopened, action.payload.nowIso) ?? {}) };
          }
          return reopened.timerStatus === 'running'
            ? { ...reopened, lastTimerUpdateAt: action.payload.nowIso }
            : reopened;
        }
        return freezeTask(task, action.payload.status, action.payload.nowIso);
      });
      return {
        ...state,
        tasks: reconcileRestoredWorkingTimers(tasks, restoredIds, state.timerRuntime, action.payload.nowIso),
        selectedIds: new Set([...state.selectedIds].filter((id) => !ids.has(id))),
        lifecyclePointers,
        nextLifecycleToken,
        viewTarget: state.viewTarget && !isGroupView(state.viewTarget) && ids.has(state.viewTarget.id) && action.payload.status !== state.viewTarget.status
          ? null
          : state.viewTarget,
      };
    }

    case 'UNDO_LIFECYCLE': {
      if (action.payload.generation !== state.undoGeneration) return state;
      const byId = new Map(action.payload.records.map((record) => [record.before.id, record]));
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      let restored = false;
      const restoredIds = new Set<string>();
      const tasks = state.tasks.map((task) => {
        const record = byId.get(task.id);
        if (!record || !matchesLifecycleRecord(task, lifecyclePointers.get(task.id), record)) return task;
        restored = true;
        restoredIds.add(task.id);
        if (record.previousToken === null) lifecyclePointers.delete(task.id);
        else lifecyclePointers.set(task.id, record.previousToken);
        const restoredTask = record.before;
        return restoredTask.timerMode === 'deadline' && restoredTask.status === 'active' && action.payload.nowIso
          ? { ...restoredTask, ...(tickTimer(restoredTask, action.payload.nowIso) ?? {}) }
          : restoredTask;
      });
      if (!restored) return state;
      return {
        ...state,
        tasks: reconcileRestoredWorkingTimers(tasks, restoredIds, state.timerRuntime, action.payload.nowIso),
        lifecyclePointers,
      };
    }

    case 'SHOW_TARGET':
      // Explicit View selects its destination tab but retains every other query;
      // the transient exact-ID target bypasses those retained constraints.
      return {
        ...state,
        filter: { ...state.filter, status: action.payload.status },
        taskPageNumber: 1,
        selectedIds: new Set([...state.selectedIds].filter((id) => id === action.payload.id)),
        viewTarget: {
          ...action.payload,
          ...(state.viewTarget?.savedView ? { savedView: state.viewTarget.savedView } : {}),
        },
      };

    case 'SHOW_TARGETS': {
      const ids = [...new Set(action.payload.ids)];
      // Paging through completion receipts must always return to the original list,
      // not to the previously opened scoped receipt.
      const savedView = state.viewTarget?.savedView ?? {
          workspace: state.workspace,
          filter: state.filter,
          sort: state.sort,
          searchQuery: state.searchQuery,
          taskPageNumber: getTaskPageNumber(state),
        };
      return {
        ...state,
        filter: { ...state.filter, status: action.payload.status },
        taskPageNumber: 1,
        selectedIds: new Set(),
        viewTarget: {
          ids,
          status: action.payload.status,
          savedView,
        },
      };
    }

    case 'RETURN_TO_SAVED_VIEW':
      if (!isGroupView(state.viewTarget)) return state;
      const savedView = state.viewTarget.savedView;
      return {
        ...state,
        ...savedView,
        workspace: hasWorkspaceScope(savedView.workspace, state.workspaceEntries) ? savedView.workspace : 'all',
        selectedIds: new Set(),
        viewTarget: null,
      };

    case 'SET_PINNED': {
      const task = state.tasks.find((current) => current.id === action.payload.id);
      if (!task || task.status !== 'active' || task.pinned === action.payload.pinned) return state;
      return { ...state, tasks: state.tasks.map((current) => current.id === action.payload.id ? { ...current, pinned: action.payload.pinned } : current) };
    }

    case 'DELETE_TASK': {
      const id = typeof action.payload === 'string' ? action.payload : action.payload.id;
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      lifecyclePointers.delete(id);
      return {
        ...state,
        tasks: state.tasks.filter((t) => t.id !== id),
        selectedIds: new Set([...state.selectedIds].filter((selectedId) => selectedId !== id)),
        lifecyclePointers,
      };
    }

    case 'DELETE_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      if (selectedIds.size === 0) return state;
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      selectedIds.forEach((id) => lifecyclePointers.delete(id));
      return {
        ...state,
        tasks: state.tasks.filter((t) => !selectedIds.has(t.id)),
        selectedIds: new Set(),
        lifecyclePointers,
      };
    }

    // Timer actions are reducer-guarded so Deadline never receives a timer command.
    case 'TOGGLE_TIMER': {
      const target = state.tasks.find((task) => task.id === action.payload.id);
      if (!target || !isWorkingTimer(target) || !isRunnableTask(target)) return state;
      if (target.timerStatus === 'running') {
        return pauseSelectedTimers(
          state,
          (task) => task.id === target.id,
          action.payload.nowIso,
        );
      }
      if (!isStartableWorkingTimer(target)) return state;
      return {
        ...observeUserTimerAdvance(state, (observation) => (
          startWorkingTimers(state.tasks, new Set([target.id]), state.timerRuntime, action.payload.nowIso, observation)
        )),
      };
    }

    case 'RESET_TIMER':
      return {
        ...state,
        tasks: state.tasks.map((t) =>
            t.id === action.payload.id && isWorkingTimer(t) ? { ...t, ...resetTimerState(t, action.payload.nowIso) } : t,
        ),
      };

    case 'TICK_TIMERS':
      {
      const timerPhaseBoundaries: Array<{ taskId: string; kind: 'work-ended' | 'break-ended'; at: string }> = [];
      return {
        ...state,
        queryNowMs: new Date(action.payload.nowIso).getTime(),
        timerTickRevision: (state.timerTickRevision ?? 0) + 1,
        lastTimerTickAt: action.payload.nowIso,
        timerPhaseBoundaries,
        durationPauseAtByTask: new Map(),
        tasks: state.tasks.map((t) => {
          if (!isRunnableTask(t)) return t;
          const result = tickTimerWithBoundaries(t, action.payload.nowIso);
          result.boundaries.forEach((boundary) => timerPhaseBoundaries.push({ taskId: t.id, ...boundary }));
          const patch = result.patch;
          return patch ? { ...t, ...patch } : t;
        }),
      };
      }
    case 'SET_TIMER_RUNTIME':
      return state.timerRuntime === action.payload ? state : { ...state, timerRuntime: action.payload };

    // Query actions
    case 'SET_WORKSPACE':
      return { ...state, workspace: action.payload, taskPageNumber: 1, selectedIds: new Set(), viewTarget: null };
    case 'SET_WORKSPACE_ENTRIES':
      // Registry updates may remove defaults as well as custom entries. A
      // receipt remains open, but its stale underlying tab still falls back.
      return replaceWorkspaceEntries(state, action.payload);
    case 'REFRESH_QUERY_CLOCK':
      return state.queryNowMs === action.payload ? state : { ...state, queryNowMs: action.payload };

    case 'SET_FILTER':
      return { ...state, filter: { ...state.filter, ...action.payload }, taskPageNumber: 1, viewTarget: null };

    case 'CLEAR_FILTERS':
      return { ...state, filter: { ...initialFilter, status: state.filter.status }, taskPageNumber: 1, viewTarget: null };

    case 'SET_SORT':
      return { ...state, sort: action.payload, taskPageNumber: 1, viewTarget: null };

    case 'MOVE_TASK_IN_ORDER':
      return moveTaskInCurrentOrder(
        state,
        action.payload.taskId,
        action.payload.targetId,
        action.payload.placement,
        action.payload.pageTaskIds,
        action.payload.eligibleTaskIds,
      );

    case 'SET_SEARCH':
      return { ...state, searchQuery: action.payload, taskPageNumber: 1, viewTarget: null };
    case 'CLEAR_SEARCH_AND_FILTERS':
      return { ...state, filter: { ...initialFilter, status: state.filter.status }, searchQuery: '', taskPageNumber: 1, viewTarget: null };

    case 'SET_TASK_PAGE': {
      const requestedPage = Number.isFinite(action.payload)
        ? Math.max(1, Math.trunc(action.payload))
        : 1;
      const currentPage = state.taskPageNumber;

      if (currentPage === requestedPage || (currentPage === undefined && requestedPage === 1)) {
        return state;
      }

      return { ...state, taskPageNumber: requestedPage };
    }

    // Selection
    case 'TOGGLE_SELECT': {
      if (!selectVisibleTasks(state).some((task) => task.id === action.payload)) return state;
      const next = new Set(state.selectedIds);
      if (next.has(action.payload)) next.delete(action.payload);
      else next.add(action.payload);
      return { ...state, selectedIds: next };
    }

    case 'SELECT_ALL': {
      const visible = selectVisibleTasks(state);
      return { ...state, selectedIds: new Set(visible.map((t) => t.id)) };
    }

    case 'CLEAR_SELECTION':
      return { ...state, selectedIds: new Set() };

    // Bulk actions
    case 'PAUSE_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      return pauseSelectedTimers(state, (task) => selectedIds.has(task.id), action.payload.nowIso);
    }

    case 'PLAY_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      if (state.timerRuntime === 'one' && state.selectedIds.size > 1) return state;
      return observeUserTimerAdvance(state, (observation) => (
        startWorkingTimers(state.tasks, selectedIds, state.timerRuntime, action.payload.nowIso, observation)
      ));
    }

    case 'RESET_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      return {
        ...state,
        tasks: state.tasks.map((t) =>
          selectedIds.has(t.id) && isWorkingTimer(t)
            ? { ...t, ...resetTimerState(t, action.payload.nowIso) }
            : t,
        ),
      };
    }

    case 'MARK_DONE_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      return {
        ...state,
        tasks: state.tasks.map((t) =>
          selectedIds.has(t.id)
            ? freezeTask(t, 'done', action.payload.nowIso)
            : t,
        ),
        selectedIds: new Set(),
      };
    }

    case 'ARCHIVE_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      return {
        ...state,
        tasks: state.tasks.map((t) =>
          selectedIds.has(t.id)
            ? freezeTask(t, 'archived', action.payload.nowIso)
            : t,
        ),
        selectedIds: new Set(),
      };
    }

    case 'UNDO_DELETE': {
      const { records, generation } = action.payload;
      if (
        generation !== state.undoGeneration ||
        records.some(({ task }) => state.tasks.some((current) => current.id === task.id))
      ) {
        return state;
      }
      const orders = new Map(Object.entries(action.payload.currentOrders));
      records.forEach(({ task, order }) => orders.set(task.id, order));
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      records.forEach(({ task, lifecyclePointer }) => {
        if (lifecyclePointer === null) lifecyclePointers.delete(task.id);
        else lifecyclePointers.set(task.id, lifecyclePointer);
      });
      const restoredIds = new Set(records.map(({ task }) => task.id));
      const restored = reconcileRestoredWorkingTimers(
        [...state.tasks, ...records.map(({ task }) => task)],
        restoredIds,
        state.timerRuntime,
        action.payload.nowIso,
      );
      const tasks = restored
        .sort((left, right) => (orders.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (orders.get(right.id) ?? Number.MAX_SAFE_INTEGER));
      return {
        ...state, tasks, lifecyclePointers,
        accountOrderRestores: action.payload.accountOrderRestores ?? state.accountOrderRestores,
      };
    }

    default:
      return state;
  }
}

function taskReducer(state: TaskState, action: QueryStampedAction): TaskState {
  const reduced = reduceTaskAction(state, action);
  const withQueryClock = action.queryNowMs === undefined ? reduced : { ...reduced, queryNowMs: action.queryNowMs };
  const reconciled = reconcileVisibleSelection(reconcileTaskPage(reconcileTransientView(state, withQueryClock)));
  const next = shouldReconcileReminders(action) ? applyReminderLifecycle(state, reconciled, action) : reconciled;
  return lineageManagedActions.has(action.type) ? next : invalidateChangedLifecyclePointers(state, next);
}

// ============================================================================
// Context Value
// ============================================================================

interface TaskContextValue {
  state: TaskState;
  timerTickRevision?: number;
  timerPhaseBoundaries: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[];
  durationPauseAtByTask: ReadonlyMap<string, string>;
  /** Canonical local records for future Reminders UI and explicit transport owner. */
  reminders: readonly ReminderRecord[];
  pendingReminderOperations: readonly ReminderRecord[];
  applyReminderResult: (reminderId: string, idempotencyKey: string, result: ReminderCommandResult) => void;
  saveReminder: (reminder: ReminderRecord, expected?: ReminderRecord | null) => boolean;
  addTodo: (title: string) => TodoItem | null;
  renameTodo: (id: string, title: string, expectedUpdatedAt: string) => boolean;
  setTodoCompleted: (id: string, completed: boolean) => TodoUndoHandle | null;
  deleteTodo: (id: string) => TodoUndoHandle | null;
  filteredTasks: Task[];
  taskPage: TaskPage;
  dispatch: React.Dispatch<TaskAction>;
  addTask: (input: CreateTaskInput) => void;
  updateTask: (id: string, updates: Partial<Task>) => void;
  setPinned: (id: string, pinned: boolean) => void;
  getTaskById: (id: string) => Task | undefined;
  deleteTask: (id: string) => UndoHandle | null;
  toggleTimer: (id: string) => void;
  resetTimer: (id: string) => void;
  setTimerRuntime: (value: TimerRuntime) => void;
  selectedTimerActions: SelectedTimerActions;
  setWorkspace: (workspace: WorkspaceType) => void;
  setFilter: (filter: Partial<FilterState>) => void;
  clearFilters: () => void;
  clearSearchAndFilters: () => void;
  setSort: (sort: SortState) => void;
  captureManualOrderPage: (pageTaskIds: readonly string[]) => () => boolean;
  moveTaskInOrder: (
    taskId: string,
    targetId: string,
    placement: TaskOrderPlacement,
    pageTaskIds: readonly string[],
    eligibleTaskIds: readonly string[],
  ) => boolean;
  setSearch: (query: string) => void;
  setTaskPage: (number: number) => void;
  toggleSelect: (id: string) => void;
  selectAll: () => void;
  clearSelection: () => void;
  getSelectedVisibleTaskIds: (status?: TaskStatus) => string[];
  deleteSelected: () => UndoHandle | null;
  pauseSelected: () => void;
  playSelected: () => void;
  resetSelected: () => void;
  markDoneSelected: () => void;
  archiveSelected: () => void;
  transitionTasks: (ids: string[], status: TaskStatus) => LifecycleUndoHandle | null;
  viewTaskById: (id: string, status: TaskStatus) => void;
  viewTaskGroup: (ids: string[], status: TaskStatus) => void;
  isInteractionScopeCurrent: (epoch: number) => boolean;
  captureTaskTarget: (id: string) => () => boolean;
  returnToSavedView: () => void;
  isViewingTaskGroup: boolean;
  /** Current workspace/status contains a task before search and facets. */
  hasBaseTasks: boolean;
  hasSelection: boolean;
  persistence: TaskPersistenceStatus;
  isLocalSnapshotHydrated: boolean;
  isTaskPersistenceCurrent: () => boolean;
  retryPersistence: () => void;
  reloadPersistedTasks: () => void;
  recoverPersistedTasks: () => void;
  workspaceEntries: readonly WorkspaceEntry[];
  mutateWorkspaceEntries: (mutation: WorkspaceRegistryMutation) => Promise<WorkspaceRegistryMutationResult>;
  syncSnapshot: () => SyncSnapshot;
  applySyncSnapshot: (snapshot: SyncSnapshot, accountId: string, evidence: SyncProjectionEvidence) => void;
  setAccountTaskOrder: (order: TaskOrderView) => void;
  /** UID whose complete remote snapshot currently owns this projection. */
  remoteProjectionAccountId: string | null;
  /** Whether an active account projection has retained this guest reminder. */
  isGuestReminderRetained: (id: string) => boolean;
  /** A current-account-scoped, explicit guest cancellation displaced by its first projection. */
  getRetainedGuestCancellation: (id: string, accountId: string) => ScheduledReminderRecord | null;
  /** Advances only when the active guest reminder retention set changes. */
  guestReminderRetentionVersion: number;
  commitGuestCleanup: (acknowledgements: readonly GuestTransferAck[], isCurrent: () => boolean) => Promise<SyncSnapshot>;
  clearSyncProjection: () => void;
}

export type WorkspaceRegistryMutation =
  | { kind: 'create'; label: string; reservedLabels: readonly string[] }
  | { kind: 'rename'; id: WorkspaceType; expectedLabel: string; label: string; reservedLabels: readonly string[] }
  | { kind: 'remove'; id: WorkspaceType; expectedLabel: string };

export type WorkspaceRegistryMutationResult =
  | { ok: true; entries: readonly WorkspaceEntry[]; createdId?: WorkspaceType }
  | { ok: false; reason: 'empty' | 'reserved' | 'duplicate' | 'built-in' | 'storage' };

const TaskContext = createContext<TaskContextValue | null>(null);

interface UndoHandle {
  undo: () => boolean;
  isAvailable: () => boolean;
}

export interface TodoUndoHandle {
  undo: () => boolean;
  isAvailable: () => boolean;
}

export interface LifecycleUndoHandle {
  targets: Array<{ id: string; title: string }>;
  undo: () => string[];
  isAvailable: () => boolean;
}

function rebaseDeletedTaskOrder(current: Task[], originalIds: string[], records: DeletedRecord[]): Map<string, number> {
  const restoring = new Set(records.map(({ task }) => task.id));
  const indexes = new Map(current.map((task, index) => [task.id, index]));
  // Find the next surviving original neighbor for each deleted row. Preserve
  // the order of every currently visible row, even if a full pull moved it.
  const insertions: string[][] = Array.from({ length: current.length + 1 }, () => []);
  let nextIndex = current.length;
  for (const id of [...originalIds].reverse()) {
    const index = indexes.get(id);
    if (index !== undefined) nextIndex = index;
    else if (restoring.has(id)) insertions[nextIndex].push(id);
  }
  const order: string[] = [];
  insertions.forEach((ids, index) => {
    order.push(...ids.reverse());
    if (index < current.length) order.push(current[index].id);
  });
  return new Map(order.map((id, index) => [id, index]));
}

// ============================================================================
// Provider
// ============================================================================

export function TaskProvider({ children }: { children: React.ReactNode }) {
  const stateRef = useRef<TaskState>(initialState);
  const taskOrdersRef = useRef(new Map<string, number>());
  const nextTaskOrderRef = useRef(-1);
  const taskOrderBasisRef = useRef(0);
  const manualOrderQueryRevision = useRef(0);
  const projectionEvidenceRef = useRef<SyncProjectionEvidence | null>(null);
  const receiptTargetsRef = useRef(new Map<string, object>());
  const syncProjectionRef = useRef(false);
  const applyingSyncProjectionRef = useRef(false);
  const guestProjectionRef = useRef<SyncSnapshot | null>(null);
  const guestProjectionAccountRef = useRef<string | null>(null);
  const remoteProjectionAccountRef = useRef<string | null>(null);
  const guestReminderRetentionSignatureRef = useRef<string | null>(null);
  const applyExternalRef = useRef<(snapshot: DecodedTasks, clearSelection: boolean, live: boolean, projection?: ProjectionReplacement) => void>(() => {});
  const applyExternal = useCallback((snapshot: DecodedTasks, clearSelection: boolean, live: boolean, projection?: ProjectionReplacement) => {
    applyExternalRef.current(snapshot, clearSelection, live, projection);
  }, []);
  const {
    persistence,
    isTaskPersistenceCurrent,
    registerLocalSnapshot,
    persist,
    retry: retryPersistence,
    reload: reloadPersistedTasks,
    recover: recoverPersistedTasks,
    commitGuestCleanup: commitPersistedGuestCleanup,
  } = useTaskPersistence(applyExternal);

  // Always initialize with empty tasks to avoid hydration mismatch. stateRef is
  // the synchronous transition owner; React state is its single publication.
  const [state, setState] = useState<TaskState>(initialState);
  const [isLocalSnapshotHydrated, setLocalSnapshotHydrated] = useState(false);
  const [guestReminderRetentionVersion, setGuestReminderRetentionVersion] = useState(0);
  const [remoteProjectionAccountId, setRemoteProjectionAccountId] = useState<string | null>(null);
  const [, setLocalDateRevision] = useState(0);
  const publishGuestReminderRetention = useCallback((snapshot: SyncSnapshot) => {
    const signature = JSON.stringify(snapshot.reminders
      .filter((reminder) => !('deleted' in reminder && reminder.deleted === true))
      .map((reminder) => reminder.id)
      .sort());
    if (guestReminderRetentionSignatureRef.current === signature) return;
    guestReminderRetentionSignatureRef.current = signature;
    setGuestReminderRetentionVersion((version) => version + 1);
  }, []);
  useEffect(() => {
    let timer: number;
    const schedule = () => {
      const now = new Date();
      const next = new Date(now);
      next.setHours(24, 0, 1, 0);
      timer = window.setTimeout(() => { setLocalDateRevision((revision) => revision + 1); schedule(); }, next.getTime() - now.getTime());
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, []);

  const applyAction = useCallback((action: QueryStampedAction, persistTasks: boolean) => {
    const previous = stateRef.current;
    const next = taskReducer(previous, action);
    if (next === previous) return previous;
    if (!sameManualOrderQuery(previous, next)) manualOrderQueryRevision.current += 1;

    stateRef.current = next;
    setState(next);
    if (action.type === 'MOVE_TASK_IN_ORDER' && next.tasks !== previous.tasks) {
      const eligibleSet = new Set(action.payload.eligibleTaskIds);
      const slots = previous.tasks.reduce<Array<{ index: number; token: number }>>((result, task, index) => {
        if (!eligibleSet.has(task.id)) return result;
        let token = taskOrdersRef.current.get(task.id);
        if (token === undefined) {
          token = nextTaskOrderRef.current--;
          taskOrdersRef.current.set(task.id, token);
        }
        result.push({ index, token });
        return result;
      }, []);
      // Preserve deleted-task holes so existing delete Undo receipts keep their
      // original order, while the reordered tasks inherit their occupied slots.
      slots.forEach(({ index, token }) => taskOrdersRef.current.set(next.tasks[index].id, token));
    }
    if (persistTasks && !syncProjectionRef.current && (JSON.stringify(next.tasks) !== JSON.stringify(previous.tasks) || JSON.stringify(next.reminders) !== JSON.stringify(previous.reminders) || JSON.stringify(next.todos) !== JSON.stringify(previous.todos))) {
      registerLocalSnapshot(canonicalTaskSnapshot(next.tasks, next.reminders, next.todos));
      persist();
    }
    return next;
  }, [persist, registerLocalSnapshot]);

  useEffect(() => {
    const applyWorkspaceStorage = (initialize: boolean) => {
      try {
        const raw = readPlannerValue(WORKSPACE_STORAGE_KEY);
        if (raw === null && initialize) {
          void writePlannerValue(WORKSPACE_STORAGE_KEY, JSON.stringify(DEFAULT_WORKSPACES))
            .catch((error) => console.error(`Error setting localStorage key "${WORKSPACE_STORAGE_KEY}":`, error));
        }
        const entries = normalizeWorkspaceEntries(raw);
        if (entries) applyAction({ type: 'SET_WORKSPACE_ENTRIES', payload: entries }, false);
      } catch (error) { console.error(`Error reading localStorage key "${WORKSPACE_STORAGE_KEY}":`, error); }
    };
    applyWorkspaceStorage(true);
    return onPlannerStorageChange((change) => {
      // Account data is a temporary projection. A guest workspace callback
      // must not replace it while an authenticated projection is active.
      if (syncProjectionRef.current) {
        // Do not overwrite the account projection, but retain the live guest
        // registry for a later logout rollback.
        try {
          const entries = normalizeWorkspaceEntries(readPlannerValue(WORKSPACE_STORAGE_KEY));
          if (entries && guestProjectionRef.current) {
            guestProjectionRef.current = { ...guestProjectionRef.current, workspaceEntries: entries };
          }
        } catch {
          // Keep the last known guest registry when storage is unavailable.
        }
        return;
      }
      // An ordinary task write must not reapply workspace state. A committed
      // generation activation replaces every planner value, while other
      // updates are relevant only when they name the workspace registry.
      if (!change.activated && change.keys.length > 0 && !change.keys.includes(WORKSPACE_STORAGE_KEY)) return;
      applyWorkspaceStorage(false);
    });
  }, [applyAction]);

  useEffect(() => {
    const applyRuntimeStorage = () => {
      try {
        applyAction({ type: 'SET_TIMER_RUNTIME', payload: readTimerRuntime(readPlannerValue(TIMER_RUNTIME_STORAGE_KEY)) }, false);
      } catch (error) { console.error(`Error reading localStorage key "${TIMER_RUNTIME_STORAGE_KEY}":`, error); }
    };
    applyRuntimeStorage();
    return onPlannerStorageChange(applyRuntimeStorage);
  }, [applyAction]);

  // Accept an external snapshot through the same synchronous owner before the
  // persistence layer advances its confirmed raw baseline.
  applyExternalRef.current = (snapshot, clearSelection, live, projection) => {
    // Local hydration/listeners may finish after an account projection. Only
    // the explicit projection path below is allowed to replace that state.
    if (syncProjectionRef.current && !applyingSyncProjectionRef.current) {
      // Keep the guest rollback baseline live while account data is projected.
      // It is deliberately not applied until the projection is cleared.
      guestProjectionRef.current = {
        ...canonicalTaskSnapshot(snapshot.tasks, snapshot.reminders, snapshot.todos),
        workspaceEntries: guestProjectionRef.current?.workspaceEntries ?? stateRef.current.workspaceEntries,
      };
      publishGuestReminderRetention(guestProjectionRef.current);
      return;
    }
    const now = new Date();
    const nowIso = now.toISOString();
    const timerPhaseBoundaries: Array<{ taskId: string; kind: 'work-ended' | 'break-ended'; at: string }> = [];
    const previousTasks = live ? new Map(stateRef.current.tasks.map((task) => [task.id, task])) : undefined;
    const reconciledTasks = snapshot.tasks.map((task) => {
      const recoveredBoundaries = live
        ? recoverPomodoroBoundariesFromSnapshot(previousTasks?.get(task.id) ?? task, task, nowIso)
        : [];
      const result = isRunnableTask(task) && (
        shouldTickTimer(task) || (task.timerMode === 'deadline' && isCanonicalIsoTimestamp(task.targetAt))
      )
        ? (live ? tickTimerWithBoundaries(task, nowIso) : { patch: tickTimer(task, nowIso), boundaries: [] })
        : { patch: null, boundaries: [] };
      if (live) {
        // Recovered boundaries end at the accepted snapshot's timer state.
        // The ordinary tick begins from that state and can only add later ones.
        recoveredBoundaries.forEach((boundary) => timerPhaseBoundaries.push({ taskId: task.id, ...boundary }));
        result.boundaries.forEach((boundary) => timerPhaseBoundaries.push({ taskId: task.id, ...boundary }));
      }
      return result.patch ? { ...task, ...result.patch } : task;
    });
    taskOrdersRef.current = new Map(reconciledTasks.map((task, index) => [task.id, index]));
    nextTaskOrderRef.current = -1;
    taskOrderBasisRef.current += 1;
    applyAction({
      type: 'REPLACE_PERSISTED_TASKS',
      payload: reconciledTasks,
      reminders: snapshot.reminders,
      todos: snapshot.todos,
      clearSelection,
      projection,
      queryNowMs: now.getTime(),
      ...(live ? { liveTimerBoundaries: timerPhaseBoundaries } : {}),
    }, false);
    setLocalSnapshotHydrated(true);
  };

  const dispatchWithIntent = useCallback((action: QueryStampedAction) => {
    return applyAction(action, !nonPersistentActionTypes.has(action.type));
  }, [applyAction]);
  const applyReminderResult = useCallback((reminderId: string, idempotencyKey: string, result: ReminderCommandResult) => {
    dispatchWithIntent({ type: 'APPLY_REMINDER_RESULT', payload: { reminderId, idempotencyKey, result } });
  }, [dispatchWithIntent]);
  const saveReminder = useCallback((reminder: ReminderRecord, expected?: ReminderRecord | null): boolean => {
    if (reminder.taskId !== undefined && !stateRef.current.tasks.some((task) => task.id === reminder.taskId)) return false;
    const current = stateRef.current;
    const candidate = current.reminders.some((item) => item.id === reminder.id)
      ? current.reminders.map((item) => item.id === reminder.id ? reminder : item)
      : [...current.reminders, reminder];
    if (decodeTaskStorage(JSON.stringify(canonicalTaskSnapshot(current.tasks, candidate, current.todos))) === null) return false;
    const next = dispatchWithIntent({ type: 'UPSERT_REMINDER', payload: reminder, expected });
    return next.reminders !== current.reminders;
  }, [dispatchWithIntent]);

  // Timer tick engine
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const needsClock = state.tasks.some((task) => isRunnableTask(task) && shouldTickTimer(task));
  const queryNeedsTime = state.filter.timeBand !== undefined && state.filter.timeBand !== 'any'
    || state.filter.approachingRed.enabled
    || !Object.values(state.filter.urgency).every(Boolean)
    || state.filter.runningOnly
    || state.sort.field === 'remainingSec';
  const needsQueryClock = !needsClock && queryNeedsTime && state.tasks.some((task) => (
    task.status === 'active' && task.timerMode === 'deadline' && isCanonicalIsoTimestamp(task.targetAt)
  ));

  useEffect(() => {
    dispatchWithIntent({ type: 'REFRESH_QUERY_CLOCK', payload: Date.now() });
  }, [dispatchWithIntent]);

  useEffect(() => {
    if (needsClock) {
      timerRef.current = setInterval(
        () => dispatchWithIntent({ type: 'TICK_TIMERS', payload: { nowIso: new Date().toISOString() } }),
        1000,
      );
    }
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [dispatchWithIntent, needsClock]);

  useEffect(() => {
    if (!needsQueryClock) return;
    const refresh = () => dispatchWithIntent({ type: 'REFRESH_QUERY_CLOCK', payload: Date.now() });
    refresh();
    const timer = window.setInterval(refresh, 1000);
    return () => window.clearInterval(timer);
  }, [dispatchWithIntent, needsQueryClock]);

  // Pipeline via domain
  const filteredTasks = useMemo(() => selectRenderedTasks(state), [state]);
  const taskPage = useMemo(() => selectTaskPage(state, filteredTasks), [filteredTasks, state]);
  const hasBaseTasks = useMemo(() => {
    if (isGroupView(state.viewTarget)) return false;
    return state.tasks.some((task) => (
      (state.workspace === 'all' || task.workspace === state.workspace) &&
      (state.filter.status === 'all' || task.status === state.filter.status)
    ));
  }, [state]);
  const selectedTimerActions = useMemo(
    () => getSelectedTimerActions(selectSelectedVisibleTasks(state), state.selectedIds.size, state.timerRuntime),
    [state],
  );

  // Convenience dispatchers
  const interactionEpoch = state.interactionEpoch;
  const isInteractionScopeCurrent = useCallback((epoch: number) => stateRef.current.interactionEpoch === epoch, []);
  const addTask = useCallback((input: CreateTaskInput) => {
    if (!isInteractionScopeCurrent(interactionEpoch)) return;
    const beforeIds = new Set(stateRef.current.tasks.map((task) => task.id));
    const next = dispatchWithIntent({ type: 'ADD_TASK', payload: input, nowIso: new Date().toISOString() });
    const added = next.tasks.find((task) => !beforeIds.has(task.id));
    if (added) taskOrdersRef.current.set(added.id, nextTaskOrderRef.current--);
  }, [dispatchWithIntent, interactionEpoch, isInteractionScopeCurrent]);
  const updateTask = useCallback((id: string, updates: Partial<Task>) => {
    if (isInteractionScopeCurrent(interactionEpoch)) dispatchWithIntent({ type: 'UPDATE_TASK', payload: { id, updates, nowIso: new Date().toISOString() } });
  }, [dispatchWithIntent, interactionEpoch, isInteractionScopeCurrent]);
  const setPinned = useCallback((id: string, pinned: boolean) => dispatchWithIntent({ type: 'SET_PINNED', payload: { id, pinned } }), [dispatchWithIntent]);
  const getTaskById = useCallback((id: string) => stateRef.current.tasks.find((task) => task.id === id), []);
  const captureReceiptTarget = useCallback((entity: 'task' | 'todo', id: string) => {
    const epoch = stateRef.current.interactionEpoch;
    const key = syncTargetKey(entity, id);
    let token = receiptTargetsRef.current.get(key);
    if (!token) {
      token = {};
      receiptTargetsRef.current.set(key, token);
    }
    return () => isInteractionScopeCurrent(epoch) && receiptTargetsRef.current.get(key) === token;
  }, [isInteractionScopeCurrent]);
  const captureTaskTarget = useCallback((id: string) => captureReceiptTarget('task', id), [captureReceiptTarget]);
  const createTodoUndoHandle = useCallback((before: TodoItem, after: TodoItem | null): TodoUndoHandle => {
    const generation = stateRef.current.undoGeneration;
    const id = before.id;
    const targetIsCurrent = captureReceiptTarget('todo', id);
    let consumed = false;
    const currentMatchesAfter = () => {
      const current = stateRef.current.todos.find((todo) => todo.id === id);
      return after === null ? current === undefined : current !== undefined && stableSyncProjectionValue(current) === stableSyncProjectionValue(after);
    };
    const isAvailable = () => !consumed && stateRef.current.undoGeneration === generation && targetIsCurrent() && currentMatchesAfter();
    return {
      isAvailable,
      undo: () => {
        if (!isAvailable()) return false;
        consumed = true;
        const beforeState = stateRef.current;
        const next = dispatchWithIntent({ type: 'UNDO_TODO', payload: { before, after, generation } });
        return next !== beforeState;
      },
    };
  }, [captureReceiptTarget, dispatchWithIntent]);
  const addTodo = useCallback((input: string): TodoItem | null => {
    const title = input.trim();
    if (!title) return null;
    const id = generateId();
    const nowIso = new Date().toISOString();
    const next = dispatchWithIntent({ type: 'ADD_TODO', payload: { id, title, nowIso } });
    return next.todos.find((todo) => todo.id === id) ?? null;
  }, [dispatchWithIntent]);
  const renameTodo = useCallback((id: string, input: string, expectedUpdatedAt: string): boolean => {
    const before = stateRef.current.todos.find((todo) => todo.id === id);
    const title = input.trim();
    if (!before || !title || before.title === title) return false;
    dispatchWithIntent({ type: 'UPDATE_TODO', payload: { id, title, expectedUpdatedAt, nowIso: new Date().toISOString() } });
    const after = stateRef.current.todos.find((todo) => todo.id === id);
    return after !== undefined && JSON.stringify(after) !== JSON.stringify(before);
  }, [dispatchWithIntent]);
  const setTodoCompleted = useCallback((id: string, completed: boolean): TodoUndoHandle | null => {
    const before = stateRef.current.todos.find((todo) => todo.id === id);
    if (!before || (before.completedAt !== null) === completed) return null;
    dispatchWithIntent({ type: 'SET_TODO_COMPLETED', payload: { id, completed, expectedUpdatedAt: before.updatedAt, nowIso: new Date().toISOString() } });
    const after = stateRef.current.todos.find((todo) => todo.id === id);
    return after && JSON.stringify(after) !== JSON.stringify(before) ? createTodoUndoHandle(before, after) : null;
  }, [createTodoUndoHandle, dispatchWithIntent]);
  const deleteTodo = useCallback((id: string): TodoUndoHandle | null => {
    const before = stateRef.current.todos.find((todo) => todo.id === id);
    if (!before) return null;
    dispatchWithIntent({ type: 'DELETE_TODO', payload: { id, expectedUpdatedAt: before.updatedAt } });
    return stateRef.current.todos.some((todo) => todo.id === id) ? null : createTodoUndoHandle(before, null);
  }, [createTodoUndoHandle, dispatchWithIntent]);
  const createUndoHandle = useCallback((tasks: Task[]): UndoHandle => {
    const generation = stateRef.current.undoGeneration;
    const currentIds = stateRef.current.tasks.map((task) => task.id);
    const order = stateRef.current.accountTaskOrder;
    const accountIds = order && order.kind !== 'inactive'
      ? projectAccountTaskOrder(stateRef.current.tasks, order.ids, stateRef.current.accountOrderRestores).map((task) => task.id)
      : undefined;
    const orderBasis = taskOrderBasisRef.current;
    const targetsAreCurrent = tasks.map((task) => captureTaskTarget(task.id));
    const knownOrders = taskOrdersRef.current;
    if (knownOrders.size === 0)
      currentIds.forEach((id, index) => knownOrders.set(id, index));
    currentIds.filter((id) => !knownOrders.has(id)).forEach((id) => knownOrders.set(id, nextTaskOrderRef.current--));
    const records = tasks.map((task) => ({
      task,
      order: knownOrders.get(task.id)!,
      lifecyclePointer: stateRef.current.lifecyclePointers.get(task.id) ?? null,
    }));
    let consumed = false;

    const isAvailable = () => (
      !consumed &&
      stateRef.current.undoGeneration === generation &&
      targetsAreCurrent.every((isCurrent) => isCurrent()) &&
      records.every(({ task }) => !stateRef.current.tasks.some((current) => current.id === task.id))
    );

    return {
      isAvailable,
      undo: () => {
        if (!isAvailable()) return false;
        consumed = true;
        const before = stateRef.current;
        const rebased = orderBasis !== taskOrderBasisRef.current ? rebaseDeletedTaskOrder(before.tasks, currentIds, records) : null;
        const restoredRecords = rebased ? records.map((record) => ({ ...record, order: rebased.get(record.task.id)! })) : records;
        const currentOrders = Object.fromEntries(rebased ?? taskOrdersRef.current);
        let accountOrderRestores = before.accountOrderRestores;
        if (accountIds) {
          const restoredIds = new Set(records.map(({ task }) => task.id));
          const restore = accountIds.flatMap((id, index) => restoredIds.has(id) ? [{ id, followingIds: accountIds.slice(index + 1) }] : []);
          accountOrderRestores = [...(accountOrderRestores ?? []).filter(({ id }) => !restoredIds.has(id)), ...restore.reverse()];
        }
        const next = dispatchWithIntent({ type: 'UNDO_DELETE', payload: { records: restoredRecords, currentOrders, generation, nowIso: new Date().toISOString(), accountOrderRestores } });
        if (next !== before) {
          if (rebased) {
            taskOrdersRef.current = rebased;
            nextTaskOrderRef.current = -1;
            taskOrderBasisRef.current += 1;
          } else {
            records.forEach(({ task, order }) => taskOrdersRef.current.set(task.id, order));
          }
        }
        return next !== before;
      },
    };
  }, [captureTaskTarget, dispatchWithIntent]);
  const deleteTask = useCallback((id: string) => {
    const task = stateRef.current.tasks.find((current) => current.id === id);
    if (!task) return null;
    const undo = createUndoHandle([task]);
    dispatchWithIntent({ type: 'DELETE_TASK', payload: { id, nowIso: new Date().toISOString() } });
    taskOrdersRef.current.delete(id);
    return undo;
  }, [createUndoHandle, dispatchWithIntent]);
  const toggleTimer = useCallback((id: string) => dispatchWithIntent({ type: 'TOGGLE_TIMER', payload: { id, nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const resetTimer = useCallback((id: string) => dispatchWithIntent({ type: 'RESET_TIMER', payload: { id, nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const setTimerRuntime = useCallback((value: TimerRuntime) => {
    if (!isTimerRuntime(value)) return;
    void writePlannerValue(TIMER_RUNTIME_STORAGE_KEY, value)
      .catch((error) => console.error(`Error setting localStorage key "${TIMER_RUNTIME_STORAGE_KEY}":`, error));
    dispatchWithIntent({ type: 'SET_TIMER_RUNTIME', payload: value });
  }, [dispatchWithIntent]);
  const dispatchQueryAction = useCallback((action: TaskAction) => (
    dispatchWithIntent({ ...action, queryNowMs: Date.now() })
  ), [dispatchWithIntent]);
  const setWorkspace = useCallback((ws: WorkspaceType) => (
    dispatchQueryAction({ type: 'SET_WORKSPACE', payload: ws })
  ), [dispatchQueryAction]);
  const mutateWorkspaceEntries = useCallback(async (mutation: WorkspaceRegistryMutation): Promise<WorkspaceRegistryMutationResult> => {
    if (syncProjectionRef.current) {
      try {
        const committed = applyWorkspaceRegistryMutation(stateRef.current.workspaceEntries, mutation);
        dispatchWithIntent({ type: 'SET_WORKSPACE_ENTRIES', payload: committed.entries });
        return { ok: true, ...committed };
      } catch (error) {
        return { ok: false, reason: error instanceof WorkspaceRegistryMutationError ? error.reason : 'storage' };
      }
    }
    const committedRef: { current: { entries: readonly WorkspaceEntry[]; createdId?: WorkspaceType } | null } = { current: null };
    let priorRawValue: string | null | undefined;
    const write = updatePlannerValues(
      [WORKSPACE_STORAGE_KEY],
      [WORKSPACE_STORAGE_KEY],
      (current) => {
        const raw = current[WORKSPACE_STORAGE_KEY] ?? null;
        const entries = normalizeWorkspaceEntries(raw);
        if (!entries) throw new WorkspaceRegistryMutationError('storage');
        priorRawValue = raw;
        const committed = applyWorkspaceRegistryMutation(entries, mutation);
        committedRef.current = committed;
        return { [WORKSPACE_STORAGE_KEY]: JSON.stringify(committed.entries) };
      },
    );
    const writeIntent = capturePlannerWriteIntent(WORKSPACE_STORAGE_KEY);
    try {
      await write;
    } catch (error) {
      if (writeIntent && priorRawValue !== undefined)
        reconcilePlannerWriteIntent(WORKSPACE_STORAGE_KEY, writeIntent, priorRawValue);
      if (error instanceof WorkspaceRegistryMutationError)
        return { ok: false, reason: error.reason };
      return { ok: false, reason: 'storage' };
    }

    const committed = committedRef.current;
    if (!committed) return { ok: false, reason: 'storage' };
    // A guest registry write can settle after account projection activates.
    // The generation-bound writer preserves the guest value (or rejects an
    // activation race); never dispatch its late continuation into account UI.
    if (syncProjectionRef.current) return { ok: false, reason: 'storage' };
    dispatchWithIntent({ type: 'SET_WORKSPACE_ENTRIES', payload: committed.entries });
    return { ok: true, ...committed };
  }, [dispatchWithIntent]);
  const commitGuestCleanup = useCallback(async (acknowledgements: readonly GuestTransferAck[], isCurrent: () => boolean): Promise<SyncSnapshot> => {
    const stillCurrent = () => syncProjectionRef.current && isCurrent();
    if (!stillCurrent()) throw new Error('Guest cleanup is no longer current.');
    const residual = await commitPersistedGuestCleanup(acknowledgements, stillCurrent);
    // The commit occurred under the shared lock. Do not turn a completed
    // transfer into a stale guest restore if identity changed while awaiting it.
    if (!stillCurrent()) throw new Error('Guest cleanup completed for a stale projection.');
    guestProjectionRef.current = residual;
    publishGuestReminderRetention(residual);
    return residual;
  }, [commitPersistedGuestCleanup, publishGuestReminderRetention]);
  const isGuestReminderRetained = useCallback((id: string): boolean =>
    syncProjectionRef.current && Boolean(guestProjectionRef.current?.reminders.some((reminder) => reminder.id === id && !('deleted' in reminder && reminder.deleted === true))),
  []);
  const getRetainedGuestCancellation = useCallback((id: string, accountId: string): ScheduledReminderRecord | null => {
    if (!syncProjectionRef.current || guestProjectionAccountRef.current !== accountId) return null;
    const reminder = guestProjectionRef.current?.reminders.find((candidate): candidate is ScheduledReminderRecord =>
      candidate.id === id && candidate.kind === 'scheduled' && candidate.remote.state === 'pending'
        && (candidate.remote.pendingOperation === 'cancel' || candidate.remote.pendingOperation === 'task-done' || candidate.remote.pendingOperation === 'task-delete'),
    );
    return reminder ?? null;
  }, []);
  const setFilter = useCallback((f: Partial<FilterState>) => {
    return dispatchQueryAction({ type: 'SET_FILTER', payload: f });
  }, [dispatchQueryAction]);
  const clearFilters = useCallback(() => {
    return dispatchQueryAction({ type: 'CLEAR_FILTERS' });
  }, [dispatchQueryAction]);
  const clearSearchAndFilters = useCallback(() => {
    return dispatchQueryAction({ type: 'CLEAR_SEARCH_AND_FILTERS' });
  }, [dispatchQueryAction]);
  const setSort = useCallback((s: SortState) => {
    return dispatchQueryAction({ type: 'SET_SORT', payload: s });
  }, [dispatchQueryAction]);
  const captureManualOrderPage = useCallback((pageTaskIds: readonly string[]) => {
    const revision = manualOrderQueryRevision.current;
    return () => {
      const current = stateRef.current;
      return revision === manualOrderQueryRevision.current && current.sort.field === 'myOrder' && !current.viewTarget
        && sameTaskIdOrder(pageTaskIds, selectVisibleTasks(current).map((task) => task.id));
    };
  }, []);
  const moveTaskInOrder = useCallback((
    taskId: string,
    targetId: string,
    placement: TaskOrderPlacement,
    pageTaskIds: readonly string[],
    eligibleTaskIds: readonly string[],
  ): boolean => {
    if (syncProjectionRef.current) return false;
    const before = stateRef.current;
    const next = dispatchWithIntent({
      type: 'MOVE_TASK_IN_ORDER',
      payload: { taskId, targetId, placement, pageTaskIds, eligibleTaskIds },
    });
    return next.tasks !== before.tasks;
  }, [dispatchWithIntent]);
  const setSearch = useCallback((q: string) => {
    if (isInteractionScopeCurrent(interactionEpoch)) dispatchQueryAction({ type: 'SET_SEARCH', payload: q });
  }, [dispatchQueryAction, interactionEpoch, isInteractionScopeCurrent]);
  const setTaskPage = useCallback((number: number) => dispatchWithIntent({ type: 'SET_TASK_PAGE', payload: number }), [dispatchWithIntent]);
  const toggleSelect = useCallback((id: string) => dispatchWithIntent({ type: 'TOGGLE_SELECT', payload: id }), [dispatchWithIntent]);
  const selectAll = useCallback(() => dispatchWithIntent({ type: 'SELECT_ALL' }), [dispatchWithIntent]);
  const clearSelection = useCallback(() => dispatchWithIntent({ type: 'CLEAR_SELECTION' }), [dispatchWithIntent]);
  const getSelectedVisibleTaskIds = useCallback((status?: TaskStatus) => {
    const current = stateRef.current;
    return selectSelectedVisibleTasks(current, status).map((task) => task.id);
  }, []);
  const deleteSelected = useCallback(() => {
    const selectedIds = new Set(getSelectedVisibleTaskIds());
    const selected = stateRef.current.tasks.filter((task) => selectedIds.has(task.id));
    if (selected.length === 0) return null;
    const undo = createUndoHandle(selected);
    dispatchWithIntent({ type: 'DELETE_SELECTED', payload: { nowIso: new Date().toISOString() } });
    selected.forEach((task) => taskOrdersRef.current.delete(task.id));
    return undo;
  }, [createUndoHandle, dispatchWithIntent, getSelectedVisibleTaskIds]);
  const pauseSelected = useCallback(() => dispatchWithIntent({ type: 'PAUSE_SELECTED', payload: { nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const playSelected = useCallback(() => dispatchWithIntent({ type: 'PLAY_SELECTED', payload: { nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const resetSelected = useCallback(() => dispatchWithIntent({ type: 'RESET_SELECTED', payload: { nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const markDoneSelected = useCallback(() => dispatchWithIntent({ type: 'MARK_DONE_SELECTED', payload: { nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const archiveSelected = useCallback(() => dispatchWithIntent({ type: 'ARCHIVE_SELECTED', payload: { nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const transitionTasks = useCallback((ids: string[], status: TaskStatus): LifecycleUndoHandle | null => {
    const uniqueIds = [...new Set(ids)];
    const before = stateRef.current.tasks.filter((task) => uniqueIds.includes(task.id) && task.status !== status);
    if (before.length === 0) return null;
    const generation = stateRef.current.undoGeneration;
    const previousPointers = new Map(stateRef.current.lifecyclePointers ?? []);
    dispatchWithIntent({ type: 'TRANSITION_TASKS', payload: { ids: before.map((task) => task.id), status, nowIso: new Date().toISOString() } });
    const records: LifecycleRecord[] = before.map((task) => ({
      before: task,
      after: stateRef.current.tasks.find((current) => current.id === task.id)!,
      token: stateRef.current.lifecyclePointers.get(task.id)!,
      previousToken: previousPointers.get(task.id) ?? null,
    }));
    let consumed = false;
    const matchingRecordIds = () => {
      const taskById = new Map(stateRef.current.tasks.map((task) => [task.id, task]));
      return records
        .filter((record) => matchesLifecycleRecord(taskById.get(record.before.id), stateRef.current.lifecyclePointers.get(record.before.id), record))
        .map((record) => record.before.id);
    };
    const isAvailable = () => !consumed && generation === stateRef.current.undoGeneration && matchingRecordIds().length > 0;
    return {
      targets: before.map(({ id, title }) => ({ id, title })),
      isAvailable,
      undo: () => {
        if (!isAvailable()) return [];
        consumed = true;
        const eligibleIds = matchingRecordIds();
        const next = dispatchWithIntent({ type: 'UNDO_LIFECYCLE', payload: { records, generation, nowIso: new Date().toISOString() } });
        return eligibleIds.filter((id) => next.tasks.some((task) => task.id === id));
      },
    };
  }, [dispatchWithIntent]);
  const viewTaskById = useCallback((id: string, status: TaskStatus) => dispatchWithIntent({ type: 'SHOW_TARGET', payload: { id, status } }), [dispatchWithIntent]);
  const viewTaskGroup = useCallback((ids: string[], status: TaskStatus) => dispatchWithIntent({ type: 'SHOW_TARGETS', payload: { ids, status } }), [dispatchWithIntent]);
  const returnToSavedView = useCallback(() => dispatchWithIntent({ type: 'RETURN_TO_SAVED_VIEW' }), [dispatchWithIntent]);

  const value: TaskContextValue = {
    state,
    timerTickRevision: state.timerTickRevision,
    timerPhaseBoundaries: state.timerPhaseBoundaries ?? [],
    durationPauseAtByTask: state.durationPauseAtByTask ?? EMPTY_DURATION_PAUSE_SAMPLES,
    reminders: state.reminders,
    pendingReminderOperations: state.reminders.filter((reminder) => reminder.kind === 'scheduled' && reminder.remote.state === 'pending'),
    applyReminderResult,
    saveReminder,
    addTodo,
    renameTodo,
    setTodoCompleted,
    deleteTodo,
    filteredTasks,
    taskPage,
    dispatch: dispatchWithIntent,
    addTask,
    updateTask,
    setPinned,
    getTaskById,
    deleteTask,
    toggleTimer,
    resetTimer,
    setTimerRuntime,
    selectedTimerActions,
    setWorkspace,
    setFilter,
    clearFilters,
    clearSearchAndFilters,
    setSort,
    captureManualOrderPage,
    moveTaskInOrder,
    setSearch,
    setTaskPage,
    toggleSelect,
    selectAll,
    clearSelection,
    getSelectedVisibleTaskIds,
    deleteSelected,
    pauseSelected,
    playSelected,
    resetSelected,
    markDoneSelected,
    archiveSelected,
    transitionTasks,
    viewTaskById,
    viewTaskGroup,
    isInteractionScopeCurrent,
    captureTaskTarget,
    returnToSavedView,
    isViewingTaskGroup: isGroupView(state.viewTarget),
    hasBaseTasks,
    hasSelection: state.selectedIds.size > 0,
    persistence,
    isLocalSnapshotHydrated,
    isTaskPersistenceCurrent,
    retryPersistence,
    reloadPersistedTasks,
    recoverPersistedTasks,
    workspaceEntries: state.workspaceEntries,
    mutateWorkspaceEntries,
    syncSnapshot: () => ({ ...canonicalTaskSnapshot(stateRef.current.tasks, stateRef.current.reminders, stateRef.current.todos), workspaceEntries: stateRef.current.workspaceEntries }),
    isGuestReminderRetained,
    getRetainedGuestCancellation,
    guestReminderRetentionVersion,
    remoteProjectionAccountId,
    setAccountTaskOrder: (order) => {
      if (order.kind === 'inactive' || order.uid === remoteProjectionAccountRef.current) {
        applyAction({ type: 'SET_ACCOUNT_TASK_ORDER', payload: order }, false);
      }
    },
    applySyncSnapshot: (snapshot, accountId, evidence) => {
      const retainsCurrentAccount = syncProjectionRef.current && remoteProjectionAccountRef.current === accountId;
      if (!syncProjectionRef.current) {
        guestProjectionRef.current = { ...canonicalTaskSnapshot(stateRef.current.tasks, stateRef.current.reminders, stateRef.current.todos), workspaceEntries: stateRef.current.workspaceEntries };
        guestProjectionAccountRef.current = accountId;
        publishGuestReminderRetention(guestProjectionRef.current);
      }
      syncProjectionRef.current = true;
      remoteProjectionAccountRef.current = accountId;
      setRemoteProjectionAccountId(accountId);
      const reminders = retainsCurrentAccount
        ? preserveLocalReminderTransport(stateRef.current.reminders, stateRef.current.tasks, snapshot.reminders, snapshot.tasks)
        : snapshot.reminders;
      const tasks = projectTaskReminders(snapshot.tasks, reminders);
      let changes: SyncInteractionChanges | undefined;
      let hasInvalidatedTargets = false;
      if (retainsCurrentAccount) {
        const previous = projectionEvidenceRef.current;
        const fullResync = evidence.completedResyncId !== undefined && previous?.completedResyncId !== evidence.completedResyncId;
        const changed = changedSyncTargets(stateRef.current, { ...snapshot, tasks }, previous, evidence, receiptTargetsRef.current.keys(), fullResync);
        const changedTaskIds = new Set<string>();
        for (const key of changed) {
          hasInvalidatedTargets = receiptTargetsRef.current.delete(key) || hasInvalidatedTargets;
          if (key.startsWith('task:')) changedTaskIds.add(key.slice('task:'.length));
        }
        changes = { changedTaskIds, fullResync };
      } else {
        receiptTargetsRef.current.clear();
      }
      projectionEvidenceRef.current = evidence;
      // The coordinator advances its durable revisions before publishing this
      // callback. An acknowledgement can therefore reproduce the local
      // optimistic projection exactly. Replacing it would unnecessarily clear
      // a lifecycle undo handle (and selection) even though no peer state won.
      // Compare canonical values so JSONB object-key order does not turn that
      // acknowledgement into a false change; array order remains significant.
      const isOwnedNoOpProjection = retainsCurrentAccount && stableSyncProjectionValue({
        ...canonicalTaskSnapshot(stateRef.current.tasks, stateRef.current.reminders, stateRef.current.todos),
        workspaceEntries: stateRef.current.workspaceEntries,
      }) === stableSyncProjectionValue({
        ...canonicalTaskSnapshot(tasks, reminders, snapshot.todos),
        workspaceEntries: snapshot.workspaceEntries,
      });
      // The same acknowledgement may arrive after an interval tick advanced a
      // different local timer.  Retain it only when the full current state can
      // be reproduced from the incoming state by that exact tick; otherwise a
      // changed peer projection must continue through REPLACE_PERSISTED_TASKS.
      if (isOwnedNoOpProjection || (retainsCurrentAccount && isTimerDerivedSyncAcknowledgement(
        stateRef.current,
        tasks,
        reminders,
        snapshot.todos,
        snapshot.workspaceEntries,
      ))) {
        if (changes && (changes.changedTaskIds.size > 0 || hasInvalidatedTargets)) {
          applyAction({ type: 'RECONCILE_SYNC_INTERACTION', changes }, false);
        }
        return;
      }
      applyingSyncProjectionRef.current = true;
      try {
        applyExternal({ tasks, reminders, todos: snapshot.todos, migrated: false }, !retainsCurrentAccount, false, {
          workspaceEntries: snapshot.workspaceEntries,
          interaction: changes ?? 'identity',
        });
      } finally {
        applyingSyncProjectionRef.current = false;
      }
    },
    commitGuestCleanup,
    clearSyncProjection: () => {
      if (!syncProjectionRef.current) return;
      syncProjectionRef.current = false;
      projectionEvidenceRef.current = null;
      receiptTargetsRef.current.clear();
      remoteProjectionAccountRef.current = null;
      setRemoteProjectionAccountId(null);
      const guest = guestProjectionRef.current;
      guestProjectionRef.current = null;
      guestProjectionAccountRef.current = null;
      applyingSyncProjectionRef.current = true;
      try {
        const reminders = guest?.reminders ?? [];
        applyExternal({ tasks: projectTaskReminders(guest?.tasks ?? [], reminders), reminders, todos: guest?.todos ?? [], migrated: false }, true, false, {
          workspaceEntries: guest?.workspaceEntries ?? DEFAULT_WORKSPACES,
          interaction: 'identity',
        });
      } finally {
        applyingSyncProjectionRef.current = false;
      }
    },
  };

  return <TaskContext.Provider value={value}>{children}</TaskContext.Provider>;
}

// ============================================================================
// Hook
// ============================================================================

export function useTasks() {
  const ctx = useContext(TaskContext);
  if (!ctx) throw new Error('useTasks must be used within a TaskProvider');
  return ctx;
}
