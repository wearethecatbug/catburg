'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_TIMER_PRESET_SETTINGS, DURATION_PRESETS, normalizeTimerPresetSettings, type TimerPresetSettings } from '@/domain/timer.presets';
import { hasHistoricalImplicitDurationPreference } from '@/features/data/backup-preferences';
import {
  onPlannerStorageChange,
  capturePlannerWriteIntent,
  capturePlannerValuesExpectation,
  getActivePlannerGenerationStrict,
  getPlannerPreferenceRevisionStrict,
  readPlannerSnapshot,
  reconcilePlannerWriteIntent,
  updatePlannerValues,
  writePlannerValues,
  type PlannerValuesExpectation,
  type PlannerStoredValues,
  type PlannerWriteIntentSnapshot,
} from '@/features/data/planner-storage';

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

const TIMER_MODE_NUMBER_KEYS = ['cycles', 'workDurationMin', 'shortBreakMin', 'longBreakMin'] as const;

export interface TimerModeLocalPredecessor {
  value: number;
  accepted: boolean;
}

export interface TimerModePreferenceExpectation {
  planner: PlannerValuesExpectation | null;
  predecessor: TimerModeLocalPredecessor | null;
  peerChangeCount: number;
}

export interface TimerModePreferenceEdit {
  key: (typeof TIMER_MODE_NUMBER_KEYS)[number];
  expectation: TimerModePreferenceExpectation;
}

export interface TimerModePreferencesPatch {
  durationAllowOverdue?: boolean;
  deadlineAllowOverdue?: boolean;
  pomodoro?: Partial<TimerModePreferences['pomodoro']>;
}

export type TimerPresetSettingsUpdate = (settings: TimerPresetSettings, activeDurationMinutes: number) => TimerPresetSettings;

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

const THEME_PREFERENCE_KEYS = [
  APPEARANCE_STORAGE_KEY,
  DENSITY_STORAGE_KEY,
  NIGHT_SHIFT_LAMP_STORAGE_KEY,
  ANIMATIONS_STORAGE_KEY,
  DEFAULT_DURATION_STORAGE_KEY,
  AUTO_START_NEW_TASKS_STORAGE_KEY,
  TIMER_MODE_PREFERENCES_STORAGE_KEY,
  TIMER_PRESET_SETTINGS_STORAGE_KEY,
] as const;

const DEFAULT_APPEARANCE: Appearance = 'classic-light';
const DEFAULT_DENSITY: Density = 'comfortable';
const DEFAULT_ANIMATIONS: Animations = 'on';
const DEFAULT_DURATION_MIN = 30;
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

function applyTimerModePreferencesPatch(
  preferences: TimerModePreferences,
  patch: TimerModePreferencesPatch,
): TimerModePreferences {
  return {
    ...preferences,
    ...(patch.durationAllowOverdue === undefined ? {} : { durationAllowOverdue: patch.durationAllowOverdue }),
    ...(patch.deadlineAllowOverdue === undefined ? {} : { deadlineAllowOverdue: patch.deadlineAllowOverdue }),
    ...(patch.pomodoro === undefined ? {} : { pomodoro: { ...preferences.pomodoro, ...patch.pomodoro } }),
  };
}

function parseTimerPresetSettings(value: string | null, durationMinutes: number): TimerPresetSettings {
  if (value === null) return normalizeTimerPresetSettings(DEFAULT_TIMER_PRESET_SETTINGS, durationMinutes);
  try { return normalizeTimerPresetSettings(JSON.parse(value) as unknown, durationMinutes); } catch { return normalizeTimerPresetSettings(DEFAULT_TIMER_PRESET_SETTINGS, durationMinutes); }
}

function resolveTheme(appearance: Appearance, isSystemDark: boolean): ThemeId {
  if (appearance !== 'system') return appearance;
  return isSystemDark ? 'classic-dark' : 'classic-light';
}

function writePreferences(values: PlannerStoredValues) {
  void writePlannerValues(values).catch(() => {
    // The live in-memory preference remains available when safe storage is unavailable.
  });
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
  const localTimerModePredecessorsRef = useRef(new Map<TimerModePreferenceEdit['key'], TimerModeLocalPredecessor>());
  const timerModePeerChangeCountsRef = useRef(new Map<TimerModePreferenceEdit['key'], number>());
  const [isSystemDark, setSystemDark] = useState(false);
  const latestDurationIntentRef = useRef<PlannerWriteIntentSnapshot | null>(null);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(media.matches);
    const applyStoredPreferences = () => {
      const stored = readPlannerSnapshot(THEME_PREFERENCE_KEYS);
      const storedAppearance = stored[APPEARANCE_STORAGE_KEY];
      const storedDensity = stored[DENSITY_STORAGE_KEY];
      const storedLamp = stored[NIGHT_SHIFT_LAMP_STORAGE_KEY];
      const storedDuration = stored[DEFAULT_DURATION_STORAGE_KEY];
      const storedAutoStartNewTasks = stored[AUTO_START_NEW_TASKS_STORAGE_KEY];
      const storedTimerModePreferences = stored[TIMER_MODE_PREFERENCES_STORAGE_KEY];
      setAppearance(isAppearance(storedAppearance) ? storedAppearance : DEFAULT_APPEARANCE);
      setDensity(isDensity(storedDensity) ? storedDensity : DEFAULT_DENSITY);
      setNightShiftLampOn(parseLamp(storedLamp));
      const defaultDurationMin = hasHistoricalImplicitDurationPreference(stored) ? 25 : parseDefaultDuration(storedDuration);
      setDefaultDurationMin(defaultDurationMin);
      setAutoStartNewTasks(parseAutoStartNewTasks(storedAutoStartNewTasks));
      setTimerModePreferences(parseTimerModePreferences(storedTimerModePreferences));
      setTimerPresetSettings(parseTimerPresetSettings(stored[TIMER_PRESET_SETTINGS_STORAGE_KEY], defaultDurationMin));
      setAnimations(parseAnimations(stored[ANIMATIONS_STORAGE_KEY]));
    };

    applyStoredPreferences();

    const updateSystemTheme = () => setSystemDark(media.matches);
    const stopStorageChanges = onPlannerStorageChange((change, peerChange) => {
      if (change.keys.includes(TIMER_MODE_PREFERENCES_STORAGE_KEY) && peerChange) {
        const previousPreferences = parseTimerModePreferences(peerChange.previousValue);
        const nextPreferences = parseTimerModePreferences(peerChange.value);
        TIMER_MODE_NUMBER_KEYS.forEach((key) => {
          if (previousPreferences.pomodoro[key] !== nextPreferences.pomodoro[key]) {
            timerModePeerChangeCountsRef.current.set(key, (timerModePeerChangeCountsRef.current.get(key) ?? 0) + 1);
          }
        });
      }
      if (change.keys.length === 0 || change.keys.some((key) => THEME_PREFERENCE_KEYS.includes(key as typeof THEME_PREFERENCE_KEYS[number]))) {
        applyStoredPreferences();
      }
    });

    media.addEventListener('change', updateSystemTheme);
    return () => {
      media.removeEventListener('change', updateSystemTheme);
      stopStorageChanges();
    };
  }, []);

  const selectAppearance = useCallback((nextAppearance: Appearance) => {
    setAppearance(nextAppearance);
    writePreferences({ [APPEARANCE_STORAGE_KEY]: nextAppearance });
  }, []);
  const selectDensity = useCallback((nextDensity: Density) => {
    setDensity(nextDensity);
    writePreferences({ [DENSITY_STORAGE_KEY]: nextDensity });
  }, []);
  const selectNightShiftLamp = useCallback((enabled: boolean) => {
    setNightShiftLampOn(enabled);
    writePreferences({ [NIGHT_SHIFT_LAMP_STORAGE_KEY]: enabled ? 'on' : 'off' });
  }, []);
  const selectAnimations = useCallback((nextAnimations: Animations) => {
    setAnimations(nextAnimations);
    writePreferences({ [ANIMATIONS_STORAGE_KEY]: nextAnimations });
  }, []);
  const selectDefaultDuration = useCallback((minutes: number) => {
    if (!SAVED_DURATION_MINUTES.includes(minutes)) return;
    const normalizedPresetSettings = normalizeTimerPresetSettings(timerPresetSettings, minutes);
    setDefaultDurationMin(minutes);
    setTimerPresetSettings(normalizedPresetSettings);
    const write = updatePlannerValues([
      DEFAULT_DURATION_STORAGE_KEY,
      TIMER_PRESET_SETTINGS_STORAGE_KEY,
    ], [
      DEFAULT_DURATION_STORAGE_KEY,
      TIMER_PRESET_SETTINGS_STORAGE_KEY,
    ], (stored) => {
      const storedActiveDurationMinutes = hasHistoricalImplicitDurationPreference(stored)
        ? 25
        : parseDefaultDuration(stored[DEFAULT_DURATION_STORAGE_KEY]);
      const storedSettings = parseTimerPresetSettings(stored[TIMER_PRESET_SETTINGS_STORAGE_KEY], storedActiveDurationMinutes);
      return {
        [DEFAULT_DURATION_STORAGE_KEY]: String(minutes),
        [TIMER_PRESET_SETTINGS_STORAGE_KEY]: JSON.stringify(normalizeTimerPresetSettings(storedSettings, minutes)),
      };
    });
    latestDurationIntentRef.current = capturePlannerWriteIntent(DEFAULT_DURATION_STORAGE_KEY);
    void write.catch(() => {
      // The live in-memory preference remains available when safe storage is unavailable.
    });
  }, [timerPresetSettings]);
  const selectAutoStartNewTasks = useCallback((enabled: boolean) => {
    setAutoStartNewTasks(enabled);
    writePreferences({ [AUTO_START_NEW_TASKS_STORAGE_KEY]: enabled ? 'on' : 'off' });
  }, []);
  const captureTimerModePreferenceExpectation = useCallback((key: TimerModePreferenceEdit['key']): TimerModePreferenceExpectation => {
    const predecessor = localTimerModePredecessorsRef.current.get(key) ?? null;
    const peerChangeCount = timerModePeerChangeCountsRef.current.get(key) ?? 0;
    let planner: PlannerValuesExpectation | null = null;
    try {
      planner = capturePlannerValuesExpectation([TIMER_MODE_PREFERENCES_STORAGE_KEY]);
    } catch {
      // The draft stays in memory until a later focus captures readable storage.
    }
    return { planner, predecessor, peerChangeCount };
  }, []);
  const selectTimerModePreferences = useCallback((patch: TimerModePreferencesPatch, edit?: TimerModePreferenceEdit) => {
    setTimerModePreferences((current) => applyTimerModePreferencesPatch(current, patch));
    if (edit !== undefined && edit.expectation.planner === null) return;
    const localPredecessors: Array<{ key: TimerModePreferenceEdit['key']; predecessor: TimerModeLocalPredecessor }> = [];
    const addLocalPredecessor = (key: TimerModePreferenceEdit['key'], value: number | undefined) => {
      if (value === undefined) return;
      const predecessor = { value, accepted: false };
      localTimerModePredecessorsRef.current.set(key, predecessor);
      localPredecessors.push({ key, predecessor });
    };
    TIMER_MODE_NUMBER_KEYS.forEach((key) => addLocalPredecessor(key, patch.pomodoro?.[key]));
    let wrote = false;
    const write = updatePlannerValues(
      [TIMER_MODE_PREFERENCES_STORAGE_KEY],
      [TIMER_MODE_PREFERENCES_STORAGE_KEY],
      (stored): PlannerStoredValues => {
        const currentPreferences = parseTimerModePreferences(stored[TIMER_MODE_PREFERENCES_STORAGE_KEY]);
        if (edit !== undefined) {
          const plannerPreferenceExpectation = edit.expectation.planner;
          if (plannerPreferenceExpectation === null) return {};
          const startingPreferences = parseTimerModePreferences(plannerPreferenceExpectation.values[TIMER_MODE_PREFERENCES_STORAGE_KEY]);
          const currentVersion = {
            generation: getActivePlannerGenerationStrict(),
            revision: getPlannerPreferenceRevisionStrict(),
          };
          const baseline = edit.expectation.predecessor?.accepted === true
            ? edit.expectation.predecessor.value
            : startingPreferences.pomodoro[edit.key];
          const isCurrentEdit = currentVersion.generation === plannerPreferenceExpectation.generation
            && currentVersion.revision === plannerPreferenceExpectation.revision
            && (timerModePeerChangeCountsRef.current.get(edit.key) ?? 0) === edit.expectation.peerChangeCount
            && currentPreferences.pomodoro[edit.key] === baseline;
          if (!isCurrentEdit) return {};
        }
        wrote = true;
        return { [TIMER_MODE_PREFERENCES_STORAGE_KEY]: JSON.stringify(applyTimerModePreferencesPatch(currentPreferences, patch)) };
      },
    );
    const settleLocalPredecessors = (accepted: boolean) => {
      localPredecessors.forEach(({ key, predecessor }) => {
        predecessor.accepted = accepted;
        if (localTimerModePredecessorsRef.current.get(key) === predecessor)
          localTimerModePredecessorsRef.current.delete(key);
      });
    };
    void write.then(() => settleLocalPredecessors(wrote), () => settleLocalPredecessors(false));
  }, []);
  const selectTimerPresetSettings = useCallback((update: TimerPresetSettingsUpdate) => {
    const normalized = normalizeTimerPresetSettings(update(timerPresetSettings, defaultDurationMin), defaultDurationMin);
    setTimerPresetSettings(normalized);
    const durationIntent = latestDurationIntentRef.current;
    let restoredHistoricalDuration = false;
    void updatePlannerValues([
      DEFAULT_DURATION_STORAGE_KEY,
      TIMER_PRESET_SETTINGS_STORAGE_KEY,
    ], [
      TIMER_PRESET_SETTINGS_STORAGE_KEY,
    ], (stored) => {
      const storedDurationMinutes = parseDefaultDuration(stored[DEFAULT_DURATION_STORAGE_KEY]);
      const historical = hasHistoricalImplicitDurationPreference(stored);
      const storedActiveDurationMinutes = historical ? 25 : storedDurationMinutes;
      const storedSettings = parseTimerPresetSettings(stored[TIMER_PRESET_SETTINGS_STORAGE_KEY], storedActiveDurationMinutes);
      const storedNormalized = normalizeTimerPresetSettings(update(storedSettings, storedActiveDurationMinutes), storedActiveDurationMinutes);
      restoredHistoricalDuration = historical;
      return {
        ...(historical ? { [DEFAULT_DURATION_STORAGE_KEY]: '25' } : {}),
        [TIMER_PRESET_SETTINGS_STORAGE_KEY]: JSON.stringify(storedNormalized),
      };
    }).then(() => {
      if (restoredHistoricalDuration && durationIntent)
        reconcilePlannerWriteIntent(DEFAULT_DURATION_STORAGE_KEY, durationIntent, '25');
    }).catch(() => {
      // The live in-memory preference remains available when safe storage is unavailable.
    });
  }, [defaultDurationMin, timerPresetSettings]);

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
    captureTimerModePreferenceExpectation,
    selectTimerModePreferences,
    selectTimerPresetSettings,
    selectNightShiftLamp,
  };
}
