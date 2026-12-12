import type { ReminderRecord, ScheduledReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import { getReminderObservation } from '@/features/notifications/notification-events';

export interface TaskReminderPresentation {
  record: ScheduledReminderRecord;
  occurrenceAt?: string;
  eligible: boolean;
}

/**
 * A task-row projection of the delivery engine's observation. It deliberately
 * delegates eligibility, recurrence anchors, restores, and snoozes to the
 * same function that drives open-tab delivery.
 */
export function getTaskReminderPresentations(
  task: Task,
  reminders: readonly ReminderRecord[],
  openedAtIso: string,
): TaskReminderPresentation[] {
  return reminders.flatMap((record) => {
    // Tombstones are not task reminders to inspect; they remain transport
    // history only, matching the reminders screen's visible collection.
    if (record.kind !== 'scheduled' || record.deleted || record.taskId !== task.id) return [];
    // The record was already narrowed to this exact task ID. Passing only its
    // owner retains the delivery guard (active linked task) without rebuilding
    // a complete task map for every row/reminder pair.
    const observation = getReminderObservation(record, [task], openedAtIso);
    return [{ record, eligible: observation !== null, ...(observation ? { occurrenceAt: observation.schedule.nextOccurrenceAt } : {}) }];
  }).sort((left, right) => {
    const leftAt = Date.parse(left.occurrenceAt ?? '');
    const rightAt = Date.parse(right.occurrenceAt ?? '');
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt)) return leftAt - rightAt;
    if (Number.isFinite(leftAt)) return -1;
    if (Number.isFinite(rightAt)) return 1;
    return left.record.id.localeCompare(right.record.id);
  });
}
