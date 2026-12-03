'use client';

import React, { useState, type RefObject } from 'react';
import { TaskRow } from '@/entities';
import { useTasks } from '@/store';
import { ClipboardIcon } from '@/shared/icons';
import styles from './TaskList.module.css';

const ITEMS_PER_PAGE = 10;

interface TaskListProps {
  resultRef: RefObject<HTMLDivElement | null>;
  onDeleteTask: (id: string) => void;
  onTogglePin: (id: string) => void;
  onTransition: (ids: string[], status: 'active' | 'done' | 'archived') => void;
}

export function TaskList({ resultRef, onDeleteTask, onTogglePin, onTransition }: TaskListProps) {
  const { filteredTasks, toggleTimer, resetTimer, toggleSelect, state } = useTasks();
  const [visibleCount, setVisibleCount] = useState(ITEMS_PER_PAGE);

  const hasMore = visibleCount < filteredTasks.length;
  const visibleTasks = filteredTasks.slice(0, visibleCount);

  if (filteredTasks.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 px-4">
        <ClipboardIcon size="lg" color="text-gray-300" className="mb-4" />
        <p className="text-gray-500 text-center">
          No tasks found.
          <br />
          <span className="text-sm text-gray-400">Add a new task to get started!</span>
        </p>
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
      <div className="divide-y divide-gray-100">
        {visibleTasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            isSelected={state.selectedIds.has(task.id)}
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
            onClick={() => setVisibleCount((prev) => prev + ITEMS_PER_PAGE)}
            className="px-4 py-2 text-sm text-blue-600 hover:text-blue-700 hover:bg-blue-50 rounded-lg"
          >
            Show more ({filteredTasks.length - visibleCount} remaining)
          </button>
        </div>
      )}
    </div>
  );
}

