'use client';

import React, { useEffect, useState } from 'react';
import {
  SettingsIcon,
  SunIcon,
  MuteIcon,
  BellIcon,
  UserIcon,
  CheckIcon,
} from '@/shared';
import { THEME_OPTIONS, type ThemeId } from '@/features/theme';

interface HeaderProps {
  theme: ThemeId;
  onThemeChange: (theme: ThemeId) => void;
}

function getLocalDay() {
  const now = new Date();
  const dateTime = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const label = new Intl.DateTimeFormat('en', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(now);

  return { dateTime, label };
}

export function Header({ theme, onThemeChange }: HeaderProps) {
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string } | null>(null);

  useEffect(() => {
    const refreshLocalDay = () => setLocalDay(getLocalDay());
    refreshLocalDay();

    let timeoutId: number;
    const scheduleNextDay = () => {
      const now = new Date();
      const nextDay = new Date(now);
      nextDay.setHours(24, 0, 1, 0);
      timeoutId = window.setTimeout(() => {
        refreshLocalDay();
        scheduleNextDay();
      }, nextDay.getTime() - now.getTime());
    };
    scheduleNextDay();

    return () => window.clearTimeout(timeoutId);
  }, []);

  return (
    <header className="flex items-center justify-between px-4 py-3 bg-white border-b border-gray-200">
      {/* Left — Settings */}
      <div className="timetag-header-settings flex items-center gap-2">
        <button
          type="button"
          className="p-2 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-lg"
          aria-label="Settings"
        >
          <SettingsIcon size="md" />
        </button>
        <span className="timetag-header-settings-label text-sm font-medium text-gray-700">Settings</span>
      </div>

      {/* Right — compact global controls */}
      <div className="timetag-header-controls flex items-center gap-1">
        <time className="timetag-header-date" dateTime={localDay?.dateTime}>
          {localDay?.label}
        </time>
        <div className="timetag-theme-picker" role="group" aria-label="Choose planner style">
          <SunIcon size="md" />
          <div className="timetag-theme-options">
            {THEME_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className="timetag-theme-choice"
                aria-pressed={theme === option.id}
                onClick={() => onThemeChange(option.id)}
              >
                <span className="timetag-theme-choice-check" aria-hidden="true">
                  {theme === option.id && <CheckIcon size="xs" />}
                </span>
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* Mute toggle */}
        <button
          type="button"
          className="p-2 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-lg"
          aria-label="Toggle mute"
        >
          <MuteIcon size="md" />
        </button>

        {/* Notifications */}
        <button
          type="button"
          className="relative p-2 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-lg"
          aria-label="Notifications"
        >
          <BellIcon size="md" />
          <span className="absolute top-1 right-1 w-2 h-2 bg-red-500 rounded-full" />
        </button>

        {/* Profile */}
        <button
          type="button"
          className="p-2 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-lg"
          aria-label="Profile"
        >
          <UserIcon size="md" />
        </button>
      </div>
    </header>
  );
}


