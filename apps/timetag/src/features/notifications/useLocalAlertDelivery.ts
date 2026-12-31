'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { type ReminderRecord, type ReminderSchedule, type ScheduledReminderRecord } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import type { TimeTagAudio } from '@/features/audio/useTimeTagAudio';
import { getActivePlannerGenerationStrict, onPlannerStorageChange } from '@/features/data/planner-storage';
import { useSyncCoordinator } from '@/features/sync/provider';
import { deriveDueReminderAlertEvents, deriveTimerAlertEvents, getReminderObservation, isOutstandingReminderSnoozeOccurrence, type LocalAlertEvent } from './notification-events';
import type { NotificationPreferences } from './useNotificationPreferences';
import { getPendingLinkedOccurrence, getRejectedLinkedCreateProof, getSkippedLegacyRenewalOccurrence, getSkippedLinkedCreateOccurrence, TIMELY_REMINDER_WINDOW_MS, type LegacyRenewalTarget, type PendingLinkedCreateOccurrence } from './useRemoteReminderSync';
import { reminderText } from '@/features/language/reminderResources';

const VISUAL_RECEIPT_PULSE_KEY = 'timetag-local-alert-visual-receipt-pulse';
const LEGACY_RECEIPT_KEY = 'timetag-local-alert-receipts';
const RECEIPT_STORE = 'visual-receipts';
const LOCK_NAME = 'timetag-local-alert-delivery';
const RECEIPT_TTL_MS = 2 * 60 * 1000;
const VISUAL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const REMOTE_FALLBACK_CHECKS_MS = [0, 10_000, 40_000, 55_000, 70_000, 74_000] as const;
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };
type RemoteInstallation = { installationId: string; accountId: string };
type FallbackIdentity = {
  taskId?: string;
  schedule: ReminderSchedule;
  pendingCreate?: PendingLinkedCreateOccurrence;
  rejectedCreate?: PendingLinkedCreateOccurrence;
  legacyRenewal?: LegacyRenewalTarget;
};
type DeliveryOptions = {
  deferVisual?: boolean;
  keepLocalSystemForSnooze?: boolean;
  systemOnly?: boolean;
  /** Re-evaluated immediately before a remotely-authorized local notification. */
  systemAllowed?: () => boolean;
  deliveryGeneration?: number;
  plannerGeneration?: string | null | undefined;
};

type VisualReceipt = { id: string; at: number };
type ChannelReceipt = VisualReceipt & { sound: boolean; system: boolean; pending: boolean };
type LegacyReceipts = Record<string, number>;

function readLegacyReceipts(now: number): LegacyReceipts {
  try {
    const stored = JSON.parse(window.localStorage.getItem(LEGACY_RECEIPT_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(stored)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] + RECEIPT_TTL_MS > now));
  } catch {
    return {};
  }
}

function writeLegacyReceipts(receipts: LegacyReceipts): boolean {
  try {
    window.localStorage.setItem(LEGACY_RECEIPT_KEY, JSON.stringify(receipts));
    return true;
  } catch {
    return false;
  }
}

async function withReceiptDatabase<T>(action: (database: IDBDatabase) => Promise<T>): Promise<T | null> {
  if (!('indexedDB' in window)) return null;
  let database: IDBDatabase | undefined;
  try {
    database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = window.indexedDB.open('timetag-local-alerts', 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(RECEIPT_STORE, { keyPath: 'id' });
        store.createIndex('at', 'at');
      };
      request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Alert receipt database is blocked'));
      };
    });
    return await action(database);
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

function updateReceipt<T extends VisualReceipt>(
  database: IDBDatabase,
  id: string,
  update: (existing: T | undefined) => T | null,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(RECEIPT_STORE, 'readwrite');
    const store = transaction.objectStore(RECEIPT_STORE);
    const request = store.get(id);
    let committed: T | null = null;
    request.onsuccess = () => {
      committed = update(request.result as T | undefined);
      if (committed) store.put(committed);
    };
    transaction.oncomplete = () => resolve(committed);
    transaction.onabort = () => reject(transaction.error);
  });
}

function removeExpiredReceipts(database: IDBDatabase, now: number) {
  try {
    const cleanup = database.transaction(RECEIPT_STORE, 'readwrite');
    const request = cleanup.objectStore(RECEIPT_STORE).index('at').openCursor(IDBKeyRange.upperBound(now - VISUAL_RECEIPT_TTL_MS));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
  } catch { /* Age cleanup is best effort; receipt commit remains authoritative. */ }
}
async function withDeliveryLock<T>(callback: () => Promise<T> | T): Promise<T | false> {
  const lockManager = (navigator as Navigator & { locks?: LockManagerLike }).locks;
  if (!lockManager?.request) return false;
  try { return await lockManager.request(LOCK_NAME, callback); } catch { return false; }
}
async function claimVisualAlerts(ids: readonly string[], foregroundOnly: boolean): Promise<ReadonlySet<string>> {
  if (foregroundOnly && document.visibilityState !== 'visible') return new Set();
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Set();
  const now = Date.now();
  const claimed = await withReceiptDatabase(async (database) => {
    const receipts = await new Promise<ReadonlySet<string>>((resolve, reject) => {
      const transaction = database.transaction(RECEIPT_STORE, 'readwrite');
      const store = transaction.objectStore(RECEIPT_STORE);
      const committed = new Set<string>();
      uniqueIds.forEach((id) => {
        const request = store.get(id);
        request.onsuccess = () => {
          const existing = request.result as VisualReceipt | undefined;
          if (existing && existing.at + VISUAL_RECEIPT_TTL_MS > now) return;
          store.put({ id, at: now });
          committed.add(id);
        };
      });
      transaction.oncomplete = () => resolve(committed);
      transaction.onabort = () => reject(transaction.error);
    });
    removeExpiredReceipts(database, now);
    return receipts;
  });
  const receiptIds = claimed ?? new Set<string>();
  if (receiptIds.size > 0) {
    try { receiptIds.forEach((id) => window.localStorage.setItem(VISUAL_RECEIPT_PULSE_KEY, id)); } catch { /* Pulse is an optimization, not receipt authority. */ }
  }
  return receiptIds;
}

async function claimVisualAlert(id: string, foregroundOnly: boolean): Promise<boolean> {
  return (await claimVisualAlerts([id], foregroundOnly)).has(id);
}

interface QueuedVisualEvent {
  event: LocalAlertEvent;
  claimed: boolean;
  claiming?: Promise<boolean>;
}

function occursLater(candidate: LocalAlertEvent, current: LocalAlertEvent): boolean {
  const candidateAt = Date.parse(candidate.occurredAt ?? '');
  const currentAt = Date.parse(current.occurredAt ?? '');
  return Number.isFinite(candidateAt) && Number.isFinite(currentAt) && candidateAt > currentAt;
}

function sameRemoteInstallation(left: RemoteInstallation | null, right: RemoteInstallation): boolean {
  return left?.installationId === right.installationId && left.accountId === right.accountId;
}

function sameFallbackIdentity(left: ScheduledReminderRecord, right: FallbackIdentity): boolean {
  return left.taskId === right.taskId
    && left.schedule.cadence === right.schedule.cadence
    && left.schedule.localDate === right.schedule.localDate
    && left.schedule.localTime === right.schedule.localTime
    && left.schedule.timeZone === right.schedule.timeZone
    && left.schedule.nextOccurrenceAt === right.schedule.nextOccurrenceAt
    && left.schedule.anchorDate === right.schedule.anchorDate
    && left.schedule.missingDatePolicy === right.schedule.missingDatePolicy;
}

function isSnoozedLegacyOccurrence(record: ScheduledReminderRecord, scheduleId: string, occurredAt: string): boolean {
  const snoozed = record.snoozedForOccurrenceId;
  return snoozed === `reminder:${record.id}:${occurredAt}` || snoozed === `${scheduleId}:${occurredAt}`
    || snoozed === `server:${record.id}:${occurredAt}`;
}

export function useLocalAlertDelivery({ tasks, reminders, timerTickRevision, timerPhaseBoundaries, durationPauseAtByTask, preferences, audio, showToast, onReminderFired, remotelyScheduledReminderIds = new Set<string>(), remoteInstallation = null }: {
  tasks: readonly Task[];
  reminders: readonly ReminderRecord[];
  timerTickRevision?: number;
  timerPhaseBoundaries: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[];
  durationPauseAtByTask: ReadonlyMap<string, string>;
  preferences: NotificationPreferences;
  audio: Pick<TimeTagAudio, 'canPlayAlert' | 'prepareAlert'>;
  showToast: (message: string) => void;
  onReminderFired?: (reminderId: string, occurrenceId: string, occurredAt: string, snoozeConsumed: boolean) => void;
  remotelyScheduledReminderIds?: ReadonlySet<string>;
  remoteInstallation?: RemoteInstallation | null;
}) {
  const { i18n } = useTranslation();
  const syncCoordinator = useSyncCoordinator();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const notificationText = reminderText(language).notification;
  const previousTasksRef = useRef<readonly Task[] | null>(null);
  const observedTickRef = useRef<number | undefined>(undefined);
  const openedAtRef = useRef(Date.now());
  const { canPlayAlert, prepareAlert } = audio;
  const localSchedulesRef = useRef(new Map<string, { source: string; schedule: ReminderSchedule }>());
  const consumedOnceRef = useRef(new Set<string>());
  const hiddenReminderEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const hiddenTimerEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const deliveryGenerationRef = useRef(0);
  // This is deliberately an observed generation, not a fresh pointer read at
  // delivery time. A callback created from the preceding snapshot must not
  // adopt a replacement that committed before this tab received activation.
  const observedPlannerGenerationRef = useRef<string | null | undefined>(undefined);
  const flushDeferredRemindersRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const storageFailureNotifiedRef = useRef(false);
  const remindersRef = useRef(reminders);
  const tasksRef = useRef(tasks);
  const remoteInstallationRef = useRef<RemoteInstallation | null>(remoteInstallation);
  const fallbackRequestsRef = useRef(new Set<string>());
  const fallbackTimersRef = useRef(new Set<number>());
  const requestRemoteFallbackRef = useRef<(event: LocalAlertEvent, installation: RemoteInstallation, identity: FallbackIdentity, deliveryGeneration: number, plannerGeneration: string | null | undefined) => void>(() => {});
  const focusWorking = tasks.some((task) => task.status === 'active' && task.timerMode === 'pomodoro' && task.timerStatus === 'running' && task.pomodoro?.isBreak === false);
  const reminderVisual = preferences.alerts['reminder-due'].visual;
  const deliveryPolicy = useRef<{ preferences: NotificationPreferences; focusWorking: boolean } | null>(null);
  useLayoutEffect(() => {
    deliveryPolicy.current = { preferences, focusWorking };
    remindersRef.current = reminders;
    tasksRef.current = tasks;
    return () => { deliveryPolicy.current = null; };
  }, [preferences, focusWorking, reminders, tasks]);
  useEffect(() => {
    remoteInstallationRef.current = remoteInstallation;
  }, [remoteInstallation]);
  useEffect(() => () => {
    fallbackTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    fallbackTimersRef.current.clear();
    fallbackRequestsRef.current.clear();
  }, []);
  useEffect(() => {
    try {
      observedPlannerGenerationRef.current = getActivePlannerGenerationStrict();
    } catch {
      // A denied read is not evidence of the legacy generation. Delivery
      // callbacks stay fail-closed until a later activation is observed.
      observedPlannerGenerationRef.current = undefined;
    }
    return onPlannerStorageChange((change) => {
      if (!change.activated) return;
      observedPlannerGenerationRef.current = change.generation;
      // A complete import may replace this tab's records with occurrences from
      // before activation. Keep durable receipts, but discard only tab-local
      // schedule/hidden-event caches and observe the restored snapshot from now.
      openedAtRef.current = Date.now();
      localSchedulesRef.current.clear();
      hiddenReminderEventsRef.current.clear();
      hiddenTimerEventsRef.current.clear();
      deliveryGenerationRef.current += 1;
    });
  }, []);
  const isCurrentDelivery = useCallback((deliveryGeneration: number, plannerGeneration: string | null | undefined) => {
    if (deliveryGeneration !== deliveryGenerationRef.current || plannerGeneration === undefined) return false;
    try {
      return getActivePlannerGenerationStrict() === plannerGeneration;
    } catch {
      return false;
    }
  }, []);
  const isSupersededLegacyRenewal = useCallback((accountId: string, taskId: string, target: LegacyRenewalTarget) => (
    syncCoordinator.isTaskRevisionSuperseded(accountId, taskId, target.taskRevision)
  ), [syncCoordinator]);
  const getSkippedLegacyOccurrence = useCallback((installation: RemoteInstallation, record: ScheduledReminderRecord, notBefore: number, expected?: LegacyRenewalTarget) => {
    const skipped = getSkippedLegacyRenewalOccurrence(installation.installationId, installation.accountId, record, notBefore, expected);
    if (skipped && record.taskId !== undefined
      && !isSupersededLegacyRenewal(installation.accountId, record.taskId, skipped.target)
      && !isSnoozedLegacyOccurrence(record, skipped.target.scheduleId, skipped.schedule.nextOccurrenceAt)) return skipped;
  }, [isSupersededLegacyRenewal]);
  const queueTimerVisual = useCallback((event: LocalAlertEvent, claimed: boolean) => {
    const key = event.taskId ?? event.id;
    const queued = hiddenTimerEventsRef.current.get(key);
    if (!queued) {
      hiddenTimerEventsRef.current.set(key, { event, claimed });
      return;
    }
    if (queued.event.id === event.id) {
      if (claimed) queued.claimed = true;
      return;
    }
    if (occursLater(event, queued.event)) {
      hiddenTimerEventsRef.current.set(key, { event, claimed });
    }
  }, []);
  const deliverVisual = useCallback((
    event: LocalAlertEvent,
    deliveryGeneration = deliveryGenerationRef.current,
    plannerGeneration = observedPlannerGenerationRef.current,
  ): Promise<void> => {
    const setting = preferences.alerts[event.kind];
    if (!setting?.visual || !isCurrentDelivery(deliveryGeneration, plannerGeneration)) return Promise.resolve();
    return claimVisualAlert(event.id, true).then((claimed) => {
      if (!claimed || !isCurrentDelivery(deliveryGeneration, plannerGeneration)) return;
      if (document.visibilityState === 'visible') {
        showToast(event.title);
        return;
      }
      if (event.kind === 'reminder-due') {
        hiddenReminderEventsRef.current.set(event.id, { event, claimed: true });
      } else {
        queueTimerVisual(event, true);
      }
    }).catch(() => {
      // A visual-receipt failure must not block a later fresh reminder's
      // delivery or its independent sound and system channels.
    });
  }, [isCurrentDelivery, preferences.alerts, queueTimerVisual, showToast]);
  const deliver = useCallback(async (event: LocalAlertEvent, options: DeliveryOptions = {}) => {
    const deliveryGeneration = options.deliveryGeneration ?? deliveryGenerationRef.current;
    const plannerGeneration = options.plannerGeneration ?? observedPlannerGenerationRef.current;
    const deferVisual = options.deferVisual ?? false;
    const keepLocalSystemForSnooze = options.keepLocalSystemForSnooze ?? false;
    const systemOnly = options.systemOnly ?? false;
    const setting = preferences.alerts[event.kind];
    if (!setting || (!setting.visual && !setting.sound && !setting.system)) return false;
    const occurredAt = Date.parse(event.occurredAt ?? '');
    const deliveryWindow = event.kind === 'reminder-due' ? TIMELY_REMINDER_WINDOW_MS : RECEIPT_TTL_MS;
    function channelAllowed(channel: 'sound' | 'system') {
      if (!isCurrentDelivery(deliveryGeneration, plannerGeneration)) return false;
      const current = deliveryPolicy.current;
      if (!current?.preferences.alerts[event.kind][channel]) return false;
      if (current.preferences.focusMode && current.focusWorking && event.kind === 'reminder-due') return false;
      return !Number.isFinite(occurredAt) || Date.now() - occurredAt <= deliveryWindow;
    }
    if (!deferVisual && !systemOnly) void deliverVisual(event);
    const fallbackRecord = event.reminderId === undefined
      ? undefined
      : remindersRef.current.find((candidate): candidate is ScheduledReminderRecord => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
    const canUseRemoteSystem = !systemOnly && !keepLocalSystemForSnooze;
    const confirmedRemote = canUseRemoteSystem && event.reminderId !== undefined && remotelyScheduledReminderIds.has(event.reminderId);
    const advancedCreate = canUseRemoteSystem && remoteInstallation !== null && fallbackRecord !== undefined
      && (fallbackRecord.remote.scheduleId === undefined || occurredAt < Date.parse(fallbackRecord.schedule.nextOccurrenceAt))
      ? getSkippedLinkedCreateOccurrence(remoteInstallation.installationId, remoteInstallation.accountId, fallbackRecord, occurredAt)
      : undefined;
    const skippedCreate = advancedCreate?.schedule.nextOccurrenceAt === event.occurredAt ? advancedCreate : undefined;
    const advancedRenewal = canUseRemoteSystem && remoteInstallation !== null && fallbackRecord !== undefined
      && occurredAt < Date.parse(fallbackRecord.schedule.nextOccurrenceAt)
      ? getSkippedLegacyOccurrence(remoteInstallation, fallbackRecord, occurredAt)
      : undefined;
    const skippedRenewal = advancedRenewal?.schedule.nextOccurrenceAt === event.occurredAt ? advancedRenewal : undefined;
    const pendingOccurrence = canUseRemoteSystem && !confirmedRemote
      && remoteInstallation !== null && fallbackRecord !== undefined && event.occurredAt !== undefined
      ? getPendingLinkedOccurrence(remoteInstallation.installationId, remoteInstallation.accountId, fallbackRecord, event.occurredAt)
      : undefined;
    const rejectedCreate = canUseRemoteSystem && remoteInstallation !== null && fallbackRecord !== undefined
      && event.occurredAt === fallbackRecord.schedule.nextOccurrenceAt
      ? getRejectedLinkedCreateProof(remoteInstallation.installationId, remoteInstallation.accountId, fallbackRecord)
      : undefined;
    const useRemoteSystem = confirmedRemote || pendingOccurrence !== undefined || skippedCreate !== undefined
      || skippedRenewal !== undefined || rejectedCreate !== undefined;
    const remoteSystemCandidate = !systemOnly
      && event.occurredAt !== undefined
      && useRemoteSystem
      && remoteInstallation !== null
      && setting.system
      && channelAllowed('system')
      && 'Notification' in window
      && Notification.permission === 'granted';
    if (remoteSystemCandidate && fallbackRecord) {
      requestRemoteFallbackRef.current(event, remoteInstallation, {
        taskId: fallbackRecord.taskId,
        schedule: { ...(skippedCreate?.schedule ?? skippedRenewal?.schedule ?? fallbackRecord.schedule) },
        pendingCreate: skippedCreate?.proof ?? (pendingOccurrence?.kind === 'create' ? pendingOccurrence : undefined),
        rejectedCreate,
        legacyRenewal: skippedRenewal?.target ?? (pendingOccurrence?.kind === 'legacy-renewal' ? pendingOccurrence.target : undefined),
      }, deliveryGeneration, plannerGeneration);
    }
    const mayPrepareSound = !systemOnly && setting.sound && event.soundAllowed && channelAllowed('sound') && canPlayAlert(event.kind);
    let preparedAlert: ((stillAllowed: () => boolean) => boolean) | null = null;
    if (mayPrepareSound) {
      try { preparedAlert = await prepareAlert(event.kind); } catch { /* System delivery remains available. */ }
    }
    const systemAllowed = () => channelAllowed('system') && (options.systemAllowed?.() ?? true);
    const systemRequested = setting.system
      && systemAllowed()
      && !useRemoteSystem
      && 'Notification' in window
      && Notification.permission === 'granted';
    if (!preparedAlert && !systemRequested) return;
    // Preparing a local MP3 can await IndexedDB and decoding. Keep that work
    // outside the global receipt lock so unrelated notices keep their window.
    await withDeliveryLock(async () => {
      if (!isCurrentDelivery(deliveryGeneration, plannerGeneration)) return 'stale';
      const now = Date.now();
      const soundReceipt = `sound:${event.id}`;
      const systemReceipt = `system:${event.id}`;
      const audibleReceipt = `audible:${event.id}`;
      const pendingSoundReceipt = `pending:${soundReceipt}`;
      const pendingSystemReceipt = `pending:${systemReceipt}`;
      const pendingAudibleReceipt = `pending:${audibleReceipt}`;
      const outcome = await withReceiptDatabase(async (database) => {
        if (!isCurrentDelivery(deliveryGeneration, plannerGeneration)) return 'stale';
        // Read the legacy bridge only after the native receipt store is open,
        // while the shared lock is held, so older renderers have the best
        // chance to publish their receipt before this renderer decides.
        const legacy = readLegacyReceipts(now);
        if (legacy[pendingSoundReceipt] !== undefined || legacy[pendingSystemReceipt] !== undefined || legacy[pendingAudibleReceipt] !== undefined) return 'duplicate';
        const shouldPlayTone = preparedAlert !== null
          && channelAllowed('sound')
          && legacy[soundReceipt] === undefined
          && legacy[audibleReceipt] === undefined;
        const shouldSendSystem = systemRequested && systemAllowed() && legacy[systemReceipt] === undefined;
        if (!shouldPlayTone && !shouldSendSystem) return 'duplicate';
        const id = `channels:${event.id}`;
        let toneReserved = false;
        let systemReserved = false;
        const reservation = await updateReceipt<ChannelReceipt>(database, id, (existing) => {
          const previous = existing && existing.at + RECEIPT_TTL_MS > now ? existing : undefined;
          if (previous?.pending) return null;
          toneReserved = shouldPlayTone && !previous?.sound && !previous?.system;
          systemReserved = shouldSendSystem && !previous?.system;
          if (!toneReserved && !systemReserved) return null;
          return { id, at: now, sound: previous?.sound ?? false, system: previous?.system ?? false, pending: true };
        });
        if (!reservation) return 'duplicate';
        if (!isCurrentDelivery(deliveryGeneration, plannerGeneration)) {
          try {
            await updateReceipt(database, id, () => ({ ...reservation, pending: false }));
          } catch { /* A stale callback must not turn cleanup failure into delivery. */ }
          return 'stale';
        }
        const pendingLegacy = {
          ...legacy,
          ...(toneReserved ? { [pendingSoundReceipt]: now } : {}),
          ...(systemReserved ? { [pendingSystemReceipt]: now } : {}),
          [pendingAudibleReceipt]: now,
        };
        if (!writeLegacyReceipts(pendingLegacy)) {
          try {
            await updateReceipt(database, id, () => ({ ...reservation, pending: false }));
          } catch { /* Keep the pending reservation when it cannot be released safely. */ }
          return 'legacy-write-failed';
        }
        let appTonePlayed = false;
        if (toneReserved && preparedAlert && channelAllowed('sound')) {
          try { appTonePlayed = preparedAlert(() => channelAllowed('sound')); } catch { /* System delivery remains available. */ }
        }
        let systemDelivered = false;
        // The fallback response can be delayed behind IDB work. Recheck the
        // current reminder before creating the browser notification so a
        // snooze, cancellation, or focus change cannot leak the old event.
        if (systemReserved && systemAllowed() && Notification.permission === 'granted') {
          try {
            new Notification('TimeTag', {
              body: event.kind === 'reminder-due' && event.taskId !== undefined ? notificationText.reminderDue : event.title,
              tag: event.id,
              silent: appTonePlayed
                || reservation.sound
                || legacy[audibleReceipt] !== undefined
                || legacy[soundReceipt] !== undefined,
            });
            systemDelivered = true;
          } catch { /* A browser may reject this channel despite a prior grant. */ }
        }
        let finalReceipt: ChannelReceipt | null;
        try {
          finalReceipt = await updateReceipt(database, id, () => ({
            ...reservation,
            sound: reservation.sound || appTonePlayed,
            system: reservation.system || systemDelivered,
            pending: false,
          }));
        } catch {
          return 'finalize-failed';
        }
        removeExpiredReceipts(database, now);
        if (!finalReceipt) return 'finalize-failed';
        if (toneReserved) delete pendingLegacy[pendingSoundReceipt];
        if (systemReserved) delete pendingLegacy[pendingSystemReceipt];
        delete pendingLegacy[pendingAudibleReceipt];
        if (appTonePlayed) pendingLegacy[soundReceipt] = now;
        if (systemDelivered) pendingLegacy[systemReceipt] = now;
        if (appTonePlayed || systemDelivered) pendingLegacy[audibleReceipt] = now;
        writeLegacyReceipts(pendingLegacy);
        return 'delivered';
      });
      if (outcome === null || outcome === 'legacy-write-failed') {
        if (systemRequested && channelAllowed('system') && !storageFailureNotifiedRef.current) {
          storageFailureNotifiedRef.current = true;
          showToast(notificationText.storageUnavailable);
        }
        return;
      }
      if (outcome === 'delivered' || outcome === 'duplicate') storageFailureNotifiedRef.current = false;
    });
  }, [canPlayAlert, deliverVisual, getSkippedLegacyOccurrence, isCurrentDelivery, notificationText.reminderDue, notificationText.storageUnavailable, prepareAlert, preferences, remoteInstallation, remotelyScheduledReminderIds, showToast]);

  const requestRemoteFallback = useCallback((event: LocalAlertEvent, installation: RemoteInstallation, identity: FallbackIdentity, deliveryGeneration: number, plannerGeneration: string | null | undefined) => {
    if (!event.reminderId || !event.occurredAt || fallbackRequestsRef.current.has(event.id)) return;
    const occurredAt = Date.parse(event.occurredAt);
    if (!Number.isFinite(occurredAt) || Date.now() - occurredAt > TIMELY_REMINDER_WINDOW_MS) return;
    fallbackRequestsRef.current.add(event.id);
    const finish = () => { fallbackRequestsRef.current.delete(event.id); };
    const pendingCreate = identity.rejectedCreate ?? identity.pendingCreate;
    const { legacyRenewal } = identity;
    const matchesPendingCreate = (record: ScheduledReminderRecord) =>
      pendingCreate !== undefined
      && record.remote.idempotencyKey === pendingCreate.key
      && (record.remote.state === 'failed' || (record.remote.state === 'pending' && record.remote.pendingOperation === 'create'));
    const getEligibleHandoff = (allowFailedCreate: boolean) => {
      const policy = deliveryPolicy.current;
      const record = remindersRef.current.find((candidate): candidate is ScheduledReminderRecord => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
      const task = record?.taskId === undefined ? undefined : tasksRef.current.find((candidate) => candidate.id === record.taskId);
      if (!policy || !record) return;
      const restoredCreate = pendingCreate !== undefined && record.remote.state === 'active' && event.occurredAt !== undefined
        ? getPendingLinkedOccurrence(installation.installationId, installation.accountId, record, event.occurredAt)
        : undefined;
      const matchedRestoredCreate = restoredCreate?.kind === 'create' && pendingCreate !== undefined
        && restoredCreate.key === pendingCreate.key && restoredCreate.taskId === pendingCreate.taskId
        && restoredCreate.taskRevision === pendingCreate.taskRevision;
      const matchedCreate = matchesPendingCreate(record) || matchedRestoredCreate;
      const advancedCreate = pendingCreate !== undefined && record.remote.state === 'active'
        ? getSkippedLinkedCreateOccurrence(installation.installationId, installation.accountId, record, occurredAt, pendingCreate)
        : undefined;
      // A receipt advancing the same Create changes its cursor without replacing this handoff.
      const matchedSkip = advancedCreate !== undefined && advancedCreate.schedule.nextOccurrenceAt === event.occurredAt;
      const matchesRenewal = () => {
        if (!legacyRenewal || event.occurredAt === undefined || record.taskId === undefined || record.taskId !== identity.taskId
          || isSupersededLegacyRenewal(installation.accountId, record.taskId, legacyRenewal)
          || isSnoozedLegacyOccurrence(record, legacyRenewal.scheduleId, event.occurredAt)) return false;
        const skipped = getSkippedLegacyOccurrence(installation, record, occurredAt, legacyRenewal);
        if (skipped?.schedule.nextOccurrenceAt === event.occurredAt) return true;
        if (!sameFallbackIdentity(record, identity)) return false;
        const pending = getPendingLinkedOccurrence(installation.installationId, installation.accountId, record, event.occurredAt);
        return pending?.kind === 'legacy-renewal' && pending.target.key === legacyRenewal.key
          && pending.target.scheduleId === legacyRenewal.scheduleId && pending.target.previousVersion === legacyRenewal.previousVersion
          && !isSupersededLegacyRenewal(installation.accountId, record.taskId, pending.target);
      };
      const eligible = isCurrentDelivery(deliveryGeneration, plannerGeneration)
        && sameRemoteInstallation(remoteInstallationRef.current, installation)
        && record.enabled
        && !record.deleted
        && !isOutstandingReminderSnoozeOccurrence(record, event.occurredAt)
        && record.snoozedForOccurrenceId !== event.id
        && (legacyRenewal ? matchesRenewal() : sameFallbackIdentity(record, identity) || matchedSkip)
        && (identity.rejectedCreate === undefined
          || getRejectedLinkedCreateProof(installation.installationId, installation.accountId, record) === identity.rejectedCreate)
        && (record.taskId === undefined || task?.status === 'active')
        && record.remote.state !== 'cancelled'
        // A late Create rejection can settle while the exact local grant is in flight.
        && (record.remote.state !== 'failed' || (allowFailedCreate && matchedCreate))
        && record.remote.state !== 'already-delivered'
        && (record.remote.state !== 'pending' || ['create', 'update', 'task-undo-delete', 'task-reopen'].includes(record.remote.pendingOperation ?? ''))
        && (pendingCreate === undefined || record.remote.state !== 'pending' || matchedCreate)
        && (pendingCreate === undefined || record.remote.state !== 'active' || record.remote.scheduleId !== undefined
          || matchedRestoredCreate || matchedSkip)
        && policy.preferences.alerts['reminder-due'].system
        && !(policy.preferences.focusMode && policy.focusWorking)
        && Notification.permission === 'granted'
        && Date.now() - occurredAt <= TIMELY_REMINDER_WINDOW_MS;
      return eligible ? { proof: matchedCreate || matchedSkip ? pendingCreate : undefined } : undefined;
    };
    const scheduleRetry = (index: number) => {
      const nextIndex = REMOTE_FALLBACK_CHECKS_MS.findIndex((checkpoint, checkpointIndex) => checkpointIndex > index && occurredAt + checkpoint > Date.now());
      const target = nextIndex === -1 ? null : occurredAt + REMOTE_FALLBACK_CHECKS_MS[nextIndex];
      const delay = target === null ? -1 : target - Date.now();
      if (delay < 0 || delay > TIMELY_REMINDER_WINDOW_MS) return finish();
      const timer = window.setTimeout(() => {
        fallbackTimersRef.current.delete(timer);
        void check(nextIndex);
      }, delay);
      fallbackTimersRef.current.add(timer);
    };
    const check = async (index: number) => {
      const handoff = getEligibleHandoff(pendingCreate !== undefined);
      if (!handoff) return finish();
      const { proof } = handoff;
      let response: Response;
      try {
        response = await fetch('/api/account/push/reminders/fallback', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-TimeTag-Account': encodeURIComponent(installation.accountId),
            ...(proof === undefined ? {} : {
              'X-TimeTag-Pending-Task': encodeURIComponent(proof.taskId),
              'X-TimeTag-Task-Revision': String(proof.taskRevision),
            }),
          },
          body: JSON.stringify({ installationId: installation.installationId, reminderId: event.reminderId, occurredAt: event.occurredAt }),
        });
      } catch {
        return scheduleRetry(index);
      }
      let result: unknown = null;
      let parsed = true;
      try { result = await response.json(); } catch { parsed = false; }
      const allowed = () => getEligibleHandoff(proof !== undefined) !== undefined;
      if (!allowed()) return finish();
      const state = result && typeof result === 'object' ? (result as { state?: unknown }).state : undefined;
      if (response.ok && state === 'local') {
        void deliver(event, { deferVisual: true, systemOnly: true, systemAllowed: allowed, deliveryGeneration, plannerGeneration });
        return finish();
      }
      if (!parsed
        || state === 'pending'
        || response.status === 408
        || response.status === 429
        || response.status >= 500) {
        return scheduleRetry(index);
      }
      finish();
    };
    void check(0);
  }, [deliver, getSkippedLegacyOccurrence, isCurrentDelivery, isSupersededLegacyRenewal]);
  useEffect(() => {
    requestRemoteFallbackRef.current = requestRemoteFallback;
    return () => { requestRemoteFallbackRef.current = () => {}; };
  }, [requestRemoteFallback]);

  useEffect(() => {
    const previous = previousTasksRef.current;
    const priorTick = observedTickRef.current;
    previousTasksRef.current = tasks;
    observedTickRef.current = timerTickRevision;
    if (previous !== null && timerTickRevision !== undefined && timerTickRevision !== priorTick) {
      const allEvents = deriveTimerAlertEvents(previous, tasks, timerPhaseBoundaries, durationPauseAtByTask, language);
      const selectedPhase = new Map<string, LocalAlertEvent>();
      [...allEvents].reverse().forEach((event) => {
        if (!event.id.startsWith('pomodoro-') || selectedPhase.has(event.taskId ?? '')) return;
        const channels = preferences.alerts[event.kind];
        const appSoundAvailable = channels.sound && event.soundAllowed && canPlayAlert(event.kind);
        const systemAvailable = channels.system && 'Notification' in window && Notification.permission === 'granted';
        if (channels.visual || appSoundAvailable || systemAvailable) selectedPhase.set(event.taskId ?? '', event);
      });
      [...allEvents.filter((event) => !event.id.startsWith('pomodoro-')), ...selectedPhase.values()].filter((event) => {
        const boundary = Date.parse(event.occurredAt ?? '');
        return !Number.isFinite(boundary) || Date.now() - boundary <= RECEIPT_TTL_MS;
      }).forEach((event) => {
        if (document.visibilityState !== 'visible') {
          if (preferences.alerts[event.kind].visual) queueTimerVisual(event, false);
        }
        void deliver(event);
      });
    }
  }, [canPlayAlert, deliver, durationPauseAtByTask, language, preferences.alerts, queueTimerVisual, tasks, timerTickRevision, timerPhaseBoundaries]);

  useEffect(() => {
    const claimQueuedVisual = (queued: QueuedVisualEvent): Promise<boolean> => {
      if (queued.claimed) return Promise.resolve(true);
      if (queued.claiming) return queued.claiming;
      const claim = claimVisualAlert(queued.event.id, true).then((claimed) => {
        if (claimed) queued.claimed = true;
        return queued.claimed;
      }).finally(() => {
        queued.claiming = undefined;
      });
      queued.claiming = claim;
      return claim;
    };
    const flushHiddenReminders = (): Promise<void> => {
      if (document.visibilityState !== 'visible') return Promise.resolve();
      const deliveryGeneration = deliveryGenerationRef.current;
      const plannerGeneration = observedPlannerGenerationRef.current;
      if (!isCurrentDelivery(deliveryGeneration, plannerGeneration)) return Promise.resolve();
      const reminderPending = [...hiddenReminderEventsRef.current.values()]
        .filter(({ event }) => preferences.alerts[event.kind].visual);
      const timerPending = [...hiddenTimerEventsRef.current.values()]
        .filter(({ event }) => preferences.alerts[event.kind].visual);
      if (reminderPending.length === 0 && timerPending.length === 0) return Promise.resolve();
      const claimReminders = async () => {
        const needingBatch = reminderPending.filter((queued) => !queued.claimed && !queued.claiming);
        if (needingBatch.length > 0) {
          const batch = claimVisualAlerts(needingBatch.map(({ event }) => event.id), true);
          needingBatch.forEach((queued) => {
            const claim = batch.then((claimedIds) => {
              const claimed = claimedIds.has(queued.event.id);
              if (claimed) queued.claimed = true;
              return claimed;
            }).finally(() => {
              if (queued.claiming === claim) queued.claiming = undefined;
            });
            queued.claiming = claim;
          });
        }
        return Promise.all(reminderPending.map(async (queued) => ({
          queued,
          claimed: queued.claimed || (queued.claiming ? await queued.claiming : false),
        })));
      };
      return Promise.all([
        claimReminders(),
        Promise.all(timerPending.map(async (queued) => ({ queued, claimed: await claimQueuedVisual(queued) }))),
      ]).then(([reminderResults, timerResults]) => {
        if (document.visibilityState !== 'visible' || !isCurrentDelivery(deliveryGeneration, plannerGeneration)) return;
        const presented = [...reminderResults, ...timerResults].filter(({ queued, claimed }) => {
          const { event } = queued;
          const queue = event.kind === 'reminder-due' ? hiddenReminderEventsRef.current : hiddenTimerEventsRef.current;
          const key = event.kind === 'reminder-due' ? event.id : event.taskId ?? event.id;
          if (queue.get(key) !== queued) return false;
          queue.delete(key);
          return claimed;
        });
        const claimedTimers = presented.filter(({ queued }) => queued.event.kind !== 'reminder-due');
        const missedReminders = presented.filter(({ queued }) => queued.event.kind === 'reminder-due').length;
        claimedTimers.forEach(({ queued }) => showToast(queued.event.title));
        if (missedReminders > 0) showToast(notificationText.missedReminders(missedReminders));
      }).catch(() => {
        // Keep queued events available for a later visibility transition. The
        // serialized successor visual dispatch must still be allowed to run.
      });
    };
    const discardPeerVisualReceipt = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== VISUAL_RECEIPT_PULSE_KEY || typeof event.newValue !== 'string') return;
      hiddenReminderEventsRef.current.delete(event.newValue);
      hiddenTimerEventsRef.current.forEach((queued, key) => { if (queued.event.id === event.newValue) hiddenTimerEventsRef.current.delete(key); });
    };
    flushDeferredRemindersRef.current = flushHiddenReminders;
    document.addEventListener('visibilitychange', flushHiddenReminders);
    window.addEventListener('storage', discardPeerVisualReceipt);
    return () => {
      document.removeEventListener('visibilitychange', flushHiddenReminders);
      window.removeEventListener('storage', discardPeerVisualReceipt);
      flushDeferredRemindersRef.current = () => Promise.resolve();
    };
  }, [isCurrentDelivery, notificationText, preferences.alerts, showToast]);

  useEffect(() => {
    const checkReminders = () => {
      const now = Date.now();
      const openedAtIso = new Date(openedAtRef.current).toISOString();
      const effective = reminders.flatMap((record) => {
        if (record.kind !== 'scheduled') return [];
        const source = JSON.stringify({ id: record.id, schedule: record.schedule, enabled: record.enabled, deleted: record.deleted, snoozedUntil: record.snoozedUntil, lastFiredOccurrenceId: record.lastFiredOccurrenceId, lastFiredAt: record.lastFiredAt, snoozedForOccurrenceId: record.snoozedForOccurrenceId, snoozeConsumedOccurrenceId: record.snoozeConsumedOccurrenceId, taskId: record.taskId, state: record.remote.state, operation: record.remote.pendingOperation, issuedAt: record.remote.issuedAt });
        if (record.schedule.cadence === 'once' && consumedOnceRef.current.has(source)) return [];
        if (record.remote.state === 'failed') {
          const occurredAt = record.schedule.nextOccurrenceAt;
          if (remoteInstallation === null || record.snoozedForOccurrenceId === `reminder:${record.id}:${occurredAt}`
            || isOutstandingReminderSnoozeOccurrence(record, occurredAt)
            || !getRejectedLinkedCreateProof(remoteInstallation.installationId, remoteInstallation.accountId, record)) return [];
          // Only the rejected send's exact occurrence is observable. Keep the
          // canonical failure and its delivery proof for fallback arbitration.
          const observable: ScheduledReminderRecord = { ...record, remote: { ...record.remote, state: 'active' } };
          const observation = getReminderObservation(observable, tasks, openedAtIso);
          return observation?.schedule.nextOccurrenceAt === occurredAt ? [observable] : [];
        }
        const known = localSchedulesRef.current.get(record.id);
        if (known?.source === source) return [{ ...record, schedule: known.schedule }];
        // An acknowledgement can advance the remote cursor before the next browser tick.
        // Observe the skipped occurrence through the usual due-time and firing receipt checks.
        const skippedCreate = remoteInstallation === null ? undefined
          : getSkippedLinkedCreateOccurrence(remoteInstallation.installationId, remoteInstallation.accountId, record, now - TIMELY_REMINDER_WINDOW_MS);
        const skipped = skippedCreate ?? (remoteInstallation === null ? undefined
          : getSkippedLegacyOccurrence(remoteInstallation, record, now - TIMELY_REMINDER_WINDOW_MS));
        const observedRecord = skipped
          ? { ...record, schedule: skipped.schedule }
          : record;
        const observation = getReminderObservation(observedRecord, tasks, openedAtIso);
        if (!observation) return [];
        localSchedulesRef.current.set(record.id, { source, schedule: observation.schedule });
        return [{ ...record, schedule: observation.schedule }];
      });
      const dueEvents = deriveDueReminderAlertEvents(effective, tasks, now, language);
      const staleEvents = dueEvents.filter((event) => Number.isFinite(Date.parse(event.occurredAt ?? '')) && now - Date.parse(event.occurredAt ?? '') > TIMELY_REMINDER_WINDOW_MS);
      const freshEvents = dueEvents.filter((event) => !staleEvents.includes(event));
      const advance = (event: LocalAlertEvent, stale = false): LocalAlertEvent | null => {
        const record = effective.find((candidate) => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
        const canonical = reminders.find((candidate) => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
        if (record?.kind !== 'scheduled' || canonical?.kind !== 'scheduled') return null;
        const source = JSON.stringify({ id: canonical.id, schedule: canonical.schedule, enabled: canonical.enabled, deleted: canonical.deleted, snoozedUntil: canonical.snoozedUntil, lastFiredOccurrenceId: canonical.lastFiredOccurrenceId, lastFiredAt: canonical.lastFiredAt, snoozedForOccurrenceId: canonical.snoozedForOccurrenceId, snoozeConsumedOccurrenceId: canonical.snoozeConsumedOccurrenceId, taskId: canonical.taskId, state: canonical.remote.state, operation: canonical.remote.pendingOperation, issuedAt: canonical.remote.issuedAt });
        // The domain chooser orders recurring occurrences and one outstanding
        // snooze together. A stale event advances from the newer of its own
        // instant and the timely window, preserving the stale receipt while
        // still exposing a fresh snooze that follows it.
        const occurredAt = Date.parse(event.occurredAt ?? '');
        const cursor = stale && Number.isFinite(occurredAt)
          ? Math.max(occurredAt + 1, now - TIMELY_REMINDER_WINDOW_MS)
          : now + 1;
        const next = getReminderObservation(canonical, tasks, new Date(cursor).toISOString())?.schedule;
        if (next) localSchedulesRef.current.set(record.id, { source, schedule: next });
        else localSchedulesRef.current.delete(record.id);
        if (!next && record.schedule.cadence === 'once') consumedOnceRef.current.add(source);
        if (!next || !stale) return null;
        const [followUp] = deriveDueReminderAlertEvents([{ ...canonical, schedule: next }], tasks, now, language);
        const followUpAt = Date.parse(followUp?.occurredAt ?? '');
        return followUp && Number.isFinite(followUpAt) && now - followUpAt <= TIMELY_REMINDER_WINDOW_MS ? followUp : null;
      };
      const deliverFresh = (event: LocalAlertEvent, deferVisual = false) => {
        const canonical = event.reminderId === undefined
          ? undefined
          : reminders.find((candidate): candidate is import('@/domain/reminder.contract').ScheduledReminderRecord => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
        const keepLocalSystemForSnooze = canonical !== undefined
          && isOutstandingReminderSnoozeOccurrence(canonical, event.occurredAt);
        advance(event);
        if (event.reminderId && event.occurredAt) {
          onReminderFired?.(event.reminderId, event.id, event.occurredAt, canonical?.snoozedUntil === event.occurredAt);
        }
        if (reminderVisual && document.visibilityState !== 'visible') hiddenReminderEventsRef.current.set(event.id, { event, claimed: false });
        void deliver(event, { deferVisual, keepLocalSystemForSnooze });
      };
      freshEvents.forEach((event) => deliverFresh(event));
      const recoveredFreshEvents = staleEvents.flatMap((event) => {
        const followUp = advance(event, true);
        if (reminderVisual) hiddenReminderEventsRef.current.set(event.id, { event, claimed: false });
        return followUp ? [followUp] : [];
      });
      // Sound, system notifications and the durable reminder receipt are
      // independent from visuals, so they can happen immediately. The visual
      // successor waits for the stale-summary promise: ToastContainer retains
      // the latest non-actionable toast, and completion order is otherwise not
      // guaranteed by merely starting both claims in source order.
      recoveredFreshEvents.forEach((event) => deliverFresh(event, true));
      const recoveredVisualGeneration = deliveryGenerationRef.current;
      const recoveredVisualPlannerGeneration = observedPlannerGenerationRef.current;
      const deliverRecoveredVisuals = () => {
        if (!isCurrentDelivery(recoveredVisualGeneration, recoveredVisualPlannerGeneration)) return;
        recoveredFreshEvents.forEach((event) => {
          // The tab may have moved to the background while the stale summary
          // claimed its receipts. Queue first so a failed background claim can
          // be retried on the next foreground transition.
          if (document.visibilityState !== 'visible') {
            hiddenReminderEventsRef.current.set(event.id, { event, claimed: false });
          }
          void deliverVisual(event, recoveredVisualGeneration, recoveredVisualPlannerGeneration);
        });
      };
      if (staleEvents.length > 0 && reminderVisual && document.visibilityState === 'visible') {
        void flushDeferredRemindersRef.current().catch(() => {
          // Flush owns its queue cleanup; a failed stale summary must not hide
          // the timely successor's visual alert.
        }).then(deliverRecoveredVisuals);
      } else {
        deliverRecoveredVisuals();
      }
      // Stale events intentionally have no individual sound or system dispatch.
    };
    checkReminders();
    const timer = window.setInterval(checkReminders, 1_000);
    return () => window.clearInterval(timer);
  }, [deliver, deliverVisual, getSkippedLegacyOccurrence, isCurrentDelivery, language, onReminderFired, reminderVisual, reminders, remoteInstallation, showToast, tasks]);
}
