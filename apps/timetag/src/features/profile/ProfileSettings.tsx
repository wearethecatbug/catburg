'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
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

type AccountCapabilities = {
  passwordReset: boolean;
};

type AccountState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signed-out'; capabilities: AccountCapabilities }
  | { kind: 'ready'; account: Account; capabilities: AccountCapabilities };

type Notice = { kind: 'error' | 'status'; message: string } | null;
type ProfileTab = 'account' | 'security';
type CurrentAccountRefresh = 'ready' | 'signed-out' | 'unavailable' | 'superseded';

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

function readCapabilities(value: unknown): AccountCapabilities {
  if (!value || typeof value !== 'object') return { passwordReset: false };
  const capabilities = value as Record<string, unknown>;
  return { passwordReset: capabilities.passwordReset === true };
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
  const [mode, setMode] = useState<'sign-in' | 'register' | 'password-reset'>('sign-in');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pendingAction, setPendingAction] = useState<'sign-in' | 'register' | 'reset' | 'resend' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [registrationOutcome, setRegistrationOutcome] = useState<'delivered' | 'delivery-unavailable' | null>(null);
  const [credentialFocusTarget, setCredentialFocusTarget] = useState<'email' | 'name' | null>(null);
  const settingsEmailRef = useRef<HTMLInputElement>(null);
  const modalEmailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const requestVersionRef = useRef(0);
  const accountRequestVersionRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const accountModalRef = useRef<HTMLDialogElement>(null);
  const accountBackdropPointerIdRef = useRef<number | null>(null);
  const modalOutcomeActionRef = useRef<HTMLButtonElement>(null);
  const modalInitialFocusDoneRef = useRef(false);
  const credentialModeRef = useRef(mode);
  const assignModalEmailRef = useCallback((node: HTMLInputElement | null) => {
    modalEmailRef.current = node;
    if (!node || !accountModalOpen || (mode !== 'sign-in' && mode !== 'password-reset') || modalInitialFocusDoneRef.current) return;
    requestAnimationFrame(() => {
      if ((credentialModeRef.current !== 'sign-in' && credentialModeRef.current !== 'password-reset') || modalInitialFocusDoneRef.current || !accountModalRef.current?.open) return;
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
    if (mode !== 'password-reset') return;
    if (accountState.kind === 'signed-out' && accountState.capabilities.passwordReset) return;
    setMode('sign-in');
    setNotice(null);
    setPassword('');
    setPasswordVisible(false);
  }, [accountState, mode]);

  useEffect(() => {
    if (!accountModalOpen) modalInitialFocusDoneRef.current = false;
  }, [accountModalOpen]);

  const loadCurrentAccount = useCallback(async (signal?: AbortSignal, preserveSignedOut = false): Promise<CurrentAccountRefresh> => {
    const requestVersion = ++accountRequestVersionRef.current;
    setAccountState((current) => current.kind === 'signed-out' && preserveSignedOut ? current : { kind: 'loading' });
    try {
      const response = await fetch(ACCOUNT_CURRENT_URL, { signal, cache: 'no-store' });
      const body = await readJson(response);
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return 'superseded';
      if (!response.ok || !body || typeof body !== 'object' || !('account' in body)) {
        setAccountState({ kind: 'unavailable' });
        return 'unavailable';
      }
      const current = (body as { account: unknown; capabilities?: unknown }).account;
      const capabilities = readCapabilities((body as { capabilities?: unknown }).capabilities);
      if (current === null) {
        setAccountState({ kind: 'signed-out', capabilities });
        return 'signed-out';
      }
      if (isAccount(current)) {
        setAccountState({ kind: 'ready', account: current, capabilities });
        return 'ready';
      }
      setAccountState({ kind: 'unavailable' });
      return 'unavailable';
    } catch {
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return 'superseded';
      setAccountState({ kind: 'unavailable' });
      return 'unavailable';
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
    setRegistrationOutcome(null);
    setCredentialFocusTarget(null);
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
    if (accountModalOpen && accountState.kind === 'ready' && registrationOutcome === null) onAccountModalClose?.();
  }, [accountModalOpen, accountState.kind, onAccountModalClose, registrationOutcome]);

  useEffect(() => {
    if (!isOpen || !focusRequest) return;
    setActiveTab('account');
    if (focusRequest !== 'profile' && mode !== focusRequest) {
      requestVersionRef.current += 1;
      actionAbortRef.current?.abort();
      actionAbortRef.current = null;
      setPendingAction(null);
      setMode(focusRequest);
      setNotice(null);
      setCredentialFocusTarget(focusRequest === 'register' ? 'name' : 'email');
      return;
    }
    const focusTarget = focusRequest === 'profile'
      ? document.getElementById('timetag-profile-account-tab')
      : focusRequest === 'register' ? nameRef.current : (accountModalOpen ? modalEmailRef : settingsEmailRef).current;
    if (!focusTarget) return;
    focusTarget.focus();
    onFocusRequestHandled?.();
  }, [accountModalOpen, accountState.kind, focusRequest, isOpen, mode, onFocusRequestHandled]);

  useLayoutEffect(() => {
    if (!isOpen || !credentialFocusTarget) return;
    const target = credentialFocusTarget === 'name'
      ? nameRef.current
      : (accountModalOpen ? modalEmailRef : settingsEmailRef).current;
    target?.focus();
    setCredentialFocusTarget(null);
    onFocusRequestHandled?.();
  }, [accountModalOpen, credentialFocusTarget, isOpen, onFocusRequestHandled]);

  const submitCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction) return;
    if (!email || !password || (mode === 'register' && !name.trim())) {
      setNotice({ kind: 'error', message: mode === 'register' ? t('profile.enterRegistrationFields') : t('profile.enterCredentials') });
      (!name.trim() && mode === 'register' ? nameRef : !email ? (accountModalOpen ? modalEmailRef : settingsEmailRef) : passwordRef).current?.focus();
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
    const cloudRegistration = submittedMode === 'register'
      && accountState.kind === 'signed-out'
      && accountState.capabilities.passwordReset;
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
      const responseBody = await readJson(response);
      if (requestVersion !== requestVersionRef.current) return;
      setPassword('');
      if (submittedMode === 'register' && response.status === 201) {
        const deliveryUnavailable = responseBody
          && typeof responseBody === 'object'
          && (responseBody as { state?: unknown }).state === 'verification-unavailable';
        const registrationNotice = { kind: deliveryUnavailable ? 'error' as const : 'status' as const, message: t(deliveryUnavailable ? 'profile.verificationDeliveryFailed' : 'profile.verificationEmailSent') };
        if (accountModalOpen) setRegistrationOutcome(deliveryUnavailable ? 'delivery-unavailable' : 'delivered');
        setNotice(registrationNotice);
        await loadCurrentAccount();
        if (requestVersion !== requestVersionRef.current) return;
      } else if (submittedMode === 'register' && response.status === 202) {
        setNotice({ kind: 'status', message: t(cloudRegistration ? 'profile.registrationContinue' : 'profile.verificationRequested') });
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
    const signedInAccount = accountState.kind === 'ready'
      && !accountState.account.emailVerified
      && accountState.capabilities.passwordReset
      ? accountState.account
      : null;
    const signedInResend = signedInAccount !== null;
    if (registrationOutcome && !signedInResend) return;
    if ((!submittedEmail && !signedInResend) || pendingAction) return;
    const requestVersion = ++requestVersionRef.current;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setPendingAction('resend');
    setNotice(null);
    try {
      const response = await fetch('/api/account/verification/request', signedInAccount
        ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ expectedAccountId: signedInAccount.id }),
          signal: controller.signal,
        }
        : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ email: submittedEmail }),
          signal: controller.signal,
        });
      if (requestVersion !== requestVersionRef.current) return;
      if (response.status === 202) {
        if (signedInResend && registrationOutcome === 'delivery-unavailable') setRegistrationOutcome('delivered');
        setNotice({ kind: 'status', message: t(signedInResend ? 'profile.verificationEmailSent' : 'profile.verificationRequested') });
      } else if (signedInResend && response.status === 401) {
        setRegistrationOutcome(null);
        const refreshedAccount = await loadCurrentAccount();
        if (requestVersion !== requestVersionRef.current) return;
        if (refreshedAccount === 'signed-out') setNotice({ kind: 'error', message: t('profile.sessionExpired') });
      } else if (response.status === 429) {
        setNotice({ kind: 'error', message: t('profile.verificationRateLimited') });
      } else if (response.status === 503) {
        setNotice({ kind: 'error', message: t('profile.accountUnavailable') });
      } else {
        setNotice({ kind: 'error', message: t('profile.verificationFailed') });
      }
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

  const requestPasswordReset = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!email || pendingAction) {
      (accountModalOpen ? modalEmailRef : settingsEmailRef).current?.focus();
      return;
    }
    const requestVersion = ++requestVersionRef.current;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setPendingAction('reset');
    setNotice(null);
    try {
      const response = await fetch('/api/account/password/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ email: email.trim() }),
        signal: controller.signal,
      });
      if (requestVersion !== requestVersionRef.current) return;
      if (response.status === 202) setNotice({ kind: 'status', message: t('profile.passwordResetRequested') });
      else if (response.status === 429) setNotice({ kind: 'error', message: t('profile.passwordResetRateLimited') });
      else if (response.status === 400) setNotice({ kind: 'error', message: t('profile.enterValidEmail') });
      else setNotice({ kind: 'error', message: t('profile.accountUnavailable') });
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

  const isCredentialPending = pendingAction === 'sign-in' || pendingAction === 'register' || pendingAction === 'reset';
  const formBusy = pendingAction !== null;
  const errorId = notice?.kind === 'error' ? 'timetag-profile-error' : undefined;
  const isCloudAccountMode = (accountState.kind === 'signed-out' || accountState.kind === 'ready') && accountState.capabilities.passwordReset;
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

  const selectCredentialMode = (nextMode: 'sign-in' | 'register' | 'password-reset') => {
    if (formBusy) return;
    onFocusRequestHandled?.();
    setMode(nextMode);
    setNotice(null);
    setPassword('');
    setPasswordVisible(false);
    setCredentialFocusTarget(nextMode === 'register' ? 'name' : 'email');
  };

  const closeAccountSurface = () => {
    requestVersionRef.current += 1;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    setPendingAction(null);
    setNotice(null);
    setRegistrationOutcome(null);
    setCredentialFocusTarget(null);
    onAccountModalClose?.();
  };

  useEffect(() => {
    if (!accountModalOpen || !registrationOutcome) return;
    const frame = requestAnimationFrame(() => modalOutcomeActionRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [accountModalOpen, registrationOutcome]);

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
    const canResetPassword = accountState.kind === 'signed-out' && accountState.capabilities.passwordReset;
    const secondaryActionClass = modal
      ? `timetag-account-resend ${styles.modalRecoveryAction}`
      : `timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction} ${styles.recoveryAction}`;
    if (mode === 'password-reset') {
      return (
        <>
          <form className={modal ? 'timetag-account-form' : styles.credentialForm} onSubmit={requestPasswordReset} aria-busy={pendingAction === 'reset'}>
            <p className={modal ? 'timetag-account-notice' : styles.note}>{t('profile.passwordResetHint')}</p>
            <label className={fieldClass}><span>{t('profile.email')}</span><input className={inputClass} ref={modal ? assignModalEmailRef : settingsEmailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
            <button type="submit" className={modal ? 'timetag-account-submit' : `timetag-settings-inline-button ${styles.authControl} ${styles.primaryAction}`} disabled={pendingAction === 'reset'}>{pendingAction === 'reset' ? t('profile.working') : t('profile.sendPasswordReset')}</button>
          </form>
          <button type="button" className={secondaryActionClass} disabled={formBusy} onClick={() => selectCredentialMode('sign-in')}>{t('profile.backToSignIn')}</button>
          {notice && <p id={errorId} className={modal ? 'timetag-account-notice' : `${styles.note} ${notice.kind === 'error' ? styles.alertNote : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
        </>
      );
    }
    return (
      <>
        <div className={modal ? 'timetag-account-tabs' : styles.credentialTabs} role="tablist" aria-label={t('header.accountAccess')} onKeyDown={onCredentialTabKeyDown}>
          <button type="button" className={modal ? 'timetag-account-tab' : `timetag-settings-inline-button ${styles.authControl}`} role="tab" id="timetag-account-sign-in-tab" tabIndex={selectedMode === 'sign-in' ? 0 : -1} aria-selected={selectedMode === 'sign-in'} aria-controls="timetag-account-credentials" disabled={formBusy} onClick={() => selectCredentialMode('sign-in')}>{t('profile.signInTab')}</button>
          <button type="button" className={modal ? 'timetag-account-tab' : `timetag-settings-inline-button ${styles.authControl}`} role="tab" id="timetag-account-sign-up-tab" tabIndex={selectedMode === 'register' ? 0 : -1} aria-selected={selectedMode === 'register'} aria-controls="timetag-account-credentials" disabled={formBusy} onClick={() => selectCredentialMode('register')}>{t('profile.signUp')}</button>
        </div>
        <form className={modal ? 'timetag-account-form' : styles.credentialForm} role="tabpanel" id="timetag-account-credentials" aria-labelledby={selectedMode === 'sign-in' ? 'timetag-account-sign-in-tab' : 'timetag-account-sign-up-tab'} onSubmit={submitCredentials} aria-busy={isCredentialPending}>
          {mode === 'register' && <label className={fieldClass}><span>{t('profile.name')}</span><input className={inputClass} ref={nameRef} name="name" type="text" autoComplete="name" maxLength={80} value={name} onChange={(event) => setName(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>}
          <label className={fieldClass}><span>{t('profile.email')}</span><input className={inputClass} ref={modal ? assignModalEmailRef : settingsEmailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
          <label className={fieldClass}><span>{t('profile.password')}</span><span className={modal ? 'timetag-account-password' : undefined}><input className={inputClass} ref={passwordRef} name="password" type={passwordVisible ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} aria-describedby={mode === 'register' ? `timetag-profile-password-hint${errorId ? ` ${errorId}` : ''}` : errorId} disabled={formBusy} minLength={mode === 'register' ? 12 : undefined} maxLength={mode === 'register' ? 256 : undefined} required />{modal && <button type="button" className="timetag-account-password-toggle" aria-label={passwordVisible ? t('profile.hidePassword') : t('profile.showPassword')} aria-pressed={passwordVisible} disabled={formBusy} onClick={() => setPasswordVisible((visible) => !visible)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.3-5.5 9.5-5.5S21.5 12 21.5 12 18.2 17.5 12 17.5 2.5 12 2.5 12Z" />{passwordVisible ? <path d="M4 4l16 16" /> : <circle cx="12" cy="12" r="2.5" />}</svg></button>}</span></label>
          {mode === 'register' && <p id="timetag-profile-password-hint" className={modal ? 'timetag-account-hint' : 'timetag-settings-hint'}>{t('profile.passwordHint')}</p>}
          <button type="submit" className={modal ? 'timetag-account-submit' : `timetag-settings-inline-button ${styles.authControl} ${styles.primaryAction}`} disabled={isCredentialPending}>{isCredentialPending ? t('profile.working') : mode === 'register' ? t('profile.createAccount') : t('profile.signIn')}</button>
        </form>
        {mode === 'sign-in' && canResetPassword && <button type="button" className={secondaryActionClass} disabled={formBusy} onClick={() => selectCredentialMode('password-reset')}>{t('profile.forgotPassword')}</button>}
        {mode === 'register' && email.trim() && !canResetPassword && <button type="button" className={secondaryActionClass} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.requestVerification')}</button>}
        {notice && <p id={errorId} className={modal ? 'timetag-account-notice' : `${styles.note} ${notice.kind === 'error' ? styles.alertNote : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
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
        {accountState.kind === 'unavailable' ? (
          <p className={`${styles.note} ${styles.alertNote}`} role="alert">{t('profile.unavailable')}</p>
        ) : (
          <p className={styles.note}>{t(isCloudAccountMode ? 'profile.securityCloudHelp' : 'profile.securityUnavailable')}</p>
        )}
      </section>
      <section className={styles.panel} role="tabpanel" id="timetag-profile-account-panel" aria-labelledby="timetag-profile-account-tab" hidden={activeTab !== 'account'}>
          {accountState.kind === 'loading' && <p className={styles.note} role="status" aria-busy="true">{t('profile.loadingStatus')}</p>}
          {accountState.kind === 'unavailable' && <div className={styles.stateAction} role="alert"><p className={`${styles.note} ${styles.alertNote}`}>{t('profile.unavailable')}</p><div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction}`} onClick={() => void loadCurrentAccount()}>{t('profile.tryAgain')}</button></div></div>}
          {accountState.kind === 'ready' && <div className={styles.profileRows}>{accountState.account.name && <p className={styles.accountRow}>{t('profile.name')}: {accountState.account.name}</p>}<p className={styles.accountRow}>{t('profile.email')}: {accountState.account.email}</p><p className={styles.accountRow} role="status">{accountState.account.emailVerified ? t('profile.verified') : t('profile.verificationPending')}</p>{!accountState.account.emailVerified && accountState.capabilities.passwordReset && <div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction}`} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.resendVerification')}</button></div>}{notice && <p id={errorId} className={`${styles.note} ${notice.kind === 'error' ? styles.alertNote : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}</div>}
          {accountState.kind === 'signed-out' && <div className={styles.credentials}>{!accountModalOpen && credentialForm('settings')}</div>}
      </section>
      {mounted && accountModalHost && createPortal(<dialog ref={accountModalRef} className="timetag-account-dialog" aria-labelledby="timetag-account-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeAccountSurface(); } }} onPointerDown={(event) => {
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
        if (samePointer && bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) { event.preventDefault(); closeAccountSurface(); }
      }} onClose={() => closeAccountSurface()} onCancel={(event) => { event.preventDefault(); closeAccountSurface(); }}>
        <div className="timetag-account-header"><h2 id="timetag-account-title">{t('profile.accountTitle')}</h2><button type="button" className="timetag-account-close" onClick={closeAccountSurface} aria-label={t('profile.closeAccount')}>×</button></div>
        {accountState.kind === 'loading' && <p className="timetag-account-notice" role="status" aria-busy="true">{t('profile.loadingStatus')}</p>}
        {accountState.kind === 'unavailable' && <div role="alert"><p className="timetag-account-notice">{t('profile.unavailable')}</p><button type="button" className="timetag-account-resend" onClick={() => void loadCurrentAccount()}>{t('profile.tryAgain')}</button></div>}
        {accountState.kind === 'signed-out' && !registrationOutcome && credentialForm('modal')}
        {registrationOutcome && <div className={styles.modalOutcome}>
          {notice && <p className="timetag-account-notice" role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
          {registrationOutcome === 'delivery-unavailable' && accountState.kind === 'ready' && accountState.capabilities.passwordReset && !accountState.account.emailVerified && <button type="button" className={`timetag-account-resend ${styles.modalRecoveryAction}`} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.resendVerification')}</button>}
          <button ref={modalOutcomeActionRef} type="button" className={`timetag-account-resend ${styles.modalRecoveryAction}`} onClick={closeAccountSurface}>{t('common.close')}</button>
        </div>}
      </dialog>, accountModalHost)}
    </section>
  );
});
