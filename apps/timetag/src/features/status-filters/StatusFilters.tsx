'use client';

import React from 'react';
import type { TaskStatus } from '@/domain/task.types';
import { applyPipeline } from '@/domain/task.pipeline';
import { useTasks } from '@/store';
import { useTranslation } from 'react-i18next';

export function StatusFilters() {
  const { state, setFilter } = useTasks();
  const { t } = useTranslation();
  const statusOptions: { id: TaskStatus; label: string }[] = [
    { id: 'active', label: t('plannerText.active') }, { id: 'done', label: t('plannerText.done') }, { id: 'archived', label: t('plannerText.archived') },
  ];
  const currentTasks = applyPipeline(state.tasks, {
    workspace: state.workspace,
    filter: { ...state.filter, status: 'all' },
    sort: state.sort,
    searchQuery: state.searchQuery,
    workspaceEntries: state.workspaceEntries,
    nowMs: state.queryNowMs,
  });
  const counts = currentTasks.reduce<Record<TaskStatus, number>>((result, task) => {
    result[task.status] += 1;
    return result;
  }, { active: 0, done: 0, archived: 0 });

  return (
    <div className="timetag-status-filters" aria-label={t('plannerText.taskStatus')}>
      {statusOptions.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => setFilter({ status: opt.id })}
          className="timetag-status-filter"
          aria-pressed={state.filter.status === opt.id}
        >
          <span>{opt.label}</span><span className="timetag-status-count">{counts[opt.id]}</span>
        </button>
      ))}
    </div>
  );
}

