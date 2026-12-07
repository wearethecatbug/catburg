'use client';

import React from 'react';
import { CloseIcon } from '@/shared/icons';
import type { SelectedTimerActions } from '@/domain/timer.runtime';
import styles from './BulkActionsBar.module.css';

type SelectedStatus = 'active' | 'done' | 'archived' | 'all';

interface BulkActionsBarProps {
  selectedCount: number;
  selectedStatus: SelectedStatus;
  visibleCount: number;
  allVisibleSelected: boolean;
  onSelectVisible: () => void;
  onClearSelection: () => void;
  onPauseSelected: () => void;
  onPlaySelected: () => void;
  onResetSelected: () => void;
  selectedTimerActions: SelectedTimerActions;
  onMarkDone: () => void;
  onArchive: () => void;
  onReopenSelected: () => void;
  onRestoreSelected: () => void;
  onDeleteSelected: () => void;
  onExit: () => void;
  returnFocus: () => void;
}

export function BulkActionsBar({
  selectedCount,
  selectedStatus,
  visibleCount,
  allVisibleSelected,
  onSelectVisible,
  onClearSelection,
  onPauseSelected,
  onPlaySelected,
  onResetSelected,
  selectedTimerActions,
  onMarkDone,
  onArchive,
  onReopenSelected,
  onRestoreSelected,
  onDeleteSelected,
  onExit,
  returnFocus,
}: BulkActionsBarProps) {
  const hasSelection = selectedCount > 0;
  const isActive = selectedStatus === 'active';
  const isDone = selectedStatus === 'done';
  const isArchived = selectedStatus === 'archived';
  const restoreFocusAfter = (action: () => void) => () => {
    action();
    requestAnimationFrame(returnFocus);
  };
  const selectVisibleLabel = allVisibleSelected ? 'Clear selection' : 'Select visible';
  const selectVisibleAction = allVisibleSelected ? onClearSelection : onSelectVisible;
  const startHintId = 'timetag-bulk-start-selection-hint';
  const startIsBlockedBySelection = hasSelection && selectedTimerActions.playBlockedBySelection;
  const startIsDisabled = !hasSelection || (!startIsBlockedBySelection && !selectedTimerActions.canPlay);
  const handleStart = () => {
    if (!startIsBlockedBySelection) onPlaySelected();
  };

  return (
    <div className={styles.bar} role="group" aria-label="Selection actions">
      <span className={styles.count} aria-live="polite">{selectedCount} selected</span>
      <button type="button" className={styles.action} onClick={selectVisibleAction} disabled={!allVisibleSelected && visibleCount === 0}>{selectVisibleLabel}</button>
      {hasSelection && !allVisibleSelected && (
        <button type="button" className={styles.action} onClick={restoreFocusAfter(onClearSelection)} aria-label="Clear selection" title="Clear selection">Clear</button>
      )}
      {isActive && <>
        <span className={styles.startControl}>
          <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={handleStart} disabled={startIsDisabled} aria-disabled={startIsBlockedBySelection || undefined} aria-describedby={startIsBlockedBySelection ? startHintId : undefined}>Start</button>
          {startIsBlockedBySelection && <span id={startHintId} className={styles.startHint} role="tooltip" lang="ru">Чтобы запустить таймер, оставьте выбранной одну задачу</span>}
        </span>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={onPauseSelected} disabled={!hasSelection || !selectedTimerActions.canPause}>Pause</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={onResetSelected} disabled={!hasSelection || !selectedTimerActions.canReset}>Reset</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onMarkDone)} disabled={!hasSelection}>Complete</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>Archive</button>
      </>}
      {isDone && <>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onReopenSelected)} disabled={!hasSelection}>Reopen</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>Archive</button>
      </>}
      {isArchived && <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onRestoreSelected)} disabled={!hasSelection}>Restore</button>}
      <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onDeleteSelected)} disabled={!hasSelection}>Delete</button>
      <button type="button" className={styles.exit} onClick={restoreFocusAfter(onExit)} aria-label="Exit selection">
        <CloseIcon aria-hidden />
      </button>
    </div>
  );
}
