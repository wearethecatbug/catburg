'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { nextFutureOccurrence, type ReminderRecord, type ReminderSchedule } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import type { TimeTagAudio } from '@/features/audio/useTimeTagAudio';
import { deriveDueReminderAlertEvents, deriveTimerAlertEvents, getReminderObservation, type LocalAlertEvent } from './notification-events';
import type { NotificationPreferences } from './useNotificationPreferences';

const VISUAL_RECEIPT_PULSE_KEY = 'timetag-local-alert-visual-receipt-pulse';
const RECEIPT_STORE = 'visual-receipts';
const LOCK_NAME = 'timetag-local-alert-delivery';
const RECEIPT_TTL_MS = 2 * 60 * 1000;
const VISUAL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const TIMELY_REMINDER_WINDOW_MS = 75 * 1000;
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };

type VisualReceipt = { id: string; at: number };
type ChannelReceipt = VisualReceipt & { sound: boolean; system: boolean; pending: boolean };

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

export function useLocalAlertDelivery({ tasks, reminders, timerTickRevision, timerPhaseBoundaries, durationPauseAtByTask, preferences, audio, showToast }: {
  tasks: readonly Task[];
  reminders: readonly ReminderRecord[];
  timerTickRevision?: number;
  timerPhaseBoundaries: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[];
  durationPauseAtByTask: ReadonlyMap<string, string>;
  preferences: NotificationPreferences;
  audio: Pick<TimeTagAudio, 'canPlayAlert' | 'playAlert'>;
  showToast: (message: string) => void;
}) {
  const previousTasksRef = useRef<readonly Task[] | null>(null);
  const observedTickRef = useRef<number | undefined>(undefined);
  const openedAtRef = useRef(Date.now());
  const { canPlayAlert, playAlert } = audio;
  const localSchedulesRef = useRef(new Map<string, { source: string; schedule: ReminderSchedule }>());
  const consumedOnceRef = useRef(new Set<string>());
  const hiddenReminderEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const hiddenTimerEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const flushDeferredRemindersRef = useRef<() => void>(() => {});
  const focusWorking = tasks.some((task) => task.status === 'active' && task.timerMode === 'pomodoro' && task.timerStatus === 'running' && task.pomodoro?.isBreak === false);
  const reminderVisual = preferences.alerts['reminder-due'].visual;
  const deliveryPolicy = useRef<{ preferences: NotificationPreferences; focusWorking: boolean } | null>(null);
  useLayoutEffect(() => {
    deliveryPolicy.current = { preferences, focusWorking };
    return () => { deliveryPolicy.current = null; };
  }, [preferences, focusWorking]);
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
  const deliver = useCallback(async (event: LocalAlertEvent) => {
    const setting = preferences.alerts[event.kind];
    if (!setting || (!setting.visual && !setting.sound && !setting.system)) return false;
    const occurredAt = Date.parse(event.occurredAt ?? '');
    const deliveryWindow = event.kind === 'reminder-due' ? TIMELY_REMINDER_WINDOW_MS : RECEIPT_TTL_MS;
    function channelAllowed(channel: 'sound' | 'system') {
      const current = deliveryPolicy.current;
      if (!current?.preferences.alerts[event.kind][channel]) return false;
      if (current.preferences.focusMode && current.focusWorking && event.kind === 'reminder-due') return false;
      return !Number.isFinite(occurredAt) || Date.now() - occurredAt <= deliveryWindow;
    }
    if (setting.visual) {
      void claimVisualAlert(event.id, true).then((claimed) => {
        if (!claimed) return;
        if (document.visibilityState === 'visible') {
          showToast(event.title);
          return;
        }
        if (event.kind === 'reminder-due') {
          hiddenReminderEventsRef.current.set(event.id, { event, claimed: true });
        } else {
          queueTimerVisual(event, true);
        }
      });
    }
    if (!setting.sound && !setting.system) return;
    // A renderer's localStorage view can lag behind another tab even after a
    // Web Lock is handed off. Commit claims in the shared receipt database.
    await withDeliveryLock(() => withReceiptDatabase(async (database) => {
      const now = Date.now();
      const id = `channels:${event.id}`;
      let shouldPlayTone = false;
      let shouldSendSystem = false;
      const reservation = await updateReceipt<ChannelReceipt>(database, id, (existing) => {
        const previous = existing && existing.at + RECEIPT_TTL_MS > now ? existing : undefined;
        if (previous?.pending) return null;
        shouldPlayTone = setting.sound && event.soundAllowed && channelAllowed('sound') && canPlayAlert(event.kind) && !previous?.sound && !previous?.system;
        shouldSendSystem = setting.system && channelAllowed('system') && 'Notification' in window && Notification.permission === 'granted' && !previous?.system;
        if (!shouldPlayTone && !shouldSendSystem) return null;
        return { id, at: now, sound: previous?.sound ?? false, system: previous?.system ?? false, pending: true };
      });
      if (!reservation) return;
      let appTonePlayed = false;
      if (shouldPlayTone) {
        try { appTonePlayed = await playAlert(event.kind, () => channelAllowed('sound')); } catch { /* Keep the other delivery channels available. */ }
      }
      let systemDelivered = false;
      if (shouldSendSystem && channelAllowed('system') && Notification.permission === 'granted') {
        try {
          const silent = appTonePlayed || reservation.sound;
          new Notification('TimeTag', { body: event.title, tag: event.id, silent });
          systemDelivered = true;
        } catch { /* A browser may reject this channel despite a prior grant. */ }
      }
      await updateReceipt(database, id, () => ({
        ...reservation,
        sound: reservation.sound || appTonePlayed,
        system: reservation.system || systemDelivered,
        pending: false,
      }));
      removeExpiredReceipts(database, now);
    }));
  }, [canPlayAlert, playAlert, preferences, queueTimerVisual, showToast]);

  useEffect(() => {
    const previous = previousTasksRef.current;
    const priorTick = observedTickRef.current;
    previousTasksRef.current = tasks;
    observedTickRef.current = timerTickRevision;
    if (previous !== null && timerTickRevision !== undefined && timerTickRevision !== priorTick) {
      const allEvents = deriveTimerAlertEvents(previous, tasks, timerPhaseBoundaries, durationPauseAtByTask);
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
  }, [canPlayAlert, deliver, durationPauseAtByTask, preferences.alerts, queueTimerVisual, tasks, timerTickRevision, timerPhaseBoundaries]);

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
    const flushHiddenReminders = () => {
      if (document.visibilityState !== 'visible') return;
      const reminderPending = [...hiddenReminderEventsRef.current.values()]
        .filter(({ event }) => preferences.alerts[event.kind].visual);
      const timerPending = [...hiddenTimerEventsRef.current.values()]
        .filter(({ event }) => preferences.alerts[event.kind].visual);
      if (reminderPending.length === 0 && timerPending.length === 0) return;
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
      void Promise.all([
        claimReminders(),
        Promise.all(timerPending.map(async (queued) => ({ queued, claimed: await claimQueuedVisual(queued) }))),
      ]).then(([reminderResults, timerResults]) => {
        if (document.visibilityState !== 'visible') return;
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
        if (missedReminders > 0) showToast(`Missed ${missedReminders} reminder${missedReminders === 1 ? '' : 's'}`);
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
      flushDeferredRemindersRef.current = () => {};
    };
  }, [preferences.alerts, showToast]);

  useEffect(() => {
    const checkReminders = () => {
      const now = Date.now();
      const openedAtIso = new Date(openedAtRef.current).toISOString();
      const effective = reminders.flatMap((record) => {
        if (record.kind !== 'scheduled') return [];
        const source = JSON.stringify({ id: record.id, schedule: record.schedule, enabled: record.enabled, taskId: record.taskId, state: record.remote.state, operation: record.remote.pendingOperation, issuedAt: record.remote.issuedAt });
        if (record.schedule.cadence === 'once' && consumedOnceRef.current.has(source)) return [];
        const known = localSchedulesRef.current.get(record.id);
        if (known?.source === source) return [{ ...record, schedule: known.schedule }];
        const observation = getReminderObservation(record, tasks, openedAtIso);
        if (!observation) return [];
        localSchedulesRef.current.set(record.id, { source, schedule: observation.schedule });
        return [{ ...record, schedule: observation.schedule }];
      });
      const dueEvents = deriveDueReminderAlertEvents(effective, tasks, now);
      const staleEvents = dueEvents.filter((event) => Number.isFinite(Date.parse(event.occurredAt ?? '')) && now - Date.parse(event.occurredAt ?? '') > TIMELY_REMINDER_WINDOW_MS);
      const freshEvents = dueEvents.filter((event) => !staleEvents.includes(event));
      const advance = (event: LocalAlertEvent) => {
        const record = effective.find((candidate) => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
        const canonical = reminders.find((candidate) => candidate.kind === 'scheduled' && candidate.id === event.reminderId);
        if (record?.kind !== 'scheduled' || canonical?.kind !== 'scheduled') return;
        const source = JSON.stringify({ id: canonical.id, schedule: canonical.schedule, enabled: canonical.enabled, taskId: canonical.taskId, state: canonical.remote.state, operation: canonical.remote.pendingOperation, issuedAt: canonical.remote.issuedAt });
        if (record.schedule.cadence === 'once') { consumedOnceRef.current.add(source); return; }
        const next = nextFutureOccurrence(record.schedule, new Date(now + 1).toISOString());
        if (next) localSchedulesRef.current.set(record.id, { source, schedule: next });
      };
      freshEvents.forEach((event) => {
        advance(event);
        if (reminderVisual && document.visibilityState !== 'visible') hiddenReminderEventsRef.current.set(event.id, { event, claimed: false });
        void deliver(event);
      });
      staleEvents.forEach((event) => {
        advance(event);
        if (reminderVisual) hiddenReminderEventsRef.current.set(event.id, { event, claimed: false });
      });
      if (staleEvents.length > 0 && reminderVisual && document.visibilityState === 'visible') {
        flushDeferredRemindersRef.current();
      }
      // Stale events intentionally have no individual sound or system dispatch.
    };
    checkReminders();
    const timer = window.setInterval(checkReminders, 1_000);
    return () => window.clearInterval(timer);
  }, [deliver, reminderVisual, reminders, showToast, tasks]);
}
