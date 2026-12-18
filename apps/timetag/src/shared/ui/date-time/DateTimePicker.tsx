'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarIcon, ChevronDownIcon, CloseIcon } from '@/shared/icons';
import { parseCalendarDateInput } from '@/domain/calendar-date-input';
import { formatLocalDateTimeInput, parseLocalDateTimeInput } from '@/domain/task.date';
import styles from './DateTimePicker.module.css';

type Labels = Partial<Record<'chooseDateTime' | 'chooseDate' | 'previousMonth' | 'nextMonth' | 'time' | 'hour' | 'minute' | 'second' | 'enterLocalDateTime' | 'invalidLocal' | 'clear' | 'cancel' | 'today' | 'apply', string>>;

export interface DateTimePickerProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: React.RefObject<HTMLButtonElement | null>;
  invalid?: boolean;
  describedBy?: string;
  /** @deprecated Use an explicit applyLabel. Retained while callers migrate. */
  required?: boolean;
  /** The zone whose calendar day is meant by Today. This picker performs no instant conversion. */
  timeZone?: string;
  /** Reminder schedules are minute precise. Deadline schedules retain seconds. */
  precision?: 'minute' | 'second';
  /** A compact calendar that changes the date while leaving the caller's time untouched. */
  dateOnly?: boolean;
  /** Deadline editors may present their manual date portion in the interface language. */
  localizedManualDate?: boolean;
  /** A surrounding editor can keep its own visible text field and use this as a calendar shortcut. */
  iconOnly?: boolean;
  /** Renders the calendar inside an enclosing popup so its footer remains in that popup's scroll area. */
  inline?: boolean;
  /** An opt-in compact presentation for fields that reserve the trailing edge for the calendar affordance. */
  trailingCalendarIcon?: boolean;
  className?: string;
  applyLabel?: string;
  labels?: Labels;
  /** For a picker nested in another popup, restore focus to that popup's real launcher. */
  onRequestClose?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Calendar presentation only; omitted callers retain Monday-first grids. */
  weekStart?: 'monday' | 'sunday';
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };
type CalendarMonth = Pick<LocalParts, 'year' | 'month'>;
type ManualCalendarParts = Pick<LocalParts, 'year' | 'month' | 'day'> & Partial<Pick<LocalParts, 'hour' | 'minute' | 'second'>>;

const pad = (value: number) => String(value).padStart(2, '0');
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const weekdayOffset = (day: number, weekStart: 'monday' | 'sunday') => (day - (weekStart === 'monday' ? 1 : 0) + 7) % 7;

function parseLocal(value: string): LocalParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '00'] = match;
  const parsed = { year: Number(year), month: Number(month), day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) };
  if (parsed.month < 1 || parsed.month > 12 || parsed.day < 1 || parsed.day > daysInMonth(parsed.year, parsed.month)) return null;
  if (parsed.hour > 23 || parsed.minute > 59 || parsed.second > 59) return null;
  return parsed;
}

function toLocal(parts: LocalParts, precision: DateTimePickerProps['precision']) {
  const base = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
  return precision === 'second' ? `${base}:${pad(parts.second)}` : base;
}

function partsNow(timeZone?: string): LocalParts {
  try {
    const source = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts();
    const read = (type: Intl.DateTimeFormatPartTypes) => Number(source.find((part) => part.type === type)?.value ?? 0);
    return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute'), second: read('second') };
  } catch {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(), hour: now.getHours(), minute: now.getMinutes(), second: now.getSeconds() };
  }
}

function monthShift(month: CalendarMonth, amount: number): CalendarMonth {
  const shifted = new Date(Date.UTC(month.year, month.month - 1 + amount, 1));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1 };
}

function localDate(parts: LocalParts) { return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`; }

function parseManualCalendarParts(value: string, language: string | undefined): ManualCalendarParts | null {
  const match = /^(.*?)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!match) return null;
  const [, rawDate, rawHour, rawMinute, rawSecond] = match;
  const date = parseCalendarDateInput(rawDate, language);
  if (!date) return null;
  const [year, month, day] = date.split('-').map(Number);
  const time = {
    ...(rawHour !== undefined && Number(rawHour) <= 23 ? { hour: Number(rawHour) } : {}),
    ...(rawMinute !== undefined && Number(rawMinute) <= 59 ? { minute: Number(rawMinute) } : {}),
    ...(rawSecond !== undefined && Number(rawSecond) <= 59 ? { second: Number(rawSecond) } : {}),
  };
  return { year, month, day, ...time };
}

/** App-owned ISO-local picker. Target-date validation stays with the owning task or reminder contract. */
export function DateTimePicker({
  id, label, value, onChange, inputRef, invalid = false, describedBy, timeZone, precision = 'second', dateOnly = false, localizedManualDate = false, iconOnly = false, inline = false, trailingCalendarIcon = false, className = '', applyLabel, labels = {}, onRequestClose, open: controlledOpen, onOpenChange, weekStart = 'monday',
}: DateTimePickerProps) {
  const { t, i18n } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const initial = parseLocal(value) ?? partsNow(timeZone);
  const [month, setMonth] = useState<CalendarMonth>({ year: initial.year, month: initial.month });
  const [draft, setDraft] = useState<LocalParts>(initial);
  const [manualValue, setManualValue] = useState(() => toLocal(initial, precision));
  const [manualLanguage, setManualLanguage] = useState(() => i18n.resolvedLanguage ?? i18n.language);
  const [manualError, setManualError] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const manualRef = useRef<HTMLInputElement>(null);
  const dayRefs = useRef(new Map<string, HTMLButtonElement>());
  const titleId = useId();
  const errorId = useId();
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const triggerRef = inputRef ?? localTriggerRef;
  const text = (key: keyof Labels, fallback: string) => labels[key] ?? t(`dateTime.${key}`, { defaultValue: fallback });
  const setOpen = (next: boolean) => { if (controlledOpen === undefined) setUncontrolledOpen(next); onOpenChange?.(next); };
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      if (onRequestClose) onRequestClose();
      else triggerRef.current?.focus();
    });
  };
  const format = (parts: LocalParts) => toLocal(parts, precision);
  const currentLanguage = i18n.resolvedLanguage ?? i18n.language;
  const formatManual = (parts: LocalParts, language = currentLanguage) => localizedManualDate ? formatLocalDateTimeInput(format(parts), language) : format(parts);
  const parseManual = (manual: string, language = manualLanguage) => {
    const normalized = localizedManualDate
      ? parseLocalDateTimeInput(manual, language, format(draft))
      : manual;
    return normalized ? parseLocal(normalized) : null;
  };
  const localizedDraft = localizedManualDate && manualLanguage !== currentLanguage ? parseManual(manualValue) : null;
  const displayedManual = localizedDraft ? formatManual(localizedDraft) : manualValue;
  const changeManual = (value: string) => {
    setManualValue(value);
    setManualLanguage(currentLanguage);
    setManualError(false);
    const next = parseManual(value, currentLanguage);
    if (next) {
      setDraft(next);
      setMonth({ year: next.year, month: next.month });
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const next = parseLocal(value) ?? partsNow(timeZone);
    setDraft(next);
    setManualValue(formatManual(next));
    setManualLanguage(currentLanguage);
    setManualError(false);
    setMonth({ year: next.year, month: next.month });
    requestAnimationFrame(() => {
      // Inline pickers live in scrollable editor panels. Reveal the staged
      // calendar before moving focus inside its grid.
      // This is deliberately a visual scroll only: it does not commit draft
      // values or move keyboard focus away from the selected day.
      if (dateOnly || inline) panelRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const selectedDay = dayRefs.current.get(localDate(next));
      if (selectedDay) selectedDay.focus();
      else manualRef.current?.focus();
    });
    // Opening deliberately starts a new draft. Parent renders must not overwrite active typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!panelRef.current?.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, triggerRef]);

  const cells = useMemo(() => {
    const first = new Date(Date.UTC(month.year, month.month - 1, 1)).getUTCDay();
    const start = weekdayOffset(first, weekStart);
    const total = daysInMonth(month.year, month.month);
    return Array.from({ length: 42 }, (_, index) => index >= start && index < start + total ? index - start + 1 : null);
  }, [month, weekStart]);
  const calendarLabel = new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(month.year, month.month - 1, 1)));
  const weekDays = Array.from({ length: 7 }, (_, index) => new Intl.DateTimeFormat(i18n.language, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, (weekStart === 'monday' ? index : index + 6) + 1))));
  const today = partsNow(timeZone);
  const displayValue = value
    ? (dateOnly ? value.slice(0, 10) : localizedManualDate ? formatLocalDateTimeInput(value, i18n.resolvedLanguage ?? i18n.language) : `${value.slice(0, 10)} ${value.slice(11)}`)
    : text(dateOnly ? 'chooseDate' : 'chooseDateTime', dateOnly ? 'Choose date' : 'Choose date and time');
  const update = (patch: Partial<LocalParts>) => {
    const typed = parseManualCalendarParts(manualValue, manualLanguage);
    const next = { ...draft, ...typed, ...patch };
    if (next.day > daysInMonth(next.year, next.month)) next.day = daysInMonth(next.year, next.month);
    setDraft(next);
    // Keep an invalid typed calendar day visible. Updating a time spinner must
    // not turn it into the previous valid draft and make that date look saved.
    if (typed) {
      setMonth({ year: next.year, month: next.month });
      setManualValue(formatManual(next, manualLanguage));
    }
    setManualError(false);
  };
  const selectDate = (year: number, nextMonth: number, day: number, focus = true) => {
    const next = { ...draft, year, month: nextMonth, day: Math.min(day, daysInMonth(year, nextMonth)) };
    setMonth({ year, month: nextMonth });
    setDraft(next);
    setManualValue(formatManual(next, manualLanguage));
    setManualError(false);
    if (focus) requestAnimationFrame(() => dayRefs.current.get(localDate(next))?.focus());
  };
  const moveDate = (offset: number, origin = draft) => {
    const current = new Date(Date.UTC(origin.year, origin.month - 1, origin.day + offset));
    selectDate(current.getUTCFullYear(), current.getUTCMonth() + 1, current.getUTCDate());
  };
  const onCalendarKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const [year, month, day] = event.currentTarget.dataset.date?.split('-').map(Number) ?? [];
    const focused = year && month && day ? { ...draft, year, month, day } : draft;
    if (event.key === 'ArrowLeft') { event.preventDefault(); moveDate(-1, focused); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); moveDate(1, focused); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveDate(-7, focused); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); moveDate(7, focused); }
    else if (event.key === 'Home') { event.preventDefault(); moveDate(-weekdayOffset(new Date(Date.UTC(focused.year, focused.month - 1, focused.day)).getUTCDay(), weekStart), focused); }
    else if (event.key === 'End') { event.preventDefault(); moveDate(6 - weekdayOffset(new Date(Date.UTC(focused.year, focused.month - 1, focused.day)).getUTCDay(), weekStart), focused); }
    else if (event.key === 'PageUp') { event.preventDefault(); const next = monthShift({ year: focused.year, month: focused.month }, event.shiftKey ? -12 : -1); selectDate(next.year, next.month, focused.day); }
    else if (event.key === 'PageDown') { event.preventDefault(); const next = monthShift({ year: focused.year, month: focused.month }, event.shiftKey ? 12 : 1); selectDate(next.year, next.month, focused.day); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  };
  const apply = () => {
    const parsed = dateOnly ? draft : parseManual(manualValue);
    if (!parsed) { setManualError(true); manualRef.current?.focus(); return; }
    onChange(format(parsed));
    close();
  };
  const currentToday = () => {
    const current = partsNow(timeZone);
    const next = dateOnly ? { ...draft, year: current.year, month: current.month, day: current.day } : current;
    setMonth({ year: next.year, month: next.month });
    setDraft(next);
    setManualValue(formatManual(next, manualLanguage));
    setManualError(false);
  };
  const draftInMonth = draft.year === month.year && draft.month === month.month;
  const tabbableDay = draftInMonth ? draft.day : Math.min(draft.day, daysInMonth(month.year, month.month));

  return <div className={`${styles.root} ${dateOnly ? styles.dateOnlyRoot : ''} ${inline ? styles.inlineRoot : ''} ${className}`} data-invalid={invalid || undefined}>
    <label className="sr-only" htmlFor={id}>{label}</label>
    <button id={id} ref={triggerRef} type="button" className={styles.trigger} data-invalid={invalid || undefined} aria-expanded={isOpen} aria-haspopup="dialog" aria-describedby={describedBy} onClick={() => setOpen(!isOpen)}>
      {iconOnly ? <CalendarIcon size="sm" aria-hidden /> : trailingCalendarIcon ? <><span>{displayValue}</span><CalendarIcon className={styles.trailingCalendarIcon} size="sm" aria-hidden /></> : <><CalendarIcon size="sm" aria-hidden /><span>{displayValue}</span><ChevronDownIcon size="xs" aria-hidden /></>}
    </button>
    {isOpen && <div ref={panelRef} className={`${styles.panel} ${dateOnly ? styles.dateOnlyPanel : ''} ${inline ? styles.inlinePanel : ''}`} role="dialog" aria-modal="false" {...(dateOnly ? { 'aria-label': label } : { 'aria-labelledby': titleId })} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      const isTimeSpinner = event.target instanceof HTMLInputElement && event.target.type === 'number';
      if (event.key === 'Enter' && isTimeSpinner) { event.preventDefault(); event.stopPropagation(); }
      if (event.key === 'Enter' && event.target === manualRef.current) { event.preventDefault(); event.stopPropagation(); apply(); }
    }}>
      {dateOnly ? (
        <header>
          <h2 aria-live="polite">{calendarLabel}</h2>
          <div>
            <button type="button" onClick={() => setMonth((current) => monthShift(current, -1))} aria-label={text('previousMonth', t('timer.previousMonth'))}>‹</button>
            <button type="button" onClick={() => setMonth((current) => monthShift(current, 1))} aria-label={text('nextMonth', t('timer.nextMonth'))}>›</button>
          </div>
        </header>
      ) : (
        <header className={styles.timedHeader}>
          <div className={styles.titleRow}>
            <h2 id={titleId}>{label}</h2>
            <button type="button" onClick={close} aria-label={t('common.close')}>
              <CloseIcon size="sm" aria-hidden />
            </button>
          </div>
          <div className={styles.monthNavigation}>
            <button type="button" className={styles.previousMonth} onClick={() => setMonth((current) => monthShift(current, -1))} aria-label={text('previousMonth', t('timer.previousMonth'))}>
              <ChevronDownIcon size="xs" aria-hidden />
            </button>
            <p aria-live="polite">{calendarLabel}</p>
            <button type="button" className={styles.nextMonth} onClick={() => setMonth((current) => monthShift(current, 1))} aria-label={text('nextMonth', t('timer.nextMonth'))}>
              <ChevronDownIcon size="xs" aria-hidden />
            </button>
          </div>
        </header>
      )}
      <div className={styles.weekdays} aria-hidden>{weekDays.map((name, index) => <span key={`${name}-${index}`}>{name}</span>)}</div>
      <div className={styles.calendar} role="grid" aria-label={calendarLabel}>
        {Array.from({ length: 6 }, (_, row) => <div key={row} role="row">{cells.slice(row * 7, row * 7 + 7).map((day, column) => {
          const key = `${row}-${column}`;
          if (day === null) return <span key={key} role="gridcell" aria-disabled="true" />;
          const selected = draft.year === month.year && draft.month === month.month && draft.day === day;
          const isToday = today.year === month.year && today.month === month.month && today.day === day;
          const date = `${month.year}-${pad(month.month)}-${pad(day)}`;
          return <button key={key} ref={(node) => { if (node) dayRefs.current.set(date, node); else dayRefs.current.delete(date); }} type="button" role="gridcell" aria-selected={selected} aria-current={isToday ? 'date' : undefined} tabIndex={tabbableDay === day ? 0 : -1} data-date={date} className={`${selected ? styles.selectedDay : ''} ${isToday ? styles.today : ''}`} onKeyDown={onCalendarKeyDown} onClick={() => selectDate(month.year, month.month, day, false)}>{day}</button>;
        })}</div>)}
      </div>
      {!dateOnly && <div className={styles.time} aria-label={text('time', 'Time')}>
        <label>{text('hour', t('timer.hour'))}<input type="number" min="0" max="23" value={pad(draft.hour)} onChange={(event) => update({ hour: Math.min(23, Math.max(0, Number(event.target.value) || 0)) })} /></label>
        <span>:</span><label>{text('minute', t('timer.minute'))}<input type="number" min="0" max="59" value={pad(draft.minute)} onChange={(event) => update({ minute: Math.min(59, Math.max(0, Number(event.target.value) || 0)) })} /></label>
        {precision === 'second' && <><span>:</span><label>{text('second', t('timer.second'))}<input type="number" min="0" max="59" value={pad(draft.second)} onChange={(event) => update({ second: Math.min(59, Math.max(0, Number(event.target.value) || 0)) })} /></label></>}
      </div>}
      {!dateOnly && <><label className={styles.manual}>{text('enterLocalDateTime', t('dateTime.manual', { defaultValue: 'Date and time' }))}<input ref={manualRef} type="text" inputMode="numeric" value={displayedManual} onChange={(event) => changeManual(event.target.value)} aria-invalid={manualError || undefined} aria-describedby={manualError ? errorId : undefined} aria-label={text('enterLocalDateTime', 'Enter local date and time')} /></label>
      {manualError && <p id={errorId} className={styles.error} role="alert">{text('invalidLocal', 'Enter a valid local date and time.')}</p>}</>}
      <footer className={styles.footer}>{dateOnly ? <button type="button" onClick={close}>{text('cancel', t('common.cancel'))}</button> : <button type="button" onClick={() => { onChange(''); close(); }}>{text('clear', t('timer.clear'))}</button>}<button type="button" onClick={currentToday}>{text('today', t('common.today'))}</button><button type="button" className={styles.apply} onClick={apply}>{applyLabel ?? text('apply', 'Apply')}</button></footer>
    </div>}
  </div>;
}
