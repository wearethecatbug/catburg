'use client';

import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_TIMER_PRESET_SETTINGS, DURATION_PRESETS, normalizeTimerPresetSettings, type TimerPresetSettings } from '@/domain/timer.presets';

export const THEME_OPTIONS = [
  { id: 'classic-light', label: 'Classic Light' },
  { id: 'classic-dark', label: 'Classic Dark' },
  { id: 'airy-pink', label: 'Airy Pink' },
  { id: 'night-shift', label: 'Night Shift' },
] as const;

export type ThemeId = (typeof THEME_OPTIONS)[number]['id'];
export type Appearance = ThemeId | 'system';
export type Density = 'comfortable' | 'compact';
export type Animations = 'on' | 'off';

export interface TimerModePreferences {
  durationAllowOverdue: boolean;
  deadlineAllowOverdue: boolean;
  pomodoro: {
    cycles: number;
    workDurationMin: number;
    shortBreakMin: number;
    longBreakMin: number;
    autoStartBreakAfterFocus: boolean;
    autoStartFocusAfterBreak: boolean;
  };
}

export const APPEARANCE_OPTIONS: ReadonlyArray<{ id: Appearance; label: string }> = [
  { id: 'system', label: 'System · Classic' },
  ...THEME_OPTIONS,
];

export const APPEARANCE_STORAGE_KEY = 'timetag-theme';
export const DENSITY_STORAGE_KEY = 'timetag-density';
export const NIGHT_SHIFT_LAMP_STORAGE_KEY = 'timetag-night-shift-lamp';
export const ANIMATIONS_STORAGE_KEY = 'timetag-animations';
export const DEFAULT_DURATION_STORAGE_KEY = 'timetag-default-duration-minutes';
export const AUTO_START_NEW_TASKS_STORAGE_KEY = 'timetag-auto-start-new-tasks';
export const TIMER_MODE_PREFERENCES_STORAGE_KEY = 'timetag-timer-mode-preferences';
export const TIMER_PRESET_SETTINGS_STORAGE_KEY = 'timetag-timer-preset-settings';

const DEFAULT_APPEARANCE: Appearance = 'classic-light';
const DEFAULT_DENSITY: Density = 'comfortable';
const DEFAULT_ANIMATIONS: Animations = 'on';
const DEFAULT_DURATION_MIN = 25;
const DEFAULT_AUTO_START_NEW_TASKS = true;
const SAVED_DURATION_MINUTES = DURATION_PRESETS.map((preset) => preset.minutes);
const DEFAULT_TIMER_MODE_PREFERENCES: TimerModePreferences = {
  durationAllowOverdue: false,
  deadlineAllowOverdue: true,
  pomodoro: {
    cycles: 4,
    workDurationMin: 25,
    shortBreakMin: 5,
    longBreakMin: 15,
    autoStartBreakAfterFocus: true,
    autoStartFocusAfterBreak: true,
  },
};

function isThemeId(value: string | null): value is ThemeId {
  return THEME_OPTIONS.some((theme) => theme.id === value);
}

function isAppearance(value: string | null): value is Appearance {
  return value === 'system' || isThemeId(value);
}

function isDensity(value: string | null): value is Density {
  return value === 'comfortable' || value === 'compact';
}

function parseAnimations(value: string | null): Animations {
  return value === 'off' ? 'off' : DEFAULT_ANIMATIONS;
}

function parseLamp(value: string | null): boolean {
  return value !== 'off';
}

function parseDefaultDuration(value: string | null): number {
  return SAVED_DURATION_MINUTES.find((minutes) => value === String(minutes)) ?? DEFAULT_DURATION_MIN;
}

function parseAutoStartNewTasks(value: string | null): boolean {
  if (value === 'off') return false;
  return DEFAULT_AUTO_START_NEW_TASKS;
}

function isIntegerWithin(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function parseTimerModePreferences(value: string | null): TimerModePreferences {
  if (value === null) return DEFAULT_TIMER_MODE_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_TIMER_MODE_PREFERENCES;
    const preferences = parsed as Partial<TimerModePreferences>;
    const pomodoro = preferences.pomodoro;
    if (
      typeof preferences.durationAllowOverdue !== 'boolean' ||
      typeof preferences.deadlineAllowOverdue !== 'boolean' ||
      typeof pomodoro !== 'object' ||
      pomodoro === null ||
      !isIntegerWithin(pomodoro.cycles, 1, 10) ||
      !isIntegerWithin(pomodoro.workDurationMin, 1, 60) ||
      !isIntegerWithin(pomodoro.shortBreakMin, 1, 30) ||
      !isIntegerWithin(pomodoro.longBreakMin, 1, 60) ||
      typeof pomodoro.autoStartBreakAfterFocus !== 'boolean' ||
      typeof pomodoro.autoStartFocusAfterBreak !== 'boolean'
    ) return DEFAULT_TIMER_MODE_PREFERENCES;

    return {
      durationAllowOverdue: preferences.durationAllowOverdue,
      deadlineAllowOverdue: preferences.deadlineAllowOverdue,
      pomodoro: {
        cycles: pomodoro.cycles,
        workDurationMin: pomodoro.workDurationMin,
        shortBreakMin: pomodoro.shortBreakMin,
        longBreakMin: pomodoro.longBreakMin,
        autoStartBreakAfterFocus: pomodoro.autoStartBreakAfterFocus,
        autoStartFocusAfterBreak: pomodoro.autoStartFocusAfterBreak,
      },
    };
  } catch {
    return DEFAULT_TIMER_MODE_PREFERENCES;
  }
}

function parseTimerPresetSettings(value: string | null, durationMinutes: number): TimerPresetSettings {
  if (value === null) return normalizeTimerPresetSettings(DEFAULT_TIMER_PRESET_SETTINGS, durationMinutes);
  try { return normalizeTimerPresetSettings(JSON.parse(value) as unknown, durationMinutes); } catch { return normalizeTimerPresetSettings(DEFAULT_TIMER_PRESET_SETTINGS, durationMinutes); }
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
  const [animations, setAnimations] = useState<Animations>(DEFAULT_ANIMATIONS);
  const [nightShiftLampOn, setNightShiftLampOn] = useState(true);
  const [defaultDurationMin, setDefaultDurationMin] = useState(DEFAULT_DURATION_MIN);
  const [autoStartNewTasks, setAutoStartNewTasks] = useState(DEFAULT_AUTO_START_NEW_TASKS);
  const [timerModePreferences, setTimerModePreferences] = useState<TimerModePreferences>(DEFAULT_TIMER_MODE_PREFERENCES);
  const [timerPresetSettings, setTimerPresetSettings] = useState<TimerPresetSettings>(DEFAULT_TIMER_PRESET_SETTINGS);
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
    const applyStoredAnimations = (storage: Storage) => {
      try {
        setAnimations(parseAnimations(storage.getItem(ANIMATIONS_STORAGE_KEY)));
      } catch {
        setAnimations(DEFAULT_ANIMATIONS);
      }
    };
    const applyStoredDuration = (storage: Storage) => {
      setDefaultDurationMin(parseDefaultDuration(storage.getItem(DEFAULT_DURATION_STORAGE_KEY)));
    };
    const applyStoredAutoStartNewTasks = (storage: Storage) => {
      setAutoStartNewTasks(parseAutoStartNewTasks(storage.getItem(AUTO_START_NEW_TASKS_STORAGE_KEY)));
    };
    const applyStoredTimerModePreferences = (storage: Storage) => {
      setTimerModePreferences(parseTimerModePreferences(storage.getItem(TIMER_MODE_PREFERENCES_STORAGE_KEY)));
    };
    const applyStoredTimerPresetSettings = (storage: Storage, durationMinutes = parseDefaultDuration(storage.getItem(DEFAULT_DURATION_STORAGE_KEY))) => {
      setTimerPresetSettings(parseTimerPresetSettings(storage.getItem(TIMER_PRESET_SETTINGS_STORAGE_KEY), durationMinutes));
    };
    const applyStoredPreferences = (storage: Storage) => {
      const storedAppearance = storage.getItem(APPEARANCE_STORAGE_KEY);
      const storedDensity = storage.getItem(DENSITY_STORAGE_KEY);
      const storedLamp = storage.getItem(NIGHT_SHIFT_LAMP_STORAGE_KEY);
      const storedDuration = storage.getItem(DEFAULT_DURATION_STORAGE_KEY);
      const storedAutoStartNewTasks = storage.getItem(AUTO_START_NEW_TASKS_STORAGE_KEY);
      const storedTimerModePreferences = storage.getItem(TIMER_MODE_PREFERENCES_STORAGE_KEY);
      setAppearance(isAppearance(storedAppearance) ? storedAppearance : DEFAULT_APPEARANCE);
      setDensity(isDensity(storedDensity) ? storedDensity : DEFAULT_DENSITY);
      setNightShiftLampOn(parseLamp(storedLamp));
      setDefaultDurationMin(parseDefaultDuration(storedDuration));
      setAutoStartNewTasks(parseAutoStartNewTasks(storedAutoStartNewTasks));
      setTimerModePreferences(parseTimerModePreferences(storedTimerModePreferences));
      setTimerPresetSettings(parseTimerPresetSettings(storage.getItem(TIMER_PRESET_SETTINGS_STORAGE_KEY), parseDefaultDuration(storedDuration)));
      applyStoredAnimations(storage);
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
        if (event.key === ANIMATIONS_STORAGE_KEY) {
          applyStoredAnimations(storage);
        }
        if (event.key === DEFAULT_DURATION_STORAGE_KEY) {
          applyStoredDuration(storage);
          applyStoredTimerPresetSettings(storage);
        }
        if (event.key === AUTO_START_NEW_TASKS_STORAGE_KEY) {
          applyStoredAutoStartNewTasks(storage);
        }
        if (event.key === TIMER_MODE_PREFERENCES_STORAGE_KEY) {
          applyStoredTimerModePreferences(storage);
        }
        if (event.key === TIMER_PRESET_SETTINGS_STORAGE_KEY) applyStoredTimerPresetSettings(storage);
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
  const selectAnimations = useCallback((nextAnimations: Animations) => {
    setAnimations(nextAnimations);
    writePreference(ANIMATIONS_STORAGE_KEY, nextAnimations);
  }, []);
  const selectDefaultDuration = useCallback((minutes: number) => {
    if (!SAVED_DURATION_MINUTES.includes(minutes)) return;
    const normalizedPresetSettings = normalizeTimerPresetSettings(timerPresetSettings, minutes);
    setDefaultDurationMin(minutes);
    writePreference(DEFAULT_DURATION_STORAGE_KEY, String(minutes));
    setTimerPresetSettings(normalizedPresetSettings);
    writePreference(TIMER_PRESET_SETTINGS_STORAGE_KEY, JSON.stringify(normalizedPresetSettings));
  }, [timerPresetSettings]);
  const selectAutoStartNewTasks = useCallback((enabled: boolean) => {
    setAutoStartNewTasks(enabled);
    writePreference(AUTO_START_NEW_TASKS_STORAGE_KEY, enabled ? 'on' : 'off');
  }, []);
  const selectTimerModePreferences = useCallback((nextPreferences: TimerModePreferences) => {
    setTimerModePreferences(nextPreferences);
    writePreference(TIMER_MODE_PREFERENCES_STORAGE_KEY, JSON.stringify(nextPreferences));
  }, []);
  const selectTimerPresetSettings = useCallback((nextSettings: TimerPresetSettings) => {
    const normalized = normalizeTimerPresetSettings(nextSettings, defaultDurationMin);
    setTimerPresetSettings(normalized);
    writePreference(TIMER_PRESET_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  }, [defaultDurationMin]);

  return {
    appearance,
    density,
    animations,
    defaultDurationMin,
    autoStartNewTasks,
    timerModePreferences,
    timerPresetSettings,
    nightShiftLampOn,
    theme: resolveTheme(appearance, isSystemDark),
    selectAppearance,
    selectDensity,
    selectAnimations,
    selectDefaultDuration,
    selectAutoStartNewTasks,
    selectTimerModePreferences,
    selectTimerPresetSettings,
    selectNightShiftLamp,
  };
}
