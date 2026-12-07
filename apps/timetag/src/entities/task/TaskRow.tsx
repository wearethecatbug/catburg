'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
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
} from '@/shared';
import { getUrgencyLevel, isApproachingRed } from '@/domain/task.urgency';
import { getActivePomodoroConfig, getDeadlineRemainingSec } from '@/domain/timer.logic';
import { getReadableWorkspaceLabel, getTaskClock, getTaskTimeDescription } from './taskTime';
import { formatLocalDateTime, formatTaskDate, isCanonicalIsoTimestamp, parseLocalDateTime } from '@/domain/task.date';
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
                          approachingRedWindowMinutes,
                        }: TaskRowProps) {
  const { workspaceEntries, updateTask } = useTasks();
  const rowRef = useRef<HTMLDivElement>(null);
  const deadlineDialogRef = useRef<HTMLDialogElement>(null);
  const deadlineInputRef = useRef<HTMLInputElement>(null);
  const deadlineDialogTitleId = useId();
  const [isEditingDeadline, setIsEditingDeadline] = useState(false);
  const [deadlineDraft, setDeadlineDraft] = useState('');
  const [openedDeadlineDraft, setOpenedDeadlineDraft] = useState('');
  const [openedTargetAt, setOpenedTargetAt] = useState<string | undefined>();
  const [deadlineError, setDeadlineError] = useState('');
  const isDeadline = task.timerMode === 'deadline';
  const hasDeadlineTarget = isDeadline && isCanonicalIsoTimestamp(task.targetAt);
  const deadlineRemainingSec = isDeadline && task.status === 'active'
    ? getDeadlineRemainingSec(task.targetAt, new Date().toISOString(), Boolean(task.timerControls?.allowOverdue))
    : null;
  const displayedTask = deadlineRemainingSec === null ? task : { ...task, remainingSec: deadlineRemainingSec };

  const restoreTaskOptionsFocus = () => {
    requestAnimationFrame(() => {
      const trigger = rowRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
      if (trigger?.isConnected) trigger.focus();
      else document.querySelector<HTMLElement>('[aria-label="Task list"]')?.focus();
    });
  };

  const closeDeadlineEditor = () => {
    const dialog = deadlineDialogRef.current;
    if (dialog?.open) dialog.close();
    setIsEditingDeadline(false);
    setDeadlineError('');
    restoreTaskOptionsFocus();
  };

  const openDeadlineEditor = () => {
    const draft = formatLocalDateTime(task.targetAt);
    setDeadlineDraft(draft);
    setOpenedDeadlineDraft(draft);
    setOpenedTargetAt(task.targetAt);
    setDeadlineError('');
    setIsEditingDeadline(true);
  };

  useEffect(() => {
    if (!isEditingDeadline) return;
    const dialog = deadlineDialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    requestAnimationFrame(() => deadlineInputRef.current?.focus());
  }, [isEditingDeadline]);

  const saveDeadline = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isDeadline || task.status !== 'active') {
      closeDeadlineEditor();
      return;
    }
    if (deadlineDraft === openedDeadlineDraft) {
      // Do not rewrite a canonical value merely because datetime-local cannot
      // express every original UTC detail (for example, milliseconds).
      if (isCanonicalIsoTimestamp(openedTargetAt)) closeDeadlineEditor();
      else {
        setDeadlineError('Enter a valid deadline date and time.');
        deadlineInputRef.current?.focus();
      }
      return;
    }
    const nextTargetAt = parseLocalDateTime(deadlineDraft);
    if (!deadlineInputRef.current?.checkValidity() || !nextTargetAt) {
      setDeadlineError('Enter a valid deadline date and time.');
      deadlineInputRef.current?.focus();
      return;
    }
    if (nextTargetAt !== openedTargetAt) updateTask(task.id, { targetAt: nextTargetAt });
    closeDeadlineEditor();
  };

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
            <DropdownItem onClick={openDeadlineEditor}>
              Edit deadline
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
        {isEditingDeadline && isDeadline && task.status === 'active' && <dialog
          ref={deadlineDialogRef}
          className={styles.deadlineDialog}
          aria-labelledby={deadlineDialogTitleId}
          onCancel={(event) => {
            event.preventDefault();
            closeDeadlineEditor();
          }}
        >
          <form className={styles.deadlineForm} onSubmit={saveDeadline}>
            <h2 id={deadlineDialogTitleId}>Edit deadline</h2>
            <label htmlFor={`deadline-date-${task.id}`}>
              Deadline date and time
              <input
                ref={deadlineInputRef}
                id={`deadline-date-${task.id}`}
                type="datetime-local"
                step={1}
                value={deadlineDraft}
                onChange={(event) => {
                  setDeadlineDraft(event.currentTarget.value);
                  setDeadlineError('');
                }}
                aria-invalid={deadlineError ? true : undefined}
                aria-describedby={deadlineError ? `deadline-error-${task.id}` : undefined}
              />
            </label>
            {deadlineError && <p id={`deadline-error-${task.id}`} className={styles.deadlineError} role="alert">{deadlineError}</p>}
            {!hasDeadlineTarget && <p className={styles.deadlineHint}>This older task has no saved deadline. Choose a date and time to repair it.</p>}
            <div className={styles.deadlineDialogActions}>
              <button type="button" onClick={closeDeadlineEditor}>Cancel</button>
              <button type="submit">Save</button>
            </div>
          </form>
        </dialog>}
      </div>
  );
}
