'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { accountPending, conflictPendingChain, createAccountSyncTransport, createSyncCoordinator, expiredRecordChoice, expiredRecordOperation, guestReminderLinkRequirements, guestReminderTaskOptions, guestReminderTransferNeedsEnd, savedWorkspaceTaskKey, type GuestReminderLinkChoice, type LinkedWorkspaceTask, type SyncCoordinator, type SyncIdentity, type SyncSnapshot, type SyncStatus } from './client';
import type { SyncOperation, SyncUpsertOperation } from '@/domain/sync-contract/index.cjs';
import { getActivePomodoroConfig } from '@/domain/timer.logic';
import { readSyncState, withGuestTransferLock, writeSyncState } from './storage';
import { isBuiltInWorkspaceId, type WorkspaceEntry } from '@/domain/workspaces';
import { accountSyncRetryMessages, profileSyncMessages, profileSyncStorageMessages } from '@/features/language/translations';
import styles from '@/features/profile/ProfileSettings.module.css';
import { useTasks } from '@/store/task.store';

const Context = createContext<SyncCoordinator | null>(null);
type VerifiedIdentity = Extract<SyncIdentity, { verified: true }>;
type GuestCapture = { target: VerifiedIdentity; snapshot: SyncSnapshot; consentId: string | null };
type GuestCaptureControl = {
  canCapture(target: VerifiedIdentity): boolean;
  capture(target: VerifiedIdentity, snapshot: SyncSnapshot): void;
  replaceSnapshot(target: VerifiedIdentity, snapshot: SyncSnapshot): void;
  clear(): void;
  current(): GuestCapture | null;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
};

function transferableGuestRecordCount(snapshot: SyncSnapshot): number {
  return snapshot.tasks.length + snapshot.reminders.length + snapshot.todos.length +
    snapshot.workspaceEntries.filter((workspace) => !isBuiltInWorkspaceId(workspace.id)).length;
}

const GuestCaptureContext = createContext<GuestCaptureControl | null>(null);

async function transferIdFor(snapshot: SyncSnapshot): Promise<string | null> {
  if (!globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(snapshot)));
  return `guest-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function getDeviceId(): string {
  const key = 'timetag-sync-device-v1';
  const existing = window.localStorage.getItem(key);
  if (existing) return existing;
  const next = globalThis.crypto?.randomUUID?.() ?? `device-${Date.now()}`;
  window.localStorage.setItem(key, next);
  return next;
}

function newTransferRoot(): string {
  const root = globalThis.crypto?.randomUUID?.();
  if (!root) throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
  return root;
}

function projectionObservationBaseline(incoming: SyncSnapshot, projected: SyncSnapshot): SyncSnapshot {
  const incomingTasks = new Map(incoming.tasks.map((task) => [task.id, task]));
  return {
    ...projected,
    tasks: projected.tasks.map((task) => {
      const source = incomingTasks.get(task.id);
      if (task.timerMode !== 'pomodoro' || source?.timerMode !== 'pomodoro' || source.timerStatus !== 'running') return task;
      const before = getActivePomodoroConfig(source.pomodoro);
      const after = getActivePomodoroConfig(task.pomodoro);
      if (!before || !after) return task;
      // Applying the account snapshot can cross a phase boundary locally.
      // Compare that task against the incoming phase on the next observation.
      return before.currentCycle !== after.currentCycle || before.isBreak !== after.isBreak || task.timerStatus === 'expired'
        ? source
        : task;
    }),
  };
}

export function SyncProvider({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  const tasks = useTasks();
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const observedProjection = useRef<SyncSnapshot | null>(null);
  const mounted = useRef(false);
  const guestCaptureRef = useRef<GuestCapture | null>(null);
  const guestCaptureListeners = useRef(new Set<() => void>());
  const guestCaptureVersion = useRef(0);
  const lifecycle = useMemo(() => ({ generation: 0 }), []);
  const durabilityAttempt = useRef(new Map<string, number>());
  const [durabilityWarnings, setDurabilityWarnings] = useState<ReadonlySet<string>>(() => new Set());
  const coordinatorRef = useRef<SyncCoordinator | null>(null);
  const publishTaskOrder = useCallback(() => {
    const active = coordinatorRef.current;
    if (!active || !mounted.current) return;
    const order = active.getTaskOrder();
    const status = active.getStatus();
    if (order.kind === 'inactive' || (order.uid === status.uid && order.generation === status.generation)) {
      tasksRef.current.setAccountTaskOrder(order);
    }
  }, []);
  const saveWithWarning = useCallback(async <T,>(uid: string, write: () => Promise<T>, didWrite?: (result: T) => boolean): Promise<T> => {
    const attempt = (durabilityAttempt.current.get(uid) ?? 0) + 1;
    durabilityAttempt.current.set(uid, attempt);
    try {
      const result = await write();
      if ((!didWrite || didWrite(result)) && attempt === durabilityAttempt.current.get(uid)) setDurabilityWarnings((current) => {
        if (!current.has(uid)) return current;
        const next = new Set(current); next.delete(uid); return next;
      });
      return result;
    } catch (error) {
      if (attempt === durabilityAttempt.current.get(uid)) setDurabilityWarnings((current) => {
        if (current.has(uid)) return current;
        return new Set(current).add(uid);
      });
      throw error;
    }
  }, []);
  if (!coordinatorRef.current) coordinatorRef.current = createSyncCoordinator({
    transport: createAccountSyncTransport(), deviceId: getDeviceId, load: readSyncState, withGuestTransferLock,
    save: Object.assign(
      (...args: Parameters<typeof writeSyncState>) => saveWithWarning(args[0], () => writeSyncState(...args)),
      { updateLocked: (...args: Parameters<typeof writeSyncState.updateLocked>) =>
        saveWithWarning(args[0], () => writeSyncState.updateLocked(...args), (result) => result.applied) },
    ),
    applyRemote: (snapshot, evidence) => {
      if (!mounted.current) return;
      const uid = coordinatorRef.current?.getStatus().uid;
      if (!uid) return;
      tasksRef.current.applySyncSnapshot(snapshot, uid, evidence);
      publishTaskOrder();
      observedProjection.current = projectionObservationBaseline(snapshot, tasksRef.current.syncSnapshot());
    },
    clearRemote: () => {
      observedProjection.current = null;
      if (!mounted.current) return;
      tasksRef.current.clearSyncProjection();
    },
  });
  const coordinator = coordinatorRef.current;
  const coordinatorStatus = useSyncExternalStore(coordinator.subscribe, coordinator.getStatus, coordinator.getStatus);
  const guestCapture = useMemo<GuestCaptureControl>(() => {
    const publishCapture = (captured: GuestCapture) => {
      guestCaptureRef.current = captured;
      guestCaptureVersion.current += 1;
      guestCaptureListeners.current.forEach((listener) => listener());
      void transferIdFor(captured.snapshot).then((consentId) => {
        if (consentId && guestCaptureRef.current === captured) {
          captured.consentId = consentId;
          guestCaptureVersion.current += 1;
          guestCaptureListeners.current.forEach((listener) => listener());
        }
      }).catch(() => undefined);
    };
    return ({
    canCapture(target) {
      const current = guestCaptureRef.current;
      return !observedProjection.current && (current === null || current.target.uid !== target.uid || current.target.generation !== target.generation);
    },
    capture(target, snapshot) {
      // A repeated bridge setup (including StrictMode) must retain its first
      // guest snapshot rather than recapturing a later account projection.
      const current = guestCaptureRef.current;
      if (current?.target.uid === target.uid && current.target.generation === target.generation) return;
      const captured: GuestCapture = { target, snapshot: structuredClone(snapshot), consentId: null };
      publishCapture(captured);
    },
    replaceSnapshot(target, snapshot) {
      const current = guestCaptureRef.current;
      if (!current || current.target.uid !== target.uid || current.target.generation !== target.generation) return;
      publishCapture({ target, snapshot: structuredClone(snapshot), consentId: null });
    },
    clear() {
      if (guestCaptureRef.current) {
        guestCaptureRef.current = null;
        guestCaptureVersion.current += 1;
        guestCaptureListeners.current.forEach((listener) => listener());
      }
    },
    current: () => guestCaptureRef.current,
    subscribe(listener) { guestCaptureListeners.current.add(listener); return () => guestCaptureListeners.current.delete(listener); },
    getVersion: () => guestCaptureVersion.current,
    });
  }, []);
  const locallyHydrated = tasks.isLocalSnapshotHydrated && tasks.isTaskPersistenceCurrent();
  useLayoutEffect(() => {
    mounted.current = true;
    const generation = ++lifecycle.generation;
    const unsubscribeTaskOrder = coordinator.subscribe(publishTaskOrder);
    publishTaskOrder();
    const observeEnvironment = () => coordinator.observeEnvironment({ visible: document.visibilityState === 'visible', online: navigator.onLine });
    const refreshOnFocus = () => { observeEnvironment(); coordinator.refresh(); };
    const recoverOnOnline = () => {
      observeEnvironment();
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      coordinator.refresh();
      void coordinator.retryStorage();
    };
    observeEnvironment();
    window.addEventListener('focus', refreshOnFocus);
    window.addEventListener('online', recoverOnOnline);
    window.addEventListener('offline', observeEnvironment);
    document.addEventListener('visibilitychange', observeEnvironment);
    return () => {
      mounted.current = false;
      unsubscribeTaskOrder();
      window.removeEventListener('focus', refreshOnFocus);
      window.removeEventListener('online', recoverOnOnline);
      window.removeEventListener('offline', observeEnvironment);
      document.removeEventListener('visibilitychange', observeEnvironment);
      queueMicrotask(() => {
        // StrictMode immediately sets this provider up again. A real unmount
        // leaves the generation unchanged and releases all listeners.
        if (lifecycle.generation === generation) coordinator.dispose();
      });
    };
  }, [coordinator, lifecycle, publishTaskOrder]);
  useEffect(() => {
    const previous = observedProjection.current;
    if (!locallyHydrated || !previous) return;
    const snapshot = tasksRef.current.syncSnapshot();
    observedProjection.current = snapshot;
    coordinator.observeLocalSnapshot(snapshot, 'local', { previous, timerTickAt: tasks.state.lastTimerTickAt });
  }, [coordinator, locallyHydrated, tasks.state.lastTimerTickAt, tasks.state.reminders, tasks.state.tasks, tasks.state.todos, tasks.state.workspaceEntries]);
  useEffect(() => {
    if (durabilityWarnings.size === 0) return;
    const retryLocalSave = () => {
      if (document.visibilityState !== 'visible') return;
      const { uid } = coordinator.getStatus();
      if (uid === null || (navigator.onLine && durabilityWarnings.has(uid))) void coordinator.retryStorage();
    };
    window.addEventListener('focus', retryLocalSave);
    document.addEventListener('visibilitychange', retryLocalSave);
    return () => {
      window.removeEventListener('focus', retryLocalSave);
      document.removeEventListener('visibilitychange', retryLocalSave);
    };
  }, [coordinator, durabilityWarnings]);
  useEffect(() => {
    if (durabilityWarnings.size === 0) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [durabilityWarnings]);
  const language = i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en';
  const copy = profileSyncMessages[language];
  const retryCopy = accountSyncRetryMessages[language];
  const activeDurabilityWarning = coordinatorStatus.uid !== null && durabilityWarnings.has(coordinatorStatus.uid);
  const showDurabilityWarning = activeDurabilityWarning || (coordinatorStatus.uid === null && durabilityWarnings.size > 0);
  const canRetryDurabilitySave = (activeDurabilityWarning && (coordinatorStatus.kind === 'paused' || coordinatorStatus.kind === 'offline'))
    || (coordinatorStatus.uid === null && durabilityWarnings.size > 0);
  const showAccountRetry = coordinatorStatus.retryingAccountChanges === true && !showDurabilityWarning;
  return (
    <Context.Provider value={coordinator}>
      <GuestCaptureContext.Provider value={guestCapture}>
        <div className={styles.syncFrame}>
          <div role="status" aria-label={showAccountRetry ? retryCopy.label : undefined} className={showAccountRetry ? styles.syncRetry : undefined}>
            {showAccountRetry ? retryCopy.message : null}
          </div>
          {children}
        </div>
        {showDurabilityWarning && (
          <div className={styles.syncDurabilityWarning} role="alert">
            <p className={`${styles.note} ${styles.alertNote}`}>{profileSyncStorageMessages[language]}</p>
            {canRetryDurabilitySave && <button type="button" className="timetag-settings-inline-button" onClick={() => void coordinator.retry()}>{copy.retry}</button>}
          </div>
        )}
      </GuestCaptureContext.Provider>
    </Context.Provider>
  );
}

export function useSyncCoordinator(): SyncCoordinator {
  const coordinator = useContext(Context);
  if (!coordinator) throw new Error('useSyncCoordinator must be used within SyncProvider');
  return coordinator;
}

/** Forwards the confirmed Profile identity to the sync coordinator and clears it when the bridge unmounts. */
export function SyncIdentityBridge({ identity, onIdentityRejected }: { identity: SyncIdentity; onIdentityRejected?: () => void }): null {
  const coordinator = useSyncCoordinator();
  const guestCapture = useContext(GuestCaptureContext);
  const tasks = useTasks();
  const locallyHydrated = tasks.isLocalSnapshotHydrated && tasks.isTaskPersistenceCurrent();
  const observedIdentity = useMemo<SyncIdentity>(
    () => locallyHydrated && identity.verified
      ? { uid: identity.uid, generation: identity.generation, verified: true }
      : { uid: null, generation: identity.generation, verified: false },
    [identity.generation, identity.uid, identity.verified, locallyHydrated],
  );
  const status = useSyncExternalStore(coordinator.subscribe, coordinator.getStatus, coordinator.getStatus);
  useEffect(() => {
    if (observedIdentity.verified && status.uid === null && status.generation === observedIdentity.generation && coordinator.isIdentityRejected(observedIdentity)) onIdentityRejected?.();
  }, [coordinator, observedIdentity, onIdentityRejected, status]);
  const lifecycle = useMemo(() => ({ generation: 0 }), []);
  useLayoutEffect(() => {
    // A verified session must not race the first guest snapshot read. Sending
    // an inactive identity also clears an older account projection at once.
    coordinator.observeIdentity(observedIdentity);
    // observeIdentity clears an older account projection synchronously. This
    // capture therefore sees only the hydrated device copy; a remote account
    // response is asynchronous. If the bridge is not under SyncProvider's
    // capture boundary, do not infer a guest snapshot.
    if (observedIdentity.verified && guestCapture) {
      if (guestCapture.canCapture(observedIdentity)) guestCapture.capture(observedIdentity, tasks.syncSnapshot());
    } else {
      guestCapture?.clear();
    }
    const generation = ++lifecycle.generation;
    return () => {
      queueMicrotask(() => {
        // A dependency update or StrictMode setup increments this first. A
        // genuine Bridge unmount clears the account projection and invalidates
        // any in-flight response while the provider itself remains mounted.
        if (lifecycle.generation === generation) coordinator.observeIdentity({ uid: null, generation: observedIdentity.generation, verified: false });
      });
    };
  }, [coordinator, guestCapture, lifecycle, observedIdentity, tasks]);
  return null;
}

export function useSyncStatus(): SyncStatus {
  const coordinator = useSyncCoordinator();
  return useSyncExternalStore(coordinator.subscribe, coordinator.getStatus, coordinator.getStatus);
}

type ConflictStrategy = 'local' | 'server' | 'both';
type SyncActionState = { key: string; busy: 'transfer' | 'conflict' | 'expired' | null; error?: string; interruptedGuestTransfer?: boolean; endGuestTransferFailed?: true };
type ExpiredRecoveryItem = {
  local: SyncUpsertOperation;
  linkedTasks: readonly LinkedWorkspaceTask[];
  retainedTasks: readonly LinkedWorkspaceTask[];
  destinations: readonly WorkspaceEntry[];
  resolve(destinationWorkspaceId?: string): Promise<void>;
};

/**
 * Provides Profile with account-scoped transfer, conflict, and recovery state.
 * Data-changing actions run through explicit user callbacks.
 */
export function useGuestTransferConflictModel(identity: SyncIdentity) {
  const coordinator = useSyncCoordinator();
  const tasks = useTasks();
  const guestCapture = useContext(GuestCaptureContext);
  const status = useSyncStatus();
  useSyncExternalStore(guestCapture?.subscribe ?? (() => () => {}), guestCapture?.getVersion ?? (() => 0), () => 0);
  const [action, setAction] = useState<SyncActionState>({ key: '', busy: null });
  const [freshConsent, setFreshConsent] = useState<{ key: string; transferId: string } | null>(null);
  const capture = guestCapture?.current() ?? null;
  const target = useMemo(() => identity.verified && status.uid === identity.uid && status.generation === identity.generation
    ? { uid: identity.uid, generation: identity.generation, verified: true as const }
    : null, [identity.generation, identity.uid, identity.verified, status.generation, status.uid]);
  const captureForTarget = target && capture?.target.uid === target.uid && capture.target.generation === target.generation ? capture : null;
  const key = target ? `${target.uid}:${target.generation}` : '';
  const durable = target ? coordinator.getDurableState() : null;
  const accountDurable = target && durable?.uid === target.uid && durable.generation === target.generation ? durable : null;
  const consentId = captureForTarget?.consentId ?? null;
  const consentKey = target && consentId ? `${target.uid}:${target.generation}:${consentId}` : '';
  const guestRecordCount = captureForTarget ? transferableGuestRecordCount(captureForTarget.snapshot) : 0;
  const scopedDurable = capture ? accountDurable : null;
  const accountScoped = Boolean(scopedDurable);
  const resumableTransfer = scopedDurable?.guestTransfer;
  const recoverableReceipt = !resumableTransfer ? [...(scopedDurable?.completedTransfers ?? [])].reverse().find((receipt) => receipt.cleanupDigests?.length) ?? null : null;
  const transferId = resumableTransfer?.rootTransferId ?? recoverableReceipt?.rootTransferId ?? (freshConsent?.key === consentKey ? freshConsent.transferId : consentId);
  const transferAcknowledged = Boolean(transferId && scopedDurable?.completedTransferIds?.includes(transferId));
  const blockedOperationIds = new Set(scopedDurable?.blockedOperationIds ?? []);
  const blockedPending = (scopedDurable?.pending ?? []).filter((operation) => blockedOperationIds.has(operation.operationId));
  const onlyBlockedPending = Boolean(scopedDurable && scopedDurable.pending.every((operation) => blockedOperationIds.has(operation.operationId)));
  const guestEntityKeys = new Set(captureForTarget ? [...captureForTarget.snapshot.tasks.map((value) => `task:${value.id}`), ...captureForTarget.snapshot.todos.map((value) => `todo:${value.id}`), ...captureForTarget.snapshot.reminders.map((value) => `reminder:${value.id}`), ...captureForTarget.snapshot.workspaceEntries.map((value) => `workspace:${value.id}`)] : []);
  const blockedGuestOverlap = blockedPending.some((operation) => guestEntityKeys.has(`${operation.entity}:${operation.entityId}`));
  const guestActionsClear = Boolean(captureForTarget && onlyBlockedPending && !blockedGuestOverlap && !scopedDurable?.conflicts.length);
  const blockedOnlyNonTaskConflict = status.kind === 'conflict' && blockedPending.length > 0 && onlyBlockedPending && blockedPending.every((operation) => operation.entity !== 'task');
  const retainedLocalOnly = blockedPending.flatMap((operation): SyncOperation[] => {
    if (operation.entity === 'task' || operation.kind !== 'upsert' || !scopedDurable?.snapshot || expiredRecordChoice(scopedDurable, operation)) return [];
    const values = operation.entity === 'todo' ? scopedDurable.snapshot.todos : operation.entity === 'reminder' ? scopedDurable.snapshot.reminders : scopedDurable.snapshot.workspaceEntries;
    const payload = values.find((value) => value.id === operation.entityId);
    return payload ? [{ ...operation, payload } as SyncOperation] : [];
  });
  const savedDrafts = new Map((accountDurable?.savedWorkspaceTaskDrafts ?? [])
    .map((draft) => [savedWorkspaceTaskKey(draft.sourceOperationId, draft.id), draft.payload]));
  const savedWorkspaceTasks = (accountDurable?.expiredRecordResolutions ?? []).flatMap(({ original, reassignment }) => {
    if (original.entity !== 'workspace') return [];
    const source = original.payload;
    return (reassignment?.retainedTasks ?? []).map(({ id, payload }) => {
      const key = savedWorkspaceTaskKey(original.operationId, id);
      return { id, payload: savedDrafts.get(key) ?? payload, key, source };
    });
  });
  const canCleanup = Boolean(accountScoped && recoverableReceipt && guestActionsClear);
  const mustEndGuestReminderTransfer = Boolean(scopedDurable && guestReminderTransferNeedsEnd(scopedDurable));
  const canResume = Boolean(resumableTransfer && transferId === resumableTransfer.rootTransferId && !mustEndGuestReminderTransfer &&
    resumableTransfer.nextBatch <= resumableTransfer.batches.length && !scopedDurable?.completedTransferIds?.includes(transferId) && guestActionsClear &&
    (status.kind === 'idle' || status.kind === 'paused' || status.kind === 'offline' || blockedOnlyNonTaskConflict) && (action.key !== key || !action.busy));
  const canTransfer = Boolean(accountScoped && captureForTarget && guestRecordCount > 0 && consentId && !transferAcknowledged && guestActionsClear && !scopedDurable?.guestTransfer && !recoverableReceipt &&
    (status.kind === 'idle' || blockedOnlyNonTaskConflict) && (action.key !== key || !action.busy));
  const canEndGuestTransfer = mustEndGuestReminderTransfer || Boolean(action.key === key && action.interruptedGuestTransfer && canResume);
  const guestReminderLinks = resumableTransfer && scopedDurable && !mustEndGuestReminderTransfer
    ? guestReminderLinkRequirements(scopedDurable).filter(({ automatic }) => !automatic) : [];
  const guestReminderTasks = guestReminderLinks.length && scopedDurable ? guestReminderTaskOptions(scopedDurable) : [];
  const conflicts = target && durable?.uid === target.uid && durable.generation === target.generation
    ? durable.conflicts.flatMap((conflict) => {
      const local = conflictPendingChain(durable.pending, conflict, durable.blockedOperationIds, durable.guestTransfer).at(-1);
      // A concurrently settled original is not a valid user choice. In
      // particular, never display its stale first payload as the local version.
      if (!local) return [];
      return [{
        local,
        server: conflict.serverRecord,
        canKeepBoth: local.kind !== 'delete',
        resolve: async (strategy: ConflictStrategy): Promise<void> => {
          setAction({ key, busy: 'conflict' });
          try {
            await coordinator.resolveConflict({ operationId: conflict.operation.operationId, latestOperationId: local.operationId, entity: conflict.operation.entity, entityId: conflict.operation.entityId, strategy, uid: target.uid, generation: target.generation, serverRevision: conflict.serverRecord.revision });
            setAction((current) => current.key === key ? { key, busy: null } : current);
          } catch (error) {
            setAction((current) => current.key === key ? { key, busy: null, error: error instanceof Error ? error.message : 'CONFLICT' } : current);
            throw error;
          }
        },
      }];
    })
    : [];
  const expiredRecords = target && accountDurable ? accountPending(accountDurable).flatMap<ExpiredRecoveryItem>((operation) => {
    if (operation.kind !== 'upsert' || !accountDurable.blockedOperationIds?.includes(operation.operationId)) return [];
    const choice = expiredRecordChoice(accountDurable, operation);
    // The legacy task recovery also covers recordless task conflicts. Retain
    // its existing admission and original dialog wording for those cases.
    const currentTask = scopedDurable && operation.entity === 'task' && scopedDurable.snapshot?.tasks.find((task) => task.id === operation.entityId);
    const local = choice ? expiredRecordOperation(operation, choice) : currentTask && operation.entity === 'task' ? { ...operation, payload: currentTask } : null;
    if (!local) return [];
    return [{ local, linkedTasks: choice?.linkedTasks ?? [], retainedTasks: choice?.retainedTasks ?? [], destinations: choice?.destinations ?? [], async resolve(destinationWorkspaceId) {
      const scope = { operationId: operation.operationId, uid: target.uid, generation: target.generation };
      setAction({ key, busy: 'expired' });
      try {
        if (choice) await coordinator.resolveExpiredRecord({ ...scope, expectedPayload: choice.payload, destinationWorkspaceId,
          ...(choice.entity === 'workspace' ? { expectedLinkedTasks: choice.linkedTasks, expectedRetainedTasks: choice.retainedTasks } : {}),
        });
        else await coordinator.resolveExpiredTask(scope);
        setAction((current) => current.key === key ? { key, busy: null } : current);
      } catch (error) {
        setAction((current) => current.key === key ? { key, busy: null, error: error instanceof Error ? error.message : 'EXPIRED_HISTORY' } : current);
        throw error;
      }
    } }];
  }) : [];
  const transfer = useCallback(async (choices: readonly GuestReminderLinkChoice[] = []): Promise<void> => {
    if (!target || !captureForTarget || !durable || durable.uid !== target.uid || durable.generation !== target.generation) {
      throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
    }
    if (!transferId || (!canTransfer && !canResume && !canCleanup)) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    setAction({ key, busy: 'transfer' });
    try {
      const actualTransferId = !canResume && !canCleanup && scopedDurable?.abandonedTransferIds?.includes(transferId) ? newTransferRoot() : transferId;
      if (!canResume && !canCleanup && actualTransferId !== transferId) setFreshConsent({ key: consentKey, transferId: actualTransferId });
      if (canResume) await coordinator.resumeGuestTransfer(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId: actualTransferId }, choices);
      else if (!canCleanup) await coordinator.transferGuestSnapshot(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId: actualTransferId, initialOnly: true });
      const completion = await coordinator.getGuestTransferCompletionForCurrent(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId: actualTransferId });
      if (!completion) throw Object.assign(new Error('CLEANUP_PENDING'), { code: 'UNAVAILABLE' });
      const residual = await tasks.commitGuestCleanup(completion.acknowledgements, () => {
        const latest = coordinator.getStatus();
        return latest.uid === target.uid && latest.generation === target.generation && latest.kind !== 'bootstrapping';
      });
      await coordinator.acknowledgeGuestCleanup({ uid: target.uid, generation: target.generation, transferId: actualTransferId });
      // Only the v2 snapshot committed by TaskProvider becomes the next guest
      // capture. Account data is never used to derive cleanup or retry input.
      guestCapture?.replaceSnapshot(target, residual);
      setAction((current) => current.key === key ? { key, busy: null } : current);
    } catch (error) {
      const code = (error as { code?: string }).code;
      const currentDurable = coordinator.getDurableState();
      const conflictIsVisible = code === 'CONFLICT' && currentDurable?.uid === target.uid &&
        currentDurable.generation === target.generation && currentDurable.conflicts.length > 0;
      setAction((current) => current.key === key
        ? conflictIsVisible ? { key, busy: null } : { key, busy: null, error: error instanceof Error ? error.message : 'TRANSFER_FAILED', interruptedGuestTransfer: code === 'RESYNC_REQUIRED' && canResume }
        : current);
      throw error;
    }
  }, [canCleanup, canResume, canTransfer, captureForTarget, consentKey, coordinator, durable, guestCapture, key, scopedDurable?.abandonedTransferIds, target, tasks, transferId]);
  const endTransfer = useCallback(async (): Promise<void> => {
    if (!target || !transferId || !canEndGuestTransfer || (action.key === key && action.busy)) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    setAction({ key, busy: 'transfer', interruptedGuestTransfer: true });
    try {
      await coordinator.endGuestTransfer({ uid: target.uid, generation: target.generation, transferId });
      setAction((current) => current.key === key ? { key, busy: null } : current);
    } catch (error) {
      setAction((current) => current.key === key ? { key, busy: null, error: error instanceof Error ? error.message : 'TRANSFER_FAILED', interruptedGuestTransfer: true, endGuestTransferFailed: true } : current);
      throw error;
    }
  }, [action.busy, action.key, canEndGuestTransfer, coordinator, key, target, transferId]);
  return {
    target: target ? { uid: target.uid, generation: target.generation } : null,
    guestTaskCount: target && captureForTarget ? captureForTarget.snapshot.tasks.length : 0,
    guestRecordCount: target ? guestRecordCount : 0,
    canTransfer,
    canResume,
    canCleanup,
    canEndGuestTransfer,
    mustEndGuestReminderTransfer,
    endGuestTransferFailed: action.key === key && action.endGuestTransferFailed === true,
    guestReminderLinks,
    guestReminderTasks,
    transferScope: resumableTransfer ? JSON.stringify([key, resumableTransfer.rootTransferId]) : '',
    transfer,
    endTransfer,
    conflicts,
    accountWorkspaceEntries: accountDurable?.snapshot?.workspaceEntries ?? [],
    expiredRecords,
    retainedLocalOnly,
    savedWorkspaceTasks,
    busy: action.key === key ? action.busy : null,
    error: action.key === key ? action.error : undefined,
    status,
  };
}
