'use client';

import React, { useEffect, useRef, useState } from 'react';
import { BellIcon, CheckIcon, ChevronDownIcon, MuteIcon, SettingsIcon, UserIcon } from '@/shared';
import { THEME_OPTIONS, type ThemeId } from '@/features/theme';

interface HeaderProps {
  theme: ThemeId;
  onThemeChange: (theme: ThemeId) => void;
}

function getLocalDay() {
  const now = new Date();
  const dateTime = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const label = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' }).format(now);
  const shortLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(now);
  return { dateTime, label, shortLabel };
}

/** Theme selection stays local to the shell, so changing it does not remount planner state. */
export function Header({ theme, onThemeChange }: HeaderProps) {
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string; shortLabel: string } | null>(null);
  const [isThemeMenuOpen, setThemeMenuOpen] = useState(false);
  const [isServiceMenuOpen, setServiceMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const serviceTriggerRef = useRef<HTMLButtonElement>(null);
  const serviceMenuRef = useRef<HTMLDivElement>(null);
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
    if (!isThemeMenuOpen && !isServiceMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) setThemeMenuOpen(false);
      if (!serviceTriggerRef.current?.contains(target) && !serviceMenuRef.current?.contains(target)) setServiceMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [isThemeMenuOpen, isServiceMenuOpen]);

  const focusOption = (offset: number) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement));
    items[(index + offset + items.length) % items.length]?.focus();
  };
  const focusServiceItem = (offset: number) => {
    const items = Array.from(serviceMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const index = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement));
    items[(index + offset + items.length) % items.length]?.focus();
  };
  const openThemeMenu = (focusCurrent = false) => {
    setServiceMenuOpen(false);
    setThemeMenuOpen(true);
    if (focusCurrent) requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
  };
  const openServiceMenu = (focusFirst = false) => {
    setThemeMenuOpen(false);
    setServiceMenuOpen(true);
    if (focusFirst) requestAnimationFrame(() => serviceMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus());
  };

  return (
    <header className="timetag-header bg-white border-b border-gray-200">
      <div className="timetag-header-inner">
        <div className="timetag-header-identity">
          <div>
            <p className="timetag-header-kicker">Planner</p>
            <h1>TimeTag</h1>
          </div>
          <time className="timetag-header-date" dateTime={localDay?.dateTime} aria-label={localDay?.label}>
            <span className="timetag-header-date-full">{localDay?.label}</span>
            <span className="timetag-header-date-short">{localDay?.shortLabel}</span>
          </time>
          {theme === 'night-shift' && <span className="timetag-night-lamp" aria-label="Night Shift lamp" role="img" />}
        </div>

        <div className="timetag-header-actions">
          <div
            className="timetag-theme-picker"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setThemeMenuOpen(false);
            }}
          >
            <button
              ref={triggerRef}
              type="button"
              className="timetag-theme-trigger"
              aria-haspopup="menu"
              aria-expanded={isThemeMenuOpen}
              aria-controls="timetag-theme-menu"
              onClick={() => isThemeMenuOpen ? setThemeMenuOpen(false) : openThemeMenu(true)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && isThemeMenuOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setThemeMenuOpen(false);
                  return;
                }
                if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !isThemeMenuOpen) {
                  event.preventDefault();
                  openThemeMenu(true);
                }
              }}
            >
              <span className="timetag-theme-swatch" aria-hidden="true" />
              <span>{currentTheme.label}</span>
              <ChevronDownIcon size="sm" aria-hidden />
            </button>
            {isThemeMenuOpen && (
              <div
                ref={menuRef}
                id="timetag-theme-menu"
                className="timetag-theme-menu"
                role="menu"
                aria-label="Choose planner style"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); triggerRef.current?.focus(); }
                  if (event.key === 'ArrowDown') { event.preventDefault(); focusOption(1); }
                  if (event.key === 'ArrowUp') { event.preventDefault(); focusOption(-1); }
                  if (event.key === 'Home') { event.preventDefault(); menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus(); }
                  if (event.key === 'End') {
                    event.preventDefault();
                    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
                    items[items.length - 1]?.focus();
                  }
                }}
              >
                {THEME_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={theme === option.id}
                    className="timetag-theme-option"
                    onClick={(event) => { onThemeChange(option.id); setThemeMenuOpen(false); if (event.detail === 0) triggerRef.current?.focus(); }}
                  >
                    <span className={`timetag-theme-option-swatch timetag-theme-option-swatch--${option.id}`} aria-hidden="true" />
                    <span>{option.label}</span>
                    <span className="timetag-theme-choice-check" aria-hidden="true">{theme === option.id && <CheckIcon size="xs" />}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div
            className="timetag-service-picker"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setServiceMenuOpen(false);
            }}
          >
            <button
              ref={serviceTriggerRef}
              type="button"
              className="timetag-service-action"
              aria-label="Open service actions"
              aria-haspopup="menu"
              aria-expanded={isServiceMenuOpen}
              aria-controls="timetag-service-menu"
              onClick={() => isServiceMenuOpen ? setServiceMenuOpen(false) : openServiceMenu(true)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && isServiceMenuOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setServiceMenuOpen(false);
                  return;
                }
                if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !isServiceMenuOpen) {
                  event.preventDefault();
                  openServiceMenu(true);
                }
              }}
            >
              <SettingsIcon size="md" aria-hidden />
              <ChevronDownIcon size="xs" aria-hidden />
            </button>
            {isServiceMenuOpen && (
              <div
                ref={serviceMenuRef}
                id="timetag-service-menu"
                className="timetag-service-menu"
                role="menu"
                aria-label="Service actions"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setServiceMenuOpen(false); serviceTriggerRef.current?.focus(); }
                  if (event.key === 'ArrowDown') { event.preventDefault(); focusServiceItem(1); }
                  if (event.key === 'ArrowUp') { event.preventDefault(); focusServiceItem(-1); }
                  if (event.key === 'Home') { event.preventDefault(); serviceMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus(); }
                  if (event.key === 'End') {
                    event.preventDefault();
                    const items = Array.from(serviceMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
                    items[items.length - 1]?.focus();
                  }
                }}
              >
                {[[SettingsIcon, 'Settings'], [MuteIcon, 'Mute'], [BellIcon, 'Notifications'], [UserIcon, 'Profile']].map(([Icon, label]) => (
                  <button key={label as string} type="button" role="menuitem" onClick={(event) => { setServiceMenuOpen(false); if (event.detail === 0) serviceTriggerRef.current?.focus(); }}>
                    {React.createElement(Icon as typeof SettingsIcon, { size: 'sm', 'aria-hidden': true })}{label as string}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
