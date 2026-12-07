'use client';

import React, { useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react';
import { Header } from '@/widgets/header';
import {
  WorkspaceSwitch,
  StatusFilters,
  SearchInput,
  SortDropdown,
  FilterDropdown,
  InlineFilterPanel,
  BulkActionsBar,
  AddTaskInput,
} from '@/features';
import { TaskList } from '@/widgets';
import { useToast, Chip } from '@/shared/ui';
import { ToastContainer } from '@/shared/ui/Toast';
import { useKeyboardShortcuts } from '@/shared/hooks';
import { useTasks } from '@/store';
import { useThemePreference } from '@/features/theme';
import { PinnedTasks, type PinChange, type PinnedTaskController, usePinnedTasks } from '@/widgets/pinned-tasks';
import { ListChecksIcon, PanelTopIcon } from '@/shared/icons';

/**
 * Screen assembler for the planner header, navigation, workspace, and feedback.
 */
export function TaskListWidget() {
  const {
    deleteTask,
    deleteSelected,
    hasSelection,
    clearSelection,
    selectAll,
    pauseSelected,
    playSelected,
    resetSelected,
    setTimerRuntime,
    selectedTimerActions,
    filteredTasks,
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
    transitionTasks,
    viewTaskById,
    viewTaskGroup,
    getSelectedVisibleTaskIds,
  } = useTasks();
  const [isExplicitlySelecting, setIsExplicitlySelecting] = useState(false);
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const isSelecting = isExplicitlySelecting || hasSelection;
  const { toasts, showToast, removeToast } = useToast();
  const {
    appearance,
    defaultDurationMin,
    autoStartNewTasks,
    timerModePreferences,
    timerPresetSettings,
    density,
    nightShiftLampOn,
    theme,
    selectAppearance,
    selectDefaultDuration,
    selectAutoStartNewTasks,
    selectTimerModePreferences,
    selectTimerPresetSettings,
    selectDensity,
    selectNightShiftLamp,
  } = useThemePreference();

  const addInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const selectModeButtonRef = useRef<HTMLButtonElement>(null);
  const pinnedToggleRef = useRef<HTMLButtonElement>(null);
  const listResultRef = useRef<HTMLDivElement>(null);
  const pinnedControllerRef = useRef<PinnedTaskController | null>(null);
  const pendingDoneCancellerRef = useRef<(ids: string[]) => void>(() => {});
  const delayedDoneToastTimersRef = useRef(new Map<string, number>());
  const shellRef = useRef<HTMLDivElement>(null);
  const registerPendingDoneCancellation = useCallback((cancel: (ids: string[]) => void) => {
    pendingDoneCancellerRef.current = cancel;
  }, []);
  const cancelDelayedDoneToasts = useCallback((ids: string[]) => {
    ids.forEach((id) => {
      const timer = delayedDoneToastTimersRef.current.get(id);
      if (timer === undefined) return;
      window.clearTimeout(timer);
      delayedDoneToastTimersRef.current.delete(id);
    });
  }, []);
  const contentRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const lifecycleAnchorRef = useRef<{ scrollTop: number; resultsContentTop: number } | null>(null);
  const reserveRef = useRef(0);
  const expectedScrollTopRef = useRef<number | null>(null);

  const setCompactAnchorReserve = useCallback((reserve: number) => {
    const nextReserve = Math.max(0, reserve);
    reserveRef.current = nextReserve;
    workspaceRef.current?.style.setProperty('--tt-compact-anchor-reserve', `${nextReserve}px`);
  }, []);

  const getCompactNaturalMaximum = useCallback(() => {
    const content = contentRef.current;
    const workspace = workspaceRef.current;
    if (!content || !workspace) return 0;

    const workspaceBottom = workspace.getBoundingClientRect().bottom
      - content.getBoundingClientRect().top
      + content.scrollTop
      - reserveRef.current;

    // Keep this signed. scrollHeight bottoms out at clientHeight, which would
    // hide unused viewport space and under-allocate the temporary reserve.
    return workspaceBottom - content.clientHeight;
  }, []);

  const clearCompactAnchor = useCallback(() => {
    lifecycleAnchorRef.current = null;
    expectedScrollTopRef.current = null;
    setCompactAnchorReserve(0);
  }, [setCompactAnchorReserve]);

  const releaseCompactReserveIfNatural = useCallback(() => {
    const content = contentRef.current;
    if (!content || reserveRef.current <= 0.01) return;

    const naturalMaximum = Math.max(0, getCompactNaturalMaximum());
    if (content.scrollTop <= naturalMaximum + 0.5) {
      setCompactAnchorReserve(0);
    }
  }, [getCompactNaturalMaximum, setCompactAnchorReserve]);

  const getStackedResultsContentTop = useCallback(() => {
    const content = contentRef.current;
    const results = workspaceRef.current?.querySelector<HTMLElement>('.timetag-task-results');
    const workArea = results?.parentElement;
    if (!content || !results || !workArea || getComputedStyle(workArea).display === 'grid')
      return null;

    return results.getBoundingClientRect().top
      - content.getBoundingClientRect().top
      + content.scrollTop;
  }, []);

  const captureCompactAnchor = useCallback(() => {
    const content = contentRef.current;
    const resultsContentTop = getStackedResultsContentTop();
    if (!content || resultsContentTop === null) {
      clearCompactAnchor();
      return;
    }
    // At the viewport edge the browser's natural behavior keeps the top in
    // place. Do not turn a Pinned panel growing during Undo into a scroll.
    if (content.scrollTop <= 0.5) {
      clearCompactAnchor();
      return;
    }
    lifecycleAnchorRef.current = {
      scrollTop: content.scrollTop,
      resultsContentTop,
    };
  }, [clearCompactAnchor, getStackedResultsContentTop]);

  useLayoutEffect(() => {
    const anchor = lifecycleAnchorRef.current;
    const content = contentRef.current;
    if (!content) return;
    if (!anchor) {
      releaseCompactReserveIfNatural();
      return;
    }
    const resultsContentTop = getStackedResultsContentTop();
    if (resultsContentTop === null) {
      clearCompactAnchor();
      return;
    }

    const resultsContentDelta = resultsContentTop - anchor.resultsContentTop;
    if (Math.abs(resultsContentDelta) <= 0.01 && reserveRef.current <= 0.01) {
      lifecycleAnchorRef.current = null;
      return;
    }
    const targetScrollTop = Math.max(0, anchor.scrollTop + resultsContentDelta);
    const requiredReserve = targetScrollTop <= 0.01
      ? 0
      : Math.max(0, targetScrollTop - getCompactNaturalMaximum());
    if (Math.abs(reserveRef.current - requiredReserve) > 0.01) {
      setCompactAnchorReserve(requiredReserve);
    }

    const reconciledMaximum = Math.max(0, content.scrollHeight - content.clientHeight);
    const appliedScrollTop = Math.min(targetScrollTop, reconciledMaximum);
    if (Math.abs(content.scrollTop - appliedScrollTop) > 0.01) {
      expectedScrollTopRef.current = appliedScrollTop;
      content.scrollTop = appliedScrollTop;
    }

    lifecycleAnchorRef.current = null;
  }, [clearCompactAnchor, getCompactNaturalMaximum, getStackedResultsContentTop, releaseCompactReserveIfNatural, state, setCompactAnchorReserve]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const releaseForUserScroll = () => {
      const expectedScrollTop = expectedScrollTopRef.current;
      if (expectedScrollTop !== null && Math.abs(content.scrollTop - expectedScrollTop) <= 0.5) {
        expectedScrollTopRef.current = null;
        return;
      }
      expectedScrollTopRef.current = null;
      lifecycleAnchorRef.current = null;
      // Keep the remaining reserve only while removing it would clamp an
      // intentional scroll. It is released as soon as the user returns to
      // the natural scroll range.
      releaseCompactReserveIfNatural();
    };
    const releaseForResize = () => clearCompactAnchor();
    content.addEventListener('scroll', releaseForUserScroll, { passive: true });
    window.addEventListener('resize', releaseForResize);
    window.visualViewport?.addEventListener('resize', releaseForResize);
    return () => {
      content.removeEventListener('scroll', releaseForUserScroll);
      window.removeEventListener('resize', releaseForResize);
      window.visualViewport?.removeEventListener('resize', releaseForResize);
    };
  }, [clearCompactAnchor, releaseCompactReserveIfNatural]);

  useEffect(() => {
    const syncUsableViewport = () => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      shellRef.current?.style.setProperty('--tt-usable-viewport-height', `${Math.round(height)}px`);
    };
    const viewport = window.visualViewport;
    // Mobile keyboards may only resize visualViewport, so reserve the receipt rail inside it.
    syncUsableViewport();
    viewport?.addEventListener('resize', syncUsableViewport);
    viewport?.addEventListener('scroll', syncUsableViewport);
    window.addEventListener('resize', syncUsableViewport);
    return () => {
      viewport?.removeEventListener('resize', syncUsableViewport);
      viewport?.removeEventListener('scroll', syncUsableViewport);
      window.removeEventListener('resize', syncUsableViewport);
    };
  }, []);
  useEffect(() => () => {
    delayedDoneToastTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    delayedDoneToastTimersRef.current.clear();
  }, []);

  const reportLifecycle = useCallback((
    ids: string[],
    status: 'active' | 'done' | 'archived',
    viewCompletedGroup = false,
    toastDelayMs = 0,
  ) => {
    pendingDoneCancellerRef.current(ids);
    cancelDelayedDoneToasts(ids);
    captureCompactAnchor();
    const restorePinned = pinnedControllerRef.current?.captureLifecycle(ids);
    const receipt = transitionTasks(ids, status);
    if (!receipt) {
      clearCompactAnchor();
      return false;
    }
    const undoLifecycle = () => {
      captureCompactAnchor();
      const restoredIds = receipt.undo();
      if (restoredIds.length === 0) {
        clearCompactAnchor();
        return;
      }
      restorePinned?.(restoredIds);
    };
    const subject = receipt.targets.length === 1 ? `“${receipt.targets[0].title}”` : `${receipt.targets.length} tasks`;
    const actions = status === 'done' && (viewCompletedGroup || receipt.targets.length === 1)
      ? [{
        label: 'View Done',
        emphasis: 'quiet' as const,
        onClick: () => {
          if (viewCompletedGroup) viewTaskGroup(receipt.targets.map((target) => target.id), 'done');
          else viewTaskById(receipt.targets[0].id, 'done');
          requestAnimationFrame(() => {
            const list = listResultRef.current;
            if (!list) return;
            const content = contentRef.current;
            if (viewCompletedGroup && content) {
              const listTop = list.getBoundingClientRect().top
                - content.getBoundingClientRect().top
                + content.scrollTop;
              content.scrollTo({ top: Math.max(0, listTop), behavior: 'auto' });
            } else {
              list.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
            list.focus({ preventScroll: true });
          });
        },
        dismiss: false,
        isAvailable: viewCompletedGroup
          ? undefined
          : () => getTaskById(receipt.targets[0].id)?.status === 'done',
        unavailableMessage: 'Task is no longer in Done.',
      }, {
        label: 'Undo',
        emphasis: 'primary' as const,
        onClick: undoLifecycle,
        isAvailable: receipt.isAvailable,
      }]
      : [{
        label: 'Undo',
        emphasis: 'primary' as const,
        onClick: undoLifecycle,
        isAvailable: receipt.isAvailable,
      }];
    const showReceipt = () => {
      showToast(`${subject} moved to ${status === 'done' ? 'Done' : status === 'archived' ? 'Archived' : 'Active'}`, actions);
    };
    if (toastDelayMs > 0) {
      const timer = window.setTimeout(() => {
        receipt.targets.forEach((target) => delayedDoneToastTimersRef.current.delete(target.id));
        showReceipt();
      }, toastDelayMs);
      receipt.targets.forEach((target) => {
        delayedDoneToastTimersRef.current.set(target.id, timer);
      });
    } else {
      showReceipt();
    }
    return true;
  }, [cancelDelayedDoneToasts, captureCompactAnchor, clearCompactAnchor, getTaskById, showToast, transitionTasks, viewTaskById, viewTaskGroup]);
  const completeRow = useCallback((id: string, exitDelayMs: number) => (
    reportLifecycle([id], 'done', false, exitDelayMs)
  ), [reportLifecycle]);
  const handlePinnedStatus = useCallback((id: string) => {
    const task = state.tasks.find((current) => current.id === id);
    if (task) reportLifecycle([id], task.status === 'active' ? 'done' : 'active');
  }, [reportLifecycle, state.tasks]);
  const handlePinChange = useCallback((change: PinChange) => {
    showToast(change.pinned ? 'Task pinned' : 'Task unpinned', { label: 'Undo', emphasis: 'primary', onClick: change.undo, isAvailable: change.isUndoAvailable, unavailableMessage: 'Task changed. Undo is no longer available.' });
  }, [showToast]);
  const pinnedTasks = usePinnedTasks(state.tasks, state.undoGeneration, setPinned, getTaskById, handlePinChange);
  pinnedControllerRef.current = pinnedTasks;
  const hasExpandedPinnedTasks = !pinnedTasks.collapsed && pinnedTasks.pinnedTasks.length > 0;
  const togglePinnedPanel = useCallback(() => {
    clearCompactAnchor();
    pinnedTasks.toggleCollapsed();
  }, [clearCompactAnchor, pinnedTasks]);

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
      pendingDoneCancellerRef.current([id]);
      const restorePinned = pinnedControllerRef.current?.captureLifecycle([id]);
      const title = getTaskById(id)?.title;
      const undo = deleteTask(id);
      if (undo) {
        if (!getTaskById(id)) cancelDelayedDoneToasts([id]);
        showToast(title ? `“${title}” deleted` : 'Task deleted', {
          label: 'Undo',
          emphasis: 'primary',
          onClick: () => { if (undo.undo()) restorePinned?.([id]); },
          isAvailable: undo.isAvailable,
          unavailableMessage: 'Task deleted. Undo unavailable after saved tasks changed.',
        });
      }
    },
    [cancelDelayedDoneToasts, deleteTask, getTaskById, showToast],
  );

  const handleDeleteSelected = useCallback(() => {
    if (!hasSelection) return;
    const ids = getSelectedVisibleTaskIds();
    pendingDoneCancellerRef.current(ids);
    const restorePinned = pinnedControllerRef.current?.captureLifecycle(ids);
    const undo = deleteSelected();
    setIsExplicitlySelecting(false);
    if (undo) {
      cancelDelayedDoneToasts(ids.filter((id) => !getTaskById(id)));
      showToast('Tasks deleted', {
        label: 'Undo',
        emphasis: 'primary',
        onClick: () => { if (undo.undo()) restorePinned?.(ids); },
        isAvailable: undo.isAvailable,
        unavailableMessage: 'Tasks deleted. Undo unavailable after saved tasks changed.',
      });
    }
  }, [cancelDelayedDoneToasts, deleteSelected, getSelectedVisibleTaskIds, getTaskById, hasSelection, showToast]);
  const selectedStatus = state.filter.status;
  const handleBulkDone = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('active'), 'done', true);
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const handleBulkArchive = useCallback(() => {
    if (selectedStatus !== 'active' && selectedStatus !== 'done') return;
    reportLifecycle(getSelectedVisibleTaskIds(selectedStatus), 'archived');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle, selectedStatus]);
  const handleBulkReopen = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('done'), 'active');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const handleBulkRestore = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('archived'), 'active');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const toggleSelectMode = useCallback(() => {
    if (isSelecting) {
      clearSelection();
      setIsExplicitlySelecting(false);
      return;
    }
    setIsExplicitlySelecting(true);
  }, [clearSelection, isSelecting]);
  const returnSelectFocus = useCallback(() => {
    selectModeButtonRef.current?.focus({ preventScroll: true });
  }, []);
  const visibleCount = Math.min(filteredTasks.length, state.visibleTaskCount ?? 10);
  const allVisibleSelected = visibleCount > 0 && state.selectedIds.size === visibleCount;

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
    <div ref={shellRef} className="timetag-shell flex flex-col h-screen bg-gray-100" data-theme={theme} data-density={density}>
      <Header
        appearance={appearance}
        defaultDurationMin={defaultDurationMin}
        autoStartNewTasks={autoStartNewTasks}
        timerModePreferences={timerModePreferences}
        timerPresetSettings={timerPresetSettings}
        timerRuntime={state.timerRuntime}
        density={density}
        nightShiftLampOn={nightShiftLampOn}
        theme={theme}
        onAppearanceChange={selectAppearance}
        onDefaultDurationChange={selectDefaultDuration}
        onAutoStartNewTasksChange={selectAutoStartNewTasks}
        onTimerModePreferencesChange={selectTimerModePreferences}
        onTimerPresetSettingsChange={selectTimerPresetSettings}
        onTimerRuntimeChange={setTimerRuntime}
        onDensityChange={selectDensity}
        onNightShiftLampChange={selectNightShiftLamp}
      >
        <nav className="timetag-navigation-shell" aria-label="Task navigation">
          <section className="timetag-navigation-workspaces" aria-label="Workspaces">
            <WorkspaceSwitch />
          </section>
          <section className="timetag-navigation-statuses" aria-label="Task status">
            <StatusFilters />
          </section>
        </nav>
      </Header>
      <div ref={contentRef} className="timetag-content">
        {persistence.kind !== 'ready' && (
          <section className="timetag-persistence mx-auto mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950" role="status" aria-live="polite">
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

        <main ref={workspaceRef} className="timetag-workspace bg-white">
        <section className="timetag-list-slot" aria-label="Task list" tabIndex={-1}>
          <h2 className="sr-only">Your tasks</h2>
          {/* List Controls + Composer area */}
          <div className={`timetag-list-controls py-4 space-y-3 bg-white border-b border-gray-200${hasExpandedPinnedTasks ? ' timetag-list-controls--list-track' : ''}`}>
            {/* Add Task Input (Composer) */}
            <div className="timetag-composer-slot">
              <AddTaskInput ref={addInputRef} defaultDurationMin={defaultDurationMin} autoStartNewTasks={autoStartNewTasks} timerModePreferences={timerModePreferences} timerPresetSettings={timerPresetSettings} />
            </div>

            {/* Search + Tools Row */}
            <div className="timetag-task-toolbar">
              <div className="timetag-task-toolbar-search">
                <SearchInput ref={searchInputRef} />
              </div>
              <div className="timetag-task-toolbar-actions">
                <SortDropdown />
                <FilterDropdown
                  isOpen={isFilterOpen}
                  onToggle={() => setIsFilterOpen((open) => !open)}
                  onClose={() => setIsFilterOpen(false)}
                  triggerRef={filterTriggerRef}
                />
                <button
                  ref={selectModeButtonRef}
                  type="button"
                  onClick={toggleSelectMode}
                  aria-pressed={isSelecting}
                  className="timetag-task-toolbar-control timetag-task-select"
                >
                  <ListChecksIcon size="sm" aria-hidden />
                  Select
                </button>
                <div className="timetag-pinned-toggle-wrap">
                  <button
                    ref={pinnedToggleRef}
                    type="button"
                    className="timetag-pinned-toggle"
                    aria-expanded={!pinnedTasks.collapsed}
                    aria-controls="timetag-pinned-panel"
                    aria-describedby="timetag-pinned-toggle-tip"
                    onClick={togglePinnedPanel}
                  >
                    <PanelTopIcon size="xs" aria-hidden />
                    <span>Pinned · {pinnedTasks.pinnedTasks.length}</span>
                  </button>
                  <span id="timetag-pinned-toggle-tip" className="timetag-pinned-toggle-tip" role="tooltip" lang="en">
                    Show or hide pinned tasks
                  </span>
                </div>

                {/* AR Chip */}
                {state.filter.approachingRed.enabled && (
                  <Chip onRemove={disableApproachingRed} className="timetag-filter-chip">
                    AR {state.filter.approachingRed.windowMinutes}m
                  </Chip>
                )}
              </div>
            </div>
            <InlineFilterPanel
              isOpen={isFilterOpen}
              onClose={() => setIsFilterOpen(false)}
              triggerRef={filterTriggerRef}
            />
            {isSelecting && (
              <BulkActionsBar
                selectedCount={state.selectedIds.size}
                selectedStatus={selectedStatus}
                visibleCount={visibleCount}
                allVisibleSelected={allVisibleSelected}
                onSelectVisible={selectAll}
                onClearSelection={clearSelection}
                onPauseSelected={pauseSelected}
                onPlaySelected={playSelected}
                onResetSelected={resetSelected}
                selectedTimerActions={selectedTimerActions}
                onMarkDone={handleBulkDone}
                onArchive={handleBulkArchive}
                onReopenSelected={handleBulkReopen}
                onRestoreSelected={handleBulkRestore}
                onDeleteSelected={handleDeleteSelected}
                onExit={toggleSelectMode}
                returnFocus={returnSelectFocus}
              />
            )}
          </div>

          <div className={`timetag-task-work-area${hasExpandedPinnedTasks ? ' timetag-task-work-area--rail' : ''}`}>
            <PinnedTasks
              controller={pinnedTasks}
              onBeforeLayoutChange={clearCompactAnchor}
              onToggleTimer={toggleTimer}
              onToggleStatus={handlePinnedStatus}
              onResetTimer={resetTimer}
              pinnedToggleRef={pinnedToggleRef}
            />

            {/* Task List */}
            <div className="timetag-task-results">
              <TaskList
                resultRef={listResultRef}
                onDeleteTask={handleDeleteTask}
                onTogglePin={pinnedTasks.togglePin}
                onTransition={reportLifecycle}
                onMarkDone={completeRow}
                onRegisterPendingDoneCancellation={registerPendingDoneCancellation}
                isSelecting={isSelecting}
              />
            </div>
          </div>
        </section>
        </main>
      </div>

      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </div>
  );
}

