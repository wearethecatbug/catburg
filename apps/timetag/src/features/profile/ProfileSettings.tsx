'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';

type Account = {
  id: string;
  email: string;
  emailVerified: boolean;
};

type AccountState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signed-out' }
  | { kind: 'ready'; account: Account };

type Notice = { kind: 'error' | 'status'; message: string } | null;
type ProfileTab = 'account' | 'security';

const ACCOUNT_CURRENT_URL = '/api/account/current';

interface ProfileSettingsProps {
  isOpen: boolean;
}

function isAccount(value: unknown): value is Account {
  if (!value || typeof value !== 'object') return false;
  const account = value as Record<string, unknown>;
  return typeof account.id === 'string'
    && typeof account.email === 'string'
    && typeof account.emailVerified === 'boolean';
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Account UI intentionally treats server account data as authoritative. */
export function ProfileSettings({ isOpen }: ProfileSettingsProps) {
  const [activeTab, setActiveTab] = useState<ProfileTab>('account');
  const [accountState, setAccountState] = useState<AccountState>({ kind: 'loading' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'sign-in' | 'register'>('sign-in');
  const [pendingAction, setPendingAction] = useState<'sign-in' | 'register' | 'resend' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const requestVersionRef = useRef(0);
  const accountRequestVersionRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);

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

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    void loadCurrentAccount(controller.signal);
    const refreshOnFocus = () => void loadCurrentAccount(undefined, true);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [isOpen, loadCurrentAccount]);

  useEffect(() => {
    if (isOpen) return;
    accountRequestVersionRef.current += 1;
    requestVersionRef.current += 1;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    setPendingAction(null);
    setEmail('');
    setPassword('');
    setNotice(null);
  }, [isOpen]);

  const submitCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction) return;
    if (!email || !password) {
      setNotice({ kind: 'error', message: 'Enter an email address and password.' });
      (!email ? emailRef : passwordRef).current?.focus();
      return;
    }
    if (mode === 'register' && (password.length < 12 || password.length > 256)) {
      setNotice({ kind: 'error', message: 'Use a password of 12 to 256 characters.' });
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
        body: JSON.stringify({ email: submittedEmail, password }),
        signal: controller.signal,
      });
      if (requestVersion !== requestVersionRef.current) return;
      setPassword('');
      if (submittedMode === 'register' && response.status === 202) {
        setNotice({ kind: 'status', message: 'If this address can be registered, a verification message is available in the local test channel.' });
      } else if (submittedMode === 'sign-in' && response.status === 204) {
        await loadCurrentAccount();
      } else {
        setNotice({ kind: 'error', message: submittedMode === 'sign-in' ? 'Sign-in could not be completed.' : 'Registration could not be completed.' });
      }
    } catch {
      if (requestVersion !== requestVersionRef.current) return;
      setNotice({ kind: 'error', message: 'The account source is unavailable. Try again.' });
    } finally {
      if (requestVersion === requestVersionRef.current) {
        actionAbortRef.current = null;
        setPassword('');
        setPendingAction(null);
      }
    }
  };

  const requestVerification = async () => {
    if (!email || pendingAction) return;
    const requestVersion = ++requestVersionRef.current;
    const submittedEmail = email;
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
        ? { kind: 'status', message: 'If verification is available for this address, a message was requested in the local test channel.' }
        : { kind: 'error', message: 'A verification request could not be completed.' });
    } catch {
      if (requestVersion !== requestVersionRef.current) return;
      setNotice({ kind: 'error', message: 'The account source is unavailable. Try again.' });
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

  return (
    <section className="timetag-settings-section" aria-labelledby="timetag-settings-profile-heading" id="timetag-settings-profile">
      <h3 id="timetag-settings-profile-heading">Profile</h3>
      <div role="tablist" aria-label="Profile settings" onKeyDown={onProfileTabKeyDown}>
        <button type="button" className="timetag-settings-inline-button" role="tab" id="timetag-profile-account-tab" tabIndex={activeTab === 'account' ? 0 : -1} aria-selected={activeTab === 'account'} aria-controls="timetag-profile-account-panel" onClick={() => setActiveTab('account')}>Account</button>
        <button type="button" className="timetag-settings-inline-button" role="tab" id="timetag-profile-security-tab" tabIndex={activeTab === 'security' ? 0 : -1} aria-selected={activeTab === 'security'} aria-controls="timetag-profile-security-panel" onClick={() => setActiveTab('security')}>Security</button>
      </div>
      <section role="tabpanel" id="timetag-profile-security-panel" aria-labelledby="timetag-profile-security-tab" hidden={activeTab !== 'security'}>
        <p className="timetag-settings-hint">Security controls for passwords, devices, and sessions are not available in this first account flow.</p>
      </section>
      <section role="tabpanel" id="timetag-profile-account-panel" aria-labelledby="timetag-profile-account-tab" hidden={activeTab !== 'account'}>
          {accountState.kind === 'loading' && <p className="timetag-settings-hint" role="status" aria-busy="true">Loading account status…</p>}
          {accountState.kind === 'unavailable' && <div role="alert"><p className="timetag-settings-hint">Account status is unavailable.</p><button type="button" className="timetag-settings-inline-button" onClick={() => void loadCurrentAccount()}>Try again</button></div>}
          {accountState.kind === 'ready' && <div className="timetag-settings-group"><p className="timetag-settings-hint">Email: {accountState.account.email}</p><p className="timetag-settings-hint" role="status">{accountState.account.emailVerified ? 'Email verified.' : 'Email verification is pending.'}</p></div>}
          {accountState.kind === 'signed-out' && <div className="timetag-settings-group">
            <div role="group" aria-label="Account access"><button type="button" className="timetag-settings-inline-button" aria-pressed={mode === 'sign-in'} disabled={formBusy} onClick={() => { setMode('sign-in'); setNotice(null); }}>Sign in</button><button type="button" className="timetag-settings-inline-button" aria-pressed={mode === 'register'} disabled={formBusy} onClick={() => { setMode('register'); setNotice(null); }}>Register</button></div>
            <form onSubmit={submitCredentials} aria-busy={isCredentialPending}>
              <label className="timetag-settings-row"><span>Email</span><input ref={emailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
              <label className="timetag-settings-row"><span>Password</span><input ref={passwordRef} name="password" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} aria-describedby={mode === 'register' ? `timetag-profile-password-hint${errorId ? ` ${errorId}` : ''}` : errorId} disabled={formBusy} minLength={mode === 'register' ? 12 : undefined} maxLength={mode === 'register' ? 256 : undefined} required /></label>
              {mode === 'register' && <p id="timetag-profile-password-hint" className="timetag-settings-hint">Use 12 to 256 characters.</p>}
              <button type="submit" className="timetag-settings-inline-button" disabled={isCredentialPending}>{isCredentialPending ? 'Working…' : mode === 'register' ? 'Register' : 'Sign in'}</button>
            </form>
            {mode === 'register' && <button type="button" className="timetag-settings-inline-button" aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null || !email} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? 'Requesting…' : 'Request verification'}</button>}
          </div>}
          {notice && <p id={errorId} className="timetag-settings-hint" role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
      </section>
    </section>
  );
}
