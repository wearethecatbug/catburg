import {
  Task,
  FilterState,
  SortState,
  TaskTimeBand,
  TimerMode,
  UrgencyLevel,
  WorkspaceType,
} from './task.types';
import { getUrgencyLevel, isApproachingRed, URGENCY_NORMAL_MIN_RATIO, URGENCY_WARN_MIN_RATIO } from './task.urgency';
import { DEFAULT_WORKSPACES, type WorkspaceEntry } from './workspaces';
import { isCanonicalIsoTimestamp } from './task.date';

// ============================================================================
// Pipeline Query (input for the pipeline)
// ============================================================================
export interface PipelineQuery {
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  searchQuery: string;
  workspaceEntries?: readonly WorkspaceEntry[];
  accountOrderIds?: readonly string[];
  accountOrderRestores?: readonly TaskOrderRestore[];
  /** One Provider-owned sample shared by list, badges and selection. */
  nowMs?: number;
}

export interface TaskOrderRestore {
  id: string;
  followingIds: readonly string[];
}

/** Pending creations lead the list. An unacknowledged Undo uses its surviving neighbor. */
export function projectAccountTaskOrder(
  tasks: Task[],
  ids: readonly string[],
  restores: readonly TaskOrderRestore[] = [],
): Task[] {
  const unplaced = new Map(tasks.map((task) => [task.id, task]));
  const ordered: Task[] = [];
  for (const id of ids) {
    const task = unplaced.get(id);
    if (!task) continue;
    ordered.push(task);
    unplaced.delete(id);
  }
  const pendingRestores = restores.filter(({ id }) => unplaced.has(id));
  if (pendingRestores.length === 0) return [...unplaced.values(), ...ordered];

  const restoreIds = new Set(pendingRestores.map(({ id }) => id));
  const result = [...[...unplaced.values()].filter((task) => !restoreIds.has(task.id)), ...ordered];
  const placed = new Set(result.map((task) => task.id));
  for (const { id, followingIds } of pendingRestores) {
    const task = unplaced.get(id);
    if (!task) continue;
    const following = followingIds.find((candidate) => placed.has(candidate));
    const index = following === undefined ? result.length : result.findIndex((row) => row.id === following);
    result.splice(index, 0, task);
    placed.add(id);
  }
  return result;
}

interface QueryTiming {
  remainingSec: number;
  totalSec: number;
  liveDeadline: boolean;
}

const MODE_SEARCH_ALIASES: Record<TimerMode, readonly string[]> = {
  duration: ['timer', 'duration', 'таймер', 'длительность'],
  pomodoro: ['pomodoro', 'помодоро'],
  deadline: ['deadline', 'дедлайн'],
};

function validInstantMs(value: string | undefined): number | null {
  if (!isCanonicalIsoTimestamp(value)) return null;
  const milliseconds = new Date(value).getTime();
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function queryTiming(task: Task, nowMs: number | undefined): QueryTiming {
  const targetMs = validInstantMs(task.targetAt);
  if (task.status === 'active' && task.timerMode === 'deadline' && targetMs !== null && typeof nowMs === 'number' && Number.isFinite(nowMs)) {
    return {
      remainingSec: (targetMs - nowMs) / 1000,
      totalSec: task.originalDurationSec,
      liveDeadline: true,
    };
  }
  return { remainingSec: task.remainingSec, totalSec: task.originalDurationSec, liveDeadline: false };
}

function queryUrgency(task: Task, timing: QueryTiming): UrgencyLevel {
  if (!timing.liveDeadline) return getUrgencyLevel(task);
  if (timing.remainingSec <= 0) return 'overdue';
  if (!Number.isFinite(timing.totalSec) || timing.totalSec <= 0) return 'danger';
  const ratio = timing.remainingSec / timing.totalSec;
  if (ratio >= URGENCY_NORMAL_MIN_RATIO) return 'normal';
  if (ratio >= URGENCY_WARN_MIN_RATIO) return 'warn';
  return 'danger';
}

function isApproachingRedAt(task: Task, timing: QueryTiming, windowMinutes: number): boolean {
  if (!timing.liveDeadline) return isApproachingRed(task, windowMinutes);
  if (queryUrgency(task, timing) !== 'warn' || !Number.isFinite(timing.totalSec) || timing.totalSec <= 0) return false;
  return timing.remainingSec <= timing.totalSec * URGENCY_WARN_MIN_RATIO + windowMinutes * 60;
}

function matchesTimeBand(task: Task, timing: QueryTiming, timeBand: TaskTimeBand): boolean {
  const { remainingSec, totalSec } = timing;
  const missingDeadlineTarget = task.timerMode === 'deadline' && validInstantMs(task.targetAt) === null;
  switch (timeBand) {
    case 'any': return true;
    case 'within15Minutes': return !missingDeadlineTarget && remainingSec > 0 && remainingSec <= 900;
    case 'withinHour': return !missingDeadlineTarget && remainingSec > 0 && remainingSec <= 3600;
    case 'expired': return !missingDeadlineTarget && remainingSec <= 0;
    case 'critical':
      return (!missingDeadlineTarget && remainingSec <= 0) ||
        (remainingSec > 0 && Number.isFinite(totalSec) && totalSec > 0 && remainingSec / totalSec <= 0.1);
    case 'approachingCritical':
      return remainingSec > 0 && Number.isFinite(totalSec) && totalSec > 0 &&
        remainingSec / totalSec > 0.1 && remainingSec / totalSec <= 0.25;
  }
}

function hasEffectiveDueDate(task: Task): boolean {
  return task.timerMode === 'deadline' ? validInstantMs(task.targetAt) !== null : validInstantMs(task.dueAt) !== null;
}

function matchesWorkspaceLabel(task: Task, query: string, entries: readonly WorkspaceEntry[] | undefined): boolean {
  const knownEntry = entries?.find((entry) => entry.id === task.workspace)
    ?? DEFAULT_WORKSPACES.find((entry) => entry.id === task.workspace);
  if (!knownEntry) return false;

  const labels = [knownEntry.label];
  const registeredEntries = entries ?? DEFAULT_WORKSPACES;
  const normalizeLabel = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();
  const addBuiltInAlias = (alias: string) => {
    const isClaimedByAnotherList = registeredEntries.some(
      (entry) => entry.id !== knownEntry.id && normalizeLabel(entry.label) === normalizeLabel(alias),
    );
    if (!isClaimedByAnotherList) labels.push(alias);
  };

  if (knownEntry.id === 'work' && knownEntry.label === 'Work') addBuiltInAlias('Работа');
  if (knownEntry.id === 'home' && knownEntry.label === 'Home') addBuiltInAlias('Дом');
  return labels.some((label) => label.toLowerCase().includes(query));
}

// ============================================================================
// Single source of truth: Workspace → Status → Filter → Search → Sort
// ============================================================================

/**
 * Apply the full list processing pipeline.
 * Pure function — no side effects.
 */
export function applyPipeline(tasks: Task[], query: PipelineQuery): Task[] {
  const nowMs = Number.isFinite(query.nowMs) ? query.nowMs : undefined;
  let result = query.sort.field === 'myOrder' && query.accountOrderIds
    ? projectAccountTaskOrder(tasks, query.accountOrderIds, query.accountOrderRestores)
    : tasks;

  // 1. Workspace filter
  if (query.workspace !== 'all') {
    result = result.filter((t) => t.workspace === query.workspace);
  }

  // 2. Status filter
  if (query.filter.status !== 'all') {
    result = result.filter((t) => t.status === query.filter.status);
  }

  // 3. Urgency filter
  result = result.filter((t) => {
    const urgency = queryUrgency(t, queryTiming(t, nowMs));
    return query.filter.urgency[urgency];
  });

  // 4. Approaching Red filter (if enabled, show only AR + red + overdue)
  if (query.filter.approachingRed.enabled) {
    result = result.filter((t) => {
      const timing = queryTiming(t, nowMs);
      const urgency = queryUrgency(t, timing);
      return isApproachingRedAt(t, timing, query.filter.approachingRed.windowMinutes) || urgency === 'danger' || urgency === 'overdue';
    });
  }

  // 5. Mode filter (show only tasks with selected timer modes)
  const modesSelected = Object.values(query.filter.mode).some((v) => v);
  if (modesSelected) {
    result = result.filter((t) => query.filter.mode[t.timerMode]);
  }

  // 6. Reminders filter
  if (query.filter.hasReminders && query.filter.hasReminders !== 'any') {
    result = result.filter((t) => {
      const hasReminders = t.reminders.length > 0;
      return query.filter.hasReminders === 'yes' ? hasReminders : !hasReminders;
    });
  }

  if (query.filter.runningOnly) result = result.filter((t) => {
    if (t.status !== 'active') return false;
    // Deadline is an absolute clock, not a runtime slot. Retain its historical
    // query meaning while it is still upcoming, independent of stored status.
    if (t.timerMode === 'deadline') {
      const targetMs = validInstantMs(t.targetAt);
      return targetMs !== null && (nowMs === undefined ? t.remainingSec > 0 : targetMs > nowMs);
    }
    return t.timerStatus === 'running';
  });
  if (query.filter.hasDueDate) result = result.filter(hasEffectiveDueDate);
  const timeBand = query.filter.timeBand ?? 'any';
  if (timeBand !== 'any') result = result.filter((t) => matchesTimeBand(t, queryTiming(t, nowMs), timeBand));

  // 7. Search filter
  if (query.searchQuery.trim()) {
    const q = query.searchQuery.trim().toLowerCase();
    result = result.filter((t) =>
      t.title.toLowerCase().includes(q) ||
      matchesWorkspaceLabel(t, q, query.workspaceEntries) ||
      MODE_SEARCH_ALIASES[t.timerMode].some((label) => label.includes(q)),
    );
  }

  // 8. My order retains the filtered account projection or guest sequence.
  if (query.sort.field === 'myOrder') return result;

  // 9. Explicit sort (the ECMAScript stable sort retains source order for ties).
  result = [...result].sort((a, b) => {
    let cmp = 0;

    switch (query.sort.field) {
      case 'createdAt':
        cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        break;
      case 'updatedAt':
        cmp = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
        break;
      case 'remainingSec':
        cmp = queryTiming(a, nowMs).remainingSec - queryTiming(b, nowMs).remainingSec;
        break;
      case 'title':
        cmp = a.title.localeCompare(b.title);
        break;
    }

    return query.sort.direction === 'asc' ? cmp : -cmp;
  });

  return result;
}

