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
import { applyPipeline } from '@/domain/task.pipeline';
import {
  getDeadlineRemainingSec,
  getActivePomodoroConfig,
  toggleTimerState,
  resetTimerState,
  shouldTickTimer,
  tickTimer,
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
import { isCanonicalIsoTimestamp } from '@/domain/task.date';
import { useTaskPersistence, type TaskPersistenceStatus } from './task.persistence';
import { DEFAULT_WORKSPACES, WORKSPACE_STORAGE_KEY, type WorkspaceEntry } from '@/domain/workspaces';

// ============================================================================
// State
// ============================================================================

interface TaskState {
  tasks: Task[];
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  searchQuery: string;
  selectedIds: Set<string>;
  visibleTaskCount: number;
  undoGeneration: number;
  lifecyclePointers: Map<string, number>;
  nextLifecycleToken: number;
  viewTarget: TransientTaskView | null;
  workspaceEntries: readonly WorkspaceEntry[];
  timerRuntime: TimerRuntime;
  /** Nonpersistent sample for all query consumers; never changes task data. */
  queryNowMs?: number;
}

interface SavedListView {
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  searchQuery: string;
  visibleTaskCount: number;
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
  | { type: 'REPLACE_PERSISTED_TASKS'; payload: Task[]; clearSelection: boolean }
  | { type: 'ADD_TASK'; payload: CreateTaskInput; nowIso?: string }
  | { type: 'UPDATE_TASK'; payload: { id: string; updates: Partial<Task>; nowIso: string } }
  | { type: 'SET_PINNED'; payload: { id: string; pinned: boolean } }
  | { type: 'DELETE_TASK'; payload: string }
  | { type: 'DELETE_SELECTED' }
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
  | { type: 'SET_SEARCH'; payload: string }
  | { type: 'CLEAR_SEARCH_AND_FILTERS' }
  | { type: 'TOGGLE_SELECT'; payload: string }
  | { type: 'SELECT_ALL' }
  | { type: 'SHOW_MORE' }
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
  | { type: 'UNDO_DELETE'; payload: { records: DeletedRecord[]; currentOrders: Record<string, number>; generation: number; nowIso?: string } };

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
const VISIBLE_TASK_INCREMENT = 10;

const initialState: TaskState = {
  tasks: [],
  workspace: 'all',
  filter: initialFilter,
  sort: initialSort,
  searchQuery: '',
  selectedIds: new Set(),
  visibleTaskCount: VISIBLE_TASK_INCREMENT,
  undoGeneration: 0,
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
  'SET_SEARCH',
  'CLEAR_SEARCH_AND_FILTERS',
  'TOGGLE_SELECT',
  'SELECT_ALL',
  'SHOW_MORE',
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

function pauseWorkingTimer(task: Task, nowIso: string): Task {
  return task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'
    ? { ...task, ...toggleTimerState(task, nowIso) }
    : task;
}

function startWorkingTimers(
  tasks: Task[],
  ids: ReadonlySet<string>,
  timerRuntime: TimerRuntime,
  nowIso: string,
): Task[] {
  const starters = new Set(tasks.filter((task) => ids.has(task.id) && isStartableWorkingTimer(task)).map((task) => task.id));
  if (starters.size === 0) return tasks;
  const shouldPauseOthers = timerRuntime === 'one';
  return tasks.map((task) => {
    if (starters.has(task.id)) return { ...task, ...toggleTimerState(task, nowIso) };
    return shouldPauseOthers ? pauseWorkingTimer(task, nowIso) : task;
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
  rebaseUnopposed = false,
): Task[] {
  if (!nowIso) return tasks;
  const restoredRunning = tasks.filter((task) => (
    restoredIds.has(task.id) && task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'
  ));
  if (restoredRunning.length === 0) return tasks;
  if (timerRuntime !== 'one') {
    return rebaseUnopposed
      ? tasks.map((task) => restoredIds.has(task.id) && isWorkingTimer(task) && task.timerStatus === 'running'
        ? { ...task, lastTimerUpdateAt: nowIso }
        : task)
      : tasks;
  }
  const hasIncumbent = tasks.some((task) => (
    !restoredIds.has(task.id) && task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'
  ));
  if (!hasIncumbent && restoredRunning.length === 1) {
    return rebaseUnopposed
      ? tasks.map((task) => restoredIds.has(task.id) && isWorkingTimer(task) && task.timerStatus === 'running'
        ? { ...task, lastTimerUpdateAt: nowIso }
        : task)
      : tasks;
  }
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
  });
}

function getVisibleTaskCount(state: TaskState): number {
  return state.visibleTaskCount ?? VISIBLE_TASK_INCREMENT;
}

function selectVisibleTasks(state: TaskState): Task[] {
  return selectRenderedTasks(state).slice(0, getVisibleTaskCount(state));
}

function selectSelectedVisibleTasks(state: TaskState, status?: TaskStatus): Task[] {
  return selectVisibleTasks(state).filter((task) => state.selectedIds.has(task.id) && (!status || task.status === status));
}

function reconcileVisibleSelection(next: TaskState): TaskState {
  if (next.selectedIds.size === 0) return next;
  const visibleIds = new Set(selectVisibleTasks(next).map((task) => task.id));
  const selectedIds = new Set([...next.selectedIds].filter((id) => visibleIds.has(id)));
  if (selectedIds.size === next.selectedIds.size) return next;
  return { ...next, selectedIds };
}

function reconcileTransientView(state: TaskState, next: TaskState): TaskState {
  const target = next.viewTarget;
  if (isGroupView(target)) return next;
  if (target && next.tasks.some((task) => task.id === target.id && task.status === target.status)) return next;
  if (!state.viewTarget && !target) return next;
  return target ? { ...next, viewTarget: null } : next;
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

    case 'REPLACE_PERSISTED_TASKS': {
      // A receipt group remains scoped across a peer/reload replacement. A
      // singleton View keeps its existing fallback behavior after replacement.
      const viewTarget = isGroupView(state.viewTarget) ? state.viewTarget : null;
      return {
        ...state,
        tasks: action.payload,
        selectedIds: action.clearSelection ? new Set() : state.selectedIds,
        // A confirmed peer/reload snapshot supersedes local deletion history.
        undoGeneration: state.undoGeneration + 1,
        lifecyclePointers: new Map(),
        viewTarget,
      };
    }

    case 'ADD_TASK': {
      const task = createTask(action.payload, action.nowIso);
      if (!task) return state;
      const shouldStart = task.timerStatus === 'running';
      const created = shouldStart ? { ...task, timerStatus: 'idle' as const, lastTimerUpdateAt: undefined } : task;
      const tasks = [created, ...state.tasks];
      return shouldStart
        ? {
            ...state,
            queryNowMs: Date.parse(created.createdAt),
            tasks: startWorkingTimers(tasks, new Set([created.id]), state.timerRuntime, created.createdAt),
          }
        : { ...state, queryNowMs: Date.parse(created.createdAt), tasks };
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
          return reopened;
        }
        return freezeTask(task, action.payload.status, action.payload.nowIso);
      });
      return {
        ...state,
        tasks: reconcileRestoredWorkingTimers(tasks, restoredIds, state.timerRuntime, action.payload.nowIso, true),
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
          visibleTaskCount: getVisibleTaskCount(state),
        };
      return {
        ...state,
        filter: { ...state.filter, status: action.payload.status },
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
      const lifecyclePointers = new Map(state.lifecyclePointers ?? []);
      lifecyclePointers.delete(action.payload);
      return {
        ...state,
        tasks: state.tasks.filter((t) => t.id !== action.payload),
        selectedIds: new Set([...state.selectedIds].filter((id) => id !== action.payload)),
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
        return { ...state, tasks: state.tasks.map((task) => task.id === target.id ? pauseWorkingTimer(task, action.payload.nowIso) : task) };
      }
      if (!isStartableWorkingTimer(target)) return state;
      return {
        ...state,
        tasks: startWorkingTimers(state.tasks, new Set([target.id]), state.timerRuntime, action.payload.nowIso),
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
      return {
        ...state,
        queryNowMs: new Date(action.payload.nowIso).getTime(),
        tasks: state.tasks.map((t) => {
          if (!isRunnableTask(t)) return t;
          const patch = tickTimer(t, action.payload.nowIso);
          return patch ? { ...t, ...patch } : t;
        }),
      };

    case 'SET_TIMER_RUNTIME':
      return state.timerRuntime === action.payload ? state : { ...state, timerRuntime: action.payload };

    // Query actions
    case 'SET_WORKSPACE':
      return { ...state, workspace: action.payload, selectedIds: new Set(), viewTarget: null };
    case 'SET_WORKSPACE_ENTRIES': {
      // Registry updates may remove defaults as well as custom entries. A
      // receipt remains open, but its stale underlying tab still falls back.
      if (hasWorkspaceScope(state.workspace, action.payload))
        return { ...state, workspaceEntries: action.payload };
      return {
        ...state,
        workspace: 'all',
        workspaceEntries: action.payload,
        selectedIds: new Set(),
      };
    }
    case 'REFRESH_QUERY_CLOCK':
      return state.queryNowMs === action.payload ? state : { ...state, queryNowMs: action.payload };

    case 'SET_FILTER':
      return { ...state, filter: { ...state.filter, ...action.payload }, viewTarget: null };

    case 'CLEAR_FILTERS':
      return { ...state, filter: { ...initialFilter, status: state.filter.status }, viewTarget: null };

    case 'SET_SORT':
      return { ...state, sort: action.payload, viewTarget: null };

    case 'SET_SEARCH':
      return { ...state, searchQuery: action.payload, viewTarget: null };
    case 'CLEAR_SEARCH_AND_FILTERS':
      return { ...state, filter: { ...initialFilter, status: state.filter.status }, searchQuery: '', viewTarget: null };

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

    case 'SHOW_MORE':
      return { ...state, visibleTaskCount: getVisibleTaskCount(state) + VISIBLE_TASK_INCREMENT };

    case 'CLEAR_SELECTION':
      return { ...state, selectedIds: new Set() };

    // Bulk actions
    case 'PAUSE_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      return {
        ...state,
        tasks: state.tasks.map((t) =>
          selectedIds.has(t.id)
            ? pauseWorkingTimer(t, action.payload.nowIso)
            : t,
        ),
      };
    }

    case 'PLAY_SELECTED': {
      const selectedIds = new Set(selectSelectedVisibleTasks(state).map((task) => task.id));
      if (state.timerRuntime === 'one' && state.selectedIds.size > 1) return state;
      return { ...state, tasks: startWorkingTimers(state.tasks, selectedIds, state.timerRuntime, action.payload.nowIso) };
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
      return { ...state, tasks, lifecyclePointers };
    }

    default:
      return state;
  }
}

function taskReducer(state: TaskState, action: QueryStampedAction): TaskState {
  const reduced = reduceTaskAction(state, action);
  const withQueryClock = action.queryNowMs === undefined ? reduced : { ...reduced, queryNowMs: action.queryNowMs };
  const next = reconcileVisibleSelection(reconcileTransientView(state, withQueryClock));
  return lineageManagedActions.has(action.type) ? next : invalidateChangedLifecyclePointers(state, next);
}

// ============================================================================
// Context Value
// ============================================================================

interface TaskContextValue {
  state: TaskState;
  filteredTasks: Task[];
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
  setSearch: (query: string) => void;
  toggleSelect: (id: string) => void;
  selectAll: () => void;
  showMore: () => void;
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
  returnToSavedView: () => void;
  isViewingTaskGroup: boolean;
  /** Current workspace/status contains a task before search and facets. */
  hasBaseTasks: boolean;
  hasSelection: boolean;
  persistence: TaskPersistenceStatus;
  retryPersistence: () => void;
  reloadPersistedTasks: () => void;
  recoverPersistedTasks: () => void;
  workspaceEntries: readonly WorkspaceEntry[];
  setWorkspaceEntries: (entries: readonly WorkspaceEntry[]) => void;
}

const TaskContext = createContext<TaskContextValue | null>(null);

interface UndoHandle {
  undo: () => boolean;
  isAvailable: () => boolean;
}

export interface LifecycleUndoHandle {
  targets: Array<{ id: string; title: string }>;
  undo: () => string[];
  isAvailable: () => boolean;
}

// ============================================================================
// Provider
// ============================================================================

export function TaskProvider({ children }: { children: React.ReactNode }) {
  const stateRef = useRef<TaskState>(initialState);
  const taskOrdersRef = useRef(new Map<string, number>());
  const nextTaskOrderRef = useRef(-1);
  const applyExternalRef = useRef<(tasks: Task[], clearSelection: boolean) => void>(() => {});
  const applyExternal = useCallback((tasks: Task[], clearSelection: boolean) => applyExternalRef.current(tasks, clearSelection), []);
  const {
    persistence,
    registerLocalSnapshot,
    persist,
    retry: retryPersistence,
    reload: reloadPersistedTasks,
    recover: recoverPersistedTasks,
  } = useTaskPersistence(applyExternal);

  // Always initialize with empty tasks to avoid hydration mismatch. stateRef is
  // the synchronous transition owner; React state is its single publication.
  const [state, setState] = useState<TaskState>(initialState);
  const [, setLocalDateRevision] = useState(0);
  const parseWorkspaceEntries = useCallback((raw: string | null): readonly WorkspaceEntry[] | null => {
    if (raw === null) return DEFAULT_WORKSPACES;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((entry): entry is WorkspaceEntry => Boolean(entry) && typeof entry.id === 'string' && typeof entry.label === 'string' && entry.id !== 'all');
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

    stateRef.current = next;
    setState(next);
    if (persistTasks && JSON.stringify(next.tasks) !== JSON.stringify(previous.tasks)) {
      registerLocalSnapshot(next.tasks);
      persist();
    }
    return next;
  }, [persist, registerLocalSnapshot]);

  useEffect(() => {
    const applyWorkspaceStorage = (initialize: boolean) => {
      try {
        const raw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
        if (raw === null && initialize) {
          window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(DEFAULT_WORKSPACES));
        }
        const entries = parseWorkspaceEntries(raw);
        if (entries) applyAction({ type: 'SET_WORKSPACE_ENTRIES', payload: entries }, false);
      } catch (error) { console.error(`Error reading localStorage key "${WORKSPACE_STORAGE_KEY}":`, error); }
    };
    applyWorkspaceStorage(true);
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || (event.key !== WORKSPACE_STORAGE_KEY && event.key !== null)) return;
      applyWorkspaceStorage(false);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyAction, parseWorkspaceEntries]);

  useEffect(() => {
    const applyRuntimeStorage = () => {
      try {
        applyAction({ type: 'SET_TIMER_RUNTIME', payload: readTimerRuntime(window.localStorage.getItem(TIMER_RUNTIME_STORAGE_KEY)) }, false);
      } catch (error) { console.error(`Error reading localStorage key "${TIMER_RUNTIME_STORAGE_KEY}":`, error); }
    };
    applyRuntimeStorage();
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || (event.key !== TIMER_RUNTIME_STORAGE_KEY && event.key !== null)) return;
      applyRuntimeStorage();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyAction]);

  // Accept an external snapshot through the same synchronous owner before the
  // persistence layer advances its confirmed raw baseline.
  applyExternalRef.current = (tasks, clearSelection) => {
    const now = new Date();
    const nowIso = now.toISOString();
    const reconciledTasks = tasks.map((task) => (
      isRunnableTask(task) && (
        shouldTickTimer(task) || (task.timerMode === 'deadline' && isCanonicalIsoTimestamp(task.targetAt))
      )
        ? { ...task, ...(tickTimer(task, nowIso) ?? {}) }
        : task
    ));
    taskOrdersRef.current = new Map(reconciledTasks.map((task, index) => [task.id, index]));
    nextTaskOrderRef.current = -1;
    applyAction({ type: 'REPLACE_PERSISTED_TASKS', payload: reconciledTasks, clearSelection, queryNowMs: now.getTime() }, false);
  };

  const dispatchWithIntent = useCallback((action: QueryStampedAction) => {
    return applyAction(action, !nonPersistentActionTypes.has(action.type));
  }, [applyAction]);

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
  const addTask = useCallback((input: CreateTaskInput) => {
    const beforeIds = new Set(stateRef.current.tasks.map((task) => task.id));
    const next = dispatchWithIntent({ type: 'ADD_TASK', payload: input, nowIso: new Date().toISOString() });
    const added = next.tasks.find((task) => !beforeIds.has(task.id));
    if (added) taskOrdersRef.current.set(added.id, nextTaskOrderRef.current--);
  }, [dispatchWithIntent]);
  const updateTask = useCallback((id: string, updates: Partial<Task>) => dispatchWithIntent({ type: 'UPDATE_TASK', payload: { id, updates, nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const setPinned = useCallback((id: string, pinned: boolean) => dispatchWithIntent({ type: 'SET_PINNED', payload: { id, pinned } }), [dispatchWithIntent]);
  const getTaskById = useCallback((id: string) => stateRef.current.tasks.find((task) => task.id === id), []);
  const createUndoHandle = useCallback((tasks: Task[]): UndoHandle => {
    const generation = stateRef.current.undoGeneration;
    const currentIds = stateRef.current.tasks.map((task) => task.id);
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
      records.every(({ task }) => !stateRef.current.tasks.some((current) => current.id === task.id))
    );

    return {
      isAvailable,
      undo: () => {
        if (!isAvailable()) return false;
        consumed = true;
        const before = stateRef.current;
        const currentOrders = Object.fromEntries(taskOrdersRef.current);
        const next = dispatchWithIntent({ type: 'UNDO_DELETE', payload: { records, currentOrders, generation, nowIso: new Date().toISOString() } });
        if (next !== before) records.forEach(({ task, order }) => taskOrdersRef.current.set(task.id, order));
        return next !== before;
      },
    };
  }, [dispatchWithIntent]);
  const deleteTask = useCallback((id: string) => {
    const task = stateRef.current.tasks.find((current) => current.id === id);
    if (!task) return null;
    const undo = createUndoHandle([task]);
    dispatchWithIntent({ type: 'DELETE_TASK', payload: id });
    taskOrdersRef.current.delete(id);
    return undo;
  }, [createUndoHandle, dispatchWithIntent]);
  const toggleTimer = useCallback((id: string) => dispatchWithIntent({ type: 'TOGGLE_TIMER', payload: { id, nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const resetTimer = useCallback((id: string) => dispatchWithIntent({ type: 'RESET_TIMER', payload: { id, nowIso: new Date().toISOString() } }), [dispatchWithIntent]);
  const setTimerRuntime = useCallback((value: TimerRuntime) => {
    if (!isTimerRuntime(value)) return;
    try { window.localStorage.setItem(TIMER_RUNTIME_STORAGE_KEY, value); }
    catch (error) { console.error(`Error setting localStorage key "${TIMER_RUNTIME_STORAGE_KEY}":`, error); }
    dispatchWithIntent({ type: 'SET_TIMER_RUNTIME', payload: value });
  }, [dispatchWithIntent]);
  const dispatchQueryAction = useCallback((action: TaskAction) => (
    dispatchWithIntent({ ...action, queryNowMs: Date.now() })
  ), [dispatchWithIntent]);
  const setWorkspace = useCallback((ws: WorkspaceType) => (
    dispatchQueryAction({ type: 'SET_WORKSPACE', payload: ws })
  ), [dispatchQueryAction]);
  const setWorkspaceEntries = useCallback((entries: readonly WorkspaceEntry[]) => {
    try { window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(entries)); }
    catch (error) { console.error(`Error setting localStorage key "${WORKSPACE_STORAGE_KEY}":`, error); }
    dispatchWithIntent({ type: 'SET_WORKSPACE_ENTRIES', payload: entries });
  }, [dispatchWithIntent]);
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
  const setSearch = useCallback((q: string) => {
    return dispatchQueryAction({ type: 'SET_SEARCH', payload: q });
  }, [dispatchQueryAction]);
  const toggleSelect = useCallback((id: string) => dispatchWithIntent({ type: 'TOGGLE_SELECT', payload: id }), [dispatchWithIntent]);
  const selectAll = useCallback(() => dispatchWithIntent({ type: 'SELECT_ALL' }), [dispatchWithIntent]);
  const showMore = useCallback(() => dispatchWithIntent({ type: 'SHOW_MORE' }), [dispatchWithIntent]);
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
    dispatchWithIntent({ type: 'DELETE_SELECTED' });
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
    filteredTasks,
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
    setSearch,
    toggleSelect,
    selectAll,
    showMore,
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
    returnToSavedView,
    isViewingTaskGroup: isGroupView(state.viewTarget),
    hasBaseTasks,
    hasSelection: state.selectedIds.size > 0,
    persistence,
    retryPersistence,
    reloadPersistedTasks,
    recoverPersistedTasks,
    workspaceEntries: state.workspaceEntries,
    setWorkspaceEntries,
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

