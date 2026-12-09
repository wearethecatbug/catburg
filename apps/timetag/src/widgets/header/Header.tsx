'use client';

import React, { useEffect, useRef, useState } from 'react';
import { CheckIcon, CloseIcon, MonitorIcon, MoonIcon, SettingsIcon, SunIcon } from '@/shared';
import { APPEARANCE_OPTIONS, THEME_OPTIONS, type Appearance, type Density, type ThemeId } from '@/features/theme';
import { AppearanceSettings } from '@/features/theme/AppearanceSettings';
import { TimerModeSettings } from '@/features/settings/TimerModeSettings';
import { TimerPresetsSettings } from '@/features/settings/TimerPresetsSettings';
import { TimerRuntimeSettings } from '@/features/settings/TimerRuntimeSettings';
import { DURATION_PRESETS, type TimerPresetSettings } from '@/domain/timer.presets';
import type { TimerRuntime } from '@/domain/timer.runtime';
import type { Animations, TimerModePreferences } from '@/features/theme/useThemePreference';
import { WorkspaceSettings } from '@/features/workspace-switch/WorkspaceSettings';
import { NotificationSettings, type NotificationPreferences } from '@/features/notifications';
import { AudioSettings } from '@/features/audio/AudioSettings';
import type { TimeTagAudio } from '@/features/audio/useTimeTagAudio';
import { DataSettings } from '@/features/data/DataSettings';
import { ProfileSettings } from '@/features/profile';

interface HeaderProps {
  appearance: Appearance;
  defaultDurationMin: number;
  autoStartNewTasks: boolean;
  timerModePreferences: TimerModePreferences;
  timerPresetSettings: TimerPresetSettings;
  timerRuntime: TimerRuntime;
  density: Density;
  animations: Animations;
  nightShiftLampOn: boolean;
  notificationPreferences: NotificationPreferences;
  audio: TimeTagAudio;
  theme: ThemeId;
  onAppearanceChange: (appearance: Appearance) => void;
  onDefaultDurationChange: (minutes: number) => void;
  onAutoStartNewTasksChange: (enabled: boolean) => void;
  onTimerModePreferencesChange: (preferences: TimerModePreferences) => void;
  onTimerPresetSettingsChange: (settings: TimerPresetSettings) => void;
  onTimerRuntimeChange: (value: TimerRuntime) => void;
  onDensityChange: (density: Density) => void;
  onAnimationsChange: (animations: Animations) => void;
  onNightShiftLampChange: (enabled: boolean) => void;
  onNotificationPreferencesChange: (value: NotificationPreferences) => void;
  children?: React.ReactNode;
}

const APPEARANCE_DETAILS: Record<Appearance, string> = {
  system: 'Follows your device’s light or dark setting.',
  'classic-light': 'A light palette with soft green accents.',
  'classic-dark': 'A dark palette with soft lavender accents.',
  'airy-pink': 'A light palette with a blush-pink accent.',
  'night-shift': 'A dark palette with warm amber accents.',
};

interface ThemeIconProps {
  resolvedTheme: ThemeId;
}

function ThemeIcon({ resolvedTheme }: ThemeIconProps) {
  const dark = resolvedTheme === 'classic-dark' || resolvedTheme === 'night-shift';
  const Icon = dark ? MoonIcon : SunIcon;
  return <Icon size="md" aria-hidden />;
}

function getLocalDay() {
  const now = new Date();
  const dateTime = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const dateParts = new Intl.DateTimeFormat('en-GB', { weekday: 'long', month: 'long', day: 'numeric' }).formatToParts(now);
  const datePart = (type: Intl.DateTimeFormatPartTypes) => dateParts.find((part) => part.type === type)?.value ?? '';
  const label = `${datePart('weekday')}, ${datePart('day')} ${datePart('month')}`;
  return { dateTime, label };
}

/** Header controls use one settings owner without remounting planner state. */
export function Header({
  appearance,
  defaultDurationMin,
  autoStartNewTasks,
  timerModePreferences,
  timerPresetSettings,
  timerRuntime,
  density,
  animations,
  nightShiftLampOn,
  notificationPreferences,
  audio,
  theme,
  onAppearanceChange,
  onDefaultDurationChange,
  onAutoStartNewTasksChange,
  onTimerModePreferencesChange,
  onTimerPresetSettingsChange,
  onTimerRuntimeChange,
  onDensityChange,
  onAnimationsChange,
  onNightShiftLampChange,
  onNotificationPreferencesChange,
  children,
}: HeaderProps) {
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string } | null>(null);
  const [isThemeMenuOpen, setThemeMenuOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLDialogElement>(null);
  const backdropPointerIdRef = useRef<number | null>(null);
  const alertsSoundTriggerRef = useRef<HTMLElement | null>(null);
  const [arrivedFromAlerts, setArrivedFromAlerts] = useState(false);
  const currentTheme = THEME_OPTIONS.find((option) => option.id === theme) ?? THEME_OPTIONS[0];
  const currentAppearanceLabel = appearance === 'system' ? 'System · Classic' : currentTheme.label;
  const triggerLabel = appearance === 'system'
    ? `Change theme. Current theme: ${currentAppearanceLabel} (${currentTheme.label})`
    : `Change theme. Current theme: ${currentAppearanceLabel}`;

  useEffect(() => {
    const refreshLocalDay = () => setLocalDay(getLocalDay());
    refreshLocalDay();
    let timer: number;
    const schedule = () => {
      const now = new Date();
      const next = new Date(now);
      next.setHours(24, 0, 1, 0);
      timer = window.setTimeout(() => { refreshLocalDay(); schedule(); }, next.getTime() - now.getTime());
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!isThemeMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!themeTriggerRef.current?.contains(target) && !themeMenuRef.current?.contains(target)) setThemeMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [isThemeMenuOpen]);

  const toggleSettings = () => {
    const dialog = settingsRef.current;
    if (!dialog) return;
    if (dialog.open) {
      closeSettings();
      return;
    }
    setThemeMenuOpen(false);
    dialog.showModal();
    setSettingsOpen(true);
  };

  const closeSettings = () => {
    const dialog = settingsRef.current;
    if (!dialog?.open) {
      backdropPointerIdRef.current = null;
      setSettingsOpen(false);
      return;
    }
    dialog.close();
    if (!dialog.open && (document.activeElement === document.body || dialog.contains(document.activeElement))) {
      settingsTriggerRef.current?.focus();
    }
    setSettingsOpen(false);
    setArrivedFromAlerts(false);
  };

  useEffect(() => {
    const openProfileFromHash = () => {
      if (window.location.hash !== '#timetag-settings-profile') return;
      const dialog = settingsRef.current;
      if (!dialog || dialog.open) return;
      setThemeMenuOpen(false);
      dialog.showModal();
      setSettingsOpen(true);
    };
    openProfileFromHash();
    window.addEventListener('hashchange', openProfileFromHash);
    return () => window.removeEventListener('hashchange', openProfileFromHash);
  }, []);

  const reconcileNativeSettingsClose = () => {
    // A close event can arrive after the dialog has already reopened.
    if (!settingsRef.current?.open) {
      backdropPointerIdRef.current = null;
      setSettingsOpen(false);
      setArrivedFromAlerts(false);
    }
  };

  const isBackdropPointer = (event: React.PointerEvent<HTMLDialogElement>) => {
    const dialog = settingsRef.current;
    if (!dialog || event.target !== event.currentTarget) return false;
    const bounds = dialog.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
  };

  const startBackdropDismissal = (event: React.PointerEvent<HTMLDialogElement>) => {
    backdropPointerIdRef.current = null;
    if (event.isPrimary && event.button === 0 && isBackdropPointer(event)) {
      backdropPointerIdRef.current = event.pointerId;
      event.preventDefault();
    }
  };

  const finishBackdropDismissal = (event: React.PointerEvent<HTMLDialogElement>) => {
    const matchingPointer = backdropPointerIdRef.current === event.pointerId;
    backdropPointerIdRef.current = null;
    if (matchingPointer && event.isPrimary && isBackdropPointer(event)) {
      event.preventDefault();
      closeSettings();
    }
  };

  const getSettingsTabbables = () => Array.from(
    settingsRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [],
  ).filter((element) => {
    const uncheckedRuntimeRadio = element instanceof HTMLInputElement &&
      element.type === 'radio' &&
      element.name === 'timetag-timer-runtime' &&
      !element.checked;
    return element.tabIndex >= 0 && element.getClientRects().length > 0 && !uncheckedRuntimeRadio;
  });

  const trapSettingsTab = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    const dialog = settingsRef.current;
    const tabbables = getSettingsTabbables();
    if (!dialog || tabbables.length === 0) return;

    const first = tabbables[0];
    const last = tabbables[tabbables.length - 1];
    const activeElement = document.activeElement;
    const activeAfterLast = activeElement === last || (
      activeElement instanceof Node
      && (last.compareDocumentPosition(activeElement) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
    const activeBeforeFirst = activeElement === first || (
      activeElement instanceof Node
      && (activeElement.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );

    // Chromium can leave a native dialog after its final control or a programmatically focused heading.
    if (event.shiftKey && (activeElement === dialog || activeBeforeFirst)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (activeElement === dialog || activeAfterLast)) {
      event.preventDefault();
      first.focus();
    }
  };

  const focusThemeOption = (offset: number) => {
    const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement));
    options[(index + offset + options.length) % options.length]?.focus();
  };

  const settingsScrollBehavior = (): ScrollBehavior => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

  const configureSounds = (trigger: HTMLElement) => {
    alertsSoundTriggerRef.current = trigger;
    setArrivedFromAlerts(true);
    requestAnimationFrame(() => {
      const heading = settingsRef.current?.querySelector<HTMLElement>('#timetag-settings-audio');
      heading?.scrollIntoView({ block: 'start', behavior: settingsScrollBehavior() });
      heading?.focus({ preventScroll: true });
    });
  };

  const returnToAlerts = () => {
    audio.stopPreview();
    setArrivedFromAlerts(false);
    requestAnimationFrame(() => {
      alertsSoundTriggerRef.current?.scrollIntoView({ block: 'center', behavior: settingsScrollBehavior() });
      alertsSoundTriggerRef.current?.focus({ preventScroll: true });
    });
  };

  return (
    <header className="timetag-header bg-white">
      <div className="timetag-header-inner">
        <div className="timetag-header-identity">
          <span className="timetag-header-logo" aria-hidden="true">
            <svg className="timetag-header-mark" viewBox="0 0 40 40" fill="none" focusable="false">
              <path className="timetag-header-mark-ring" d="M 34.50 16.12 A 15 15 0 1 1 26.34 6.41" />
              <path className="timetag-header-mark-hand" d="M 20 20 L 31.6 8.4" />
            </svg>
          </span>
          <div className="timetag-header-title-block">
            <h1>TimeTag</h1>
            <time className="timetag-header-date" dateTime={localDay?.dateTime} aria-label={localDay?.label}>
              {localDay?.label}
            </time>
          </div>
          {theme === 'night-shift' && (
            <button type="button" className={`timetag-night-lamp ${nightShiftLampOn ? 'timetag-night-lamp--on' : ''}`} aria-pressed={nightShiftLampOn} aria-label={`Night Shift lamp ${nightShiftLampOn ? 'on' : 'off'}`} onClick={() => onNightShiftLampChange(!nightShiftLampOn)} />
          )}
        </div>

        <div className="timetag-header-actions">
          <div className="timetag-theme-picker" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setThemeMenuOpen(false);
          }}>
            <button ref={themeTriggerRef} type="button" className="timetag-theme-trigger" aria-label={triggerLabel} aria-haspopup="menu" aria-expanded={isThemeMenuOpen} aria-controls="timetag-theme-menu" onClick={() => {
              settingsRef.current?.close();
              setThemeMenuOpen((open) => {
                if (!open) requestAnimationFrame(() => themeMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
                return !open;
              });
            }} onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); }
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault();
                settingsRef.current?.close();
                setThemeMenuOpen(true);
                requestAnimationFrame(() => themeMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
              }
            }}>
              <ThemeIcon resolvedTheme={theme} />
            </button>
            {isThemeMenuOpen && (
              <div ref={themeMenuRef} id="timetag-theme-menu" className="timetag-theme-menu" role="menu" aria-label="Choose planner style" onKeyDown={(event) => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); themeTriggerRef.current?.focus(); }
                if (event.key === 'ArrowDown') { event.preventDefault(); focusThemeOption(1); }
                if (event.key === 'ArrowUp') { event.preventDefault(); focusThemeOption(-1); }
                if (event.key === 'Home') { event.preventDefault(); themeMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus(); }
                if (event.key === 'End') { event.preventDefault(); const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []); options[options.length - 1]?.focus(); }
              }}>
                {APPEARANCE_OPTIONS.map((option) => {
                  const labelId = `timetag-theme-option-${option.id}-label`;
                  const descriptionId = `timetag-theme-option-${option.id}-description`;
                  return (
                  <button key={option.id} type="button" role="menuitemradio" aria-checked={appearance === option.id} aria-labelledby={labelId} aria-describedby={descriptionId} className="timetag-theme-option" onClick={() => { onAppearanceChange(option.id); setThemeMenuOpen(false); themeTriggerRef.current?.focus(); }}>
                    <span className={`timetag-theme-option-icon timetag-theme-option-icon--${option.id}`} aria-hidden="true">{option.id === 'system' ? <MonitorIcon size="md" /> : <ThemeIcon resolvedTheme={option.id} />}</span>
                    <span className="timetag-theme-option-copy"><strong id={labelId}>{option.label}</strong><span id={descriptionId}>{APPEARANCE_DETAILS[option.id]}</span></span>
                    <span className="timetag-theme-choice-check" aria-hidden="true">{appearance === option.id && <CheckIcon size="xs" />}</span>
                  </button>
                  );
                })}
              </div>
            )}
          </div>
          <button ref={settingsTriggerRef} type="button" className="timetag-service-action" aria-label="Settings" aria-haspopup="dialog" aria-expanded={isSettingsOpen} aria-controls="timetag-settings-panel" onClick={toggleSettings}>
            <SettingsIcon size="md" aria-hidden />
          </button>
        </div>
      </div>
      {children}
      <dialog ref={settingsRef} id="timetag-settings-panel" className="timetag-settings-panel" aria-label="Planner settings" onKeyDownCapture={(event) => {
        // A child native modal may be portaled outside this dialog's DOM while
        // React still routes its keyboard event through this capture handler.
        // Keep that modal's Escape/Tab ownership local to its own dialog.
        if (event.target instanceof Element && event.target.closest('dialog') !== event.currentTarget) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSettings(); }
        if ((event.ctrlKey || event.metaKey) && ['k', 'n'].includes(event.key.toLowerCase())) { event.preventDefault(); event.stopPropagation(); }
        trapSettingsTab(event);
      }} onPointerDown={startBackdropDismissal} onPointerUp={finishBackdropDismissal} onPointerCancel={() => { backdropPointerIdRef.current = null; }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); closeSettings(); }} onClose={reconcileNativeSettingsClose}>
          <div className="timetag-settings-heading">
            <h2 id="timetag-settings-title">Settings</h2>
            <button type="button" className="timetag-settings-close" onClick={closeSettings} aria-label="Close settings"><CloseIcon size="sm" /></button>
          </div>
          <AppearanceSettings
            appearance={appearance}
            density={density}
            animations={animations}
            nightShiftLampOn={nightShiftLampOn}
            theme={theme}
            onAppearanceChange={onAppearanceChange}
            onDensityChange={onDensityChange}
            onAnimationsChange={onAnimationsChange}
            onNightShiftLampChange={onNightShiftLampChange}
          />
          <section className="timetag-settings-section" aria-labelledby="timetag-settings-general">
            <h3 id="timetag-settings-general">General</h3>
            <section className="timetag-settings-group" aria-labelledby="timetag-settings-general-behavior">
              <h4 id="timetag-settings-general-behavior">Behavior</h4>
              <label className="timetag-settings-row timetag-settings-toggle">
                <span>Auto Start</span>
                <input type="checkbox" checked={autoStartNewTasks} onChange={(event) => onAutoStartNewTasksChange(event.target.checked)} />
              </label>
            </section>
          </section>
          <section className="timetag-settings-section" aria-labelledby="timetag-settings-timer">
            <h3 id="timetag-settings-timer">Timer</h3>
            <label className="timetag-settings-row"><span>Default duration</span><select aria-label="Default duration" value={defaultDurationMin} onChange={(event) => onDefaultDurationChange(Number(event.target.value))}>{DURATION_PRESETS.map((preset) => <option key={preset.minutes} value={preset.minutes}>{preset.label}</option>)}</select></label>
            <TimerModeSettings preferences={timerModePreferences} onChange={onTimerModePreferencesChange} />
            <TimerPresetsSettings defaultDurationMin={defaultDurationMin} settings={timerPresetSettings} modePreferences={timerModePreferences} onDurationChange={onDefaultDurationChange} onSettingsChange={onTimerPresetSettingsChange} onModePreferencesChange={onTimerModePreferencesChange} />
            <TimerRuntimeSettings timerRuntime={timerRuntime} onChange={onTimerRuntimeChange} />
          </section>
          <NotificationSettings preferences={notificationPreferences} onChange={onNotificationPreferencesChange} onConfigureSounds={configureSounds} />
          {isSettingsOpen && <AudioSettings audio={audio} arrivedFromAlerts={arrivedFromAlerts} onReturnToAlerts={returnToAlerts} />}
          <DataSettings isOpen={isSettingsOpen} />
          <WorkspaceSettings />
          <ProfileSettings isOpen={isSettingsOpen} />
      </dialog>
    </header>
  );
}
