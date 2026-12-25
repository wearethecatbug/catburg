'use client';

import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReminderRecord, ScheduledReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import { nextFutureOccurrence } from '@/domain/reminder.contract';
import { getReminderObservation } from '@/features/notifications/notification-events';
import { BellIcon, TrashIcon } from '@/shared/icons';
import { reminderStatusText } from './reminder-editor.model';
import { reminderText } from '@/features/language/reminderResources';
import styles from './Reminders.module.css';

interface Props {
  reminders: readonly ReminderRecord[];
  remotePendingReminderKeys: ReadonlyMap<string, string>;
  actionError: string | null;
  getTaskById: (taskId: string) => Task | undefined;
  onCreate: () => void;
  onEdit: (record: ReminderRecord, trigger: HTMLButtonElement) => void;
  onToggle: (record: ReminderRecord, enabled: boolean, trigger: HTMLInputElement) => void;
  onDelete: (record: ReminderRecord, trigger: HTMLButtonElement) => void;
  onSnooze: (record: ReminderRecord, trigger: HTMLButtonElement) => void;
  newReminderRef: RefObject<HTMLButtonElement | null>;
  editor?: { content: ReactNode; recordId?: string };
}

interface OccurrenceDetail { label: string; instant?: string; }

interface ZonedDateParts { year: number; month: number; day: number; hour: number; minute: number; second: number; }

function zonedDateParts(value: Date, timeZone: string): ZonedDateParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(value);
  const numeric = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  return { year: numeric('year'), month: numeric('month'), day: numeric('day'), hour: numeric('hour'), minute: numeric('minute'), second: numeric('second') };
}

function dateKey(parts: Pick<ZonedDateParts, 'year' | 'month' | 'day'>): string {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Finds the next civil midnight in the schedule's own IANA zone. */
function nextMidnightInZone(now: number, timeZone: string): number {
  const current = zonedDateParts(new Date(now), timeZone);
  const target = Date.UTC(current.year, current.month - 1, current.day + 1);
  let instant = target;
  // Convert the target civil time through the zone offset twice so a DST
  // boundary between UTC midnight and local midnight is also resolved.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const observed = zonedDateParts(new Date(instant), timeZone);
    instant = target - (Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute, observed.second) - instant);
  }
  return instant > now ? instant : now + 60_000;
}

function formatOccurrenceTime(instant: string, now: number, locale: string, timeZone: string, text: ReturnType<typeof reminderText>): string {
  const target = new Date(instant);
  const targetParts = zonedDateParts(target, timeZone);
  const today = zonedDateParts(new Date(now), timeZone);
  const tomorrowDate = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const tomorrow = { year: tomorrowDate.getUTCFullYear(), month: tomorrowDate.getUTCMonth() + 1, day: tomorrowDate.getUTCDate() };
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(target);
  if (dateKey(targetParts) === dateKey(today)) return `${text.reminder.today}, ${time}`;
  if (dateKey(targetParts) === dateKey(tomorrow)) return `${text.reminder.tomorrow}, ${time}`;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(target);
}

function nextTime(record: ReminderRecord, now: number, text: ReturnType<typeof reminderText>): OccurrenceDetail {
  const copy = text.reminder;
  if (record.kind !== 'scheduled') return { label: copy.noScheduledDelivery };
  if (!record.enabled) return { label: copy.scheduleCancelled };
  if (record.remote.state === 'already-delivered') return { label: copy.alreadyDelivered };
  if (record.remote.state === 'failed') return { label: copy.deliveryUpdateFailed };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'cancel' || record.remote.pendingOperation === 'task-done' || record.remote.pendingOperation === 'task-delete')) return { label: copy.cancellationAwaiting };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'task-reopen' || record.remote.pendingOperation === 'task-undo-delete')) {
    const estimate = record.schedule.cadence === 'once' ? null : nextFutureOccurrence(record.schedule, new Date(now).toISOString());
    const next = estimate ?? (Date.parse(record.schedule.nextOccurrenceAt) > now ? record.schedule : null);
    return next ? { label: copy.estimatedNext, instant: next.nextOccurrenceAt } : { label: copy.restorationAwaiting };
  }
  if (record.snoozedUntil && Date.parse(record.snoozedUntil) > now) return { label: copy.snooze, instant: record.snoozedUntil };
  if (Date.parse(record.schedule.nextOccurrenceAt) <= now) return { label: record.remote.state === 'active' ? copy.awaitingScheduleUpdate : copy.awaitingConfirmation };
  return { label: record.remote.state === 'active' ? copy.estimatedNext : copy.awaitingConfirmation, instant: record.schedule.nextOccurrenceAt };
}

export function RemindersScreen({ reminders, remotePendingReminderKeys, actionError, getTaskById, onCreate, onEdit, onToggle, onDelete, onSnooze, newReminderRef, editor }: Props) {
  const { i18n } = useTranslation();
  const text = reminderText(i18n.resolvedLanguage ?? i18n.language);
  const [clockRevision, refreshClock] = useState(0);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const scheduled = reminders.filter((record): record is ScheduledReminderRecord => record.kind === 'scheduled' && !record.deleted);
  const reminderItems = scheduled.map((record) => ({ record, occurrence: nextTime(record, now, text) }));
  const nextRefreshAt = reminderItems.reduce<number | null>((earliest, { record, occurrence }) => {
    const instant = occurrence.instant === undefined ? Number.NaN : Date.parse(occurrence.instant);
    const occurrenceRefresh = Number.isFinite(instant) && instant > now ? instant : null;
    const midnightRefresh = nextMidnightInZone(now, record.schedule.timeZone);
    const candidate = occurrenceRefresh === null ? midnightRefresh : Math.min(occurrenceRefresh, midnightRefresh);
    return earliest === null || candidate < earliest ? candidate : earliest;
  }, null);
  useEffect(() => {
    if (nextRefreshAt === null) return undefined;
    const delay = Math.min(Math.max(1, nextRefreshAt - Date.now()), 2_147_483_647);
    const timer = window.setTimeout(() => refreshClock((revision) => revision + 1), delay);
    return () => window.clearTimeout(timer);
  }, [clockRevision, nextRefreshAt]);

  return <main className={styles.screen} aria-labelledby="reminders-heading">
    <div className={styles.screenHeading}><div><h2 id="reminders-heading">{text.reminder.screenTitle}</h2><p>{text.reminder.screenDescription}</p></div>{!editor && <div className={styles.screenActions}><button ref={newReminderRef} type="button" onClick={onCreate}><span aria-hidden="true">+</span>{text.reminder.newReminder}</button></div>}</div>
    {editor && editor.recordId === undefined ? editor.content : null}
    {actionError && <p className={styles.error} role="alert">{actionError}</p>}
    {scheduled.length === 0 ? <p className={styles.empty} role="status">{text.reminder.noReminders}</p> : <ul className={styles.list} aria-label={text.reminder.listLabel}>{reminderItems.map(({ record, occurrence }) => {
      const task = record.taskId === undefined ? undefined : getTaskById(record.taskId);
      const taskActionAvailable = record.taskId === undefined || task?.status === 'active';
      const terminalDelivery = record.remote.state === 'already-delivered' && record.schedule.cadence === 'once';
      const localDeliveryAvailable = record.remote.state === 'pending' && (record.remote.pendingOperation === 'create' || record.remote.pendingOperation === 'update')
        ? getReminderObservation(record, task ? [task] : [], nowIso) !== null
        : undefined;
      const editable = taskActionAvailable && !terminalDelivery && record.remote.pendingOperation !== 'cancel';
      // A past schedule alone is not proof of a new alert: recurring schedules
      // retain their original anchor. The durable observed occurrence is.
      const observedOccurrenceId = record.lastFiredOccurrenceId ?? (record.remote.state === 'already-delivered' ? record.remote.occurrenceId ?? `server:${record.id}:${record.schedule.nextOccurrenceAt}` : undefined);
      const due = record.enabled && taskActionAvailable && observedOccurrenceId !== undefined &&
        observedOccurrenceId !== record.snoozedForOccurrenceId && observedOccurrenceId !== record.snoozeConsumedOccurrenceId;
      const displayTitle = record.title || task?.title || text.reminder.standalone;
      const displayInstant = occurrence.instant ?? record.schedule.nextOccurrenceAt;
      const showOccurrenceState = Boolean(record.snoozedUntil && Date.parse(record.snoozedUntil) > now)
        || (record.remote.state === 'active' && Date.parse(record.schedule.nextOccurrenceAt) <= now);
      return <li key={record.id} className={styles.card}>
        <div className={styles.cardIcon} aria-hidden="true"><BellIcon size="sm" /></div>
        <div className={styles.cardCopy}><h3>{displayTitle}</h3><p><time dateTime={displayInstant}>{formatOccurrenceTime(displayInstant, now, i18n.resolvedLanguage ?? i18n.language, record.schedule.timeZone, text)}</time> · {record.schedule.timeZone} · {text.reminder[record.schedule.cadence === 'monthly-last-day' ? 'lastDayOfMonth' : record.schedule.cadence]}{record.taskId && <> · {task?.title ?? text.reminder.linkedTaskFallback}</>}</p>{showOccurrenceState && <p className={styles.deliveryState}>{occurrence.label}</p>}<p className={styles.status} role="status">{reminderStatusText(record, text.reminder, remotePendingReminderKeys, localDeliveryAvailable)}</p></div>
        <div className={styles.cardActions}>
          <label className={styles.toggle}><input type="checkbox" role="switch" checked={record.enabled} disabled={!taskActionAvailable} aria-label={`${record.enabled ? text.reminder.disable : text.reminder.enable}: ${displayTitle}`} onChange={(event) => onToggle(record, event.target.checked, event.currentTarget)} /><span>{record.enabled ? text.reminder.on : text.reminder.off}</span></label>
          <button className={styles.iconButton} type="button" aria-label={`${text.reminder.edit}: ${displayTitle}`} onClick={(event) => onEdit(record, event.currentTarget)} disabled={!editable}><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m4 16.5-.5 4 4-.5L19 8.5 15.5 5 4 16.5Z" /><path d="m13.5 7 3.5 3.5" /></svg></button>
          <button className={styles.iconButton} type="button" aria-label={`${text.reminder.delete}: ${displayTitle}`} onClick={(event) => onDelete(record, event.currentTarget)} disabled={!taskActionAvailable}><TrashIcon size="sm" aria-hidden /></button>
          {due && <button type="button" aria-label={`${text.reminder.snoozeFor}: ${displayTitle}`} onClick={(event) => onSnooze(record, event.currentTarget)}>{text.reminder.snooze}</button>}
        </div>
        {editor?.recordId === record.id && <div className={styles.inlineEditorRow}>{editor.content}</div>}
      </li>;
    })}</ul>}
    {!editor && <p className={styles.footnote}>{text.reminder.openTabFootnote}</p>}
  </main>;
}
