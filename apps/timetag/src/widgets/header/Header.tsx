'use client';

import React, { useEffect, useRef, useState } from 'react';
import { CheckIcon, CloseIcon, MonitorIcon, MoonIcon, SettingsIcon, SunIcon } from '@/shared';
import { THEME_OPTIONS, type Appearance, type Density, type ThemeId } from '@/features/theme';
import { WorkspaceSettings } from '@/features/workspace-switch/WorkspaceSettings';

interface HeaderProps {
  appearance: Appearance;
  defaultDurationMin: number;
  density: Density;
  nightShiftLampOn: boolean;
  theme: ThemeId;
  onAppearanceChange: (appearance: Appearance) => void;
  onDefaultDurationChange: (minutes: number) => void;
  onDensityChange: (density: Density) => void;
  onNightShiftLampChange: (enabled: boolean) => void;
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
  density,
  nightShiftLampOn,
  theme,
  onAppearanceChange,
  onDefaultDurationChange,
  onDensityChange,
  onNightShiftLampChange,
  children,
}: HeaderProps) {
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string } | null>(null);
  const [isThemeMenuOpen, setThemeMenuOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLDialogElement>(null);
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

  useEffect(() => {
    if (!isSettingsOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const dialog = settingsRef.current;
      const target = event.target;
      if (!dialog?.open || !(target instanceof Node)) return;
      if (dialog.contains(target) || settingsTriggerRef.current?.contains(target)) return;
      dialog.close();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [isSettingsOpen]);

  const focusSettingsControl = () => {
    requestAnimationFrame(() => {
      const dialog = settingsRef.current;
      if (dialog?.open) dialog.querySelector<HTMLElement>('select, input, button')?.focus();
    });
  };

  const toggleSettings = () => {
    const dialog = settingsRef.current;
    if (!dialog) return;
    if (dialog.open) {
      closeSettings();
      return;
    }
    setThemeMenuOpen(false);
    dialog.show();
    setSettingsOpen(true);
    focusSettingsControl();
  };

  const closeSettings = () => {
    const dialog = settingsRef.current;
    if (dialog?.open) dialog.close();
    setSettingsOpen(false);
    requestAnimationFrame(() => {
      if (!settingsRef.current?.open) settingsTriggerRef.current?.focus();
    });
  };

  const reconcileNativeSettingsClose = () => {
    // A close event can arrive after the dialog has already reopened.
    if (!settingsRef.current?.open) setSettingsOpen(false);
  };
  const focusThemeOption = (offset: number) => {
    const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement));
    options[(index + offset + options.length) % options.length]?.focus();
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
                {[{ id: 'system' as const, label: 'System · Classic' }, ...THEME_OPTIONS].map((option) => {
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
      <dialog ref={settingsRef} id="timetag-settings-panel" className="timetag-settings-panel" aria-label="Planner settings" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSettings(); } }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); closeSettings(); }} onClose={reconcileNativeSettingsClose}>
          <div className="timetag-settings-heading">
            <h2 id="timetag-settings-title">Settings</h2>
            <button type="button" className="timetag-settings-close" onClick={closeSettings} aria-label="Close settings"><CloseIcon size="sm" /></button>
          </div>
          <section className="timetag-settings-section" aria-labelledby="timetag-settings-appearance">
            <h3 id="timetag-settings-appearance">Appearance</h3>
            <label className="timetag-settings-row"><span>Task spacing</span><select aria-label="Task spacing" value={density} onChange={(event) => onDensityChange(event.target.value as Density)}><option value="comfortable">Comfortable</option><option value="compact">Compact</option></select></label>
            {theme === 'night-shift' && <label className="timetag-settings-row timetag-settings-toggle"><span>Desk lamp</span><input type="checkbox" checked={nightShiftLampOn} onChange={(event) => onNightShiftLampChange(event.target.checked)} aria-label="Night Shift lamp" /></label>}
          </section>
          <section className="timetag-settings-section" aria-labelledby="timetag-settings-timer">
            <h3 id="timetag-settings-timer">Timer</h3>
            <label className="timetag-settings-row"><span>Default duration</span><select aria-label="Default duration" value={defaultDurationMin} onChange={(event) => onDefaultDurationChange(Number(event.target.value))}>{defaultDurationMin === 25 && <option value={25}>25 min</option>}<option value={15}>15 min</option><option value={30}>30 min</option><option value={60}>1 hour</option></select></label>
          </section>
          <WorkspaceSettings />
      </dialog>
    </header>
  );
}
