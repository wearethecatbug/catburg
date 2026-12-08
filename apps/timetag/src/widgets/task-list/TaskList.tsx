'use client';

import React, { type RefObject } from 'react';
import { TaskRow } from '@/entities';
import { DeadlineEditor } from './DeadlineEditor';
import type { Task } from '@/domain/task.types';
import { useTasks } from '@/store';
import { ClipboardIcon } from '@/shared/icons';
import styles from './TaskList.module.css';

interface TaskListProps {
  resultRef: RefObject<HTMLDivElement | null>;
  onDeleteTask: (id: string) => void;
  onTogglePin: (id: string) => void;
  onTransition: (ids: string[], status: 'active' | 'done' | 'archived') => void;
  onMarkDone: (id: string, exitDelayMs: number) => boolean;
  onRegisterPendingDoneCancellation: (cancel: (ids: string[]) => void) => void;
  onEditReminder: (id: string, trigger: HTMLButtonElement | null) => void;
  animationsEnabled: boolean;
  isSelecting: boolean;
}

interface RenderedTask {
  task: Task;
  isCompleting: boolean;
}

interface DeadlineEditingSession {
  id: string;
  openedTargetAt: string | undefined;
  returnFocusTarget: HTMLButtonElement | null;
}

export function TaskList({ resultRef, onDeleteTask, onTogglePin, onTransition, onMarkDone, onRegisterPendingDoneCancellation, onEditReminder, animationsEnabled, isSelecting }: TaskListProps) {
  const {
    filteredTasks,
    toggleTimer,
    resetTimer,
    toggleSelect,
    updateTask,
    showMore,
    state,
    isViewingTaskGroup,
    returnToSavedView,
    hasBaseTasks,
    clearSearchAndFilters,
  } = useTasks();
  const pendingDoneTimeoutsRef = React.useRef(new Map<string, number>());
  const [deadlineEditingSession, setDeadlineEditingSession] = React.useState<DeadlineEditingSession | null>(null);
  const [pendingDoneTasks, setPendingDoneTasks] = React.useState<Map<string, { task: Task; followingTaskIds: string[]; viewKey: string }>>(() => new Map());
  const visibleCount = state.visibleTaskCount ?? 10;
  const viewKey = JSON.stringify({
    workspace: state.workspace,
    filter: state.filter,
    sort: state.sort,
    searchQuery: state.searchQuery,
    viewTarget: state.viewTarget,
    isSelecting,
  });
  const visiblePendingDoneTasks = new Map(
    [...pendingDoneTasks].filter(([, pendingTask]) => pendingTask.viewKey === viewKey),
  );

  const hasMore = visibleCount < filteredTasks.length;
  const visibleTasks = filteredTasks
    .filter((task) => !visiblePendingDoneTasks.has(task.id))
    .slice(0, visibleCount);
  const handleReturn = () => {
    returnToSavedView();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  const handleClearSearchAndFilters = () => {
    clearSearchAndFilters();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  const closeDeadlineEditor = React.useCallback(() => {
    const returnFocusTarget = deadlineEditingSession?.returnFocusTarget;
    setDeadlineEditingSession(null);
    requestAnimationFrame(() => {
      if (returnFocusTarget?.isConnected && !returnFocusTarget.disabled) {
        returnFocusTarget.focus({ preventScroll: true });
      } else {
        resultRef.current?.focus({ preventScroll: true });
      }
    });
  }, [deadlineEditingSession, resultRef]);

  const openDeadlineEditor = React.useCallback((id: string, returnFocusTarget: HTMLButtonElement | null) => {
    const task = state.tasks.find((candidate) => candidate.id === id);
    if (!task || task.status !== 'active' || task.timerMode !== 'deadline') return;
    setDeadlineEditingSession({ id, openedTargetAt: task.targetAt, returnFocusTarget });
  }, [state.tasks]);

  const editingDeadlineTask = deadlineEditingSession
    ? state.tasks.find((task) => task.id === deadlineEditingSession.id && task.status === 'active' && task.timerMode === 'deadline')
    : undefined;

  React.useEffect(() => {
    if (deadlineEditingSession && !editingDeadlineTask) closeDeadlineEditor();
  }, [closeDeadlineEditor, deadlineEditingSession, editingDeadlineTask]);

  const clearPendingDone = React.useCallback((ids: string[]) => {
    const scheduledIds = ids.filter((id) => pendingDoneTimeoutsRef.current.has(id));
    if (scheduledIds.length === 0) return;
    scheduledIds.forEach((id) => {
      window.clearTimeout(pendingDoneTimeoutsRef.current.get(id));
      pendingDoneTimeoutsRef.current.delete(id);
    });
    setPendingDoneTasks((currentTasks) => {
      const next = new Map(currentTasks);
      scheduledIds.forEach((id) => next.delete(id));
      return next;
    });
  }, []);

  const markDoneFromRow = React.useCallback((task: Task, followingTaskIds: string[]) => {
    if (task.status !== 'active' || pendingDoneTimeoutsRef.current.has(task.id)) return;
    const prefersReducedMotion = !animationsEnabled || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const exitDelayMs = prefersReducedMotion ? 150 : 1000;
    const completionAction = document.activeElement;
    const completionActionWasFocused = completionAction?.getAttribute('aria-describedby') === `done-tooltip-${task.id}`;
    if (!onMarkDone(task.id, exitDelayMs)) return;

    // Move focus before the completing row becomes inert. This only runs when
    // the action owned focus at activation, so unrelated interactions keep
    // their existing focus.
    if (completionActionWasFocused) resultRef.current?.focus({ preventScroll: true });

    setPendingDoneTasks((currentTasks) => {
      const next = new Map(currentTasks);
      next.set(task.id, { task, followingTaskIds, viewKey });
      return next;
    });
    const timeout = window.setTimeout(() => {
      if (!pendingDoneTimeoutsRef.current.has(task.id)) return;
      pendingDoneTimeoutsRef.current.delete(task.id);
      setPendingDoneTasks((currentTasks) => {
        const next = new Map(currentTasks);
        next.delete(task.id);
        return next;
      });
    }, exitDelayMs);
    pendingDoneTimeoutsRef.current.set(task.id, timeout);
  }, [animationsEnabled, onMarkDone, resultRef, viewKey]);

  React.useEffect(() => () => {
    pendingDoneTimeoutsRef.current.forEach((timeout) => window.clearTimeout(timeout));
  }, []);

  React.useEffect(() => {
    onRegisterPendingDoneCancellation(clearPendingDone);
    return () => onRegisterPendingDoneCancellation(() => {});
  }, [clearPendingDone, onRegisterPendingDoneCancellation]);

  React.useEffect(() => {
    const staleIds = [...pendingDoneTasks]
      .filter(([, pendingTask]) => pendingTask.viewKey !== viewKey)
      .map(([id]) => id);
    if (staleIds.length > 0) clearPendingDone(staleIds);
  }, [clearPendingDone, pendingDoneTasks, viewKey]);

  const renderedTasks: RenderedTask[] = visibleTasks.map((task) => ({ task, isCompleting: false }));
  // Replay transient departures from newest to oldest. Each snapshot keeps every
  // row that followed it at activation, so it stays at its original position if
  // an adjacent snapshot leaves before its own visual confirmation ends.
  [...visiblePendingDoneTasks.values()].reverse().forEach(({ task, followingTaskIds }) => {
    const insertionIndex = renderedTasks.findIndex(({ task: renderedTask }) => followingTaskIds.includes(renderedTask.id));
    renderedTasks.splice(insertionIndex < 0 ? renderedTasks.length : insertionIndex, 0, { task, isCompleting: true });
  });

  const handleToggleStatus = (id: string) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    clearPendingDone([id]);
    if (task.status === 'active') {
      onTransition([id], 'done');
    } else if (task.status === 'done') {
      onTransition([id], 'active');
    }
  };

  const handleArchive = (id: string) => {
    clearPendingDone([id]);
    onTransition([id], 'archived');
  };

  const handleRestore = (id: string) => {
    clearPendingDone([id]);
    onTransition([id], 'active');
  };

  const content = renderedTasks.length === 0
    ? (
      <div ref={resultRef} tabIndex={-1} aria-label="Task list results" className="flex flex-col items-center justify-center py-12 px-4">
        <ClipboardIcon size="lg" color="text-gray-300" className="mb-4" />
        <p className="text-gray-500 text-center">
          {isViewingTaskGroup
            ? 'No tasks from this completion remain in Done.'
            : hasBaseTasks
              ? 'No tasks match your search or filters.'
              : 'No tasks in this view.'}
          {!isViewingTaskGroup && !hasBaseTasks && <><br /><span className="text-sm text-gray-400">Add a new task to get started!</span></>}
        </p>
        {isViewingTaskGroup && (
          <button type="button" onClick={handleReturn} className="mt-4 rounded-lg px-3 py-2 text-sm font-medium text-blue-600 hover:bg-blue-50">
            Return to previous view
          </button>
        )}
        {!isViewingTaskGroup && hasBaseTasks && (
          <button
            type="button"
            onClick={handleClearSearchAndFilters}
            className="mt-4 rounded-lg px-3 py-2 text-sm font-medium text-blue-600 hover:bg-blue-50"
          >
            Clear search and filters
          </button>
        )}
      </div>
    )
    : (
    <div ref={resultRef} tabIndex={-1} aria-label="Task list results" className={`${styles.list} flex-1 overflow-auto`}>
      {isViewingTaskGroup && (
        <div className="border-b border-gray-100 px-4 py-2">
          <button type="button" onClick={handleReturn} className="text-sm font-medium text-blue-600 hover:text-blue-700">
            Return to previous view
          </button>
        </div>
      )}
      <div className="divide-y divide-gray-100">
        {renderedTasks.map(({ task, isCompleting }, index) => (
          <TaskRow
            key={task.id}
            task={task}
            isSelected={state.selectedIds.has(task.id)}
            isSelecting={isSelecting}
            isCompleting={isCompleting}
            onToggleSelect={toggleSelect}
            onMarkDone={() => markDoneFromRow(task, renderedTasks.slice(index + 1).map(({ task: followingTask }) => followingTask.id))}
            onToggleStatus={handleToggleStatus}
            onToggleTimer={toggleTimer}
            onResetTimer={resetTimer}
            onArchive={handleArchive}
            onRestore={handleRestore}
            onDelete={onDeleteTask}
            onTogglePin={onTogglePin}
            onEditDeadline={openDeadlineEditor}
            onEditReminder={onEditReminder}
            approachingRedWindowMinutes={state.filter.approachingRed.windowMinutes}
          />
        ))}
      </div>

      {/* Pagination Control */}
      {hasMore && (
        <div className="flex justify-center py-4 border-t border-gray-100">
          <button
            type="button"
            onClick={showMore}
            className="px-4 py-2 text-sm text-blue-600 hover:text-blue-700 hover:bg-blue-50 rounded-lg"
          >
            Show more ({filteredTasks.length - visibleCount} remaining)
          </button>
        </div>
      )}
    </div>
  );

  return <>
    {content}
    {deadlineEditingSession && editingDeadlineTask && (
      <DeadlineEditor
        key={editingDeadlineTask.id}
        task={editingDeadlineTask}
        openedTargetAt={deadlineEditingSession.openedTargetAt}
        onClose={closeDeadlineEditor}
        onSave={(id, targetAt) => updateTask(id, { targetAt })}
      />
    )}
  </>;
}

