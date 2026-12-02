'use client';

import { useCallback, useEffect, useState } from 'react';

export const THEME_OPTIONS = [
  { id: 'classic-light', label: 'Classic Light' },
  { id: 'classic-dark', label: 'Classic Dark' },
  { id: 'airy-pink', label: 'Airy Pink' },
  { id: 'night-shift', label: 'Night Shift' },
] as const;

export type ThemeId = (typeof THEME_OPTIONS)[number]['id'];

const STORAGE_KEY = 'timetag-theme';
const DEFAULT_THEME: ThemeId = 'classic-light';

function isThemeId(value: string | null): value is ThemeId {
  return THEME_OPTIONS.some((theme) => theme.id === value);
}

/** Keeps the server and first client render deterministic, then restores the local preference. */
export function useThemePreference() {
  const [theme, setTheme] = useState<ThemeId>(DEFAULT_THEME);

  useEffect(() => {
    try {
      const storedTheme = window.localStorage.getItem(STORAGE_KEY);
      if (isThemeId(storedTheme)) setTheme(storedTheme);
    } catch {
      // Storage can be unavailable in private or restricted browser contexts; Classic Light remains usable.
    }
  }, []);

  const selectTheme = useCallback((nextTheme: ThemeId) => {
    setTheme(nextTheme);

    try {
      window.localStorage.setItem(STORAGE_KEY, nextTheme);
    } catch {
      // Applying the in-memory choice still gives the user an accessible theme for this session.
    }
  }, []);

  return { theme, selectTheme };
}
