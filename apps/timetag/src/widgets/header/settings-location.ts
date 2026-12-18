import type { SettingsSection, TimerSettingsTab } from './SettingsNavigation';

export const SETTINGS_LOCATION_STORAGE_KEY = 'timetag-settings-location';

export type NotificationSettingsTab = 'delivery' | 'sounds';
export type SettingsLocation = {
  version: 1;
  section: SettingsSection;
  tab?: Exclude<TimerSettingsTab, 'presets'> | NotificationSettingsTab;
};

const timerTabs: readonly Exclude<TimerSettingsTab, 'presets'>[] = ['behavior', 'duration', 'pomodoro', 'deadline'];
const notificationTabs: readonly NotificationSettingsTab[] = ['delivery', 'sounds'];

export const defaultSettingsLocation: SettingsLocation = { version: 1, section: 'timer', tab: 'behavior' };

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && ['appearance', 'general', 'timer', 'notifications', 'data', 'workspaces', 'profile'].includes(value);
}

export function settingsLocationForSection(section: SettingsSection, tab?: unknown): SettingsLocation | null {
  if (section === 'timer') {
    if (tab !== undefined && !timerTabs.includes(tab as Exclude<TimerSettingsTab, 'presets'>)) return null;
    return { version: 1, section, tab: (tab as Exclude<TimerSettingsTab, 'presets'> | undefined) ?? 'behavior' };
  }
  if (section === 'notifications') {
    if (tab !== undefined && !notificationTabs.includes(tab as NotificationSettingsTab)) return null;
    return { version: 1, section, tab: (tab as NotificationSettingsTab | undefined) ?? 'delivery' };
  }
  return tab === undefined ? { version: 1, section } : null;
}

export function parseSettingsLocation(raw: string | null): SettingsLocation | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const { version, section, tab } = value as { version?: unknown; section?: unknown; tab?: unknown };
    if (version !== 1 || !isSettingsSection(section)) return null;
    return settingsLocationForSection(section, tab);
  } catch {
    return null;
  }
}
