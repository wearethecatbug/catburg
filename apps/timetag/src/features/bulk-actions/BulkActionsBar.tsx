'use client';

import React from 'react';
import type { SelectedTimerActions } from '@/domain/timer.runtime';
import styles from './BulkActionsBar.module.css';
import { useTranslation } from 'react-i18next';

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
  const { t } = useTranslation();
  const hasSelection = selectedCount > 0;
  const isActive = selectedStatus === 'active';
  const isDone = selectedStatus === 'done';
  const isArchived = selectedStatus === 'archived';
  const restoreFocusAfter = (action: () => void) => () => {
    action();
    requestAnimationFrame(returnFocus);
  };
  const selectVisibleLabel = t('plannerText.selectVisible');
  const selectVisibleAction = allVisibleSelected ? onClearSelection : onSelectVisible;
  const startHintId = 'timetag-bulk-start-selection-hint';
  const startIsBlockedBySelection = hasSelection && selectedTimerActions.playBlockedBySelection;
  const startIsDisabled = !hasSelection || (!startIsBlockedBySelection && !selectedTimerActions.canPlay);
  const handleStart = () => {
    if (!startIsBlockedBySelection) onPlaySelected();
  };

  return (
    <div className={styles.bar} role="group" aria-label={t('plannerText.selectionActions')}>
      <div className={styles.statusRow}>
        <span className={styles.count} aria-live="polite">{t('plannerText.selectedCount', { count: selectedCount })}</span>
        <button
          type="button"
          className={styles.selectVisible}
          onClick={selectVisibleAction}
          disabled={visibleCount === 0}
          aria-pressed={allVisibleSelected}
        >
          <span className={styles.selectMark} data-state={allVisibleSelected ? 'checked' : hasSelection ? 'mixed' : 'empty'} aria-hidden />
          {selectVisibleLabel}
        </button>
        <div className={styles.quietActions}>
          <button type="button" className={styles.quietAction} onClick={restoreFocusAfter(onClearSelection)} disabled={!hasSelection}>{t('plannerText.clearSelection')}</button>
          <button type="button" className={styles.exit} onClick={restoreFocusAfter(onExit)}>{t('plannerText.exitSelection')}</button>
        </div>
      </div>
      <div className={styles.commandRow}>
      {isActive && <>
        <span className={styles.startControl}>
          <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={handleStart} disabled={startIsDisabled} aria-disabled={startIsBlockedBySelection || undefined} aria-describedby={startIsBlockedBySelection ? startHintId : undefined}>{t('plannerText.start')}</button>
          {startIsBlockedBySelection && <span id={startHintId} className={styles.startHint} role="tooltip">{t('plannerText.startSelectionHint')}</span>}
        </span>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={onPauseSelected} disabled={!hasSelection || !selectedTimerActions.canPause}>{t('plannerText.pause')}</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={onResetSelected} disabled={!hasSelection || !selectedTimerActions.canReset}>{t('plannerText.reset')}</button>
        <button type="button" className={`${styles.action} ${styles.mutation} ${styles.complete}`} onClick={restoreFocusAfter(onMarkDone)} disabled={!hasSelection}>{t('plannerText.complete')}</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>{t('plannerText.archive')}</button>
      </>}
      {isDone && <>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onReopenSelected)} disabled={!hasSelection}>{t('plannerText.reopenTask')}</button>
        <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>{t('plannerText.archive')}</button>
      </>}
      {isArchived && <button type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onRestoreSelected)} disabled={!hasSelection}>{t('plannerText.unarchiveTask')}</button>}
      <button type="button" className={`${styles.action} ${styles.mutation} ${styles.delete}`} onClick={restoreFocusAfter(onDeleteSelected)} disabled={!hasSelection}>{t('plannerText.delete')}</button>
      </div>
    </div>
  );
}
