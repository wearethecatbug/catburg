import type { Task } from './task.types';

export type TimerRuntime = 'one' | 'multiple';

export const TIMER_RUNTIME_STORAGE_KEY = 'timetag-timer-runtime';
export const DEFAULT_TIMER_RUNTIME: TimerRuntime = 'multiple';

export interface SelectedTimerActions {
  canPlay: boolean;
  canPause: boolean;
  canReset: boolean;
  playBlockedBySelection: boolean;
}

export function isTimerRuntime(value: unknown): value is TimerRuntime {
  return value === 'one' || value === 'multiple';
}

export function readTimerRuntime(value: string | null): TimerRuntime {
  return isTimerRuntime(value) ? value : DEFAULT_TIMER_RUNTIME;
}

export function isWorkingTimer(task: Task): boolean {
  return task.timerMode === 'duration' || task.timerMode === 'pomodoro';
}

export function isStartableWorkingTimer(task: Task): boolean {
  return task.status === 'active' && isWorkingTimer(task) &&
    (task.timerStatus === 'paused' || task.timerStatus === 'idle');
}

export function getSelectedTimerActions(
  selectedTasks: readonly Task[],
  selectedCount: number,
  timerRuntime: TimerRuntime,
): SelectedTimerActions {
  const playBlockedBySelection = timerRuntime === 'one' && selectedCount > 1;
  return {
    canPlay: !playBlockedBySelection && selectedTasks.some(isStartableWorkingTimer),
    canPause: selectedTasks.some((task) => task.status === 'active' && isWorkingTimer(task) && task.timerStatus === 'running'),
    canReset: selectedTasks.some((task) => task.status === 'active' && isWorkingTimer(task)),
    playBlockedBySelection,
  };
}
