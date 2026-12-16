'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import styles from './ProfileSettings.module.css';

type Account = {
  id: string;
  email: string;
  emailVerified: boolean;
  name?: string;
};

type AccountState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signed-out' }
  | { kind: 'ready'; account: Account };

type Notice = { kind: 'error' | 'status'; message: string } | null;
type ProfileTab = 'account' | 'security';

const ACCOUNT_CURRENT_URL = '/api/account/current';

export type ProfileAccountState =
  | { kind: 'loading' | 'unavailable' | 'signed-out' }
  | { kind: 'ready'; account: Pick<Account, 'name' | 'email' | 'emailVerified'> };

export interface ProfileSettingsHandle {
  refreshAccount: () => void;
}

interface ProfileSettingsProps {
  isOpen: boolean;
  onAccountStateChange?: (state: ProfileAccountState) => void;
  focusRequest?: 'sign-in' | 'register' | 'profile' | null;
  onFocusRequestHandled?: () => void;
  accountModalOpen?: boolean;
  accountModalHost?: HTMLElement | null;
  onAccountModalClose?: () => void;
}

function isAccount(value: unknown): value is Account {
  if (!value || typeof value !== 'object') return false;
  const account = value as Record<string, unknown>;
  return typeof account.id === 'string'
    && typeof account.email === 'string'
    && typeof account.emailVerified === 'boolean'
    && (account.name === undefined || typeof account.name === 'string');
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Account UI intentionally treats server account data as authoritative. */
export const ProfileSettings = forwardRef<ProfileSettingsHandle, ProfileSettingsProps>(function ProfileSettings({
  isOpen,
  onAccountStateChange,
  focusRequest,
  onFocusRequestHandled,
  accountModalOpen = false,
  accountModalHost = null,
  onAccountModalClose,
}, ref) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<ProfileTab>('account');
  const [accountState, setAccountState] = useState<AccountState>({ kind: 'loading' });
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'sign-in' | 'register'>('sign-in');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pendingAction, setPendingAction] = useState<'sign-in' | 'register' | 'resend' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const requestVersionRef = useRef(0);
  const accountRequestVersionRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const accountModalRef = useRef<HTMLDialogElement>(null);
  const accountBackdropPointerIdRef = useRef<number | null>(null);
  const modalInitialFocusDoneRef = useRef(false);
  const credentialModeRef = useRef(mode);
  const assignModalEmailRef = useCallback((node: HTMLInputElement | null) => {
    emailRef.current = node;
    if (!node || !accountModalOpen || mode !== 'sign-in' || modalInitialFocusDoneRef.current) return;
    requestAnimationFrame(() => {
      if (credentialModeRef.current !== 'sign-in' || modalInitialFocusDoneRef.current || !accountModalRef.current?.open) return;
      node.focus();
      modalInitialFocusDoneRef.current = true;
    });
  }, [accountModalOpen, mode]);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    credentialModeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    if (!accountModalOpen) modalInitialFocusDoneRef.current = false;
  }, [accountModalOpen]);

  const loadCurrentAccount = useCallback(async (signal?: AbortSignal, preserveSignedOut = false) => {
    const requestVersion = ++accountRequestVersionRef.current;
    setAccountState((current) => current.kind === 'signed-out' && preserveSignedOut ? current : { kind: 'loading' });
    try {
      const response = await fetch(ACCOUNT_CURRENT_URL, { signal, cache: 'no-store' });
      const body = await readJson(response);
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return;
      if (!response.ok || !body || typeof body !== 'object' || !('account' in body)) {
        setAccountState({ kind: 'unavailable' });
        return;
      }
      const current = (body as { account: unknown }).account;
      if (current === null) setAccountState({ kind: 'signed-out' });
      else if (isAccount(current)) setAccountState({ kind: 'ready', account: current });
      else setAccountState({ kind: 'unavailable' });
    } catch {
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return;
      setAccountState({ kind: 'unavailable' });
    }
  }, []);

  useImperativeHandle(ref, () => ({
    refreshAccount: () => void loadCurrentAccount(undefined, true),
  }), [loadCurrentAccount]);

  useEffect(() => {
    const controller = new AbortController();
    // The header needs the first account result before Settings is opened.
    void loadCurrentAccount(controller.signal, true);
    return () => controller.abort();
  }, [loadCurrentAccount]);

  useEffect(() => () => {
    accountRequestVersionRef.current += 1;
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    // A session can change while the account surface is closed. Keep the
    // opening read alive after close so its shared Header state settles; the
    // request generation makes any older reply stale.
    void loadCurrentAccount(undefined, true);
    const refreshOnFocus = () => void loadCurrentAccount(undefined, true);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [isOpen, loadCurrentAccount]);

  useEffect(() => {
    if (isOpen) return;
    requestVersionRef.current += 1;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    setPendingAction(null);
    setEmail('');
    setName('');
    setPassword('');
    setPasswordVisible(false);
    setNotice(null);
  }, [isOpen]);

  useEffect(() => {
    const dialog = accountModalRef.current;
    if (!dialog) return;
    if (accountModalOpen) {
      if (!dialog.open) dialog.showModal();
      return;
    }
    if (dialog.open) dialog.close();
  }, [accountModalOpen, accountState.kind]);

  useEffect(() => {
    if (accountState.kind === 'ready') {
      onAccountStateChange?.({ kind: 'ready', account: {
        name: accountState.account.name,
        email: accountState.account.email,
        emailVerified: accountState.account.emailVerified,
      } });
      return;
    }
    onAccountStateChange?.({ kind: accountState.kind });
  }, [accountState, onAccountStateChange]);

  useEffect(() => {
    if (accountModalOpen && accountState.kind === 'ready') onAccountModalClose?.();
  }, [accountModalOpen, accountState.kind, onAccountModalClose]);

  useEffect(() => {
    if (!isOpen || !focusRequest) return;
    setActiveTab('account');
    if (focusRequest !== 'profile' && mode !== focusRequest) {
      setMode(focusRequest);
      setNotice(null);
      return;
    }
    const focusTarget = focusRequest === 'profile'
      ? document.getElementById('timetag-profile-account-tab')
      : focusRequest === 'register' ? nameRef.current : emailRef.current;
    if (!focusTarget) return;
    focusTarget.focus();
    onFocusRequestHandled?.();
  }, [accountState.kind, focusRequest, isOpen, mode, onFocusRequestHandled]);

  const submitCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction) return;
    if (!email || !password || (mode === 'register' && !name.trim())) {
      setNotice({ kind: 'error', message: mode === 'register' ? t('profile.enterRegistrationFields') : t('profile.enterCredentials') });
      (!name.trim() && mode === 'register' ? nameRef : !email ? emailRef : passwordRef).current?.focus();
      return;
    }
    if (mode === 'register' && (password.length < 12 || password.length > 256)) {
      setNotice({ kind: 'error', message: t('profile.passwordHint') });
      passwordRef.current?.focus();
      return;
    }

    const action = mode === 'register' ? 'register' : 'login';
    const pendingKind = mode === 'register' ? 'register' : 'sign-in';
    const requestVersion = ++requestVersionRef.current;
    const submittedMode = mode;
    const submittedEmail = email;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setPendingAction(pendingKind);
    setNotice(null);
    try {
      const response = await fetch(`/api/account/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ email: submittedEmail, password, ...(submittedMode === 'register' ? { name: name.trim() } : {}) }),
        signal: controller.signal,
      });
      if (requestVersion !== requestVersionRef.current) return;
      setPassword('');
      if (submittedMode === 'register' && response.status === 202) {
        setNotice({ kind: 'status', message: t('profile.verificationRequested') });
      } else if (submittedMode === 'sign-in' && response.status === 204) {
        await loadCurrentAccount();
      } else {
        setNotice({ kind: 'error', message: submittedMode === 'sign-in' ? t('profile.signInFailed') : t('profile.registrationFailed') });
      }
    } catch {
      if (requestVersion !== requestVersionRef.current) return;
      setNotice({ kind: 'error', message: t('profile.accountUnavailable') });
    } finally {
      if (requestVersion === requestVersionRef.current) {
        actionAbortRef.current = null;
        setPassword('');
        setPendingAction(null);
      }
    }
  };

  const requestVerification = async () => {
    const submittedEmail = mode === 'register' ? email.trim() : '';
    if (!submittedEmail || pendingAction) return;
    const requestVersion = ++requestVersionRef.current;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setPendingAction('resend');
    setNotice(null);
    try {
      const response = await fetch('/api/account/verification/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ email: submittedEmail }),
        signal: controller.signal,
      });
      if (requestVersion !== requestVersionRef.current) return;
      setNotice(response.status === 202
        ? { kind: 'status', message: t('profile.verificationRequested') }
        : { kind: 'error', message: t('profile.verificationFailed') });
    } catch {
      if (requestVersion !== requestVersionRef.current) return;
      setNotice({ kind: 'error', message: t('profile.accountUnavailable') });
    } finally {
      if (requestVersion === requestVersionRef.current) {
        actionAbortRef.current = null;
        setPendingAction(null);
      }
    }
  };

  const isCredentialPending = pendingAction === 'sign-in' || pendingAction === 'register';
  const formBusy = pendingAction !== null;
  const errorId = notice?.kind === 'error' ? 'timetag-profile-error' : undefined;
  const switchProfileTab = (tab: ProfileTab) => {
    setActiveTab(tab);
    document.getElementById(`timetag-profile-${tab}-tab`)?.focus();
  };
  const onProfileTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Home') switchProfileTab('account');
    else if (event.key === 'End') switchProfileTab('security');
    else switchProfileTab(activeTab === 'account' ? 'security' : 'account');
  };

  const selectCredentialMode = (nextMode: 'sign-in' | 'register') => {
    if (formBusy) return;
    onFocusRequestHandled?.();
    setMode(nextMode);
    setNotice(null);
    setPassword('');
    setPasswordVisible(false);
    requestAnimationFrame(() => (nextMode === 'register' ? nameRef.current : emailRef.current)?.focus());
  };

  const onCredentialTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextMode = event.key === 'Home' ? 'sign-in'
      : event.key === 'End' ? 'register'
      : mode === 'sign-in' ? 'register' : 'sign-in';
    const tablist = event.currentTarget;
    selectCredentialMode(nextMode);
    requestAnimationFrame(() => tablist.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  };

  const credentialForm = (surface: 'settings' | 'modal') => {
    const modal = surface === 'modal';
    const selectedMode = mode === 'sign-in' ? 'sign-in' : 'register';
    const fieldClass = modal ? 'timetag-account-field' : `timetag-settings-row ${styles.settingsField}`;
    const inputClass = modal ? 'timetag-account-input' : styles.settingsInput;
    return (
      <>
        <div className={modal ? 'timetag-account-tabs' : styles.credentialTabs} role="tablist" aria-label={t('header.accountAccess')} onKeyDown={onCredentialTabKeyDown}>
          <button type="button" className={modal ? 'timetag-account-tab' : `timetag-settings-inline-button ${styles.authControl}`} role="tab" id="timetag-account-sign-in-tab" tabIndex={selectedMode === 'sign-in' ? 0 : -1} aria-selected={selectedMode === 'sign-in'} aria-controls="timetag-account-credentials" disabled={formBusy} onClick={() => selectCredentialMode('sign-in')}>{t('profile.signInTab')}</button>
          <button type="button" className={modal ? 'timetag-account-tab' : `timetag-settings-inline-button ${styles.authControl}`} role="tab" id="timetag-account-sign-up-tab" tabIndex={selectedMode === 'register' ? 0 : -1} aria-selected={selectedMode === 'register'} aria-controls="timetag-account-credentials" disabled={formBusy} onClick={() => selectCredentialMode('register')}>{t('profile.signUp')}</button>
        </div>
        <form className={modal ? 'timetag-account-form' : styles.credentialForm} role="tabpanel" id="timetag-account-credentials" aria-labelledby={selectedMode === 'sign-in' ? 'timetag-account-sign-in-tab' : 'timetag-account-sign-up-tab'} onSubmit={submitCredentials} aria-busy={isCredentialPending}>
          {mode === 'register' && <label className={fieldClass}><span>{t('profile.name')}</span><input className={inputClass} ref={nameRef} name="name" type="text" autoComplete="name" maxLength={80} value={name} onChange={(event) => setName(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>}
          <label className={fieldClass}><span>{t('profile.email')}</span><input className={inputClass} ref={modal ? assignModalEmailRef : emailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
          <label className={fieldClass}><span>{t('profile.password')}</span><span className={modal ? 'timetag-account-password' : undefined}><input className={inputClass} ref={passwordRef} name="password" type={passwordVisible ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} aria-describedby={mode === 'register' ? `timetag-profile-password-hint${errorId ? ` ${errorId}` : ''}` : errorId} disabled={formBusy} minLength={mode === 'register' ? 12 : undefined} maxLength={mode === 'register' ? 256 : undefined} required />{modal && <button type="button" className="timetag-account-password-toggle" aria-label={passwordVisible ? t('profile.hidePassword') : t('profile.showPassword')} aria-pressed={passwordVisible} disabled={formBusy} onClick={() => setPasswordVisible((visible) => !visible)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.3-5.5 9.5-5.5S21.5 12 21.5 12 18.2 17.5 12 17.5 2.5 12 2.5 12Z" />{passwordVisible ? <path d="M4 4l16 16" /> : <circle cx="12" cy="12" r="2.5" />}</svg></button>}</span></label>
          {mode === 'register' && <p id="timetag-profile-password-hint" className={modal ? 'timetag-account-hint' : 'timetag-settings-hint'}>{t('profile.passwordHint')}</p>}
          <button type="submit" className={modal ? 'timetag-account-submit' : `timetag-settings-inline-button ${styles.authControl}`} disabled={isCredentialPending}>{isCredentialPending ? t('profile.working') : mode === 'register' ? t('profile.createAccount') : t('profile.signIn')}</button>
        </form>
        {mode === 'register' && email.trim() && <button type="button" className={modal ? 'timetag-account-resend' : `timetag-settings-inline-button ${styles.authControl}`} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.requestVerification')}</button>}
        {notice && <p id={errorId} className={modal ? 'timetag-account-notice' : `timetag-settings-hint ${styles.notice}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
      </>
    );
  };

  return (
    <section className={`timetag-settings-section ${styles.profile}`} id="timetag-settings-profile">
      <div className={styles.profileTabs} role="tablist" aria-label={t('settings.sections.profile')} onKeyDown={onProfileTabKeyDown}>
        <button type="button" className={`timetag-settings-inline-button ${styles.profileTab}`} role="tab" id="timetag-profile-account-tab" tabIndex={activeTab === 'account' ? 0 : -1} aria-selected={activeTab === 'account'} aria-controls="timetag-profile-account-panel" onClick={() => setActiveTab('account')}>{t('profile.account')}</button>
        <button type="button" className={`timetag-settings-inline-button ${styles.profileTab}`} role="tab" id="timetag-profile-security-tab" tabIndex={activeTab === 'security' ? 0 : -1} aria-selected={activeTab === 'security'} aria-controls="timetag-profile-security-panel" onClick={() => setActiveTab('security')}>{t('profile.security')}</button>
      </div>
      <section className={styles.panel} role="tabpanel" id="timetag-profile-security-panel" aria-labelledby="timetag-profile-security-tab" hidden={activeTab !== 'security'}>
        <p className={`timetag-settings-hint ${styles.panelHint}`}>{t('profile.securityUnavailable')}</p>
      </section>
      <section className={styles.panel} role="tabpanel" id="timetag-profile-account-panel" aria-labelledby="timetag-profile-account-tab" hidden={activeTab !== 'account'}>
          {accountState.kind === 'loading' && <p className={`timetag-settings-hint ${styles.panelHint}`} role="status" aria-busy="true">{t('profile.loadingStatus')}</p>}
          {accountState.kind === 'unavailable' && <div className={styles.stateAction} role="alert"><p className={`timetag-settings-hint ${styles.panelHint}`}>{t('profile.unavailable')}</p><button type="button" className={`timetag-settings-inline-button ${styles.authControl}`} onClick={() => void loadCurrentAccount()}>{t('profile.tryAgain')}</button></div>}
          {accountState.kind === 'ready' && <div className={`timetag-settings-group ${styles.accountSummary}`}>{accountState.account.name && <p className={`timetag-settings-hint ${styles.accountRow}`}>{t('profile.name')}: {accountState.account.name}</p>}<p className={`timetag-settings-hint ${styles.accountRow}`}>{t('profile.email')}: {accountState.account.email}</p><p className={`timetag-settings-hint ${styles.accountRow}`} role="status">{accountState.account.emailVerified ? t('profile.verified') : t('profile.verificationPending')}</p></div>}
          {accountState.kind === 'signed-out' && <div className={`timetag-settings-group ${styles.credentials}`}>{!accountModalOpen && credentialForm('settings')}</div>}
      </section>
      {mounted && accountModalHost && createPortal(<dialog ref={accountModalRef} className="timetag-account-dialog" aria-labelledby="timetag-account-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onAccountModalClose?.(); } }} onPointerDown={(event) => {
        const dialog = accountModalRef.current;
        const bounds = dialog?.getBoundingClientRect();
        const onBackdrop = event.target === event.currentTarget && bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom);
        accountBackdropPointerIdRef.current = onBackdrop && event.button === 0 ? event.pointerId : null;
        if (onBackdrop) event.preventDefault();
      }} onPointerUp={(event) => {
        const dialog = accountModalRef.current;
        const bounds = dialog?.getBoundingClientRect();
        const samePointer = accountBackdropPointerIdRef.current === event.pointerId;
        accountBackdropPointerIdRef.current = null;
        if (samePointer && bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) { event.preventDefault(); onAccountModalClose?.(); }
      }} onClose={() => onAccountModalClose?.()} onCancel={(event) => { event.preventDefault(); onAccountModalClose?.(); }}>
        <div className="timetag-account-header"><h2 id="timetag-account-title">{t('profile.accountTitle')}</h2><button type="button" className="timetag-account-close" onClick={() => onAccountModalClose?.()} aria-label={t('profile.closeAccount')}>×</button></div>
        {accountState.kind === 'loading' && <p className="timetag-account-notice" role="status" aria-busy="true">{t('profile.loadingStatus')}</p>}
        {accountState.kind === 'unavailable' && <div role="alert"><p className="timetag-account-notice">{t('profile.unavailable')}</p><button type="button" className="timetag-account-resend" onClick={() => void loadCurrentAccount()}>{t('profile.tryAgain')}</button></div>}
        {accountState.kind === 'signed-out' && credentialForm('modal')}
      </dialog>, accountModalHost)}
    </section>
  );
});
