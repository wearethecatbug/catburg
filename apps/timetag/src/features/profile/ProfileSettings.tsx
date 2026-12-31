'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { profileEditorMessages, profilePushRecoveryMessages } from '@/features/language/translations';
import { ProfileSyncIntegration } from './GuestTransferDialog';
import {
  ACCOUNT_CURRENT_URL, SESSION_CONTRACT_HEADER, PublicationReadbackNeeded, SignInAdmissionTimeout,
  dispatchProfileCredentials, quarantinePush, readAccountAdmission, readPushStatus, readSessionGeneration, samePushEffect,
} from './sessionTransition';
import type { AccountAdmission, PushEffectReference } from './sessionTransition';
import styles from './ProfileSettings.module.css';

type Account = {
  id: string;
  email: string;
  emailVerified: boolean;
  name?: string;
};

type AccountCapabilities = {
  passwordReset: boolean;
  sync: boolean;
  sessionProof: 'local-v1' | 'firebase-dev-v1' | 'firebase-production-v1' | null;
};

export type ProfileAvatar = { kind: 'initials' } | { kind: 'preset'; id: 'sun' | 'moon' | 'leaf' | 'star' };
type Avatar = ProfileAvatar;
type AccountProfile = { displayName: string; nickname?: string; firstName?: string; lastName?: string; avatar: Avatar; revision: string };
type ProfileDraft = AccountProfile;

type AccountState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signed-out'; capabilities: AccountCapabilities; admission: AccountAdmission; credentialLost: boolean }
  | {
      kind: 'ready';
      account: Account;
      capabilities: AccountCapabilities;
      admission: AccountAdmission;
      generation: string | null;
      requiresLogoutGeneration: boolean;
      syncSessionGeneration: number;
      profile?: AccountProfile;
    };

type Notice = { kind: 'error' | 'status'; message: string; retrySignIn?: boolean; recoverPublication?: boolean; probePushRecovery?: boolean } | null;
type ProfileTab = 'account' | 'security';
type RecoveryFocusRequest = {
  target: 'trigger' | 'submit';
  accountModalOpen: boolean;
  requestVersion: number;
};
export type CurrentAccountRefresh = 'ready' | 'signed-out' | 'unavailable' | 'superseded';

export type ProfileAccountState =
  | { kind: 'loading' | 'unavailable' }
  | { kind: 'signed-out'; admission: AccountAdmission; credentialLost: boolean }
  | { kind: 'ready'; account: Pick<Account, 'id' | 'name' | 'email' | 'emailVerified'>; admission: AccountAdmission; generation: string | null; profile?: Pick<AccountProfile, 'displayName' | 'avatar'> };

interface CredentialReadback {
  expectedGeneration: string | null;
  confirm: () => void;
}

export interface ProfileSettingsHandle {
  refreshAccount: () => Promise<CurrentAccountRefresh>;
  logout: () => Promise<boolean>;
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
  if (!value || typeof value !== 'object') return { passwordReset: false, sync: false, sessionProof: null };
  const capabilities = value as Record<string, unknown>;
  const proof = capabilities.sessionProof;
  return {
    passwordReset: capabilities.passwordReset === true,
    sync: capabilities.sync === true,
    sessionProof: proof === 'local-v1' || proof === 'firebase-dev-v1' || proof === 'firebase-production-v1' ? proof : null,
  };
}

function hasVerifiedSyncSession(account: Account, capabilities: AccountCapabilities): boolean {
  return account.emailVerified
    && account.id.trim().length > 0
    && capabilities.sync
    && capabilities.sessionProof !== null;
}

function isProfile(value: unknown): value is AccountProfile {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  return Object.keys(profile).every((key) => ['displayName', 'nickname', 'firstName', 'lastName', 'avatar', 'revision'].includes(key))
    && typeof profile.displayName === 'string'
    && profile.displayName.trim().length > 0
    && typeof profile.revision === 'string'
    && /^[A-Za-z0-9_-]{16,128}$/.test(profile.revision)
    && [profile.nickname, profile.firstName, profile.lastName].every((field) => field === undefined || (typeof field === 'string' && Array.from(field).length <= 80))
    && isProfileAvatar(profile.avatar);
}

function isProfileAvatar(value: unknown): value is ProfileAvatar {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const avatar = value as Record<string, unknown>;
  if (avatar.kind === 'initials') return Object.keys(avatar).length === 1;
  return avatar.kind === 'preset'
    && Object.keys(avatar).length === 2
    && typeof avatar.id === 'string'
    && ['sun', 'moon', 'leaf', 'star'].includes(avatar.id);
}

export function ProfileAvatarMark({ avatar, label, className }: { avatar: ProfileAvatar; label: string; className?: string }) {
  const preset = avatar.kind === 'preset' ? avatar.id : null;
  return (
    <span className={className} aria-label={label} role="img">
      {preset === 'sun' && <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></svg>}
      {preset === 'moon' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 15.1A8.5 8.5 0 0 1 8.9 4 8.5 8.5 0 1 0 20 15.1Z" /></svg>}
      {preset === 'leaf' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 4.5C12.5 4.5 6 8.1 6 15.2c0 2.2 1.8 4.3 4.2 4.3 6.5 0 9.3-7.2 9.3-15Z" /><path d="M4.5 20.2c3.1-3 6.5-5.6 10.5-7.6" /></svg>}
      {preset === 'star' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.9Z" /></svg>}
      {!preset && <span aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span>}
    </span>
  );
}

function profileDraft(profile: AccountProfile): ProfileDraft {
  return { ...profile };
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
  const { t, i18n } = useTranslation();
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
  const [credentialFocusTarget, setCredentialFocusTarget] = useState<'email' | 'name' | 'password' | 'submit' | null>(null);
  const [unknownPushEffect, setUnknownPushEffect] = useState<PushEffectReference | null>(null);
  const [recoveryWarning, setRecoveryWarning] = useState<PushEffectReference | null>(null);
  const [recoveryPending, setRecoveryPending] = useState(false);
  const [recoveryFocusRequest, setRecoveryFocusRequest] = useState<RecoveryFocusRequest | null>(null);
  const [pushRecoveryConfirmed, setPushRecoveryConfirmed] = useState(false);
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [conflictProfile, setConflictProfile] = useState<AccountProfile | null>(null);
  const [profilePending, setProfilePending] = useState(false);
  const [logoutPending, setLogoutPending] = useState(false);
  const [profileEditorReopenRequired, setProfileEditorReopenRequired] = useState(false);
  const settingsEmailRef = useRef<HTMLInputElement>(null);
  const modalEmailRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const credentialSubmitRef = useRef<HTMLButtonElement>(null);
  const recoveryTriggerRef = useRef<HTMLButtonElement>(null);
  const recoveryDismissRef = useRef<HTMLButtonElement>(null);
  const recoveryAbortRef = useRef<AbortController | null>(null);
  const requestVersionRef = useRef(0);
  const accountRequestVersionRef = useRef(0);
  const syncSessionGenerationRef = useRef(0);
  const syncSessionKeyRef = useRef<string | null>(null);
  const syncReauthRequiredRef = useRef(false);
  const profileOperationVersionRef = useRef(0);
  const profileStateVersionRef = useRef(0);
  const logoutOperationVersionRef = useRef(0);
  const profilePendingRef = useRef(false);
  const logoutPendingRef = useRef(false);
  const accountOwnerRef = useRef<string | null>(null);
  const accountGenerationRef = useRef<string | null>(null);
  const committedReadyAccountRef = useRef<Extract<AccountState, { kind: 'ready' }> | null>(null);
  const isOpenRef = useRef(isOpen);
  const actionAbortRef = useRef<AbortController | null>(null);
  const accountModalRef = useRef<HTMLDialogElement>(null);
  const accountBackdropPointerIdRef = useRef<number | null>(null);
  const modalOutcomeActionRef = useRef<HTMLButtonElement>(null);
  const modalInitialFocusDoneRef = useRef(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    committedReadyAccountRef.current = accountState.kind === 'ready' ? accountState : null;
  }, [accountState]);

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

  const loadCurrentAccount = useCallback(async (signal?: AbortSignal, preserveSignedOut = false, preserveReady = false, readback?: CredentialReadback): Promise<CurrentAccountRefresh> => {
    const requestVersion = ++accountRequestVersionRef.current;
    const profileStateVersion = profileStateVersionRef.current;
    setAccountState((current) => (preserveReady && current.kind === 'ready') || (current.kind === 'signed-out' && preserveSignedOut) ? current : { kind: 'loading' });

    const preserveReadyOrSetUnavailable = (): CurrentAccountRefresh => {
      const confirmedReady = preserveReady ? committedReadyAccountRef.current : null;
      if (confirmedReady && accountOwnerRef.current === confirmedReady.account.id) {
        setAccountState({
          ...confirmedReady,
          account: { ...confirmedReady.account },
          capabilities: { ...confirmedReady.capabilities },
          profile: confirmedReady.profile && { ...confirmedReady.profile },
        });
        return 'ready';
      }
      setAccountState({ kind: 'unavailable' });
      return 'unavailable';
    };

    const setSignedOut = (capabilities: AccountCapabilities, admission: AccountAdmission, credentialLost = false): CurrentAccountRefresh => {
      accountOwnerRef.current = null;
      accountGenerationRef.current = null;
      profileOperationVersionRef.current += 1;
      logoutOperationVersionRef.current += 1;
      profilePendingRef.current = false;
      logoutPendingRef.current = false;
      setProfilePending(false);
      setLogoutPending(false);
      setDraft(null);
      setConflictProfile(null);
      setAccountState({ kind: 'signed-out', capabilities, admission, credentialLost });
      return 'signed-out';
    };

    let response: Response;
    try {
      response = await fetch(ACCOUNT_CURRENT_URL, { signal, cache: 'no-store', headers: SESSION_CONTRACT_HEADER });
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return 'superseded';
      const admission = readAccountAdmission(response);
      if (response.status === 401 || response.status === 403) return setSignedOut({ passwordReset: false, sync: false, sessionProof: null }, admission);
      if (!response.ok) {
        if (response.status >= 500 && response.status <= 599) return preserveReadyOrSetUnavailable();
        setAccountState({ kind: 'unavailable' });
        return 'unavailable';
      }

      const body = await readJson(response);
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return 'superseded';
      if (!body || typeof body !== 'object' || !('account' in body)) {
        setAccountState({ kind: 'unavailable' });
        return 'unavailable';
      }
      const current = (body as { account: unknown; capabilities?: unknown; profile?: unknown }).account;
      const capabilities = readCapabilities((body as { capabilities?: unknown }).capabilities);
      const sessionGeneration = readSessionGeneration(response);
      if (current === null) {
        return setSignedOut(capabilities, admission, response.headers.get('x-timetag-session-state') === 'credential-lost');
      }
      if (isAccount(current)) {
        const responseProfile = (body as { profile?: unknown }).profile;
        const profile = isProfile(responseProfile) ? responseProfile : undefined;
        // A current-account read that began before a successful profile write
        // may carry the prior profile revision. Do not let it overwrite the
        // profile response we have already installed for this same account.
        if (accountOwnerRef.current === current.id && profileStateVersion !== profileStateVersionRef.current) return 'superseded';
        if (accountOwnerRef.current !== current.id || accountGenerationRef.current !== sessionGeneration) {
          const changedOwner = accountOwnerRef.current !== null;
          profileOperationVersionRef.current += 1;
          logoutOperationVersionRef.current += 1;
          profilePendingRef.current = false;
          logoutPendingRef.current = false;
          setProfilePending(false);
          setLogoutPending(false);
          setDraft(null);
          setConflictProfile(null);
          if (changedOwner && isOpenRef.current) {
            // A profile draft belongs to one account. Keep the replacement
            // account read-only until this settings surface is closed and reopened.
            setProfileEditorReopenRequired(true);
            setActiveTab('account');
            requestAnimationFrame(() => document.getElementById('timetag-profile-account-tab')?.focus());
          }
        }
        accountOwnerRef.current = current.id;
        accountGenerationRef.current = sessionGeneration;
        // Do not churn healthy scopes on passive focus refresh. A new UID/proof,
        // server-confirmed session, or confirmation requested after a scoped
        // 401/403 denial is a new identity generation.
        const sessionKey = hasVerifiedSyncSession(current, capabilities)
          ? `${current.id}:${capabilities.sessionProof}:${sessionGeneration ?? ''}`
          : null;
        if (sessionKey !== syncSessionKeyRef.current || syncReauthRequiredRef.current) {
          syncSessionKeyRef.current = sessionKey;
          syncReauthRequiredRef.current = false;
          syncSessionGenerationRef.current += 1;
        }
        const syncSessionGeneration = syncSessionGenerationRef.current;
        if (readback && (readback.expectedGeneration === null || readback.expectedGeneration === sessionGeneration)) readback.confirm();
        // Keep required-mode compatibility with Current responses that predate the logout marker.
        const requiresLogoutGeneration = response.headers.get('x-timetag-logout-contract') === 'generation'
          || admission.mode === 'required';
        setAccountState({
          kind: 'ready', account: current, capabilities, admission, generation: sessionGeneration,
          requiresLogoutGeneration, syncSessionGeneration, profile,
        });
        return 'ready';
      }
      setAccountState({ kind: 'unavailable' });
      return 'unavailable';
    } catch {
      if (signal?.aborted || requestVersion !== accountRequestVersionRef.current) return 'superseded';
      return preserveReadyOrSetUnavailable();
    }
  }, []);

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
    const refreshOnFocus = () => void loadCurrentAccount(undefined, true, true);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [loadCurrentAccount]);

  useEffect(() => {
    if (!isOpen) return;
    // A session can change while Settings is closed. Recheck on opening too,
    // while the focus listener keeps the hidden account state account-scoped.
    // A same-owner response preserves the active profile operation.
    void loadCurrentAccount(undefined, true, true);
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
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    setRecoveryWarning(null);
    setUnknownPushEffect(null);
    setRecoveryPending(false);
    setPushRecoveryConfirmed(false);
    setRegistrationOutcome(null);
    setCredentialFocusTarget(null);
  }, [isOpen]);

  useLayoutEffect(() => {
    const dialog = accountModalRef.current;
    if (!dialog) return;
    if (accountModalOpen) {
      if (!dialog.open) dialog.showModal();
      if (!modalInitialFocusDoneRef.current && (mode === 'sign-in' || mode === 'password-reset')) {
        const initialFocusTarget = modalEmailRef.current;
        if (initialFocusTarget) {
          initialFocusTarget.focus();
          modalInitialFocusDoneRef.current = true;
        }
      }
      return;
    }
    if (dialog.open) dialog.close();
  }, [accountModalOpen, accountState.kind, mode]);

  useEffect(() => {
    if (accountState.kind === 'ready') {
      onAccountStateChange?.({ kind: 'ready', account: {
        id: accountState.account.id,
        name: accountState.account.name,
        email: accountState.account.email,
        emailVerified: accountState.account.emailVerified,
      }, admission: accountState.admission, generation: accountState.generation, profile: accountState.profile ? { displayName: accountState.profile.displayName, avatar: accountState.profile.avatar } : undefined });
      return;
    }
    if (accountState.kind === 'signed-out') {
      onAccountStateChange?.({ kind: 'signed-out', admission: accountState.admission, credentialLost: accountState.credentialLost });
      return;
    }
    onAccountStateChange?.({ kind: accountState.kind });
  }, [accountState, onAccountStateChange]);

  useEffect(() => {
    if (accountState.kind !== 'ready' || !accountState.profile || profileEditorReopenRequired) return;
    setDraft((current) => current ?? profileDraft(accountState.profile!));
  }, [accountState, profileEditorReopenRequired]);

  useEffect(() => {
    if (!isOpen) {
      setProfileEditorReopenRequired(false);
    }
  }, [isOpen]);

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
    const target = {
      name: nameRef, email: accountModalOpen ? modalEmailRef : settingsEmailRef,
      password: passwordRef, submit: credentialSubmitRef,
    }[credentialFocusTarget].current;
    target?.focus();
    setCredentialFocusTarget(null);
    onFocusRequestHandled?.();
  }, [accountModalOpen, credentialFocusTarget, isOpen, onFocusRequestHandled]);

  const submitCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (actionAbortRef.current || pendingAction || recoveryWarning || recoveryPending || accountState.kind !== 'signed-out') return;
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
    const recoverPublication = notice?.recoverPublication === true;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setPendingAction(pendingKind);
    setNotice(null);
    try {
      const { response, admission, registration } = await dispatchProfileCredentials(controller, action, accountState.admission, recoverPublication, (signal, ticket) => fetch(`/api/account/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(ticket ? { 'x-timetag-admission-ticket': ticket } : {}) },
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        body: JSON.stringify({ email: submittedEmail, password, ...(submittedMode === 'register' ? { name: name.trim() } : {}) }),
        signal,
      }));
      const responseBody = await readJson(response);
      if (requestVersion !== requestVersionRef.current) return;
      setPassword('');
      const expectedGeneration = readSessionGeneration(response);
      if ((response.status === 201 || response.status === 204) && admission === 'required' && !expectedGeneration) {
        throw new PublicationReadbackNeeded();
      }
      if (submittedMode === 'register' && response.status === 201) {
        const deliveryUnavailable = responseBody
          && typeof responseBody === 'object'
          && (responseBody as { state?: unknown }).state === 'verification-unavailable';
        const registrationNotice = { kind: deliveryUnavailable ? 'error' as const : 'status' as const, message: t(deliveryUnavailable ? 'profile.verificationDeliveryFailed' : 'profile.verificationEmailSent') };
        let confirmed = false;
        await loadCurrentAccount(controller.signal, true, true, { expectedGeneration, confirm: () => {
          if (requestVersion !== requestVersionRef.current) return;
          confirmed = true;
          if (accountModalOpen) setRegistrationOutcome(deliveryUnavailable ? 'delivery-unavailable' : 'delivered');
          setNotice(registrationNotice);
        } });
        if (!confirmed && requestVersion === requestVersionRef.current) {
          setNotice({ kind: 'error', message: t('profile.accountUnavailable'), retrySignIn: true, recoverPublication: true });
        }
      } else if (submittedMode === 'register' && response.status === 202) {
        setNotice({ kind: 'status', message: t((registration === 'managed' || (registration === null && accountState.capabilities.passwordReset)) ? 'profile.registrationContinue' : 'profile.verificationRequested') });
      } else if (submittedMode === 'sign-in' && response.status === 204) {
        let confirmed = false;
        await loadCurrentAccount(controller.signal, true, true, { expectedGeneration, confirm: () => { confirmed = true; } });
        if (!confirmed && requestVersion === requestVersionRef.current) {
          setNotice({ kind: 'error', message: t('profile.accountUnavailable'), retrySignIn: true, recoverPublication: true });
        }
      } else {
        setNotice({ kind: 'error', message: submittedMode === 'sign-in' ? t('profile.signInFailed') : t('profile.registrationFailed') });
      }
    } catch (error) {
      if (controller.signal.aborted || requestVersion !== requestVersionRef.current) return;
      if (error instanceof PublicationReadbackNeeded && await loadCurrentAccount(controller.signal, true, true) === 'ready') return;
      if (controller.signal.aborted || requestVersion !== requestVersionRef.current) return;
      setNotice({
        kind: 'error', message: t('profile.accountUnavailable'), retrySignIn: true,
        recoverPublication: error instanceof SignInAdmissionTimeout ? error.publication : true,
        probePushRecovery: error instanceof SignInAdmissionTimeout && error.pushHeld,
      });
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

  const saveProfile = useCallback(async (profileToSave = draft) => {
    if (profilePending || accountState.kind !== 'ready' || !accountState.profile || !profileToSave) return;
    const displayName = profileToSave.displayName.trim();
    if (!displayName) {
      setNotice({ kind: 'error', message: t('profile.displayNameRequired') });
      return;
    }

    const owner = accountState.account.id;
    const operationVersion = ++profileOperationVersionRef.current;
    const payload = {
      displayName,
      ...(profileToSave.nickname?.trim() ? { nickname: profileToSave.nickname.trim() } : {}),
      ...(profileToSave.firstName?.trim() ? { firstName: profileToSave.firstName.trim() } : {}),
      ...(profileToSave.lastName?.trim() ? { lastName: profileToSave.lastName.trim() } : {}),
      avatar: profileToSave.avatar,
    };
    profilePendingRef.current = true;
    setProfilePending(true);
    setNotice(null);
    try {
      const response = await fetch('/api/account/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'if-match': profileToSave.revision },
        cache: 'no-store',
        body: JSON.stringify({ expectedAccountId: owner, profile: payload }),
      });
      const body = await readJson(response);
      if (operationVersion !== profileOperationVersionRef.current || accountOwnerRef.current !== owner) return;

      const responseBody = body && typeof body === 'object' ? body as { account?: unknown; profile?: unknown } : null;
      if (response.status === 200 && responseBody && isAccount(responseBody.account) && responseBody.account.id !== owner) {
        setDraft(null);
        setConflictProfile(null);
        if ((await loadCurrentAccount()) !== 'ready') setNotice({ kind: 'error', message: t('profile.sessionExpired') });
      } else if (response.status === 200 && responseBody && isAccount(responseBody.account) && isProfile(responseBody.profile) && responseBody.account.id === owner) {
        const nextAccount = responseBody.account;
        const nextProfile = responseBody.profile;
        profileStateVersionRef.current += 1;
        setAccountState((current) => {
          if (accountOwnerRef.current !== owner) return current;
          if (current.kind === 'ready' && current.account.id === owner) return { ...current, account: nextAccount, profile: nextProfile };
          return current.kind === 'loading'
            ? { ...accountState, account: nextAccount, syncSessionGeneration: syncSessionGenerationRef.current, profile: nextProfile }
            : current;
        });
        setDraft(profileDraft(nextProfile));
        setConflictProfile(null);
        setNotice({ kind: 'status', message: t('profile.profileSaved') });
      } else if (response.status === 409 && responseBody && isProfile(responseBody.profile)) {
        // The old draft remains visible until the person explicitly adopts the
        // current profile or retries it with the current server revision.
        setConflictProfile(responseBody.profile);
        setNotice({ kind: 'error', message: t('profile.profileConflict') });
      } else if (response.status === 401 || response.status === 412 || response.status === 428) {
        setDraft(null);
        setConflictProfile(null);
        if ((await loadCurrentAccount()) !== 'ready') setNotice({ kind: 'error', message: t('profile.sessionExpired') });
      } else {
        setNotice({ kind: 'error', message: t('profile.profileUnavailable') });
      }
    } catch {
      if (operationVersion === profileOperationVersionRef.current && accountOwnerRef.current === owner) {
        setNotice({ kind: 'error', message: t('profile.profileUnavailable') });
      }
    } finally {
      if (operationVersion === profileOperationVersionRef.current) {
        profilePendingRef.current = false;
        setProfilePending(false);
      }
    }
  }, [accountState, draft, loadCurrentAccount, profilePending, t]);

  const logout = useCallback(async (): Promise<boolean> => {
    if (logoutPendingRef.current || logoutPending || accountState.kind !== 'ready') return false;
    const owner = accountState.account.id;
    const generation = accountState.generation;
    if (accountState.requiresLogoutGeneration && generation === null) return false;
    if (accountOwnerRef.current !== owner || accountGenerationRef.current !== generation) return false;
    const operationVersion = ++logoutOperationVersionRef.current;
    logoutPendingRef.current = true;
    setLogoutPending(true);
    setNotice(null);
    try {
      const response = await fetch('/api/account/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        body: JSON.stringify({
          expectedAccountId: owner,
          ...(accountState.requiresLogoutGeneration ? { expectedSessionGeneration: generation } : {}),
        }),
      });
      if (operationVersion !== logoutOperationVersionRef.current || accountOwnerRef.current !== owner || accountGenerationRef.current !== generation) return false;
      if (response.status !== 204) {
        setNotice({ kind: 'error', message: t('profile.signOutFailed') });
        return false;
      }

      const current = await loadCurrentAccount();
      // `loadCurrentAccount` invalidates the prior logout token when it reaches
      // signed-out. Its returned state is the confirmation that matters here.
      if (current !== 'signed-out') return false;
      setDraft(null);
      setConflictProfile(null);
      return true;
    } catch {
      if (operationVersion === logoutOperationVersionRef.current && accountOwnerRef.current === owner && accountGenerationRef.current === generation) {
        setNotice({ kind: 'error', message: t('profile.signOutFailed') });
      }
      return false;
    } finally {
      if (operationVersion === logoutOperationVersionRef.current) {
        logoutPendingRef.current = false;
        setLogoutPending(false);
      }
    }
  }, [accountState, loadCurrentAccount, logoutPending, t]);

  const useCurrentConflictProfile = () => {
    if (!conflictProfile || accountState.kind !== 'ready') return;
    setAccountState({ ...accountState, profile: conflictProfile });
    setDraft(profileDraft(conflictProfile));
    setConflictProfile(null);
    setNotice({ kind: 'status', message: t('profile.currentProfileUsed') });
  };

  const retryWithCurrentRevision = () => {
    if (!draft || !conflictProfile || profilePending) return;
    // Keep the person's fields intact while making the next write conditional on
    // the current server version that was returned with the conflict.
    void saveProfile({ ...draft, revision: conflictProfile.revision });
  };

  useImperativeHandle(ref, () => ({
    refreshAccount: () => loadCurrentAccount(undefined, true, true),
    logout,
  }), [loadCurrentAccount, logout]);

  const isCredentialPending = pendingAction === 'sign-in' || pendingAction === 'register' || pendingAction === 'reset';
  const formBusy = pendingAction !== null;
  const errorId = notice?.kind === 'error' ? 'timetag-profile-error' : undefined;
  const profileEditorMessage = profileEditorMessages[i18n.language.startsWith('ru') ? 'ru' : 'en'];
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
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    setUnknownPushEffect(null);
    setRecoveryWarning(null);
    setRecoveryPending(false);
    setRecoveryFocusRequest(null);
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
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    setUnknownPushEffect(null);
    setRecoveryWarning(null);
    setRecoveryPending(false);
    setRegistrationOutcome(null);
    setCredentialFocusTarget(null);
    onAccountModalClose?.();
  };

  const onAccountDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAccountSurface();
      return;
    }
    if (event.key !== 'Tab' || event.defaultPrevented) return;

    const dialog = event.currentTarget;
    const controls = Array.from(dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled'))
      .filter((control) => control.tabIndex >= 0);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first || !last || dialog.ownerDocument.activeElement !== (event.shiftKey ? first : last)) return;

    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  };

  const canObservePushRecovery = isOpen && accountState.kind === 'signed-out'
    && accountState.admission.mode !== 'disabled'
    && mode === 'sign-in' && notice?.probePushRecovery === true && !pushRecoveryConfirmed;
  useEffect(() => {
    if (!canObservePushRecovery) {
      setUnknownPushEffect(null);
      return;
    }
    const controller = new AbortController();
    let timer = 0;
    const probe = async () => {
      const status = await readPushStatus(controller.signal);
      if (controller.signal.aborted) return;
      const effect = status?.state === 'unknown' ? status.effect : null;
      setUnknownPushEffect((current) => samePushEffect(current, effect) ? current : effect);
      if (status?.state === 'held' || status?.state === 'indeterminate' || status?.state === 'unknown') {
        timer = window.setTimeout(() => void probe(), 500);
      }
    };
    void probe();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [canObservePushRecovery]);

  useLayoutEffect(() => {
    if (recoveryWarning) recoveryDismissRef.current?.focus();
  }, [accountModalOpen, recoveryWarning]);

  useLayoutEffect(() => {
    if (!recoveryFocusRequest) return;
    const surfaceIsActive = accountModalOpen ? accountModalRef.current?.open : activeTab === 'account';
    if (!canObservePushRecovery || !surfaceIsActive || recoveryFocusRequest.accountModalOpen !== accountModalOpen
      || recoveryFocusRequest.requestVersion !== requestVersionRef.current) {
      setRecoveryFocusRequest(null);
      return;
    }
    // Wait for the commit that removes the warning and enables the credential controls.
    if (recoveryPending || recoveryWarning) return;
    setRecoveryFocusRequest(null);
    const trigger = recoveryFocusRequest.target === 'trigger' ? recoveryTriggerRef.current : null;
    const target = trigger?.isConnected && !trigger.disabled ? trigger : credentialSubmitRef.current;
    if (target?.isConnected && !target.disabled) target.focus();
  }, [accountModalOpen, activeTab, canObservePushRecovery, recoveryFocusRequest, recoveryPending, recoveryWarning]);

  const dismissPushRecovery = () => {
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    setRecoveryPending(false);
    setRecoveryWarning(null);
    setRecoveryFocusRequest({ target: 'trigger', accountModalOpen, requestVersion: requestVersionRef.current });
  };

  const verifyPushRecovery = async (effect: PushEffectReference, confirm: boolean) => {
    if (recoveryAbortRef.current || !canObservePushRecovery) return;
    const controller = new AbortController();
    recoveryAbortRef.current = controller;
    const requestVersion = requestVersionRef.current;
    const timer = window.setTimeout(() => controller.abort(), 2_500);
    const current = () => requestVersion === requestVersionRef.current && recoveryAbortRef.current === controller;
    setRecoveryPending(true);
    let accepted = false;
    try {
      const status = await readPushStatus(controller.signal);
      if (status?.state !== 'unknown' || !samePushEffect(effect, status.effect) || !current() || controller.signal.aborted) return;
      if (!confirm) {
        accepted = true;
        setRecoveryWarning(effect);
        return;
      }
      if (!await quarantinePush(effect, controller.signal) || !current() || controller.signal.aborted) return;
      accepted = true;
      setPushRecoveryConfirmed(true);
      setRecoveryWarning(null);
      setNotice(null);
      const emailInput = accountModalOpen ? modalEmailRef.current : settingsEmailRef.current;
      setCredentialFocusTarget(!emailInput?.value ? 'email' : !passwordRef.current?.value ? 'password' : 'submit');
    } catch {
      // Recovery is available again only from a fresh authoritative status.
    } finally {
      window.clearTimeout(timer);
      if (current()) {
        recoveryAbortRef.current = null;
        setRecoveryPending(false);
        if (!accepted) {
          setRecoveryWarning(null);
          setUnknownPushEffect(null);
          setRecoveryFocusRequest({ target: 'submit', accountModalOpen, requestVersion });
        }
      }
    }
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
    const recoveryText = profilePushRecoveryMessages[i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en'];
    const secondaryActionClass = modal
      ? `timetag-account-resend ${styles.modalRecoveryAction}`
      : `timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction} ${styles.recoveryAction}`;
    if (mode === 'password-reset') {
      return (
        <>
          <form className={modal ? 'timetag-account-form' : styles.credentialForm} onSubmit={requestPasswordReset} aria-busy={pendingAction === 'reset'}>
            <p className={modal ? 'timetag-account-notice' : styles.note}>{t('profile.passwordResetHint')}</p>
            <label className={fieldClass}><span>{t('profile.email')}</span><input className={inputClass} ref={modal ? modalEmailRef : settingsEmailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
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
          <label className={fieldClass}><span>{t('profile.email')}</span><input className={inputClass} ref={modal ? modalEmailRef : settingsEmailRef} name="email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-describedby={errorId} disabled={formBusy} required /></label>
          <label className={fieldClass}><span>{t('profile.password')}</span><span className={modal ? 'timetag-account-password' : undefined}><input className={inputClass} ref={passwordRef} name="password" type={passwordVisible ? 'text' : 'password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} aria-describedby={mode === 'register' ? `timetag-profile-password-hint${errorId ? ` ${errorId}` : ''}` : errorId} disabled={formBusy} minLength={mode === 'register' ? 12 : undefined} maxLength={mode === 'register' ? 256 : undefined} required />{modal && <button type="button" className="timetag-account-password-toggle" aria-label={passwordVisible ? t('profile.hidePassword') : t('profile.showPassword')} aria-pressed={passwordVisible} disabled={formBusy} onClick={() => setPasswordVisible((visible) => !visible)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.3-5.5 9.5-5.5S21.5 12 21.5 12 18.2 17.5 12 17.5 2.5 12 2.5 12Z" />{passwordVisible ? <path d="M4 4l16 16" /> : <circle cx="12" cy="12" r="2.5" />}</svg></button>}</span></label>
          {mode === 'register' && <p id="timetag-profile-password-hint" className={modal ? 'timetag-account-hint' : 'timetag-settings-hint'}>{t('profile.passwordHint')}</p>}
          <button ref={credentialSubmitRef} type="submit" className={modal ? 'timetag-account-submit' : `timetag-settings-inline-button ${styles.authControl} ${styles.primaryAction}`} disabled={isCredentialPending || recoveryWarning !== null || recoveryPending}>{isCredentialPending ? t('profile.working') : notice?.retrySignIn ? t('profile.tryAgain') : mode === 'register' ? t('profile.createAccount') : t('profile.signIn')}</button>
        </form>
        {mode === 'sign-in' && canResetPassword && <button type="button" className={secondaryActionClass} disabled={formBusy} onClick={() => selectCredentialMode('password-reset')}>{t('profile.forgotPassword')}</button>}
        {mode === 'register' && email.trim() && !canResetPassword && <button type="button" className={secondaryActionClass} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.requestVerification')}</button>}
        {notice && <p id={errorId} className={modal ? 'timetag-account-notice' : `${styles.note} ${notice.kind === 'error' ? styles.alertNote : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
        {!notice && accountState.kind === 'signed-out' && accountState.credentialLost && <p className={modal ? 'timetag-account-notice' : styles.note} role="status">{t('profile.sessionExpired')}</p>}
        {canObservePushRecovery && unknownPushEffect && !recoveryWarning && <button ref={recoveryTriggerRef} type="button" className={secondaryActionClass} disabled={recoveryPending} onClick={() => void verifyPushRecovery(unknownPushEffect, false)}>{recoveryText.action}</button>}
        {recoveryWarning && <div className={styles.stateAction} onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismissPushRecovery(); }
        }}>
          <p id="timetag-push-sign-in-warning" className={modal ? 'timetag-account-notice' : styles.note} role="status">{recoveryText.warning}</p>
          <div className={styles.actionRow}>
            <button ref={recoveryDismissRef} type="button" className={secondaryActionClass} onClick={dismissPushRecovery}>{recoveryText.dismiss}</button>
            <button type="button" className={secondaryActionClass} aria-describedby="timetag-push-sign-in-warning" disabled={recoveryPending} onClick={() => void verifyPushRecovery(recoveryWarning, true)}>{recoveryText.confirm}</button>
          </div>
        </div>}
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
          <ProfileSyncIntegration account={accountState.kind === 'ready' && accountState.capabilities.sessionProof !== null && hasVerifiedSyncSession(accountState.account, accountState.capabilities) ? { id: accountState.account.id, name: accountState.account.name, email: accountState.account.email, proof: accountState.capabilities.sessionProof, generation: accountState.syncSessionGeneration } : null} accountModalOpen={accountModalOpen} onCloseAccountModal={onAccountModalClose} portalHost={accountModalHost} onIdentityRejected={() => { syncReauthRequiredRef.current = true; }} />
          {accountState.kind === 'loading' && <p className={styles.note} role="status" aria-busy="true">{t('profile.loadingStatus')}</p>}
          {accountState.kind === 'unavailable' && <div className={styles.stateAction} role="alert"><p className={`${styles.note} ${styles.alertNote}`}>{t('profile.unavailable')}</p><div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction}`} onClick={() => void loadCurrentAccount()}>{t('profile.tryAgain')}</button></div></div>}
          {accountState.kind === 'ready' && <div className={styles.profileRows}>
            {profileEditorReopenRequired && <p className={styles.note} role="status">{profileEditorMessage.reopen}</p>}
            {!accountState.profile && accountState.account.name && <p className={styles.accountRow}>{t('profile.name')}: {accountState.account.name}</p>}
            <p className={styles.accountRow}>{t('profile.email')}: {accountState.account.email}</p>
            <p className={styles.accountRow} role="status">{accountState.account.emailVerified ? t('profile.verified') : t('profile.verificationPending')}</p>
            {accountState.profile && draft ? (
              <form
                className={styles.editor}
                onSubmit={(event) => { event.preventDefault(); void saveProfile(); }}
                aria-busy={profilePending}
              >
                <label className={styles.settingsField}>
                  <span>{t('profile.displayName')}</span>
                  <input
                    className={styles.settingsInput}
                    value={draft.displayName}
                    maxLength={80}
                    required
                    disabled={profilePending}
                    onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
                  />
                </label>
                <label className={styles.settingsField}>
                  <span>{t('profile.nickname')}</span>
                  <input
                    className={styles.settingsInput}
                    value={draft.nickname ?? ''}
                    maxLength={32}
                    disabled={profilePending}
                    onChange={(event) => setDraft({ ...draft, nickname: event.target.value || undefined })}
                  />
                </label>
                <div className={styles.fieldPair}>
                  <label className={styles.settingsField}>
                    <span>{t('profile.firstName')}</span>
                    <input className={styles.settingsInput} value={draft.firstName ?? ''} maxLength={80} disabled={profilePending} onChange={(event) => setDraft({ ...draft, firstName: event.target.value || undefined })} />
                  </label>
                  <label className={styles.settingsField}>
                    <span>{t('profile.lastName')}</span>
                    <input className={styles.settingsInput} value={draft.lastName ?? ''} maxLength={80} disabled={profilePending} onChange={(event) => setDraft({ ...draft, lastName: event.target.value || undefined })} />
                  </label>
                </div>
                <fieldset className={styles.avatarPicker}>
                  <legend>{t('profile.avatar')}</legend>
                  {(['initials', 'sun', 'moon', 'leaf', 'star'] as const).map((choice) => {
                    const avatar = choice === 'initials' ? { kind: 'initials' as const } : { kind: 'preset' as const, id: choice };
                    const label = choice === 'initials' ? t('profile.initials') : t(`profile.avatar${choice[0].toUpperCase()}${choice.slice(1)}`);
                    const selected = draft.avatar.kind === 'preset' ? draft.avatar.id === choice : choice === 'initials';
                    return (
                      <button key={choice} type="button" aria-label={label} title={label} aria-pressed={selected} disabled={profilePending} onClick={() => setDraft({ ...draft, avatar })}>
                        <ProfileAvatarMark avatar={avatar} label={choice === 'initials' ? draft.displayName : label} className={styles.avatarIcon} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </fieldset>
                {conflictProfile && (
                  <div className={styles.conflict}>
                    <p>{t('profile.currentProfile')}: {conflictProfile.displayName} · {conflictProfile.nickname || '—'} · {conflictProfile.firstName || '—'} {conflictProfile.lastName || ''}</p>
                    <ProfileAvatarMark avatar={conflictProfile.avatar} label={conflictProfile.displayName} className={styles.avatarIcon} />
                    <div className={styles.actionRow}>
                      <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} disabled={profilePending} onClick={retryWithCurrentRevision}>{t('profile.tryAgain')}</button>
                      <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={useCurrentConflictProfile}>{t('profile.useCurrent')}</button>
                    </div>
                  </div>
                )}
                <div className={styles.actionRow}>
                  <button type="submit" className={`timetag-settings-inline-button ${styles.authControl} ${styles.primaryAction}`} disabled={profilePending}>{profilePending ? t('profile.working') : t('common.save')}</button>
                </div>
              </form>
            ) : !profileEditorReopenRequired && <p className={styles.note}>{t('profile.profileReadOnly')}</p>}
            {!accountState.account.emailVerified && accountState.capabilities.passwordReset && <div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.authControl} ${styles.secondaryAction}`} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.resendVerification')}</button></div>}
            {notice && !profileEditorReopenRequired && <p id={errorId} className={`${styles.note} ${notice.kind === 'error' ? styles.alertNote : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
          </div>}
          {accountState.kind === 'signed-out' && <div className={styles.credentials}>{!accountModalOpen && credentialForm('settings')}</div>}
      </section>
      {mounted && accountModalHost && createPortal(<dialog ref={accountModalRef} className="timetag-account-dialog" aria-labelledby="timetag-account-title" onKeyDown={onAccountDialogKeyDown} onPointerDown={(event) => {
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
        {accountModalOpen && accountState.kind === 'signed-out' && !registrationOutcome && credentialForm('modal')}
        {registrationOutcome && <div className={styles.modalOutcome}>
          {notice && <p className="timetag-account-notice" role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p>}
          {registrationOutcome === 'delivery-unavailable' && accountState.kind === 'ready' && accountState.capabilities.passwordReset && !accountState.account.emailVerified && <button type="button" className={`timetag-account-resend ${styles.modalRecoveryAction}`} aria-busy={pendingAction === 'resend'} disabled={pendingAction !== null} onClick={() => void requestVerification()}>{pendingAction === 'resend' ? t('profile.requesting') : t('profile.resendVerification')}</button>}
          <button ref={modalOutcomeActionRef} type="button" className={`timetag-account-resend ${styles.modalRecoveryAction}`} onClick={closeAccountSurface}>{t('common.close')}</button>
        </div>}
      </dialog>, accountModalHost)}
    </section>
  );
});
