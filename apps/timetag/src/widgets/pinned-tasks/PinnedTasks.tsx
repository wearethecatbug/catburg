"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import type { Task } from "@/domain/task.types";
import { getActivePomodoroConfig, getDeadlineRemainingSec } from "@/domain/timer.logic";
import { getReadableWorkspaceLabel, getTaskClock } from "@/entities/task/taskTime";
import { formatTaskDate, isCanonicalIsoTimestamp } from "@/domain/task.date";
import { useTasks } from "@/store";
import {
  CheckIcon,
  ChevronDownIcon,
  PauseIcon,
  PinIcon,
  PlayIcon,
  RestartIcon,
} from "@/shared/icons";
import styles from "./PinnedTasks.module.css";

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
  }, [order, orderActivePins, selectedId]);
  const togglePin = useCallback(
    (id: string) => {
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
      let consumed = false;
      const isUndoAvailable = () => {
        const current = getTaskById(id);
        return !consumed &&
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
    [getTaskById, onPinChange, onSetPinned, order, orderActivePins, select, selectedId],
  );
  const move = useCallback(
    (offset: number) => {
      const target = pinnedTasks[selectedIndex + offset];
      if (target) select(target.id);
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
  onToggleTimer: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onResetTimer: (id: string) => void;
  pinnedToggleRef: RefObject<HTMLButtonElement | null>;
}
function detail(task: Task): string {
  if (task.timerMode === "deadline") return "Until deadline";
  if (task.timerMode === "pomodoro")
    return `Pomodoro · ${getActivePomodoroConfig(task.pomodoro)?.cycles ?? 0} cycles`;
  return `Duration · ${Math.round(task.originalDurationSec / 60)} min`;
}
function displayClock(task: Task): string {
  const clock = getTaskClock(task, "pinned");
  return task.timerMode === 'pomodoro' && clock === '00:00' ? '0:00' : clock;
}
export function PinnedTasks({
  controller,
  onBeforeLayoutChange,
  onToggleTimer,
  onToggleStatus,
  onResetTimer,
  pinnedToggleRef,
}: PinnedTasksProps) {
  const { workspaceEntries } = useTasks();
  const { pinnedTasks, selectedTask, selectedIndex, collapsed, showDetails } =
    controller;
  const isRestartable = selectedTask?.status === 'active'
    && selectedTask.timerStatus === 'expired'
    && selectedTask.timerMode !== 'deadline';
  const hasDeadlineTarget = selectedTask?.timerMode === 'deadline'
    && isCanonicalIsoTimestamp(selectedTask.targetAt);
  const deadlineRemainingSec = selectedTask?.timerMode === 'deadline' && selectedTask.status === 'active'
    ? getDeadlineRemainingSec(selectedTask.targetAt, new Date().toISOString(), Boolean(selectedTask.timerControls?.allowOverdue))
    : null;
  const displayedSelectedTask = selectedTask && deadlineRemainingSec !== null
    ? { ...selectedTask, remainingSec: deadlineRemainingSec }
    : selectedTask;
  const isOverdueDeadline = selectedTask?.status === 'active'
    && selectedTask.timerMode === 'deadline'
    && (deadlineRemainingSec ?? selectedTask.remainingSec) < 0;
  const handleTimerAction = () => {
    if (!selectedTask) return;
    if (isRestartable) {
      onResetTimer(selectedTask.id);
      onToggleTimer(selectedTask.id);
      return;
    }
    onToggleTimer(selectedTask.id);
  };
  const progress = selectedTask
    ? Math.max(
        0,
        Math.min(
          100,
          (selectedTask.remainingSec /
            Math.max(1, selectedTask.originalDurationSec)) *
            100,
        ),
      )
    : 0;
  const selectedClock = displayedSelectedTask ? displayClock(displayedSelectedTask) : '';
  const handleUnpin = (event: MouseEvent<HTMLButtonElement>) => {
    if (!selectedTask) return;

    const shouldRestoreToggleFocus = pinnedTasks.length === 1
      && document.activeElement === event.currentTarget;

    controller.togglePin(selectedTask.id);

    if (shouldRestoreToggleFocus)
      requestAnimationFrame(() => pinnedToggleRef.current?.focus());
  };
  return (
    <section
      id="timetag-pinned-panel"
      className={`${styles.slot} timetag-pinned-slot`}
      aria-label={`Pinned tasks, ${pinnedTasks.length} pinned`}
      hidden={collapsed}
    >
      <div className={styles.header}>
        {selectedTask && (
          <div className={styles.headerActions}>
            <div
              className={styles.navigation}
              aria-label="Pinned task navigation"
            >
              <button
                type="button"
                aria-label="Previous pinned task"
                disabled={selectedIndex === 0}
                onClick={() => controller.move(-1)}
              >
                ‹
              </button>
              <span aria-live="polite">
                {selectedIndex + 1} of {pinnedTasks.length}
              </span>
              <button
                type="button"
                aria-label="Next pinned task"
                disabled={selectedIndex === pinnedTasks.length - 1}
                onClick={() => controller.move(1)}
              >
                ›
              </button>
            </div>
            <button
              type="button"
              className={styles.unpin}
              aria-label={`Unpin ${selectedTask.title}`}
              onClick={handleUnpin}
            >
              <PinIcon size="sm" filled aria-hidden />
              <span className={styles.unpinLabel}>Unpin</span>
            </button>
          </div>
        )}
      </div>
        <div className={styles.body}>
          {!selectedTask ? (
            <div className={styles.empty} role="status">
              <strong>No pinned tasks</strong>
              <p>Pin a task from the list to keep it here.</p>
            </div>
          ) : (
            <>
              <div className={styles.summary}>
                <div className={styles.content}>
                  <h2 className={styles.title}>{selectedTask.title}</h2>
                    {/* Intrinsic, inert sizing keeps a short selected pin from shrinking
                        the panel before another eligible pin with a wrapped title is shown. */}
                    <span className={styles.titleSizer} aria-hidden="true">
                      {pinnedTasks.map((task) => <span key={task.id}>{task.title}</span>)}
                    </span>
                  <div className={styles.metadata}>
                    <p className={styles.meta}>
                      <span>{getReadableWorkspaceLabel(selectedTask.workspace, workspaceEntries)}</span>
                      {formatTaskDate(selectedTask.timerMode === 'deadline' ? selectedTask.targetAt : selectedTask.dueAt) && <><span className={styles.detailSeparator} aria-hidden="true"> · </span><span>{formatTaskDate(selectedTask.timerMode === 'deadline' ? selectedTask.targetAt : selectedTask.dueAt)}</span></>}
                    </p>
                    <p className={styles.modeDetail}>{detail(selectedTask)}</p>
                  </div>
                </div>
                <div className={styles.clock}>
                  <strong
                    data-long-time={selectedClock.length > 8}
                  >
                    {selectedClock}
                  </strong>
                  <span>
                    {selectedTask.timerMode === 'deadline'
                      ? !hasDeadlineTarget ? "Set a deadline"
                        : isOverdueDeadline ? "Overdue"
                          : selectedTask.timerStatus === "expired" ? "Time is up"
                            : "Counting to deadline"
                      : isOverdueDeadline
                      ? "Overdue"
                      : selectedTask.timerStatus === "running"
                        ? "Running"
                        : selectedTask.timerStatus === "paused"
                          ? "Paused"
                          : selectedTask.timerStatus === "expired"
                          ? "Time is up"
                          : "Ready"}
                  </span>
                </div>
              </div>
              {selectedTask.timerMode !== "deadline" && (
                <div
                  className={styles.progress}
                  data-running={selectedTask.timerStatus === "running"}
                  role="progressbar"
                  aria-label="Time remaining"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(progress)}
                >
                  <span style={{ width: `${progress}%` }} />
                </div>
              )}
              <div className={styles.actions}>
                <div className={styles.primaryActions}>
                  {selectedTask.timerMode !== "deadline" && <button
                    type="button"
                    className={styles.primary}
                    onClick={handleTimerAction}
                    disabled={selectedTask.status !== 'active'}
                  >
                    {selectedTask.timerStatus === "running" ? <><PauseIcon size="xs" aria-hidden />Pause</> : isRestartable ? <><RestartIcon size="xs" aria-hidden />Restart</> : <><PlayIcon size="xs" aria-hidden />Start</>}
                  </button>}
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() => onToggleStatus(selectedTask.id)}
                  >
                    <CheckIcon size="xs" aria-hidden />Done
                  </button>
                </div>
                <div className={styles.quietActions}>
                  {selectedTask.timerMode !== "deadline" && <button
                    type="button"
                    onClick={() => onResetTimer(selectedTask.id)}
                  >
                    Reset
                  </button>}
                  <button
                    type="button"
                    aria-expanded={showDetails}
                    aria-controls="pinned-task-details"
                    onClick={() => {
                      onBeforeLayoutChange();
                      controller.toggleDetails();
                    }}
                  >
                    Details <ChevronDownIcon size="xs" aria-hidden />
                  </button>
                </div>
              </div>
              {showDetails && (
                <p id="pinned-task-details" className={styles.details}>
                  Workspace: {getReadableWorkspaceLabel(selectedTask.workspace, workspaceEntries)}.{" "}
                  {detail(selectedTask)}. {selectedTask.timerMode === "deadline"
                    ? "Deadline follows the current time."
                    : `Timer is ${selectedTask.timerStatus}.`}
                </p>
              )}
            </>
          )}
        </div>
    </section>
  );
}
