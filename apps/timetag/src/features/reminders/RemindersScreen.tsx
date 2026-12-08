'use client';

import type { RefObject } from 'react';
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

function nextTime(record: ReminderRecord): OccurrenceDetail {
  if (record.kind !== 'scheduled') return { label: 'No scheduled delivery' };
  if (record.remote.state === 'cancelled') return { label: 'Schedule cancelled' };
  if (record.remote.state === 'already-delivered') return { label: 'Already delivered' };
  if (record.remote.state === 'failed') return { label: 'Delivery update failed' };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'cancel' || record.remote.pendingOperation === 'task-done' || record.remote.pendingOperation === 'task-delete')) return { label: 'Cancellation awaiting confirmation' };
  if (record.remote.state === 'pending' && (record.remote.pendingOperation === 'task-reopen' || record.remote.pendingOperation === 'task-undo-delete')) {
    const estimate = record.schedule.cadence === 'once' ? null : nextFutureOccurrence(record.schedule, new Date().toISOString());
    const next = estimate ?? (Date.parse(record.schedule.nextOccurrenceAt) > Date.now() ? record.schedule : null);
    return next ? { label: 'Estimated next', instant: next.nextOccurrenceAt } : { label: 'Restoration awaiting confirmation' };
  }
  if (Date.parse(record.schedule.nextOccurrenceAt) <= Date.now()) return { label: record.remote.state === 'active' ? 'Awaiting server schedule update' : 'Awaiting server confirmation' };
  return { label: record.remote.state === 'active' ? 'Next' : 'Next pending confirmation', instant: record.schedule.nextOccurrenceAt };
}

export function RemindersScreen({ reminders, actionError, taskTitle, taskIsActive, onCreate, onEdit, onCancel, onBack, newReminderRef }: Props) {
  const scheduled = reminders.filter((record) => record.kind === 'scheduled');
  return <main className={styles.screen} aria-labelledby="reminders-heading">
    <div className={styles.screenHeading}><div><h2 id="reminders-heading">Reminders</h2><p>Create standalone reminders or schedule one for a task.</p></div><div className={styles.screenActions}><button type="button" onClick={onBack}>Back to tasks</button><button ref={newReminderRef} type="button" onClick={onCreate}>New reminder</button></div></div>
    {actionError && <p className={styles.error} role="alert">{actionError}</p>}
    {scheduled.length === 0 ? <p className={styles.empty} role="status">No reminders yet.</p> : <ul className={styles.list} aria-label="Reminders list">{scheduled.map((record) => {
      const occurrence = nextTime(record);
      const taskActionAvailable = record.taskId === undefined || taskIsActive(record.taskId);
      const editable = taskActionAvailable && record.remote.state !== 'cancelled' && record.remote.state !== 'already-delivered';
      const cancellable = taskActionAvailable && record.remote.state !== 'cancelled' && record.remote.state !== 'already-delivered' && record.remote.pendingOperation !== 'cancel';
      return <li key={record.id} className={styles.card}>
      <div><h3>{record.taskId ? taskTitle(record.taskId) ?? 'Linked task' : 'Standalone reminder'}</h3><p>{record.schedule.cadence} · {record.schedule.timeZone} · {occurrence.label}{occurrence.instant && <>: <time dateTime={occurrence.instant}>{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: record.schedule.timeZone }).format(new Date(occurrence.instant))}</time></>}</p><p className={styles.status} role="status">{reminderStatusText(record)}</p></div>
      <div className={styles.cardActions}><button type="button" onClick={(event) => onEdit(record, event.currentTarget)} disabled={!editable}>Edit reminder</button><button type="button" onClick={(event) => onCancel(record, event.currentTarget)} disabled={!cancellable}>Cancel reminder</button></div>
    </li>;
    })}</ul>}
  </main>;
}
