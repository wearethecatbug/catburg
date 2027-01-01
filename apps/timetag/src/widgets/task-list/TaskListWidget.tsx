'use client';

import React, { useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Header } from '@/widgets/header';
import {
  WorkspaceSwitch,
  StatusFilters,
  SearchInput,
  SortDropdown,
  FilterDropdown,
  InlineFilterPanel,
  BulkActionsBar,
  AddTaskInput,
  ReminderEditor,
  RemindersScreen,
  buildReminderDeletion,
  buildReminderEnabled,
  buildReminderSnooze,
  useLocalAlertDelivery,
  useNotificationPreferences,
} from '@/features';
import { useRemoteReminderSync } from '@/features/notifications/useRemoteReminderSync';
import type { ReminderRecord, ScheduledReminderRecord } from '@/domain/reminder.contract';
import { generateId } from '@/domain/helpers';
import { TaskList } from '@/widgets';
import { useToast, Chip, Tooltip } from '@/shared/ui';
import { ToastContainer } from '@/shared/ui/Toast';
import { useKeyboardShortcuts } from '@/shared/hooks';
import { useTasks } from '@/store';
import { useThemePreference } from '@/features/theme';
import { useTimeTagAudio } from '@/features/audio/useTimeTagAudio';
import { getActivePlannerGenerationStrict } from '@/features/data/planner-storage';
import { PinnedTasks, type PinChange, type PinnedTaskController, usePinnedTasks } from '@/widgets/pinned-tasks';
import { IconBase, SquareDashedMousePointerIcon } from '@/shared/icons';
import { reminderText } from '@/features/language/reminderResources';
import type { ReminderEditorDraft } from '@/features/reminders/ReminderEditor';
import { rebaseReminderEditorSave, sameReminderScheduleIntent } from '@/features/reminders/reminder-editor.model';
import styles from './TaskListWidget.module.css';
import { sectionsNavigationText } from './sectionsNavigationResources';
import { useActiveFilterCount } from '@/features/list-filter';
import { MobileTaskDock } from './MobileTaskDock';
import { TodoScreen } from '@/features/todo/TodoScreen';
import { useSyncStatus } from '@/features/sync/provider';
import { AccountOrderControls } from './AccountOrderDialog';

const COMPACT_LIST_QUERY = '(max-width: 640px)';

function getControlledElement(control: Element | null) {
  const id = control?.getAttribute('aria-controls');
  return id ? document.getElementById(id) : null;
}

function TasksNavigationGlyph() {
  return <IconBase size="sm" aria-hidden><rect x="5" y="4.5" width="14" height="17" rx="1" strokeWidth={1.7} /><path d="M9 4.5v-2h6v2M9 10h6M9 14h6M9 18h3.5" strokeLinecap="round" strokeWidth={1.7} /></IconBase>;
}

function RemindersNavigationGlyph() {
  return <IconBase size="sm" aria-hidden><path d="M5 17c1.1-1.4 1.5-3.2 1.5-5.2V10a5.5 5.5 0 0 1 11 0v1.8c0 2 .4 3.8 1.5 5.2ZM9.5 20a2.8 2.8 0 0 0 5 0M12 2.5v2" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} /></IconBase>;
}

function TodosNavigationGlyph() {
  return <IconBase size="sm" aria-hidden><path d="M7 7h10M7 12h10M7 17h7M4.5 7l.8.8 1.5-1.7M4.5 12l.8.8 1.5-1.7M4.5 17l.8.8 1.5-1.7" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} /></IconBase>;
}

function PinnedPanelGlyph({ expanded }: { expanded: boolean }) {
  return (
    <IconBase size="xs" aria-hidden data-expanded={expanded || undefined}>
      <path d="m7 9.5 5 5 5-5" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} />
    </IconBase>
  );
}

/**
 * Screen assembler for the planner header, navigation, workspace, and feedback.
 */
export function TaskListWidget() {
  const { i18n, t } = useTranslation();
  const syncStatus = useSyncStatus();
  const reminderCopy = reminderText(i18n.resolvedLanguage ?? i18n.language).reminder;
  const sectionCopy = sectionsNavigationText(i18n.resolvedLanguage ?? i18n.language);
  const {
    deleteTask,
    deleteSelected,
    hasSelection,
    clearSelection,
    selectAll,
    pauseSelected,
    playSelected,
    resetSelected,
    setTimerRuntime,
    selectedTimerActions,
    filteredTasks,
    taskPage,
    state,
    setFilter,
    setSearch,
    clearSearchAndFilters,
    persistence,
    retryPersistence,
    reloadPersistedTasks,
    recoverPersistedTasks,
    setPinned,
    getTaskById,
    toggleTimer,
    resetTimer,
    transitionTasks,
    viewTaskById,
    viewTaskGroup,
    isInteractionScopeCurrent,
    captureTaskTarget,
    getSelectedVisibleTaskIds,
    reminders,
    saveReminder,
    timerTickRevision,
    timerPhaseBoundaries,
    durationPauseAtByTask,
    addTodo,
    renameTodo,
    setTodoCompleted,
    deleteTodo,
  } = useTasks();
  // A callback from the unmounted TaskList must not focus the next scope's results.
  const { epoch: interactionEpoch, resultRef: listResultRef } = React.useMemo(() => ({
    epoch: state.interactionEpoch,
    resultRef: React.createRef<HTMLDivElement>(),
  }), [state.interactionEpoch]);
  const interactionIsCurrent = useCallback(() => isInteractionScopeCurrent(interactionEpoch), [interactionEpoch, isInteractionScopeCurrent]);
  const interactionEpochRef = useRef(interactionEpoch);
  const replacingInteraction = interactionEpochRef.current !== interactionEpoch;
  const [isExplicitlySelecting, setIsExplicitlySelecting] = useState(false);
  const [editingOrder, setIsOrderEditing] = useState(false);
  const taskOrder = state.accountTaskOrder;
  const accountOrder = taskOrder && taskOrder.kind !== 'inactive'
    && taskOrder.uid === syncStatus.uid && taskOrder.generation === syncStatus.generation ? taskOrder : null;
  const canEditOrder = syncStatus.uid === null ? !taskOrder : accountOrder?.canMove === true;
  const isOrderEditing = editingOrder && canEditOrder && !replacingInteraction;
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [compactList, setCompactList] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [mobileSheet, setMobileSheet] = useState<'filter' | 'more' | null>(null);
  const [screen, setScreen] = useState<'tasks' | 'reminders' | 'todo'>('tasks');
  const [savedTodoSession, setTodoSession] = useState(emptyTodoSession);
  const todoSession = replacingInteraction ? emptyTodoSession : savedTodoSession;
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const showManualOrder = state.sort.field === 'myOrder' && !state.viewTarget && !isSettingsOpen;
  const contentRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const settingsScrollTopRef = useRef<number | null>(null);
  const showMobileDock = compactList && screen === 'tasks' && !isSettingsOpen;
  const filterCount = useActiveFilterCount();
  const hasRestrictions = state.searchQuery.trim() !== '' || filterCount > 0;
  const [savedReminderSession, setReminderSession] = useState<ReminderSession | null>(null);
  const reminderSession = replacingInteraction ? null : savedReminderSession;
  const [savedReminderDraft, setRetainedReminderDraft] = useState<{
    session: ReminderSession;
    draft: ReminderEditorDraft;
  } | null>(null);
  const retainedReminderDraft = replacingInteraction ? null : savedReminderDraft;
  const nextReminderSessionId = useRef(0);
  const [reminderActionError, setReminderActionError] = useState<string | null>(null);
  const newReminderRef = useRef<HTMLButtonElement>(null);
  const sortTriggerRef = useRef<HTMLButtonElement>(null);
  const orderRetryRef = useRef<HTMLButtonElement>(null);
  const pendingReminderFiringReceiptsRef = useRef(new Map<string, {
    occurrenceId: string;
    occurredAt: string;
    snoozeConsumed: boolean;
    taskId?: string;
    schedule: ScheduledReminderRecord['schedule'];
    plannerGeneration: string | null;
  }>());
  const isSelecting = isExplicitlySelecting || hasSelection;
  const handleOrderEditingChange = useCallback((editing: boolean, restoreFocus = false) => {
    if (!interactionIsCurrent()) return;
    setIsOrderEditing(editing && canEditOrder);
    if (!editing && restoreFocus) requestAnimationFrame(() => {
      if (interactionIsCurrent()) sortTriggerRef.current?.focus({ preventScroll: true });
    });
  }, [canEditOrder, interactionIsCurrent]);
  useLayoutEffect(() => {
    if (!canEditOrder) setIsOrderEditing(false);
  }, [canEditOrder]);
  const handleSettingsVisibilityChange = useCallback((open: boolean) => {
    if (open) {
      const content = contentRef.current;
      if (content && !content.hidden && workspaceRef.current && !workspaceRef.current.hidden) {
        settingsScrollTopRef.current ??= content.scrollTop;
      }
      setIsFilterOpen(false);
      setMobileSheet(null);
    }
    setSettingsOpen(open);
  }, []);
  const { toasts: queuedToasts, showToast: enqueueToast, removeToast } = useToast();
  const toasts = replacingInteraction ? [] : queuedToasts;
  const showToast: typeof enqueueToast = useCallback((message, actions) => {
    if (interactionIsCurrent()) enqueueToast(message, actions);
  }, [enqueueToast, interactionIsCurrent]);
  const { preferences: notificationPreferences, update: updateNotificationPreferences } = useNotificationPreferences();
  const [webPushInstallation, setWebPushInstallation] = useState<{ installationId: string; accountId: string } | null>(null);
  const handleWebPushInstallationChange = useCallback((installationId: string | null, accountId: string | null) => {
    setWebPushInstallation(installationId !== null && accountId !== null ? { installationId, accountId } : null);
  }, []);
  const { remotelyScheduledReminderIds, pendingReminderKeys } = useRemoteReminderSync(webPushInstallation?.installationId ?? null, webPushInstallation?.accountId ?? null, notificationPreferences.focusMode);
  const audio = useTimeTagAudio();
  const {
    appearance,
    defaultDurationMin,
    autoStartNewTasks,
    timerModePreferences,
    timerPresetSettings,
    density,
    animations,
    theme,
    selectAppearance,
    selectDefaultDuration,
    selectAutoStartNewTasks,
    captureTimerModePreferenceExpectation,
    selectTimerModePreferences,
    selectTimerPresetSettings,
    selectDensity,
    selectAnimations,
  } = useThemePreference();
  const flushPendingReminderFiringReceipts = useCallback(() => {
    if (persistence.kind !== 'ready') return;
    let plannerGeneration: string | null;
    try { plannerGeneration = getActivePlannerGenerationStrict(); } catch { return; }
    pendingReminderFiringReceiptsRef.current.forEach((receipt, reminderId) => {
      const current = reminders.find((candidate): candidate is ScheduledReminderRecord => candidate.kind === 'scheduled' && candidate.id === reminderId);
      // Never revive a deleted/disabled record or carry a receipt across a
      // relink/reschedule. The expected record below lets the store reject an
      // intervening external update under its normal generation protocol.
      if (!current || current.deleted || !current.enabled || receipt.plannerGeneration !== plannerGeneration || current.taskId !== receipt.taskId || !sameReminderScheduleIntent(current.schedule, receipt.schedule)) {
        pendingReminderFiringReceiptsRef.current.delete(reminderId);
        return;
      }
      if (current.lastFiredOccurrenceId === receipt.occurrenceId) {
        pendingReminderFiringReceiptsRef.current.delete(reminderId);
        return;
      }
      const currentFiredAt = Date.parse(current.lastFiredAt ?? '');
      const receiptFiredAt = Date.parse(receipt.occurredAt);
      // A replacement or peer may already contain a later receipt for the
      // same schedule. Never move that durable cursor backwards while replaying
      // a locally queued firing.
      if (Number.isFinite(currentFiredAt) && (!Number.isFinite(receiptFiredAt) || currentFiredAt >= receiptFiredAt)) {
        pendingReminderFiringReceiptsRef.current.delete(reminderId);
        return;
      }
      if (current.taskId !== undefined && getTaskById(current.taskId) === undefined) {
        pendingReminderFiringReceiptsRef.current.delete(reminderId);
        return;
      }
      const saved = saveReminder({
        ...current,
        lastFiredOccurrenceId: receipt.occurrenceId,
        lastFiredAt: receipt.occurredAt,
        ...(receipt.snoozeConsumed ? { snoozeConsumedOccurrenceId: receipt.occurrenceId } : {}),
      }, current);
      if (saved) pendingReminderFiringReceiptsRef.current.delete(reminderId);
    });
  }, [getTaskById, persistence.kind, reminders, saveReminder]);
  useEffect(() => {
    flushPendingReminderFiringReceipts();
  }, [flushPendingReminderFiringReceipts]);
  const recordReminderFired = useCallback((reminderId: string, occurrenceId: string, occurredAt: string, snoozeConsumed: boolean) => {
    const current = reminders.find((candidate): candidate is ScheduledReminderRecord => candidate.kind === 'scheduled' && candidate.id === reminderId);
    if (!current || current.deleted || !current.enabled || current.lastFiredOccurrenceId === occurrenceId) return;
    let plannerGeneration: string | null;
    // A receipt cannot safely cross an unreadable generation boundary. Normal
    // unsaved/write states retain it because their active generation remains
    // readable; otherwise fail closed instead of replaying into a replacement.
    try { plannerGeneration = getActivePlannerGenerationStrict(); } catch { return; }
    const existing = pendingReminderFiringReceiptsRef.current.get(reminderId);
    const existingAt = Date.parse(existing?.occurredAt ?? '');
    const incomingAt = Date.parse(occurredAt);
    if (!existing || !Number.isFinite(existingAt) || (Number.isFinite(incomingAt) && incomingAt >= existingAt)) {
      pendingReminderFiringReceiptsRef.current.set(reminderId, {
        occurrenceId,
        occurredAt,
        snoozeConsumed,
        ...(current.taskId === undefined ? {} : { taskId: current.taskId }),
        schedule: current.schedule,
        plannerGeneration,
      });
    }
    flushPendingReminderFiringReceipts();
  }, [flushPendingReminderFiringReceipts, reminders]);
  useLocalAlertDelivery({ tasks: state.tasks, reminders, timerTickRevision, timerPhaseBoundaries, durationPauseAtByTask, preferences: notificationPreferences, audio, showToast, onReminderFired: recordReminderFired, remotelyScheduledReminderIds, remoteInstallation: webPushInstallation });

  const addInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchControlsRef = useRef<HTMLDivElement>(null);
  const mobileSearchButtonRef = useRef<HTMLButtonElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const exitSelectionRef = useRef<HTMLButtonElement>(null);
  const selectionBarRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const selectModeButtonRef = useRef<HTMLButtonElement>(null);
  const pinnedToggleRef = useRef<HTMLButtonElement>(null);
  const pinnedControllerRef = useRef<PinnedTaskController | null>(null);
  const pendingDoneCancellerRef = useRef<(ids: string[]) => void>(() => {});
  const delayedDoneToastTimersRef = useRef(new Map<string, number>());
  const shellRef = useRef<HTMLDivElement>(null);
  const registerPendingDoneCancellation = useCallback((cancel: (ids: string[]) => void) => {
    pendingDoneCancellerRef.current = cancel;
  }, []);
  const cancelDelayedDoneToasts = useCallback((ids: string[]) => {
    ids.forEach((id) => {
      const timer = delayedDoneToastTimersRef.current.get(id);
      if (timer === undefined) return;
      window.clearTimeout(timer);
      delayedDoneToastTimersRef.current.delete(id);
    });
  }, []);
  useLayoutEffect(() => {
    if (interactionEpochRef.current === interactionEpoch) return;
    interactionEpochRef.current = interactionEpoch;
    queuedToasts.forEach(({ id }) => removeToast(id));
    cancelDelayedDoneToasts([...delayedDoneToastTimersRef.current.keys()]);
    setIsExplicitlySelecting(false);
    setIsOrderEditing(false);
    setMobileSearchOpen(false);
    setTodoSession(emptyTodoSession);
    setReminderSession(null);
    setRetainedReminderDraft(null);
    setReminderActionError(null);
  }, [cancelDelayedDoneToasts, interactionEpoch, queuedToasts, removeToast]);
  const lifecycleAnchorRef = useRef<{ scrollTop: number; resultsContentTop: number } | null>(null);
  const reserveRef = useRef(0);
  const expectedScrollTopRef = useRef<number | null>(null);

  const setCompactAnchorReserve = useCallback((reserve: number) => {
    const nextReserve = Math.max(0, reserve);
    reserveRef.current = nextReserve;
    workspaceRef.current?.style.setProperty('--tt-compact-anchor-reserve', `${nextReserve}px`);
  }, []);

  const getCompactNaturalMaximum = useCallback(() => {
    const content = contentRef.current;
    const workspace = workspaceRef.current;
    if (!content || !workspace) return 0;

    const workspaceBottom = workspace.getBoundingClientRect().bottom
      - content.getBoundingClientRect().top
      + content.scrollTop
      - reserveRef.current;

    // Keep this signed. scrollHeight bottoms out at clientHeight, which would
    // hide unused viewport space and under-allocate the temporary reserve.
    return workspaceBottom - content.clientHeight;
  }, []);

  const clearCompactAnchor = useCallback(() => {
    lifecycleAnchorRef.current = null;
    expectedScrollTopRef.current = null;
    setCompactAnchorReserve(0);
  }, [setCompactAnchorReserve]);

  const releaseCompactReserveIfNatural = useCallback(() => {
    const content = contentRef.current;
    if (!content || reserveRef.current <= 0.01) return;

    const naturalMaximum = Math.max(0, getCompactNaturalMaximum());
    if (content.scrollTop <= naturalMaximum + 0.5) {
      setCompactAnchorReserve(0);
    }
  }, [getCompactNaturalMaximum, setCompactAnchorReserve]);

  const getStackedResultsContentTop = useCallback(() => {
    const content = contentRef.current;
    const results = workspaceRef.current?.querySelector<HTMLElement>('.timetag-task-results');
    const workArea = results?.parentElement;
    if (!content || !results || !workArea || getComputedStyle(workArea).display === 'grid')
      return null;

    return results.getBoundingClientRect().top
      - content.getBoundingClientRect().top
      + content.scrollTop;
  }, []);

  const captureCompactAnchor = useCallback(() => {
    const content = contentRef.current;
    const resultsContentTop = getStackedResultsContentTop();
    if (!content || resultsContentTop === null) {
      clearCompactAnchor();
      return;
    }
    // At the viewport edge the browser's natural behavior keeps the top in
    // place. Do not turn a Pinned panel growing during Undo into a scroll.
    if (content.scrollTop <= 0.5) {
      clearCompactAnchor();
      return;
    }
    lifecycleAnchorRef.current = {
      scrollTop: content.scrollTop,
      resultsContentTop,
    };
  }, [clearCompactAnchor, getStackedResultsContentTop]);

  useLayoutEffect(() => {
    const anchor = lifecycleAnchorRef.current;
    const content = contentRef.current;
    if (!content) return;
    if (!anchor) {
      releaseCompactReserveIfNatural();
      return;
    }
    const resultsContentTop = getStackedResultsContentTop();
    if (resultsContentTop === null) {
      clearCompactAnchor();
      return;
    }

    const resultsContentDelta = resultsContentTop - anchor.resultsContentTop;
    if (Math.abs(resultsContentDelta) <= 0.01 && reserveRef.current <= 0.01) {
      lifecycleAnchorRef.current = null;
      return;
    }
    const targetScrollTop = Math.max(0, anchor.scrollTop + resultsContentDelta);
    const requiredReserve = targetScrollTop <= 0.01
      ? 0
      : Math.max(0, targetScrollTop - getCompactNaturalMaximum());
    if (Math.abs(reserveRef.current - requiredReserve) > 0.01) {
      setCompactAnchorReserve(requiredReserve);
    }

    const reconciledMaximum = Math.max(0, content.scrollHeight - content.clientHeight);
    const appliedScrollTop = Math.min(targetScrollTop, reconciledMaximum);
    if (Math.abs(content.scrollTop - appliedScrollTop) > 0.01) {
      expectedScrollTopRef.current = appliedScrollTop;
      content.scrollTop = appliedScrollTop;
    }

    lifecycleAnchorRef.current = null;
  }, [clearCompactAnchor, getCompactNaturalMaximum, getStackedResultsContentTop, releaseCompactReserveIfNatural, state, setCompactAnchorReserve]);

  useLayoutEffect(() => {
    if (isSettingsOpen || settingsScrollTopRef.current === null) return;

    // Hiding the list and removing the dock can clamp its scroll position.
    const content = contentRef.current;
    if (content) content.scrollTop = settingsScrollTopRef.current;
    settingsScrollTopRef.current = null;
  }, [isSettingsOpen]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const releaseForUserScroll = () => {
      const expectedScrollTop = expectedScrollTopRef.current;
      if (expectedScrollTop !== null && Math.abs(content.scrollTop - expectedScrollTop) <= 0.5) {
        expectedScrollTopRef.current = null;
        return;
      }
      expectedScrollTopRef.current = null;
      lifecycleAnchorRef.current = null;
      // Keep the remaining reserve only while removing it would clamp an
      // intentional scroll. It is released as soon as the user returns to
      // the natural scroll range.
      releaseCompactReserveIfNatural();
    };
    const releaseForResize = () => clearCompactAnchor();
    content.addEventListener('scroll', releaseForUserScroll, { passive: true });
    window.addEventListener('resize', releaseForResize);
    window.visualViewport?.addEventListener('resize', releaseForResize);
    return () => {
      content.removeEventListener('scroll', releaseForUserScroll);
      window.removeEventListener('resize', releaseForResize);
      window.visualViewport?.removeEventListener('resize', releaseForResize);
    };
  }, [clearCompactAnchor, releaseCompactReserveIfNatural]);

  useEffect(() => {
    const syncUsableViewport = () => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      shellRef.current?.style.setProperty('--tt-usable-viewport-height', `${Math.round(height)}px`);
    };
    const viewport = window.visualViewport;
    // Mobile keyboards may only resize visualViewport, so reserve the receipt rail inside it.
    syncUsableViewport();
    viewport?.addEventListener('resize', syncUsableViewport);
    viewport?.addEventListener('scroll', syncUsableViewport);
    window.addEventListener('resize', syncUsableViewport);
    return () => {
      viewport?.removeEventListener('resize', syncUsableViewport);
      viewport?.removeEventListener('scroll', syncUsableViewport);
      window.removeEventListener('resize', syncUsableViewport);
    };
  }, []);
  useEffect(() => () => {
    delayedDoneToastTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    delayedDoneToastTimersRef.current.clear();
  }, []);

  const reportLifecycle = useCallback((
    ids: string[],
    status: 'active' | 'done' | 'archived',
    viewCompletedGroup = false,
    toastDelayMs = 0,
  ) => {
    if (!interactionIsCurrent()) return false;
    pendingDoneCancellerRef.current(ids);
    cancelDelayedDoneToasts(ids);
    captureCompactAnchor();
    const restorePinned = pinnedControllerRef.current?.captureLifecycle(ids);
    const receipt = transitionTasks(ids, status);
    if (!receipt) {
      clearCompactAnchor();
      return false;
    }
    const undoLifecycle = () => {
      if (!interactionIsCurrent()) return;
      captureCompactAnchor();
      const restoredIds = receipt.undo();
      if (restoredIds.length === 0) {
        clearCompactAnchor();
        return;
      }
      restorePinned?.(restoredIds);
    };
    const subject = receipt.targets.length === 1
      ? t('toast.taskTitle', { title: receipt.targets[0].title })
      : t('toast.taskCount', { count: receipt.targets.length });
    const destination = status === 'done'
      ? t('toast.completed')
      : status === 'archived'
        ? t('toast.archived')
        : t('toast.active');
    const firstTargetId = receipt.targets[0].id;
    const targetIsCurrent = status === 'done' && !viewCompletedGroup && receipt.targets.length === 1
      ? captureTaskTarget(firstTargetId)
      : undefined;
    const canView = () => interactionIsCurrent()
      && (viewCompletedGroup || (targetIsCurrent?.() === true && getTaskById(firstTargetId)?.status === 'done'));
    const actions = status === 'done' && (viewCompletedGroup || receipt.targets.length === 1)
      ? [{
        label: t('toast.viewCompleted'),
        emphasis: 'quiet' as const,
        onClick: () => {
          if (!canView()) return;
          settingsScrollTopRef.current = null;
          setScreen('tasks');
          if (viewCompletedGroup) viewTaskGroup(receipt.targets.map((target) => target.id), 'done');
          else viewTaskById(firstTargetId, 'done');
          requestAnimationFrame(() => {
            if (!canView()) return;
            const list = listResultRef.current;
            if (!list) return;
            const content = contentRef.current;
            if (viewCompletedGroup && content) {
              const listTop = list.getBoundingClientRect().top
                - content.getBoundingClientRect().top
                + content.scrollTop;
              content.scrollTo({ top: Math.max(0, listTop), behavior: 'auto' });
            } else {
              list.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
            list.focus({ preventScroll: true });
          });
        },
        dismiss: false,
        isAvailable: canView,
        unavailableMessage: t('toast.noLongerCompleted'),
      }, {
        label: t('toast.undo'),
        emphasis: 'primary' as const,
        onClick: undoLifecycle,
        isAvailable: receipt.isAvailable,
      }]
      : [{
        label: t('toast.undo'),
        emphasis: 'primary' as const,
        onClick: undoLifecycle,
        isAvailable: receipt.isAvailable,
      }];
    const showReceipt = () => {
      showToast(t('toast.movedTo', { subject, status: destination }), actions);
    };
    if (toastDelayMs > 0) {
      const timer = window.setTimeout(() => {
        receipt.targets.forEach((target) => delayedDoneToastTimersRef.current.delete(target.id));
        showReceipt();
      }, toastDelayMs);
      receipt.targets.forEach((target) => {
        delayedDoneToastTimersRef.current.set(target.id, timer);
      });
    } else {
      showReceipt();
    }
    return true;
  }, [cancelDelayedDoneToasts, captureCompactAnchor, captureTaskTarget, clearCompactAnchor, getTaskById, interactionIsCurrent, listResultRef, showToast, t, transitionTasks, viewTaskById, viewTaskGroup]);
  const completeRow = useCallback((id: string, exitDelayMs: number) => (
    reportLifecycle([id], 'done', false, exitDelayMs)
  ), [reportLifecycle]);
  const handlePinnedStatus = useCallback((id: string) => {
    const task = state.tasks.find((current) => current.id === id);
    if (task) reportLifecycle([id], task.status === 'active' ? 'done' : 'active');
  }, [reportLifecycle, state.tasks]);
  const handlePinChange = useCallback((change: PinChange) => {
    showToast(change.pinned ? t('toast.taskPinned') : t('toast.taskUnpinned'), { label: t('toast.undo'), emphasis: 'primary', onClick: change.undo, isAvailable: change.isUndoAvailable, unavailableMessage: t('toast.actionCannotUndo') });
  }, [showToast, t]);
  const pinnedTasks = usePinnedTasks(state.tasks, state.undoGeneration, interactionEpoch, interactionIsCurrent, captureTaskTarget, setPinned, getTaskById, handlePinChange);
  pinnedControllerRef.current = pinnedTasks;
  // A collapsed Pinned panel is a compact disclosure above the full-width list.
  // Keeping the rail only while its body is visible avoids an empty desktop track.
  const hasPinnedTasks = pinnedTasks.pinnedTasks.length > 0;
  const showPinnedRail = hasPinnedTasks && !pinnedTasks.collapsed;
  const togglePinnedPanel = useCallback(() => {
    clearCompactAnchor();
    pinnedTasks.toggleCollapsed();
  }, [clearCompactAnchor, pinnedTasks]);

  useLayoutEffect(() => {
    const media = window.matchMedia(COMPACT_LIST_QUERY);
    setCompactList(media.matches);
    const syncLayout = () => {
      const compact = media.matches;
      const active = document.activeElement;
      const searchInput = searchInputRef.current;
      const searchFocused = active === mobileSearchButtonRef.current || searchControlsRef.current?.contains(active);
      const filterTrigger = filterTriggerRef.current;
      const filterPanel = getControlledElement(filterTrigger);
      const filterArea = filterPanel?.closest('dialog') ?? filterPanel;
      const filterPortalFocused = filterPanel && Array.from(filterPanel.querySelectorAll('[aria-controls]')).some((control) => getControlledElement(control)?.contains(active));
      const bulkAction = active instanceof HTMLButtonElement && selectionBarRef.current?.contains(active)
        ? active.dataset.bulkAction : undefined;
      const sortTrigger = sortTriggerRef.current;
      const moreButton = mobileMoreButtonRef.current;
      let target: React.RefObject<HTMLElement | null> | undefined;

      if (active) {
        if (searchFocused) {
          target = searchInputRef;
        } else if (active === filterTrigger || filterArea?.contains(active) || filterPortalFocused) {
          target = filterTriggerRef;
        } else if (active === sortTrigger || getControlledElement(sortTrigger)?.contains(active)) {
          target = sortTriggerRef;
        } else if (active === moreButton || active === selectModeButtonRef.current || getControlledElement(moreButton)?.contains(active)) {
          target = compact ? mobileMoreButtonRef : selectModeButtonRef;
        } else if (bulkAction) {
          target = exitSelectionRef;
        }
      }

      const updateLayout = () => {
        setCompactList(compact);
        setIsFilterOpen(false);
        setMobileSheet(null);
        if (compact && target) setMobileSearchOpen(Boolean(searchFocused));
      };
      if (!target) {
        updateLayout();
        return;
      }

      const selection = searchInput && active === searchInput ? {
        start: searchInput.selectionStart,
        end: searchInput.selectionEnd,
        direction: searchInput.selectionDirection,
      } : null;
      const clearFocused = searchFocused && active?.matches('.timetag-task-search-clear');
      // The two layouts mount separate controls, so restore focus after their refs have switched.
      flushSync(updateLayout);
      if (document.activeElement !== document.body && document.activeElement !== active) return;

      const clearButton = clearFocused ? searchControlsRef.current?.querySelector<HTMLButtonElement>('.timetag-task-search-clear') : null;
      const nextBulkAction = bulkAction
        ? Array.from(selectionBarRef.current?.querySelectorAll<HTMLButtonElement>('[data-bulk-action]') ?? [])
          .find((button) => button.dataset.bulkAction === bulkAction && !button.disabled && button.getAttribute('aria-disabled') !== 'true')
        : undefined;
      const next = clearButton ?? nextBulkAction ?? target.current ?? exitSelectionRef.current;
      next?.focus({ preventScroll: true });
      if (next === searchInputRef.current && selection && selection.start !== null && selection.end !== null) {
        searchInputRef.current?.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
      }
    };
    media.addEventListener('change', syncLayout);
    return () => media.removeEventListener('change', syncLayout);
  }, []);

  const openMobileSearch = () => {
    if (isSelecting) return;
    // The focused input must exist while the touch event can still open the keyboard.
    flushSync(() => setMobileSearchOpen(true));
    searchInputRef.current?.focus({ preventScroll: true });
  };
  const collapseMobileSearch = () => {
    setMobileSearchOpen(false);
    requestAnimationFrame(() => mobileSearchButtonRef.current?.focus({ preventScroll: true }));
  };
  const closeMobileSheet = () => {
    const triggerRef = mobileSheet === 'filter' ? filterTriggerRef : mobileMoreButtonRef;
    setMobileSheet(null);
    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  };
  const focusMobileResults = () => {
    setMobileSheet(null);
    requestAnimationFrame(() => listResultRef.current?.focus());
  };

  // Keyboard shortcuts
  useKeyboardShortcuts({
    enabled: screen === 'tasks' && !isSettingsOpen && !mobileSheet,
    onAddFocus: () => addInputRef.current?.focus(),
    onSearchFocus: () => {
      if (compactList) openMobileSearch();
      else searchInputRef.current?.focus();
    },
    onSearchClear: () => {
      if (!compactList || mobileSearchOpen && !isSelecting && state.searchQuery) setSearch('');
      else if (mobileSearchOpen && !isSelecting) collapseMobileSearch();
    },
  });

  // Delete with undo toast
  const handleDeleteTask = useCallback(
    (id: string) => {
      pendingDoneCancellerRef.current([id]);
      const restorePinned = pinnedControllerRef.current?.captureLifecycle([id]);
      const title = getTaskById(id)?.title;
      const undo = deleteTask(id);
      if (undo) {
        if (!getTaskById(id)) cancelDelayedDoneToasts([id]);
        showToast(title ? t('toast.taskDeletedNamed', { title }) : t('toast.taskDeleted'), {
          label: t('toast.undo'),
          emphasis: 'primary',
          onClick: () => { if (undo.undo()) restorePinned?.([id]); },
          isAvailable: undo.isAvailable,
          unavailableMessage: t('toast.deletedCannotUndo'),
        });
      }
    },
    [cancelDelayedDoneToasts, deleteTask, getTaskById, showToast, t],
  );

  const handleDeleteSelected = useCallback(() => {
    if (!hasSelection) return;
    const ids = getSelectedVisibleTaskIds();
    pendingDoneCancellerRef.current(ids);
    const restorePinned = pinnedControllerRef.current?.captureLifecycle(ids);
    const undo = deleteSelected();
    setIsExplicitlySelecting(false);
    if (undo) {
      cancelDelayedDoneToasts(ids.filter((id) => !getTaskById(id)));
      showToast(t('toast.tasksDeleted'), {
        label: t('toast.undo'),
        emphasis: 'primary',
        onClick: () => { if (undo.undo()) restorePinned?.(ids); },
        isAvailable: undo.isAvailable,
        unavailableMessage: t('toast.tasksDeletedCannotUndo'),
      });
    }
  }, [cancelDelayedDoneToasts, deleteSelected, getSelectedVisibleTaskIds, getTaskById, hasSelection, showToast, t]);
  const selectedStatus = state.filter.status;
  const handleBulkDone = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('active'), 'done', true);
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const handleBulkArchive = useCallback(() => {
    if (selectedStatus !== 'active' && selectedStatus !== 'done') return;
    reportLifecycle(getSelectedVisibleTaskIds(selectedStatus), 'archived');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle, selectedStatus]);
  const handleBulkReopen = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('done'), 'active');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const handleBulkRestore = useCallback(() => {
    reportLifecycle(getSelectedVisibleTaskIds('archived'), 'active');
    setIsExplicitlySelecting(false);
  }, [getSelectedVisibleTaskIds, reportLifecycle]);
  const toggleSelectMode = useCallback(() => {
    if (isSelecting) {
      clearSelection();
      setIsExplicitlySelecting(false);
      return;
    }
    setIsExplicitlySelecting(true);
  }, [clearSelection, isSelecting]);
  const returnSelectFocus = useCallback(() => {
    const active = document.activeElement;
    const disabledBulkAction = active instanceof HTMLButtonElement && active.disabled && selectionBarRef.current?.contains(active);
    if (active !== document.body && !disabledBulkAction) return;
    if (compactList && exitSelectionRef.current) {
      exitSelectionRef.current.focus({ preventScroll: true });
      return;
    }
    if (compactList && mobileSearchOpen) {
      searchInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const trigger = compactList ? mobileMoreButtonRef.current : selectModeButtonRef.current;
    trigger?.focus({ preventScroll: true });
  }, [compactList, mobileSearchOpen]);
  const focusOpenReminderEditor = useCallback((sessionId: number) => {
    requestAnimationFrame(() => {
      if (!interactionIsCurrent()) return;
      document.querySelector<HTMLInputElement>(`#reminder-editor-${sessionId} input[name="reminder-title"]`)?.focus({ preventScroll: true });
    });
  }, [interactionIsCurrent]);
  const openReminderEditor = useCallback((taskId?: string, trigger: HTMLElement | null = null, reminder?: ReminderRecord) => {
    if (!interactionIsCurrent()) return;
    const task = taskId === undefined ? undefined : getTaskById(taskId);
    if (taskId !== undefined && (!task || task.status !== 'active')) return;
    // An editor can contain unsaved schedule changes. Do not replace it from
    // another bell/edit action: that could bind its local state to a different
    // reminder before it is saved.
    if (reminderSession) {
      focusOpenReminderEditor(reminderSession.id);
      return;
    }
    setReminderActionError(null);
    setReminderSession({
      id: nextReminderSessionId.current += 1,
      source: screen === 'reminders' ? 'reminders' : 'tasks',
      ...(reminder !== undefined ? { reminder } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      trigger,
    });
  }, [focusOpenReminderEditor, getTaskById, interactionIsCurrent, reminderSession, screen]);
  const closeReminderEditor = useCallback(() => {
    if (!interactionIsCurrent()) return;
    const trigger = reminderSession?.trigger;
    const wasComposer = reminderSession?.source === 'composer';
    setRetainedReminderDraft(null);
    setReminderSession(null);
    if (wasComposer) return;
    requestAnimationFrame(() => {
      if (!interactionIsCurrent()) return;
      if (trigger?.isConnected && !(trigger instanceof HTMLButtonElement && trigger.disabled)) trigger.focus({ preventScroll: true });
      else if (screen === 'reminders' && newReminderRef.current?.isConnected && !newReminderRef.current.disabled) newReminderRef.current.focus({ preventScroll: true });
      else listResultRef.current?.focus({ preventScroll: true });
    });
  }, [interactionIsCurrent, listResultRef, reminderSession, screen]);
  const saveReminderFromEditor = useCallback((record: ReminderRecord, preservesDeliveryReceipt = false) => {
    const session = reminderSession;
    if (!interactionIsCurrent() || !session || persistence.kind !== 'ready') return false;
    if (record.taskId !== undefined && getTaskById(record.taskId)?.status !== 'active') return false;
    const expected = session.reminder ?? null;
    const current = record.kind === 'scheduled'
      ? reminders.find((candidate): candidate is typeof record => candidate.kind === 'scheduled' && candidate.id === record.id)
      : undefined;
    if (record.kind === 'scheduled' && expected?.kind === 'scheduled' && current) {
      const rebased = rebaseReminderEditorSave(record, expected, current, preservesDeliveryReceipt);
      if (rebased) return saveReminder(rebased.record, rebased.expected);
    }
    return saveReminder(record, expected);
  }, [getTaskById, interactionIsCurrent, persistence.kind, reminderSession, reminders, saveReminder]);
  const handleReminderDraftChange = useCallback((draft: ReminderEditorDraft) => {
    if (interactionIsCurrent() && reminderSession) setRetainedReminderDraft({ session: reminderSession, draft });
  }, [interactionIsCurrent, reminderSession]);
  const reminderEditor = reminderSession ? (
    <ReminderEditor
      key={reminderSession.id}
      formId={`reminder-editor-${reminderSession.id}`}
      variant={reminderSession.source === 'composer' ? 'composer' : 'inline'}
      taskLinkLocked={reminderSession.source === 'tasks' && reminderSession.taskId !== undefined}
      reminder={reminderSession.reminder}
      taskId={reminderSession.taskId}
      taskTitle={reminderSession.taskId === undefined ? reminderSession.draftTitle : getTaskById(reminderSession.taskId)?.title}
      tasks={state.tasks.filter((task) => task.status === 'active').map((task) => ({ id: task.id, title: task.title }))}
      initialDraft={retainedReminderDraft?.session.id === reminderSession.id ? retainedReminderDraft.draft : undefined}
      onDraftChange={handleReminderDraftChange}
      onSave={saveReminderFromEditor}
      onClose={closeReminderEditor}
    />
  ) : null;
  const setReminderEnabled = useCallback((record: ReminderRecord, enabled: boolean, trigger: HTMLInputElement) => {
    if (record.kind !== 'scheduled') return;
    const current = reminders.find((candidate) => candidate.id === record.id);
    if (!current || current.kind !== 'scheduled') return;
    const next = buildReminderEnabled(current, enabled, new Date().toISOString(), generateId());
    const saved = next !== null && persistence.kind === 'ready' && saveReminder(next, current);
    if (!saved) setReminderActionError(enabled ? reminderCopy.saveFailed : reminderCopy.cancellationSaveFailed);
    else setReminderActionError(null);
    requestAnimationFrame(() => { if (trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true }); });
  }, [persistence.kind, reminderCopy.cancellationSaveFailed, reminderCopy.saveFailed, reminders, saveReminder]);
  const deleteReminder = useCallback((record: ReminderRecord, trigger: HTMLButtonElement) => {
    if (record.kind !== 'scheduled') return;
    const current = reminders.find((candidate) => candidate.id === record.id);
    if (!current || current.kind !== 'scheduled') return;
    const saved = persistence.kind === 'ready' && saveReminder(buildReminderDeletion(current, new Date().toISOString(), generateId()), current);
    if (!saved) setReminderActionError(reminderCopy.cancellationSaveFailed);
    else {
      setReminderActionError(null);
      setReminderSession((session) => session?.source === 'reminders' && session.reminder?.id === record.id ? null : session);
      setRetainedReminderDraft((retained) => retained?.session.reminder?.id === record.id ? null : retained);
    }
    requestAnimationFrame(() => { if (saved) newReminderRef.current?.focus({ preventScroll: true }); else if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
  }, [persistence.kind, reminderCopy.cancellationSaveFailed, reminders, saveReminder]);
  const snoozeReminder = useCallback((record: ReminderRecord, trigger: HTMLButtonElement) => {
    if (record.kind !== 'scheduled') return;
    const current = reminders.find((candidate) => candidate.id === record.id);
    if (!current || current.kind !== 'scheduled') return;
    const saved = persistence.kind === 'ready' && saveReminder(buildReminderSnooze(current, new Date().toISOString(), generateId()), current);
    if (!saved) setReminderActionError(reminderCopy.saveFailed);
    else setReminderActionError(null);
    requestAnimationFrame(() => { if (trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true }); });
  }, [persistence.kind, reminderCopy.saveFailed, reminders, saveReminder]);
  const visibleCount = taskPage.items.length;
  const resultTotal = state.viewTarget ? filteredTasks.length : state.tasks.filter((task) => (
    (state.workspace === 'all' || task.workspace === state.workspace)
    && (state.filter.status === 'all' || task.status === state.filter.status)
  )).length;
  const allVisibleSelected = visibleCount > 0 && state.selectedIds.size === visibleCount;
  // A keyboard-opened sheet skips the Sort menu's outside-mousedown dismissal.
  const sortControl = (
    <SortDropdown
      key={mobileSheet === null ? 'list' : 'sheet'}
      compact={showMobileDock}
      isOrderEditing={isOrderEditing}
      onOrderEditingChange={handleOrderEditingChange}
      editDisabled={!canEditOrder || isSelecting || (!state.viewTarget && visibleCount < 2)}
      triggerRef={sortTriggerRef}
    />
  );
  const selectionControls = isSelecting ? (
    <BulkActionsBar
      compact={showMobileDock}
      barRef={selectionBarRef}
      exitRef={exitSelectionRef}
      selectedCount={state.selectedIds.size}
      selectedStatus={selectedStatus}
      visibleCount={visibleCount}
      allVisibleSelected={allVisibleSelected}
      onSelectVisible={selectAll}
      onClearSelection={clearSelection}
      onPauseSelected={pauseSelected}
      onPlaySelected={playSelected}
      onResetSelected={resetSelected}
      selectedTimerActions={selectedTimerActions}
      onMarkDone={handleBulkDone}
      onArchive={handleBulkArchive}
      onReopenSelected={handleBulkReopen}
      onRestoreSelected={handleBulkRestore}
      onDeleteSelected={handleDeleteSelected}
      onExit={toggleSelectMode}
      returnFocus={returnSelectFocus}
    />
  ) : null;

  const disableApproachingRed = () => {
    setFilter({
      approachingRed: { ...state.filter.approachingRed, enabled: false },
    });
  };

  const handleReload = () => {
    if (persistence.kind !== 'ready' && !window.confirm(t('plannerText.reloadStorageConfirm'))) return;
    reloadPersistedTasks();
  };

  useEffect(() => {
    if (!interactionIsCurrent()) return;
    const retained = retainedReminderDraft;
    if (reminderSession && isDeletedReminderSession(reminderSession, reminders)) {
      setReminderSession(null);
      return;
    }
    if (retained && isDeletedReminderSession(retained.session, reminders)) {
      setRetainedReminderDraft(null);
      return;
    }
    if (!reminderSession && retained?.session.source === screen) setReminderSession(retained.session);
  }, [interactionIsCurrent, reminderSession, retainedReminderDraft, reminders, screen]);

  const selectScreen = useCallback((nextScreen: 'tasks' | 'reminders' | 'todo') => {
    if (!interactionIsCurrent()) return;
    settingsScrollTopRef.current = null;
    if (screen === 'todo') setTodoSession((value) => ({ ...value, scrollTop: contentRef.current?.scrollTop ?? value.scrollTop }));
    if (reminderSession) {
      setRetainedReminderDraft((retained) => retained?.session.id === reminderSession.id ? retained : null);
    }
    setReminderSession(null);
    setScreen(nextScreen);
    requestAnimationFrame(() => {
      if (!interactionIsCurrent()) return;
      if (nextScreen === 'reminders') contentRef.current?.scrollTo({ top: 0, behavior: 'auto' });
      else if (nextScreen === 'todo') contentRef.current?.scrollTo({ top: todoSession.scrollTop, behavior: 'auto' });
      else listResultRef.current?.focus({ preventScroll: true });
    });
  }, [interactionIsCurrent, listResultRef, reminderSession, screen, todoSession.scrollTop]);
  const isMobileFilterOpen = mobileSheet === 'filter';

  return (
    <div ref={shellRef} className={`${styles.scope} timetag-shell flex flex-col h-screen bg-gray-100`} data-theme={theme} data-density={density} data-motion={animations === 'off' ? 'reduced' : undefined} data-settings-open={isSettingsOpen || undefined} data-reminders-view={screen === 'reminders' && !isSettingsOpen || undefined} data-feedback-active={toasts.length > 0 || undefined} data-mobile-dock={showMobileDock || undefined}>
      <Header
        audio={audio}
        appearance={appearance}
        defaultDurationMin={defaultDurationMin}
        autoStartNewTasks={autoStartNewTasks}
        timerModePreferences={timerModePreferences}
        timerPresetSettings={timerPresetSettings}
        timerRuntime={state.timerRuntime}
        density={density}
        animations={animations}
        notificationPreferences={notificationPreferences}
        theme={theme}
        onAppearanceChange={selectAppearance}
        onDefaultDurationChange={selectDefaultDuration}
        onAutoStartNewTasksChange={selectAutoStartNewTasks}
        captureTimerModePreferenceExpectation={captureTimerModePreferenceExpectation}
        onTimerModePreferencesChange={selectTimerModePreferences}
        onTimerPresetSettingsChange={selectTimerPresetSettings}
        onTimerRuntimeChange={setTimerRuntime}
        onDensityChange={selectDensity}
        onAnimationsChange={selectAnimations}
        onNotificationPreferencesChange={updateNotificationPreferences}
        onWebPushInstallationChange={handleWebPushInstallationChange}
        onSettingsVisibilityChange={handleSettingsVisibilityChange}
        primaryNavigation={<nav className={`${styles.sectionNavigation} timetag-navigation-shell`} aria-label={sectionCopy.navigationLabel}>
          <div className={styles.sectionControls}>
            <button type="button" className={styles.sectionControl} aria-current={screen === 'tasks' ? 'page' : undefined} onClick={() => selectScreen('tasks')}>
              <TasksNavigationGlyph />
              {sectionCopy.tasks}
            </button>
            <button type="button" className={styles.sectionControl} aria-current={screen === 'reminders' ? 'page' : undefined} onClick={() => selectScreen('reminders')}>
              <RemindersNavigationGlyph />
              {reminderCopy.screenTitle}
            </button>
            <button type="button" className={styles.sectionControl} aria-current={screen === 'todo' ? 'page' : undefined} onClick={() => selectScreen('todo')}>
              <TodosNavigationGlyph />
              {sectionCopy.todos}
            </button>
          </div>
        </nav>}
      >
        {screen === 'tasks' && <div className={styles.taskContext} aria-label={sectionCopy.taskControls}>
          <section className="timetag-navigation-workspaces" aria-label={t('settings.sections.workspaces')}>
            <WorkspaceSwitch />
          </section>
          <section className="timetag-navigation-statuses" aria-label={t('plannerText.taskStatus')}>
            <StatusFilters />
          </section>
        </div>}
      </Header>
      <div ref={contentRef} className="timetag-content" hidden={isSettingsOpen} aria-hidden={isSettingsOpen} inert={isSettingsOpen}>
        {persistence.kind !== 'ready' && (
          <section className="timetag-persistence mx-auto mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950" role="status" aria-live="polite">
          <p>{persistence.message}</p>
          <div className="mt-2 flex gap-2">
            {persistence.kind !== 'unsupported' && !(persistence.kind === 'unsaved' && persistence.reason === 'replace') && (
              <button type="button" onClick={retryPersistence} className="rounded border border-amber-500 px-2 py-1 font-medium">
                {persistence.kind === 'unsaved' && persistence.reason === 'invalid' ? t('plannerText.checkStorage') : t('plannerText.retryStorage')}
              </button>
            )}
            {persistence.kind === 'unsaved' && (persistence.reason === 'invalid' || persistence.reason === 'replace') && (
              <button type="button" onClick={recoverPersistedTasks} className="rounded border border-amber-500 px-2 py-1 font-medium">
                {t('plannerText.recoverStorage')}
              </button>
            )}
            <button type="button" onClick={handleReload} className="rounded border border-amber-500 px-2 py-1 font-medium">
              {t('plannerText.reloadStorage')}
            </button>
          </div>
          </section>
        )}

        {screen === 'reminders' ? (
          <RemindersScreen
            reminders={reminders}
            remotePendingReminderKeys={pendingReminderKeys}
            actionError={replacingInteraction ? null : reminderActionError}
            getTaskById={getTaskById}
            newReminderRef={newReminderRef}
            editor={reminderSession?.source === 'reminders'
              ? { content: reminderEditor, ...(reminderSession.reminder ? { recordId: reminderSession.reminder.id } : {}) }
              : undefined}
            onCreate={() => openReminderEditor(undefined, newReminderRef.current)}
            onEdit={(record, trigger) => openReminderEditor(record.taskId, trigger, record)}
            onToggle={setReminderEnabled}
            onDelete={deleteReminder}
            onSnooze={snoozeReminder}
          />
        ) : null}
        {screen === 'todo' ? (
          <TodoScreen
            key={interactionEpoch}
            todos={state.todos}
            language={i18n.resolvedLanguage ?? i18n.language}
            session={todoSession}
            onSessionChange={(change) => {
              if (interactionIsCurrent()) setTodoSession((value) => ({ ...value, ...change }));
            }}
            addTodo={(title) => interactionIsCurrent() ? addTodo(title) : null}
            renameTodo={(...args) => interactionIsCurrent() && renameTodo(...args)}
            setTodoCompleted={(...args) => interactionIsCurrent() ? setTodoCompleted(...args) : null}
            deleteTodo={(id) => interactionIsCurrent() ? deleteTodo(id) : null}
            onToast={showToast}
          />
        ) : null}
        <main ref={workspaceRef} className="timetag-workspace bg-white" hidden={screen !== 'tasks'} aria-hidden={screen !== 'tasks'}>
        <section className="timetag-list-slot" aria-label={t('plannerText.taskList')} tabIndex={-1}>
          {/* List Controls + Composer area */}
          <div className={`timetag-list-controls pt-3 pb-4 space-y-3 bg-white${showPinnedRail ? ' timetag-list-controls--list-track' : ''}`}>
            {/* Add Task Input (Composer) */}
            <div className="timetag-composer-slot">
              <AddTaskInput
                key={interactionEpoch}
                ref={addInputRef}
                defaultDurationMin={defaultDurationMin}
                autoStartNewTasks={autoStartNewTasks}
                timerModePreferences={timerModePreferences}
                timerPresetSettings={timerPresetSettings}
                reminderEditorOpen={reminderSession?.source === 'composer'}
                renderReminderEditor={(modeSelector) => reminderSession?.source === 'composer' && reminderEditor
                  ? React.cloneElement(reminderEditor, { composerModeControl: modeSelector })
                  : null}
                onReminderModeChange={(active, titleDraft) => {
                  if (!interactionIsCurrent()) return false;
                  if (!active) {
                    if (reminderSession?.source === 'composer') {
                      setRetainedReminderDraft(null);
                      setReminderSession(null);
                    }
                    return true;
                  }
                  if (reminderSession) {
                    focusOpenReminderEditor(reminderSession.id);
                    return false;
                  }
                  setReminderActionError(null);
                  setReminderSession({
                    id: nextReminderSessionId.current += 1,
                    source: 'composer',
                    draftTitle: titleDraft,
                    trigger: addInputRef.current,
                  });
                  return true;
                }}
              />
            </div>

            {!compactList && <div className={`${styles.toolbar} timetag-task-toolbar`}>
              <div ref={searchControlsRef} className="timetag-task-toolbar-search">
                <SearchInput ref={searchInputRef} />
              </div>
              <div className={styles.actionGroup} role="group" aria-label={t('toolbar.taskTools')}>
                {sortControl}
                <FilterDropdown
                  isOpen={isFilterOpen}
                  onToggle={() => setIsFilterOpen((open) => !open)}
                  onClose={() => setIsFilterOpen(false)}
                  triggerRef={filterTriggerRef}
                />
                <button
                  ref={selectModeButtonRef}
                  type="button"
                  onClick={toggleSelectMode}
                  aria-pressed={isSelecting}
                  className="timetag-task-toolbar-control timetag-task-select"
                >
                  <SquareDashedMousePointerIcon size="sm" aria-hidden />
                  {t('toolbar.select')}
                </button>
              </div>
              {state.filter.approachingRed.enabled && (
                <Chip onRemove={disableApproachingRed} className="timetag-filter-chip">
                  AR {state.filter.approachingRed.windowMinutes}m
                </Chip>
              )}
            </div>}
            {!compactList && <InlineFilterPanel
              isOpen={isFilterOpen}
              resultTotal={resultTotal}
              onClose={() => setIsFilterOpen(false)}
              onShowTasks={() => {
                setIsFilterOpen(false);
                requestAnimationFrame(() => listResultRef.current?.focus({ preventScroll: true }));
              }}
              triggerRef={filterTriggerRef}
            />}
            {!compactList && selectionControls}
          </div>

          <div className={`timetag-task-work-area${showPinnedRail ? ' timetag-task-work-area--rail' : hasPinnedTasks ? ' timetag-task-work-area--pinned-collapsed' : ''}`}>
            <PinnedTasks
              controller={pinnedTasks}
              onBeforeLayoutChange={clearCompactAnchor}
              onToggleTimer={toggleTimer}
              onToggleStatus={handlePinnedStatus}
              onResetTimer={resetTimer}
              onEmptyPinnedFocus={() => listResultRef.current?.focus({ preventScroll: true })}
              disclosure={<div className={`${styles.pinned} timetag-pinned-toggle-wrap`}>
                <button
                  ref={pinnedToggleRef}
                  type="button"
                  className="timetag-pinned-toggle"
                  aria-label={`${t('toolbar.pinned')} · ${pinnedTasks.pinnedTasks.length}`}
                  aria-expanded={!pinnedTasks.collapsed}
                  aria-controls="timetag-pinned-content"
                  aria-describedby="timetag-pinned-toggle-tip"
                  onClick={togglePinnedPanel}
                >
                  <PinnedPanelGlyph expanded={!pinnedTasks.collapsed} />
                  <span>{t('toolbar.pinned')}</span><span aria-hidden="true"> · </span><span>{pinnedTasks.pinnedTasks.length}</span>
                </button>
                <Tooltip anchorRef={pinnedToggleRef} id="timetag-pinned-toggle-tip">{t('toolbar.showOrHidePinned')}</Tooltip>
              </div>}
            />

            {/* Task List */}
            <div className="timetag-task-results">
              <div className={`timetag-list-heading${hasRestrictions ? '' : ` ${styles.compactSummary}`}`}>
                <h2>{t('plannerText.yourTasks')}</h2>
                {hasRestrictions && (compactList || !isFilterOpen) && !isMobileFilterOpen ? (
                  <p role="status">
                    {t('mobileDock.results', { matching: filteredTasks.length, total: resultTotal })}
                  </p>
                ) : null}
              </div>
              {accountOrder && !isSettingsOpen ? (
                <AccountOrderControls
                  key={`${interactionEpoch}:${showManualOrder}`}
                  order={accountOrder}
                  showManualOrder={showManualOrder}
                  tasks={state.tasks}
                  sortTriggerRef={sortTriggerRef}
                  inlineRetryRef={orderRetryRef}
                  focusRetryAfterEditFailure={editingOrder && !canEditOrder && !replacingInteraction}
                  isScopeCurrent={interactionIsCurrent}
                />
              ) : showManualOrder && syncStatus.uid !== null ? <p role="status">{t('plannerText.orderLoading')}</p> : null}
              <TaskList
                key={interactionEpoch}
                resultRef={listResultRef}
                orderRetryRef={orderRetryRef}
                onDeleteTask={handleDeleteTask}
                onTogglePin={pinnedTasks.togglePin}
                onTransition={reportLifecycle}
                onMarkDone={completeRow}
                animationsEnabled={animations === 'on'}
                onRegisterPendingDoneCancellation={registerPendingDoneCancellation}
                onEditReminder={(id, trigger, reminder) => openReminderEditor(id, trigger, reminder)}
                remotePendingReminderKeys={pendingReminderKeys}
                reminderEditor={reminderSession?.taskId && reminderSession.source === 'tasks' ? { taskId: reminderSession.taskId, content: reminderEditor } : null}
                isSelecting={isSelecting}
                compact={compactList}
                isOrderEditing={isOrderEditing}
                onOrderEditingChange={handleOrderEditingChange}
              />
            </div>
          </div>
        </section>
        </main>
      </div>

      <ToastContainer toasts={toasts} onRemove={removeToast} />
      {showMobileDock && (
        <MobileTaskDock
          query={state.searchQuery}
          resultTotal={resultTotal}
          searchOpen={mobileSearchOpen}
          sheet={mobileSheet}
          searchInputRef={searchInputRef}
          searchControlsRef={searchControlsRef}
          searchButtonRef={mobileSearchButtonRef}
          filterButtonRef={filterTriggerRef}
          moreButtonRef={mobileMoreButtonRef}
          onOpenSearch={openMobileSearch}
          onCollapseSearch={collapseMobileSearch}
          onOpenSheet={setMobileSheet}
          onCloseSheet={closeMobileSheet}
          onShowTasks={focusMobileResults}
          onStartSelection={() => {
            flushSync(() => {
              setMobileSheet(null);
              toggleSelectMode();
            });
            exitSelectionRef.current?.focus({ preventScroll: true });
          }}
          onFocusComposer={state.filter.status === 'active' ? () => {
            flushSync(() => setMobileSheet(null));
            addInputRef.current?.focus();
          } : undefined}
          onClearRestrictions={hasRestrictions ? () => {
            clearSearchAndFilters();
            closeMobileSheet();
          } : undefined}
          onBackToTop={() => {
            contentRef.current?.scrollTo({ top: 0, behavior: 'auto' });
            closeMobileSheet();
          }}
          sortControl={sortControl}
          selection={selectionControls}
        />
      )}
    </div>
  );
}

const emptyTodoSession = { draft: '', completedOpen: false, scrollTop: 0 };

type ReminderSession = {
  id: number;
  reminder?: ReminderRecord;
  taskId?: string;
  draftTitle?: string;
  source: 'composer' | 'tasks' | 'reminders';
  trigger: HTMLElement | null;
};

function isDeletedReminderSession(session: ReminderSession, reminders: readonly ReminderRecord[]) {
  const id = session.reminder?.kind === 'scheduled' ? session.reminder.id : undefined;
  return id !== undefined && !reminders.some((record) => record.kind === 'scheduled' && record.id === id && !record.deleted);
}

