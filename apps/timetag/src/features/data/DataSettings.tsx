'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { createPortal } from 'react-dom';
import { useTasks } from '@/store';
import {
  captureRestoreExpectation,
  createPortableBackup,
  PLANNER_BACKUP_STORAGE_KEYS,
  replacePortableBackup,
  validatePortableBackup,
  type BackupSummary,
  type PortableBackup,
  type RestoreExpectation,
} from './portable-backup';
import { arePlannerValuesCurrent } from './planner-storage';
import {
  capturePreferenceResetExpectation,
  resetPlannerPreferences,
  type PreferenceResetExpectation,
} from './reset-preferences';
import {
  captureLocalDeletionConfirmation,
  deleteLocalPlannerData,
  recoverPendingLocalDeletion,
} from './delete-local-data';
import styles from './DataSettings.module.css';
import { dataFeedbackFor, type DataFeedbackKey } from './dataFeedbackResources';

type Candidate = {
  backup: PortableBackup;
  expectation: RestoreExpectation;
  summary: BackupSummary;
  sourceSchemaVersion: 1 | 2;
};

type LocalDeletionConfirmation = Awaited<ReturnType<typeof captureLocalDeletionConfirmation>>;
type ExportFeedback = {
  feedback: (message: DisplayMessage | null) => void;
  error: (message: DisplayMessage | null) => void;
};
type DisplayMessage = { key: DataFeedbackKey } | { taskCounts: BackupSummary['tasks'] };
type DataTab = 'backup' | 'sync';

const DATA_TABS: readonly DataTab[] = ['backup', 'sync'];

const LAST_EXPORT_STORAGE_KEY = 'timetag-data-last-exported-at';
function validationMessage(reason: string): DataFeedbackKey {
  if (reason === 'unsupported-version') return 'unsupportedVersion';
  return 'incompleteBackup';
}

function backupFilename(createdAt: string) {
  return `timetag-backup-${createdAt.replace(/[:.]/g, '-').replace(/Z$/, '')}.json`;
}

function summaryLabel(summary: BackupSummary, t: TFunction) {
  return t('settingsText.data.activeDoneArchived', summary.tasks);
}

function BackupSummaryView({ summary }: { summary: BackupSummary }) {
  const { t, i18n } = useTranslation();
  const text = (key: string, options?: Record<string, unknown>) => t(`settingsText.data.${key}`, options);
  const feedbackCopy = dataFeedbackFor(i18n.resolvedLanguage ?? i18n.language);
  return (
    <dl className={styles.summary} aria-label={text('backupContents')}>
      <div><dt>{text('tasks')}</dt><dd>{summaryLabel(summary, t)}</dd></div>
      <div><dt>{feedbackCopy.checklistItems}</dt><dd>{feedbackCopy.openCompleted.replace('{{open}}', String(summary.todos.open)).replace('{{completed}}', String(summary.todos.completed))}</dd></div>
      <div><dt>{text('workspaces')}</dt><dd>{summary.workspaces}</dd></div>
      <div><dt>{text('reminders')}</dt><dd>{text('linkedStandalone', summary.reminders)}</dd></div>
      <div><dt>{text('timerPresets')}</dt><dd>{summary.presets === 1 ? text('savedConfiguration', { count: summary.presets }) : text('savedConfigurations', { count: summary.presets })}{summary.presets === 0 ? ` · ${text('defaultsApply')}` : ''}</dd></div>
      <div><dt>{text('plannerSettings')}</dt><dd>{summary.settings === 1 ? text('savedValue', { count: summary.settings }) : text('savedValues', { count: summary.settings })} · {text('defaultsWhereAbsent')}</dd></div>
      <div><dt>{text('localSounds')}</dt><dd>{summary.audio.assets === 1 ? text('registeredFile', { count: summary.audio.assets }) : text('registeredFiles', { count: summary.audio.assets })}, {summary.audio.assignments === 1 ? text('eventAssignment', { count: summary.audio.assignments }) : text('eventAssignments', { count: summary.audio.assignments })}</dd></div>
    </dl>
  );
}

/** Settings-only file handoff and confirmation around the atomic portable-backup core. */
export function DataSettings({ isOpen }: { isOpen: boolean }) {
  const { t, i18n } = useTranslation();
  const text = (key: string, options?: Record<string, unknown>) => t(`settingsText.data.${key}`, options);
  const feedbackCopy = dataFeedbackFor(i18n.resolvedLanguage ?? i18n.language);
  const copyMessage = (key: DataFeedbackKey): DisplayMessage => ({ key });
  const renderMessage = (message: DisplayMessage | null) => message
    ? ('key' in message ? feedbackCopy[message.key] : t('settingsText.data.activeDoneArchived', message.taskCounts))
    : '';
  const { persistence, isTaskPersistenceCurrent, remoteProjectionAccountId } = useTasks();
  const hasAccountProjection = remoteProjectionAccountId !== null;
  const [activeTab, setActiveTab] = useState<DataTab>('backup');
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreButtonRef = useRef<HTMLButtonElement>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);
  const resetCancelRef = useRef<HTMLButtonElement>(null);
  const resetConfirmRef = useRef<HTMLButtonElement>(null);
  const resetDialogRef = useRef<HTMLDialogElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const deleteDownloadRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteConfirmRef = useRef<HTMLButtonElement>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const openRef = useRef(isOpen);
  const interactionGenerationRef = useRef(0);
  const selectionSequenceRef = useRef(0);
  const isReadingRef = useRef(false);
  const isExportingRef = useRef(false);
  const isReplacingRef = useRef(false);
  const isResettingRef = useRef(false);
  const isDeletingRef = useRef(false);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [isReviewing, setReviewing] = useState(false);
  const [isReading, setReading] = useState(false);
  const [isExporting, setExporting] = useState(false);
  const [isReplacing, setReplacing] = useState(false);
  const [resetExpectation, setResetExpectation] = useState<PreferenceResetExpectation | null>(null);
  const [isResetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<DisplayMessage | null>(null);
  const [deletionConfirmation, setDeletionConfirmation] = useState<LocalDeletionConfirmation | null>(null);
  const [isCapturingDeletion, setCapturingDeletion] = useState(false);
  const [isDeleting, setDeleting] = useState(false);
  const [deletionCleanupPending, setDeletionCleanupPending] = useState(false);
  const [deletionFeedback, setDeletionFeedback] = useState<DisplayMessage | null>(null);
  const [deletionError, setDeletionError] = useState<DisplayMessage | null>(null);
  const [lastExportedAt, setLastExportedAt] = useState<Date | null>(null);
  const [feedback, setFeedback] = useState<DisplayMessage | null>(null);
  const [error, setError] = useState<DisplayMessage | null>(null);

  const returnToRestoreEntry = (interactionGeneration: number, focusedSource: Element | null, force = false) => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!openRef.current || interactionGeneration !== interactionGenerationRef.current) return;
      if (force || active === focusedSource || active === document.body) restoreButtonRef.current?.focus();
    });
  };

  const focusReviewHeading = (interactionGeneration: number, focusedSource: Element | null) => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (openRef.current && interactionGeneration === interactionGenerationRef.current && (active === focusedSource || active === document.body))
        reviewHeadingRef.current?.focus();
    });
  };

  const clearCandidate = () => {
    selectionSequenceRef.current += 1;
    setCandidate(null);
    setReviewing(false);
    setReading(false);
    if (inputRef.current) inputRef.current.value = '';
  };

  useEffect(() => {
    openRef.current = isOpen;
    interactionGenerationRef.current += 1;
    if (!isOpen) {
      selectionSequenceRef.current += 1;
      isReadingRef.current = false;
      setCandidate(null);
      setReviewing(false);
      setReading(false);
      setResetExpectation(null);
      setResetting(false);
      isResettingRef.current = false;
      setResetError(null);
      setDeletionConfirmation(null);
      setCapturingDeletion(false);
      setDeleting(false);
      setDeletionCleanupPending(false);
      isDeletingRef.current = false;
      setDeletionFeedback(null);
      setDeletionError(null);
      if (inputRef.current) inputRef.current.value = '';
      setError(null);
    }
  }, [isOpen]);

  useEffect(() => {
    const dialog = resetDialogRef.current;
    if (!dialog) return;
    if (resetExpectation && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => resetCancelRef.current?.focus());
    }
    if (!resetExpectation && dialog.open) dialog.close();
  }, [resetExpectation]);

  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (deletionConfirmation && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => deleteCancelRef.current?.focus());
    }
    if (!deletionConfirmation && dialog.open) dialog.close();
  }, [deletionConfirmation]);

  useEffect(() => {
    if (!isOpen) return;
    let current = true;
    void recoverPendingLocalDeletion().then((result) => {
      if (!current || !openRef.current) return;
      if (result.status === 'cleanup-pending') {
        setError(copyMessage('previousCleanupPending'));
      } else if (result.status === 'deleted') {
        setFeedback(copyMessage('previousCleanupCompleted'));
      } else if (result.status === 'aborted') {
        setError(copyMessage('previousDeletionAborted'));
      } else if (result.status !== 'not-pending') {
        setError(copyMessage('previousCleanupFailed'));
      }
    }).catch(() => {
      if (current && openRef.current)
        setError(copyMessage('previousCleanupCheckFailed'));
    });
    return () => { current = false; };
  }, [isOpen]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LAST_EXPORT_STORAGE_KEY);
      if (raw && !Number.isNaN(Date.parse(raw))) setLastExportedAt(new Date(raw));
    } catch {
      // The export itself stays available when this local display hint cannot persist.
    }
  }, []);

  const downloadCurrentBackup = async (reported?: ExportFeedback) => {
    if (isExportingRef.current || isReplacingRef.current || isReadingRef.current || isDeletingRef.current || !openRef.current) return;
    const report = reported ?? { feedback: setFeedback, error: setError };
    const exportTaskError = copyMessage('persistenceError');
    const exportPlannerError = copyMessage('plannerValuesError');
    const exportFailure = copyMessage('exportFailed');
    const exportSuccess = copyMessage('backupDownloadStarted');
    if (persistence.kind !== 'ready') {
      report.feedback(null);
      report.error(exportTaskError);
      return;
    }
    isExportingRef.current = true;
    setExporting(true);
    report.error(null);
    report.feedback(null);
    setResetError(null);
    let anchor: HTMLAnchorElement | null = null;
    let url: string | null = null;
    try {
      const { backup } = await createPortableBackup();
      if (!arePlannerValuesCurrent(PLANNER_BACKUP_STORAGE_KEYS)) {
        report.error(exportPlannerError);
        return;
      }
      if (!isTaskPersistenceCurrent()) {
        report.error(exportTaskError);
        return;
      }
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = backupFilename(backup.createdAt);
      anchor.style.display = 'none';
      document.body.append(anchor);
      anchor.click();
      const exportedAt = new Date(backup.createdAt);
      setLastExportedAt(exportedAt);
      try { window.localStorage.setItem(LAST_EXPORT_STORAGE_KEY, exportedAt.toISOString()); } catch { /* Display hint only. */ }
      report.feedback(exportSuccess);
    } catch {
      report.error(exportFailure);
    } finally {
      anchor?.remove();
      const objectUrl = url;
      if (objectUrl) window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
      isExportingRef.current = false;
      setExporting(false);
    }
  };

  const readCandidate = async (file: File | undefined) => {
    if (!file || !openRef.current || isExportingRef.current || isReplacingRef.current || isReadingRef.current) return;
    const sequence = ++selectionSequenceRef.current;
    isReadingRef.current = true;
    setCandidate(null);
    setReviewing(false);
    setError(null);
    setFeedback(null);
    setReading(true);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const validation = await validatePortableBackup(parsed);
      if (sequence !== selectionSequenceRef.current) return;
      if (!validation.ok) {
        setError(copyMessage(validationMessage(validation.reason)));
        return;
      }
      let expectation: RestoreExpectation;
      try {
        expectation = captureRestoreExpectation();
      } catch {
        setError(copyMessage('restoreCurrentReadFailed'));
        return;
      }
      setCandidate({ backup: validation.backup, expectation, summary: validation.summary, sourceSchemaVersion: validation.sourceSchemaVersion });
      setFeedback(copyMessage('backupValidated'));
    } catch {
      if (sequence === selectionSequenceRef.current) setError(copyMessage('backupReadFailed'));
    } finally {
      if (sequence === selectionSequenceRef.current) {
        isReadingRef.current = false;
        setReading(false);
      }
    }
  };

  const replaceCurrentData = async () => {
    if (!candidate || isReplacingRef.current || isExportingRef.current || isReadingRef.current || !openRef.current) return;
    const interactionGeneration = interactionGenerationRef.current;
    const focusedSource = document.activeElement;
    isReplacingRef.current = true;
    setReplacing(true);
    setError(null);
    setFeedback(null);
    try {
      const result = await replacePortableBackup(candidate.backup, candidate.expectation);
      if (result.ok) {
        clearCandidate();
        setFeedback({ taskCounts: result.summary.tasks });
        returnToRestoreEntry(interactionGeneration, focusedSource);
        return;
      }
      clearCandidate();
      setError(result.reason === 'conflict'
        ? copyMessage('restoreConflict')
        : copyMessage('restoreFailed'));
      returnToRestoreEntry(interactionGeneration, focusedSource);
    } catch {
      clearCandidate();
      setError(copyMessage('restoreFailed'));
      returnToRestoreEntry(interactionGeneration, focusedSource);
    } finally {
      isReplacingRef.current = false;
      setReplacing(false);
    }
  };

  const openResetConfirmation = () => {
    if (isResetting || isExportingRef.current || isReplacingRef.current || isReadingRef.current || isCapturingDeletion || isDeleting) return;
    setError(null);
    setFeedback(null);
    try {
      setResetExpectation(capturePreferenceResetExpectation());
    } catch {
      setError(copyMessage('settingsReadFailed'));
    }
  };

  const openDeletionConfirmation = async () => {
    if (isCapturingDeletion || isDeletingRef.current || isExportingRef.current || isReplacingRef.current || isReadingRef.current || isResettingRef.current || !openRef.current) return;
    const interactionGeneration = interactionGenerationRef.current;
    setCapturingDeletion(true);
    setError(null);
    setFeedback(null);
    setDeletionError(null);
    setDeletionFeedback(null);
    try {
      const confirmation = await captureLocalDeletionConfirmation();
      if (openRef.current && interactionGeneration === interactionGenerationRef.current) setDeletionConfirmation(confirmation);
    } catch {
      if (openRef.current && interactionGeneration === interactionGenerationRef.current) setError(copyMessage('localDataReadFailed'));
    } finally {
      if (openRef.current && interactionGeneration === interactionGenerationRef.current) setCapturingDeletion(false);
    }
  };

  const cancelDeletion = () => {
    if (isDeletingRef.current || isExportingRef.current) return;
    setDeletionConfirmation(null);
    setDeletionError(null);
    setDeletionFeedback(null);
    setDeletionCleanupPending(false);
    requestAnimationFrame(() => deleteButtonRef.current?.focus());
  };

  const downloadDeletionBackup = async () => {
    if (isDeletingRef.current || isExportingRef.current) return;
    await downloadCurrentBackup({ feedback: setDeletionFeedback, error: setDeletionError });
  };

  const recaptureDeletionConfirmation = async (message: DisplayMessage) => {
    try {
      const confirmation = await captureLocalDeletionConfirmation();
      if (!openRef.current) return;
      setDeletionConfirmation(confirmation);
      setDeletionCleanupPending(false);
      setDeletionError(message);
    } catch {
      if (openRef.current)
        setDeletionError(copyMessage('localDataRereadFailed'));
    }
  };

  const resumeDeletionCleanup = async () => {
    if (!deletionConfirmation || isDeletingRef.current || isExportingRef.current || !openRef.current) return;
    isDeletingRef.current = true;
    setDeleting(true);
    setDeletionError(null);
    try {
      const result = await recoverPendingLocalDeletion();
      if (!openRef.current) return;
      if (result.status === 'deleted') {
        setDeletionConfirmation(null);
        setDeletionCleanupPending(false);
        setFeedback(copyMessage('localDataDeleted'));
        requestAnimationFrame(() => deleteButtonRef.current?.focus());
      } else if (result.status === 'cleanup-pending') {
        setDeletionError(copyMessage('cleanupPending'));
      } else if (result.status === 'aborted') {
        await recaptureDeletionConfirmation(copyMessage('deleteAborted'));
      } else if (result.status === 'not-pending') {
        setDeletionCleanupPending(false);
        setDeletionError(copyMessage('cleanupNotPending'));
      } else {
        setDeletionError(copyMessage('cleanupFailed'));
      }
    } catch {
      if (openRef.current) setDeletionError(copyMessage('cleanupFailed'));
    } finally {
      isDeletingRef.current = false;
      setDeleting(false);
    }
  };

  const confirmDeletion = async () => {
    if (!deletionConfirmation || isDeletingRef.current || isExportingRef.current || !openRef.current) return;
    if (deletionCleanupPending) {
      await resumeDeletionCleanup();
      return;
    }
    isDeletingRef.current = true;
    setDeleting(true);
    setDeletionError(null);
    setDeletionFeedback(null);
    try {
      const result = await deleteLocalPlannerData(deletionConfirmation);
      if (!openRef.current) return;
      if (result.status === 'deleted') {
        setDeletionConfirmation(null);
        setFeedback(copyMessage('localDataDeleted'));
        requestAnimationFrame(() => deleteButtonRef.current?.focus());
        return;
      }
      if (result.status === 'conflict') {
        setDeletionConfirmation(result.confirmation);
        setDeletionCleanupPending(false);
        setDeletionError(copyMessage('localDataChanged'));
        return;
      }
      if (result.status === 'storage-error') {
        await recaptureDeletionConfirmation(copyMessage('deleteNotRecorded'));
        return;
      }
      setDeletionCleanupPending(true);
      setDeletionError(copyMessage('cleanupPending'));
    } catch {
      setDeletionError(copyMessage('deleteFailed'));
    } finally {
      isDeletingRef.current = false;
      setDeleting(false);
    }
  };

  const cancelReset = () => {
    if (isResettingRef.current) return;
    setResetExpectation(null);
    setResetError(null);
    requestAnimationFrame(() => resetButtonRef.current?.focus());
  };

  const resetCurrentPreferences = async () => {
    if (!resetExpectation || isResettingRef.current || !openRef.current) return;
    isResettingRef.current = true;
    setResetting(true);
    setError(null);
    setFeedback(null);
    let closeDialog = false;
    try {
      const result = await resetPlannerPreferences(resetExpectation);
      if (result.ok) {
        closeDialog = true;
        setResetExpectation(null);
        setFeedback(copyMessage('preferencesReset'));
      } else {
        if (result.reason === 'conflict') {
          try {
            setResetExpectation(capturePreferenceResetExpectation());
            setResetError(copyMessage('preferencesChanged'));
          } catch {
            setResetError(copyMessage('preferencesChangedNoReset'));
          }
        } else {
          setResetError(copyMessage('preferencesResetFailed'));
        }
      }
    } catch {
      setResetError(copyMessage('preferencesResetFailed'));
    } finally {
      isResettingRef.current = false;
      setResetting(false);
      if (closeDialog) requestAnimationFrame(() => resetButtonRef.current?.focus());
    }
  };

  const busy = isReading || isExporting || isReplacing || isResetting || isCapturingDeletion || isDeleting;
  const formattedLastExport = lastExportedAt?.toLocaleString();
  const resetPortalTarget = typeof document === 'undefined'
    ? null
    : resetButtonRef.current?.closest('.timetag-shell') ?? document.body;
  const deletePortalTarget = typeof document === 'undefined'
    ? null
    : deleteButtonRef.current?.closest('.timetag-shell') ?? document.body;
  const tabLabel = (tab: DataTab) => text(tab === 'backup' ? 'backupTab' : 'syncTab');
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = DATA_TABS.indexOf(activeTab);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? DATA_TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + DATA_TABS.length) % DATA_TABS.length;
    const next = DATA_TABS[nextIndex] ?? 'backup';
    setActiveTab(next);
    requestAnimationFrame(() => document.getElementById(`timetag-data-${next}-tab`)?.focus());
  };

  return (
    <section className={`timetag-settings-section ${styles.section}`}>
      <p className={styles.intro}>{text('intro')}</p>
      <div className={styles.tabs} role="tablist" aria-label={text('tabsLabel')} onKeyDown={onTabKeyDown}>
        {DATA_TABS.map((tab) => <button key={tab} id={`timetag-data-${tab}-tab`} type="button" role="tab" aria-selected={activeTab === tab} aria-controls={`timetag-data-${tab}-panel`} tabIndex={activeTab === tab ? 0 : -1} onClick={() => setActiveTab(tab)}>{tabLabel(tab)}</button>)}
      </div>
      <section id="timetag-data-backup-panel" role="tabpanel" aria-labelledby="timetag-data-backup-tab" hidden={activeTab !== 'backup'}>
      <div className={styles.actions}>
        <div className={styles.action}>
          <div><strong>{text('portableBackup')}</strong><span>{t('settingsText.dataScope.portableBackup')}</span></div>
          <button type="button" className={styles.primaryButton} onClick={() => void downloadCurrentBackup()} disabled={busy}>{text('downloadBackup')}</button>
        </div>
        <div className={styles.action}>
          <div><strong>{text('restoreTitle')}</strong><span>{text('restoreHelp')}</span><span>{t('settingsText.dataScope.restore')}</span></div>
          <button ref={restoreButtonRef} type="button" className={styles.secondaryButton} onClick={() => inputRef.current?.click()} disabled={busy}>{text('chooseFile')}</button>
          <input ref={inputRef} hidden type="file" accept="application/json,.json" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void readCandidate(file);
          }} />
        </div>
      </div>
      <p className={styles.note}>{hasAccountProjection ? t('settingsText.dataScope.accountDetail') : text('syncDetail')}</p>
      {formattedLastExport && <p className={styles.note}>{t('dataStatus.lastExported', { date: formattedLastExport })}</p>}
      {candidate && !isReviewing && (
        <div className={styles.ready}>
          <p>{text('compatibleBackup', { version: candidate.sourceSchemaVersion })}</p>
          <button type="button" className={styles.secondaryButton} onClick={() => {
            const interactionGeneration = interactionGenerationRef.current;
            const focusedSource = document.activeElement;
            setReviewing(true);
            focusReviewHeading(interactionGeneration, focusedSource);
          }} disabled={busy}>{text('review')}</button>
          <button type="button" className={styles.textButton} onClick={() => {
            const interactionGeneration = interactionGenerationRef.current;
            clearCandidate();
            returnToRestoreEntry(interactionGeneration, document.activeElement, true);
          }} disabled={busy}>{t('common.cancel')}</button>
        </div>
      )}
      {candidate && isReviewing && (
        <section className={styles.review} aria-labelledby="timetag-backup-review">
          <h4 ref={reviewHeadingRef} id="timetag-backup-review" tabIndex={-1}>{text('reviewTitle')}</h4>
          <p>{text('reviewDescription', { version: candidate.sourceSchemaVersion })}</p>
          <BackupSummaryView summary={candidate.summary} />
          {(candidate.expectation.todos === null || candidate.sourceSchemaVersion === 1 || candidate.expectation.todos.open + candidate.expectation.todos.completed > 0) && <p className={styles.warning}>{candidate.expectation.todos === null
            ? feedbackCopy.unknownChecklistWarning
            : candidate.sourceSchemaVersion === 1
            ? feedbackCopy.legacyChecklistWarning.replace('{{open}}', String(candidate.expectation.todos.open)).replace('{{completed}}', String(candidate.expectation.todos.completed))
            : feedbackCopy.replaceChecklistWarning.replace('{{open}}', String(candidate.expectation.todos.open)).replace('{{completed}}', String(candidate.expectation.todos.completed))}</p>}
          <p className={styles.warning}>{text('restoreWarning')}</p>
          <p className={styles.note}>{t('settingsText.dataScope.restore')}</p>
          <div className={styles.reviewActions}>
            <button type="button" className={styles.secondaryButton} onClick={() => void downloadCurrentBackup()} disabled={busy}>{text('downloadCurrent')}</button>
            <button type="button" className={styles.dangerButton} onClick={() => void replaceCurrentData()} disabled={busy}>{text('restoreThis')}</button>
            <button type="button" className={styles.textButton} onClick={() => {
              const interactionGeneration = interactionGenerationRef.current;
              clearCandidate();
              returnToRestoreEntry(interactionGeneration, document.activeElement, true);
            }} disabled={busy}>{t('common.cancel')}</button>
          </div>
        </section>
      )}
      {isReading && <p className={styles.note} aria-live="polite">{text('checking')}</p>}
      <p className={styles.status} role="status" aria-atomic="true">{renderMessage(feedback)}</p>
      <p className={styles.error} role="alert" aria-atomic="true">{renderMessage(error)}</p>
      <details className={styles.dangerZone}>
        <summary>
          <span>
            <strong>{text('resetDeleteTitle')}</strong>
            <span>{text('resetDeleteHelp')}</span>
          </span>
        </summary>
        <div className={styles.dangerZoneContent}>
          <button ref={resetButtonRef} type="button" className={styles.dangerButton} onClick={openResetConfirmation} disabled={busy}>{text('resetSettings')}</button>
          <div className={styles.deleteAction}>
            <span>{text('deleteLocalHelp')}</span>
            <button ref={deleteButtonRef} type="button" className={styles.dangerButton} onClick={() => void openDeletionConfirmation()} disabled={busy}>{text('deleteDeviceData')}</button>
          </div>
        </div>
      </details>
      </section>
      <section id="timetag-data-sync-panel" role="tabpanel" aria-labelledby="timetag-data-sync-tab" hidden={activeTab !== 'sync'} className={styles.sync}>
        <div><h4>{text('syncTitle')}</h4></div>
        <output className={styles.syncState}>{hasAccountProjection ? t('settingsText.dataScope.accountState') : text('syncState')}</output>
        {hasAccountProjection && <p className={styles.note}>{t('settingsText.dataScope.accountDetail')}</p>}
      </section>
      {resetExpectation && resetPortalTarget && createPortal(
        <dialog ref={resetDialogRef} className={styles.resetDialog} aria-labelledby="timetag-reset-preferences-title" onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          cancelReset();
        }} onKeyDown={(event) => {
          event.stopPropagation();
          if ((event.ctrlKey || event.metaKey) && ['k', 'n'].includes(event.key.toLowerCase())) {
            event.preventDefault();
            return;
          }
          if (event.key !== 'Tab') return;
          const cancel = resetCancelRef.current;
          const confirm = resetConfirmRef.current;
          if (!cancel || !confirm) return;
          if (event.shiftKey && document.activeElement === cancel) {
            event.preventDefault();
            confirm.focus();
          } else if (!event.shiftKey && document.activeElement === confirm) {
            event.preventDefault();
            cancel.focus();
          }
        }} onPointerDown={(event) => event.stopPropagation()}>
          <h4 id="timetag-reset-preferences-title">{text('resetConfirmTitle')}</h4>
          <p>{text('resetConfirmHelp')}</p>
          <p className={styles.error} role="alert" aria-atomic="true">{renderMessage(resetError)}</p>
          <div className={styles.reviewActions}>
            <button ref={resetCancelRef} type="button" className={styles.secondaryButton} onClick={cancelReset} aria-disabled={isResetting}>{t('common.cancel')}</button>
            <button ref={resetConfirmRef} type="button" className={styles.dangerButton} onClick={() => void resetCurrentPreferences()} aria-disabled={isResetting}>{text('resetSettings')}</button>
          </div>
        </dialog>,
        resetPortalTarget,
      )}
      {deletionConfirmation && deletePortalTarget && createPortal(
        <dialog ref={deleteDialogRef} className={styles.resetDialog} aria-labelledby="timetag-delete-local-data-title" onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          cancelDeletion();
        }} onKeyDown={(event) => {
          event.stopPropagation();
          if ((event.ctrlKey || event.metaKey) && ['k', 'n'].includes(event.key.toLowerCase())) {
            event.preventDefault();
            return;
          }
          if (event.key !== 'Tab') return;
          const controls = [deleteDownloadRef.current, deleteCancelRef.current, deleteConfirmRef.current].filter((control): control is HTMLButtonElement => control !== null);
          if (controls.length === 0) return;
          const current = document.activeElement;
          const index = controls.indexOf(current as HTMLButtonElement);
          if (index === -1) return;
          if (event.shiftKey && index === 0) {
            event.preventDefault();
            controls[controls.length - 1]?.focus();
          } else if (!event.shiftKey && index === controls.length - 1) {
            event.preventDefault();
            controls[0]?.focus();
          }
        }} onPointerDown={(event) => event.stopPropagation()}>
          <h4 id="timetag-delete-local-data-title">{text('deleteConfirmTitle')}</h4>
          <dl className={styles.summary} aria-label={text('deleteSummary')}>
            <div><dt>{text('localTasks')}</dt><dd>{deletionConfirmation.counts.tasks}</dd></div>
            <div><dt>{feedbackCopy.checklistItems}</dt><dd>{feedbackCopy.openCompleted.replace('{{open}}', String(deletionConfirmation.counts.todos.open)).replace('{{completed}}', String(deletionConfirmation.counts.todos.completed))}</dd></div>
            <div><dt>{text('workspaces')}</dt><dd>{deletionConfirmation.counts.workspaces}</dd></div>
          </dl>
          <p>{text('deleteAlso')}</p>
          <p className={styles.warning}>{text('deleteWarning')}</p>
          <p className={styles.note}>{text('deleteAccountScope')}</p>
          <p className={styles.note}>{t('settingsText.dataScope.portableBackup')}</p>
          <p className={styles.status} role="status" aria-atomic="true">{renderMessage(deletionFeedback)}</p>
          <p className={styles.error} role="alert" aria-atomic="true">{renderMessage(deletionError)}</p>
          <div className={styles.reviewActions}>
            <button ref={deleteDownloadRef} type="button" className={styles.secondaryButton} onClick={() => void downloadDeletionBackup()} aria-disabled={isDeleting || isExporting}>{text('downloadCopy')}</button>
            <button ref={deleteCancelRef} type="button" className={styles.secondaryButton} onClick={cancelDeletion} aria-disabled={isDeleting || isExporting}>{t('common.cancel')}</button>
            <button ref={deleteConfirmRef} type="button" className={styles.dangerButton} onClick={() => void confirmDeletion()} aria-disabled={isDeleting || isExporting}>{deletionCleanupPending ? text('retryCleanup') : text('deleteData')}</button>
          </div>
        </dialog>,
        deletePortalTarget,
      )}
    </section>
  );
}
