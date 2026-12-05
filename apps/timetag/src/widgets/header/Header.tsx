'use client';

import React, { useEffect, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon, CloseIcon, SettingsIcon } from '@/shared';
import { THEME_OPTIONS, type Appearance, type Density, type ThemeId } from '@/features/theme';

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
}

function getLocalDay() {
  const now = new Date();
  const dateTime = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const dayLabel = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' }).format(now);
  const shortDayLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(now);
  const label = `Today · ${dayLabel}`;
  const shortLabel = `Today · ${shortDayLabel}`;
  return { dateTime, label, shortLabel };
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
}: HeaderProps) {
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string; shortLabel: string } | null>(null);
  const [isThemeMenuOpen, setThemeMenuOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLDialogElement>(null);
  const currentTheme = THEME_OPTIONS.find((option) => option.id === theme) ?? THEME_OPTIONS[0];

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

  const focusSettingsControl = () => {
    requestAnimationFrame(() => {
      const dialog = settingsRef.current;
      if (dialog?.open) dialog.querySelector<HTMLElement>('select, input, button')?.focus();
    });
  };

  const openSettings = () => {
    const dialog = settingsRef.current;
    if (dialog && !dialog.open) dialog.showModal();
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
    // A close event can be delivered after a new same-frame open. In that case
    // the native dialog is authoritative and the newer open state must win.
    if (settingsRef.current?.open) return;
    setSettingsOpen(false);
    requestAnimationFrame(() => {
      if (!settingsRef.current?.open) settingsTriggerRef.current?.focus();
    });
  };
  const focusThemeOption = (offset: number) => {
    const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = Math.max(0, options.indexOf(document.activeElement as HTMLButtonElement));
    options[(index + offset + options.length) % options.length]?.focus();
  };

  return (
    <header className="timetag-header bg-white border-b border-gray-200">
      <div className="timetag-header-inner">
        <div className="timetag-header-identity">
          <div className="timetag-header-title-block">
            <h1>TimeTag</h1>
            <time className="timetag-header-date" dateTime={localDay?.dateTime} aria-label={localDay?.label}>
              <span className="timetag-header-date-full">{localDay?.label}</span>
              <span className="timetag-header-date-short">{localDay?.shortLabel}</span>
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
            <button ref={themeTriggerRef} type="button" className="timetag-theme-trigger" aria-haspopup="menu" aria-expanded={isThemeMenuOpen} aria-controls="timetag-theme-menu" onClick={() => {
              setThemeMenuOpen((open) => {
                if (!open) requestAnimationFrame(() => themeMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
                return !open;
              });
            }} onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); }
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault();
                setThemeMenuOpen(true);
                requestAnimationFrame(() => themeMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
              }
            }}>
              <span className="timetag-theme-swatch" aria-hidden="true" />
              <span>{appearance === 'system' ? 'System · Classic' : currentTheme.label}</span>
              <ChevronDownIcon size="sm" aria-hidden />
            </button>
            {isThemeMenuOpen && (
              <div ref={themeMenuRef} id="timetag-theme-menu" className="timetag-theme-menu" role="menu" aria-label="Choose planner style" onKeyDown={(event) => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); themeTriggerRef.current?.focus(); }
                if (event.key === 'ArrowDown') { event.preventDefault(); focusThemeOption(1); }
                if (event.key === 'ArrowUp') { event.preventDefault(); focusThemeOption(-1); }
                if (event.key === 'Home') { event.preventDefault(); themeMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus(); }
                if (event.key === 'End') { event.preventDefault(); const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []); options[options.length - 1]?.focus(); }
              }}>
                {[{ id: 'system' as const, label: 'System · Classic' }, ...THEME_OPTIONS].map((option) => (
                  <button key={option.id} type="button" role="menuitemradio" aria-checked={appearance === option.id} className="timetag-theme-option" onClick={() => { onAppearanceChange(option.id); setThemeMenuOpen(false); themeTriggerRef.current?.focus(); }}>
                    <span className={`timetag-theme-option-swatch ${option.id === 'system' ? '' : `timetag-theme-option-swatch--${option.id}`}`} aria-hidden="true" />
                    <span>{option.label}</span>
                    <span className="timetag-theme-choice-check" aria-hidden="true">{appearance === option.id && <CheckIcon size="xs" />}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button ref={settingsTriggerRef} type="button" className="timetag-service-action" aria-label="Settings" aria-haspopup="dialog" aria-expanded={isSettingsOpen} aria-controls="timetag-settings-panel" onClick={() => { setThemeMenuOpen(false); openSettings(); }}>
            <SettingsIcon size="md" aria-hidden />
          </button>
        </div>
      </div>
      <dialog ref={settingsRef} id="timetag-settings-panel" className="timetag-settings-panel" aria-labelledby="timetag-settings-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSettings(); } }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); closeSettings(); }} onClose={reconcileNativeSettingsClose}>
          <div className="timetag-settings-heading">
            <h2 id="timetag-settings-title">Planner settings</h2>
            <button type="button" className="timetag-settings-close" onClick={closeSettings} aria-label="Close settings"><CloseIcon size="sm" /></button>
          </div>
          <label className="timetag-settings-row"><span>Theme</span><select aria-label="Theme" value={appearance} onChange={(event) => onAppearanceChange(event.target.value as Appearance)}><option value="system">System · Classic</option>{THEME_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>
          <label className="timetag-settings-row"><span>Task spacing</span><select aria-label="Task spacing" value={density} onChange={(event) => onDensityChange(event.target.value as Density)}><option value="comfortable">Comfortable</option><option value="compact">Compact</option></select></label>
          <label className="timetag-settings-row timetag-settings-toggle"><span>Desk lamp{theme !== 'night-shift' && ' (Night Shift)'}</span><input type="checkbox" checked={nightShiftLampOn} disabled={theme !== 'night-shift'} onChange={(event) => onNightShiftLampChange(event.target.checked)} aria-label="Night Shift lamp" /></label>
          <label className="timetag-settings-row"><span>Default duration</span><select aria-label="Default duration" value={defaultDurationMin} onChange={(event) => onDefaultDurationChange(Number(event.target.value))}>{defaultDurationMin === 25 && <option value={25}>25 min</option>}<option value={15}>15 min</option><option value={30}>30 min</option><option value={60}>1 hour</option></select></label>
      </dialog>
    </header>
  );
}
