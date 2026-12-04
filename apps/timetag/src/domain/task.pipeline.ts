import {
  Task,
  FilterState,
  SortState,
  WorkspaceType,
} from './task.types';
import { getUrgencyLevel, isApproachingRed } from './task.urgency';
import { getWorkspaceLabel, type WorkspaceEntry } from './workspaces';

// ============================================================================
// Pipeline Query (input for the pipeline)
// ============================================================================
export interface PipelineQuery {
  workspace: WorkspaceType;
  filter: FilterState;
  sort: SortState;
  searchQuery: string;
  workspaceEntries?: readonly WorkspaceEntry[];
}

// ============================================================================
// Single source of truth: Workspace → Status → Filter → Search → Sort
// ============================================================================

/**
 * Apply the full list processing pipeline.
 * Pure function — no side effects.
 */
export function applyPipeline(tasks: Task[], query: PipelineQuery): Task[] {
  let result = tasks;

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
    const urgency = getUrgencyLevel(t);
    return query.filter.urgency[urgency];
  });

  // 4. Approaching Red filter (if enabled, show only AR + red + overdue)
  if (query.filter.approachingRed.enabled) {
    result = result.filter(
      (t) =>
        isApproachingRed(t, query.filter.approachingRed.windowMinutes) ||
        getUrgencyLevel(t) === 'danger' ||
        getUrgencyLevel(t) === 'overdue',
    );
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

  // 7. Search filter
  if (query.searchQuery.trim()) {
    const q = query.searchQuery.toLowerCase();
    result = result.filter((t) => t.title.toLowerCase().includes(q) || getWorkspaceLabel(t.workspace, query.workspaceEntries).toLowerCase().includes(q));
  }

  // 8. Sort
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
        cmp = a.remainingSec - b.remainingSec;
        break;
      case 'title':
        cmp = a.title.localeCompare(b.title);
        break;
    }

    return query.sort.direction === 'asc' ? cmp : -cmp;
  });

  return result;
}

