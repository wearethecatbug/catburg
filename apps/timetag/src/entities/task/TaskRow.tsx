'use client';

import React from 'react';
import type { Task } from '@/domain/task.types';
import {
  Dropdown,
  DropdownItem,
  DropdownDivider,
  Checkbox,
  CheckIcon,
  MoreVerticalIcon,
  TimerRingButton,
} from '@/shared';
import { getUrgencyLevel, isApproachingRed } from '@/domain/task.urgency';
import { getActivePomodoroConfig } from '@/domain/timer.logic';
import { getReadableWorkspaceLabel, getTaskClock, getTaskTimeDescription } from './taskTime';
import { formatTaskDate } from '@/domain/task.date';
import { useTasks } from '@/store';
import styles from './TaskRow.module.css';

interface TaskRowProps {
  task: Task;
  isSelected: boolean;
  isSelecting: boolean;
  onToggleSelect: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onToggleTimer: (id: string) => void;
  onResetTimer: (id: string) => void;
  onArchive: (id: string) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onTogglePin: (id: string) => void;
  approachingRedWindowMinutes: number;
}

export function TaskRow({
                          task,
                          isSelected,
                          isSelecting,
                          onToggleSelect,
                          onToggleStatus,
                          onToggleTimer,
                          onResetTimer,
                          onArchive,
                          onRestore,
                          onDelete,
                          onTogglePin,
                          approachingRedWindowMinutes,
                        }: TaskRowProps) {
  const { workspaceEntries } = useTasks();
  const taskDate = formatTaskDate(task.timerMode === 'deadline' ? task.targetAt : task.dueAt);
  const rawTaskClock = getTaskClock(task);
  const taskClock = rawTaskClock === '00:00' ? '0:00' : rawTaskClock;
  const isTimerDisabled = task.status !== 'active';
  const isRestartable = task.status === 'active' && task.timerStatus === 'expired' && task.timerMode !== 'deadline';
  const isOverdueDeadline = task.status === 'active'
    && task.timerMode === 'deadline'
    && task.remainingSec <= 0
    && task.timerStatus !== 'paused';
  const isVisuallyRunning = task.status === 'active'
    && task.timerStatus === 'running'
    && !isOverdueDeadline;

  const urgency = getUrgencyLevel(task);
  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  const pomodoroPhaseLabel = pomodoro
    ? pomodoro.isBreak
      ? `Break ${pomodoro.currentCycle}/${pomodoro.cycles}`
      : `Work ${pomodoro.currentCycle + 1}/${pomodoro.cycles}`
    : null;
  const timeStatus = isOverdueDeadline ? 'Overdue'
    : task.timerStatus === 'running' ? 'Running'
    : task.timerStatus === 'paused' ? 'Paused'
    : task.timerStatus === 'expired' ? 'Time is up'
    : 'Ready';
  const urgencyClass = urgency === 'overdue' || urgency === 'danger'
    ? styles.danger
    : urgency === 'warn'
      ? styles.warn
      : styles.normal;


  return (
      <div
          className={`${styles.row} grid gap-x-3 gap-y-2 px-4 transition-colors hover:bg-gray-50 ${
              isVisuallyRunning ? 'bg-[var(--tt-running-bg)]' : ''
          }`}
          data-running={isVisuallyRunning}
      >
        <div className={styles.primaryAction}>
          {isSelecting ? (
            <Checkbox
                checked={isSelected}
                onChange={() => onToggleSelect(task.id)}
                aria-label={`Select ${task.title}`}
            />
          ) : (
            <button
            type="button"
            onClick={() => onToggleStatus(task.id)}
            className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-colors ${
                task.status === 'done'
                    ? 'bg-green-500 border-green-500 text-white'
                    : 'border-gray-300 hover:border-gray-400'
            } ${task.status === 'archived' ? 'opacity-50' : ''}`}
            aria-label={task.status === 'done' ? 'Mark as active' : 'Mark as done'}
            disabled={task.status === 'archived'}
        >
          {task.status === 'done' && <CheckIcon size="xs" />}
            </button>
          )}
        </div>

        <div
            className={`min-w-0 text-sm ${
                task.status === 'done'
                    ? 'text-gray-400 line-through'
                    : task.status === 'archived'
                        ? 'text-gray-400'
                        : 'text-gray-900'
            }`}
        >
          <span className="block break-words">{task.title}</span>
          <span className={`timetag-task-metadata ${styles.metadata} mt-1 flex flex-wrap gap-y-1 text-xs text-gray-500`}>
            <span>{getReadableWorkspaceLabel(task.workspace, workspaceEntries)}</span>
            {taskDate && <span>{taskDate}</span>}
            {pomodoroPhaseLabel && <span>{pomodoroPhaseLabel}</span>}
            {task.timerMode === 'deadline' && <span>Until deadline</span>}
            {isApproachingRed(task, approachingRedWindowMinutes) && <span>Approaching red</span>}
          </span>
      </div>

        <div className={styles.time} title={getTaskTimeDescription(task)}>
          <span className={`${styles.clock} ${urgencyClass}`}>{taskClock}</span>
          <span className={styles.status}>{timeStatus}</span>
        </div>

        <div className={styles.play}>
        <TimerRingButton
            isRunning={isVisuallyRunning}
            isPaused={task.timerStatus === 'paused'}
            remainingSec={task.remainingSec}
            totalSec={task.originalDurationSec}
            urgency={urgency}
            onClick={() => {
              if (isRestartable) {
                onResetTimer(task.id);
                onToggleTimer(task.id);
                return;
              }
              onToggleTimer(task.id);
            }}
            sizePx={35}
            strokeWidth={3}
            isRestart={isRestartable}
            isOverdue={isOverdueDeadline}
            disabled={isTimerDisabled || isOverdueDeadline}
        />
        </div>

        <div className={styles.actions}>
        <button
            type="button"
            onClick={() => onTogglePin(task.id)}
            className={styles.pin}
            aria-pressed={task.status === 'active' && task.pinned === true}
            aria-label={`${task.pinned ? 'Unpin' : 'Pin'} ${task.title}`}
            disabled={task.status !== 'active'}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M8 4h8m-7 0v5l-3 4h12l-3-4V4m-3 9v7m-3 0h6" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
          </svg>
        </button>
        <Dropdown
            trigger={
              <span className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg">
            <MoreVerticalIcon size="sm" aria-label="Task options" />
          </span>
            }
            align="right"
            focusFallback={() => document.querySelector<HTMLElement>('[aria-label="Task list"]')}
        >
          <DropdownItem onClick={() => onResetTimer(task.id)}>Reset timer</DropdownItem>
          <DropdownItem
            onClick={() => onTogglePin(task.id)}
            disabled={task.status !== 'active'}
          >
            {task.pinned ? 'Unpin task' : 'Pin task'}
          </DropdownItem>
          <DropdownItem onClick={() => onToggleStatus(task.id)}>
            {task.status === 'done' ? 'Reopen' : 'Mark as done'}
          </DropdownItem>
          {task.status !== 'archived' ? (
              <DropdownItem onClick={() => onArchive(task.id)}>Archive</DropdownItem>
          ) : (
              <DropdownItem onClick={() => onRestore(task.id)}>Restore</DropdownItem>
          )}
          <DropdownDivider />
          <DropdownItem onClick={() => onDelete(task.id)} danger>
            Delete
          </DropdownItem>
        </Dropdown>
        </div>
      </div>
  );
}
