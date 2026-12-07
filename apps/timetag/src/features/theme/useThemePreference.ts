'use client';

import { useCallback, useEffect, useState } from 'react';

export const THEME_OPTIONS = [
  { id: 'classic-light', label: 'Classic Light' },
  { id: 'classic-dark', label: 'Classic Dark' },
  { id: 'airy-pink', label: 'Airy Pink' },
  { id: 'night-shift', label: 'Night Shift' },
] as const;

export type ThemeId = (typeof THEME_OPTIONS)[number]['id'];
export type Appearance = ThemeId | 'system';
export type Density = 'comfortable' | 'compact';

export const APPEARANCE_OPTIONS: ReadonlyArray<{ id: Appearance; label: string }> = [
  { id: 'system', label: 'System · Classic' },
  ...THEME_OPTIONS,
];

export const APPEARANCE_STORAGE_KEY = 'timetag-theme';
export const DENSITY_STORAGE_KEY = 'timetag-density';
export const NIGHT_SHIFT_LAMP_STORAGE_KEY = 'timetag-night-shift-lamp';
export const DEFAULT_DURATION_STORAGE_KEY = 'timetag-default-duration-minutes';
export const AUTO_START_NEW_TASKS_STORAGE_KEY = 'timetag-auto-start-new-tasks';

const DEFAULT_APPEARANCE: Appearance = 'classic-light';
const DEFAULT_DENSITY: Density = 'comfortable';
const DEFAULT_DURATION_MIN = 25;
const DEFAULT_AUTO_START_NEW_TASKS = true;
const SAVED_DURATION_MINUTES = [15, 30, 60] as const;

function isThemeId(value: string | null): value is ThemeId {
  return THEME_OPTIONS.some((theme) => theme.id === value);
}

function isAppearance(value: string | null): value is Appearance {
  return value === 'system' || isThemeId(value);
}

function isDensity(value: string | null): value is Density {
  return value === 'comfortable' || value === 'compact';
}

function parseLamp(value: string | null): boolean {
  return value !== 'off';
}

function parseDefaultDuration(value: string | null): number {
  if (value === '15') return 15;
  if (value === '30') return 30;
  if (value === '60') return 60;
  return DEFAULT_DURATION_MIN;
}

function parseAutoStartNewTasks(value: string | null): boolean {
  if (value === 'off') return false;
  return DEFAULT_AUTO_START_NEW_TASKS;
}

function resolveTheme(appearance: Appearance, isSystemDark: boolean): ThemeId {
  if (appearance !== 'system') return appearance;
  return isSystemDark ? 'classic-dark' : 'classic-light';
}

function writePreference(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // The live in-memory preference remains available when browser storage is unavailable.
  }
}

/** Restores planner preferences after the deterministic first render. */
export function useThemePreference() {
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE);
  const [density, setDensity] = useState<Density>(DEFAULT_DENSITY);
  const [nightShiftLampOn, setNightShiftLampOn] = useState(true);
  const [defaultDurationMin, setDefaultDurationMin] = useState(DEFAULT_DURATION_MIN);
  const [autoStartNewTasks, setAutoStartNewTasks] = useState(DEFAULT_AUTO_START_NEW_TASKS);
  const [isSystemDark, setSystemDark] = useState(false);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(media.matches);
    const applyStoredAppearance = (storage: Storage) => {
      const storedAppearance = storage.getItem(APPEARANCE_STORAGE_KEY);
      setAppearance(isAppearance(storedAppearance) ? storedAppearance : DEFAULT_APPEARANCE);
    };
    const applyStoredDensity = (storage: Storage) => {
      const storedDensity = storage.getItem(DENSITY_STORAGE_KEY);
      setDensity(isDensity(storedDensity) ? storedDensity : DEFAULT_DENSITY);
    };
    const applyStoredLamp = (storage: Storage) => {
      setNightShiftLampOn(parseLamp(storage.getItem(NIGHT_SHIFT_LAMP_STORAGE_KEY)));
    };
    const applyStoredDuration = (storage: Storage) => {
      setDefaultDurationMin(parseDefaultDuration(storage.getItem(DEFAULT_DURATION_STORAGE_KEY)));
    };
    const applyStoredAutoStartNewTasks = (storage: Storage) => {
      setAutoStartNewTasks(parseAutoStartNewTasks(storage.getItem(AUTO_START_NEW_TASKS_STORAGE_KEY)));
    };
    const applyStoredPreferences = (storage: Storage) => {
      const storedAppearance = storage.getItem(APPEARANCE_STORAGE_KEY);
      const storedDensity = storage.getItem(DENSITY_STORAGE_KEY);
      const storedLamp = storage.getItem(NIGHT_SHIFT_LAMP_STORAGE_KEY);
      const storedDuration = storage.getItem(DEFAULT_DURATION_STORAGE_KEY);
      const storedAutoStartNewTasks = storage.getItem(AUTO_START_NEW_TASKS_STORAGE_KEY);
      setAppearance(isAppearance(storedAppearance) ? storedAppearance : DEFAULT_APPEARANCE);
      setDensity(isDensity(storedDensity) ? storedDensity : DEFAULT_DENSITY);
      setNightShiftLampOn(parseLamp(storedLamp));
      setDefaultDurationMin(parseDefaultDuration(storedDuration));
      setAutoStartNewTasks(parseAutoStartNewTasks(storedAutoStartNewTasks));
    };

    try {
      applyStoredPreferences(window.localStorage);
    } catch {
      // Deterministic defaults remain usable in restricted browser contexts.
    }

    const updateSystemTheme = () => setSystemDark(media.matches);
    const updateFromPeer = (event: StorageEvent) => {
      try {
        const storage = window.localStorage;
        if (event.storageArea !== storage) return;
        if (event.key === null) {
          applyStoredPreferences(storage);
          return;
        }
        if (event.key === APPEARANCE_STORAGE_KEY) {
          applyStoredAppearance(storage);
        }
        if (event.key === DENSITY_STORAGE_KEY) {
          applyStoredDensity(storage);
        }
        if (event.key === NIGHT_SHIFT_LAMP_STORAGE_KEY) {
          applyStoredLamp(storage);
        }
        if (event.key === DEFAULT_DURATION_STORAGE_KEY) {
          applyStoredDuration(storage);
        }
        if (event.key === AUTO_START_NEW_TASKS_STORAGE_KEY) {
          applyStoredAutoStartNewTasks(storage);
        }
      } catch {
        // The current in-memory preferences remain usable when storage reads fail.
        return;
      }
    };

    media.addEventListener('change', updateSystemTheme);
    window.addEventListener('storage', updateFromPeer);
    return () => {
      media.removeEventListener('change', updateSystemTheme);
      window.removeEventListener('storage', updateFromPeer);
    };
  }, []);

  const selectAppearance = useCallback((nextAppearance: Appearance) => {
    setAppearance(nextAppearance);
    writePreference(APPEARANCE_STORAGE_KEY, nextAppearance);
  }, []);
  const selectDensity = useCallback((nextDensity: Density) => {
    setDensity(nextDensity);
    writePreference(DENSITY_STORAGE_KEY, nextDensity);
  }, []);
  const selectNightShiftLamp = useCallback((enabled: boolean) => {
    setNightShiftLampOn(enabled);
    writePreference(NIGHT_SHIFT_LAMP_STORAGE_KEY, enabled ? 'on' : 'off');
  }, []);
  const selectDefaultDuration = useCallback((minutes: number) => {
    if (!SAVED_DURATION_MINUTES.includes(minutes as (typeof SAVED_DURATION_MINUTES)[number])) return;
    setDefaultDurationMin(minutes);
    writePreference(DEFAULT_DURATION_STORAGE_KEY, String(minutes));
  }, []);
  const selectAutoStartNewTasks = useCallback((enabled: boolean) => {
    setAutoStartNewTasks(enabled);
    writePreference(AUTO_START_NEW_TASKS_STORAGE_KEY, enabled ? 'on' : 'off');
  }, []);

  return {
    appearance,
    density,
    defaultDurationMin,
    autoStartNewTasks,
    nightShiftLampOn,
    theme: resolveTheme(appearance, isSystemDark),
    selectAppearance,
    selectDensity,
    selectDefaultDuration,
    selectAutoStartNewTasks,
    selectNightShiftLamp,
  };
}
