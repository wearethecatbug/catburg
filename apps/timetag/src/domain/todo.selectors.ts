import type { TodoItem } from './todo.types';

function newestFirst(left: TodoItem, right: TodoItem, field: 'createdAt' | 'completedAt'): number {
  const rightValue = right[field] ?? '';
  const leftValue = left[field] ?? '';
  return rightValue.localeCompare(leftValue) || left.id.localeCompare(right.id);
}

/** Open items are ordered newest-created first without mutating persisted state. */
export function selectOpenTodos(todos: readonly TodoItem[]): TodoItem[] {
  return todos.filter((todo) => todo.completedAt === null).sort((left, right) => newestFirst(left, right, 'createdAt'));
}

/** Completed items are retained and ordered by their completion receipt. */
export function selectCompletedTodos(todos: readonly TodoItem[]): TodoItem[] {
  return todos.filter((todo) => todo.completedAt !== null).sort((left, right) => newestFirst(left, right, 'completedAt'));
}
