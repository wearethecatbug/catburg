'use client';

import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { AlertEventKind } from '@/features/notifications/notification-events';
import { BUILTIN_SOUNDS, isBuiltinSoundId } from './audio-catalog';
import type { AudioSelection } from './audio-preferences';
import type { TimeTagAudio } from './useTimeTagAudio';
import styles from './AudioSettings.module.css';

const EVENT_ROWS: ReadonlyArray<{ kind: AlertEventKind; labelKey: string; helpKey: string }> = [
  { kind: 'timer-ended', labelKey: 'timerEnds', helpKey: 'timerEndsHelp' },
  { kind: 'pomodoro-break-ended', labelKey: 'breakEnds', helpKey: 'breakEndsHelp' },
  { kind: 'reminder-due', labelKey: 'reminderDue', helpKey: 'reminderDueHelp' },
];

type StagedImport = { kind: AlertEventKind; file: File };
type AudioMessage = { key: string; options?: Record<string, string>; labelKey?: string };

function selectionValue(selection: AudioSelection): string {
  if (selection.kind === 'builtin') return `builtin:${selection.id}`;
  if (selection.kind === 'local') return `local:${selection.id}`;
  return 'none';
}

function selectionFromValue(value: string): AudioSelection {
  if (value === 'none') return { kind: 'none' };
  const separator = value.indexOf(':');
  if (separator < 1) return { kind: 'none' };
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (kind === 'builtin' && isBuiltinSoundId(id)) return { kind: 'builtin', id };
  return kind === 'local' && id ? { kind: 'local', id } : { kind: 'none' };
}

export function AudioSettings({ audio, arrivedFromAlerts, onReturnToAlerts }: {
  audio: TimeTagAudio;
  arrivedFromAlerts: boolean;
  onReturnToAlerts: () => void;
}) {
  const { t } = useTranslation();
  const text = (key: string, options?: Record<string, string>) => t(`settingsText.audio.${key}`, options);
  const { preferences, ready, previewing, update, selectSound, validateImport, saveImportedSound, preview, stopPreview } = audio;
  const [stagedImport, setStagedImport] = useState<StagedImport | null>(null);
  const [feedback, setFeedback] = useState<AudioMessage | null>(null);
  const [error, setError] = useState<AudioMessage | null>(null);
  const [isSaving, setSaving] = useState(false);
  const sequenceRef = useRef(0);
  const previewSequenceRef = useRef(0);
  const feedbackId = useId();
  const renderMessage = (message: AudioMessage | null) => message && text(message.key, {
    ...message.options,
    ...(message.labelKey ? { label: text(message.labelKey).toLowerCase() } : {}),
  });
  const messageForEvent = (key: string, kind: AlertEventKind): AudioMessage => ({
    key,
    labelKey: EVENT_ROWS.find((row) => row.kind === kind)?.labelKey,
  });

  const clearTransientState = () => {
    sequenceRef.current += 1;
    previewSequenceRef.current += 1;
    setStagedImport(null);
    setError(null);
    setFeedback(null);
    stopPreview();
  };

  useEffect(() => {
    if (!preferences.muted) return;
    stopPreview();
  }, [preferences.muted, stopPreview]);

  useEffect(() => () => {
    sequenceRef.current += 1;
    previewSequenceRef.current += 1;
    stopPreview();
  }, [stopPreview]);

  const updatePreference = async (
    action: () => Promise<void>,
    failureKey: string,
  ) => {
    setError(null);
    setFeedback(null);
    try { await action(); }
    catch { setError({ key: failureKey }); }
  };

  const handleImport = async (kind: AlertEventKind, file: File | undefined) => {
    if (!file) return;
    const token = ++sequenceRef.current;
    setStagedImport(null);
    setError(null);
    setFeedback(null);
    try {
      await validateImport(file);
      if (token !== sequenceRef.current) return;
      setStagedImport({ kind, file });
      setFeedback({ ...messageForEvent('readyToPreview', kind), options: { filename: file.name } });
    } catch {
      if (token !== sequenceRef.current) return;
      setError(messageForEvent('importFailed', kind));
    }
  };

  const handlePreview = async (kind: AlertEventKind) => {
    const token = ++previewSequenceRef.current;
    setError(null);
    setFeedback(null);
    if (preferences.volume === 0) return;
    const file = stagedImport?.kind === kind ? stagedImport.file : undefined;
    try {
      const played = await preview(kind, file);
      if (token !== previewSequenceRef.current) return;
      if (!played && !preferences.muted) setFeedback(messageForEvent('cannotStart', kind));
    } catch {
      if (token === previewSequenceRef.current) setError(messageForEvent('previewFailed', kind));
    }
  };

  const handleStopPreview = () => {
    previewSequenceRef.current += 1;
    stopPreview();
  };

  const handleMuteChange = (muted: boolean) => {
    if (muted) previewSequenceRef.current += 1;
    void updatePreference(() => update({ muted }), 'preferenceFailed');
  };

  const handleUseStagedSound = async () => {
    if (!stagedImport || isSaving) return;
    const { kind, file } = stagedImport;
    const token = ++sequenceRef.current;
    previewSequenceRef.current += 1;
    setError(null);
    setSaving(true);
    try {
      await saveImportedSound(kind, file);
      if (token !== sequenceRef.current) return;
      setStagedImport(null);
      const labelKey = EVENT_ROWS.find((row) => row.kind === kind)?.labelKey;
      setFeedback({ key: 'nowUsed', options: { filename: file.name }, labelKey: labelKey ?? 'thisAlert' });
    } catch {
      if (token !== sequenceRef.current) return;
      setError(messageForEvent('saveFailed', kind));
    } finally {
      setSaving(false);
    }
  };

  const handleReturn = () => {
    clearTransientState();
    onReturnToAlerts();
  };

  return <section className={`timetag-settings-section ${styles.audioSection}`}>
    <section className="timetag-settings-group" aria-labelledby="timetag-audio-controls">
      <h4 id="timetag-audio-controls" tabIndex={-1}>{text('controls')}</h4>
      <label className="timetag-settings-row timetag-settings-toggle"><span>{text('mute')}</span><input type="checkbox" checked={preferences.muted} disabled={!ready} onChange={(event) => handleMuteChange(event.target.checked)} /></label>
      <label className="timetag-settings-row"><span>{text('volume')} <output htmlFor="timetag-audio-volume">{preferences.volume}%</output></span><input id="timetag-audio-volume" type="range" min="0" max="100" value={preferences.volume} style={{ '--audio-volume': `${preferences.volume}%` } as CSSProperties} disabled={!ready} onChange={(event) => { void updatePreference(() => update({ volume: Number(event.target.value) }), 'preferenceFailed'); }} aria-label={text('volumeLabel')} /></label>
      <p className="timetag-settings-hint">{preferences.muted ? text('mutedReason') : preferences.volume === 0 ? text('volumeZeroReason') : preferences.volume === 1 ? text('volumeLowReason') : text('volumeHelp')}</p>
    </section>
    <section className="timetag-settings-group" aria-label={text('choose')}>
      {EVENT_ROWS.map(({ kind, labelKey, helpKey }) => {
        const label = text(labelKey);
        const help = text(helpKey);
        const selection = preferences.selections[kind];
        const isPreviewing = previewing === kind;
        const staged = stagedImport?.kind === kind ? stagedImport : null;
        const missingLocalId = selection.kind === 'local' && !preferences.localSounds.some((sound) => sound.id === selection.id) ? selection.id : null;
        const currentMessage = error ?? feedback;
        const rowMessage = currentMessage?.labelKey === labelKey ? currentMessage : null;
        const rowStatusId = `timetag-audio-event-${kind}-status`;
        const previewDescriptionId = rowMessage ? rowStatusId : currentMessage?.labelKey ? undefined : feedbackId;
        return <fieldset key={kind} className={styles.eventRow}>
          <legend>{label}</legend>
          <p className={styles.fileNote}>{help}</p>
          <div className={styles.controlRow}>
            <select id={`timetag-audio-event-${kind}-sound`} aria-label={text('sound', { label })} value={selectionValue(selection)} disabled={!ready || isSaving} onChange={(event) => { void updatePreference(() => selectSound(kind, selectionFromValue(event.target.value)), 'preferenceFailed'); }}>
              <option value="none">{text('noSound')}</option>
              {BUILTIN_SOUNDS.map((sound) => <option key={sound.id} value={`builtin:${sound.id}`}>{sound.label}</option>)}
              {preferences.localSounds.map((sound) => <option key={sound.id} value={`local:${sound.id}`}>{sound.name}</option>)}
              {missingLocalId && <option value={`local:${missingLocalId}`}>{text('unavailableLocalSound')}</option>}
            </select>
            <button type="button" className={styles.previewButton} disabled={!ready || (!staged && selection.kind === 'none') || (preferences.volume === 0 && !isPreviewing) || (preferences.muted && !isPreviewing)} onClick={() => { if (isPreviewing) handleStopPreview(); else void handlePreview(kind); }} aria-label={isPreviewing ? text('stopPreview') : text('previewSound', { label })} aria-describedby={previewDescriptionId}>
              {isPreviewing ? text('stop') : `▶ ${text('preview')}`}
            </button>
          </div>
          <label className={styles.fileNote}>{text('addSound')} <input className={styles.fileInput} type="file" accept="audio/mpeg,.mp3" disabled={!ready || isSaving} aria-label={text('addMp3', { label })} onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void handleImport(kind, file); }} /></label>
          <p className={styles.fileNote}>{text('savedOnDevice')}</p>
          {missingLocalId && <p className={styles.error} role="status">{text('unavailableLocalSoundReason')}</p>}
          <p id={rowStatusId} className={`${styles.liveRegion} ${rowMessage && error ? styles.error : styles.status}`} role="status" aria-live="polite">{renderMessage(rowMessage)}</p>
          {staged && <div className={styles.importActions}>
            <button type="button" className={styles.primaryButton} disabled={isSaving} onClick={() => void handleUseStagedSound()}>{isSaving ? text('saving') : text('useThisSound')}</button>
            <button type="button" className={styles.secondaryButton} disabled={isSaving} onClick={clearTransientState}>{t('common.cancel')}</button>
          </div>}
        </fieldset>;
      })}
    </section>
    <p id={feedbackId} className={`${styles.liveRegion} ${error && !(error ?? feedback)?.labelKey ? styles.error : styles.status}`} role="status" aria-live="polite">{renderMessage((error ?? feedback)?.labelKey ? null : error ?? feedback)}</p>
    {arrivedFromAlerts && <div className={styles.returnRow}><button type="button" className={styles.secondaryButton} onClick={handleReturn}>{text('backToAlerts')}</button></div>}
  </section>;
}
