import type { Task } from '@/domain/task.types';
import { isCanonicalIsoTimestamp } from '@/domain/task.date';

export type TaskTimeStatus =
  | 'archived'
  | 'completed'
  | 'deadline-counting'
  | 'deadline-expired'
  | 'deadline-overdue'
  | 'deadline-unset'
  | 'expired'
  | 'paused'
  | 'ready'
  | 'running';

/**
 * Presentation status follows the effective remaining time supplied to a
 * consumer. Deadline consumers calculate that time from the same clock first.
 */
export function getTaskTimeStatus(task: Task): TaskTimeStatus {
  if (task.timerMode === 'deadline') {
    if (task.status === 'done') return 'completed';
    if (task.status === 'archived') return 'archived';
    if (!isCanonicalIsoTimestamp(task.targetAt)) return 'deadline-unset';
    // A deadline's target is its clock authority. A stale reducer tick must
    // not make a still-future deadline read as expired, or vice versa.
    if (task.remainingSec < 0) return 'deadline-overdue';
    if (task.remainingSec === 0) return 'deadline-expired';
    return 'deadline-counting';
  }

  // A Duration timer may continue beyond zero. The clock can keep showing
  // overtime while the presentation remains neutral rather than running.
  if (task.timerMode === 'duration' && task.remainingSec <= 0) return 'expired';
  if (task.timerStatus === 'running') return 'running';
  if (task.timerStatus === 'paused') return 'paused';
  if (task.timerStatus === 'expired') return 'expired';
  return 'ready';
}

export function getTaskTimeStatusTranslationKey(status: TaskTimeStatus): string {
  switch (status) {
    case 'archived': return 'plannerText.archivedStatus';
    case 'completed': return 'plannerText.completedStatus';
    case 'deadline-counting': return 'plannerText.countingDeadline';
    case 'deadline-expired':
    case 'expired': return 'task.timeIsUp';
    case 'deadline-overdue': return 'task.overdue';
    case 'deadline-unset': return 'plannerText.setDeadline';
    case 'paused': return 'plannerText.paused';
    case 'ready': return 'plannerText.ready';
    case 'running': return 'plannerText.running';
  }
}
