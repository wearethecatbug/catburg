'use client';

import { useEffect, useRef, useState } from 'react';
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
import styles from './DataSettings.module.css';

type Candidate = {
  backup: PortableBackupV1;
  expectation: RestoreExpectation;
  summary: BackupSummary;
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
  const openRef = useRef(isOpen);
  const interactionGenerationRef = useRef(0);
  const selectionSequenceRef = useRef(0);
  const isReadingRef = useRef(false);
  const isExportingRef = useRef(false);
  const isReplacingRef = useRef(false);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [isReviewing, setReviewing] = useState(false);
  const [isReading, setReading] = useState(false);
  const [isExporting, setExporting] = useState(false);
  const [isReplacing, setReplacing] = useState(false);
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
      if (inputRef.current) inputRef.current.value = '';
      setError(null);
    }
  }, [isOpen]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LAST_EXPORT_STORAGE_KEY);
      if (raw && !Number.isNaN(Date.parse(raw))) setLastExportedAt(new Date(raw));
    } catch {
      // The export itself stays available when this local display hint cannot persist.
    }
  }, []);

  const downloadCurrentBackup = async () => {
    if (isExportingRef.current || isReplacingRef.current || isReadingRef.current || !openRef.current) return;
    if (persistence.kind !== 'ready') {
      setFeedback(null);
      setError(TASK_PERSISTENCE_ERROR);
      return;
    }
    isExportingRef.current = true;
    setExporting(true);
    setError(null);
    setFeedback(null);
    let anchor: HTMLAnchorElement | null = null;
    let url: string | null = null;
    try {
      const { backup } = await createPortableBackup();
      if (!arePlannerValuesCurrent(PLANNER_BACKUP_STORAGE_KEYS)) {
        setError(PLANNER_VALUES_ERROR);
        return;
      }
      if (!isTaskPersistenceCurrent()) {
        setError(TASK_PERSISTENCE_ERROR);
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
      setFeedback('Backup download started.');
    } catch {
      setError('TimeTag could not prepare the current data for download. Your planner data is unchanged.');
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

  const busy = isReading || isExporting || isReplacing;
  const formattedLastExport = lastExportedAt?.toLocaleString();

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
    </section>
  );
}
