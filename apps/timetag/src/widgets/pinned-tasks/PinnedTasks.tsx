"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Task } from "@/domain/task.types";
import { getActivePomodoroConfig } from "@/domain/timer.logic";
import { getTaskClock } from "@/entities/task/taskTime";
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
}
function sameIds(left: string[], right: string[]) {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

/** Stable session controller shared by both list-row controls and the panel. */
export function usePinnedTasks(
  tasks: Task[],
  snapshotGeneration: number,
  onSetPinned: (id: string, pinned: boolean) => void,
  getTaskById: (id: string) => Task | undefined,
  onPinChange: (change: PinChange) => void,
): PinnedTaskController {
  const tokensRef = useRef(new Map<string, number>());
  const tokenSerialRef = useRef(0);
  const cursorVersionRef = useRef(0);
  const [order, setOrder] = useState<string[]>(() =>
    tasks.filter((task) => task.pinned).map((task) => task.id),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const pinnedIds = useMemo(
    () =>
      tasks
        .filter((task) => task.pinned && task.status === "active")
        .map((task) => task.id),
    [tasks],
  );
  useEffect(() => {
    setOrder((current) => {
      const retained = current.filter((id) => pinnedIds.includes(id));
      const next = [
        ...retained,
        ...pinnedIds.filter((id) => !retained.includes(id)),
      ];
      return sameIds(current, next) ? current : next;
    });
  }, [pinnedIds]);
  useEffect(() => {
    tokensRef.current = new Map();
    cursorVersionRef.current += 1;
  }, [snapshotGeneration]);
  useEffect(() => {
    for (const id of tokensRef.current.keys()) {
      const task = tasks.find((current) => current.id === id);
      // A lifecycle exit consumes a pin receipt even if this ID later reopens:
      // Undo must never overwrite the newer lifecycle decision.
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
    if (selectedId && pinnedTasks.some((task) => task.id === selectedId))
      return;
    const oldIndex = selectedId ? order.indexOf(selectedId) : -1;
    const nextSelected =
      oldIndex >= 0
        ? (order
            .slice(oldIndex + 1)
            .concat(order.slice(0, oldIndex).reverse())
            .find((id) => pinnedTasks.some((task) => task.id === id)) ?? null)
        : (pinnedTasks[0]?.id ?? null);
    cursorVersionRef.current += 1;
    setSelectedId(nextSelected);
  }, [order, pinnedTasks, selectedId]);
  const select = useCallback((id: string | null) => {
    cursorVersionRef.current += 1;
    setSelectedId(id);
  }, []);
  const togglePin = useCallback(
    (id: string) => {
      const task = getTaskById(id);
      if (!task) return;
      const wasPinned = task.pinned === true,
        nextPinned = !wasPinned,
        oldOrder = order,
        oldIndex = oldOrder.indexOf(id);
      const previousIds = oldOrder.slice(0, oldIndex).reverse();
      const nextIds = oldOrder.slice(oldIndex + 1);
      const nextOrder = wasPinned
        ? oldOrder.filter((current) => current !== id)
        : [...oldOrder, id];
      const previousSelected = selectedId;
      const replacement =
        wasPinned && selectedId === id
          ? (nextOrder[oldIndex] ?? nextOrder[oldIndex - 1] ?? null)
          : (selectedId ?? (nextPinned ? id : null));
      const token = ++tokenSerialRef.current,
        cursorVersion = cursorVersionRef.current + 1;
      tokensRef.current.set(id, token);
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
        setOrder((current) => {
          const without = current.filter((currentId) => currentId !== id);
          if (!wasPinned) return without;
          const nextIndex =
            nextIds
              .map((nextId) => without.indexOf(nextId))
              .find((index) => index >= 0) ?? -1;
          if (nextIndex >= 0)
            return [
              ...without.slice(0, nextIndex),
              id,
              ...without.slice(nextIndex),
            ];
          const previousIndex =
            previousIds
              .map((previousId) => without.indexOf(previousId))
              .find((index) => index >= 0) ?? -1;
          if (previousIndex >= 0)
            return [
              ...without.slice(0, previousIndex + 1),
              id,
              ...without.slice(previousIndex + 1),
            ];
          return [...without, id];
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
    [getTaskById, onPinChange, onSetPinned, order, select, selectedId],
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
  };
}

interface PinnedTasksProps {
  controller: PinnedTaskController;
  onToggleTimer: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onResetTimer: (id: string) => void;
}
function detail(task: Task): string {
  if (task.timerMode === "deadline") return "Until deadline";
  if (task.timerMode === "pomodoro")
    return `Pomodoro · ${getActivePomodoroConfig(task.pomodoro)?.cycles ?? 0} cycles`;
  return `Duration · ${Math.round(task.originalDurationSec / 60)} min`;
}
function workspaceLabel(workspace: string) {
  return workspace === "work"
    ? "Work"
    : workspace === "home"
      ? "Home"
      : workspace;
}

export function PinnedTasks({
  controller,
  onToggleTimer,
  onToggleStatus,
  onResetTimer,
}: PinnedTasksProps) {
  const { pinnedTasks, selectedTask, selectedIndex, collapsed, showDetails } =
    controller;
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
  return (
    <section
      className={`${styles.slot} timetag-pinned-slot ${collapsed ? styles.collapsed : ""}`}
      aria-label={`Pinned tasks, ${pinnedTasks.length} pinned`}
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.visibility}
          aria-expanded={!collapsed}
          aria-controls="pinned-tasks-body"
          onClick={controller.toggleCollapsed}
        >
          <span>
            Pinned tasks{" "}
            <span className={styles.count}>· {pinnedTasks.length}</span>
          </span>
          <span aria-hidden="true">{collapsed ? "⌄" : "⌃"}</span>
        </button>
        {!collapsed && selectedTask && (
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
              onClick={() => controller.togglePin(selectedTask.id)}
            >
              <span aria-hidden="true">⚑</span>
            </button>
          </div>
        )}
      </div>
      {!collapsed && (
        <div id="pinned-tasks-body" className={styles.body}>
          {!selectedTask ? (
            <div className={styles.empty} role="status">
              <strong>No pinned tasks</strong>
              <p>Pin a task from the list to keep it here.</p>
            </div>
          ) : (
            <>
              <div className={styles.summary}>
                <div className={styles.content}>
                  <h2>{selectedTask.title}</h2>
                  <p>{workspaceLabel(selectedTask.workspace)}</p>
                  <p>{detail(selectedTask)}</p>
                </div>
                <div className={styles.clock}>
                  <strong
                    data-long-time={getTaskClock(selectedTask).length > 8}
                  >
                    {getTaskClock(selectedTask)}
                  </strong>
                  <span>
                    {selectedTask.timerStatus === "running"
                      ? "Running"
                      : selectedTask.timerStatus === "paused"
                        ? "Paused"
                        : selectedTask.timerStatus === "expired"
                          ? "Expired"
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
                  <button
                    type="button"
                    className={styles.primary}
                    onClick={() => onToggleTimer(selectedTask.id)}
                    disabled={selectedTask.timerStatus === "expired"}
                  >
                    {selectedTask.timerStatus === "running" ? "Pause" : "Start"}
                  </button>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() => onToggleStatus(selectedTask.id)}
                  >
                    Done
                  </button>
                </div>
                <div className={styles.quietActions}>
                  <button
                    type="button"
                    onClick={() => onResetTimer(selectedTask.id)}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    aria-expanded={showDetails}
                    aria-controls="pinned-task-details"
                    onClick={controller.toggleDetails}
                  >
                    Details
                  </button>
                </div>
              </div>
              {showDetails && (
                <p id="pinned-task-details" className={styles.details}>
                  Workspace: {workspaceLabel(selectedTask.workspace)}.{" "}
                  {detail(selectedTask)}. Timer is {selectedTask.timerStatus}.
                </p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
