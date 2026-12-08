'use client';

import { useCallback, useEffect, useRef } from 'react';
import { nextFutureOccurrence, type ReminderRecord, type ReminderSchedule } from '@/domain/reminder.contract';
import type { Task } from '@/domain/task.types';
import { deriveDueReminderAlertEvents, deriveTimerAlertEvents, getReminderObservation, type LocalAlertEvent } from './notification-events';
import type { NotificationPreferences } from './useNotificationPreferences';

const RECEIPT_KEY = 'timetag-local-alert-receipts';
const VISUAL_RECEIPT_PULSE_KEY = 'timetag-local-alert-visual-receipt-pulse';
const LOCK_NAME = 'timetag-local-alert-delivery';
const RECEIPT_TTL_MS = 2 * 60 * 1000;
const VISUAL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const TIMELY_REMINDER_WINDOW_MS = 75 * 1000;
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };

function readReceipts(key: string, ttl: number, now = Date.now()): Record<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] + ttl > now));
  } catch { return {}; }
}
async function withDeliveryLock<T>(callback: () => Promise<T> | T): Promise<T | false> {
  const lockManager = (navigator as Navigator & { locks?: LockManagerLike }).locks;
  if (!lockManager?.request) return false;
  try { return await lockManager.request(LOCK_NAME, callback); } catch { return false; }
}
async function claimVisualAlert(id: string, foregroundOnly: boolean): Promise<boolean> {
  if (foregroundOnly && document.visibilityState !== 'visible') return false;
  if (!('indexedDB' in window)) return false;
  try {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = window.indexedDB.open('timetag-local-alerts', 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('visual-receipts', { keyPath: 'id' });
        store.createIndex('at', 'at');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('visual receipt database is blocked'));
    });
    const claimed = await new Promise<boolean>((resolve) => {
      const transaction = database.transaction('visual-receipts', 'readwrite');
      const store = transaction.objectStore('visual-receipts');
      const now = Date.now();
      let didClaim = false;
      const get = store.get(id);
      get.onsuccess = () => {
        const existing = get.result as { id: string; at: number } | undefined;
        if (!existing || existing.at + VISUAL_RECEIPT_TTL_MS <= now) {
          const put = store.put({ id, at: now });
          put.onsuccess = () => { didClaim = true; };
          put.onerror = () => transaction.abort();
        }
      };
      get.onerror = () => transaction.abort();
      transaction.oncomplete = () => resolve(didClaim);
      transaction.onabort = () => resolve(false);
      transaction.onerror = () => resolve(false);
    });
    // Cleanup is independent from the claim transaction: cleanup failure never
    // turns an uncommitted claim into a delivered notification.
    try {
      const cleanup = database.transaction('visual-receipts', 'readwrite');
      const cursorRequest = cleanup.objectStore('visual-receipts').index('at').openCursor(IDBKeyRange.upperBound(Date.now() - VISUAL_RECEIPT_TTL_MS));
      cursorRequest.onsuccess = () => { const cursor = cursorRequest.result; if (cursor) { cursor.delete(); cursor.continue(); } };
    } catch { /* Age cleanup is best effort; receipt commit remains authoritative. */ }
    database.close();
    if (claimed) { try { window.localStorage.setItem(VISUAL_RECEIPT_PULSE_KEY, id); } catch { /* Pulse is an optimization, not receipt authority. */ } }
    return claimed;
  } catch { return false; }
}

function playShortTone(context: AudioContext | null): boolean {
  if (!context || context.state !== 'running') return false;
  try {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.045, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.12);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    try { oscillator.stop(context.currentTime + 0.12); } catch { /* A started tone remains an accepted audible delivery. */ }
    return true;
  } catch {
    // Browser autoplay or audio policy can reject a non-essential alert.
    return false;
  }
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

export function useLocalAlertDelivery({ tasks, reminders, timerTickRevision, timerPhaseBoundaries, durationPauseAtByTask, preferences, showToast }: {
  tasks: readonly Task[];
  reminders: readonly ReminderRecord[];
  timerTickRevision?: number;
  timerPhaseBoundaries: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[];
  durationPauseAtByTask: ReadonlyMap<string, string>;
  preferences: NotificationPreferences;
  showToast: (message: string) => void;
}) {
  const previousTasksRef = useRef<readonly Task[] | null>(null);
  const observedTickRef = useRef<number | undefined>(undefined);
  const openedAtRef = useRef(Date.now());
  const audioContextRef = useRef<AudioContext | null>(null);
  const localSchedulesRef = useRef(new Map<string, { source: string; schedule: ReminderSchedule }>());
  const consumedOnceRef = useRef(new Set<string>());
  const hiddenReminderEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const hiddenTimerEventsRef = useRef(new Map<string, QueuedVisualEvent>());
  const flushDeferredRemindersRef = useRef<() => void>(() => {});
  const focusWorking = tasks.some((task) => task.status === 'active' && task.timerMode === 'pomodoro' && task.timerStatus === 'running' && task.pomodoro?.isBreak === false);
  const reminderVisual = preferences.alerts['reminder-due'].visual;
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
  useEffect(() => {
    const unlock = () => {
      const Context = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context || audioContextRef.current) return;
      try {
        const context = new Context();
        audioContextRef.current = context;
        void context.resume();
      } catch { /* Audio remains optional when the browser blocks it. */ }
    };
    window.addEventListener('pointerdown', unlock, { once: true, capture: true });
    window.addEventListener('keydown', unlock, { once: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', unlock, true);
      window.removeEventListener('keydown', unlock, true);
      void audioContextRef.current?.close();
      audioContextRef.current = null;
    };
  }, []);
  const deliver = useCallback(async (event: LocalAlertEvent) => {
    const setting = preferences.alerts[event.kind];
    if (!setting || (!setting.visual && !setting.sound && !setting.system)) return false;
    const quietReminder = preferences.focusMode && event.kind === 'reminder-due' && focusWorking;
    const soundAllowed = setting.sound && event.soundAllowed && !quietReminder;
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
    // Sound and system delivery share one cross-tab transaction. Reserve their
    // receipts before output, so storage failures cannot turn into peer replays.
    await withDeliveryLock(() => {
      const now = Date.now();
      const receipts = readReceipts(RECEIPT_KEY, RECEIPT_TTL_MS, now);
      const soundReceipt = `sound:${event.id}`;
      const systemReceipt = `system:${event.id}`;
      const audibleReceipt = `audible:${event.id}`;
      const pendingSoundReceipt = `pending:${soundReceipt}`;
      const pendingSystemReceipt = `pending:${systemReceipt}`;
      const pendingAudibleReceipt = `pending:${audibleReceipt}`;
      if (receipts[pendingSoundReceipt] !== undefined || receipts[pendingSystemReceipt] !== undefined || receipts[pendingAudibleReceipt] !== undefined) return;
      const shouldPlayTone = soundAllowed && receipts[soundReceipt] === undefined && receipts[audibleReceipt] === undefined;
      const shouldSendSystem = !quietReminder && setting.system && 'Notification' in window && Notification.permission === 'granted' && receipts[systemReceipt] === undefined;
      if (!shouldPlayTone && !shouldSendSystem) return;
      const nextReceipts = {
        ...receipts,
        ...(shouldPlayTone ? { [pendingSoundReceipt]: now } : {}),
        ...(shouldSendSystem ? { [pendingSystemReceipt]: now } : {}),
        [pendingAudibleReceipt]: now,
      };
      try {
        window.localStorage.setItem(RECEIPT_KEY, JSON.stringify(nextReceipts));
      } catch {
        // A durable receipt is required before a non-visual channel may begin.
        return;
      }
      const appTonePlayed = shouldPlayTone && playShortTone(audioContextRef.current);
      let systemDelivered = false;
      if (shouldSendSystem) {
        try {
          const silent = appTonePlayed || receipts[audibleReceipt] !== undefined;
          new Notification('TimeTag', { body: event.title, tag: event.id, silent });
          systemDelivered = true;
        } catch { /* A browser may reject this channel despite a prior grant. */ }
      }
      if (shouldPlayTone) delete nextReceipts[pendingSoundReceipt];
      if (shouldSendSystem) delete nextReceipts[pendingSystemReceipt];
      delete nextReceipts[pendingAudibleReceipt];
      if (appTonePlayed) nextReceipts[soundReceipt] = now;
      if (systemDelivered) nextReceipts[systemReceipt] = now;
      if (appTonePlayed || systemDelivered) nextReceipts[audibleReceipt] = now;
      try { window.localStorage.setItem(RECEIPT_KEY, JSON.stringify(nextReceipts)); } catch { /* Keep the reservation until its normal TTL when cleanup fails. */ }
    });
  }, [focusWorking, preferences, queueTimerVisual, showToast]);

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
        const appSoundAvailable = channels.sound && event.soundAllowed && audioContextRef.current?.state === 'running';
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
  }, [deliver, durationPauseAtByTask, preferences.alerts, queueTimerVisual, tasks, timerTickRevision, timerPhaseBoundaries]);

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
      const pending = [...hiddenReminderEventsRef.current.values(), ...hiddenTimerEventsRef.current.values()]
        .filter(({ event }) => preferences.alerts[event.kind].visual);
      if (pending.length === 0) return;
      void Promise.all(pending.map(async (queued) => {
        return { queued, claimed: await claimQueuedVisual(queued) };
      })).then((results) => {
        if (document.visibilityState !== 'visible') return;
        const presented = results.filter(({ queued, claimed }) => {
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
