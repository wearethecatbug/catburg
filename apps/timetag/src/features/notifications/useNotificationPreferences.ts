'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AlertEventKind } from './notification-events';

export const NOTIFICATION_PREFERENCES_STORAGE_KEY = 'timetag-notification-preferences';
export interface NotificationPreferences {
  alerts: Record<AlertEventKind, { visual: boolean; sound: boolean; system: boolean }>;
  focusMode: boolean;
}
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  alerts: {
    'timer-ended': { visual: true, sound: true, system: false },
    'pomodoro-break-ended': { visual: true, sound: true, system: false },
    'reminder-due': { visual: true, sound: true, system: false },
  },
  focusMode: false,
};

function parse(value: string | null): NotificationPreferences {
  if (!value) return DEFAULT_NOTIFICATION_PREFERENCES;
  try {
    const candidate = JSON.parse(value) as Partial<NotificationPreferences>;
    return {
      focusMode: typeof candidate.focusMode === 'boolean' ? candidate.focusMode : false,
      alerts: (Object.keys(DEFAULT_NOTIFICATION_PREFERENCES.alerts) as AlertEventKind[]).reduce((result, kind) => {
        const incoming = candidate.alerts?.[kind];
        result[kind] = {
          visual: typeof incoming?.visual === 'boolean' ? incoming.visual : true,
          sound: typeof incoming?.sound === 'boolean' ? incoming.sound : true,
          system: typeof incoming?.system === 'boolean' ? incoming.system : false,
        };
        return result;
      }, {} as NotificationPreferences['alerts']),
    };
  } catch { return DEFAULT_NOTIFICATION_PREFERENCES; }
}

export function useNotificationPreferences() {
  const [preferences, setPreferences] = useState<NotificationPreferences>(DEFAULT_NOTIFICATION_PREFERENCES);
  useEffect(() => {
    const restore = () => {
      try { setPreferences(parse(window.localStorage.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY))); } catch { setPreferences(DEFAULT_NOTIFICATION_PREFERENCES); }
    };
    restore();
    const onStorage = (event: StorageEvent) => { if (event.storageArea === window.localStorage && (event.key === NOTIFICATION_PREFERENCES_STORAGE_KEY || event.key === null)) restore(); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const update = useCallback((next: NotificationPreferences) => {
    setPreferences(next);
    try { window.localStorage.setItem(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify(next)); } catch { /* current tab remains usable */ }
  }, []);
  return { preferences, update };
}
