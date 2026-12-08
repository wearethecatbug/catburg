'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { ReminderCadence, ReminderRecord } from '@/domain/reminder.contract';
import { generateId } from '@/domain/helpers';
import { buildReminderDraft } from './reminder-editor.model';
import styles from './Reminders.module.css';

interface Props {
  reminder?: ReminderRecord;
  taskId?: string;
  taskTitle?: string;
  onSave: (record: ReminderRecord) => boolean;
  onClose: () => void;
}

function todayInZone(timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts();
    const read = (name: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === name)?.value ?? '';
    return `${read('year')}-${read('month')}-${read('day')}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function ReminderEditor({ reminder, taskId, taskTitle, onSave, onClose }: Props) {
  const initial = reminder?.kind === 'scheduled' ? reminder : undefined;
  const defaultZone = initial?.schedule.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const [date, setDate] = useState(initial?.schedule.localDate ?? todayInZone(defaultZone));
  const [time, setTime] = useState(initial?.schedule.localTime ?? '');
  const [timeZone, setTimeZone] = useState(defaultZone);
  const [cadence, setCadence] = useState<ReminderCadence>(initial?.schedule.cadence ?? 'once');
  const [formError, setFormError] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [zoneError, setZoneError] = useState<string | null>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const zoneRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  const dateId = useId();
  const timeId = useId();
  const zoneId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    requestAnimationFrame(() => dateRef.current?.focus());
  }, []);
  useEffect(() => { if (formError) errorRef.current?.focus(); }, [formError]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setDateError(null);
    setTimeError(null);
    setZoneError(null);
    if (!dateRef.current?.checkValidity() || !date) {
      setDateError('Choose a valid date.');
      dateRef.current?.focus();
      return;
    }
    if (!timeRef.current?.checkValidity() || !time) {
      setTimeError('Choose a valid time.');
      timeRef.current?.focus();
      return;
    }
    if (!timeZone) {
      setZoneError('Enter an IANA time zone.');
      zoneRef.current?.focus();
      return;
    }
    try { new Intl.DateTimeFormat(undefined, { timeZone }); }
    catch {
      setZoneError('Enter a valid IANA time zone, for example Asia/Tashkent.');
      zoneRef.current?.focus();
      return;
    }
    const nowIso = new Date().toISOString();
    const result = buildReminderDraft({
      id: initial?.id ?? generateId(),
      ...(taskId !== undefined ? { taskId } : {}),
      cadence,
      localDate: date,
      localTime: time,
      timeZone,
      nowIso,
      idempotencyKey: generateId(),
    }, initial);
    if (!result.ok) {
      setDateError('Choose a future date and time that exists in this time zone.');
      setTimeError('Choose a future date and time that exists in this time zone.');
      dateRef.current?.focus();
      return;
    }
    if (!onSave(result.reminder)) { setFormError('This reminder could not be saved locally.'); return; }
    close();
  };

  const close = () => { if (dialogRef.current?.open) dialogRef.current.close(); onClose(); };
  const cancelWithEvent = (event: React.SyntheticEvent) => { event.preventDefault(); event.stopPropagation(); close(); };

  return (
    <dialog ref={dialogRef} className={styles.editor} aria-labelledby={titleId} onCancel={cancelWithEvent} onKeyDown={(event) => { if (event.key === 'Escape') cancelWithEvent(event); }}>
        <div className={styles.editorHeading}><h2 id={titleId}>{initial ? 'Edit reminder' : 'New reminder'}</h2><button type="button" onClick={close} aria-label="Close reminder editor">×</button></div>
        {taskTitle ? <p className={styles.linkedTask}>Task: {taskTitle}</p> : <p className={styles.linkedTask}>Standalone reminder</p>}
        <form onSubmit={submit} className={styles.form} noValidate>
          <label htmlFor={dateId}>Date<input id={dateId} name="reminder-date" ref={dateRef} type="date" value={date} onChange={(event) => { setDate(event.target.value); setDateError(null); }} required aria-invalid={dateError ? true : undefined} aria-describedby={dateError ? `${dateId}-error` : undefined} /></label>{dateError && <p id={`${dateId}-error`} className={styles.error} role="alert">{dateError}</p>}
          <label htmlFor={timeId}>Time<input id={timeId} name="reminder-time" ref={timeRef} type="time" value={time} onChange={(event) => { setTime(event.target.value); setTimeError(null); }} required aria-invalid={timeError ? true : undefined} aria-describedby={timeError ? `${timeId}-error` : undefined} /></label>{timeError && <p id={`${timeId}-error`} className={styles.error} role="alert">{timeError}</p>}
          <label htmlFor={zoneId}>Time zone<input id={zoneId} name="reminder-time-zone" ref={zoneRef} value={timeZone} autoComplete="off" inputMode="text" spellCheck={false} onChange={(event) => { setTimeZone(event.target.value); setZoneError(null); }} required aria-invalid={zoneError ? true : undefined} aria-describedby={`${zoneId}-help${zoneError ? ` ${zoneId}-error` : ''}`} /></label><span id={`${zoneId}-help`}>Use an IANA time zone, for example Asia/Tashkent.</span>{zoneError && <p id={`${zoneId}-error`} className={styles.error} role="alert">{zoneError}</p>}
          <label>Repeat<select name="reminder-cadence" value={cadence} onChange={(event) => { setCadence(event.target.value as ReminderCadence); setFormError(null); }}><option value="once">Once</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></label>
          {formError && <p ref={errorRef} tabIndex={-1} className={styles.error} role="alert">{formError}</p>}
          <div className={styles.editorActions}><button type="button" onClick={close}>Cancel</button><button type="submit">Save reminder</button></div>
        </form>
    </dialog>
  );
}
