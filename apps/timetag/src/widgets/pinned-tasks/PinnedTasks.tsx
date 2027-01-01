"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { Task } from "@/domain/task.types";
import { getUrgencyLevel } from "@/domain/task.urgency";
import { getActivePomodoroConfig, getDeadlineRemainingSec } from "@/domain/timer.logic";
import { getReadableWorkspaceLabel, getTaskClock, type TaskClockFormatters } from "@/entities/task/taskTime";
import { getTaskTimeStatus, getTaskTimeStatusTranslationKey, type TaskTimeStatus } from "@/entities/task/taskTimeStatus";
import { formatTaskDate } from "@/domain/task.date";
import { localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import { useTasks } from "@/store";
import {
  CheckIcon,
  ChevronDownIcon,
  PauseIcon,
  PlayIcon,
  RestartIcon,
  IconBase,
  type IconProps,
} from "@/shared/icons";
import styles from "./PinnedTasks.module.css";
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

function PinnedGlyph({ kind, ...props }: IconProps & { kind: 'left' | 'right' | 'unpin' }) {
  return (
    <IconBase {...props}>
      {kind === 'left' && <path d="m15 18-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />}
      {kind === 'right' && <path d="m9 18 6-6-6-6" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />}
      {kind === 'unpin' && <><g transform="rotate(35 12 12)"><path d="M15.5 5.5v-2h-7M14.25 6.75v4l3.25 3.5v1.25h-3M9.75 9v1.75l-3.25 3.5v1.25H10M12 17.5v4" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} /></g><path d="m3.5 3.5 17 17" strokeLinecap="round" strokeWidth={1.8} /></>}
    </IconBase>
  );
}

export interface PinChange {
  id: string;
  title: string;
  pinned: boolean;
  undo: () => void;
  isUndoAvailable: () => boolean;
}
export interface PinnedTaskController {
  pinnedTasks: Task[];
  selectedTask: Task | null;
  selectedIndex: number;
  collapsed: boolean;
  showDetails: boolean;
  togglePin: (id: string) => void;
  move: (offset: number) => void;
  toggleCollapsed: () => void;
  toggleDetails: () => void;
  captureLifecycle: (ids: string[]) => (restoredIds: string[]) => void;
}
function sameIds(left: string[], right: string[]) {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

/** Stable manual-order controller shared by both list-row controls and the panel. */
export function usePinnedTasks(
  tasks: Task[],
  snapshotGeneration: number,
  interactionEpoch: number,
  interactionIsCurrent: () => boolean,
  captureTaskTarget: (id: string) => () => boolean,
  onSetPinned: (id: string, pinned: boolean) => void,
  getTaskById: (id: string) => Task | undefined,
  onPinChange: (change: PinChange) => void,
): PinnedTaskController {
  const tokensRef = useRef(new Map<string, number>());
  const pinIntentRef = useRef(new Map<string, number>());
  const tokenSerialRef = useRef(0);
  const cursorVersionRef = useRef(0);
  const pinOrdersRef = useRef(new Map<string, number>());
  const pinOrderSerialRef = useRef(0);
  const interactionEpochRef = useRef(interactionEpoch);
  const [order, setOrder] = useState<string[]>(() =>
    tasks.filter((task) => task.pinned).map((task) => task.id),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  const pinnedIds = useMemo(
    () =>
      tasks
        .filter((task) => task.pinned && task.status === "active")
        .map((task) => task.id),
    [tasks],
  );
  const activePinnedIds = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  useLayoutEffect(() => {
    if (interactionEpochRef.current === interactionEpoch) return;
    interactionEpochRef.current = interactionEpoch;
    pinOrdersRef.current.clear();
    pinOrderSerialRef.current = 0;
    setOrder(pinnedIds);
    setSelectedId(null);
  }, [interactionEpoch, pinnedIds]);
  useEffect(() => {
    setOrder((current) => {
      const retained = current.filter((id) => tasks.some((task) => task.id === id));
      const next = [
        ...retained,
        ...pinnedIds.filter((id) => !retained.includes(id)),
      ];
      return sameIds(current, next) ? current : next;
    });
  }, [pinnedIds, tasks]);
  useEffect(() => {
    for (const id of pinOrdersRef.current.keys()) {
      if (!activePinnedIds.has(id)) pinOrdersRef.current.delete(id);
    }
    order.forEach((id) => {
      if (activePinnedIds.has(id) && !pinOrdersRef.current.has(id))
        pinOrdersRef.current.set(id, ++pinOrderSerialRef.current);
    });
  }, [activePinnedIds, order]);
  useEffect(() => {
    tokensRef.current = new Map();
    pinIntentRef.current = new Map();
    cursorVersionRef.current += 1;
  }, [snapshotGeneration]);
  useEffect(() => {
    for (const id of tokensRef.current.keys()) {
      const task = tasks.find((current) => current.id === id);
      if (!task || task.status !== "active") tokensRef.current.delete(id);
    }
  }, [tasks]);
  const pinnedTasks = useMemo(() => {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    return order
      .map((id) => byId.get(id))
      .filter(
        (task): task is Task =>
          task?.pinned === true && task.status === "active",
      );
  }, [order, tasks]);
  const selectedIndex = Math.max(
    0,
    pinnedTasks.findIndex((task) => task.id === selectedId),
  );
  const selectedTask = pinnedTasks[selectedIndex] ?? null;
  useEffect(() => {
    if (selectedId !== null && pinnedTasks.some((task) => task.id === selectedId))
      return;
    const oldIndex = selectedId !== null ? order.indexOf(selectedId) : -1;
    const nextSelected =
      oldIndex >= 0
        ? (order
            .slice(oldIndex + 1)
            .concat(order.slice(0, oldIndex).reverse())
            .find((id) => pinnedTasks.some((task) => task.id === id)) ?? null)
        : (pinnedTasks[0]?.id ?? null);
    setSelectedId(nextSelected);
  }, [order, pinnedTasks, selectedId]);
  const select = useCallback((id: string | null) => {
    cursorVersionRef.current += 1;
    setSelectedId(id);
  }, []);
  const orderActivePins = useCallback((ids: string[], restoringId?: string) => (
    [...new Set(ids)]
      .filter((id) => {
        if (id === restoringId) return true;
        const task = getTaskById(id);
        return task?.pinned === true && task.status === "active";
      })
      .sort((left, right) => (pinOrdersRef.current.get(left) ?? Number.MAX_SAFE_INTEGER) - (pinOrdersRef.current.get(right) ?? Number.MAX_SAFE_INTEGER))
  ), [getTaskById]);
  const captureLifecycle = useCallback((ids: string[]) => {
    const affected = new Set(ids);
    order.forEach((id) => {
      if (!pinOrdersRef.current.has(id)) pinOrdersRef.current.set(id, ++pinOrderSerialRef.current);
    });
    const originalOrders = new Map([...affected].map((id) => [id, pinOrdersRef.current.get(id)]));
    const previousSelected = selectedId;
    const cursorVersion = cursorVersionRef.current;
    const pinIntents = new Map([...affected].map((id) => [id, pinIntentRef.current.get(id)]));
    return (restoredIds: string[]) => {
      if (!interactionIsCurrent()) return;
      const restored = new Set(restoredIds.filter((id) => affected.has(id)));
      if (restored.size === 0) return;
      const reorderable = new Set(
        [...restored].filter((id) => pinIntentRef.current.get(id) === pinIntents.get(id) && originalOrders.get(id) !== undefined),
      );
      reorderable.forEach((id) => pinOrdersRef.current.set(id, originalOrders.get(id)!));
      setOrder((current) => {
        return orderActivePins([...current, ...reorderable]);
      });
      if (previousSelected !== null && restored.has(previousSelected) && cursorVersionRef.current === cursorVersion && pinIntentRef.current.get(previousSelected) === pinIntents.get(previousSelected))
        setSelectedId(previousSelected);
    };
  }, [interactionIsCurrent, order, orderActivePins, selectedId]);
  const togglePin = useCallback(
    (id: string) => {
      if (!interactionIsCurrent()) return;
      const task = getTaskById(id);
      if (!task) return;
      const wasPinned = task.pinned === true,
        nextPinned = !wasPinned,
        oldOrder = order,
        oldIndex = oldOrder.indexOf(id);
      oldOrder.forEach((current) => {
        if (!pinOrdersRef.current.has(current)) pinOrdersRef.current.set(current, ++pinOrderSerialRef.current);
      });
      const oldPinOrder = pinOrdersRef.current.get(id);
      const nextOrder = wasPinned
        ? oldOrder.filter((current) => current !== id)
        : [...oldOrder.filter((current) => current !== id), id];
      const previousSelected = selectedId;
      const replacement =
        wasPinned && selectedId === id
          ? (nextOrder[oldIndex] ?? nextOrder[oldIndex - 1] ?? null)
          : (selectedId ?? (nextPinned ? id : null));
      const token = ++tokenSerialRef.current,
        cursorVersion = cursorVersionRef.current + 1;
      tokensRef.current.set(id, token);
      pinIntentRef.current.set(id, token);
      if (nextPinned) pinOrdersRef.current.set(id, ++pinOrderSerialRef.current);
      else pinOrdersRef.current.delete(id);
      setOrder(nextOrder);
      select(replacement);
      onSetPinned(id, nextPinned);
      const targetIsCurrent = captureTaskTarget(id);
      let consumed = false;
      const isUndoAvailable = () => {
        const current = getTaskById(id);
        return !consumed && targetIsCurrent() &&
          tokensRef.current.get(id) === token &&
          current?.status === "active" &&
          current.pinned === nextPinned;
      };
      const undo = () => {
        if (!isUndoAvailable()) return;
        consumed = true;
        tokensRef.current.set(id, ++tokenSerialRef.current);
        pinIntentRef.current.set(id, tokenSerialRef.current);
        if (wasPinned) pinOrdersRef.current.set(id, oldPinOrder ?? ++pinOrderSerialRef.current);
        else pinOrdersRef.current.delete(id);
        setOrder((current) => {
          return orderActivePins(
            [...current.filter((currentId) => currentId !== id), ...(wasPinned ? [id] : [])],
            wasPinned ? id : undefined,
          );
        });
        if (cursorVersionRef.current === cursorVersion)
          select(previousSelected);
        onSetPinned(id, wasPinned);
      };
      onPinChange({
        id,
        title: task.title,
        pinned: nextPinned,
        undo,
        isUndoAvailable,
      });
    },
    [captureTaskTarget, getTaskById, interactionIsCurrent, onPinChange, onSetPinned, order, orderActivePins, select, selectedId],
  );
  const move = useCallback(
    (offset: number) => {
      if (pinnedTasks.length < 2) return;
      const nextIndex = (selectedIndex + offset + pinnedTasks.length) % pinnedTasks.length;
      select(pinnedTasks[nextIndex]?.id ?? null);
    },
    [pinnedTasks, select, selectedIndex],
  );
  return {
    pinnedTasks,
    selectedTask,
    selectedIndex,
    collapsed,
    showDetails,
    togglePin,
    move,
    toggleCollapsed: () => setCollapsed((current) => !current),
    toggleDetails: () => setShowDetails((current) => !current),
    captureLifecycle,
  };
}

interface PinnedTasksProps {
  controller: PinnedTaskController;
  onBeforeLayoutChange: () => void;
  onEmptyPinnedFocus: () => void;
  onToggleTimer: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onResetTimer: (id: string) => void;
  disclosure: ReactNode;
}
function detail(task: Task, timeStatus: TaskTimeStatus, t: TFunction): string {
  if (task.timerMode === "deadline") {
    return timeStatus === 'deadline-counting'
      ? t('task.untilDeadline')
      : t('settingsText.mode.deadline');
  }
  if (task.timerMode === "pomodoro")
    return `${t('settingsText.mode.pomodoro')} · ${getActivePomodoroConfig(task.pomodoro)?.cycles ?? 0} ${t('settingsText.mode.workSessions').toLowerCase()}`;
  return `${t('settingsText.mode.duration')} · ${t('durationPicker.stockMinutes', { count: Math.round(task.originalDurationSec / 60) })}`;
}
function displayClock(task: Task, formatters: TaskClockFormatters): string {
  const clock = getTaskClock(task, "pinned", formatters);
  return task.timerMode === 'pomodoro' && clock === '00:00' ? '0:00' : clock;
}

function ringProgress(task: Task, remainingSec: number): number | null {
  const total = task.originalDurationSec;
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remainingSec))
    return null;
  return Math.max(0, Math.min(1, remainingSec / total));
}
export function PinnedTasks({
  controller,
  onBeforeLayoutChange,
  onEmptyPinnedFocus,
  onToggleTimer,
  onToggleStatus,
  onResetTimer,
  disclosure,
}: PinnedTasksProps) {
  const { workspaceEntries } = useTasks();
  const { t, i18n } = useTranslation();
  const { pinnedTasks, selectedTask, selectedIndex, collapsed, showDetails } =
    controller;
  const isRestartable = selectedTask?.status === 'active'
    && selectedTask.timerStatus === 'expired'
    && selectedTask.timerMode !== 'deadline';
  const deadlineRemainingSec = selectedTask?.timerMode === 'deadline' && selectedTask.status === 'active'
    ? getDeadlineRemainingSec(selectedTask.targetAt, new Date().toISOString(), Boolean(selectedTask.timerControls?.allowOverdue))
    : null;
  const displayedSelectedTask = selectedTask && deadlineRemainingSec !== null
    ? { ...selectedTask, remainingSec: deadlineRemainingSec }
    : selectedTask;
  const selectedTimeStatus = displayedSelectedTask
    ? getTaskTimeStatus(displayedSelectedTask)
    : null;
  const selectedUrgency = displayedSelectedTask
    ? getUrgencyLevel(displayedSelectedTask)
    : null;
  const isApproachingDeadline = selectedTimeStatus === 'deadline-counting'
    && (selectedUrgency === 'warn' || selectedUrgency === 'danger');
  const clockFormatters: TaskClockFormatters = {
    day: (count) => t('durationPicker.stockDay', { count }),
    hour: (count) => t('durationPicker.stockHour', { count }),
    minute: (count) => t('durationPicker.stockMinutes', { count }),
  };
  const selectedWorkspaceLabel = selectedTask
    ? localizeBuiltInWorkspaceLabel(
      selectedTask.workspace,
      getReadableWorkspaceLabel(selectedTask.workspace, workspaceEntries, (id) => t('workspace.unknown', { id })),
      { work: t('workspace.defaultWork'), home: t('workspace.defaultHome') },
    )
    : '';
  const selectedTimerState = selectedTimeStatus
    ? t(getTaskTimeStatusTranslationKey(selectedTimeStatus))
    : t('plannerText.ready');
  const selectedDetail = selectedTask
    ? detail(selectedTask, selectedTimeStatus ?? 'ready', t)
    : '';
  const handleTimerAction = () => {
    if (!selectedTask) return;
    if (isRestartable) {
      onResetTimer(selectedTask.id);
      onToggleTimer(selectedTask.id);
      return;
    }
    onToggleTimer(selectedTask.id);
  };
  const selectedClock = displayedSelectedTask ? displayClock(displayedSelectedTask, clockFormatters) : '';
  const remainingForRing = deadlineRemainingSec ?? selectedTask?.remainingSec ?? 0;
  const ringValue = selectedTask ? ringProgress(selectedTask, remainingForRing) : null;
  const ringOffset = 596.9026 * (1 - (ringValue ?? 0));
  const handleUnpin = (event: MouseEvent<HTMLButtonElement>) => {
    if (!selectedTask) return;

    const shouldMoveFocusToList = pinnedTasks.length === 1
      && document.activeElement === event.currentTarget;

    controller.togglePin(selectedTask.id);

    if (shouldMoveFocusToList) {
      const unpinButton = event.currentTarget;
      requestAnimationFrame(() => {
        if (document.activeElement === unpinButton || document.activeElement === document.body)
          onEmptyPinnedFocus();
      });
    }
  };
  if (!selectedTask || pinnedTasks.length === 0) return null;
  return (
    <section
      id="timetag-pinned-panel"
      className={`${styles.slot} timetag-pinned-slot`}
      aria-label={t('toolbar.pinned', { count: pinnedTasks.length })}
    >
      <div className={styles.header}>
        {disclosure}
        {!collapsed && <div className={styles.headerActions}>
            {pinnedTasks.length > 1 && <div
              className={styles.navigation}
              role="group"
              aria-label={t('pinned.navigation')}
            >
              <button
                type="button"
                aria-label={t('pinned.previous')}
                disabled={pinnedTasks.length <= 1}
                onClick={() => controller.move(-1)}
              >
                <PinnedGlyph kind="left" size="sm" aria-hidden />
              </button>
              <span aria-live="polite">
                {t('pinned.position', { current: selectedIndex + 1, total: pinnedTasks.length })}
              </span>
              <button
                type="button"
                aria-label={t('pinned.next')}
                disabled={pinnedTasks.length <= 1}
                onClick={() => controller.move(1)}
              >
                <PinnedGlyph kind="right" size="sm" aria-hidden />
              </button>
            </div>}
            <button
              type="button"
              className={styles.unpin}
              aria-label={t('plannerText.unpinTask', { title: selectedTask.title })}
              onClick={handleUnpin}
            >
              <PinnedGlyph kind="unpin" size="sm" aria-hidden />
              <span className={styles.unpinLabel}>{t('plannerText.unpin')}</span>
            </button>
          </div>}
      </div>
        <div
          id="timetag-pinned-content"
          className={styles.body}
          data-pinned-timer-mode={selectedTask.timerMode}
          data-time-status={selectedTimeStatus ?? undefined}
          data-time-approaching={isApproachingDeadline ? 'true' : undefined}
          hidden={collapsed}
        >
              <div className={styles.summary}>
                <div className={styles.content}>
                  <div className={styles.titleStack}>
                    <h2 className={styles.title}>{selectedTask.title}</h2>
                    {/* Intrinsic, inert sizing keeps a short selected pin from shrinking
                        the panel before another eligible pin with a wrapped title is shown. */}
                    <span className={styles.titleSizer} aria-hidden="true">
                      {pinnedTasks.map((task) => <span key={task.id}>{task.title}</span>)}
                    </span>
                  </div>
                  <p className={styles.kicker}>
                    <span>{selectedWorkspaceLabel}</span>
                    <span className={styles.detailSeparator} aria-hidden="true"> · </span>
                    <span>{selectedDetail}</span>
                  </p>
                  <div className={styles.metadata}>
                    {formatTaskDate(selectedTask.timerMode === 'deadline' ? selectedTask.targetAt : selectedTask.dueAt, new Date(), i18n.resolvedLanguage === 'ru' ? 'ru' : 'en') && <p className={styles.meta}>{formatTaskDate(selectedTask.timerMode === 'deadline' ? selectedTask.targetAt : selectedTask.dueAt, new Date(), i18n.resolvedLanguage === 'ru' ? 'ru' : 'en')}</p>}
                  </div>
                </div>
                <div className={styles.clock}>
                  <svg
                    className={styles.ring}
                    viewBox="0 0 220 220"
                    role="progressbar"
                    aria-label={t('plannerText.timeRemaining')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={ringValue === null ? undefined : Math.round(ringValue * 100)}
                    aria-valuetext={selectedClock}
                  >
                    <circle className={styles.ringTrack} cx="110" cy="110" r="95" />
                    <circle className={styles.ringValue} cx="110" cy="110" r="95" strokeDasharray="596.9026" strokeDashoffset={ringOffset} data-active={ringValue !== null && ringValue > 0 || undefined} />
                  </svg>
                  <svg
                    className={styles.linearProgress}
                    viewBox="0 0 100 4"
                    preserveAspectRatio="none"
                    role="progressbar"
                    aria-label={t('plannerText.timeRemaining')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={ringValue === null ? undefined : Math.round(ringValue * 100)}
                    aria-valuetext={selectedClock}
                  >
                    <rect className={styles.linearTrack} x="0" y="0" width="100" height="4" rx="2" />
                    <rect className={styles.linearValue} x="0" y="0" width={(ringValue ?? 0) * 100} height="4" rx="2" data-active={ringValue !== null && ringValue > 0 || undefined} />
                  </svg>
                  <strong
                    data-long-time={selectedClock.length > 8}
                  >
                    {selectedClock}
                  </strong>
                  <span className={styles.timeStatus}>
                    {selectedTimerState}
                  </span>
                </div>
              </div>
              <div className={styles.actions}>
                <div className={styles.primaryActions}>
                  {selectedTask.timerMode !== "deadline" && <button
                    type="button"
                    className={`${styles.primary} ${styles.timerAction}`}
                    onClick={handleTimerAction}
                    disabled={selectedTask.status !== 'active'}
                  >
                    {selectedTask.timerStatus === "running" ? <><PauseIcon size="xs" aria-hidden />{t('plannerText.pause')}</> : isRestartable ? <><RestartIcon size="xs" aria-hidden />{t('plannerText.restart')}</> : <><PlayIcon size="xs" aria-hidden />{t('plannerText.start')}</>}
                  </button>}
                  <button
                    type="button"
                    className={`${styles.secondary} ${styles.completeAction}`}
                    onClick={() => onToggleStatus(selectedTask.id)}
                  >
                    <CheckIcon size="xs" aria-hidden />{t('plannerText.markDone')}
                  </button>
                </div>
                <div className={styles.quietActions}>
                  {selectedTask.timerMode !== "deadline" && <button
                    type="button"
                    className={styles.resetAction}
                    onClick={() => onResetTimer(selectedTask.id)}
                  >
                    <RestartIcon size="sm" className={styles.resetIcon} aria-hidden />{t('plannerText.reset')}
                  </button>}
                  <button
                    type="button"
                    className={styles.detailsAction}
                    aria-expanded={showDetails}
                    aria-controls="pinned-task-details"
                    onClick={() => {
                      onBeforeLayoutChange();
                      controller.toggleDetails();
                    }}
                  >
                    {t('plannerText.details')} <ChevronDownIcon size="xs" aria-hidden />
                  </button>
                </div>
              </div>
              {showDetails && (
                <p id="pinned-task-details" className={styles.details}>
                  {t('plannerText.workspaceDetail', { workspace: selectedWorkspaceLabel })}{" "}
                  {selectedDetail}. {selectedTask.timerMode === "deadline" && selectedTimeStatus === 'deadline-counting'
                    ? t('plannerText.deadlineFollowsTime')
                    : t('plannerText.timerState', { status: selectedTimerState })}
                </p>
              )}
        </div>
    </section>
  );
}
