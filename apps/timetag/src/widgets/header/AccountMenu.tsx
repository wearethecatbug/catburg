'use client';

import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, HeaderSettingsIcon, UserIcon, VolumeIcon } from '@/shared';
import { moveMenuItemFocus, resolvePlannerPortalHost, useMenuPlacement } from '@/shared/ui/useMenuPlacement';
import { ProfileAvatarMark, type ProfileAccountState } from '@/features/profile/ProfileSettings';
import { useLanguagePreference } from '@/features/language/LanguageProvider';
import type { TimeTagLanguage } from '@/features/language/translations';
import styles from './AccountMenu.module.css';

interface AccountMenuProps {
  account: ProfileAccountState;
  triggerRef: RefObject<HTMLButtonElement | null>;
  dismissSignal: number;
  suppressHover: boolean;
  onRequestExplicitOpen: () => void;
  onRequestRefresh: () => Promise<unknown>;
  onSignIn: () => void;
  onRegister: () => void;
  onManageProfile: () => void;
  onSignOut: () => Promise<boolean>;
  compactHeaderControls: boolean;
  compactControlsRef: RefObject<HTMLDivElement | null>;
  onOpenSettings: () => void;
  onOpenSounds: () => void;
}

const menuActionSelector = "button[role='menuitem'], button[role='menuitemradio'], button[role='menuitemcheckbox']";
const enabledMenuActionSelector = "button[role='menuitem']:not(:disabled):not([aria-disabled='true']), button[role='menuitemradio']:not(:disabled):not([aria-disabled='true']), button[role='menuitemcheckbox']:not(:disabled):not([aria-disabled='true'])";

function ChevronIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6.5 5.5 5.5-5.5 5.5" /></svg>;
}

function GlobeIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.25 2.3 3.35 5.13 3.35 8.5S14.25 18.2 12 20.5C9.75 18.2 8.65 15.37 8.65 12S9.75 5.8 12 3.5Z" /></svg>;
}

function SignInIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 5h8v14h-8M4 12h10M10 8l4 4-4 4" /></svg>;
}

function SignUpIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3" /><path d="M3 19c0-3.1 2.7-5 6-5s6 1.9 6 5M19 8v6M16 11h6" /></svg>;
}

function MenuRow({ icon, title }: { icon: ReactNode; title: string }) {
  return <span className={styles.row}><span className={styles.icon}>{icon}</span><strong>{title}</strong></span>;
}

function CompactMenuRow({ icon, label, selected = false, detail, trailing }: { icon: ReactNode; label: string; selected?: boolean; detail?: string; trailing?: ReactNode }) {
  return <span className={styles.compactRow}><span className={styles.icon}>{icon}</span><span className={styles.compactCopy}><strong>{label}</strong>{detail && <span>{detail}</span>}</span><span className={styles.compactTrailing} aria-hidden="true">{selected ? <CheckIcon size="xs" /> : trailing}</span></span>;
}

function AccountAvatar({ account }: { account: Extract<ProfileAccountState, { kind: 'ready' }> }) {
  const avatar = account.profile?.avatar;
  if (!avatar) return <UserIcon size="md" aria-hidden />;
  const label = account.profile?.displayName ?? account.account.name ?? account.account.email;
  return <ProfileAvatarMark avatar={avatar} label={label} className={styles.avatarMark} />;
}

function canHover() {
  return typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

export function AccountMenu({ account, triggerRef: externalTriggerRef, dismissSignal, suppressHover, onRequestExplicitOpen, onRequestRefresh, onSignIn, onRegister, onManageProfile, onSignOut, compactHeaderControls, compactControlsRef, onOpenSettings, onOpenSounds }: AccountMenuProps) {
  const { t } = useTranslation();
  const { language, selectLanguage, storageError } = useLanguagePreference();
  const [isOpen, setOpen] = useState(false);
  const [compactView, setCompactView] = useState<'root' | 'language'>('root');
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const [retryPending, setRetryPending] = useState(false);
  const [signOutPending, setSignOutPending] = useState(false);
  const directGuestSignIn = account.kind === 'signed-out' && !compactHeaderControls;
  const [accountError, setAccountError] = useState<'retry' | 'sign-out' | null>(null);
  const operationRef = useRef(0);
  const currentAccountRef = useRef(account);
  const closeTimer = useRef<number | null>(null);
  const openedByHover = useRef(false);
  const focusFreshAction = useRef(false);
  const focusedAction = useRef<HTMLButtonElement | null>(null);
  const menuHadFocus = useRef(false);
  const explicitGuestIntent = useRef(false);
  const languageBackRef = useRef<HTMLButtonElement | null>(null);
  const languageRootRef = useRef<HTMLButtonElement | null>(null);
  const previousAccountKind = useRef(account.kind);
  const popupId = useId();
  const { triggerRef, menuRef, style } = useMenuPlacement(isOpen && portalRoot !== null, 'right');
  const ready = account.kind === 'ready' ? account.account : null;

  useEffect(() => {
    const previousAccount = currentAccountRef.current;
    const changed = previousAccount !== account;
    currentAccountRef.current = account;
    if (changed && account.kind !== 'loading') {
      setRetryPending(false);
      const sameReadyAccount = previousAccount.kind === 'ready'
        && account.kind === 'ready'
        && previousAccount.account.id === account.account.id;
      if (!sameReadyAccount) setSignOutPending(false);
    }
  }, [account]);

  const cancelClose = useCallback(() => {
    if (closeTimer.current === null) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const close = useCallback((restoreFocus = false) => {
    operationRef.current += 1;
    cancelClose();
    setRetryPending(false);
    setSignOutPending(false);
    setAccountError(null);
    openedByHover.current = false;
    focusFreshAction.current = false;
    focusedAction.current = null;
    menuHadFocus.current = false;
    explicitGuestIntent.current = false;
    setCompactView('root');
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, [cancelClose, triggerRef]);

  useEffect(() => {
    if (account.kind === 'loading') return;
    const shouldOpenSignIn = explicitGuestIntent.current
      && account.kind === 'signed-out'
      && !compactHeaderControls
      && isOpen;
    explicitGuestIntent.current = false;
    if (shouldOpenSignIn) {
      close(false);
      onSignIn();
      return;
    }
    if (directGuestSignIn && isOpen) close(menuHadFocus.current);
  }, [account.kind, close, compactHeaderControls, directGuestSignIn, isOpen, onSignIn]);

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
    if (!fromHover || compactHeaderControls || account.kind !== 'loading') void onRequestRefresh();
    setPortalRoot(resolvePlannerPortalHost(triggerRef.current));
    setOpen(true);
  }, [account.kind, cancelClose, compactHeaderControls, isOpen, onRequestRefresh, triggerRef]);

  const setTrigger = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    externalTriggerRef.current = node;
    if (node) setPortalRoot(resolvePlannerPortalHost(node));
  }, [externalTriggerRef, triggerRef]);

  const focusFirstAction = useCallback(() => {
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>(enabledMenuActionSelector)?.focus());
  }, [menuRef]);

  useEffect(() => {
    if (!isOpen || account.kind === 'loading' || style.visibility !== 'visible' || !focusFreshAction.current) return;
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
    const refreshOnWindowFocus = () => {
      if (!retryPending && !signOutPending) void onRequestRefresh();
    };
    window.addEventListener('focus', refreshOnWindowFocus);
    return () => window.removeEventListener('focus', refreshOnWindowFocus);
  }, [isOpen, onRequestRefresh, retryPending, signOutPending]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  useEffect(() => {
    explicitGuestIntent.current = false;
    if (!compactHeaderControls) setCompactView('root');
  }, [compactHeaderControls]);

  useEffect(() => {
    if (!isOpen || !compactHeaderControls || compactView !== 'language') return;
    requestAnimationFrame(() => languageBackRef.current?.focus());
  }, [compactHeaderControls, compactView, isOpen]);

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

  const retryAccount = async () => {
    if (retryPending) return;
    const operation = ++operationRef.current;
    setAccountError(null);
    setRetryPending(true);
    const result = await onRequestRefresh().catch(() => 'unavailable');
    if (operationRef.current !== operation) return;
    setRetryPending(false);
    if (result === 'unavailable') {
      setAccountError('retry');
      requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[data-account-retry]')?.focus());
      return;
    }
    focusFreshAction.current = true;
  };

  const signOut = async () => {
    if (signOutPending || account.kind !== 'ready') return;
    const operation = ++operationRef.current;
    const currentAccount = account;
    setAccountError(null);
    setSignOutPending(true);
    const signedOut = await onSignOut().catch(() => false);
    if (operationRef.current !== operation) return;
    setSignOutPending(false);
    // The handle only resolves true after its current-session check confirms
    // that this logout reached signed-out state. React may not have rendered
    // that state by the time this continuation runs.
    if (signedOut) {
      close(true);
      return;
    }
    requestAnimationFrame(() => {
      if (operationRef.current !== operation) return;
      const latestAccount = currentAccountRef.current;
      if (latestAccount.kind !== 'ready' || latestAccount.account.id !== currentAccount.account.id) return;
      setAccountError('sign-out');
      requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[data-account-sign-out]')?.focus());
    });
  };

  const selectCompactLanguage = (nextLanguage: TimeTagLanguage) => {
    selectLanguage(nextLanguage);
    close(true);
  };

  const returnToCompactRoot = () => {
    setCompactView('root');
    requestAnimationFrame(() => languageRootRef.current?.focus());
  };

  const currentLanguageName = language === 'en'
    ? t('language.english', { lng: 'en' })
    : t('language.russian', { lng: 'ru' });

  return (
    <div className={styles.root} onPointerEnter={(event) => {
      if (!directGuestSignIn && event.pointerType === 'mouse' && !suppressHover && canHover()) open(true);
    }} onPointerLeave={scheduleHoverClose}>
      <button
        ref={setTrigger}
        type="button"
        className="timetag-menu-trigger"
        aria-label={ready ? t('common.profile') : t('header.accountAccess')}
        aria-busy={account.kind === 'loading' || undefined}
        aria-expanded={directGuestSignIn ? undefined : isOpen}
        aria-haspopup={directGuestSignIn ? 'dialog' : 'menu'}
        aria-controls={!directGuestSignIn && isOpen ? popupId : undefined}
        onClick={(event) => {
          if (!compactHeaderControls && account.kind === 'loading') {
            focusFreshAction.current = event.detail === 0;
            explicitGuestIntent.current = true;
            openedByHover.current = false;
            cancelClose();
            onRequestExplicitOpen();
            if (!isOpen) {
              setPortalRoot(resolvePlannerPortalHost(triggerRef.current));
              setOpen(true);
            }
            return;
          }
          if (directGuestSignIn) {
            onRequestExplicitOpen();
            onSignIn();
            return;
          }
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
          if (directGuestSignIn) return;
          if (!compactHeaderControls && account.kind === 'loading' && ['Enter', ' '].includes(event.key)) return;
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
        {account.kind === 'ready' ? <AccountAvatar account={account} /> : <UserIcon size="md" aria-hidden />}
      </button>
      {compactHeaderControls && storageError && <span className="sr-only" role="status">{t('language.saveFailed')}</span>}
      {isOpen && !directGuestSignIn && portalRoot && createPortal(
        <div
          ref={menuRef}
          id={popupId}
          role="menu"
          aria-label={t('header.accountMenu.menu')}
          className={`timetag-menu timetag-action-menu ${styles.menu}${compactHeaderControls && account.kind === 'signed-out' ? ` ${styles.guestCompactMenu}` : ''}`}
          style={style}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleHoverClose}
          onFocusCapture={(event) => {
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>(menuActionSelector);
            if (action && menuRef.current?.contains(action)) {
              focusedAction.current = action;
              menuHadFocus.current = true;
            }
          }}
          onBlurCapture={(event) => {
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>(menuActionSelector);
            const nextTarget = event.relatedTarget;
            if (action && nextTarget instanceof Node && nextTarget !== triggerRef.current && !menuRef.current?.contains(nextTarget)) {
              focusedAction.current = null;
              menuHadFocus.current = false;
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              close(false);
              return;
            }
            moveMenuItemFocus(event, menuRef.current);
          }}
        >
          {compactHeaderControls && compactView === 'language' ? <div ref={compactControlsRef} className={styles.compactControls}>
            <button ref={languageBackRef} type="button" role="menuitem" className="timetag-menu-item" onClick={returnToCompactRoot}>
              <CompactMenuRow icon={<span className={styles.backIcon} aria-hidden="true"><ChevronIcon /></span>} label={t('common.back')} />
            </button>
            <button type="button" role="menuitemradio" aria-checked={language === 'en'} className="timetag-menu-item" onClick={() => selectCompactLanguage('en')}>
              <CompactMenuRow icon={<GlobeIcon />} label={t('language.english', { lng: 'en' })} selected={language === 'en'} />
            </button>
            <button type="button" role="menuitemradio" aria-checked={language === 'ru'} className="timetag-menu-item" onClick={() => selectCompactLanguage('ru')}>
              <CompactMenuRow icon={<GlobeIcon />} label={t('language.russian', { lng: 'ru' })} selected={language === 'ru'} />
            </button>
          </div> : <>
            {account.kind === 'loading' && <p className={styles.status} role="status">{t('profile.loadingStatus')}</p>}
            {account.kind === 'signed-out' && <div className={styles.authActions}>
              <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onSignIn)}><MenuRow icon={<SignInIcon />} title={t('profile.signIn')} /></button>
              <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onRegister)}><MenuRow icon={<SignUpIcon />} title={t('profile.signUp')} /></button>
            </div>}
            {(account.kind === 'unavailable' || retryPending) && <div className={styles.accountError} role="alert">
              <span>{t('header.accountMenu.unavailable')}</span>
              <button data-account-retry type="button" role="menuitem" className="timetag-menu-item" disabled={retryPending} aria-busy={retryPending || undefined} onClick={() => void retryAccount()}>{t('profile.tryAgain')}</button>
            </div>}
            {account.kind === 'ready' && <>
              <div className={styles.identity}>
                <span className={styles.avatar}><AccountAvatar account={account} /></span>
                <span><strong>{account.profile?.displayName ?? account.account.name ?? account.account.email}</strong><small>{account.account.email}</small></span>
              </div>
              <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onManageProfile)}><MenuRow icon={<UserIcon size="md" aria-hidden />} title={t('profile.editProfile')} /></button>
            </>}
            {compactHeaderControls && <div ref={compactControlsRef} className={styles.compactControls}>
              <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onOpenSettings)}><CompactMenuRow icon={<HeaderSettingsIcon size="sm" aria-hidden />} label={t('common.settings')} /></button>
              <button type="button" role="menuitem" className="timetag-menu-item" onClick={() => runAction(onOpenSounds)}><CompactMenuRow icon={<VolumeIcon size="sm" aria-hidden />} label={t('settings.notificationTabs.sounds')} /></button>
              <button ref={languageRootRef} type="button" role="menuitem" className="timetag-menu-item" onClick={() => setCompactView('language')}><CompactMenuRow icon={<GlobeIcon />} label={t('language.label')} detail={currentLanguageName} trailing={<span className={styles.chevron}><ChevronIcon /></span>} /></button>
            </div>}
            {accountError === 'sign-out' && <p className={styles.accountError} role="alert">{t('profile.signOutFailed')}</p>}
            {(account.kind === 'ready' || signOutPending) && <button data-account-sign-out type="button" role="menuitem" className={styles.signOut} disabled={signOutPending} aria-busy={signOutPending || undefined} onClick={() => void signOut()}>{signOutPending ? t('profile.working') : t('profile.signOut')}</button>}
          </>}
        </div>,
        portalRoot,
      )}
    </div>
  );
}
