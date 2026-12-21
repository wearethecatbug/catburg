'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Task } from '@/domain/task.types';
import type { ReminderRecord } from '@/domain/reminder.contract';
import type { TaskReminderPresentation } from '@/features/reminders/task-reminder-presentation';
import {
  Dropdown,
  DropdownItem,
  Checkbox,
  CheckIcon,
  CloseIcon,
  IconBase,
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
import { getCompactTaskClock, getReadableWorkspaceLabel, getTaskClock, getTaskTimeDescription } from './taskTime';
import { getTaskTimeStatus, getTaskTimeStatusTranslationKey } from './taskTimeStatus';
import { formatTaskDate, isCanonicalIsoTimestamp } from '@/domain/task.date';
import { localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import { useTasks } from '@/store';
import { Tooltip } from '@/shared/ui';
import { reminderStatusText } from '@/features/reminders/reminder-editor.model';
import { reminderText } from '@/features/language/reminderResources';
import styles from './TaskRow.module.css';
import { useTranslation } from 'react-i18next';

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
  onEditReminder: (id: string, trigger: HTMLButtonElement | null, reminder?: ReminderRecord) => void;
  reminderPresentations: readonly TaskReminderPresentation[];
  approachingRedWindowMinutes: number;
  /** Presentational order control supplied by the list owner. */
  orderControl?: React.ReactNode;
  /** One list-level viewport subscription keeps this row's compact clock in sync. */
  usesMidWidthClock?: boolean;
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
                          reminderPresentations,
                          approachingRedWindowMinutes,
                          orderControl,
                          usesMidWidthClock = false,
                        }: TaskRowProps) {
  const doneActionRef = useRef<HTMLButtonElement>(null);
  const { workspaceEntries } = useTasks();
  const { t, i18n } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const reminderButtonRef = useRef<HTMLButtonElement>(null);
  const taskActionsButtonRef = useRef<HTMLButtonElement>(null);
  const desktopActionsButtonRef = useRef<HTMLButtonElement>(null);
  const timeTooltipRef = useRef<HTMLSpanElement>(null);
  const taskActionsDialogRef = useRef<HTMLDialogElement>(null);
  const [reminderPanelOpen, setReminderPanelOpen] = useState(false);
  const [taskActionsOpen, setTaskActionsOpen] = useState(false);
  const usesCompactTaskActions = useCallback(() => {
    const trigger = taskActionsButtonRef.current;
    return trigger !== null && getComputedStyle(trigger).display !== 'none';
  }, []);
  const now = new Date();
  const isDeadline = task.timerMode === 'deadline';
  const hasDeadlineTarget = isDeadline && isCanonicalIsoTimestamp(task.targetAt);
  const deadlineRemainingSec = isDeadline && task.status === 'active'
    ? getDeadlineRemainingSec(task.targetAt, now.toISOString(), Boolean(task.timerControls?.allowOverdue))
    : null;
  const displayedTask = deadlineRemainingSec === null ? task : { ...task, remainingSec: deadlineRemainingSec };
  const workspaceLabel = getReadableWorkspaceLabel(task.workspace, workspaceEntries, (id) => t('workspace.unknown', { id }));
  const localizedWorkspaceLabel = localizeBuiltInWorkspaceLabel(task.workspace, workspaceLabel, {
    work: t('workspace.defaultWork'),
    home: t('workspace.defaultHome'),
  });

  const taskDate = formatTaskDate(task.timerMode === 'deadline' ? task.targetAt : task.dueAt, now, i18n.resolvedLanguage === 'ru' ? 'ru' : 'en');
  const reminderCopy = reminderText(i18n.resolvedLanguage ?? i18n.language).reminder;
  const locale = (i18n.resolvedLanguage ?? i18n.language).toLowerCase().startsWith('ru') ? 'ru' : 'en';
  const nearestReminder = reminderPresentations.find((presentation) => presentation.eligible);
  const hasLinkedReminders = reminderPresentations.length > 0;
  const reminderButtonState = nearestReminder ? 'scheduled' : hasLinkedReminders ? 'no-future' : 'none';
  const getReminderEditorTrigger = () => usesCompactTaskActions()
    ? taskActionsButtonRef.current
    : reminderButtonRef.current;
  const isEditableReminder = (record: ReminderRecord) => record.kind === 'scheduled'
    && task.status === 'active'
    && !(record.remote.state === 'already-delivered' && record.schedule.cadence === 'once')
    && record.remote.pendingOperation !== 'cancel';
  const formatReminderOccurrence = (presentation: TaskReminderPresentation) => {
    if (!presentation.occurrenceAt) return reminderCopy.noFutureForTask;
    const timeZone = presentation.record.schedule.timeZone;
    const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(presentation.occurrenceAt));
    return `${time} · ${timeZone}`;
  };

  useEffect(() => {
    if (!reminderPanelOpen) return undefined;
    const closeFromOutside = (event: PointerEvent) => {
      if (!rowRef.current?.contains(event.target as Node)) setReminderPanelOpen(false);
    };
    const closeFromEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setReminderPanelOpen(false);
      requestAnimationFrame(() => {
        const trigger = usesCompactTaskActions()
          ? taskActionsButtonRef.current
          : reminderButtonRef.current;
        trigger?.focus({ preventScroll: true });
      });
    };
    document.addEventListener('pointerdown', closeFromOutside);
    document.addEventListener('keydown', closeFromEscape);
    return () => {
      document.removeEventListener('pointerdown', closeFromOutside);
      document.removeEventListener('keydown', closeFromEscape);
    };
  }, [reminderPanelOpen, usesCompactTaskActions]);

  const closeTaskActions = useCallback((restoreFocus = true) => {
    if (restoreFocus) {
      requestAnimationFrame(() => {
        const trigger = usesCompactTaskActions()
          ? taskActionsButtonRef.current
          : desktopActionsButtonRef.current;
        const fallback = document.querySelector<HTMLElement>(`[aria-label="${t('plannerText.taskListResults')}"]`);
        (trigger?.isConnected && !trigger.disabled ? trigger : fallback)?.focus({ preventScroll: true });
      });
    }
    setTaskActionsOpen(false);
    taskActionsDialogRef.current?.close();
  }, [t, usesCompactTaskActions]);

  useEffect(() => {
    const dialog = taskActionsDialogRef.current;
    if (!dialog) return;
    if (taskActionsOpen && !dialog.open) {
      dialog.showModal();
      // Native dialogs initially choose the Close button in this sheet. Put
      // focus on the first available task action instead, so the ellipsis
      // follows the same action-first keyboard contract as the desktop menu.
      dialog.querySelector<HTMLButtonElement>(`.${styles.taskActionsList} button:not(:disabled)`)?.focus({ preventScroll: true });
    }
    if (!taskActionsOpen && dialog.open) dialog.close();
  }, [taskActionsOpen]);

  useEffect(() => {
    if (!taskActionsOpen) return undefined;
    const closeDialogOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !taskActionsDialogRef.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      closeTaskActions(true);
    };
    // Capture only while this modal owns the interaction, before page-level
    // shortcuts can cancel the browser's native dialog-close default.
    window.addEventListener('keydown', closeDialogOnEscape, true);
    return () => window.removeEventListener('keydown', closeDialogOnEscape, true);
  }, [closeTaskActions, taskActionsOpen]);

  useEffect(() => {
    if (!taskActionsOpen) return undefined;
    const closeAfterResize = () => {
      if (!usesCompactTaskActions()) closeTaskActions(true);
    };
    const row = rowRef.current;
    const observer = new ResizeObserver(closeAfterResize);
    if (row) observer.observe(row);
    window.addEventListener('resize', closeAfterResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', closeAfterResize);
    };
  }, [closeTaskActions, taskActionsOpen, usesCompactTaskActions]);
  const displayedClock = usesMidWidthClock
    ? getCompactTaskClock(displayedTask, {
      day: (count) => locale === 'ru' ? `${count}д` : `${count}d`,
      hour: (count) => locale === 'ru' ? `${count}ч` : `${count}h`,
      minute: (count) => locale === 'ru' ? `${count}м` : `${count}m`,
      month: (count) => locale === 'ru' ? `${count}мес` : `${count}mo`,
      year: (count) => locale === 'ru' ? `${count}г` : `${count}y`,
    }, now)
    : getTaskClock(displayedTask, 'row', {
      day: (count) => t('durationPicker.stockDay', { count }),
      hour: (count) => t('durationPicker.stockHour', { count }),
      minute: (count) => t('durationPicker.stockMinutes', { count }),
    });
  // Keep the established Pomodoro compact zero while Mode expiry states use
  // their explicit 00:00 display contract.
  const taskClock = task.timerMode === 'pomodoro' && displayedClock === '00:00' ? '0:00' : displayedClock;
  const isTimerDisabled = task.status !== 'active';
  const isRestartable = task.status === 'active' && task.timerStatus === 'expired' && task.timerMode !== 'deadline';
  const isOverdueDeadline = task.status === 'active'
    && isDeadline
    && hasDeadlineTarget
    && (deadlineRemainingSec ?? task.remainingSec) < 0;
  const urgency = getUrgencyLevel(displayedTask);
  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  const pomodoroPhaseLabel = pomodoro
    ? pomodoro.isBreak
      ? t('plannerText.breakCycle', { current: pomodoro.currentCycle, total: pomodoro.cycles })
      : t('plannerText.workCycle', { current: pomodoro.currentCycle + 1, total: pomodoro.cycles })
    : null;
  const taskTimeStatus = getTaskTimeStatus(displayedTask);
  const isVisuallyRunning = task.status === 'active'
    && task.timerStatus === 'running'
    && taskTimeStatus === 'running';
  // A duration that is allowed to run beyond zero is presented as expired,
  // but remains actively running and must still offer Pause.
  const isTimerControlRunning = task.status === 'active'
    && task.timerStatus === 'running';
  const timeStatus = t(getTaskTimeStatusTranslationKey(taskTimeStatus));
  const timePresentationClass = taskTimeStatus === 'deadline-overdue'
    ? styles.overdue
    : taskTimeStatus === 'deadline-expired' || taskTimeStatus === 'expired'
      ? styles.elapsed
      : taskTimeStatus === 'deadline-counting' && (urgency === 'warn' || urgency === 'danger')
        ? styles.approaching
        : undefined;
  const timeDescription = getTaskTimeDescription(displayedTask, {
    breakCycle: (current, total) => t('plannerText.breakCycle', { current, total }),
    workCycle: (current, total) => t('plannerText.workCycle', { current, total }),
    pomodoroSummary: ({ phase, time, cycles, workMinutes, shortBreakMinutes, longBreakMinutes }) => t('plannerText.taskTimePomodoro', {
      phase,
      time,
      cycles,
      work: t('durationPicker.stockMinutes', { count: workMinutes }),
      shortBreak: t('durationPicker.stockMinutes', { count: shortBreakMinutes }),
      longBreak: t('durationPicker.stockMinutes', { count: longBreakMinutes }),
    }),
    overtime: (time) => t('plannerText.taskTimeOvertime', { time }),
    deadlineUnset: t('plannerText.deadlineUnset'),
    formatDuration: (seconds) => {
      const negative = seconds < 0;
      const wholeSeconds = Math.abs(Math.trunc(seconds));
      const days = Math.floor(wholeSeconds / 86_400);
      const hours = Math.floor((wholeSeconds % 86_400) / 3_600);
      const minutes = Math.floor((wholeSeconds % 3_600) / 60);
      const remainder = wholeSeconds % 60;
      const parts = usesMidWidthClock
        ? [
          t('durationPicker.stockDay', { count: days }),
          t('durationPicker.stockHour', { count: hours }),
          t('durationPicker.stockMinutes', { count: minutes }),
          t('durationPicker.stockSecond', { count: remainder }),
        ]
        : [
          days && t('durationPicker.stockDay', { count: days }),
          hours && t('durationPicker.stockHour', { count: hours }),
          minutes && t('durationPicker.stockMinutes', { count: minutes }),
          remainder && t('durationPicker.stockSecond', { count: remainder }),
        ].filter(Boolean);
      const duration = parts.join(' ') || t('durationPicker.stockSecond', { count: 0 });
      return negative ? `-${duration}` : duration;
    },
  });
  const urgencyClass = isDeadline
    ? styles.normal
    : urgency === 'overdue' || urgency === 'danger'
    ? styles.danger
    : urgency === 'warn'
      ? styles.warn
      : styles.normal;
  const overflowIcon = <IconBase size="sm" aria-hidden>
    <circle cx="5" cy="12" r="1" strokeWidth={1.6} />
    <circle cx="12" cy="12" r="1" strokeWidth={1.6} />
    <circle cx="19" cy="12" r="1" strokeWidth={1.6} />
  </IconBase>;


  return (
      <div
          ref={rowRef}
          className={`${styles.row} grid gap-x-3 gap-y-2 px-4 transition-colors ${isSelecting ? styles.selecting : ''}`}
          data-running={isVisuallyRunning}
          data-timer-mode={task.timerMode}
          data-time-status={taskTimeStatus}
          data-midwidth-time={usesMidWidthClock || undefined}
      >
        {orderControl && <div className={styles.orderControl}>{orderControl}</div>}
        <div className={`${styles.primaryAction} ${isSelecting ? styles.selectionAction : ''}`}>
          {isSelecting ? (
            <Checkbox
              checked={isSelected}
              onChange={() => onToggleSelect(task.id)}
              disabled={isCompleting}
              aria-label={t('plannerText.selectTask', { title: task.title })}
              className={styles.selectCheckbox}
            />
          ) : task.status === 'active' ? (
            <>
              <button
                ref={doneActionRef}
                type="button"
                onClick={() => onMarkDone(task.id)}
                className={styles.doneAction}
                aria-label={t('plannerText.markDone')}
                aria-describedby={`done-tooltip-${task.id}`}
                data-completing={isCompleting || undefined}
                disabled={isCompleting}
              >
                <CheckIcon size="sm" aria-hidden />
              </button>
              <Tooltip anchorRef={doneActionRef} id={`done-tooltip-${task.id}`} placement="right" hoverDelayMs={1500}>{t('plannerText.markDone')}</Tooltip>
            </>
          ) : (
            <button
              type="button"
              onClick={() => onToggleStatus(task.id)}
              className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-colors ${
                task.status === 'done'
                  ? styles.completedStatusAction
                  : 'border-gray-300 hover:border-gray-400'
              } ${task.status === 'archived' ? 'opacity-50' : ''}`}
              aria-label={task.status === 'done' ? t('plannerText.markActive') : t('plannerText.markDone')}
              disabled={task.status === 'archived'}
            >
              {task.status === 'done' && <CheckIcon size="xs" />}
            </button>
          )}
        </div>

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
            <span>{localizedWorkspaceLabel}</span>
            {taskDate && <span>{taskDate}</span>}
            {pomodoroPhaseLabel && <span>{pomodoroPhaseLabel}</span>}
            {task.timerMode === 'deadline' && taskTimeStatus === 'deadline-counting' && <span>{t('task.untilDeadline')}</span>}
            {isApproachingRed(displayedTask, approachingRedWindowMinutes) && <span>{t('plannerText.approachingRedShort')}</span>}
          </span>
          {nearestReminder && <span id={`task-reminder-summary-${task.id}`} className={styles.reminderSummary}>{reminderCopy.scheduledFor.replace('{{time}}', formatReminderOccurrence(nearestReminder))}</span>}
          {hasLinkedReminders && !nearestReminder && <span id={`task-reminder-summary-${task.id}`} className={styles.reminderSummary}>{reminderCopy.noFutureForTask}</span>}
      </div>

        <div className={styles.time} title={usesMidWidthClock ? undefined : timeDescription}>
          <span
            ref={timeTooltipRef}
            className={`${styles.clock} ${urgencyClass} ${timePresentationClass ?? ''}`}
            tabIndex={usesMidWidthClock ? 0 : undefined}
            aria-describedby={usesMidWidthClock ? `task-time-tooltip-${task.id}` : undefined}
          >{taskClock}</span>
          <span className={styles.status}>{timeStatus}</span>
          {usesMidWidthClock && (
            <Tooltip anchorRef={timeTooltipRef} id={`task-time-tooltip-${task.id}`} placement="top">
              {timeDescription}
            </Tooltip>
          )}
        </div>

        {!isDeadline && <div className={styles.play}>
        <TimerRingButton
            isRunning={isTimerControlRunning}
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

        <div className={styles.actions}>
        <button
            ref={reminderButtonRef}
            type="button"
            onClick={(event) => {
              if (!hasLinkedReminders) onEditReminder(task.id, event.currentTarget);
              else setReminderPanelOpen((open) => !open);
            }}
            className={`${styles.pin} ${styles.reminderButton}`}
            aria-label={hasLinkedReminders ? reminderCopy.inspectTaskReminders.replace('{{title}}', task.title) : t('reminder.newReminder', { title: task.title })}
            aria-describedby={hasLinkedReminders ? `task-reminder-summary-${task.id}` : undefined}
            aria-expanded={hasLinkedReminders ? reminderPanelOpen : undefined}
            aria-controls={hasLinkedReminders ? `task-reminders-${task.id}` : undefined}
            data-reminder-state={reminderButtonState}
            disabled={isCompleting || task.status !== 'active'}
        >
          <BellIcon size="sm" aria-hidden />
        </button>
        <button
            type="button"
            onClick={() => onTogglePin(task.id)}
            className={styles.pin}
            aria-pressed={task.status === 'active' && task.pinned === true}
            aria-label={task.pinned ? t('plannerText.unpinTask', { title: task.title }) : t('plannerText.pinTask', { title: task.title })}
            disabled={isCompleting || task.status !== 'active'}
        >
          <PinIcon size="sm" filled={task.pinned === true} aria-hidden />
        </button>
        <div className={styles.desktopMenu}>
          <Dropdown
            triggerRef={desktopActionsButtonRef}
            trigger={
              <span className={styles.overflowTrigger}>
            {overflowIcon}
            <span className="sr-only">{t('plannerText.taskOptions')}</span>
          </span>
            }
            align="right"
            disabled={isCompleting}
            menuClassName={styles.taskMenu}
            focusFallback={() => document.querySelector<HTMLElement>(`[aria-label="${t('plannerText.taskListResults')}"]`)}
        >
          {!isDeadline && <DropdownItem onClick={() => onResetTimer(task.id)}>
              <RestartIcon size="xs" aria-hidden />
              {t('plannerText.resetTimer')}
            </DropdownItem>}
          {isDeadline && task.status === 'active' && (
            <DropdownItem onClick={() => onEditDeadline(task.id, rowRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? null)}>
              {t('plannerText.editDeadline')}
            </DropdownItem>
          )}
          {task.status === 'active' && (
            <DropdownItem onClick={() => onEditReminder(task.id, rowRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? null)}>
              <BellIcon size="xs" aria-hidden />
              {t('reminder.newReminder')}
            </DropdownItem>
          )}
          <DropdownItem
            onClick={() => onTogglePin(task.id)}
            disabled={task.status !== 'active'}
          >
            <PinIcon size="xs" filled={task.pinned} aria-hidden />
            <span className={task.pinned ? styles.menuPinned : undefined}>
              {task.pinned ? t('plannerText.unpinTaskMenu') : t('plannerText.pinTaskMenu')}
            </span>
          </DropdownItem>
          {task.status === 'done' && (
            <DropdownItem onClick={() => onToggleStatus(task.id)}>
              <RestartIcon size="xs" aria-hidden />
              {t('plannerText.reopenTask')}
            </DropdownItem>
          )}
          {task.status !== 'archived' ? (
              <DropdownItem onClick={() => onArchive(task.id)}>
                <ArchiveIcon size="xs" aria-hidden />
                {t('plannerText.archive')}
              </DropdownItem>
          ) : (
              <DropdownItem onClick={() => onRestore(task.id)}>
                <RestoreIcon size="xs" aria-hidden />
                {t('plannerText.unarchiveTask')}
              </DropdownItem>
          )}
          <DropdownItem onClick={() => onDelete(task.id)}>
            <TrashIcon size="xs" aria-hidden />
            {t('plannerText.delete')}
          </DropdownItem>
          </Dropdown>
        </div>
        <button
          ref={taskActionsButtonRef}
          type="button"
          className={styles.mobileActionsButton}
          onClick={() => setTaskActionsOpen(true)}
          aria-label={t('plannerText.taskOptions')}
          aria-haspopup="dialog"
          aria-expanded={taskActionsOpen}
          disabled={isCompleting}
        >
          {overflowIcon}
        </button>
        </div>
      {hasLinkedReminders && <div id={`task-reminders-${task.id}`} className={styles.reminderPanel} hidden={!reminderPanelOpen} role="group" aria-label={reminderCopy.taskReminderPanel.replace('{{title}}', task.title)}>
        <ul className={styles.reminderPanelList}>
          {reminderPresentations.map((presentation) => <li key={presentation.record.id} className={styles.reminderPanelItem}>
            <span>{presentation.record.title || task.title}</span>
            <span className={styles.reminderPanelState}>{presentation.eligible ? `${reminderCopy.scheduledFor.replace('{{time}}', formatReminderOccurrence(presentation))} · ${reminderText(i18n.resolvedLanguage ?? i18n.language).reminder[presentation.record.schedule.cadence === 'monthly-last-day' ? 'lastDayOfMonth' : presentation.record.schedule.cadence]} · ${reminderStatusText(presentation.record, reminderCopy)}` : `${reminderCopy.noFutureForTask} · ${reminderText(i18n.resolvedLanguage ?? i18n.language).reminder[presentation.record.schedule.cadence === 'monthly-last-day' ? 'lastDayOfMonth' : presentation.record.schedule.cadence]} · ${reminderStatusText(presentation.record, reminderCopy)}`}</span>
            {isEditableReminder(presentation.record) && <button type="button" onClick={() => { setReminderPanelOpen(false); onEditReminder(task.id, getReminderEditorTrigger(), presentation.record); }} aria-label={reminderCopy.editTaskReminder.replace('{{title}}', presentation.record.title || task.title)}>{reminderCopy.edit}</button>}
          </li>)}
        </ul>
        <button type="button" className={styles.addAnotherReminder} onClick={() => { setReminderPanelOpen(false); onEditReminder(task.id, getReminderEditorTrigger()); }}>{reminderCopy.addAnother}</button>
      </div>}
      <dialog
        ref={taskActionsDialogRef}
        className={styles.taskActionsDialog}
        aria-labelledby={`task-actions-title-${task.id}`}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeTaskActions(true);
        }}
        onCancel={(event) => {
          event.preventDefault();
          closeTaskActions(true);
        }}
        onClose={(event) => {
          if (!event.currentTarget.open) setTaskActionsOpen(false);
        }}
      >
        {taskActionsOpen && (
          <div
            className={styles.taskActionsSheet}
          >
            <header className={styles.taskActionsHeader}>
              <div>
                <p id={`task-actions-title-${task.id}`}>{t('plannerText.taskActions')}</p>
                <span>{task.title}</span>
              </div>
              <button
                type="button"
                className={styles.taskActionsClose}
                onClick={() => closeTaskActions(true)}
                aria-label={t('common.close')}
              >
                <CloseIcon size="sm" aria-hidden />
              </button>
            </header>
            <div className={styles.taskActionsList}>
              {task.status === 'active' && <button type="button" onClick={() => { closeTaskActions(); onMarkDone(task.id); }}><CheckIcon size="xs" aria-hidden />{t('plannerText.markDone')}</button>}
              {!isDeadline && <button type="button" onClick={() => { closeTaskActions(); onResetTimer(task.id); }}><RestartIcon size="xs" aria-hidden />{t('plannerText.resetTimer')}</button>}
              {isDeadline && task.status === 'active' && <button type="button" onClick={() => { closeTaskActions(false); onEditDeadline(task.id, taskActionsButtonRef.current); }}>{t('plannerText.editDeadline')}</button>}
              {task.status === 'active' && <button
                type="button"
                aria-label={hasLinkedReminders
                  ? reminderCopy.inspectTaskReminders.replace('{{title}}', task.title)
                  : t('reminder.newReminder', { title: task.title })}
                aria-describedby={hasLinkedReminders ? `task-reminder-summary-${task.id}` : undefined}
                onClick={() => {
                  closeTaskActions(hasLinkedReminders);
                  if (hasLinkedReminders) setReminderPanelOpen(true);
                  else onEditReminder(task.id, taskActionsButtonRef.current);
                }}><BellIcon size="xs" aria-hidden />{hasLinkedReminders ? reminderCopy.inspectTaskReminders.replace('{{title}}', task.title) : t('reminder.newReminder')}</button>}
              <button type="button" onClick={() => { closeTaskActions(); onTogglePin(task.id); }} disabled={task.status !== 'active'}><PinIcon size="xs" filled={task.pinned} aria-hidden />{task.pinned ? t('plannerText.unpinTaskMenu') : t('plannerText.pinTaskMenu')}</button>
              {task.status === 'done' && <button type="button" onClick={() => { closeTaskActions(); onToggleStatus(task.id); }}><RestartIcon size="xs" aria-hidden />{t('plannerText.reopenTask')}</button>}
              <span className={styles.taskActionsDivider} aria-hidden />
              {task.status !== 'archived'
                ? <button type="button" onClick={() => { closeTaskActions(); onArchive(task.id); }}><ArchiveIcon size="xs" aria-hidden />{t('plannerText.archive')}</button>
                : <button type="button" onClick={() => { closeTaskActions(); onRestore(task.id); }}><RestoreIcon size="xs" aria-hidden />{t('plannerText.unarchiveTask')}</button>}
              <button type="button" className={styles.taskActionsDelete} onClick={() => { closeTaskActions(); onDelete(task.id); }}><TrashIcon size="xs" aria-hidden />{t('plannerText.delete')}</button>
            </div>
          </div>
        )}
      </dialog>
      </div>
  );
}
