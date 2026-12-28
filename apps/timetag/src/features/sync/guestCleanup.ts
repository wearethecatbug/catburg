import { isBuiltInWorkspaceId, type WorkspaceEntry } from '@/domain/workspaces';
import type { ReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import type { TodoItem } from '@/domain/todo.types';
import type { GuestTransferAck, SyncSnapshot } from './client';

type GuestRecord = Task | ReminderRecord | TodoItem | WorkspaceEntry;

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameValue(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && sameValue(leftRecord[key], rightRecord[key]));
}

function acknowledgedIds<T extends GuestRecord>(
  entity: GuestTransferAck['entity'],
  records: readonly T[],
  acknowledgements: readonly GuestTransferAck[],
): Set<string> {
  const accepted = new Map<string, unknown>();
  const rejected = new Set<string>();
  acknowledgements.forEach((acknowledgement) => {
    if (acknowledgement.entity !== entity || !acknowledgement.operationId || acknowledgement.revision < 1 || !Number.isSafeInteger(acknowledgement.revision)) return;
    const record = acknowledgement.transferredValue as Partial<GuestRecord> | null;
    if (!record || typeof record !== 'object' || record.id !== acknowledgement.entityId) return;
    const prior = accepted.get(acknowledgement.entityId);
    if (prior !== undefined && !sameValue(prior, acknowledgement.transferredValue)) {
      accepted.delete(acknowledgement.entityId);
      rejected.add(acknowledgement.entityId);
      return;
    }
    if (!rejected.has(acknowledgement.entityId)) accepted.set(acknowledgement.entityId, acknowledgement.transferredValue);
  });
  return new Set(records.filter((record) => accepted.has(record.id) && sameValue(record, accepted.get(record.id))).map((record) => record.id));
}

/**
 * Computes the residual guest data after an explicitly acknowledged transfer.
 * It is intentionally pure: callers must reread and commit v2 storage under
 * the shared planner lock before publishing the returned snapshot.
 */
export function planGuestCleanup(current: SyncSnapshot, acknowledgements: readonly GuestTransferAck[]): SyncSnapshot {
  const removableTasks = acknowledgedIds('task', current.tasks, acknowledgements);
  const removableReminders = acknowledgedIds('reminder', current.reminders, acknowledgements);
  const removableTodos = acknowledgedIds('todo', current.todos, acknowledgements);
  const removableWorkspaces = acknowledgedIds('workspace', current.workspaceEntries, acknowledgements);
  current.workspaceEntries.forEach((workspace) => { if (isBuiltInWorkspaceId(workspace.id)) removableWorkspaces.delete(workspace.id); });

  // A changed/new record is retained by definition. Preserve the whole linked
  // task/reminder/workspace chain rather than leaving a retained record with a
  // missing guest-side owner.
  let changed = true;
  while (changed) {
    changed = false;
    current.reminders.forEach((reminder) => {
      if (!reminder.taskId) return;
      if (!removableTasks.has(reminder.taskId) && removableReminders.delete(reminder.id)) changed = true;
      if (!removableReminders.has(reminder.id) && removableTasks.delete(reminder.taskId)) changed = true;
    });
    current.tasks.forEach((task) => {
      if (!removableTasks.has(task.id) && removableWorkspaces.delete(task.workspace)) changed = true;
    });
  }

  return {
    formatVersion: 2,
    tasks: current.tasks.filter((task) => !removableTasks.has(task.id)),
    reminders: current.reminders.filter((reminder) => !removableReminders.has(reminder.id)),
    todos: current.todos.filter((todo) => !removableTodos.has(todo.id)),
    workspaceEntries: current.workspaceEntries.filter((workspace) => !removableWorkspaces.has(workspace.id)),
  };
}
