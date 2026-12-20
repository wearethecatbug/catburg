'use client';

import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, ChevronDownIcon, HeaderSettingsIcon, UserIcon, VolumeIcon } from '@/shared';
import { moveMenuItemFocus, resolvePlannerPortalHost, useMenuPlacement } from '@/shared/ui/useMenuPlacement';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';
import { useLanguagePreference } from '@/features/language/LanguageProvider';
import type { TimeTagLanguage } from '@/features/language/translations';
import styles from './AccountMenu.module.css';

interface AccountMenuProps {
  account: ProfileAccountState;
  triggerRef: RefObject<HTMLButtonElement | null>;
  dismissSignal: number;
  suppressHover: boolean;
  onRequestExplicitOpen: () => void;
  onRequestRefresh: () => void;
  onSignIn: () => void;
  onRegister: () => void;
  onManageProfile: () => void;
  compactHeaderControls: boolean;
  compactControlsRef: RefObject<HTMLDivElement | null>;
  onOpenSettings: () => void;
  onOpenSounds: () => void;
}

const menuActionSelector = "button[role='menuitem'], button[role='menuitemradio'], button[role='menuitemcheckbox']";
const enabledMenuActionSelector = "button[role='menuitem']:not(:disabled):not([aria-disabled='true']), button[role='menuitemradio']:not(:disabled):not([aria-disabled='true']), button[role='menuitemcheckbox']:not(:disabled):not([aria-disabled='true'])";

function SignInIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4.5h4.5A1.5 1.5 0 0 1 20 6v12a1.5 1.5 0 0 1-1.5 1.5H14M3.5 12h11m-4-4 4 4-4 4" /></svg>;
}

function RegisterIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="7.25" r="3.25" /><path d="M2.5 20v-1.25a6.5 6.5 0 0 1 13 0V20ZM18.5 8.5v6M15.5 11.5h6" /></svg>;
}

function ChevronIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6.5 5.5 5.5-5.5 5.5" /></svg>;
}

function MenuRow({ icon, title, description }: { icon: ReactNode; title: string; description: string }) {
  return <span className={styles.row}><span className={styles.icon}>{icon}</span><span className={styles.copy}><strong>{title}</strong><span>{description}</span></span><span className={styles.chevron}><ChevronIcon /></span></span>;
}

function CompactMenuRow({ icon, label, selected = false }: { icon: ReactNode; label: string; selected?: boolean }) {
  return <span className={styles.compactRow}><span className={styles.icon}>{icon}</span><span>{label}</span><span className={styles.compactCheck} aria-hidden="true">{selected && <CheckIcon size="xs" />}</span></span>;
}

function canHover() {
  return typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

export function AccountMenu({ account, triggerRef: externalTriggerRef, dismissSignal, suppressHover, onRequestExplicitOpen, onRequestRefresh, onSignIn, onRegister, onManageProfile, compactHeaderControls, compactControlsRef, onOpenSettings, onOpenSounds }: AccountMenuProps) {
  const { t } = useTranslation();
  const { language, selectLanguage, storageError } = useLanguagePreference();
  const [isOpen, setOpen] = useState(false);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const closeTimer = useRef<number | null>(null);
  const openedByHover = useRef(false);
  const focusFreshAction = useRef(false);
  const focusedAction = useRef<HTMLButtonElement | null>(null);
  const previousAccountKind = useRef(account.kind);
  const popupId = useId();
  const { triggerRef, menuRef, style } = useMenuPlacement(isOpen && portalRoot !== null, 'right');
  const ready = account.kind === 'ready' ? account.account : null;

  const cancelClose = useCallback(() => {
    if (closeTimer.current === null) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const close = useCallback((restoreFocus = false) => {
    cancelClose();
    openedByHover.current = false;
    focusFreshAction.current = false;
    focusedAction.current = null;
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, [cancelClose, triggerRef]);

  const scheduleHoverClose = useCallback(() => {
    if (!openedByHover.current || !canHover()) return;
    if (menuRef.current?.contains(document.activeElement)) return;
    cancelClose();
    closeTimer.current = window.setTimeout(() => close(), 160);
  }, [cancelClose, close, menuRef]);

  const open = useCallback((fromHover = false) => {
    cancelClose();
    if (isOpen) return;
    openedByHover.current = fromHover;
    onRequestRefresh();
    setPortalRoot(resolvePlannerPortalHost(triggerRef.current));
    setOpen(true);
  }, [cancelClose, isOpen, onRequestRefresh, triggerRef]);

  const setTrigger = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    externalTriggerRef.current = node;
    if (node) setPortalRoot(resolvePlannerPortalHost(node));
  }, [externalTriggerRef, triggerRef]);

  const focusFirstAction = useCallback(() => {
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>(enabledMenuActionSelector)?.focus());
  }, [menuRef]);

  useEffect(() => {
    if (!isOpen || style.visibility !== 'visible' || !focusFreshAction.current) return;
    const activeElement = document.activeElement;
    if (activeElement !== triggerRef.current && !menuRef.current?.contains(activeElement)) {
      focusFreshAction.current = false;
      return;
    }
    const menuItem = menuRef.current?.querySelector<HTMLButtonElement>(enabledMenuActionSelector);
    if (!menuItem) return;
    focusFreshAction.current = false;
    menuItem.focus();
  }, [account.kind, isOpen, menuRef, style.visibility, triggerRef]);

  useEffect(() => {
    const previousKind = previousAccountKind.current;
    previousAccountKind.current = account.kind;
    if (!isOpen || previousKind === account.kind || !focusedAction.current) return;

    const remembered = focusedAction.current;
    const rememberedStillExists = remembered.isConnected && menuRef.current?.contains(remembered);
    if (rememberedStillExists) return;

    const activeElement = document.activeElement;
    if (activeElement !== document.body && activeElement !== triggerRef.current) {
      focusedAction.current = null;
      return;
    }
    const replacement = menuRef.current?.querySelector<HTMLButtonElement>(enabledMenuActionSelector);
    if (!replacement) return;
    focusedAction.current = null;
    replacement.focus();
  }, [account.kind, isOpen, menuRef, triggerRef]);

  useEffect(() => {
    if (!isOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [close, isOpen, menuRef, triggerRef]);

  useEffect(() => {
    if (!isOpen) return;
    const refreshOnWindowFocus = () => onRequestRefresh();
    window.addEventListener('focus', refreshOnWindowFocus);
    return () => window.removeEventListener('focus', refreshOnWindowFocus);
  }, [isOpen, onRequestRefresh]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  // Settings and the theme picker can be opened without a pointer event on the
  // document (for example, from a keyboard shortcut). They are mutually
  // exclusive overlays, but this does not prevent deliberately opening Account
  // while Settings is visible.
  useEffect(() => {
    close(false);
  }, [close, dismissSignal]);

  const runAction = (action: () => void) => {
    close(false);
    action();
  };

  const selectCompactLanguage = (nextLanguage: TimeTagLanguage) => {
    selectLanguage(nextLanguage);
    close(true);
  };

  return (
    <div className={styles.root} onPointerEnter={(event) => {
      if (event.pointerType === 'mouse' && !suppressHover && canHover()) open(true);
    }} onPointerLeave={scheduleHoverClose}>
      <button
        ref={setTrigger}
        type="button"
        className={`timetag-menu-trigger ${compactHeaderControls ? styles.compactTrigger : ''}`}
        aria-label={ready ? t('common.profile') : t('header.accountAccess')}
        aria-busy={account.kind === 'loading' || undefined}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        aria-controls={isOpen ? popupId : undefined}
        onClick={() => {
          if (!isOpen) {
            onRequestExplicitOpen();
            open(false);
            return;
          }
          if (openedByHover.current) {
            openedByHover.current = false;
            cancelClose();
            return;
          }
          close(false);
        }}
        onKeyDown={(event) => {
          if (!['ArrowDown', 'Enter', ' '].includes(event.key)) return;
          event.preventDefault();
          openedByHover.current = false;
          cancelClose();
          if (!isOpen) {
            focusFreshAction.current = true;
            onRequestExplicitOpen();
            open(false);
          } else if (account.kind === 'loading' && !compactHeaderControls) {
            focusFreshAction.current = true;
          } else {
            focusFirstAction();
          }
        }}
      >
        <UserIcon size="md" aria-hidden />
        {compactHeaderControls && <ChevronDownIcon size="xs" aria-hidden className={styles.triggerChevron} />}
      </button>
      {compactHeaderControls && storageError && <span className="sr-only" role="status">{t('language.saveFailed')}</span>}
      {isOpen && portalRoot && createPortal(
        <div
          ref={menuRef}
          id={popupId}
          role="menu"
          aria-label={t('header.accountMenu.menu')}
          className={`timetag-menu timetag-action-menu ${styles.menu}`}
          style={style}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleHoverClose}
          onFocusCapture={(event) => {
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>(menuActionSelector);
            if (action && menuRef.current?.contains(action)) focusedAction.current = action;
          }}
          onBlurCapture={(event) => {
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>(menuActionSelector);
            const nextTarget = event.relatedTarget;
            if (action && nextTarget instanceof Node && nextTarget !== triggerRef.current && !menuRef.current?.contains(nextTarget)) focusedAction.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              close(false);
              return;
            }
            moveMenuItemFocus(event, menuRef.current);
          }}
        >
          <div className={styles.summary}>
            <strong>{ready?.name || t('header.accountMenu.title')}</strong>
            {account.kind === 'loading' && <span role="status">{t('profile.loadingStatus')}</span>}
            {account.kind === 'signed-out' && <span>{t('header.accountMenu.signedOut')}</span>}
            {account.kind === 'unavailable' && <span>{t('header.accountMenu.unavailable')}</span>}
            {ready && <><span>{ready.email}</span><span className={styles.accountStatus}>{ready.emailVerified ? t('profile.verified') : t('profile.verificationPending')}</span></>}
          </div>
          {account.kind === 'signed-out' && <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onSignIn)}><MenuRow icon={<SignInIcon />} title={t('profile.signIn')} description={t('header.accountMenu.signInDescription')} /></button>}
          {account.kind === 'signed-out' && <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onRegister)}><MenuRow icon={<RegisterIcon />} title={t('profile.createAccount')} description={t('header.accountMenu.createAccountDescription')} /></button>}
          {account.kind === 'ready' && <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onManageProfile)}><MenuRow icon={<UserIcon size="md" aria-hidden />} title={t('header.accountMenu.manageProfile')} description={t('header.accountMenu.manageProfileDescription')} /></button>}
          {account.kind === 'unavailable' && <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onManageProfile)}><MenuRow icon={<UserIcon size="md" aria-hidden />} title={t('header.accountMenu.manageProfile')} description={t('header.accountMenu.unavailableDescription')} /></button>}
          {compactHeaderControls && <div ref={compactControlsRef} className={styles.compactControls}>
            <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onOpenSettings)}>
              <CompactMenuRow icon={<HeaderSettingsIcon size="sm" aria-hidden />} label={t('common.settings')} />
            </button>
            <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onOpenSounds)}>
              <CompactMenuRow icon={<VolumeIcon size="sm" aria-hidden />} label={t('settings.notificationTabs.sounds')} />
            </button>
            <div className={styles.languageGroup} role="group" aria-label={t('language.interface')}>
              <span className={styles.languageLabel}>{t('language.interface')}</span>
              <button type="button" role="menuitemradio" aria-checked={language === 'en'} className="timetag-menu-item" onClick={() => selectCompactLanguage('en')}>
                <CompactMenuRow icon={<span className={styles.languageCode} aria-hidden="true">EN</span>} label={t('language.english')} selected={language === 'en'} />
              </button>
              <button type="button" role="menuitemradio" aria-checked={language === 'ru'} className="timetag-menu-item" onClick={() => selectCompactLanguage('ru')}>
                <CompactMenuRow icon={<span className={styles.languageCode} aria-hidden="true">RU</span>} label={t('language.russian')} selected={language === 'ru'} />
              </button>
            </div>
          </div>}
        </div>,
        portalRoot,
      )}
    </div>
  );
}
