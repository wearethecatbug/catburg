'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, IconBase, MonitorIcon, MoonIcon, HeaderSettingsIcon, MuteIcon, SunIcon, VolumeIcon } from '@/shared';
import { APPEARANCE_OPTIONS, THEME_OPTIONS, type Appearance, type Density, type ThemeId } from '@/features/theme';
import { AppearanceSettings } from '@/features/theme/AppearanceSettings';
import { TimerModeSettings } from '@/features/settings/TimerModeSettings';
import { TimerPresetsSettings } from '@/features/settings/TimerPresetsSettings';
import { TimerRuntimeSettings } from '@/features/settings/TimerRuntimeSettings';
import { GeneralSettings } from '@/features/settings/GeneralSettings';
import type { TimerPresetSettings } from '@/domain/timer.presets';
import type { TimerRuntime } from '@/domain/timer.runtime';
import type { Animations, TimerModePreferenceEdit, TimerModePreferenceExpectation, TimerModePreferences, TimerModePreferencesPatch, TimerPresetSettingsUpdate } from '@/features/theme/useThemePreference';
import { WorkspaceSettings } from '@/features/workspace-switch/WorkspaceSettings';
import { NotificationSettings, useWebPushSubscription, type AlertEventKind, type NotificationPreferences } from '@/features/notifications';
import { AudioSettings } from '@/features/audio/AudioSettings';
import type { TimeTagAudio } from '@/features/audio/useTimeTagAudio';
import { DataSettings } from '@/features/data/DataSettings';
import { readPlannerValue, writePlannerValue } from '@/features/data/planner-storage';
import { ProfileSettings, type ProfileAccountState, type ProfileSettingsHandle } from '@/features/profile/ProfileSettings';
import { LanguagePicker } from '@/features/language';
import { TimerSettingsNavigation, type SettingsSection, type TimerSettingsTab } from './SettingsNavigation';
import { SettingsShell } from './SettingsShell';
import { AccountMenu } from './AccountMenu';
import { defaultSettingsLocation, isSettingsSection, parseSettingsLocation, settingsLocationForSection, SETTINGS_LOCATION_STORAGE_KEY, type NotificationSettingsTab, type SettingsLocation } from './settings-location';

interface HeaderProps {
  appearance: Appearance;
  defaultDurationMin: number;
  autoStartNewTasks: boolean;
  timerModePreferences: TimerModePreferences;
  timerPresetSettings: TimerPresetSettings;
  timerRuntime: TimerRuntime;
  density: Density;
  animations: Animations;
  notificationPreferences: NotificationPreferences;
  audio: TimeTagAudio;
  theme: ThemeId;
  onAppearanceChange: (appearance: Appearance) => void;
  onDefaultDurationChange: (minutes: number) => void;
  onAutoStartNewTasksChange: (enabled: boolean) => void;
  onTimerModePreferencesChange: (patch: TimerModePreferencesPatch, edit?: TimerModePreferenceEdit) => void;
  captureTimerModePreferenceExpectation: (key: TimerModePreferenceEdit['key']) => TimerModePreferenceExpectation;
  onTimerPresetSettingsChange: (update: TimerPresetSettingsUpdate) => void;
  onTimerRuntimeChange: (value: TimerRuntime) => void;
  onDensityChange: (density: Density) => void;
  onAnimationsChange: (animations: Animations) => void;
  onNotificationPreferencesChange: (value: NotificationPreferences) => void;
  onWebPushInstallationChange?: (installationId: string | null, accountId: string | null) => void;
  onSettingsVisibilityChange?: (open: boolean) => void;
  primaryNavigation?: React.ReactNode;
  children?: React.ReactNode;
}

interface ThemeIconProps { resolvedTheme: ThemeId; headerTrigger?: boolean; }

function HeaderSunIcon() {
  return (
    <IconBase className="timetag-header-sun" size="md" aria-hidden>
      <circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4M4.35 4.35l2.85 2.85m9.6 9.6 2.85 2.85M19.65 4.35 16.8 7.2m-9.6 9.6-2.85 2.85" />
      </g>
    </IconBase>
  );
}

function ThemeIcon({ resolvedTheme, headerTrigger = false }: ThemeIconProps) {
  const dark = resolvedTheme === 'classic-dark' || resolvedTheme === 'night-shift';
  if (!dark && headerTrigger) return <HeaderSunIcon />;
  const Icon = dark ? MoonIcon : SunIcon;
  return <Icon size="md" aria-hidden />;
}

const themeResourceKey: Record<Appearance, 'system' | 'classicLight' | 'classicDark' | 'airyPink' | 'nightShift'> = {
  system: 'system',
  'classic-light': 'classicLight',
  'classic-dark': 'classicDark',
  'airy-pink': 'airyPink',
  'night-shift': 'nightShift',
};

function getLocalDay(language: string) {
  const now = new Date();
  const dateTime = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const dateParts = new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-GB', { weekday: 'long', month: 'long', day: 'numeric' }).formatToParts(now);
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
  notificationPreferences,
  audio,
  theme,
  onAppearanceChange,
  onDefaultDurationChange,
  onAutoStartNewTasksChange,
  onTimerModePreferencesChange,
  captureTimerModePreferenceExpectation,
  onTimerPresetSettingsChange,
  onTimerRuntimeChange,
  onDensityChange,
  onAnimationsChange,
  onNotificationPreferencesChange,
  onWebPushInstallationChange,
  onSettingsVisibilityChange,
  primaryNavigation,
  children,
}: HeaderProps) {
  const { t, i18n } = useTranslation();
  const [localDay, setLocalDay] = useState<{ dateTime: string; label: string } | null>(null);
  const [isThemeMenuOpen, setThemeMenuOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const [settingsOpenSequence, setSettingsOpenSequence] = useState(0);
  const [compactHeaderControls, setCompactHeaderControls] = useState<boolean | null>(null);
  const [audioToggleError, setAudioToggleError] = useState(false);
  const [isAudioTogglePending, setAudioTogglePending] = useState(false);
  const [accountMenuDismissSignal, setAccountMenuDismissSignal] = useState(0);
  const [isAccountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalHost, setAccountModalHost] = useState<HTMLElement | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(defaultSettingsLocation.section);
  const [timerSettingsTab, setTimerSettingsTab] = useState<TimerSettingsTab>('behavior');
  const [notificationSettingsTab, setNotificationSettingsTab] = useState<NotificationSettingsTab>('delivery');
  const [accountState, setAccountState] = useState<ProfileAccountState>({ kind: 'loading' });
  const webPush = useWebPushSubscription(accountState);
  useEffect(() => onWebPushInstallationChange?.(webPush.installationId, webPush.accountId), [onWebPushInstallationChange, webPush.accountId, webPush.installationId]);
  const [profileFocusRequest, setProfileFocusRequest] = useState<'sign-in' | 'register' | 'profile' | null>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const audioToggleInFlightRef = useRef(false);
  const languageHeaderControlRef = useRef<HTMLSpanElement>(null);
  const compactAccountControlsRef = useRef<HTMLDivElement>(null);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  const themeMenuRef = useRef<HTMLDivElement>(null);
  const settingsPageRef = useRef<HTMLElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const alertsSoundTriggerRef = useRef<HTMLElement | null>(null);
  const settingsReturnFocusRef = useRef<HTMLElement | null>(null);
  const accountReturnFocusRef = useRef<HTMLElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const profileSettingsRef = useRef<ProfileSettingsHandle>(null);
  const savedSettingsLocationRef = useRef<SettingsLocation | null>(null);
  const [arrivedFromAlerts, setArrivedFromAlerts] = useState(false);
  const currentTheme = THEME_OPTIONS.find((option) => option.id === theme) ?? THEME_OPTIONS[0];
  const currentAppearanceLabel = t(`header.themeNames.${themeResourceKey[appearance]}`);
  const triggerLabel = appearance === 'system'
    ? `${t('header.changeTheme')}. ${t('header.currentTheme', { theme: currentAppearanceLabel })} (${t(`header.themeNames.${themeResourceKey[currentTheme.id]}`)})`
    : `${t('header.changeTheme')}. ${t('header.currentTheme', { theme: currentAppearanceLabel })}`;

  useEffect(() => {
    const refreshLocalDay = () => setLocalDay(getLocalDay(i18n.resolvedLanguage ?? 'en'));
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
  }, [i18n.resolvedLanguage]);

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
    const mediaQuery = window.matchMedia('(max-width: 480px)');
    const syncCompactHeaderControls = () => {
      const activeElement = document.activeElement;
      const activeDesktopControl = activeElement === settingsTriggerRef.current || languageHeaderControlRef.current?.contains(activeElement);
      const activeCompactControl = compactAccountControlsRef.current?.contains(activeElement);
      if (mediaQuery.matches && activeDesktopControl) accountTriggerRef.current?.focus();
      if (!mediaQuery.matches && activeCompactControl) {
        setAccountMenuDismissSignal((signal) => signal + 1);
        accountTriggerRef.current?.focus();
      }
      setCompactHeaderControls(mediaQuery.matches);
    };

    syncCompactHeaderControls();
    mediaQuery.addEventListener('change', syncCompactHeaderControls);
    return () => mediaQuery.removeEventListener('change', syncCompactHeaderControls);
  }, []);

  useEffect(() => {
    if (!isThemeMenuOpen) return;
    const frame = requestAnimationFrame(() => {
      themeMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isThemeMenuOpen]);

  const applySettingsLocation = useCallback((location: SettingsLocation) => {
    setSettingsSection(location.section);
    if (location.section === 'timer') setTimerSettingsTab(location.tab as Exclude<TimerSettingsTab, 'presets'>);
    if (location.section === 'notifications') setNotificationSettingsTab(location.tab as NotificationSettingsTab);
  }, []);

  const saveSettingsLocation = useCallback((location: SettingsLocation) => {
    savedSettingsLocationRef.current = location;
    void writePlannerValue(SETTINGS_LOCATION_STORAGE_KEY, JSON.stringify(location)).catch(() => undefined);
  }, []);

  const selectSettingsSection = useCallback((section: SettingsSection) => {
    const location = settingsLocationForSection(section);
    if (!location) return;
    applySettingsLocation(location);
    saveSettingsLocation(location);
  }, [applySettingsLocation, saveSettingsLocation]);

  const selectTimerSettingsTab = useCallback((tab: TimerSettingsTab) => {
    if (tab === 'presets') return;
    const location = settingsLocationForSection('timer', tab);
    if (!location) return;
    applySettingsLocation(location);
    saveSettingsLocation(location);
  }, [applySettingsLocation, saveSettingsLocation]);

  const selectNotificationSettingsTab = useCallback((tab: NotificationSettingsTab) => {
    const location = settingsLocationForSection('notifications', tab);
    if (!location) return;
    applySettingsLocation(location);
    saveSettingsLocation(location);
  }, [applySettingsLocation, saveSettingsLocation]);

  useEffect(() => {
    const location = parseSettingsLocation(readPlannerValue(SETTINGS_LOCATION_STORAGE_KEY));
    if (!location) return;
    savedSettingsLocationRef.current = location;
    applySettingsLocation(location);
  }, [applySettingsLocation]);

  const openSettings = useCallback((requestedLocation?: SettingsLocation, trigger?: HTMLElement | null) => {
    setThemeMenuOpen(false);
    settingsReturnFocusRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : settingsTriggerRef.current);
    applySettingsLocation(requestedLocation ?? savedSettingsLocationRef.current ?? defaultSettingsLocation);
    setSettingsOpenSequence((sequence) => sequence + 1);
    setSettingsOpen(true);
    onSettingsVisibilityChange?.(true);
    requestAnimationFrame(() => settingsPageRef.current?.querySelector<HTMLElement>('#timetag-settings-page-title')?.focus());
  }, [applySettingsLocation, onSettingsVisibilityChange]);

  const toggleSettings = () => {
    if (isSettingsOpen) closeSettings();
    else openSettings();
  };

  const toggleAudio = () => {
    if (!audio.ready || audioToggleInFlightRef.current) return;
    audioToggleInFlightRef.current = true;
    setAudioToggleError(false);
    setAudioTogglePending(true);
    void audio.update({ muted: !audio.preferences.muted })
      .catch(() => setAudioToggleError(true))
      .finally(() => {
        audioToggleInFlightRef.current = false;
        setAudioTogglePending(false);
      });
  };

  const closeSettings = useCallback((restoreFocus = true) => {
    const returnTarget = settingsReturnFocusRef.current;
    setSettingsOpen(false);
    onSettingsVisibilityChange?.(false);
    setArrivedFromAlerts(false);
    if (restoreFocus) requestAnimationFrame(() => {
      const compactNow = compactHeaderControls || window.matchMedia('(max-width: 480px)').matches;
      const visibleReturnTarget = returnTarget?.isConnected && returnTarget.getClientRects().length > 0 ? returnTarget : null;
      (visibleReturnTarget ?? (compactNow ? accountTriggerRef.current : settingsTriggerRef.current))?.focus();
    });
  }, [compactHeaderControls, onSettingsVisibilityChange]);

  useEffect(() => { onSettingsVisibilityChange?.(isSettingsOpen); }, [isSettingsOpen, onSettingsVisibilityChange]);

  useEffect(() => {
    if (isSettingsOpen || isThemeMenuOpen) setAccountMenuDismissSignal((signal) => signal + 1);
  }, [isSettingsOpen, isThemeMenuOpen]);

  useEffect(() => {
    const openSettingsFromHash = () => {
      const location = window.location.hash === '#timetag-settings-profile'
        ? settingsLocationForSection('profile')
        : window.location.hash === '#timetag-settings-audio'
          ? settingsLocationForSection('notifications', 'sounds')
          : null;
      if (location) openSettings(location);
    };
    openSettingsFromHash();
    window.addEventListener('hashchange', openSettingsFromHash);
    return () => window.removeEventListener('hashchange', openSettingsFromHash);
  }, [openSettings]);

  useEffect(() => {
    const openRequestedSettings = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: SettingsSection | 'audio'; tab?: TimerSettingsTab | NotificationSettingsTab; presetMode?: 'duration' | 'pomodoro' | 'deadline'; returnFocusTo?: HTMLElement }>).detail;
      const section = detail?.section;
      const requestedTab = detail?.tab;
      const timerTab: Exclude<TimerSettingsTab, 'presets'> | undefined = detail?.presetMode ?? (requestedTab === 'presets' ? 'duration' : requestedTab as Exclude<TimerSettingsTab, 'presets'> | undefined);
      const location = section === 'audio'
        ? settingsLocationForSection('notifications', 'sounds')
        : isSettingsSection(section)
          ? settingsLocationForSection(section, section === 'timer' ? timerTab : requestedTab)
          : undefined;
      openSettings(location ?? undefined, detail?.returnFocusTo instanceof HTMLElement ? detail.returnFocusTo : undefined);
      if (section === 'timer' && detail?.tab) {
        requestAnimationFrame(() => {
          const target = detail.presetMode
            ? document.getElementById(`timetag-visible-${detail.presetMode}-presets-group`)
            : document.getElementById(`timetag-timer-${timerTab}-tab`);
          target?.focus();
        });
      }
    };
    window.addEventListener('timetag:open-settings', openRequestedSettings);
    return () => window.removeEventListener('timetag:open-settings', openRequestedSettings);
  }, [openSettings]);

  const openProfile = (mode?: 'sign-in' | 'register' | 'profile', trigger?: HTMLElement | null) => {
    openSettings(settingsLocationForSection('profile') ?? undefined, trigger);
    setProfileFocusRequest(mode ?? 'profile');
  };

  const openAccountDialog = (mode: 'sign-in' | 'register') => {
    accountReturnFocusRef.current = accountTriggerRef.current;
    setProfileFocusRequest(mode);
    setAccountModalOpen(true);
  };

  const refreshAccountMenu = useCallback(async () => {
    // Do not show a cached signed-in identity while a new server-authoritative
    // read is in flight. Signed-out actions stay usable during their refresh.
    setAccountState((current) => current.kind === 'ready' ? { kind: 'loading' } : current);
    return profileSettingsRef.current?.refreshAccount() ?? 'unavailable';
  }, []);

  const signOut = useCallback(async () => {
    // Bind logout to the Profile session present when this action starts.
    const logout = profileSettingsRef.current?.logout;
    // Let revocation start while the authenticated session still exists, but
    // never make account logout depend on a stalled push service.
    const revocation = webPush.disable().catch(() => undefined);
    await Promise.race([
      revocation,
      new Promise<void>((resolve) => window.setTimeout(resolve, 1_200)),
    ]);
    return logout?.() ?? false;
  }, [webPush]);

  const closeAccountDialog = () => {
    setAccountModalOpen(false);
    requestAnimationFrame(() => {
      const returnTarget = accountReturnFocusRef.current;
      if (returnTarget?.isConnected) returnTarget.focus();
    });
  };

  const settingsScrollBehavior = (): ScrollBehavior => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

  const moveNotificationTab = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs: Array<'delivery' | 'sounds'> = ['delivery', 'sounds'];
    const current = tabs.indexOf(notificationSettingsTab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    const tab = tabs[next]!;
    selectNotificationSettingsTab(tab);
    requestAnimationFrame(() => document.getElementById(`timetag-notification-${tab}-tab`)?.focus());
  };

  const focusThemeOption = (offset: number) => {
    const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (options.length === 0) return;
    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    const index = activeIndex < 0 ? 0 : activeIndex;
    options[(index + offset + options.length) % options.length]?.focus();
  };

  const configureSounds = (trigger: HTMLElement, event?: AlertEventKind) => {
    alertsSoundTriggerRef.current = trigger;
    setArrivedFromAlerts(true);
    selectNotificationSettingsTab('sounds');
    requestAnimationFrame(() => {
      const eventSelector = event ? settingsRef.current?.querySelector<HTMLElement>(`#timetag-audio-event-${event}-sound`) : null;
      const target = eventSelector && !eventSelector.matches(':disabled') ? eventSelector : settingsRef.current?.querySelector<HTMLElement>('#timetag-audio-controls');
      target?.scrollIntoView({ block: 'center', behavior: settingsScrollBehavior() });
      target?.focus({ preventScroll: true });
    });
  };

  const openWorkspaceSettings = () => {
    selectSettingsSection('workspaces');
    requestAnimationFrame(() => settingsPageRef.current?.querySelector<HTMLElement>('#timetag-settings-page-title')?.focus());
  };

  const returnToAlerts = () => {
    audio.stopPreview();
    setArrivedFromAlerts(false);
    selectNotificationSettingsTab('delivery');
    requestAnimationFrame(() => {
      alertsSoundTriggerRef.current?.scrollIntoView({ block: 'center', behavior: settingsScrollBehavior() });
      alertsSoundTriggerRef.current?.focus({ preventScroll: true });
    });
  };

  return (
    <header className="timetag-header bg-white">
      <div className="timetag-header-inner" data-header-ready={compactHeaderControls !== null}>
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
        </div>

        <div className="timetag-header-actions">
          {!compactHeaderControls && <span ref={languageHeaderControlRef} className="timetag-header-language-control"><LanguagePicker variant="header" /></span>}
          <div className="timetag-theme-picker" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setThemeMenuOpen(false);
          }}>
            <button ref={themeTriggerRef} type="button" className="timetag-theme-trigger" aria-label={triggerLabel} aria-haspopup="menu" aria-expanded={isThemeMenuOpen} aria-controls="timetag-theme-menu" onClick={() => {
              if (isSettingsOpen) closeSettings(false);
              setThemeMenuOpen((open) => !open);
            }} onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); }
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault();
                setThemeMenuOpen(true);
              }
            }}>
              <ThemeIcon resolvedTheme={theme} headerTrigger />
            </button>
            {isThemeMenuOpen && (
              <div ref={themeMenuRef} id="timetag-theme-menu" className="timetag-theme-menu" role="menu" aria-label={t('header.chooseStyle')} onKeyDown={(event) => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setThemeMenuOpen(false); themeTriggerRef.current?.focus(); }
                if (event.key === 'ArrowDown') { event.preventDefault(); focusThemeOption(1); }
                if (event.key === 'ArrowUp') { event.preventDefault(); focusThemeOption(-1); }
                if (event.key === 'Home') { event.preventDefault(); themeMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus(); }
                if (event.key === 'End') { event.preventDefault(); const options = Array.from(themeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []); options[options.length - 1]?.focus(); }
              }}>
                {APPEARANCE_OPTIONS.map((option) => {
                  const resourceKey = themeResourceKey[option.id];
                  const labelId = `timetag-theme-option-${option.id}-label`;
                  const descriptionId = `timetag-theme-option-${option.id}-description`;
                  return <button key={option.id} type="button" role="menuitemradio" aria-checked={appearance === option.id} aria-labelledby={labelId} aria-describedby={descriptionId} className="timetag-theme-option" onClick={() => {
                    onAppearanceChange(option.id);
                    setThemeMenuOpen(false);
                    themeTriggerRef.current?.focus();
                  }}>
                    <span className={`timetag-theme-option-icon timetag-theme-option-icon--${option.id}`} aria-hidden="true">{option.id === 'system' ? <MonitorIcon size="md" /> : <ThemeIcon resolvedTheme={option.id} />}</span>
                    <span className="timetag-theme-option-copy"><strong id={labelId}>{t(`header.themeNames.${resourceKey}`)}</strong><span id={descriptionId}>{t(`header.themeDetails.${resourceKey}`)}</span></span>
                    <span className="timetag-theme-choice-check" aria-hidden="true">{appearance === option.id && <CheckIcon size="xs" />}</span>
                  </button>;
                })}
              </div>
            )}
          </div>
          <button
            type="button"
            className="timetag-service-action"
            aria-label={t('settingsText.audio.mute')}
            aria-pressed={audio.preferences.muted}
            aria-disabled={!audio.ready || isAudioTogglePending}
            title={audio.preferences.muted ? t('header.unmuteSounds') : t('header.muteSounds')}
            onClick={toggleAudio}
          >
            {audio.preferences.muted ? <MuteIcon size="sm" aria-hidden /> : <VolumeIcon size="sm" aria-hidden />}
          </button>
          {!compactHeaderControls && <button ref={settingsTriggerRef} type="button" className="timetag-service-action timetag-header-desktop-settings" aria-label={t('common.settings')} aria-expanded={isSettingsOpen} aria-controls="timetag-settings-panel" onClick={toggleSettings}>
              <HeaderSettingsIcon size="sm" aria-hidden />
            </button>}
          <AccountMenu
            account={accountState}
            triggerRef={accountTriggerRef}
            dismissSignal={accountMenuDismissSignal}
            suppressHover={isThemeMenuOpen}
            onRequestExplicitOpen={() => setThemeMenuOpen(false)}
            onRequestRefresh={refreshAccountMenu}
            onSignIn={() => openAccountDialog('sign-in')}
            onRegister={() => openAccountDialog('register')}
            onManageProfile={() => openProfile('profile', accountTriggerRef.current)}
            onSignOut={signOut}
            compactHeaderControls={compactHeaderControls === true}
            compactControlsRef={compactAccountControlsRef}
            onOpenSettings={() => openSettings(undefined, accountTriggerRef.current)}
            onOpenSounds={() => openSettings(settingsLocationForSection('notifications', 'sounds') ?? undefined, accountTriggerRef.current)}
          />
        </div>
      </div>
      <div hidden={isSettingsOpen} aria-hidden={isSettingsOpen}>
        {primaryNavigation && <div className="timetag-header-primary">{primaryNavigation}</div>}
        {children}
      </div>
      <div ref={setAccountModalHost} className="timetag-account-modal-host" />
      <span className="sr-only" role="status" aria-live="polite">{audioToggleError ? t('settingsText.audio.preferenceFailed') : ''}</span>
      <SettingsShell isOpen={isSettingsOpen} openSequence={settingsOpenSequence} panelRef={settingsPageRef} activeSection={settingsSection} onSectionChange={selectSettingsSection} onClose={closeSettings}>
        <div ref={settingsRef} hidden={!isSettingsOpen}>
              <div hidden={settingsSection !== 'appearance'}><AppearanceSettings appearance={appearance} density={density} animations={animations} theme={theme} onAppearanceChange={onAppearanceChange} onDensityChange={onDensityChange} onAnimationsChange={onAnimationsChange} /></div>
              <div hidden={settingsSection !== 'general'}><GeneralSettings onOpenWorkspaces={openWorkspaceSettings} /></div>
              <section hidden={settingsSection !== 'timer'} className="timetag-settings-section">
                <TimerSettingsNavigation activeTab={timerSettingsTab} onTabChange={selectTimerSettingsTab} />
                <div role="tabpanel" id="timetag-timer-behavior-panel" aria-labelledby="timetag-timer-behavior-tab" hidden={timerSettingsTab !== 'behavior'}><TimerRuntimeSettings timerRuntime={timerRuntime} onChange={onTimerRuntimeChange} autoStartNewTasks={autoStartNewTasks} onAutoStartNewTasksChange={onAutoStartNewTasksChange} /></div>
                <div role="tabpanel" id="timetag-timer-duration-panel" aria-labelledby="timetag-timer-duration-tab" hidden={timerSettingsTab !== 'duration'}><TimerModeSettings section="duration" preferences={timerModePreferences} onChange={onTimerModePreferencesChange} capturePreferenceExpectation={captureTimerModePreferenceExpectation} /><TimerPresetsSettings mode="duration" defaultDurationMin={defaultDurationMin} settings={timerPresetSettings} modePreferences={timerModePreferences} onDurationChange={onDefaultDurationChange} onSettingsChange={onTimerPresetSettingsChange} onModePreferencesChange={onTimerModePreferencesChange} /></div>
                <div role="tabpanel" id="timetag-timer-pomodoro-panel" aria-labelledby="timetag-timer-pomodoro-tab" hidden={timerSettingsTab !== 'pomodoro'}><TimerModeSettings section="pomodoro" preferences={timerModePreferences} onChange={onTimerModePreferencesChange} capturePreferenceExpectation={captureTimerModePreferenceExpectation} /><TimerPresetsSettings mode="pomodoro" defaultDurationMin={defaultDurationMin} settings={timerPresetSettings} modePreferences={timerModePreferences} onDurationChange={onDefaultDurationChange} onSettingsChange={onTimerPresetSettingsChange} onModePreferencesChange={onTimerModePreferencesChange} /></div>
                <div role="tabpanel" id="timetag-timer-deadline-panel" aria-labelledby="timetag-timer-deadline-tab" hidden={timerSettingsTab !== 'deadline'}><TimerModeSettings section="deadline" preferences={timerModePreferences} onChange={onTimerModePreferencesChange} capturePreferenceExpectation={captureTimerModePreferenceExpectation} /><TimerPresetsSettings mode="deadline" defaultDurationMin={defaultDurationMin} settings={timerPresetSettings} modePreferences={timerModePreferences} onDurationChange={onDefaultDurationChange} onSettingsChange={onTimerPresetSettingsChange} onModePreferencesChange={onTimerModePreferencesChange} /></div>
              </section>
              <section hidden={settingsSection !== 'notifications'} className="timetag-settings-section">
                <div className="timetag-settings-subnavigation" role="tablist" aria-label={t('settings.sections.notifications')} onKeyDown={moveNotificationTab}>
                  <button id="timetag-notification-delivery-tab" type="button" role="tab" aria-selected={notificationSettingsTab === 'delivery'} aria-controls="timetag-notification-delivery-panel" tabIndex={notificationSettingsTab === 'delivery' ? 0 : -1} onClick={() => selectNotificationSettingsTab('delivery')}>{t('settings.notificationTabs.delivery')}</button>
                  <button id="timetag-notification-sounds-tab" type="button" role="tab" aria-selected={notificationSettingsTab === 'sounds'} aria-controls="timetag-notification-sounds-panel" tabIndex={notificationSettingsTab === 'sounds' ? 0 : -1} onClick={() => selectNotificationSettingsTab('sounds')}>{t('settings.notificationTabs.sounds')}</button>
                </div>
                <div role="tabpanel" id="timetag-notification-delivery-panel" aria-labelledby="timetag-notification-delivery-tab" hidden={notificationSettingsTab !== 'delivery'}><NotificationSettings preferences={notificationPreferences} onChange={onNotificationPreferencesChange} onConfigureSounds={configureSounds} account={accountState} webPush={webPush} /></div>
                <div role="tabpanel" id="timetag-notification-sounds-panel" aria-labelledby="timetag-notification-sounds-tab" hidden={notificationSettingsTab !== 'sounds'}>{isSettingsOpen && settingsSection === 'notifications' && notificationSettingsTab === 'sounds' && <AudioSettings audio={audio} arrivedFromAlerts={arrivedFromAlerts} onReturnToAlerts={returnToAlerts} />}</div>
              </section>
              <div hidden={settingsSection !== 'data'}><DataSettings isOpen={isSettingsOpen} /></div>
              <div hidden={settingsSection !== 'workspaces'}><WorkspaceSettings /></div>
              <div hidden={settingsSection !== 'profile'}><ProfileSettings ref={profileSettingsRef} isOpen={isAccountModalOpen || (isSettingsOpen && settingsSection === 'profile')} accountModalOpen={isAccountModalOpen} accountModalHost={accountModalHost} onAccountModalClose={closeAccountDialog} onAccountStateChange={setAccountState} focusRequest={profileFocusRequest} onFocusRequestHandled={() => setProfileFocusRequest(null)} /></div>
        </div>
      </SettingsShell>
    </header>
  );
}
