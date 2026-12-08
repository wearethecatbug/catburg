'use client';

import React, { useRef } from 'react';
import type { Task } from '@/domain/task.types';
import {
  Dropdown,
  DropdownItem,
  Checkbox,
  CheckIcon,
  MoreVerticalIcon,
  PinIcon,
  RestartIcon,
  ArchiveIcon,
  RestoreIcon,
  TrashIcon,
  TimerRingButton,
  BellIcon,
} from '@/shared';
import { getUrgencyLevel, isApproachingRed } from '@/domain/task.urgency';
import { getActivePomodoroConfig, getDeadlineRemainingSec } from '@/domain/timer.logic';
import { getReadableWorkspaceLabel, getTaskClock, getTaskTimeDescription } from './taskTime';
import { formatTaskDate, isCanonicalIsoTimestamp } from '@/domain/task.date';
import { useTasks } from '@/store';
import styles from './TaskRow.module.css';

interface TaskRowProps {
  task: Task;
  isSelected: boolean;
  isSelecting: boolean;
  isCompleting: boolean;
  onToggleSelect: (id: string) => void;
  onMarkDone: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onToggleTimer: (id: string) => void;
  onResetTimer: (id: string) => void;
  onArchive: (id: string) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onTogglePin: (id: string) => void;
  onEditDeadline: (id: string, trigger: HTMLButtonElement | null) => void;
  onEditReminder: (id: string, trigger: HTMLButtonElement | null) => void;
  approachingRedWindowMinutes: number;
}

export function TaskRow({
                          task,
                          isSelected,
                          isSelecting,
                          isCompleting,
                          onToggleSelect,
                          onMarkDone,
                          onToggleStatus,
                          onToggleTimer,
                          onResetTimer,
                          onArchive,
                          onRestore,
                          onDelete,
                          onTogglePin,
                          onEditDeadline,
                          onEditReminder,
                          approachingRedWindowMinutes,
                        }: TaskRowProps) {
  const { workspaceEntries } = useTasks();
  const rowRef = useRef<HTMLDivElement>(null);
  const isDeadline = task.timerMode === 'deadline';
  const hasDeadlineTarget = isDeadline && isCanonicalIsoTimestamp(task.targetAt);
  const deadlineRemainingSec = isDeadline && task.status === 'active'
    ? getDeadlineRemainingSec(task.targetAt, new Date().toISOString(), Boolean(task.timerControls?.allowOverdue))
    : null;
  const displayedTask = deadlineRemainingSec === null ? task : { ...task, remainingSec: deadlineRemainingSec };

  const taskDate = formatTaskDate(task.timerMode === 'deadline' ? task.targetAt : task.dueAt);
  const rawTaskClock = getTaskClock(displayedTask);
  // Keep the established Pomodoro compact zero while Mode expiry states use
  // their explicit 00:00 display contract.
  const taskClock = task.timerMode === 'pomodoro' && rawTaskClock === '00:00' ? '0:00' : rawTaskClock;
  const isTimerDisabled = task.status !== 'active';
  const isRestartable = task.status === 'active' && task.timerStatus === 'expired' && task.timerMode !== 'deadline';
  const isOverdueDeadline = task.status === 'active'
    && isDeadline
    && hasDeadlineTarget
    && (deadlineRemainingSec ?? task.remainingSec) < 0;
  const isVisuallyRunning = task.status === 'active'
    && task.timerStatus === 'running'
    && !isDeadline;

  const urgency = getUrgencyLevel(task);
  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  const pomodoroPhaseLabel = pomodoro
    ? pomodoro.isBreak
      ? `Break ${pomodoro.currentCycle}/${pomodoro.cycles}`
      : `Work ${pomodoro.currentCycle + 1}/${pomodoro.cycles}`
    : null;
  const timeStatus = isDeadline && task.status !== 'active'
    ? task.status === 'done' ? 'Done' : 'Archived'
    : isDeadline
    ? !hasDeadlineTarget ? 'Set a deadline'
      : isOverdueDeadline ? 'Overdue'
        : task.timerStatus === 'expired' ? 'Time is up'
          : 'Counting to deadline'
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
          ref={rowRef}
          className={`${styles.row} grid gap-x-3 gap-y-2 px-4 transition-colors ${isSelecting ? styles.selecting : ''}`}
          data-running={isVisuallyRunning}
          data-timer-mode={task.timerMode}
      >
        {(isSelecting || task.status !== 'active') && (
          <div className={`${styles.primaryAction} ${isSelecting ? styles.selectionAction : ''}`}>
            {isSelecting ? (
            <Checkbox
                checked={isSelected}
                onChange={() => onToggleSelect(task.id)}
                disabled={isCompleting}
                aria-label={`Select ${task.title}`}
                className={styles.selectCheckbox}
            />
            ) : (
            task.status !== 'active' && (
              <button
                type="button"
                onClick={() => onToggleStatus(task.id)}
                className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-colors ${
                    task.status === 'done'
                        ? styles.completedStatusAction
                        : 'border-gray-300 hover:border-gray-400'
                } ${task.status === 'archived' ? 'opacity-50' : ''}`}
                aria-label={task.status === 'done' ? 'Mark as active' : 'Mark as done'}
                disabled={task.status === 'archived'}
              >
                {task.status === 'done' && <CheckIcon size="xs" />}
              </button>
            )
            )}
          </div>
        )}

        <div
            className={`${styles.content} min-w-0 text-sm ${
                task.status === 'done'
                    ? 'text-gray-400 line-through'
                    : task.status === 'archived'
                        ? 'text-gray-400'
                        : 'text-gray-900'
            }`}
        >
          <span className={styles.title}>
            {task.title}
            {task.pinned && <PinIcon size="xs" filled className={styles.pinMarker} aria-hidden />}
          </span>
          <span className={`timetag-task-metadata ${styles.metadata} mt-1 flex flex-wrap gap-y-1 text-xs text-gray-500`}>
            <span>{getReadableWorkspaceLabel(task.workspace, workspaceEntries)}</span>
            {taskDate && <span>{taskDate}</span>}
            {pomodoroPhaseLabel && <span>{pomodoroPhaseLabel}</span>}
            {task.timerMode === 'deadline' && <span>Until deadline</span>}
            {isApproachingRed(task, approachingRedWindowMinutes) && <span>Approaching red</span>}
          </span>
      </div>

        <div className={styles.time} title={getTaskTimeDescription(displayedTask)}>
          <span className={`${styles.clock} ${urgencyClass}`}>{taskClock}</span>
          <span className={styles.status}>{timeStatus}</span>
        </div>

        {!isDeadline && <div className={styles.play}>
        <TimerRingButton
            isRunning={isVisuallyRunning}
            onClick={() => {
              if (isRestartable) {
                onResetTimer(task.id);
                onToggleTimer(task.id);
                return;
              }
              onToggleTimer(task.id);
            }}
            isRestart={isRestartable}
            isOverdue={isOverdueDeadline}
            disabled={isCompleting || isTimerDisabled || isOverdueDeadline}
        />
        </div>}

        {!isSelecting && task.status === 'active' && (
          <div className={styles.complete}>
            <button
              type="button"
              onClick={() => onMarkDone(task.id)}
              className={styles.doneAction}
              aria-label="Mark as done"
              aria-describedby={`done-tooltip-${task.id}`}
              data-completing={isCompleting || undefined}
              disabled={isCompleting}
            >
              <CheckIcon size="sm" aria-hidden />
            </button>
            <span id={`done-tooltip-${task.id}`} role="tooltip" className={styles.doneTooltip}>Mark as done</span>
          </div>
        )}

        <div className={styles.actions}>
        <button
            type="button"
            onClick={(event) => onEditReminder(task.id, event.currentTarget)}
            className={styles.pin}
            aria-label={`Add reminder for ${task.title}`}
            disabled={isCompleting || task.status !== 'active'}
        >
          <BellIcon size="sm" aria-hidden />
        </button>
        <button
            type="button"
            onClick={() => onTogglePin(task.id)}
            className={styles.pin}
            aria-pressed={task.status === 'active' && task.pinned === true}
            aria-label={`${task.pinned ? 'Unpin' : 'Pin'} ${task.title}`}
            disabled={isCompleting || task.status !== 'active'}
        >
          <PinIcon size="sm" filled={task.pinned === true} aria-hidden />
        </button>
        <Dropdown
            trigger={
              <span className={styles.overflowTrigger}>
            <MoreVerticalIcon size="sm" aria-hidden />
            <span className="sr-only">Task options</span>
          </span>
            }
            align="right"
            disabled={isCompleting}
            menuClassName={styles.taskMenu}
            focusFallback={() => document.querySelector<HTMLElement>('[aria-label="Task list"]')}
        >
          {!isDeadline && <DropdownItem onClick={() => onResetTimer(task.id)}>
              <RestartIcon size="xs" aria-hidden />
              Reset timer
            </DropdownItem>}
          {isDeadline && task.status === 'active' && (
            <DropdownItem onClick={() => onEditDeadline(task.id, rowRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? null)}>
              Edit deadline
            </DropdownItem>
          )}
          {task.status === 'active' && (
            <DropdownItem onClick={() => onEditReminder(task.id, rowRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? null)}>
              <BellIcon size="xs" aria-hidden />
              Add reminder
            </DropdownItem>
          )}
          <DropdownItem
            onClick={() => onTogglePin(task.id)}
            disabled={task.status !== 'active'}
          >
            <PinIcon size="xs" filled={task.pinned} aria-hidden />
            <span className={task.pinned ? styles.menuPinned : undefined}>
              {task.pinned ? 'Unpin task' : 'Pin task'}
            </span>
          </DropdownItem>
          {task.status === 'done' && (
            <DropdownItem onClick={() => onToggleStatus(task.id)}>
              <RestartIcon size="xs" aria-hidden />
              Reopen
            </DropdownItem>
          )}
          {task.status !== 'archived' ? (
              <DropdownItem onClick={() => onArchive(task.id)}>
                <ArchiveIcon size="xs" aria-hidden />
                Archive task
              </DropdownItem>
          ) : (
              <DropdownItem onClick={() => onRestore(task.id)}>
                <RestoreIcon size="xs" aria-hidden />
                Restore task
              </DropdownItem>
          )}
          <DropdownItem onClick={() => onDelete(task.id)}>
            <TrashIcon size="xs" aria-hidden />
            Delete task
          </DropdownItem>
        </Dropdown>
        </div>
      </div>
  );
}
