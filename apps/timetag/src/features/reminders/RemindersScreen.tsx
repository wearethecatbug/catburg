'use client';

import { useEffect, useState, type RefObject } from 'react';
import type { ReminderRecord } from '@/domain/reminder.contract';
import { nextFutureOccurrence } from '@/domain/reminder.contract';
import { reminderStatusText } from './reminder-editor.model';
import styles from './Reminders.module.css';

interface Props {
  reminders: readonly ReminderRecord[];
  actionError: string | null;
  taskTitle: (taskId: string | undefined) => string | undefined;
  taskIsActive: (taskId: string | undefined) => boolean;
  onCreate: () => void;
  onEdit: (record: ReminderRecord, trigger: HTMLButtonElement) => void;
  onCancel: (record: ReminderRecord, trigger: HTMLButtonElement) => void;
  onBack: () => void;
  newReminderRef: RefObject<HTMLButtonElement | null>;
}

interface OccurrenceDetail { label: string; instant?: string; }

function nextTime(record: ReminderRecord, now: number): OccurrenceDetail {
  if (record.kind !== 'scheduled') return { label: 'No scheduled delivery' };
  if (record.remote.state === 'cancelled') return { label: 'Schedule cancelled' };
  if (record.remote.state === 'already-delivered') return { label: 'Already delivered' };
  if (record.remote.state === 'failed') return { label: 'Delivery update failed' };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'cancel' || record.remote.pendingOperation === 'task-done' || record.remote.pendingOperation === 'task-delete')) return { label: 'Cancellation awaiting confirmation' };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'task-reopen' || record.remote.pendingOperation === 'task-undo-delete')) {
    const estimate = record.schedule.cadence === 'once' ? null : nextFutureOccurrence(record.schedule, new Date(now).toISOString());
    const next = estimate ?? (Date.parse(record.schedule.nextOccurrenceAt) > now ? record.schedule : null);
    return next ? { label: 'Estimated next', instant: next.nextOccurrenceAt } : { label: 'Restoration awaiting confirmation' };
  }
  if (Date.parse(record.schedule.nextOccurrenceAt) <= now) return { label: record.remote.state === 'active' ? 'Awaiting server schedule update' : 'Awaiting server confirmation' };
  return { label: record.remote.state === 'active' ? 'Next' : 'Next pending confirmation', instant: record.schedule.nextOccurrenceAt };
}

export function RemindersScreen({ reminders, actionError, taskTitle, taskIsActive, onCreate, onEdit, onCancel, onBack, newReminderRef }: Props) {
  const [clockRevision, refreshClock] = useState(0);
  const now = Date.now();
  const scheduled = reminders.filter((record) => record.kind === 'scheduled');
  const reminderItems = scheduled.map((record) => ({ record, occurrence: nextTime(record, now) }));
  const nextRefreshAt = reminderItems.reduce<number | null>((earliest, { occurrence }) => {
    const instant = occurrence.instant === undefined ? Number.NaN : Date.parse(occurrence.instant);
    if (!Number.isFinite(instant) || instant <= now) return earliest;
    return earliest === null || instant < earliest ? instant : earliest;
  }, null);

  useEffect(() => {
    if (nextRefreshAt === null) return undefined;
    const delay = Math.min(Math.max(1, nextRefreshAt - Date.now()), 2_147_483_647);
    const timer = window.setTimeout(() => refreshClock((revision) => revision + 1), delay);
    return () => window.clearTimeout(timer);
  }, [clockRevision, nextRefreshAt]);

  return <main className={styles.screen} aria-labelledby="reminders-heading">
    <div className={styles.screenHeading}><div><h2 id="reminders-heading">Reminders</h2><p>Create standalone reminders or schedule one for a task.</p></div><div className={styles.screenActions}><button type="button" onClick={onBack}>Back to tasks</button><button ref={newReminderRef} type="button" onClick={onCreate}>New reminder</button></div></div>
    {actionError && <p className={styles.error} role="alert">{actionError}</p>}
    {scheduled.length === 0 ? <p className={styles.empty} role="status">No reminders yet.</p> : <ul className={styles.list} aria-label="Reminders list">{reminderItems.map(({ record, occurrence }) => {
      const taskActionAvailable = record.taskId === undefined || taskIsActive(record.taskId);
      const terminalDelivery = record.remote.state === 'already-delivered' && (record.schedule.cadence === 'once' || !record.enabled);
      const actionAvailable = taskActionAvailable && record.remote.state !== 'cancelled' && !terminalDelivery && record.remote.pendingOperation !== 'cancel';
      return <li key={record.id} className={styles.card}>
      <div><h3>{record.taskId ? taskTitle(record.taskId) ?? 'Linked task' : 'Standalone reminder'}</h3><p>{record.schedule.cadence} · {record.schedule.timeZone} · {occurrence.label}{occurrence.instant && <>: <time dateTime={occurrence.instant}>{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: record.schedule.timeZone }).format(new Date(occurrence.instant))}</time></>}</p><p className={styles.status} role="status">{reminderStatusText(record)}</p></div>
      <div className={styles.cardActions}><button type="button" onClick={(event) => onEdit(record, event.currentTarget)} disabled={!actionAvailable}>Edit reminder</button><button type="button" onClick={(event) => onCancel(record, event.currentTarget)} disabled={!actionAvailable}>Cancel reminder</button></div>
    </li>;
    })}</ul>}
  </main>;
}
