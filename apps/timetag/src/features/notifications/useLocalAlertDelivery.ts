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
type LockManagerLike = { request<T>(name: string, callback: () => Promise<T> | T): Promise<T> };

function readReceipts(key: string, ttl: number, now = Date.now()): Record<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] + ttl > now));
  } catch { return {}; }
}
async function claimReceipt(id: string, foregroundOnly: boolean, key: string, ttl: number): Promise<boolean> {
  if (foregroundOnly && document.visibilityState !== 'visible') return false;
  const lockManager = (navigator as Navigator & { locks?: LockManagerLike }).locks;
  if (!lockManager?.request) return false;
  return lockManager.request(LOCK_NAME, () => {
    const now = Date.now();
    const receipts = readReceipts(key, ttl, now);
    if (receipts[id] !== undefined) return false;
    try {
      window.localStorage.setItem(key, JSON.stringify({ ...receipts, [id]: now }));
      return true;
    } catch { return false; }
  });
}
const claimAlert = (id: string, foregroundOnly: boolean) => claimReceipt(id, foregroundOnly, RECEIPT_KEY, RECEIPT_TTL_MS);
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

function playShortTone(context: AudioContext | null) {
  if (!context) return;
  try {
    if (context.state !== 'running') return;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.045, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.12);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(); oscillator.stop(context.currentTime + 0.12);
  } catch { /* Browser autoplay or audio policy can reject a non-essential alert. */ }
}

export function useLocalAlertDelivery({ tasks, reminders, timerTickAt, timerPhaseBoundaries, preferences, showToast }: {
  tasks: readonly Task[];
  reminders: readonly ReminderRecord[];
  timerTickAt?: string;
  timerPhaseBoundaries: readonly { taskId: string; kind: 'work-ended' | 'break-ended'; at: string }[];
  preferences: NotificationPreferences;
  showToast: (message: string) => void;
}) {
  const previousTasksRef = useRef<readonly Task[] | null>(null);
  const observedTickRef = useRef<string | undefined>(undefined);
  const openedAtRef = useRef(Date.now());
  const audioContextRef = useRef<AudioContext | null>(null);
  const localSchedulesRef = useRef(new Map<string, { source: string; schedule: ReminderSchedule }>());
  const consumedOnceRef = useRef(new Set<string>());
  const hiddenReminderEventsRef = useRef(new Map<string, LocalAlertEvent>());
  const flushDeferredRemindersRef = useRef<() => void>(() => {});
  const focusWorking = tasks.some((task) => task.status === 'active' && task.timerMode === 'pomodoro' && task.timerStatus === 'running' && task.pomodoro?.isBreak === false);
  const reminderVisual = preferences.alerts['reminder-due'].visual;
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
    const soundAllowed = setting.sound && event.soundAllowed && !quietReminder && audioContextRef.current?.state === 'running';
    if (setting.visual) {
      const claim = event.kind === 'reminder-due' ? claimVisualAlert(event.id, true) : claimAlert(event.id, true);
      void claim.then((claimed) => { if (claimed) showToast(event.title); });
    }
    // Audio has its own receipt: a background timely event can sound, while an
    // unavailable context never consumes the only sound claim.
    if (soundAllowed && await claimAlert(`sound:${event.id}`, false)) {
      playShortTone(audioContextRef.current);
    }
    if (!quietReminder && setting.system && 'Notification' in window && Notification.permission === 'granted') {
      if (await claimAlert(`system:${event.id}`, false)) {
        try { new Notification('TimeTag', { body: event.title, tag: event.id, silent: setting.sound && event.soundAllowed }); } catch { /* A browser may reject this channel despite a prior grant. */ }
      }
    }
  }, [focusWorking, preferences, showToast]);

  useEffect(() => {
    const previous = previousTasksRef.current;
    const priorTick = observedTickRef.current;
    previousTasksRef.current = tasks;
    observedTickRef.current = timerTickAt;
    if (previous !== null && timerTickAt !== undefined && timerTickAt !== priorTick) {
      deriveTimerAlertEvents(previous, tasks, timerPhaseBoundaries).filter((event) => {
        const boundary = Date.parse(event.occurredAt ?? '');
        return !Number.isFinite(boundary) || Date.now() - boundary <= RECEIPT_TTL_MS;
      }).forEach((event) => { void deliver(event); });
    }
  }, [deliver, tasks, timerTickAt, timerPhaseBoundaries]);

  useEffect(() => {
    const flushHiddenReminders = () => {
      if (document.visibilityState !== 'visible') return;
      const pending = [...hiddenReminderEventsRef.current.values()];
      hiddenReminderEventsRef.current.clear();
      if (!preferences.alerts['reminder-due'].visual || pending.length === 0) return;
      void Promise.all(pending.map((event) => claimVisualAlert(event.id, true))).then((claims) => {
        const count = claims.filter(Boolean).length;
        if (count > 0) showToast(`Missed ${count} reminder${count === 1 ? '' : 's'}`);
      });
    };
    const discardPeerVisualReceipt = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== VISUAL_RECEIPT_PULSE_KEY || typeof event.newValue !== 'string') return;
      hiddenReminderEventsRef.current.delete(event.newValue);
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
      const staleEvents = dueEvents.filter((event) => Number.isFinite(Date.parse(event.occurredAt ?? '')) && now - Date.parse(event.occurredAt ?? '') > 2_000);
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
        if (reminderVisual && document.visibilityState !== 'visible') hiddenReminderEventsRef.current.set(event.id, event);
        void deliver(event);
      });
      staleEvents.forEach((event) => {
        advance(event);
        if (reminderVisual) hiddenReminderEventsRef.current.set(event.id, event);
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
