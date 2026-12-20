'use client';

import React from 'react';
import type { SelectedTimerActions } from '@/domain/timer.runtime';
import { CloseIcon } from '@/shared';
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
  compact?: boolean;
  exitRef?: React.Ref<HTMLButtonElement>;
  barRef?: React.Ref<HTMLDivElement>;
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
  compact = false,
  exitRef,
  barRef,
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
  const selectVisibleState: boolean | 'mixed' = allVisibleSelected ? true : hasSelection ? 'mixed' : false;
  const selectVisibleAction = allVisibleSelected ? onClearSelection : onSelectVisible;
  const startHintId = 'timetag-bulk-start-selection-hint';
  const startIsBlockedBySelection = hasSelection && selectedTimerActions.playBlockedBySelection;
  const startIsDisabled = !hasSelection || (!startIsBlockedBySelection && !selectedTimerActions.canPlay);
  const handleStart = () => {
    if (!startIsBlockedBySelection) onPlaySelected();
  };

  return (
    <div ref={barRef} className={compact ? `${styles.bar} ${styles.compact}` : styles.bar} role="group" aria-label={t('plannerText.selectionActions')}>
      <div className={styles.statusRow}>
        <span className={styles.count} aria-live="polite">{t('plannerText.selectedCountOfVisible', { selected: selectedCount, visible: visibleCount })}</span>
        <button
          type="button"
          data-bulk-action="select-visible"
          className={styles.selectVisible}
          onClick={selectVisibleAction}
          disabled={visibleCount === 0}
          aria-pressed={selectVisibleState}
          aria-label={selectVisibleLabel}
        >
          <span className={styles.selectMark} data-state={allVisibleSelected ? 'checked' : hasSelection ? 'mixed' : 'empty'} aria-hidden />
          {t('plannerText.selectVisibleShort')}
        </button>
      </div>
      <div className={styles.quietActions}>
        <button data-bulk-action="clear" type="button" className={styles.quietAction} onClick={restoreFocusAfter(onClearSelection)} disabled={!hasSelection} aria-label={t('plannerText.clearSelection')}>{t('plannerText.clearSelectionShort')}</button>
        <button data-bulk-action="exit" ref={exitRef} type="button" className={styles.exit} onClick={restoreFocusAfter(onExit)}><CloseIcon size="xs" aria-hidden />{t('plannerText.exitSelection')}</button>
      </div>
      <div className={styles.commandRow}>
      {isActive && <>
        <div className={`${styles.commandGroup} ${styles.timerCommands}`}>
          <span className={styles.startControl}>
            <button data-bulk-action="start" type="button" className={`${styles.action} ${styles.mutation}`} onClick={handleStart} disabled={startIsDisabled} aria-disabled={startIsBlockedBySelection || undefined} aria-describedby={startIsBlockedBySelection ? startHintId : undefined}>{t('plannerText.start')}</button>
            {startIsBlockedBySelection && <span id={startHintId} className={styles.startHint} role="tooltip">{t('plannerText.startSelectionHint')}</span>}
          </span>
          <button data-bulk-action="pause" type="button" className={`${styles.action} ${styles.mutation}`} onClick={onPauseSelected} disabled={!hasSelection || !selectedTimerActions.canPause}>{t('plannerText.pause')}</button>
          <button data-bulk-action="reset" type="button" className={`${styles.action} ${styles.mutation}`} onClick={onResetSelected} disabled={!hasSelection || !selectedTimerActions.canReset}>{t('plannerText.reset')}</button>
        </div>
        <div className={`${styles.commandGroup} ${styles.lifecycleCommands}`}>
          <button data-bulk-action="complete" type="button" className={`${styles.action} ${styles.mutation} ${styles.complete}`} onClick={restoreFocusAfter(onMarkDone)} disabled={!hasSelection} aria-label={t('plannerText.complete')}>{t('plannerText.completeShort')}</button>
          <button data-bulk-action="archive" type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>{t('plannerText.archive')}</button>
          <button data-bulk-action="delete" type="button" className={`${styles.action} ${styles.mutation} ${styles.delete}`} onClick={restoreFocusAfter(onDeleteSelected)} disabled={!hasSelection}>{t('plannerText.delete')}</button>
        </div>
      </>}
      {isDone && <>
        <div className={styles.commandGroup}>
          <button data-bulk-action="reopen" type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onReopenSelected)} disabled={!hasSelection}>{t('plannerText.reopenTask')}</button>
          <button data-bulk-action="archive" type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onArchive)} disabled={!hasSelection}>{t('plannerText.archive')}</button>
          <button data-bulk-action="delete" type="button" className={`${styles.action} ${styles.mutation} ${styles.delete}`} onClick={restoreFocusAfter(onDeleteSelected)} disabled={!hasSelection}>{t('plannerText.delete')}</button>
        </div>
      </>}
      {isArchived && <div className={styles.commandGroup}>
        <button data-bulk-action="restore" type="button" className={`${styles.action} ${styles.mutation}`} onClick={restoreFocusAfter(onRestoreSelected)} disabled={!hasSelection}>{t('plannerText.unarchiveTask')}</button>
        <button data-bulk-action="delete" type="button" className={`${styles.action} ${styles.mutation} ${styles.delete}`} onClick={restoreFocusAfter(onDeleteSelected)} disabled={!hasSelection}>{t('plannerText.delete')}</button>
      </div>}
      </div>
    </div>
  );
}
