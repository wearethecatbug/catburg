'use client';

import React, { type RefObject } from 'react';
import { TaskRow } from '@/entities';
import { DeadlineEditor } from './DeadlineEditor';
import type { Task } from '@/domain/task.types';
import type { ReminderRecord } from '@/domain/reminder.contract';
import { useTasks } from '@/store';
import { useSyncCoordinator } from '@/features/sync/provider';
import type { TaskOrderScope } from '@/features/sync/client';
import { getTaskReminderPresentations } from '@/features/reminders/task-reminder-presentation';
import { ClipboardIcon } from '@/shared/icons';
import { MoveTaskDialog, OrderGrip } from './ManualOrderEditor';
import orderStyles from './ManualOrderEditor.module.css';
import styles from './TaskList.module.css';
import { useTranslation } from 'react-i18next';

interface TaskListProps {
  resultRef: RefObject<HTMLDivElement | null>;
  orderRetryRef: RefObject<HTMLButtonElement | null>;
  onDeleteTask: (id: string) => void;
  onTogglePin: (id: string) => void;
  onTransition: (ids: string[], status: 'active' | 'done' | 'archived') => void;
  onMarkDone: (id: string, exitDelayMs: number) => boolean;
  onRegisterPendingDoneCancellation: (cancel: (ids: string[]) => void) => void;
  onEditReminder: (id: string, trigger: HTMLButtonElement | null, reminder?: ReminderRecord) => void;
  remotePendingReminderKeys: ReadonlyMap<string, string>;
  animationsEnabled: boolean;
  isSelecting: boolean;
  compact?: boolean;
  isOrderEditing: boolean;
  onOrderEditingChange: (editing: boolean, restoreFocus?: boolean) => void;
  reminderEditor?: { taskId: string; content: React.ReactNode } | null;
}

interface RenderedTask {
  task: Task;
  isCompleting: boolean;
}

interface DeadlineEditingSession {
  id: string;
  openedTargetAt: string | undefined;
  returnFocusTarget: HTMLButtonElement | null;
}

interface AccountOrderGesture extends TaskOrderScope {
  revision: number | null;
  ids: readonly string[];
}

interface ManualOrderGesture {
  movedId: string;
  pageIds: readonly string[];
  eligibleIds: readonly string[];
  isPageCurrent: () => boolean;
  account: AccountOrderGesture | null;
}

interface MoveTaskSession {
  task: Task;
  trigger: HTMLButtonElement;
  gesture: ManualOrderGesture;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left === right || (left.length === right.length && left.every((id, index) => id === right[index]));
}

export function TaskList({ resultRef, orderRetryRef, onDeleteTask, onTogglePin, onTransition, onMarkDone, onRegisterPendingDoneCancellation, onEditReminder, remotePendingReminderKeys, animationsEnabled, isSelecting, compact = false, isOrderEditing, onOrderEditingChange, reminderEditor = null }: TaskListProps) {
  const { t } = useTranslation();
  const coordinator = useSyncCoordinator();
  const {
    filteredTasks,
    toggleTimer,
    resetTimer,
    toggleSelect,
    updateTask,
    taskPage,
    setTaskPage,
    captureManualOrderPage,
    moveTaskInOrder,
    isInteractionScopeCurrent,
    state,
    reminders,
    isViewingTaskGroup,
    returnToSavedView,
    hasBaseTasks,
    clearSearchAndFilters,
  } = useTasks();
  const [reminderOpenedAtIso, setReminderOpenedAtIso] = React.useState(() => new Date().toISOString());
  const [usesMidWidthClock, setUsesMidWidthClock] = React.useState(false);
  const pendingDoneTimeoutsRef = React.useRef(new Map<string, number>());
  const [deadlineEditingSession, setDeadlineEditingSession] = React.useState<DeadlineEditingSession | null>(null);
  const [pendingDoneTasks, setPendingDoneTasks] = React.useState<Map<string, { task: Task; followingTaskIds: string[]; viewKey: string }>>(() => new Map());
  const [moveSession, setMoveSession] = React.useState<MoveTaskSession | null>(null);
  const [dragGesture, setDragGesture] = React.useState<ManualOrderGesture | null>(null);
  const [orderDropTarget, setOrderDropTarget] = React.useState<{ id: string; placement: 'before' | 'after' } | null>(null);

  React.useEffect(() => {
    const range = window.matchMedia('(min-width: 525px) and (max-width: 640px)');
    const sync = () => setUsesMidWidthClock(range.matches);
    sync();
    range.addEventListener('change', sync);
    return () => range.removeEventListener('change', sync);
  }, []);
  const viewKey = JSON.stringify({
    workspace: state.workspace,
    filter: state.filter,
    sort: state.sort,
    searchQuery: state.searchQuery,
    viewTarget: state.viewTarget,
    isSelecting, taskPage: taskPage.number,
  });
  const visiblePendingDoneTasks = new Map(
    [...pendingDoneTasks].filter(([, pendingTask]) => pendingTask.viewKey === viewKey),
  );

  const pageTasks = taskPage.items;
  const visibleTasks = pageTasks.filter((task) => !visiblePendingDoneTasks.has(task.id));
  const remindersByTask = React.useMemo(() => reminders.reduce<Map<string, ReminderRecord[]>>((grouped, reminder) => {
    if (reminder.kind !== 'scheduled' || reminder.taskId === undefined) return grouped;
    const linked = grouped.get(reminder.taskId);
    if (linked) linked.push(reminder);
    else grouped.set(reminder.taskId, [reminder]);
    return grouped;
  }, new Map()), [reminders]);
  // One list-level refresh keeps an already-rendered schedule from claiming a
  // past delivery. Rows do not own timers or duplicate the reminder store.
  const reminderPresentationsByTask = React.useMemo(() => new Map(visibleTasks.map((task) => [
    task.id,
    getTaskReminderPresentations(task, remindersByTask.get(task.id) ?? [], reminderOpenedAtIso),
  ])), [reminderOpenedAtIso, remindersByTask, visibleTasks]);
  const nextReminderRefreshAt = React.useMemo(() => [...reminderPresentationsByTask.values()]
    .flatMap((presentations) => presentations.map((presentation) => Date.parse(presentation.occurrenceAt ?? '')))
    .filter((instant) => Number.isFinite(instant) && instant > Date.parse(reminderOpenedAtIso))
    .reduce<number | null>((earliest, instant) => earliest === null || instant < earliest ? instant : earliest, null), [reminderOpenedAtIso, reminderPresentationsByTask]);
  React.useEffect(() => {
    if (nextReminderRefreshAt === null) return undefined;
    const timeout = window.setTimeout(() => setReminderOpenedAtIso(new Date().toISOString()), Math.min(Math.max(1, nextReminderRefreshAt - Date.now()), 2_147_483_647));
    return () => window.clearTimeout(timeout);
  }, [nextReminderRefreshAt, reminderOpenedAtIso]);
  const handleReturn = () => {
    returnToSavedView();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  const moveToPage = (number: number) => {
    setTaskPage(number);
    requestAnimationFrame(() => { resultRef.current?.scrollIntoView({ block: 'start' }); resultRef.current?.focus({ preventScroll: true }); });
  };

  const handleClearSearchAndFilters = () => {
    clearSearchAndFilters();
    requestAnimationFrame(() => resultRef.current?.focus());
  };

  const closeDeadlineEditor = React.useCallback(() => {
    const returnFocusTarget = deadlineEditingSession?.returnFocusTarget;
    setDeadlineEditingSession(null);
    requestAnimationFrame(() => {
      if (returnFocusTarget?.isConnected && !returnFocusTarget.disabled) {
        returnFocusTarget.focus({ preventScroll: true });
      } else {
        resultRef.current?.focus({ preventScroll: true });
      }
    });
  }, [deadlineEditingSession, resultRef]);

  const openDeadlineEditor = React.useCallback((id: string, returnFocusTarget: HTMLButtonElement | null) => {
    const task = state.tasks.find((candidate) => candidate.id === id);
    if (!task || task.status !== 'active' || task.timerMode !== 'deadline') return;
    setDeadlineEditingSession({ id, openedTargetAt: task.targetAt, returnFocusTarget });
  }, [state.tasks]);

  const editingDeadlineTask = deadlineEditingSession
    ? state.tasks.find((task) => task.id === deadlineEditingSession.id && task.status === 'active' && task.timerMode === 'deadline')
    : undefined;

  React.useEffect(() => {
    if (deadlineEditingSession && !editingDeadlineTask) closeDeadlineEditor();
  }, [closeDeadlineEditor, deadlineEditingSession, editingDeadlineTask]);

  const clearPendingDone = React.useCallback((ids: string[]) => {
    const scheduledIds = ids.filter((id) => pendingDoneTimeoutsRef.current.has(id));
    if (scheduledIds.length === 0) return;
    scheduledIds.forEach((id) => {
      window.clearTimeout(pendingDoneTimeoutsRef.current.get(id));
      pendingDoneTimeoutsRef.current.delete(id);
    });
    setPendingDoneTasks((currentTasks) => {
      const next = new Map(currentTasks);
      scheduledIds.forEach((id) => next.delete(id));
      return next;
    });
  }, []);

  const markDoneFromRow = React.useCallback((task: Task, followingTaskIds: string[]) => {
    if (task.status !== 'active' || pendingDoneTimeoutsRef.current.has(task.id)) return;
    const prefersReducedMotion = !animationsEnabled || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const exitDelayMs = prefersReducedMotion ? 150 : 1000;
    const completionAction = document.activeElement;
    const completionActionWasFocused = completionAction?.getAttribute('aria-describedby') === `done-tooltip-${task.id}`;
    if (!onMarkDone(task.id, exitDelayMs)) return;

    // Move focus before the completing row becomes inert. This only runs when
    // the action owned focus at activation, so unrelated interactions keep
    // their existing focus.
    if (completionActionWasFocused) resultRef.current?.focus({ preventScroll: true });

    setPendingDoneTasks((currentTasks) => {
      const next = new Map(currentTasks);
      next.set(task.id, { task, followingTaskIds, viewKey });
      return next;
    });
    const timeout = window.setTimeout(() => {
      if (!pendingDoneTimeoutsRef.current.has(task.id)) return;
      pendingDoneTimeoutsRef.current.delete(task.id);
      setPendingDoneTasks((currentTasks) => {
        const next = new Map(currentTasks);
        next.delete(task.id);
        return next;
      });
    }, exitDelayMs);
    pendingDoneTimeoutsRef.current.set(task.id, timeout);
  }, [animationsEnabled, onMarkDone, resultRef, viewKey]);

  React.useEffect(() => () => {
    pendingDoneTimeoutsRef.current.forEach((timeout) => window.clearTimeout(timeout));
  }, []);

  React.useEffect(() => {
    onRegisterPendingDoneCancellation(clearPendingDone);
    return () => onRegisterPendingDoneCancellation(() => {});
  }, [clearPendingDone, onRegisterPendingDoneCancellation]);

  React.useEffect(() => {
    const staleIds = [...pendingDoneTasks]
      .filter(([, pendingTask]) => pendingTask.viewKey !== viewKey)
      .map(([id]) => id);
    if (staleIds.length > 0) clearPendingDone(staleIds);
  }, [clearPendingDone, pendingDoneTasks, viewKey]);

  const renderedTasks: RenderedTask[] = visibleTasks.map((task) => ({ task, isCompleting: false }));
  // Replay transient departures from newest to oldest. Each snapshot keeps every
  // row that followed it at activation, so it stays at its original position if
  // an adjacent snapshot leaves before its own visual confirmation ends.
  [...visiblePendingDoneTasks.values()].reverse().forEach(({ task, followingTaskIds }) => {
    const insertionIndex = renderedTasks.findIndex(({ task: renderedTask }) => followingTaskIds.includes(renderedTask.id));
    renderedTasks.splice(insertionIndex < 0 ? renderedTasks.length : insertionIndex, 0, { task, isCompleting: true });
  });
  renderedTasks.splice(taskPage.size);
  const eligibleOrderTasks = renderedTasks.filter(({ isCompleting }) => !isCompleting).map(({ task }) => task);
  const pageTaskIds = pageTasks.map((task) => task.id);
  const eligibleTaskIds = eligibleOrderTasks.map((task) => task.id);

  const isGestureCurrent = (gesture: ManualOrderGesture) => {
    if (!isOrderEditing || !gesture.isPageCurrent() || !sameIds(gesture.eligibleIds, eligibleTaskIds)) return false;
    const status = coordinator.getStatus();
    const order = coordinator.getTaskOrder();
    const { account } = gesture;
    if (account === null) return status.uid === null && order.kind === 'inactive';
    return order.kind !== 'inactive' && order.canMove && order.uid === account.uid && order.generation === account.generation
      && status.uid === account.uid && status.generation === account.generation
      && order.revision === account.revision && sameIds(account.ids, order.ids);
  };
  const openOrderGesture = (movedId: string): ManualOrderGesture | null => {
    const order = state.accountTaskOrder;
    const gesture: ManualOrderGesture = {
      movedId, pageIds: pageTaskIds, eligibleIds: eligibleTaskIds,
      isPageCurrent: captureManualOrderPage(pageTaskIds),
      account: order && order.kind !== 'inactive' ? order : null,
    };
    return eligibleTaskIds.includes(movedId) && isGestureCurrent(gesture) ? gesture : null;
  };
  const activeDrag = dragGesture && isGestureCurrent(dragGesture) ? dragGesture : null;

  React.useEffect(() => {
    if (isOrderEditing && (state.viewTarget || state.sort.field !== 'myOrder' || isSelecting || eligibleOrderTasks.length < 2)) onOrderEditingChange(false);
  }, [eligibleOrderTasks.length, isOrderEditing, isSelecting, onOrderEditingChange, state.sort.field, state.viewTarget]);
  const clearOrderDrag = React.useCallback(() => {
    setDragGesture(null);
    setOrderDropTarget(null);
  }, []);

  React.useEffect(() => {
    if (dragGesture && !activeDrag) clearOrderDrag();
  }, [activeDrag, clearOrderDrag, dragGesture]);

  const closeMoveSession = React.useCallback(() => {
    const returnFocusTarget = moveSession?.trigger;
    setMoveSession(null);

    requestAnimationFrame(() => {
      if (!isInteractionScopeCurrent(state.interactionEpoch)) return;
      const active = document.activeElement;
      if (active !== document.body && active !== returnFocusTarget) return;
      if (returnFocusTarget?.isConnected && !returnFocusTarget.disabled) {
        returnFocusTarget.focus({ preventScroll: true });
        return;
      }

      if (!orderRetryRef.current?.isConnected) resultRef.current?.focus({ preventScroll: true });
    });
  }, [isInteractionScopeCurrent, moveSession, orderRetryRef, resultRef, state.interactionEpoch]);

  React.useEffect(() => {
    if (!isOrderEditing) return;

    const frame = requestAnimationFrame(() => {
      resultRef.current
        ?.querySelector<HTMLButtonElement>('[data-order-grip]')
        ?.focus({ preventScroll: true });
    });

    return () => cancelAnimationFrame(frame);
  }, [isOrderEditing, resultRef]);

  const moveTask = (gesture: ManualOrderGesture, targetId: string, placement: 'before' | 'after') => {
    if (!isGestureCurrent(gesture) || targetId === gesture.movedId || !gesture.eligibleIds.includes(targetId)) return;
    const { account, movedId, pageIds, eligibleIds } = gesture;
    if (account === null) {
      moveTaskInOrder(movedId, targetId, placement, pageIds, eligibleIds);
      return;
    }
    const { uid, generation, revision } = account;
    // The coordinator publishes actionable storage/network/choice outcomes.
    void coordinator.moveTaskOrder({ uid, generation, revision, scopeIds: eligibleIds, movedId, targetId, placement }).catch(() => undefined);
  };
  const openMoveDialog = (task: Task, trigger: HTMLButtonElement) => {
    const gesture = openOrderGesture(task.id);
    if (gesture) setMoveSession({ task, trigger, gesture });
  };
  const getDropPlacement = (event: React.DragEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
  };
  const handleToggleStatus = (id: string) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    clearPendingDone([id]);
    if (task.status === 'active') {
      onTransition([id], 'done');
    } else if (task.status === 'done') {
      onTransition([id], 'active');
    }
  };

  const handleArchive = (id: string) => {
    clearPendingDone([id]);
    onTransition([id], 'archived');
  };

  const emptyStatusMessage = state.filter.status === 'done'
    ? t('task.noCompletedTasks')
    : state.filter.status === 'archived'
      ? t('task.noArchivedTasks')
      : state.filter.status === 'all'
        ? t('task.noTasks')
        : t('task.noActiveTasks');
  const emptyStatusHint = !isViewingTaskGroup && !hasBaseTasks
    ? state.filter.status === 'done'
      ? t('task.emptyCompletedHint')
      : state.filter.status === 'archived'
        ? t('task.emptyArchivedHint')
        : state.tasks.length === 0
          ? t('task.emptyActiveHint')
          : null
    : null;

  const handleRestore = (id: string) => {
    clearPendingDone([id]);
    onTransition([id], 'active');
  };

  const listRows = renderedTasks.length === 0
    ? [
      <div key="empty" className={styles.empty}>
        <ClipboardIcon size="lg" color="text-gray-300" className="mb-4" />
        <p className="text-gray-500 text-center">
          {isViewingTaskGroup
            ? t('plannerText.noTasksFromCompletion')
            : hasBaseTasks
              ? t('plannerText.noMatchingTasks')
              : emptyStatusMessage}
          {emptyStatusHint && <><br /><span className="text-sm text-gray-400">{emptyStatusHint}</span></>}
        </p>
        {isViewingTaskGroup && (
          <button type="button" onClick={handleReturn} className="mt-4 rounded-lg px-3 py-2 text-sm font-medium text-blue-600 hover:bg-blue-50">
            {t('plannerText.returnPreviousView')}
          </button>
        )}
        {!isViewingTaskGroup && hasBaseTasks && (
          <button
            type="button"
            onClick={handleClearSearchAndFilters}
            className="mt-4 rounded-lg px-3 py-2 text-sm font-medium text-blue-600 hover:bg-blue-50"
          >
            {t(compact ? 'mobileDock.clearRestrictions' : 'plannerText.clearFilters')}
          </button>
        )}
      </div>,
    ]
    : renderedTasks.map(({ task, isCompleting }, index) => {
      const row = <TaskRow
        key={task.id}
        task={task}
        isSelected={state.selectedIds.has(task.id)}
        isSelecting={isSelecting}
        isCompleting={isCompleting}
        onToggleSelect={toggleSelect}
        onMarkDone={() => markDoneFromRow(task, renderedTasks.slice(index + 1).map(({ task: followingTask }) => followingTask.id))}
        onToggleStatus={handleToggleStatus}
        onToggleTimer={toggleTimer}
        onResetTimer={resetTimer}
        onArchive={handleArchive}
        onRestore={handleRestore}
        onDelete={onDeleteTask}
        onTogglePin={onTogglePin}
        onEditDeadline={openDeadlineEditor}
        onEditReminder={onEditReminder}
        reminderPresentations={reminderPresentationsByTask.get(task.id) ?? []}
        remotePendingReminderKeys={remotePendingReminderKeys}
        approachingRedWindowMinutes={state.filter.approachingRed.windowMinutes}
        usesMidWidthClock={usesMidWidthClock}
        orderControl={isOrderEditing && !isCompleting ? (
          <OrderGrip
            task={task}
            onOpen={openMoveDialog}
            onDragStart={(taskId, event) => {
              const gesture = openOrderGesture(taskId);
              if (!gesture) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', t('plannerText.moveTask'));
              setDragGesture(gesture);
            }}
            onDragEnd={clearOrderDrag}
          />
        ) : undefined}
      />
      if (!isOrderEditing || isCompleting) return row;
      const isDropTarget = orderDropTarget?.id === task.id;
      return (
        <div
          key={task.id}
          className={orderStyles.editableRow}
          data-order-dragging={activeDrag?.movedId === task.id || undefined}
          data-order-drop={isDropTarget ? orderDropTarget.placement : undefined}
          onDragOver={(event) => {
            if (!activeDrag || activeDrag.movedId === task.id) return;

            event.preventDefault();
            setOrderDropTarget({ id: task.id, placement: getDropPlacement(event) });
          }}
          onDragLeave={() => setOrderDropTarget(null)}
          onDrop={(event) => {
            event.preventDefault();

            if (activeDrag) moveTask(activeDrag, task.id, getDropPlacement(event));
            clearOrderDrag();
          }}
        >
          {row}
        </div>
      );
    });

  if (reminderEditor) {
    const hostIndex = renderedTasks.findIndex(({ task }) => task.id === reminderEditor.taskId);
    listRows.splice(hostIndex < 0 ? listRows.length : hostIndex + 1, 0,
      <div key="reminder-editor" className={styles.reminderEditorRow}>
        {reminderEditor.content}
      </div>,
    );
  }

  const content = (
    <div ref={resultRef} tabIndex={-1} aria-label={t('plannerText.taskListResults')} className={`${styles.list} flex-1 overflow-auto`}>
      {isViewingTaskGroup && renderedTasks.length > 0 && (
        <div className="border-b border-gray-100 px-4 py-2">
          <button type="button" onClick={handleReturn} className="text-sm font-medium text-blue-600 hover:text-blue-700">
            {t('plannerText.returnPreviousView')}
          </button>
        </div>
      )}
      <div className="divide-y divide-gray-100">{listRows}</div>

    </div>
  );

  return <>
    {isOrderEditing && (
      <div className={orderStyles.editorBar}>
        <div className={orderStyles.editorCopy}>
          <strong>{t('plannerText.editingOrder')}</strong>
          <span>{t('plannerText.editingOrderHint')}</span>
          <span>{t(state.accountTaskOrder ? 'plannerText.accountOrderScope' : 'plannerText.manualOrderScope')}</span>
        </div>
        <button
          type="button"
          className={orderStyles.done}
          onClick={() => onOrderEditingChange(false, true)}
        >
          {t('plannerText.doneEditingOrder')}
        </button>
        <p className={orderStyles.live} role="status">
          {t('plannerText.orderEditingStarted')}
        </p>
      </div>
    )}
    {content}
    {taskPage.total > 1 && (
      <nav className={styles.pagination} aria-label={t('plannerText.taskPages')}>
        <span className={styles.paginationRange}>
          {t('plannerText.taskRange', {
            start: taskPage.start,
            end: taskPage.end,
            total: filteredTasks.length,
          })}
        </span>
        <div className={styles.paginationControls}>
          <button
            type="button"
            onClick={() => moveToPage(taskPage.number - 1)}
            disabled={taskPage.number <= 1}
            aria-label={t('plannerText.previousPage')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m9.5 3.5-4 4.5 4 4.5" />
            </svg>
          </button>
          <span aria-hidden="true">
            {t('plannerText.pageIndicator', { current: taskPage.number, total: taskPage.total })}
          </span>
          <span className={styles.paginationLive} role="status">
            {t('plannerText.pageAnnouncement', { current: taskPage.number, total: taskPage.total })}
          </span>
          <button
            type="button"
            onClick={() => moveToPage(taskPage.number + 1)}
            disabled={taskPage.number >= taskPage.total}
            aria-label={t('plannerText.nextPage')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m6.5 3.5 4 4.5-4 4.5" />
            </svg>
          </button>
        </div>
      </nav>
    )}
    {deadlineEditingSession && editingDeadlineTask && (
      <DeadlineEditor
        key={editingDeadlineTask.id}
        task={editingDeadlineTask}
        openedTargetAt={deadlineEditingSession.openedTargetAt}
        onClose={closeDeadlineEditor}
        onSave={(id, targetAt) => updateTask(id, { targetAt })}
      />
    )}
    {moveSession && (
      <MoveTaskDialog
        task={moveSession.task}
        eligibleTasks={eligibleOrderTasks}
        isAvailable={isGestureCurrent(moveSession.gesture)}
        onMove={(targetId, placement) => moveTask(moveSession.gesture, targetId, placement)}
        onClose={closeMoveSession}
      />
    )}
  </>;
}

