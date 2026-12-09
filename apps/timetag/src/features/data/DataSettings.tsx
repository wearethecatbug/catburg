'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTasks } from '@/store';
import {
  captureRestoreExpectation,
  createPortableBackup,
  PLANNER_BACKUP_STORAGE_KEYS,
  replacePortableBackup,
  validatePortableBackup,
  type BackupSummary,
  type PortableBackupV1,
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

type Candidate = {
  backup: PortableBackupV1;
  expectation: RestoreExpectation;
  summary: BackupSummary;
};

type LocalDeletionConfirmation = Awaited<ReturnType<typeof captureLocalDeletionConfirmation>>;
type ExportFeedback = {
  feedback: (message: string) => void;
  error: (message: string) => void;
};

const LAST_EXPORT_STORAGE_KEY = 'timetag-data-last-exported-at';
const TASK_PERSISTENCE_ERROR = 'TimeTag cannot confirm that all visible task changes are saved. Resolve the planner storage message, then download a backup.';
const PLANNER_VALUES_ERROR = 'Some planner changes have not been saved. Try the change again or reload to use the saved data, then download a backup.';

function validationMessage(reason: string) {
  if (reason === 'unsupported-version') return 'This file uses a TimeTag backup version that is not supported.';
  return 'This file is not a complete TimeTag backup. Choose a full .json backup created by TimeTag.';
}

function backupFilename(createdAt: string) {
  return `timetag-backup-${createdAt.replace(/[:.]/g, '-').replace(/Z$/, '')}.json`;
}

function summaryLabel(summary: BackupSummary) {
  return `${summary.tasks.active} active, ${summary.tasks.done} done, and ${summary.tasks.archived} archived tasks`;
}

function BackupSummaryView({ summary }: { summary: BackupSummary }) {
  return (
    <dl className={styles.summary} aria-label="Backup contents">
      <div><dt>Tasks</dt><dd>{summaryLabel(summary)}</dd></div>
      <div><dt>Workspaces</dt><dd>{summary.workspaces}</dd></div>
      <div><dt>Reminders</dt><dd>{summary.reminders.linked} linked and {summary.reminders.standalone} standalone</dd></div>
      <div><dt>Timer presets</dt><dd>{summary.presets} saved configuration{summary.presets === 1 ? '' : 's'}{summary.presets === 0 ? ' · TimeTag defaults apply' : ''}</dd></div>
      <div><dt>Planner settings</dt><dd>{summary.settings} saved value{summary.settings === 1 ? '' : 's'} · defaults apply where absent</dd></div>
      <div><dt>Local MP3 sounds</dt><dd>{summary.audio.assets} registered file{summary.audio.assets === 1 ? '' : 's'}, {summary.audio.assignments} event assignment{summary.audio.assignments === 1 ? '' : 's'}</dd></div>
    </dl>
  );
}

/** Settings-only file handoff and confirmation around the atomic portable-backup core. */
export function DataSettings({ isOpen }: { isOpen: boolean }) {
  const { persistence, isTaskPersistenceCurrent } = useTasks();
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
  const [resetError, setResetError] = useState<string | null>(null);
  const [deletionConfirmation, setDeletionConfirmation] = useState<LocalDeletionConfirmation | null>(null);
  const [isCapturingDeletion, setCapturingDeletion] = useState(false);
  const [isDeleting, setDeleting] = useState(false);
  const [deletionCleanupPending, setDeletionCleanupPending] = useState(false);
  const [deletionFeedback, setDeletionFeedback] = useState<string | null>(null);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const [lastExportedAt, setLastExportedAt] = useState<Date | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
        setError('Предыдущее удаление ещё завершается. Данные не объявлены удалёнными; перезагрузите страницу или повторите проверку позже.');
      } else if (result.status === 'deleted') {
        setFeedback('Незавершённая очистка локальных данных TimeTag завершена.');
      } else if (result.status === 'aborted') {
        setError('Предыдущее удаление было безопасно отменено до фиксации. Локальные данные сохранены; для удаления потребуется новое подтверждение.');
      } else if (result.status !== 'not-pending') {
        setError('TimeTag не смог завершить предыдущую очистку локальных данных. Ничего не объявлено успешно; повторите проверку позже.');
      }
    }).catch(() => {
      if (current && openRef.current)
        setError('TimeTag не смог проверить незавершённую очистку локальных данных. Ничего не удалено.');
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
    const exportTaskError = reported ? 'TimeTag не может подтвердить сохранение всех видимых изменений. Устраните ошибку хранения и повторите выгрузку.' : TASK_PERSISTENCE_ERROR;
    const exportPlannerError = reported ? 'Некоторые изменения планнера ещё не сохранены. Повторите изменение или перезагрузите страницу, затем скачайте копию.' : PLANNER_VALUES_ERROR;
    const exportFailure = reported ? 'TimeTag не смог подготовить текущую копию. Данные планнера не изменены.' : 'TimeTag could not prepare the current data for download. Your planner data is unchanged.';
    const exportSuccess = reported ? 'Скачивание копии начато.' : 'Backup download started.';
    if (persistence.kind !== 'ready') {
      report.feedback('');
      report.error(exportTaskError);
      return;
    }
    isExportingRef.current = true;
    setExporting(true);
    report.error('');
    report.feedback('');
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
        setError(validationMessage(validation.reason));
        return;
      }
      let expectation: RestoreExpectation;
      try {
        expectation = captureRestoreExpectation();
      } catch {
        setError('TimeTag could not safely read the current data for this restore. Choose the file again.');
        return;
      }
      setCandidate({ backup: validation.backup, expectation, summary: validation.summary });
      setFeedback('Backup validated. Review its contents before replacing planner data.');
    } catch {
      if (sequence === selectionSequenceRef.current) setError('TimeTag could not read that JSON file. Choose a complete TimeTag backup.');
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
        setFeedback(`Planner data was replaced: ${summaryLabel(result.summary)}.`);
        returnToRestoreEntry(interactionGeneration, focusedSource);
        return;
      }
      clearCandidate();
      setError(result.reason === 'conflict'
        ? 'Current planner data changed while this backup was open. Choose the file again to review the latest replacement.'
        : 'TimeTag could not replace planner data. Your previous data remains available. Choose the file again to retry.');
      returnToRestoreEntry(interactionGeneration, focusedSource);
    } catch {
      clearCandidate();
      setError('TimeTag could not replace planner data. Your previous data remains available. Choose the file again to retry.');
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
      setError('TimeTag could not safely read the current settings. No settings were changed.');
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
      if (openRef.current && interactionGeneration === interactionGenerationRef.current) setError('TimeTag не смог безопасно прочитать текущие локальные данные. Ничего не удалено.');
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

  const recaptureDeletionConfirmation = async (message: string) => {
    try {
      const confirmation = await captureLocalDeletionConfirmation();
      if (!openRef.current) return;
      setDeletionConfirmation(confirmation);
      setDeletionCleanupPending(false);
      setDeletionError(message);
    } catch {
      if (openRef.current)
        setDeletionError('TimeTag не смог заново прочитать локальные данные. Ничего не объявлено успешно; закройте диалог и повторите попытку.');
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
        setFeedback('Локальные данные TimeTag удалены с этого устройства.');
        requestAnimationFrame(() => deleteButtonRef.current?.focus());
      } else if (result.status === 'cleanup-pending') {
        setDeletionError('Удаление зафиксировано, но очистка прежних локальных данных ещё не завершена. Повторите очистку позже.');
      } else if (result.status === 'aborted') {
        await recaptureDeletionConfirmation('Предыдущее удаление не было завершено. Проверьте обновлённые числа и подтвердите удаление ещё раз.');
      } else if (result.status === 'not-pending') {
        setDeletionCleanupPending(false);
        setDeletionError('Незавершённая очистка больше не ожидается. Закройте диалог и проверьте текущие данные перед новой операцией.');
      } else {
        setDeletionError('Очистка локальных данных не завершилась. Данные не объявлены удалёнными; повторите очистку позже.');
      }
    } catch {
      if (openRef.current) setDeletionError('TimeTag не смог завершить очистку локальных данных. Данные не объявлены удалёнными; повторите очистку позже.');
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
        setFeedback('Локальные данные TimeTag удалены с этого устройства.');
        requestAnimationFrame(() => deleteButtonRef.current?.focus());
        return;
      }
      if (result.status === 'conflict') {
        setDeletionConfirmation(result.confirmation);
        setDeletionCleanupPending(false);
        setDeletionError('Локальные данные изменились. Проверьте обновлённые числа и подтвердите удаление ещё раз.');
        return;
      }
      if (result.status === 'storage-error') {
        await recaptureDeletionConfirmation('Удаление не было зафиксировано. Проверьте обновлённые числа и подтвердите удаление ещё раз.');
        return;
      }
      setDeletionCleanupPending(true);
      setDeletionError('Удаление зафиксировано, но очистка прежних локальных данных ещё не завершена. Повторите очистку позже.');
    } catch {
      setDeletionError('TimeTag не смог удалить все локальные данные. Ничего не объявлено успешно; проверьте состояние и повторите попытку.');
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
        setFeedback('Настройки сброшены. Задачи, рабочие пространства и запущенные таймеры сохранены.');
      } else {
        if (result.reason === 'conflict') {
          try {
            setResetExpectation(capturePreferenceResetExpectation());
            setResetError('Настройки или данные планнера изменились. Проверьте подтверждение и нажмите «Сбросить настройки» ещё раз.');
          } catch {
            setResetError('Настройки или данные планнера изменились. Ничего не сброшено.');
          }
        } else {
          setResetError('TimeTag не смог сбросить настройки. Ничего не сброшено.');
        }
      }
    } catch {
      setResetError('TimeTag не смог сбросить настройки. Ничего не сброшено.');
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

  return (
    <section className={`timetag-settings-section ${styles.section}`} aria-labelledby="timetag-settings-data">
      <h3 id="timetag-settings-data">Data</h3>
      <p className={styles.intro}>Create a portable TimeTag backup or review a backup before replacing this planner.</p>
      <div className={styles.actions}>
        <div className={styles.action}>
          <div><strong>Portable backup</strong><span>Includes planner data and registered local MP3 sounds.</span></div>
          <button type="button" className={styles.primaryButton} onClick={() => void downloadCurrentBackup()} disabled={busy}>Download TimeTag backup (.json)</button>
        </div>
        <div className={styles.action}>
          <div><strong>Restore from a file</strong><span>The file is checked before anything in this planner changes.</span></div>
          <button ref={restoreButtonRef} type="button" className={styles.secondaryButton} onClick={() => inputRef.current?.click()} disabled={busy}>Restore from file</button>
          <input ref={inputRef} hidden type="file" accept="application/json,.json" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void readCandidate(file);
          }} />
        </div>
      </div>
      {formattedLastExport && <p className={styles.note}>Last exported {formattedLastExport}. This records the download handoff, not whether the file is still on this device.</p>}
      {candidate && !isReviewing && (
        <div className={styles.ready}>
          <p>Compatible TimeTag backup v1 selected.</p>
          <button type="button" className={styles.secondaryButton} onClick={() => {
            const interactionGeneration = interactionGenerationRef.current;
            const focusedSource = document.activeElement;
            setReviewing(true);
            focusReviewHeading(interactionGeneration, focusedSource);
          }} disabled={busy}>Review backup</button>
          <button type="button" className={styles.textButton} onClick={() => {
            const interactionGeneration = interactionGenerationRef.current;
            clearCandidate();
            returnToRestoreEntry(interactionGeneration, document.activeElement, true);
          }} disabled={busy}>Cancel</button>
        </div>
      )}
      {candidate && isReviewing && (
        <section className={styles.review} aria-labelledby="timetag-backup-review">
          <h4 ref={reviewHeadingRef} id="timetag-backup-review" tabIndex={-1}>Review backup</h4>
          <p>Compatible TimeTag backup v1. This will replace this planner’s tasks, workspaces, reminders, timer configuration, settings, and local sound library.</p>
          <BackupSummaryView summary={candidate.summary} />
          <p className={styles.warning}>Your account and browser permissions stay on this device. TimeTag will not request permissions, subscribe, or replay remote delivery while restoring.</p>
          <div className={styles.reviewActions}>
            <button type="button" className={styles.secondaryButton} onClick={() => void downloadCurrentBackup()} disabled={busy}>Download current backup</button>
            <button type="button" className={styles.dangerButton} onClick={() => void replaceCurrentData()} disabled={busy}>Replace planner data</button>
            <button type="button" className={styles.textButton} onClick={() => {
              const interactionGeneration = interactionGenerationRef.current;
              clearCandidate();
              returnToRestoreEntry(interactionGeneration, document.activeElement, true);
            }} disabled={busy}>Cancel</button>
          </div>
        </section>
      )}
      {isReading && <p className={styles.note} aria-live="polite">Checking backup…</p>}
      <p className={styles.status} role="status" aria-atomic="true">{feedback}</p>
      <p className={styles.error} role="alert" aria-atomic="true">{error}</p>
      <section className={styles.reset} aria-labelledby="timetag-settings-reset">
        <div><h4 id="timetag-settings-reset">Сброс и удаление</h4><p>Верните локальные настройки планнера к исходным значениям.</p></div>
        <button ref={resetButtonRef} type="button" className={styles.dangerButton} onClick={openResetConfirmation} disabled={busy}>Сбросить настройки</button>
        <div className={styles.deleteAction}>
          <span>Удаляет локальные задачи, рабочие пространства, настройки, напоминания и загруженные звуки только из этого браузерного профиля.</span>
          <button ref={deleteButtonRef} type="button" className={styles.dangerButton} onClick={() => void openDeletionConfirmation()} disabled={busy}>Удалить данные TimeTag с этого устройства</button>
        </div>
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
          <h4 id="timetag-reset-preferences-title">Вернуть настройки по умолчанию?</h4>
          <p>Задачи, рабочие пространства и запущенные таймеры сохранятся</p>
          <p className={styles.error} role="alert" aria-atomic="true">{resetError}</p>
          <div className={styles.reviewActions}>
            <button ref={resetCancelRef} type="button" className={styles.secondaryButton} onClick={cancelReset} aria-disabled={isResetting}>Отмена</button>
            <button ref={resetConfirmRef} type="button" className={styles.dangerButton} onClick={() => void resetCurrentPreferences()} aria-disabled={isResetting}>Сбросить настройки</button>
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
          <h4 id="timetag-delete-local-data-title">Удалить данные TimeTag с этого устройства?</h4>
          <dl className={styles.summary} aria-label="Локальные данные для удаления">
            <div><dt>Локальные задачи, включая завершённые и архивные</dt><dd>{deletionConfirmation.counts.tasks}</dd></div>
            <div><dt>Рабочие пространства</dt><dd>{deletionConfirmation.counts.workspaces}</dd></div>
          </dl>
          <p>Также будут удалены локальные настройки планнера, самостоятельные и привязанные напоминания, загруженные в TimeTag звуки и их назначения.</p>
          <p className={styles.warning}>Отменить удаление нельзя. Восстановить данные можно из заранее скачанной копии</p>
          <p className={styles.status} role="status" aria-atomic="true">{deletionFeedback}</p>
          <p className={styles.error} role="alert" aria-atomic="true">{deletionError}</p>
          <div className={styles.reviewActions}>
            <button ref={deleteDownloadRef} type="button" className={styles.secondaryButton} onClick={() => void downloadDeletionBackup()} aria-disabled={isDeleting || isExporting}>Скачать копию</button>
            <button ref={deleteCancelRef} type="button" className={styles.secondaryButton} onClick={cancelDeletion} aria-disabled={isDeleting || isExporting}>Отмена</button>
            <button ref={deleteConfirmRef} type="button" className={styles.dangerButton} onClick={() => void confirmDeletion()} aria-disabled={isDeleting || isExporting}>{deletionCleanupPending ? 'Повторить очистку' : 'Удалить данные'}</button>
          </div>
        </dialog>,
        deletePortalTarget,
      )}
    </section>
  );
}
