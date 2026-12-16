'use client';

import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { UserIcon } from '@/shared';
import { moveMenuItemFocus, resolvePlannerPortalHost, useMenuPlacement } from '@/shared/ui/useMenuPlacement';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';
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
}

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

function canHover() {
  return typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

export function AccountMenu({ account, triggerRef: externalTriggerRef, dismissSignal, suppressHover, onRequestExplicitOpen, onRequestRefresh, onSignIn, onRegister, onManageProfile }: AccountMenuProps) {
  const { t } = useTranslation();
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
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus());
  }, [menuRef]);

  useEffect(() => {
    if (!isOpen || style.visibility !== 'visible' || !focusFreshAction.current || account.kind === 'loading') return;
    const activeElement = document.activeElement;
    if (activeElement !== triggerRef.current && !menuRef.current?.contains(activeElement)) {
      focusFreshAction.current = false;
      return;
    }
    const menuItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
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
    if (account.kind === 'loading') return;

    const replacement = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    focusedAction.current = null;
    replacement?.focus();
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

  return (
    <div className={styles.root} onPointerEnter={(event) => {
      if (event.pointerType === 'mouse' && !suppressHover && canHover()) open(true);
    }} onPointerLeave={scheduleHoverClose}>
      <button
        ref={setTrigger}
        type="button"
        className="timetag-menu-trigger"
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
          } else if (account.kind === 'loading') {
            focusFreshAction.current = true;
          } else {
            focusFirstAction();
          }
        }}
      >
        <UserIcon size="md" aria-hidden />
      </button>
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
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>("button[role='menuitem']");
            if (action && menuRef.current?.contains(action)) focusedAction.current = action;
          }}
          onBlurCapture={(event) => {
            const action = (event.target as HTMLElement).closest<HTMLButtonElement>("button[role='menuitem']");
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
        </div>,
        portalRoot,
      )}
    </div>
  );
}
