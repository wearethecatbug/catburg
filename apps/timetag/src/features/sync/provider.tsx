'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { createAccountSyncTransport, createSyncCoordinator, type SyncCoordinator, type SyncIdentity, type SyncStatus } from './client';
import type { SyncOperation } from '@/domain/sync-contract/index.cjs';
import { readSyncState, writeSyncState } from './storage';
import { isBuiltInWorkspaceId } from '@/domain/workspaces';
import { profileSyncMessages, profileSyncStorageMessages } from '@/features/language/translations';
import styles from '@/features/profile/ProfileSettings.module.css';
import { useTasks } from '@/store/task.store';

const Context = createContext<SyncCoordinator | null>(null);
type SyncSnapshot = ReturnType<ReturnType<typeof useTasks>['syncSnapshot']>;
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

function semanticSnapshot(snapshot: ReturnType<ReturnType<typeof useTasks>['syncSnapshot']>): string {
  return JSON.stringify({
    ...snapshot,
    tasks: snapshot.tasks.map((source) => {
      const task = { ...source };
      for (const field of ['remainingSec', 'lastTimerUpdateAt', 'pausedTimerRemainderMs', 'updatedAt'] as const) Reflect.deleteProperty(task, field);
      return task;
    }),
  });
}

export function SyncProvider({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  const tasks = useTasks();
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const previous = useRef('');
  const previousSemantic = useRef('');
  const timerRevision = useRef(tasks.timerTickRevision);
  const remoteProjectionActive = useRef(false);
  const mounted = useRef(false);
  const guestCaptureRef = useRef<GuestCapture | null>(null);
  const guestCaptureListeners = useRef(new Set<() => void>());
  const guestCaptureVersion = useRef(0);
  const lifecycle = useMemo(() => ({ generation: 0 }), []);
  const durabilityAttempt = useRef(0);
  const [durabilityWarning, setDurabilityWarning] = useState<{ uid: string; attempt: number } | null>(null);
  const coordinatorRef = useRef<SyncCoordinator | null>(null);
  if (!coordinatorRef.current) coordinatorRef.current = createSyncCoordinator({
    transport: createAccountSyncTransport(), deviceId: getDeviceId, load: readSyncState,
    save: async (uid, state, base) => {
      const attempt = ++durabilityAttempt.current;
      try {
        const committed = await writeSyncState(uid, state, base);
        if (attempt === durabilityAttempt.current) setDurabilityWarning(null);
        return committed;
      } catch (error) {
        if (attempt === durabilityAttempt.current) setDurabilityWarning({ uid, attempt });
        throw error;
      }
    },
    applyRemote: (snapshot) => {
      if (!mounted.current) return;
      tasksRef.current.applySyncSnapshot(snapshot);
      // The resulting TaskProvider projection is the baseline, not a local
      // edit to echo straight back into the account outbox.
      previous.current = JSON.stringify(tasksRef.current.syncSnapshot());
      previousSemantic.current = semanticSnapshot(tasksRef.current.syncSnapshot());
      remoteProjectionActive.current = true;
    },
    clearRemote: () => {
      remoteProjectionActive.current = false;
      durabilityAttempt.current += 1;
      setDurabilityWarning(null);
      if (!mounted.current) return;
      tasksRef.current.clearSyncProjection();
      previous.current = JSON.stringify(tasksRef.current.syncSnapshot());
      previousSemantic.current = semanticSnapshot(tasksRef.current.syncSnapshot());
    },
  });
  const coordinator = coordinatorRef.current;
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
      return !remoteProjectionActive.current && (current === null || current.target.uid !== target.uid || current.target.generation !== target.generation);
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
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        // StrictMode immediately sets this provider up again. A real unmount
        // leaves the generation unchanged and releases all listeners.
        if (lifecycle.generation === generation) coordinator.dispose();
      });
    };
  }, [coordinator, lifecycle]);
  useEffect(() => {
    const currentTimerRevision = tasks.timerTickRevision;
    if (!locallyHydrated || !remoteProjectionActive.current) {
      timerRevision.current = currentTimerRevision;
      return;
    }
    const snapshot = tasksRef.current.syncSnapshot();
    const serialised = JSON.stringify(snapshot);
    const semantic = semanticSnapshot(snapshot);
    if (serialised === previous.current) {
      timerRevision.current = currentTimerRevision;
      return;
    }
    previous.current = serialised;
    const cause = timerRevision.current !== currentTimerRevision && semantic === previousSemantic.current ? 'timer' : 'local';
    previousSemantic.current = semantic;
    timerRevision.current = currentTimerRevision;
    coordinator.observeLocalSnapshot(snapshot, cause);
  }, [coordinator, locallyHydrated, tasks.reminders, tasks.state, tasks.timerTickRevision]);
  useEffect(() => {
    const retry = () => { void coordinator.retry(); };
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [coordinator]);
  useEffect(() => {
    if (!durabilityWarning) return;
    const retry = () => { void coordinator.retry(); };
    const retryWhenVisible = () => { if (document.visibilityState === 'visible') retry(); };
    window.addEventListener('focus', retry);
    document.addEventListener('visibilitychange', retryWhenVisible);
    return () => {
      window.removeEventListener('focus', retry);
      document.removeEventListener('visibilitychange', retryWhenVisible);
    };
  }, [coordinator, durabilityWarning]);
  useEffect(() => {
    if (!durabilityWarning) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [durabilityWarning]);
  const language = i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en';
  const copy = profileSyncMessages[language];
  return <Context.Provider value={coordinator}><GuestCaptureContext.Provider value={guestCapture}>{children}{durabilityWarning && <div className={styles.syncDurabilityWarning} role="alert"><p className={`${styles.note} ${styles.alertNote}`}>{profileSyncStorageMessages[language]}</p><button type="button" className="timetag-settings-inline-button" onClick={() => void coordinator.retry()}>{copy.retry}</button></div>}</GuestCaptureContext.Provider></Context.Provider>;
}

export function useSyncCoordinator(): SyncCoordinator {
  const coordinator = useContext(Context);
  if (!coordinator) throw new Error('useSyncCoordinator must be used within SyncProvider');
  return coordinator;
}

/** Calls are accepted only for the confirmed profile identity; no polling is involved. */
export function SyncIdentityBridge({ identity }: { identity: SyncIdentity }): null {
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
type SyncActionState = { key: string; busy: 'transfer' | 'conflict' | 'expired' | null; error?: string };

/**
 * A nonvisual, account-bound model for a later Profile-owned transfer and
 * conflict presentation. It intentionally has no effects that transfer,
 * discard, or resolve data: consumers invoke its actions after consent.
 */
export function useGuestTransferConflictModel(identity: SyncIdentity) {
  const coordinator = useSyncCoordinator();
  const tasks = useTasks();
  const guestCapture = useContext(GuestCaptureContext);
  const status = useSyncStatus();
  useSyncExternalStore(guestCapture?.subscribe ?? (() => () => {}), guestCapture?.getVersion ?? (() => 0), () => 0);
  const [action, setAction] = useState<SyncActionState>({ key: '', busy: null });
  const capture = guestCapture?.current() ?? null;
  const target = useMemo(() => identity.verified && status.uid === identity.uid && status.generation === identity.generation
    ? { uid: identity.uid, generation: identity.generation, verified: true as const }
    : null, [identity.generation, identity.uid, identity.verified, status.generation, status.uid]);
  const captureForTarget = target && capture?.target.uid === target.uid && capture.target.generation === target.generation ? capture : null;
  const key = target ? `${target.uid}:${target.generation}` : '';
  const durable = target ? coordinator.getDurableState() : null;
  const consentId = captureForTarget?.consentId ?? null;
  const guestRecordCount = captureForTarget ? transferableGuestRecordCount(captureForTarget.snapshot) : 0;
  const scopedDurable = target && capture && durable && durable.uid === target.uid && durable.generation === target.generation ? durable : null;
  const accountScoped = Boolean(scopedDurable);
  const resumableTransfer = scopedDurable?.guestTransfer;
  const recoverableReceipt = !resumableTransfer ? [...(scopedDurable?.completedTransfers ?? [])].reverse().find((receipt) => receipt.cleanupDigests?.length) ?? null : null;
  const transferId = resumableTransfer?.rootTransferId ?? recoverableReceipt?.rootTransferId ?? consentId;
  const transferAcknowledged = Boolean(transferId && scopedDurable?.completedTransferIds?.includes(transferId));
  const blockedOperationIds = new Set(scopedDurable?.blockedOperationIds ?? []);
  const blockedPending = (scopedDurable?.pending ?? []).filter((operation) => blockedOperationIds.has(operation.operationId));
  const onlyBlockedPending = Boolean(scopedDurable && scopedDurable.pending.every((operation) => blockedOperationIds.has(operation.operationId)));
  const guestEntityKeys = new Set(captureForTarget ? [...captureForTarget.snapshot.tasks.map((value) => `task:${value.id}`), ...captureForTarget.snapshot.todos.map((value) => `todo:${value.id}`), ...captureForTarget.snapshot.reminders.map((value) => `reminder:${value.id}`), ...captureForTarget.snapshot.workspaceEntries.map((value) => `workspace:${value.id}`)] : []);
  const blockedGuestOverlap = blockedPending.some((operation) => guestEntityKeys.has(`${operation.entity}:${operation.entityId}`));
  const guestActionsClear = Boolean(captureForTarget && onlyBlockedPending && !blockedGuestOverlap && !scopedDurable?.conflicts.length);
  const blockedOnlyNonTaskConflict = status.kind === 'conflict' && blockedPending.length > 0 && onlyBlockedPending && blockedPending.every((operation) => operation.entity !== 'task');
  const retainedLocalOnly = blockedPending.flatMap((operation): SyncOperation[] => {
    if (operation.entity === 'task' || operation.kind !== 'upsert' || !scopedDurable?.snapshot) return [];
    const values = operation.entity === 'todo' ? scopedDurable.snapshot.todos : operation.entity === 'reminder' ? scopedDurable.snapshot.reminders : scopedDurable.snapshot.workspaceEntries;
    const payload = values.find((value) => value.id === operation.entityId);
    return payload ? [{ ...operation, payload } as SyncOperation] : [];
  });
  const canCleanup = Boolean(accountScoped && recoverableReceipt && transferAcknowledged && guestActionsClear);
  const canResume = Boolean(resumableTransfer && transferId === resumableTransfer.rootTransferId &&
    resumableTransfer.nextBatch <= resumableTransfer.batches.length && !scopedDurable?.completedTransferIds?.includes(transferId) && guestActionsClear &&
    (status.kind === 'idle' || status.kind === 'paused' || status.kind === 'offline' || blockedOnlyNonTaskConflict) && (action.key !== key || !action.busy));
  const canTransfer = Boolean(accountScoped && captureForTarget && guestRecordCount > 0 && consentId && !transferAcknowledged && guestActionsClear && !scopedDurable?.guestTransfer && !recoverableReceipt &&
    (status.kind === 'idle' || blockedOnlyNonTaskConflict) && (action.key !== key || !action.busy));
  const conflicts = target && durable?.uid === target.uid && durable.generation === target.generation
    ? durable.conflicts.map((conflict) => ({
      local: conflict.operation,
      server: conflict.serverRecord,
      canKeepBoth: conflict.operation.kind !== 'delete',
      resolve: async (strategy: ConflictStrategy): Promise<void> => {
        setAction({ key, busy: 'conflict' });
        try {
          await coordinator.resolveConflict({ operationId: conflict.operation.operationId, strategy, uid: target.uid, generation: target.generation, serverRevision: conflict.serverRecord.revision });
          setAction((current) => current.key === key ? { key, busy: null } : current);
        } catch (error) {
          setAction((current) => current.key === key ? { key, busy: null, error: error instanceof Error ? error.message : 'CONFLICT' } : current);
          throw error;
        }
      },
    }))
    : [];
  // A retained operation with no server record is not an ordinary conflict.
  // Only local task operations can be explicitly copied after history expiry.
  const expiredTasks = scopedDurable
    ? scopedDurable.pending.flatMap((operation) => {
      if (operation.entity !== 'task' || operation.kind !== 'upsert' || !scopedDurable.blockedOperationIds?.includes(operation.operationId)) return [];
      // This mirrors resolveExpiredTask: do not offer a copy after local deletion,
      // and show the current retained task rather than the stale wire payload.
      const currentTask = scopedDurable.snapshot?.tasks.find((task) => task.id === operation.entityId);
      if (!currentTask) return [];
      return [{
        local: { ...operation, payload: currentTask },
        resolve: async (): Promise<void> => {
        if (!target || target.uid !== scopedDurable.uid || target.generation !== scopedDurable.generation) {
          throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
        }
        setAction({ key, busy: 'expired' });
        try {
          await coordinator.resolveExpiredTask({ operationId: operation.operationId, uid: target.uid, generation: target.generation });
          setAction((current) => current.key === key ? { key, busy: null } : current);
        } catch (error) {
          setAction((current) => current.key === key ? { key, busy: null, error: error instanceof Error ? error.message : 'EXPIRED_HISTORY' } : current);
          throw error;
        }
        },
      }];
    })
    : [];
  const transfer = useCallback(async (): Promise<void> => {
    if (!target || !captureForTarget || !durable || durable.uid !== target.uid || durable.generation !== target.generation) {
      throw Object.assign(new Error('ACTOR_MISMATCH'), { code: 'ACTOR_MISMATCH' });
    }
    if (!transferId || (!canTransfer && !canResume && !canCleanup)) {
      throw Object.assign(new Error('TRANSFER_NOT_READY'), { code: 'RESYNC_REQUIRED' });
    }
    setAction({ key, busy: 'transfer' });
    try {
      if (canResume) await coordinator.resumeGuestTransfer(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId });
      else if (!canCleanup) await coordinator.transferGuestSnapshot(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId });
      const completion = await coordinator.getGuestTransferCompletionForCurrent(captureForTarget.snapshot, { uid: target.uid, generation: target.generation, transferId });
      if (!completion) throw Object.assign(new Error('CLEANUP_PENDING'), { code: 'UNAVAILABLE' });
      const residual = await tasks.commitGuestCleanup(completion.acknowledgements, () => {
        const latest = coordinator.getStatus();
        return latest.uid === target.uid && latest.generation === target.generation && latest.kind !== 'bootstrapping';
      });
      await coordinator.acknowledgeGuestCleanup({ uid: target.uid, generation: target.generation, transferId });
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
        ? conflictIsVisible ? { key, busy: null } : { key, busy: null, error: error instanceof Error ? error.message : 'TRANSFER_FAILED' }
        : current);
      throw error;
    }
  }, [canCleanup, canResume, canTransfer, captureForTarget, coordinator, durable, guestCapture, key, target, tasks, transferId]);
  return {
    target: target ? { uid: target.uid, generation: target.generation } : null,
    guestTaskCount: target && captureForTarget ? captureForTarget.snapshot.tasks.length : 0,
    guestRecordCount: target ? guestRecordCount : 0,
    canTransfer,
    canResume,
    canCleanup,
    transfer,
    conflicts,
    expiredTasks,
    retainedLocalOnly,
    busy: action.key === key ? action.busy : null,
    error: action.key === key ? action.error : undefined,
    status,
  };
}
