'use client';

import React, { useRef, useCallback } from 'react';
import { Header } from '@/widgets/header';
import {
  WorkspaceSwitch,
  StatusFilters,
  SearchInput,
  SortDropdown,
  FilterDropdown,
  BulkDropdown,
  AddTaskInput,
} from '@/features';
import { TaskList } from '@/widgets';
import { useToast, Chip } from '@/shared/ui';
import { ToastContainer } from '@/shared/ui/Toast';
import { useKeyboardShortcuts } from '@/shared/hooks';
import { useTasks } from '@/store';
import { useThemePreference } from '@/features/theme';
import { PinnedTasks, type PinChange, usePinnedTasks } from '@/widgets/pinned-tasks';

/**
 * TaskListWidget вЂ” Screen assembler.
 * Composes all vertical layers: Header в†’ Workspace в†’ Status в†’ Controls в†’ Composer в†’ List в†’ Pagination
 */
export function TaskListWidget() {
  const {
    deleteTask,
    deleteSelected,
    hasSelection,
    state,
    setFilter,
    setSearch,
    persistence,
    retryPersistence,
    reloadPersistedTasks,
    recoverPersistedTasks,
    setPinned,
    getTaskById,
    toggleTimer,
    resetTimer,
    updateTask,
  } = useTasks();
  const { toasts, showToast, removeToast } = useToast();
  const { theme, selectTheme } = useThemePreference();

  const addInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const handlePinnedStatus = useCallback((id: string) => {
    const task = state.tasks.find((current) => current.id === id);
    if (!task) return;
    updateTask(id, task.status === 'active' ? { status: 'done', timerStatus: 'paused' } : { status: 'active' });
  }, [state.tasks, updateTask]);
  const handlePinChange = useCallback((change: PinChange) => {
    showToast(change.pinned ? 'Task pinned' : 'Task unpinned', { label: 'Undo', onClick: change.undo, isAvailable: change.isUndoAvailable, unavailableMessage: 'Task changed. Undo is no longer available.' });
  }, [showToast]);
  const pinnedTasks = usePinnedTasks(state.tasks, state.undoGeneration, setPinned, getTaskById, handlePinChange);

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onAddFocus: () => addInputRef.current?.focus(),
    onSearchFocus: () => searchInputRef.current?.focus(),
    onSearchClear: () => {
      setSearch('');
    },
  });

  // Delete with undo toast
  const handleDeleteTask = useCallback(
    (id: string) => {
      const undo = deleteTask(id);
      if (undo) {
        showToast('Task deleted', {
          label: 'Undo',
          onClick: undo.undo,
          isAvailable: undo.isAvailable,
          unavailableMessage: 'Task deleted. Undo unavailable after saved tasks changed.',
        });
      }
    },
    [deleteTask, showToast],
  );

  const handleDeleteSelected = useCallback(() => {
    if (!hasSelection) return;
    const undo = deleteSelected();
    if (undo) {
      showToast('Tasks deleted', {
        label: 'Undo',
        onClick: undo.undo,
        isAvailable: undo.isAvailable,
        unavailableMessage: 'Tasks deleted. Undo unavailable after saved tasks changed.',
      });
    }
  }, [deleteSelected, hasSelection, showToast]);

  const disableApproachingRed = () => {
    setFilter({
      approachingRed: { ...state.filter.approachingRed, enabled: false },
    });
  };

  const handleReload = () => {
    if (persistence.kind !== 'ready' && !window.confirm('Reloading saved tasks will discard unsaved tasks in this tab. Continue?')) return;
    reloadPersistedTasks();
  };

  return (
    <div className="timetag-shell flex flex-col h-screen bg-gray-100" data-theme={theme}>
      <Header theme={theme} onThemeChange={selectTheme} />
      <WorkspaceSwitch />
      <StatusFilters />

      {persistence.kind !== 'ready' && (
        <section className="mx-4 mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950" role="status" aria-live="polite">
          <p>{persistence.message}</p>
          <div className="mt-2 flex gap-2">
            {persistence.kind !== 'unsupported' && !(persistence.kind === 'unsaved' && persistence.reason === 'replace') && (
              <button type="button" onClick={retryPersistence} className="rounded border border-amber-500 px-2 py-1 font-medium">
                {persistence.kind === 'unsaved' && persistence.reason === 'invalid' ? 'Check storage again' : 'Retry save'}
              </button>
            )}
            {persistence.kind === 'unsaved' && (persistence.reason === 'invalid' || persistence.reason === 'replace') && (
              <button type="button" onClick={recoverPersistedTasks} className="rounded border border-amber-500 px-2 py-1 font-medium">
                Recover storage
              </button>
            )}
            <button type="button" onClick={handleReload} className="rounded border border-amber-500 px-2 py-1 font-medium">
              Reload saved tasks
            </button>
          </div>
        </section>
      )}

      <main className="timetag-workspace flex-1 overflow-hidden bg-white">
        <PinnedTasks controller={pinnedTasks} onToggleTimer={toggleTimer} onToggleStatus={handlePinnedStatus} onResetTimer={resetTimer} />

        <section className="timetag-list-slot flex flex-col overflow-hidden" aria-label="Task list" tabIndex={-1}>
          <div className="timetag-date-row">
            <span className="timetag-today">Today</span>
          </div>
          {/* List Controls + Composer area */}
          <div className="p-4 space-y-3 bg-white border-b border-gray-200">
            {/* Add Task Input (Composer) */}
            <AddTaskInput ref={addInputRef} />

            {/* Search + Tools Row */}
            <div className="flex gap-3 items-center">
              <div className="flex-1">
                <SearchInput ref={searchInputRef} />
              </div>
              <div className="flex items-center gap-2">
                <SortDropdown />
                <FilterDropdown />
                <BulkDropdown onDeleteSelected={handleDeleteSelected} />

                {/* AR Chip */}
                {state.filter.approachingRed.enabled && (
                  <Chip onRemove={disableApproachingRed} className="timetag-filter-chip">
                    AR {state.filter.approachingRed.windowMinutes}m
                  </Chip>
                )}
              </div>
            </div>
          </div>

          {/* Task List */}
          <TaskList onDeleteTask={handleDeleteTask} onTogglePin={pinnedTasks.togglePin} />
        </section>
      </main>

      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </div>
  );
}

