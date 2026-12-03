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
import { getTimeDisplay } from '@/shared/utils/formatTime';
import { getUrgencyLevel, isApproachingRed } from '@/domain/task.urgency';
import { formatMmSs, getActivePomodoroConfig } from '@/domain/timer.logic';
import styles from './TaskRow.module.css';

interface TaskRowProps {
  task: Task;
  isSelected: boolean;
  onToggleSelect: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onToggleTimer: (id: string) => void;
  onResetTimer: (id: string) => void;
  onArchive: (id: string) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  approachingRedWindowMinutes: number;
}

export function TaskRow({
                          task,
                          isSelected,
                          onToggleSelect,
                          onToggleStatus,
                          onToggleTimer,
                          onResetTimer,
                          onArchive,
                          onRestore,
                          onDelete,
                          approachingRedWindowMinutes,
                        }: TaskRowProps) {
  const isTimerDisabled = task.status !== 'active';
  
  // Calculate urgency level for timer ring visualization
  const urgency = getUrgencyLevel(task);
  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  const pomodoroPhaseLabel = pomodoro
    ? pomodoro.isBreak
      ? `Break ${pomodoro.currentCycle}/${pomodoro.cycles}`
      : `Work ${pomodoro.currentCycle + 1}/${pomodoro.cycles}`
    : null;
  const pomodoroTime = pomodoro ? formatMmSs(task.remainingSec) : null;
  const timeStatus = task.timerStatus === 'running' ? 'Running' : task.timerStatus === 'paused' ? 'Paused' : '\u00a0';
  const urgencyClass = urgency === 'overdue' || urgency === 'danger'
    ? styles.danger
    : urgency === 'warn'
      ? styles.warn
      : styles.normal;

  const getDisplayTime = (): string => {
    // For pomodoro mode: show the current persisted phase and interval.
    if (pomodoroTime) {
      return pomodoroTime;
    }

    // For deadline mode with > 24 hours, show days; otherwise use standard format
    if (task.timerMode === 'deadline' && task.remainingSec > 86400) {
      const timeDisplay = getTimeDisplay(task.remainingSec);
      return timeDisplay.short;
    }

    const absoluteSeconds = Math.abs(Math.trunc(task.remainingSec));
    const hours = Math.floor(absoluteSeconds / 3600);
    const minutes = Math.floor((absoluteSeconds % 3600) / 60);
    const seconds = absoluteSeconds % 60;
    const clock = hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${minutes}:${String(seconds).padStart(2, '0')}`;

    return task.remainingSec < 0 ? `-${clock}` : clock;
  };

  const getFullTimeText = (): string => {
    // For pomodoro mode: retain configuration and add the current phase.
    if (pomodoro && pomodoroPhaseLabel && pomodoroTime) {
      return `${pomodoroPhaseLabel}: ${pomodoroTime}. ${pomodoro.cycles} cycles: ${pomodoro.workDurationMin}m work, ${pomodoro.shortBreakMin}m break, ${pomodoro.longBreakMin}m long break`;
    }

    // Full tooltip text for deadline mode
    if (task.timerMode === 'deadline') {
      const timeDisplay = getTimeDisplay(task.remainingSec);
      return timeDisplay.full;
    }

    // For duration mode: use full format (includes days, hours, minutes, seconds)
    const timeDisplay = getTimeDisplay(task.remainingSec);
    return timeDisplay.full;
  };

  return (
      <div
          className={`${styles.row} grid gap-x-3 gap-y-2 border-b border-gray-100 px-4 py-3 transition-colors hover:bg-gray-50 ${
              task.timerStatus === 'running' ? 'bg-[var(--tt-running-bg)]' : isSelected ? 'bg-blue-50' : ''
          }`}
          data-running={task.timerStatus === 'running'}
      >
        <Checkbox
            checked={isSelected}
            onChange={() => onToggleSelect(task.id)}
            aria-label={`Select ${task.title}`}
        />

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
          <span className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-gray-500">
            {pomodoroPhaseLabel && <span>{pomodoroPhaseLabel}</span>}
            {task.timerMode === 'deadline' && <span>Until deadline</span>}
            {isApproachingRed(task, approachingRedWindowMinutes) && <span>Approaching red</span>}
          </span>
      </div>

        <div className={styles.time} title={getFullTimeText()}>
          <span className={`${styles.clock} ${urgencyClass}`}>{getDisplayTime()}</span>
          <span className={styles.status}>{timeStatus}</span>
        </div>

        <div className={styles.play}>
        <TimerRingButton
            isRunning={task.timerStatus === 'running'}
            isPaused={task.timerStatus === 'paused'}
            remainingSec={task.remainingSec}
            totalSec={task.originalDurationSec}
            urgency={urgency}
            disabled={isTimerDisabled}
            onClick={() => onToggleTimer(task.id)}
            sizePx={32}
            strokeWidth={3}
        />
        </div>

        <div className={styles.actions}>
        <Dropdown
            trigger={
              <span className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg">
            <MoreVerticalIcon size="sm" aria-label="Task options" />
          </span>
            }
            align="right"
        >
          <DropdownItem onClick={() => onResetTimer(task.id)}>Reset timer</DropdownItem>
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
