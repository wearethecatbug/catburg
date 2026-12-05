'use client';

import React, { type RefObject } from 'react';
import { TaskRow } from '@/entities';
import { useTasks } from '@/store';
import { ClipboardIcon } from '@/shared/icons';
import styles from './TaskList.module.css';

interface TaskListProps {
  resultRef: RefObject<HTMLDivElement | null>;
  onDeleteTask: (id: string) => void;
  onTogglePin: (id: string) => void;
  onTransition: (ids: string[], status: 'active' | 'done' | 'archived') => void;
  isSelecting: boolean;
}

export function TaskList({ resultRef, onDeleteTask, onTogglePin, onTransition, isSelecting }: TaskListProps) {
  const {
    filteredTasks,
    toggleTimer,
    resetTimer,
    toggleSelect,
    showMore,
    state,
    isViewingTaskGroup,
    returnToSavedView,
    hasBaseTasks,
    clearSearchAndFilters,
  } = useTasks();
  const visibleCount = state.visibleTaskCount ?? 10;

  const hasMore = visibleCount < filteredTasks.length;
  const visibleTasks = filteredTasks.slice(0, visibleCount);
  const handleReturn = () => {
    returnToSavedView();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  const handleClearSearchAndFilters = () => {
    clearSearchAndFilters();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  if (filteredTasks.length === 0) {
    return (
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
    );
  }

  const handleToggleStatus = (id: string) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    if (task.status === 'active') {
      onTransition([id], 'done');
    } else if (task.status === 'done') {
      onTransition([id], 'active');
    }
  };

  const handleArchive = (id: string) => {
    onTransition([id], 'archived');
  };

  const handleRestore = (id: string) => {
    onTransition([id], 'active');
  };

  return (
    <div ref={resultRef} tabIndex={-1} aria-label="Task list results" className={`${styles.list} flex-1 overflow-auto`}>
      {isViewingTaskGroup && (
        <div className="border-b border-gray-100 px-4 py-2">
          <button type="button" onClick={handleReturn} className="text-sm font-medium text-blue-600 hover:text-blue-700">
            Return to previous view
          </button>
        </div>
      )}
      <div className="divide-y divide-gray-100">
        {visibleTasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            isSelected={state.selectedIds.has(task.id)}
            isSelecting={isSelecting}
            onToggleSelect={toggleSelect}
            onToggleStatus={handleToggleStatus}
            onToggleTimer={toggleTimer}
            onResetTimer={resetTimer}
            onArchive={handleArchive}
            onRestore={handleRestore}
            onDelete={onDeleteTask}
            onTogglePin={onTogglePin}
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
}

