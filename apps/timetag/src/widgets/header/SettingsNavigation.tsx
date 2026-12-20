'use client';

import { useTranslation } from 'react-i18next';
import { ArchiveIcon, BellIcon, ClipboardIcon, MonitorIcon, SettingsIcon, TimerIcon, UserIcon } from '@/shared';

export type SettingsSection = 'appearance' | 'general' | 'timer' | 'notifications' | 'data' | 'workspaces' | 'profile';
/** `presets` remains accepted for composer deep links from older controls. */
export type TimerSettingsTab = 'behavior' | 'duration' | 'pomodoro' | 'deadline' | 'presets';

export const SETTINGS_SECTIONS: SettingsSection[] = ['general', 'appearance', 'timer', 'notifications', 'workspaces', 'data', 'profile'];

const sectionIcons = {
  appearance: MonitorIcon,
  general: SettingsIcon,
  timer: TimerIcon,
  notifications: BellIcon,
  data: ArchiveIcon,
  workspaces: ClipboardIcon,
  profile: UserIcon,
} as const;

export function SettingsNavigation({ activeSection, onSectionChange, activateOnArrow = true }: {
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  activateOnArrow?: boolean;
}) {
  const { t } = useTranslation();
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const index = Math.max(0, buttons.indexOf(document.activeElement as HTMLButtonElement));
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    const nextSection = SETTINGS_SECTIONS[nextIndex];
    if (activateOnArrow) onSectionChange(nextSection);
    buttons[nextIndex]?.focus();
  };
  return <nav className="timetag-settings-navigation" aria-label={t('settingsNavigation.sectionsLabel')} onKeyDown={onKeyDown}>
    {SETTINGS_SECTIONS.map((section) => {
      const Icon = sectionIcons[section];
      return <button key={section} type="button" className="timetag-settings-navigation-item" aria-current={activeSection === section ? 'page' : undefined} onClick={() => onSectionChange(section)}><Icon size="sm" aria-hidden /><span>{t(`settings.sections.${section}`)}</span></button>;
    })}
  </nav>;
}

const timerTabs: Exclude<TimerSettingsTab, 'presets'>[] = ['behavior', 'duration', 'pomodoro', 'deadline'];

export function TimerSettingsNavigation({ activeTab, onTabChange }: {
  activeTab: TimerSettingsTab;
  onTabChange: (tab: TimerSettingsTab) => void;
}) {
  const { t } = useTranslation();
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const index = Math.max(0, buttons.indexOf(document.activeElement as HTMLButtonElement));
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    const nextTab = timerTabs[nextIndex];
    onTabChange(nextTab);
    buttons[nextIndex]?.focus();
  };
  return <div className="timetag-settings-subnavigation" role="tablist" aria-label={t('settingsNavigation.timerLabel')} onKeyDown={onKeyDown}>
    {timerTabs.map((tab) => <button key={tab} id={`timetag-timer-${tab}-tab`} type="button" role="tab" aria-selected={activeTab === tab} aria-controls={`timetag-timer-${tab}-panel`} tabIndex={activeTab === tab ? 0 : -1} onClick={() => onTabChange(tab)}>{t(`settings.timerTabs.${tab}`)}</button>)}
  </div>;
}
