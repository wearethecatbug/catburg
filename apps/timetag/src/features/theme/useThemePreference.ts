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

export const APPEARANCE_STORAGE_KEY = 'timetag-theme';
export const DENSITY_STORAGE_KEY = 'timetag-density';
export const NIGHT_SHIFT_LAMP_STORAGE_KEY = 'timetag-night-shift-lamp';
export const DEFAULT_DURATION_STORAGE_KEY = 'timetag-default-duration-minutes';

const DEFAULT_APPEARANCE: Appearance = 'classic-light';
const DEFAULT_DENSITY: Density = 'comfortable';
const DEFAULT_DURATION_MIN = 25;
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
  const [isSystemDark, setSystemDark] = useState(false);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(media.matches);
    const applyStoredPreferences = () => {
      try {
        const storedAppearance = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
        const storedDensity = window.localStorage.getItem(DENSITY_STORAGE_KEY);
        const storedLamp = window.localStorage.getItem(NIGHT_SHIFT_LAMP_STORAGE_KEY);
        const storedDuration = window.localStorage.getItem(DEFAULT_DURATION_STORAGE_KEY);
        setAppearance(isAppearance(storedAppearance) ? storedAppearance : DEFAULT_APPEARANCE);
        setDensity(isDensity(storedDensity) ? storedDensity : DEFAULT_DENSITY);
        setNightShiftLampOn(parseLamp(storedLamp));
        setDefaultDurationMin(parseDefaultDuration(storedDuration));
      } catch {
        // Deterministic defaults remain usable in restricted browser contexts.
      }
    };

    applyStoredPreferences();
    const updateSystemTheme = () => setSystemDark(media.matches);
    const updateFromPeer = (event: StorageEvent) => {
      let storage: Storage;
      try {
        storage = window.localStorage;
      } catch {
        return;
      }
      if (event.storageArea !== storage) return;
      if (event.key === null || event.key === APPEARANCE_STORAGE_KEY) {
        setAppearance(isAppearance(event.newValue) ? event.newValue : DEFAULT_APPEARANCE);
      }
      if (event.key === null || event.key === DENSITY_STORAGE_KEY) {
        setDensity(isDensity(event.newValue) ? event.newValue : DEFAULT_DENSITY);
      }
      if (event.key === null || event.key === NIGHT_SHIFT_LAMP_STORAGE_KEY) {
        setNightShiftLampOn(parseLamp(event.newValue));
      }
      if (event.key === null || event.key === DEFAULT_DURATION_STORAGE_KEY) {
        setDefaultDurationMin(parseDefaultDuration(event.newValue));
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

  return {
    appearance,
    density,
    defaultDurationMin,
    nightShiftLampOn,
    theme: resolveTheme(appearance, isSystemDark),
    selectAppearance,
    selectDensity,
    selectDefaultDuration,
    selectNightShiftLamp,
  };
}
