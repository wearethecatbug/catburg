'use client';

import React from 'react';
import type { TaskStatus } from '@/domain/task.types';
import { useTasks } from '@/store';

const STATUS_OPTIONS: { id: TaskStatus; label: string }[] = [
  { id: 'active', label: 'Active' },
  { id: 'done', label: 'Done' },
  { id: 'archived', label: 'Archived' },
];

export function StatusFilters() {
  const { state, setFilter } = useTasks();
  const counts = STATUS_OPTIONS.reduce<Record<TaskStatus, number>>((result, option) => {
    result[option.id] = state.tasks.filter((task) => task.status === option.id).length;
    return result;
  }, { active: 0, done: 0, archived: 0 });

  return (
    <div className="timetag-status-filters" aria-label="Task status">
      {STATUS_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => setFilter({ status: opt.id })}
          className={`timetag-status-filter px-3 py-1 text-xs font-medium rounded-full transition-colors ${
            state.filter.status === opt.id
              ? 'bg-blue-600 text-white'
              : 'bg-white text-gray-600 hover:bg-gray-100 border border-gray-300'
          }`}
          aria-pressed={state.filter.status === opt.id}
        >
          <span>{opt.label}</span><span className="timetag-status-count">{counts[opt.id]}</span>
        </button>
      ))}
    </div>
  );
}

