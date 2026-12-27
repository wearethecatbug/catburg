'use client';

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { buildReminderSchedule, previewFutureOccurrences, type MissingDatePolicy, type ReminderCadence, type ReminderRecord } from '@/domain/reminder.contract';
import { generateId } from '@/domain/helpers';
import { ThemedSelect, type ThemedSelectOption } from '@/shared/ui';
import { DateTimePicker } from '@/shared/ui/date-time/DateTimePicker';
import { reminderText } from '@/features/language/reminderResources';
import { useRegionalPreferences } from '@/features/settings/useRegionalPreferences';
import { buildReminderDraft, MAX_REMINDER_TITLE_LENGTH } from './reminder-editor.model';
import { formatReminderDateInput, futureReminderDefaults, normalizeReminderTime, parseReminderDateInput } from './reminder-date-time';
import styles from './Reminders.module.css';

export interface ReminderTaskOption { id: string; title: string; }
export interface ReminderDateDraft { value: string; language: string; }
export interface ReminderEditorDraft {
  title: string;
  taskId: string;
  date: string;
  dateDraft: ReminderDateDraft | null;
  time: string;
  timeZone: string;
  zoneChoice: string;
  cadence: ReminderCadence;
  missingDatePolicy: MissingDatePolicy;
}

interface Props {
  reminder?: ReminderRecord;
  taskId?: string;
  taskTitle?: string;
  tasks: readonly ReminderTaskOption[];
  onSave: (record: ReminderRecord, preservesDeliveryReceipt: boolean) => boolean;
  onClose: () => void;
  /** The task composer is deliberately compact; other callers show the full inline editor. */
  variant?: 'composer' | 'inline';
  composerModeControl?: ReactNode;
  formId?: string;
  taskLinkLocked?: boolean;
  initialDraft?: ReminderEditorDraft;
  onDraftChange?: (draft: ReminderEditorDraft) => void;
}

const timeZones = ['Asia/Tashkent', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'] as const;

function todayInZone(timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts();
    const read = (name: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === name)?.value ?? '';
    return `${read('year')}-${read('month')}-${read('day')}`;
  } catch { return new Date().toISOString().slice(0, 10); }
}

function isKnownTimeZone(value: string) { return timeZones.includes(value as (typeof timeZones)[number]); }

export function ReminderEditor({ reminder, taskId, taskTitle, tasks, onSave, onClose, variant = 'inline', composerModeControl, formId, taskLinkLocked = false, initialDraft, onDraftChange }: Props) {
  const { i18n } = useTranslation();
  const { weekStart } = useRegionalPreferences();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const text = reminderText(language);
  const initial = reminder?.kind === 'scheduled' ? reminder : undefined;
  const isComposer = variant === 'composer';
  const initialHasFixedCalendarAnchor = initial?.schedule.cadence === 'monthly' || initial?.schedule.cadence === 'yearly';
  const initialAnchorDate = initialHasFixedCalendarAnchor ? initial.schedule.anchorDate ?? initial.schedule.localDate : initial?.schedule.localDate;
  const defaultZone = initialDraft?.timeZone ?? initial?.schedule.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const [newReminderDefaults] = useState(() => initial ? undefined : futureReminderDefaults(defaultZone));
  const [title, setTitle] = useState(initialDraft?.title ?? initial?.title ?? taskTitle ?? '');
  const [selectedTaskId, setSelectedTaskId] = useState(initialDraft?.taskId ?? initial?.taskId ?? taskId ?? '');
  const [date, setDate] = useState(initialDraft?.date ?? initialAnchorDate ?? newReminderDefaults?.date ?? todayInZone(defaultZone));
  const [dateDraft, setDateDraft] = useState<ReminderDateDraft | null>(initialDraft?.dateDraft ?? null);
  const [time, setTime] = useState(initialDraft?.time ?? initial?.schedule.localTime ?? newReminderDefaults?.time ?? '');
  const [timeZone, setTimeZone] = useState(defaultZone);
  const [zoneChoice, setZoneChoice] = useState(initialDraft?.zoneChoice ?? (isKnownTimeZone(defaultZone) ? defaultZone : 'custom'));
  const [cadence, setCadence] = useState<ReminderCadence>(initialDraft?.cadence ?? initial?.schedule.cadence ?? 'once');
  const [missingDatePolicy, setMissingDatePolicy] = useState<MissingDatePolicy>(initialDraft?.missingDatePolicy ?? initial?.schedule.missingDatePolicy ?? 'skip');
  const [formError, setFormError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [zoneError, setZoneError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const zoneRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const hasAppliedInitialFocus = useRef(false);
  const headingId = useId();
  const titleId = useId();
  const dateId = useId();
  const timeId = useId();
  const zoneId = useId();

  // React can replay passive effects when this retained editor moves with the
  // filtered task list. Initial focus belongs to a newly opened editor only.
  useEffect(() => {
    if (hasAppliedInitialFocus.current) return;
    hasAppliedInitialFocus.current = true;
    titleRef.current?.focus();
  }, []);

  useEffect(() => {
    onDraftChange?.({ title, taskId: selectedTaskId, date, dateDraft, time, timeZone, zoneChoice, cadence, missingDatePolicy });
  }, [cadence, date, dateDraft, missingDatePolicy, onDraftChange, selectedTaskId, time, timeZone, title, zoneChoice]);
  useEffect(() => { if (formError) errorRef.current?.focus(); }, [formError]);

  const cadenceOptions = useMemo<readonly ThemedSelectOption[]>(() => [
    { value: 'once', label: text.reminder.once }, { value: 'daily', label: text.reminder.daily },
    { value: 'weekly', label: text.reminder.weekly }, { value: 'monthly', label: text.reminder.monthly },
    { value: 'monthly-last-day', label: text.reminder.lastDayOfMonth }, { value: 'yearly', label: text.reminder.yearly },
  ], [text]);
  const taskOptions = useMemo<readonly ThemedSelectOption[]>(() => [
    { value: '', label: text.reminder.noLinkedTask }, ...tasks.map((task) => ({ value: task.id, label: task.title })),
  ], [tasks, text]);
  const timeZoneOptions = useMemo<readonly ThemedSelectOption[]>(() => [
    ...timeZones.map((value) => ({ value, label: value })), { value: 'custom', label: text.reminder.customTimeZone },
  ], [text]);
  const missingDateOptions = useMemo<readonly ThemedSelectOption[]>(() => [
    { value: 'skip', label: cadence === 'yearly' ? text.reminder.skipMissingYear : text.reminder.skipMissingMonth },
    { value: 'last-day', label: cadence === 'yearly' ? text.reminder.useFebruary28 : text.reminder.useLastDay },
  ], [cadence, text]);
  const parsedDraftDate = dateDraft && parseReminderDateInput(dateDraft.value, dateDraft.language);
  const displayedDate = dateDraft
    ? parsedDraftDate && dateDraft.language !== language ? formatReminderDateInput(parsedDraftDate, language) : dateDraft.value
    : formatReminderDateInput(date, language);
  const normalizedInputDate = dateDraft === null ? date : parsedDraftDate;
  const pickerDate = normalizedInputDate ?? date;
  const selectedDay = Number(normalizedInputDate?.slice(8, 10));
  const needsMissingDatePolicy = (cadence === 'monthly' && selectedDay >= 29) || (cadence === 'yearly' && normalizedInputDate?.slice(5) === '02-29');
  const preservesExistingCalendarOccurrence = initialHasFixedCalendarAnchor && cadence === initial?.schedule.cadence && normalizedInputDate === initialAnchorDate;
  const scheduleLocalDate = normalizedInputDate && (preservesExistingCalendarOccurrence ? initial.schedule.localDate : normalizedInputDate);
  const scheduleAnchorDate = normalizedInputDate && (cadence === 'monthly' || cadence === 'yearly') ? normalizedInputDate : undefined;
  const changedMissingDatePolicy = initial !== undefined
    && (cadence === 'monthly' || cadence === 'yearly')
    && initial.schedule.cadence === cadence
    && initial.schedule.missingDatePolicy !== missingDatePolicy;
  const previewLocalDate = changedMissingDatePolicy && scheduleAnchorDate !== undefined
    ? scheduleAnchorDate
    : scheduleLocalDate;
  const unchangedSchedule = initial !== undefined
    && initial.schedule.cadence === cadence
    && initial.schedule.localDate === scheduleLocalDate
    && initial.schedule.localTime === time
    && initial.schedule.timeZone === timeZone
    && initial.schedule.anchorDate === scheduleAnchorDate
    && initial.schedule.missingDatePolicy === (cadence === 'monthly' || cadence === 'yearly' ? missingDatePolicy : undefined);
  const preview = useMemo(() => {
    if (!previewLocalDate || !time || !timeZone) return [];
    try {
      const nowIso = new Date().toISOString();
      if (initial && unchangedSchedule) return previewFutureOccurrences(initial.schedule, nowIso);
      const schedule = buildReminderSchedule({ cadence, localDate: previewLocalDate, localTime: time, timeZone, ...(scheduleAnchorDate === undefined ? {} : { anchorDate: scheduleAnchorDate, missingDatePolicy }) }, nowIso);
      return schedule ? previewFutureOccurrences(schedule, nowIso) : [];
    } catch { return []; }
  }, [cadence, initial, missingDatePolicy, previewLocalDate, scheduleAnchorDate, time, timeZone, unchangedSchedule]);
  const formatPreviewOccurrence = (instant: string) => new Intl.DateTimeFormat(language, {
    dateStyle: 'medium', timeStyle: 'short', timeZone,
  }).format(new Date(instant));
  const cadenceLabel = text.reminder[cadence === 'monthly-last-day' ? 'lastDayOfMonth' : cadence];
  const selectedMissingDateOption = missingDateOptions.find((option) => option.value === missingDatePolicy)?.label;
  const missingDateResolution = needsMissingDatePolicy && selectedMissingDateOption
    ? `${cadence === 'yearly' ? text.reminder.ifDateMissingYear : text.reminder.ifDateMissingMonth} — ${selectedMissingDateOption}`
    : undefined;
  const previewSummary = preview[0]
    ? text.reminder.recurrenceSummary(cadenceLabel, timeZone, formatPreviewOccurrence(preview[0].nextOccurrenceAt), missingDateResolution)
    : null;

  const submit = () => {
    setFormError(null); setTitleError(null); setDateError(null); setTimeError(null); setZoneError(null);
    if (!title.trim()) { setTitleError(text.reminder.missingTitle); titleRef.current?.focus(); return; }
    if (title.trim().length > MAX_REMINDER_TITLE_LENGTH && title !== initial?.title) { setTitleError(text.reminder.titleTooLong); titleRef.current?.focus(); return; }
    if (!scheduleLocalDate) { setDateError(text.reminder.invalidDate); dateRef.current?.focus(); return; }
    const normalizedTime = normalizeReminderTime(time);
    if (!normalizedTime) { setTimeError(text.reminder.invalidTime); timeRef.current?.focus(); return; }
    if (normalizedTime !== time) setTime(normalizedTime);
    if (!timeZone) { setZoneError(text.reminder.missingTimeZone); zoneRef.current?.focus(); return; }
    try { new Intl.DateTimeFormat(undefined, { timeZone }); } catch { setZoneError(text.reminder.invalidTimeZone); zoneRef.current?.focus(); return; }
    const result = buildReminderDraft({
      id: initial?.id ?? generateId(), title, ...(selectedTaskId ? { taskId: selectedTaskId } : {}), cadence,
      ...(cadence === 'monthly' || cadence === 'yearly' ? { missingDatePolicy } : {}), localDate: scheduleLocalDate, localTime: normalizedTime, timeZone,
      ...(scheduleAnchorDate === undefined ? {} : { anchorDate: scheduleAnchorDate }), nowIso: new Date().toISOString(), idempotencyKey: generateId(),
    }, initial);
    if (!result.ok) {
      if (result.message === 'A reminder title is too long.') { setTitleError(text.reminder.titleTooLong); titleRef.current?.focus(); return; }
      setDateError(text.reminder.invalidFuture); dateRef.current?.focus(); return;
    }
    if (!onSave(result.reminder, result.preservesDeliveryReceipt)) { setFormError(text.reminder.saveFailed); return; }
    close();
  };
  const close = () => { onClose(); };

  return <section className={`${styles.editor} ${styles.inlineEditor}${isComposer ? ` ${styles.composerEditor}` : ''}`} role="region" aria-labelledby={headingId} onKeyDown={(event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    {!isComposer && <div className={styles.editorHeading}><h2 id={headingId}>{initial ? text.reminder.editReminder : text.reminder.newReminder}</h2><button type="button" onClick={close} aria-label={text.reminder.closeEditor}>×</button></div>}
    {isComposer && <h2 id={headingId} className="sr-only">{initial ? text.reminder.editReminder : text.reminder.newReminder}</h2>}
    <form id={formId} className={styles.form} aria-label={initial ? text.reminder.editReminder : text.reminder.newReminder} onSubmit={(event) => { event.preventDefault(); submit(); }} noValidate>
      {isComposer ? <div className={styles.composerToolbar}>
        <label className="sr-only" htmlFor={titleId}>{text.reminder.title}</label>
        <input id={titleId} ref={titleRef} name="reminder-title" value={title} onChange={(event) => { setTitle(event.target.value); setTitleError(null); }} placeholder={text.reminder.title} required aria-invalid={titleError ? true : undefined} aria-describedby={titleError ? `${titleId}-error` : undefined} />
        <div className={styles.composerModeControl}>{composerModeControl}</div>
        <button type="submit">{text.reminder.saveReminder}</button>
      </div> : <label htmlFor={titleId}>{text.reminder.title}<input id={titleId} ref={titleRef} name="reminder-title" value={title} onChange={(event) => { setTitle(event.target.value); setTitleError(null); }} required aria-invalid={titleError ? true : undefined} aria-describedby={titleError ? `${titleId}-error` : undefined} /></label>}
      {titleError && <p id={`${titleId}-error`} className={styles.error} role="alert">{titleError}</p>}
      <div className={styles.dateTimeFields}>
        <div className={styles.dateField}><label htmlFor={dateId}>{text.reminder.date}<input id={dateId} name="reminder-date" ref={dateRef} type="text" inputMode="numeric" placeholder={language.toLowerCase().startsWith('ru') ? 'ДД.ММ.ГГГГ' : 'YYYY-MM-DD'} value={displayedDate} onBlur={() => { if (normalizedInputDate) { setDate(normalizedInputDate); setDateDraft(null); } }} onChange={(event) => { setDateDraft({ value: event.target.value, language }); setDateError(null); }} required aria-invalid={dateError ? true : undefined} aria-describedby={dateError ? `${dateId}-error` : undefined} /></label>
          <div className={styles.themedPicker}><DateTimePicker id={`${dateId}-picker`} label={text.picker.chooseDate} value={pickerDate ? `${pickerDate}T${normalizeReminderTime(time) ?? '00:00'}` : ''} inputRef={pickerRef} invalid={Boolean(dateError)} timeZone={timeZone} precision="minute" dateOnly applyLabel={text.picker.apply} labels={text.picker} onChange={(value) => { setDate(value.slice(0, 10)); setDateDraft(null); setDateError(null); }} weekStart={weekStart} /></div>
        </div>
        <label htmlFor={timeId}>{text.reminder.time}<input id={timeId} name="reminder-time" ref={timeRef} type="text" inputMode="numeric" placeholder="HH:MM" value={time} onFocus={(event) => event.currentTarget.select()} onBlur={() => { const normalized = normalizeReminderTime(time); if (normalized) setTime(normalized); }} onChange={(event) => { setTime(event.target.value); setTimeError(null); }} required aria-invalid={timeError ? true : undefined} aria-describedby={timeError ? `${timeId}-error` : undefined} /></label>
      </div>
      {dateError && <p id={`${dateId}-error`} className={styles.error} role="alert">{dateError}</p>}
      {timeError && <p id={`${timeId}-error`} className={styles.error} role="alert">{timeError}</p>}
      <p className={styles.footnote}>{text.reminder.openTabFootnote}</p>
      {previewSummary && <section className={styles.previewSummary} aria-label={text.reminder.nextOccurrences}>
        <p>{previewSummary}</p>
        <details className={styles.preview}>
          <summary>{text.reminder.nextOccurrences}</summary>
          <ol>{preview.map((occurrence) => <li key={occurrence.nextOccurrenceAt}>{formatPreviewOccurrence(occurrence.nextOccurrenceAt)}</li>)}</ol>
        </details>
      </section>}
      <details className={styles.optionalFields} open={!isComposer}>
        <summary>{text.reminder.options}</summary>
        <div className={styles.optionalFieldsContent}>
          {taskLinkLocked ? <p className={styles.linkedTask}>{text.reminder.linkedTask}: {taskTitle}</p> : <label className={styles.repeat}>{text.reminder.linkedTaskOptional}<ThemedSelect ariaLabel={text.reminder.linkedTaskOptional} value={selectedTaskId} options={taskOptions} onValueChange={setSelectedTaskId} viewportPositioned /></label>}
          <div className={styles.selectPair}>
            <label className={styles.repeat}>{text.reminder.timeZone}<ThemedSelect ariaLabel={text.reminder.timeZone} value={zoneChoice} options={timeZoneOptions} onValueChange={(value) => { setZoneChoice(value); if (value !== 'custom') { setTimeZone(value); setZoneError(null); } }} viewportPositioned /></label>
            <label className={styles.repeat}>{text.reminder.repeat}<ThemedSelect ariaLabel={text.reminder.repeat} value={cadence} options={cadenceOptions} onValueChange={(value) => { setCadence(value as ReminderCadence); setFormError(null); }} viewportPositioned /></label>
          </div>
          {zoneChoice === 'custom' && <><label htmlFor={zoneId}>{text.reminder.customTimeZone}<input id={zoneId} name="reminder-time-zone" ref={zoneRef} value={timeZone} autoComplete="off" inputMode="text" spellCheck={false} onChange={(event) => { setTimeZone(event.target.value); setZoneError(null); }} required aria-invalid={zoneError ? true : undefined} aria-describedby={`${zoneId}-help${zoneError ? ` ${zoneId}-error` : ''}`} /></label><span id={`${zoneId}-help`} className={styles.help}>{text.reminder.timeZoneHelp}</span></>}{zoneError && <p id={`${zoneId}-error`} className={styles.error} role="alert">{zoneError}</p>}
          {needsMissingDatePolicy && <label className={styles.repeat}>{cadence === 'yearly' ? text.reminder.ifDateMissingYear : text.reminder.ifDateMissingMonth}<ThemedSelect ariaLabel={cadence === 'yearly' ? text.reminder.ifDateMissingYear : text.reminder.ifDateMissingMonth} value={missingDatePolicy} options={missingDateOptions} onValueChange={(value) => setMissingDatePolicy(value as MissingDatePolicy)} viewportPositioned /></label>}
        </div>
      </details>
      {formError && <p ref={errorRef} tabIndex={-1} className={styles.error} role="alert">{formError}</p>}
      <div className={styles.editorActions}><button type="button" onClick={close}>{text.picker.cancel}</button>{!isComposer && <button type="submit">{text.reminder.saveReminder}</button>}</div>
    </form>
  </section>;
}
