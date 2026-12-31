'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';
import {
  armPush, compensatePush, readPushStatus, readSessionGeneration, reconcilePush,
  SESSION_CONTRACT_HEADER, withdrawPush,
} from '@/features/profile/sessionTransition';
import type { EffectObservation, NativeEffectKind, ProfilePushPermit } from '@/features/profile/sessionTransition';

const KEY = 'timetag-web-push-installation';
const CLEANUP_KEY = 'timetag-web-push-cleanup';
const PENDING_PREFIX = 'timetag-web-push-pending:';
const BROWSER_ATTEMPT_KEY = 'timetag-web-push-browser-attempt';
const WORKER = '/timetag-push-sw.js';
type Stored = {
  accountId: string;
  installationId: string;
  consent: true;
  fingerprint: string;
  expiresAt: string | null;
  subscriptionVersion?: number;
  creationOutcomeKnown?: true;
  needsRemoteRevoke?: true;
  withdrawalId?: string;
};
type BrowserRevocation = 'unsubscribed' | 'absent' | 'unconfirmed';
type ServerRevocation = 'revoked' | 'missing' | 'unconfirmed';
type PendingCreation = Pick<Stored, 'accountId' | 'installationId' | 'fingerprint'> & {
  idempotencyKey: string;
  withdrawn?: true;
};
type PendingCleanupSnapshot = {
  browserAttempt: string | null;
  records: PendingCreation[];
};
type StartupConsent = {
  entry: Stored;
  browserAttempt: string | null;
  generation: string | null;
};
type EnableAttempt = {
  id: number;
  owner: string;
  observedConsent: Stored | null;
  reconcileAfterSettlement: boolean;
  freshCreation?: boolean;
  pendingCreation: PendingCreation | null;
};
type DisableAttempt = {
  id: number;
  owner: string | null;
  replacementObserved: boolean;
  pendingBrowserRevocation?: { pending: PendingCreation; result: Promise<BrowserRevocation> };
};
type DisableScope = { owner: string; generation: string };
type DisableRefusal = DisableScope & {
  consent: Stored | null;
  pending: PendingCreation | null;
  cleanup: Stored | null;
};
type EnableOwnerCheck = 'current' | 'different' | 'unavailable';
type SubscriptionState =
  | 'inactive'
  | 'unsupported'
  | 'unsupported-endpoint'
  | 'denied'
  | 'pending'
  | 'active'
  | 'expired'
  | 'failed'
  | 'unavailable';
export interface WebPushSubscriptionControl {
  installationId: string | null;
  accountId: string | null;
  state: SubscriptionState;
  canDisable: boolean;
  requiresDisableRetry: boolean;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
  retry: () => Promise<void>;
}

function positiveVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function pendingKey(owner: string) {
  return `${PENDING_PREFIX}${encodeURIComponent(owner)}`;
}

function readPending(owner: string | null): PendingCreation | null {
  if (!owner) return null;
  try {
    const value = JSON.parse(localStorage.getItem(pendingKey(owner)) ?? 'null') as Partial<PendingCreation> | null;
    return value?.accountId === owner && typeof value.installationId === 'string'
      && typeof value.fingerprint === 'string' && typeof value.idempotencyKey === 'string'
      ? {
        accountId: owner, installationId: value.installationId, fingerprint: value.fingerprint,
        idempotencyKey: value.idempotencyKey, ...(value.withdrawn === true ? { withdrawn: true } : {}),
      }
      : null;
  } catch {
    return null;
  }
}

function samePending(left: PendingCreation | null, right: PendingCreation | null) {
  return left === null || right === null ? left === right : left.accountId === right.accountId
    && left.installationId === right.installationId && left.fingerprint === right.fingerprint
    && left.idempotencyKey === right.idempotencyKey && left.withdrawn === right.withdrawn;
}

function writePending(value: PendingCreation, previous: PendingCreation | null) {
  try {
    if (!samePending(readPending(value.accountId), previous)) return false;
    localStorage.setItem(pendingKey(value.accountId), JSON.stringify(value));
    return samePending(readPending(value.accountId), value);
  } catch {
    return false;
  }
}

function removePending(value: PendingCreation) {
  try {
    if (!samePending(readPending(value.accountId), value)) return false;
    localStorage.removeItem(pendingKey(value.accountId));
    return readPending(value.accountId) === null;
  } catch {
    return false;
  }
}

function* pendingCreations() {
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (!key?.startsWith(PENDING_PREFIX)) continue;
    const pending = readPending(decodeURIComponent(key.slice(PENDING_PREFIX.length)));
    if (pending) yield pending;
  }
}

function pendingUsesEndpoint(fingerprint: string, except?: PendingCreation) {
  try {
    for (const pending of pendingCreations()) {
      if (pending.fingerprint === fingerprint && !pending.withdrawn && (!except || !samePending(pending, except))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function ownsBrowserAttempt(token: string | null) {
  try {
    return localStorage.getItem(BROWSER_ATTEMPT_KEY) === token;
  } catch {
    return false;
  }
}

function readStartupPending(): PendingCleanupSnapshot | null {
  try {
    const browserAttempt = localStorage.getItem(BROWSER_ATTEMPT_KEY);
    const records = Array.from(pendingCreations());
    return ownsBrowserAttempt(browserAttempt) ? { browserAttempt, records } : null;
  } catch {
    return null;
  }
}

function startBrowserAttempt(token: string, expected: string | null) {
  try {
    if (localStorage.getItem(BROWSER_ATTEMPT_KEY) !== expected) return 'superseded';
    localStorage.setItem(BROWSER_ATTEMPT_KEY, token);
    return localStorage.getItem(BROWSER_ATTEMPT_KEY) === token ? 'started' : 'superseded';
  } catch {
    return 'failed';
  }
}

function read(): Stored | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Stored> | null;
    return v?.consent === true &&
      typeof v.accountId === 'string' &&
      typeof v.installationId === 'string' &&
      typeof v.fingerprint === 'string' &&
      v.fingerprint.length > 0 &&
      (v.expiresAt === null || typeof v.expiresAt === 'string')
      ? {
        accountId: v.accountId, installationId: v.installationId, consent: true,
        fingerprint: v.fingerprint, expiresAt: v.expiresAt,
        ...(positiveVersion(v.subscriptionVersion) ? { subscriptionVersion: v.subscriptionVersion } : {}),
      }
      : null;
  } catch {
    return null;
  }
}
function remove() {
  try {
    localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
function readCleanup(): Stored | null {
  try {
    const v = JSON.parse(localStorage.getItem(CLEANUP_KEY) ?? 'null') as Partial<Stored> | null;
    return typeof v?.accountId === 'string' &&
      typeof v.installationId === 'string' &&
      typeof v.fingerprint === 'string' &&
      v.fingerprint.length > 0 &&
      (v.expiresAt === null || typeof v.expiresAt === 'string')
      ? {
        accountId: v.accountId, installationId: v.installationId, consent: true,
        fingerprint: v.fingerprint, expiresAt: v.expiresAt ?? null,
        ...(positiveVersion(v.subscriptionVersion) ? { subscriptionVersion: v.subscriptionVersion } : {}),
        ...(v.creationOutcomeKnown === true ? { creationOutcomeKnown: true } : {}),
        ...(v.needsRemoteRevoke === true ? { needsRemoteRevoke: true } : {}),
        ...(typeof v.withdrawalId === 'string' ? { withdrawalId: v.withdrawalId } : {}),
      }
      : null;
  } catch {
    return null;
  }
}
function sameStored(left: Stored | null, right: Stored | null) {
  if (left === null || right === null) return left === right;
  return left.accountId === right.accountId &&
    left.installationId === right.installationId &&
    left.fingerprint === right.fingerprint &&
    left.subscriptionVersion === right.subscriptionVersion;
}
function sameInstallation(left: Stored | null, right: Pick<Stored, 'accountId' | 'installationId'>) {
  return left?.accountId === right.accountId && left?.installationId === right.installationId;
}
function sameCleanup(left: Stored | null, right: Stored) {
  return sameStored(left, right) && left?.withdrawalId === right.withdrawalId
    && left?.needsRemoteRevoke === right.needsRemoteRevoke;
}
function matchesDisableTarget(
  refusal: DisableRefusal,
  consent: Stored | null,
  pending: PendingCreation | null,
  cleanup: Stored | null,
) {
  return sameStored(consent, refusal.consent) && samePending(pending, refusal.pending)
    && (refusal.cleanup ? sameCleanup(cleanup, refusal.cleanup) : cleanup === null);
}

function writeCleanup(value: Stored) {
  try {
    const existing = readCleanup();
    if (existing && !sameCleanup(existing, value)) return false;
    if (existing && (existing.creationOutcomeKnown || !value.creationOutcomeKnown)) return true;
    localStorage.setItem(CLEANUP_KEY, JSON.stringify(value));
    const stored = readCleanup();
    return sameCleanup(stored, value) && stored?.creationOutcomeKnown === value.creationOutcomeKnown;
  } catch {
    return false;
  }
}
function removeCleanup(value: Stored) {
  try {
    const existing = readCleanup();
    if (!sameCleanup(existing, value)) return false;
    localStorage.removeItem(CLEANUP_KEY);
    return true;
  } catch {
    return false;
  }
}
function write(value: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
    const stored = read();
    return sameStored(stored, value) && stored?.expiresAt === value.expiresAt;
  } catch {
    return false;
  }
}
function supported() {
  return (
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof window.crypto?.randomUUID === 'function' &&
    Boolean(window.crypto.subtle)
  );
}
function applicationServerKey(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{87}=?$/.test(value)) return null;
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + (value.endsWith('=') ? '' : '='));
  return binary.length === 65 && binary.charCodeAt(0) === 4
    ? Uint8Array.from(binary, (c) => c.charCodeAt(0))
    : null;
}
function same(left: ArrayBuffer | null, right: Uint8Array) {
  return Boolean(
    left &&
      left.byteLength === right.byteLength &&
      Array.from(new Uint8Array(left)).every((v, i) => v === right[i]),
  );
}
function future(value: unknown) {
  return (
    value === null ||
    (typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now())
  );
}
type SubscriptionReceipt =
  | { state: 'active'; expiresAt: string | null; subscriptionVersion: number }
  | { state: 'inactive'; expiresAt: null; subscriptionVersion: number }
  | { state: 'missing' };

function subscriptionReceipt(value: Record<string, unknown> | null): SubscriptionReceipt | null {
  if (!value) return null;
  const { state, subscriptionVersion, expiresAt } = value;
  if (state === 'missing' && subscriptionVersion === null && expiresAt === null) {
    return { state };
  }
  if (!positiveVersion(subscriptionVersion)) return null;
  if (state === 'inactive' && expiresAt === null) return { state, subscriptionVersion, expiresAt };
  if (state !== 'active'
    || (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))))) {
    return null;
  }
  return { state, expiresAt, subscriptionVersion };
}
async function json(response: Response) {
  try {
    const value = await response.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
async function checkEnableOwner(owner: string, generation: string): Promise<EnableOwnerCheck> {
  const response = await fetch('/api/account/current', {
    cache: 'no-store', headers: SESSION_CONTRACT_HEADER, redirect: 'error',
  }).catch(() => null);
  if (!response) return 'unavailable';
  if (response.status === 401 || response.status === 403) return 'different';
  if (!response.ok) return 'unavailable';
  const account = (await json(response))?.account;
  if (account === null) return 'different';
  if (!account || typeof account !== 'object' || !('id' in account)
    || typeof account.id !== 'string' || account.id.length === 0) return 'unavailable';
  return account.id === owner && readSessionGeneration(response) === generation ? 'current' : 'different';
}
async function fingerprint(subscription: PushSubscription) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
}
function isOurWorker(registration: ServiceWorkerRegistration) {
  const script = new URL(WORKER, location.origin).href;
  return [registration.installing, registration.waiting, registration.active].some((w) => w?.scriptURL === script);
}
async function observeNativeEffect(kind: NativeEffectKind): Promise<EffectObservation> {
  if (kind === 'permission') return { permission: Notification.permission };
  const registration = await navigator.serviceWorker.getRegistration('/');
  const ownWorker = registration && isOurWorker(registration);
  if (kind === 'worker-register') return { worker: ownWorker ? 'present' : 'absent' };
  if (registration && !ownWorker) throw new Error('Unexpected Push worker scope');
  const subscription = await registration?.pushManager.getSubscription();
  return { fingerprint: subscription ? await fingerprint(subscription) : null };
}

/** Owns browser permission and one opted-in account-installation subscription; never syncs reminder data. */
export function useWebPushSubscription(account: ProfileAccountState): WebPushSubscriptionControl {
  const [state, setState] = useState<SubscriptionState>('inactive');
  const [verified, setVerified] = useState<Stored | null>(null);
  const verifiedGeneration = useRef<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [disableRecovery, setDisableRecovery] = useState<Stored | null>(null);
  const [disableScope, setDisableScope] = useState<DisableScope | null>(null);
  const [disableRefusal, setDisableRefusal] = useState<DisableRefusal | null>(null);
  const [pendingWithdrawal, setPendingWithdrawal] = useState<PendingCreation | null>(null);
  const accountId = account.kind === 'ready' ? account.account.id : null;
  const admissionMode = account.kind === 'ready' || account.kind === 'signed-out' ? account.admission.mode : null;
  const generation = account.kind === 'ready' && account.admission.mode === 'required' ? account.generation : null;
  const pushDisabled = admissionMode === 'disabled';
  const credentialLost = account.kind === 'signed-out' && account.credentialLost;
  const [pause, setPause] = useState<'paused' | 'reconciled' | null>(null);
  const operation = useRef(0);
  const enabling = useRef<EnableAttempt | null>(null);
  const readOnlyReconcile = useRef<string | null>(null);
  const settlingDisable = useRef<DisableAttempt | null>(null);
  const mounted = useRef(false);
  const bound = useRef<string | null | undefined>(undefined);
  const pendingAtMount = useRef<PendingCleanupSnapshot | null>(null);
  const consentAtMount = useRef<StartupConsent | null>(null);
  const foreignCleanupGeneration = useRef<string | null>(null);
  const deferredPendingCleanup = useRef<PendingCleanupSnapshot | null>(null);
  const browserReleases = useRef(new Map<string, Promise<boolean>>());
  const currentAccount = useRef<string | null>(accountId);
  const currentGeneration = useRef<string | null>(generation);
  const currentAdmissionMode = useRef(admissionMode);
  const lostCredential = useRef(credentialLost);
  const advanceOperation = useCallback(() => {
    setDisableScope(null);
    return ++operation.current;
  }, []);
  useLayoutEffect(() => {
    if (account.kind !== 'ready' && account.kind !== 'signed-out') return;
    if (currentAccount.current !== accountId || currentGeneration.current !== generation) {
      advanceOperation();
      setDisableRefusal(null);
    }
    currentAccount.current = accountId;
    currentGeneration.current = generation;
    currentAdmissionMode.current = admissionMode;
    lostCredential.current = credentialLost;
  }, [account.kind, accountId, admissionMode, advanceOperation, credentialLost, generation]);
  useEffect(() => {
    mounted.current = true;
    if (bound.current === undefined) {
      const pending = readStartupPending();
      pendingAtMount.current = pending;
      const entry = read();
      if (pending && entry && ownsBrowserAttempt(pending.browserAttempt)) {
        consentAtMount.current = { entry, browserAttempt: pending.browserAttempt, generation: null };
      }
    }
    window.addEventListener('pagehide', advanceOperation);
    return () => {
      window.removeEventListener('pagehide', advanceOperation);
      mounted.current = false;
      operation.current += 1;
    };
  }, [advanceOperation]);
  const current = useCallback(
    (id: number, owner: string | null) =>
      mounted.current && operation.current === id && currentAccount.current === owner,
    [],
  );
  const clearOwned = useCallback(async (known: string, guard: () => boolean, permit: ProfilePushPermit): Promise<BrowserRevocation> => {
    try {
      // The token records the latest Enable, which may have finished or lost its tab.
      const observed = localStorage.getItem(BROWSER_ATTEMPT_KEY);
      const canClear = () => guard() && localStorage.getItem(BROWSER_ATTEMPT_KEY) === observed;
      if (!canClear()) return 'unconfirmed';
      const releasing = browserReleases.current.get(known);
      const reg = await navigator.serviceWorker.getRegistration('/');
      if (reg === undefined) return canClear() ? 'absent' : 'unconfirmed';
      if (!isOurWorker(reg)) return 'unconfirmed';
      const sub = await reg.pushManager.getSubscription();
      if (sub === null) return canClear() ? 'absent' : 'unconfirmed';
      if ((await fingerprint(sub)) !== known || !canClear()) return 'unconfirmed';
      // A fast explicit Enable can join startup cleanup once the native release has started.
      const inFlight = releasing ?? browserReleases.current.get(known);
      if (inFlight) return (await inFlight) ? 'unsubscribed' : 'unconfirmed';
      const result = permit.native('unsubscribe', canClear, () => sub.unsubscribe(), async (released) => ({
        outcome: released ? 'applied' : 'unchanged',
        observation: await observeNativeEffect('unsubscribe'),
      }), { fingerprint: known }, () => observeNativeEffect('unsubscribe'));
      browserReleases.current.set(known, result);
      try {
        return (await result) ? 'unsubscribed' : 'unconfirmed';
      } finally {
        browserReleases.current.delete(known);
      }
    } catch {
      return 'unconfirmed';
    }
  }, []);

  const releaseDepartedPending = useCallback(async (
    target: PendingCreation,
    guard: () => boolean,
    onDeferred?: () => void,
  ) => {
    const guestCanCompensate = () => guard() && currentAccount.current === null
      && currentAdmissionMode.current === 'required' && !lostCredential.current;
    if (!guestCanCompensate()) return;
    const permit = await compensatePush(target);
    if (!permit) {
      if (guard()) onDeferred?.();
      return;
    }
    try {
      if (!guestCanCompensate()) return;
      const pending = readPending(target.accountId);
      const withdrawn: PendingCreation = { ...target, withdrawn: true };
      if (!pending || (!samePending(pending, target) && !samePending(pending, withdrawn))
        || sameInstallation(read(), pending)) return;
      const release = () => clearOwned(pending.fingerprint, () => {
        if (!guestCanCompensate() || !samePending(readPending(target.accountId), pending)
          || read()?.fingerprint === pending.fingerprint) return false;
        const replacementAttempt = enabling.current;
        return !(replacementAttempt && current(replacementAttempt.id, replacementAttempt.owner))
          && !pendingUsesEndpoint(pending.fingerprint, pending);
      }, permit);
      const explicit = settlingDisable.current?.pendingBrowserRevocation;
      if (!explicit || !samePending(explicit.pending, pending) || await explicit.result === 'unconfirmed') {
        await release();
      }
    } finally {
      await permit.close();
    }
  }, [clearOwned, current]);

  const deleteRemote = useCallback(async (
    stored: Pick<Stored, 'accountId' | 'installationId'>,
    owner: string | null,
    pendingCreate: PendingCreation | null,
    permit: ProfilePushPermit,
    key: string,
    authorize: boolean,
    guard: () => boolean,
  ): Promise<ServerRevocation> => {
    if (!owner || stored.accountId !== owner) return 'unconfirmed';
    try {
      if (authorize && !await permit.authorizeWrite({ method: 'DELETE', installationId: stored.installationId, key, pendingCreate: pendingCreate !== null })) return 'unconfirmed';
      if (!guard()) return 'unconfirmed';
      const response = await fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
        method: 'DELETE',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'X-TimeTag-Account': encodeURIComponent(owner), ...permit.mutationHeaders(), 'Idempotency-Key': key,
          ...(pendingCreate ? { 'X-TimeTag-Pending-Create': '1' } : {}) },
      });
      if (response.status === 204) return 'revoked';
      if (response.status === 404 && (await json(response))?.error === 'subscription-not-found') return 'missing';
      return 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }, []);

  const finishCleanup = useCallback((stored: Stored, released: boolean) => {
    if (released) {
      if (sameStored(read(), stored) && !remove()) return false;
      return !sameCleanup(readCleanup(), stored) || removeCleanup(stored);
    }
    const consent = read();
    if ((!consent || sameStored(consent, stored)) && writeCleanup(stored) && sameStored(read(), stored)) remove();
    return false;
  }, []);

  const revokeKnown = useCallback(async (
    target: Stored,
    owner: string,
    permit: ProfilePushPermit,
    key: string,
    guard: () => boolean,
    authorize = false,
  ) => {
    if (!guard()) return false;
    const consent = read();
    if (sameInstallation(consent, target) && !sameStored(consent, target)) {
      return permit.local(guard, () => !sameCleanup(readCleanup(), target) || removeCleanup(target));
    }
    // Installation storage was written after confirmation, including legacy consent without a version.
    const stored: Stored = sameStored(consent, target) ? { ...target, creationOutcomeKnown: true } : target;
    // Start both channels at once. Their outcome is durable separately so a
    // browser or service outage cannot turn an opted-out device into consent.
    const cleanupPersisted = await permit.local(guard, () => {
      if (!writeCleanup(stored)) return false;
      if (sameStored(read(), stored)) remove();
      return true;
    });
    const [remote, local] = await Promise.all([
      deleteRemote(stored, owner, null, permit, key, authorize, guard),
      clearOwned(stored.fingerprint, () => {
        const consent = read();
        const pending = readPending(stored.accountId);
        const ownPending = pending?.installationId === stored.installationId ? pending : undefined;
        return guard() && (!consent || sameStored(consent, stored)) && !pendingUsesEndpoint(stored.fingerprint, ownPending);
      }, permit),
    ]);
    if (!guard()) return false;
    // If cleanup storage is unavailable, retain the original consent record
    // until one revocation channel succeeds. It remains a retryable recovery
    // identity and must not prevent either revocation attempt.
    if (!cleanupPersisted && remote === 'unconfirmed' && local === 'unconfirmed') return false;
    const released = remote === 'revoked' || (!stored.needsRemoteRevoke && (
      local === 'unsubscribed' || (local === 'absent' && remote === 'missing' && stored.creationOutcomeKnown === true)
    ));
    return permit.local(guard, () => finishCleanup(stored, released));
  }, [clearOwned, deleteRemote, finishCleanup]);

  const disable = useCallback(async () => {
    const owner = currentAccount.current;
    const exactGeneration = currentGeneration.current;
    if (!owner || !exactGeneration || pause) return;
    if (settlingDisable.current?.owner === owner && current(settlingDisable.current.id, owner)) return;
    setDisableRefusal(null);
    const id = advanceOperation();
    const consent = read();
    const pending = readPending(owner);
    const ownedConsent = consent?.accountId === owner ? consent : null;
    const persistedCleanup = readCleanup();
    const cleanup = persistedCleanup?.accountId === owner ? persistedCleanup
      : disableRecovery?.accountId === owner ? disableRecovery : null;
    const stored = sameStored(ownedConsent, cleanup) ? cleanup : ownedConsent ?? cleanup;
    if (!stored && !pending) {
      if (current(id, owner)) {
        setVerified(null);
        setState('inactive');
      }
      return;
    }
    const attempt: DisableAttempt = { id, owner, replacementObserved: false };
    settlingDisable.current = attempt;
    setDisableScope({ owner, generation: exactGeneration });
    const ownsAction = () => current(id, owner) && currentGeneration.current === exactGeneration;
    let reconcileAfterSettlement: 'read-only' | 'normal' | null = null;
    let storedRevoked: boolean | null = null;
    let permit: ProfilePushPermit | null = null;
    try {
      const target = pending ?? stored;
      if (!target) return;
      const key = pending ? `withdraw-${pending.idempotencyKey}` : crypto.randomUUID();
      permit = await withdrawPush(exactGeneration, target.installationId, key, pending !== null);
      if (!ownsAction()) return;
      if (!permit) {
        const refusal = { owner, generation: exactGeneration, consent, pending, cleanup: persistedCleanup };
        if (!attempt.replacementObserved && matchesDisableTarget(refusal, read(), readPending(owner), readCleanup())) {
          setDisableRefusal(refusal);
        }
        return;
      }
      const withdrawal = permit;
      setVerified(null);
      if (pending) {
        const withdrawn: PendingCreation = { ...pending, withdrawn: true };
        if (withdrawal.role === 'remote-only') {
          const result = await deleteRemote(withdrawn, owner, withdrawn, withdrawal, key, false, ownsAction);
          if (ownsAction()) {
            setState(result === 'revoked' ? 'inactive' : 'failed');
            if (result === 'revoked') {
              setPendingWithdrawal(null);
              reconcileAfterSettlement = 'normal';
            }
          }
          return;
        }
        const marked = pending.withdrawn || await withdrawal.local(
          () => ownsAction() && samePending(readPending(owner), pending),
          () => writePending(withdrawn, pending),
        );
        if (!ownsAction()) return;
        const currentPending = readPending(owner);
        // A peer can mark this same creation withdrawn while admission is pending.
        const owned = marked || samePending(currentPending, withdrawn) ? withdrawn : pending;
        if (!samePending(currentPending, owned)) {
          if (current(id, owner)) setState('failed');
          return;
        }
        setPendingWithdrawal(owned);
        const ownsWithdrawal = () => ownsAction() && samePending(readPending(owner), owned);
        const remoteRevocation = deleteRemote(withdrawn, owner, withdrawn, withdrawal, key, false, ownsWithdrawal);
        const browserRevocation = clearOwned(withdrawn.fingerprint, () => {
          const storedConsent = read();
          return ownsWithdrawal() && sameStored(storedConsent, consent)
            && (storedConsent?.fingerprint !== withdrawn.fingerprint || sameInstallation(storedConsent, withdrawn))
            && !pendingUsesEndpoint(withdrawn.fingerprint, owned);
        }, withdrawal);
        attempt.pendingBrowserRevocation = { pending: owned, result: browserRevocation };
        const [remote] = await Promise.all([remoteRevocation, browserRevocation]);
        if (!ownsWithdrawal()) {
          reconcileAfterSettlement = 'read-only';
          return;
        }
        const revoked = remote === 'revoked' && await withdrawal.local(ownsWithdrawal, () =>
          (!sameInstallation(read(), withdrawn) || (sameStored(read(), consent) && remove())) && removePending(owned));
        if (!ownsAction()) return;
        if (revoked) setPendingWithdrawal(null);
        setState(revoked ? 'inactive' : 'failed');
        if (revoked && read()) reconcileAfterSettlement = 'normal';
        return;
      }
      if (!stored) return;
      storedRevoked = withdrawal.role === 'owner'
        ? await revokeKnown(stored, owner, withdrawal, key, ownsAction)
        : await deleteRemote(stored, owner, null, withdrawal, key, false, ownsAction) === 'revoked';
    } catch {
      if (ownsAction()) setState('failed');
    } finally {
      try {
        await permit?.close();
      } finally {
        if (settlingDisable.current === attempt) {
          // Keep the action pending until a fresh click can enter the handler.
          settlingDisable.current = null;
          setDisableScope(null);
          if (ownsAction()) {
            if (stored && storedRevoked !== null) {
              const replacement = read();
              if (replacement?.accountId === owner && (attempt.replacementObserved || !sameStored(replacement, consent))) {
                setState('pending');
                reconcileAfterSettlement = 'normal';
              } else {
                const recovery = storedRevoked ? null : stored;
                setDisableRecovery(recovery);
                setState(recovery ? 'failed' : 'inactive');
              }
            }
            if (reconcileAfterSettlement === 'read-only') readOnlyReconcile.current = owner;
            if (reconcileAfterSettlement) setRevision((value) => value + 1);
          }
        }
      }
    }
  }, [advanceOperation, clearOwned, current, deleteRemote, disableRecovery, revokeKnown, pause]);

  const runEnable = useCallback(async (purpose: 'enable' | 'retry') => {
    if (!accountId) {
      setState('inactive');
      return;
    }
    if (!supported()) {
      setState('unsupported');
      return;
    }
    if (pushDisabled || !generation || pause === 'paused' || (pause === 'reconciled' && purpose !== 'enable')) {
      setState(pushDisabled ? 'unsupported' : 'unavailable');
      return;
    }
    if (foreignCleanupGeneration.current === generation) return;
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    const sameSessionTransition = () => currentGeneration.current === generation && !lostCredential.current;
    const resuming = pause === 'reconciled';
    const owner = accountId;
    if (enabling.current?.owner === owner && current(enabling.current.id, owner)) return;
    let pending = readPending(owner);
    if (!resuming && (pending?.withdrawn || (pendingWithdrawal && samePending(pending, pendingWithdrawal)))) return;
    consentAtMount.current = null;
    const observedConsent = read();
    const foreignConsent = observedConsent?.accountId !== owner ? observedConsent : null;
    const cleanup = observedConsent ? null : readCleanup();
    const foreignRecovery = cleanup?.accountId !== owner ? cleanup : null;
    setDisableRefusal(null);
    const id = advanceOperation();
    const attempt: EnableAttempt = { id, owner, observedConsent, reconcileAfterSettlement: false, pendingCreation: pending };
    enabling.current = attempt;
    setState('pending');
    setVerified(null);
    let expectedBrowserToken: string | null = null;
    let permit: ProfilePushPermit | null = null;
    try {
      // Capture browser ownership before this intent can wait or another account can Enable.
      expectedBrowserToken = localStorage.getItem(BROWSER_ATTEMPT_KEY);
      const foreignTakeover = foreignConsent;
      const sameAttempt = () => current(id, owner) && sameSessionTransition() && ownsBrowserAttempt(expectedBrowserToken);
      let permission: NotificationPermission = Notification.permission;
      if (permission === 'default') {
        const permissionPermit = await armPush(generation, purpose);
        if (!permissionPermit) {
          if (current(id, owner)) setState('failed');
          return;
        }
        try {
          permission = await permissionPermit.native('permission',
            () => sameAttempt() && navigator.userActivation?.isActive !== false,
            () => Notification.requestPermission(),
            (value) => ({ outcome: value === 'default' ? 'unchanged' : 'applied', observation: { permission: value } }),
            { permission: 'default' }, () => observeNativeEffect('permission'));
        } finally {
          await permissionPermit.close('cancel');
        }
      }
      if (!current(id, owner)) return;
      if (permission === 'denied') {
        setState('denied');
        return;
      }
      if (permission !== 'granted') {
        setState('failed');
        return;
      }
      if (!current(id, owner) || !sameSessionTransition()) return;
      const configResponse = await fetch('/api/account/push/config', { cache: 'no-store' });
      const config = await json(configResponse);
      if (!current(id, owner)) return;
      const key = applicationServerKey(config?.applicationServerKey);
      if (!configResponse.ok || !key) {
        setState(configResponse.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      let previous = attempt.observedConsent;
      // A profile response can still report the old owner after a peer has signed in.
      const stillOwnsAttempt = () => current(id, owner) && sameSessionTransition() && ownsBrowserAttempt(expectedBrowserToken)
        && sameStored(read(), previous)
        && samePending(readPending(owner), pending);
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      const existingWorker = await navigator.serviceWorker.getRegistration('/');
      let reg = existingWorker;
      if (!reg && (!pending || resuming) && stillOwnsAttempt()) {
        const workerPermit = await armPush(generation, purpose);
        if (!workerPermit) {
          if (current(id, owner)) setState('failed');
          return;
        }
        try {
          reg = await workerPermit.native(
            'worker-register', stillOwnsAttempt, () => navigator.serviceWorker.register(WORKER, { scope: '/' }),
            (value) => ({ outcome: 'applied', observation: { worker: isOurWorker(value) ? 'present' : 'absent' } }),
            { worker: 'absent' }, () => observeNativeEffect('worker-register'),
          );
        } finally {
          await workerPermit.close('cancel');
        }
      }
      if (!current(id, owner)) return;
      if (!reg || !isOurWorker(reg)) {
        setState('failed');
        return;
      }
      await navigator.serviceWorker.ready;
      if (!current(id, owner)) return;
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      let sub = await reg.pushManager.getSubscription();
      const previousFingerprint = sub ? await fingerprint(sub) : null;
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      const deferredCleanup = deferredPendingCleanup.current;
      const deferred = !previous && !pending && deferredCleanup?.browserAttempt === expectedBrowserToken
        ? deferredCleanup : null;
      const matchesDeferred = (entry: PendingCreation, endpointFingerprint: string) => {
        if (entry.accountId === owner || entry.fingerprint !== endpointFingerprint) return false;
        const observed = readPending(entry.accountId);
        return samePending(observed, entry) || samePending(observed, { ...entry, withdrawn: true });
      };
      const departed = previousFingerprint === null ? undefined : deferred?.records.find((entry) => matchesDeferred(entry, previousFingerprint));
      if (foreignTakeover || departed) {
        const ownerCheck = await checkEnableOwner(owner, generation);
        if (!stillOwnsAttempt()) {
          attempt.reconcileAfterSettlement = true;
          return;
        }
        if (ownerCheck !== 'current') {
          setState(ownerCheck === 'unavailable' ? 'unavailable' : 'inactive');
          return;
        }
      }
      const previousPending = Array.from(pendingCreations()).filter((entry) => entry.accountId !== owner);
      const departure = pending ? undefined : departed ?? previousPending.find((entry) => entry.fingerprint === previousFingerprint) ?? previousPending[0];
      permit = await armPush(generation, purpose, departure);
      if (!permit || !stillOwnsAttempt()) {
        if (current(id, owner)) setState('failed');
        return;
      }
      const admitted = permit;
      // No compliant tab has changed the native endpoint since this grant.
      // Re-read after the read-only preflight, which intentionally holds no permit.
      const grantedSubscription = await reg.pushManager.getSubscription();
      if ((grantedSubscription ? await fingerprint(grantedSubscription) : null) !== previousFingerprint || !stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      sub = grantedSubscription;
      if (foreignTakeover && Array.from(pendingCreations()).some((entry) => entry.accountId !== owner && !entry.withdrawn
        && !(admitted.departure !== null && departure && samePending(entry, departure)))) {
        setState('failed');
        return;
      }
      if (resuming && pending && !pending.withdrawn && !sub && !sameInstallation(previous, pending)
        && previous?.fingerprint !== pending.fingerprint) {
        const orphan = pending;
        const withdrawalKey = `withdraw-${orphan.idempotencyKey}`;
        const stillAbsent = async () => {
          const registration = await navigator.serviceWorker.getRegistration('/');
          return registration !== undefined && isOurWorker(registration)
            && await registration.pushManager.getSubscription() === null && stillOwnsAttempt();
        };
        // Retire the old create durably before replacing its only local recovery record.
        const status = await readPushStatus();
        if (status?.state !== 'reconciled' || !stillOwnsAttempt()
          || !await admitted.authorizeWrite({ method: 'DELETE', installationId: orphan.installationId, key: withdrawalKey, pendingCreate: true })
          || !await stillAbsent()
          || await deleteRemote(orphan, owner, orphan, admitted, withdrawalKey, false, stillOwnsAttempt) !== 'revoked'
          || !await stillAbsent()
          || !await admitted.local(stillOwnsAttempt, () => removePending(orphan))) {
          if (current(id, owner)) setState('failed');
          return;
        }
        pending = null;
        attempt.pendingCreation = null;
      }
      if (resuming && pending?.withdrawn) {
        const withdrawn = pending;
        const response = await fetch(`/api/account/push/subscriptions/${withdrawn.installationId}`, {
          cache: 'no-store', redirect: 'error', headers: { 'X-TimeTag-Account': encodeURIComponent(owner) },
        });
        const receipt = response.ok ? subscriptionReceipt(await json(response)) : null;
        if (!receipt || !stillOwnsAttempt()) {
          if (current(id, owner)) setState('failed');
          return;
        }
        if (receipt.state === 'inactive' || receipt.state === 'missing') {
          if (!await admitted.local(stillOwnsAttempt, () => removePending(withdrawn))) {
            setState('failed');
            return;
          }
          pending = null;
          attempt.pendingCreation = null;
        }
      }
      if (pending && (!resuming || !pending.withdrawn) && (!sub || previousFingerprint !== pending.fingerprint || !same(sub.options.applicationServerKey, key)
        || (previous?.fingerprint === pending.fingerprint && !sameInstallation(previous, pending)))) {
        setState('failed');
        return;
      }
      if (foreignTakeover && !pending && sub && previousFingerprint !== foreignTakeover.fingerprint) {
        setState('failed');
        return;
      }
      let reused = !pending && (
        sub &&
          previous &&
          previous.accountId === owner &&
          previous.fingerprint === previousFingerprint &&
          same(sub.options.applicationServerKey, key)
      ) ? previous : null;
      let resumeVersion: number | undefined;
      if (resuming && reused) {
        const response = await fetch(`/api/account/push/subscriptions/${reused.installationId}`, {
          cache: 'no-store', redirect: 'error', headers: { 'X-TimeTag-Account': encodeURIComponent(owner) },
        });
        const receipt = response.ok ? subscriptionReceipt(await json(response)) : null;
        if (!stillOwnsAttempt() || !receipt) {
          if (current(id, owner)) setState('failed');
          return;
        }
        if (receipt.state === 'active') resumeVersion = receipt.subscriptionVersion;
        else reused = null;
      }
      if (!resuming && reused && reused.subscriptionVersion === undefined) {
        // Reconcile legacy consent before a later explicit retry can renew it.
        attempt.reconcileAfterSettlement = true;
        return;
      }
      if (!stillOwnsAttempt()) {
        if (current(id, owner)) setState('failed');
        return;
      }
      let withdrawnDeparture: PendingCreation | undefined;
      const correlatedDeparture = departure && admitted.departure ? departure : undefined;
      const target = departed ?? correlatedDeparture;
      if (target) {
        if (!correlatedDeparture || !samePending(target, correlatedDeparture)) {
          setState('failed');
          return;
        }
        const withdrawn: PendingCreation = { ...target, withdrawn: true };
        if (pendingUsesEndpoint(target.fingerprint, target)) {
          setState('failed');
          return;
        }
        // Keep the departed account's request identity for withdrawal under that account.
        if (!samePending(readPending(target.accountId), withdrawn)) {
          await admitted.local(stillOwnsAttempt, () => writePending(withdrawn, target));
        }
        if (!samePending(readPending(target.accountId), withdrawn) || !stillOwnsAttempt()) {
          if (current(id, owner)) setState('failed');
          return;
        }
        withdrawnDeparture = withdrawn;
      }
      const browserToken = crypto.randomUUID();
      if (!await admitted.local(stillOwnsAttempt, () => startBrowserAttempt(browserToken, expectedBrowserToken) === 'started')) {
        if (!ownsBrowserAttempt(expectedBrowserToken)) attempt.reconcileAfterSettlement = true;
        else if (current(id, owner)) setState('failed');
        return;
      }
      expectedBrowserToken = browserToken;
      if (deferred && deferredPendingCleanup.current === deferred) deferred.browserAttempt = browserToken;
      let replacedEndpoint: string | null = null;
      if (sub && previousFingerprint && !reused && !pending) {
        replacedEndpoint = sub.endpoint;
        const released = await clearOwned(previousFingerprint, () => stillOwnsAttempt()
          && (!withdrawnDeparture || samePending(readPending(withdrawnDeparture.accountId), withdrawnDeparture))
          && !pendingUsesEndpoint(previousFingerprint), admitted);
        if (released === 'unconfirmed') {
          if (current(id, owner)) setState('failed');
          return;
        }
        if (!current(id, owner)) return;
        const remaining = await reg.pushManager.getSubscription();
        if (!current(id, owner)) return;
        if (remaining) {
          setState('failed');
          return;
        }
        sub = null;
      }
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      const acquiringEndpoint = sub === null;
      sub ??= await admitted.native(
        'subscribe', stillOwnsAttempt, () => reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }),
        async (created) => ({ outcome: 'applied', observation: { fingerprint: await fingerprint(created) } }),
        { fingerprint: null }, () => observeNativeEffect('subscribe'),
      );
      const hash = await fingerprint(sub);
      const ownsAcquiredEndpoint = () => {
        const replacement = enabling.current;
        return !lostCredential.current && ownsBrowserAttempt(browserToken) && !(replacement && replacement !== attempt && current(replacement.id, replacement.owner))
          && read()?.fingerprint !== hash && !pendingUsesEndpoint(hash);
      };
      const releaseUnregistered = async () => {
        if (sameSessionTransition() && current(id, owner)) return clearOwned(hash, ownsAcquiredEndpoint, admitted);
        const guestCanCompensate = () => ownsAcquiredEndpoint() && currentAccount.current === null && currentAdmissionMode.current === 'required';
        if (!guestCanCompensate()) return 'unconfirmed';
        const compensation = await compensatePush({ fingerprint: hash });
        if (!compensation) return 'unconfirmed';
        try {
          return await clearOwned(hash, guestCanCompensate, compensation);
        } finally {
          await compensation.close();
        }
      };
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        if (acquiringEndpoint) await releaseUnregistered();
        return;
      }
      // Cold-start cleanup may already have released a withdrawn endpoint before this click.
      const matchesWithdrawn = (entry: PendingCreation) => entry.accountId !== owner && entry.fingerprint === hash
        && samePending(readPending(entry.accountId), { ...entry, withdrawn: true });
      const provedReleased = admitted.departure === 'compensated' && correlatedDeparture && correlatedDeparture.fingerprint === hash;
      const matchesPriorEndpoint = acquiringEndpoint && !provedReleased && (pendingAtMount.current?.records.some(matchesWithdrawn)
        || deferred?.records.some((entry) => matchesDeferred(entry, hash)));
      const matchesForeignRecovery = acquiringEndpoint && !pending && foreignRecovery?.fingerprint === hash;
      if (sub.endpoint === replacedEndpoint || foreignTakeover?.fingerprint === hash || matchesForeignRecovery || matchesPriorEndpoint) {
        await clearOwned(hash, () => stillOwnsAttempt() && !pendingUsesEndpoint(hash), admitted);
        if (current(id, owner)) setState('failed');
        return;
      }
      if (replacedEndpoint !== null) {
        // Do not carry a prior account's consent into a new subscription.
        if (previous && await admitted.local(stillOwnsAttempt, remove)) {
          previous = null;
          attempt.observedConsent = null;
        }
      }
      const nextId = pending?.installationId ?? reused?.installationId ?? crypto.randomUUID();
      const next: Stored = {
        accountId: owner,
        installationId: nextId,
        consent: true,
        fingerprint: hash,
        expiresAt: null,
      };
      const permissionGranted = () => Notification.permission === 'granted';
      const canConfirm = () => stillOwnsAttempt() && permissionGranted();
      const liveSubscription = async () => {
        const live = await reg.pushManager.getSubscription();
        return live && same(live.options.applicationServerKey, key) && (await fingerprint(live)) === hash && canConfirm()
          ? live : null;
      };
      const showInterruptedState = () => {
        if (current(id, owner)) {
          if (!stillOwnsAttempt()) attempt.reconcileAfterSettlement = true;
          else setState(Notification.permission === 'denied' ? 'denied' : 'failed');
        }
      };
      if (!canConfirm()) {
        if (acquiringEndpoint) await releaseUnregistered();
        showInterruptedState();
        return;
      }
      const recovering = pending !== null;
      if (!reused && !pending) {
        const tentative: PendingCreation = { accountId: owner, installationId: nextId, fingerprint: hash, idempotencyKey: crypto.randomUUID() };
        if (!await admitted.local(stillOwnsAttempt, () => writePending(tentative, null))) {
          // With no registered installation, Retry can rediscover and release any surviving local endpoint.
          await releaseUnregistered();
          showInterruptedState();
          return;
        }
        pending = tentative;
        attempt.freshCreation = true;
        attempt.pendingCreation = tentative;
        setRevision((value) => value + 1);
      }
      const url = `/api/account/push/subscriptions/${nextId}`;
      let response: Response | null = null;
      let result: Record<string, unknown> | null = null;
      let previousVersion = resumeVersion ?? reused?.subscriptionVersion;
      if (recovering) {
        response = await fetch(url, {
          cache: 'no-store', headers: { 'X-TimeTag-Account': encodeURIComponent(owner) },
        }).catch(() => null);
        result = response ? await json(response) : null;
        if (!canConfirm()) {
          showInterruptedState();
          return;
        }
        const observed = subscriptionReceipt(result);
        if (!response?.ok || !observed || observed.state === 'inactive') {
          setState(observed?.state === 'inactive' ? 'expired' : !response || response.status >= 500 ? 'unavailable' : 'failed');
          return;
        }
        // Recovery can replay only the original create after an authoritative missing result.
        if (observed.state === 'missing' || resuming) {
          if (resuming && observed.state === 'active') previousVersion = observed.subscriptionVersion;
          response = null;
        }
      }
      if (!response) {
        const live = await liveSubscription();
        if (!live || !canConfirm()) {
          if (!recovering && pending && stillOwnsAttempt()) {
            const previousPending = pending;
            const discarded = await admitted.local(stillOwnsAttempt, () => removePending(previousPending));
            if (discarded) {
              pending = null;
              attempt.pendingCreation = null;
              await releaseUnregistered();
            }
          }
          showInterruptedState();
          return;
        }
        if (resuming && recovering && pending) {
          const previousPending = pending;
          const renewedPending = { accountId: owner, installationId: nextId, fingerprint: hash, idempotencyKey: crypto.randomUUID() };
          if (!await admitted.local(canConfirm, () => writePending(renewedPending, previousPending))) {
            showInterruptedState();
            return;
          }
          pending = renewedPending;
          attempt.pendingCreation = renewedPending;
        }
        const writeKey = pending?.idempotencyKey ?? crypto.randomUUID();
        if (!await admitted.authorizeWrite({ method: 'PUT', installationId: nextId, key: writeKey }) || !canConfirm()) {
          showInterruptedState();
          return;
        }
        response = await fetch(url, {
          method: 'PUT',
          cache: 'no-store',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'X-TimeTag-Account': encodeURIComponent(owner),
            ...admitted.mutationHeaders(),
            'Idempotency-Key': writeKey,
            ...(previousVersion === undefined ? {} : { 'If-Match': `"${previousVersion}"` }),
          },
          body: JSON.stringify({ consent: true, subscription: live.toJSON() }),
        }).catch(() => null);
        result = response ? await json(response) : null;
      }
      if (!sameSessionTransition()) return;
      if (!response) {
        showInterruptedState();
        return;
      }
      const receipt = subscriptionReceipt(result);
      if (response.status === 412) {
        if (current(id, owner)) {
          if (pending) showInterruptedState();
          else if (read()) {
            readOnlyReconcile.current = owner;
            attempt.reconcileAfterSettlement = true;
          } else {
            setState(() => Notification.permission === 'denied' ? 'denied' : 'inactive');
          }
        }
        return;
      }
      if (response.status === 422 && result?.error === 'unsupported-endpoint') {
        const finishSuperseded = async () => {
          const rejected = pending;
          const replacement = read();
          if (!resuming && !recovering && rejected && !rejected.withdrawn && replacement?.accountId === owner
            && !sameInstallation(replacement, rejected) && !sameStored(replacement, previous)) {
            // The definitively rejected create leaves only its local marker to retire.
            const canRetire = () => current(id, owner) && sameSessionTransition()
              && samePending(readPending(owner), rejected) && sameStored(read(), replacement);
            if (await admitted.local(canRetire, () => removePending(rejected))) {
              pending = null;
              attempt.pendingCreation = null;
            }
            // Release the old permit before reconciliation reads the replacement.
            await admitted.close('cancel');
            permit = null;
          }
          showInterruptedState();
        };
        if (!stillOwnsAttempt()) {
          await finishSuperseded();
          return;
        }
        if (reused) {
          // Endpoint validation may reject before the server checks the version.
          // Leave the established endpoint available for an explicit Disable.
          if (permissionGranted()) setState('unsupported-endpoint');
          else showInterruptedState();
          return;
        }
        const released = (await clearOwned(hash, stillOwnsAttempt, admitted)) === 'unsubscribed';
        if (!current(id, owner) || !sameSessionTransition()) return;
        if (!stillOwnsAttempt()) {
          await finishSuperseded();
          return;
        }
        let recoverable = released;
        if (!released) {
          const cleanup: Stored = { ...next, creationOutcomeKnown: true };
          recoverable = await admitted.local(stillOwnsAttempt, () => writeCleanup(cleanup));
          if (recoverable) setDisableRecovery(cleanup);
        }
        const rejected = pending;
        if (recoverable && rejected && await admitted.local(stillOwnsAttempt, () => removePending(rejected))) pending = null;
        if (released && !pending && permissionGranted()) setState('unsupported-endpoint');
        else showInterruptedState();
        return;
      }
      if (!canConfirm()) {
        showInterruptedState();
        const replacement = read();
        if (response.ok && pending && currentAccount.current === owner && replacement
          && !sameStored(replacement, previous) && !sameInstallation(replacement, next)) {
          // Only the superseded remote ID is safe to retire. The live endpoint may belong to its replacement.
          const withdrawn: PendingCreation = { ...pending, withdrawn: true };
          const priorPending = pending;
          const canRetire = () => current(id, owner) && sameSessionTransition()
            && samePending(readPending(owner), priorPending) && sameStored(read(), replacement);
          if (await admitted.local(canRetire, () => writePending(withdrawn, priorPending))) {
            const stillWithdrawn = () => current(id, owner) && sameSessionTransition()
              && samePending(readPending(owner), withdrawn) && sameStored(read(), replacement);
            if (await deleteRemote(withdrawn, owner, withdrawn, admitted, `withdraw-${withdrawn.idempotencyKey}`, true, stillWithdrawn) === 'revoked') {
              await admitted.local(stillWithdrawn, () => removePending(withdrawn));
            }
          }
        }
        return;
      }
      if (response.status === 422 && !recovering && pending && stillOwnsAttempt()) {
        const rejected = pending;
        await admitted.local(stillOwnsAttempt, () => removePending(rejected));
      }
      if (!response.ok || receipt?.state !== 'active' || !future(receipt.expiresAt)
        || (previousVersion !== undefined && receipt.subscriptionVersion <= previousVersion)) {
        if (response.ok && reused) {
          attempt.reconcileAfterSettlement = true;
        }
        setState(response.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      if (!(await liveSubscription()) || !canConfirm()) {
        showInterruptedState();
        return;
      }
      next.expiresAt = receipt.expiresAt;
      next.subscriptionVersion = receipt.subscriptionVersion;
      const finalized = await admitted.local(canConfirm, () => {
        if (!write(next)) return false;
        if (pending) removePending(pending);
        removeCleanup(reused ?? next);
        return true;
      }, 'consent');
      if (!finalized || !current(id, owner) || !sameSessionTransition() || !sameStored(read(), next)) {
        showInterruptedState();
        return;
      }
      if (deferred && deferredPendingCleanup.current === deferred) deferredPendingCleanup.current = null;
      const completed = await admitted.close();
      if (completed) permit = null;
      if (!completed || !current(id, owner) || !sameSessionTransition() || !sameStored(read(), next)) {
        showInterruptedState();
        return;
      }
      setPause(null);
      setPendingWithdrawal(null);
      verifiedGeneration.current = generation;
      setVerified(next);
      setState('active');
    } catch {
      if (current(id, owner)) setState('failed');
    } finally {
      if (enabling.current?.id === id) enabling.current = null;
      if (!sameSessionTransition()) {
        // Keep any pending create available for an explicit retry under its owner.
        if (current(id, owner)) setState(readPending(owner) || read()?.accountId === owner ? 'failed' : 'inactive');
      } else if (attempt.reconcileAfterSettlement && mounted.current && currentAccount.current === owner) {
        // This tab may still report the old account when its peer has already confirmed consent.
        if (!ownsBrowserAttempt(expectedBrowserToken)) readOnlyReconcile.current = owner;
        setRevision((value) => value + 1);
      }
      await permit?.close('cancel');
      if (resuming && current(id, owner)) {
        setState((value) => value === 'active' || value === 'denied' ? value : 'inactive');
      }
    }
  }, [accountId, advanceOperation, clearOwned, current, deleteRemote, generation, pause, pendingWithdrawal, pushDisabled]);

  const enable = useCallback(() => runEnable('enable'), [runEnable]);
  const retry = useCallback(() => runEnable('retry'), [runEnable]);

  useEffect(() => {
    const previous = bound.current;
    // Loading and unavailable are transient refresh states, not authoritative account transitions.
    if (account.kind === 'loading' || account.kind === 'unavailable') return;
    bound.current = accountId;
    const startup = consentAtMount.current;
    if (startup && previous === undefined && generation && startup.entry.accountId !== accountId) {
      startup.generation = generation;
    }
    if (!generation || startup?.generation !== generation) consentAtMount.current = null;
    if (credentialLost || pushDisabled) {
      setVerified(null);
      setState(pushDisabled ? 'unsupported' : 'inactive');
      return;
    }
    const controller = new AbortController();
    let recheck = 0;
    const ownsScope = () => !controller.signal.aborted && mounted.current
      && currentAccount.current === accountId && currentGeneration.current === generation && !lostCredential.current;
    const reconcile = async () => {
      const pendingEnable = enabling.current;
      const pendingDisable = settlingDisable.current;
      if (previous && previous !== accountId) {
        const departedEnable = pendingEnable?.owner === previous ? pendingEnable : null;
        if (departedEnable && operation.current === departedEnable.id) advanceOperation();
        const departedDisable = pendingDisable?.owner === previous ? pendingDisable : null;
        // A lost or late response can settle before this effect and leave only the stored PUT identity.
        const departedPending = departedEnable?.pendingCreation ?? departedDisable?.pendingBrowserRevocation?.pending
          ?? readPending(previous);
        if (departedPending) {
          try {
            const browserAttempt = localStorage.getItem(BROWSER_ATTEMPT_KEY);
            void releaseDepartedPending(departedPending, () => mounted.current && currentAccount.current !== previous
              && ownsBrowserAttempt(browserAttempt), () => {
              // A later explicit Enable can recover this departure under its own permit.
              const deferred = deferredPendingCleanup.current;
              const records = deferred?.browserAttempt === browserAttempt ? deferred.records : [];
              deferredPendingCleanup.current = {
                browserAttempt,
                records: [...records.filter((entry) => entry.accountId !== previous), departedPending],
              };
            });
          } catch { /* Browser ownership cannot be established. */ }
        }
      }
      const deferred = deferredPendingCleanup.current;
      if (accountId && deferred) {
        deferred.records = deferred.records.filter((entry) => entry.accountId !== accountId);
        if (deferred.records.length === 0) deferredPendingCleanup.current = null;
      }
      if (pendingEnable && current(pendingEnable.id, pendingEnable.owner)) return;
      if (pendingDisable && current(pendingDisable.id, pendingDisable.owner)) return;
      if (generation && foreignCleanupGeneration.current === generation) return;
      const readOnly = accountId !== null && readOnlyReconcile.current === accountId;
      readOnlyReconcile.current = null;
      if (readOnly) consentAtMount.current = null;
      const startupPending = pendingAtMount.current;
      if (previous === undefined && startupPending) {
        // A cold tab may be the first one to observe that the pending owner signed out.
        startupPending.records = startupPending.records.filter((entry) => entry.accountId !== accountId);
        if (!readOnly) {
          for (const entry of startupPending.records) {
            void releaseDepartedPending(entry, () => mounted.current && currentAccount.current !== entry.accountId
              && ownsBrowserAttempt(startupPending.browserAttempt));
          }
        }
      }
      let foreignStartup: StartupConsent | null = null;
      if (accountId && generation && supported()) {
        const observedOperation = operation.current;
        const ownsStatus = () => ownsScope() && operation.current === observedOperation;
        const status = await readPushStatus(controller.signal);
        // An explicit action can take ownership while this status read is in flight.
        if (!ownsStatus()) return;
        if (startup && consentAtMount.current === startup) {
          consentAtMount.current = null;
          if (!readOnly && status?.state === 'idle') foreignStartup = startup;
        }
        if (status?.state === 'paused') {
          setPause('paused');
          setVerified(null);
          setState('unavailable');
          if (status.terminal && status.effect && status.kind) {
            try {
              const observed = await observeNativeEffect(status.kind);
              if (ownsStatus() && await reconcilePush(status.effect, observed, generation, controller.signal) && ownsStatus()) {
                setPause('reconciled');
                setState('inactive');
                return;
              }
            } catch { /* Preserve the pause until a fresh observation can be proved. */ }
          }
          if (ownsScope()) recheck = window.setTimeout(() => setRevision((value) => value + 1), 1_000);
          return;
        }
        if (status?.state === 'reconciled') {
          setPause('reconciled');
          setVerified(null);
          setState('inactive');
          return;
        }
        if (status?.state === 'idle') setPause(null);
      }
      const stored = read();
      const clean = async (entry: Stored) => {
        if (!generation || !accountId || entry.accountId !== accountId || !ownsScope()) return;
        const permit = await armPush(generation, 'maintenance');
        if (!permit) return;
        try {
          const released = await revokeKnown(entry, accountId, permit, crypto.randomUUID(), () => ownsScope()
            && (sameCleanup(readCleanup(), entry) || sameStored(read(), entry)), true);
          if (released && ownsScope()) setRevision((value) => value + 1);
        } finally {
          await permit.close();
        }
      };
      const pending = readPending(accountId);
      if (pending && (pending.withdrawn || !sameInstallation(stored, pending))) {
        setVerified(null);
        setState((status) => typeof Notification !== 'undefined' && Notification.permission === 'denied' && !pending.withdrawn
          ? 'denied'
          : status === 'unavailable' && !pending.withdrawn ? status : 'failed');
        return;
      }
      let cleanup = readCleanup();
      const persistReconciliation = async (persist: () => boolean) => {
        if (!generation || !ownsScope()) return false;
        const permit = await armPush(generation, 'maintenance');
        if (!permit) return false;
        try {
          return await permit.local(ownsScope, persist);
        } finally {
          await permit.close();
        }
      };
      if (pending && !readOnly) {
        void persistReconciliation(() => mounted.current && currentAccount.current === accountId
          && sameStored(read(), stored) && removePending(pending));
      }
      if (cleanup && stored && sameInstallation(stored, cleanup)
        && (cleanup.withdrawalId || !sameStored(stored, cleanup))) {
        // A newer consent takes precedence over recovery for the old version.
        if (!readOnly) {
          const replacedCleanup = cleanup;
          void persistReconciliation(() => mounted.current && currentAccount.current === accountId
            && sameStored(read(), stored) && removeCleanup(replacedCleanup));
        }
        cleanup = null;
      }
      // A failed explicit opt-out keeps either its cleanup record or the
      // original consent as the retry identity. Reconciliation must not revive
      // it as active while the user is being offered Disable Web Push again.
      if (disableRecovery?.accountId === accountId && (sameStored(cleanup, disableRecovery)
        || (!disableRecovery.withdrawalId && sameStored(stored, disableRecovery)))) {
        setVerified(null);
        setState('failed');
        return;
      }
      if (disableRecovery) setDisableRecovery(null);
      if (cleanup?.accountId === accountId && !stored) {
        setVerified(null);
        setDisableRecovery(cleanup);
        setState('failed');
        return;
      }
      if (cleanup && !readOnly) void clean(cleanup).catch(() => undefined);
      if (stored && stored.accountId !== accountId) {
        advanceOperation();
        setVerified(null);
        setState('inactive');
        if (!foreignStartup || !generation || !accountId || cleanup || !sameStored(stored, foreignStartup.entry)
          || enabling.current || settlingDisable.current) return;
        const { browserAttempt } = foreignStartup;
        const id = operation.current;
        const ownsForeignConsent = () => {
          if (!current(id, accountId) || currentGeneration.current !== generation || lostCredential.current
            || !ownsBrowserAttempt(browserAttempt) || !sameStored(read(), stored) || pendingUsesEndpoint(stored.fingerprint)) return false;
          try {
            return localStorage.getItem(CLEANUP_KEY) === null && localStorage.getItem(pendingKey(accountId)) === null;
          } catch {
            return false;
          }
        };
        if (!ownsForeignConsent()) return;

        // Only the consent present at mount can trigger this browser-only cleanup.
        // An explicit Enable can take ownership before cleanup starts, never during it.
        foreignCleanupGeneration.current = generation;
        setState('pending');
        try {
          const permit = await armPush(generation, 'maintenance');
          if (!permit) return;
          try {
            if (!ownsForeignConsent()) return;
            const registration = await navigator.serviceWorker.getRegistration('/');
            const subscription = registration && isOurWorker(registration) ? await registration.pushManager.getSubscription() : null;
            if (!subscription || await fingerprint(subscription) !== stored.fingerprint) return;
            const release = await clearOwned(stored.fingerprint, ownsForeignConsent, permit);
            await permit.local(ownsForeignConsent, () =>
              (release !== 'unconfirmed' || writeCleanup(stored)) && remove());
          } finally {
            await permit.close();
          }
        } finally {
          if (foreignCleanupGeneration.current === generation) foreignCleanupGeneration.current = null;
          if (current(id, accountId)) {
            if (read()?.accountId === accountId) setRevision((value) => value + 1);
            else setState('inactive');
          }
        }
        return;
      }
      if (previous && previous !== accountId) {
        advanceOperation();
        setVerified(null);
        if (!stored) {
          setState('inactive');
          return;
        }
      }
      if (!accountId || !generation || !supported()) {
        setVerified(null);
        setState(!accountId ? 'inactive' : !generation ? 'unavailable' : 'unsupported');
        return;
      }
      if (!stored) {
        setState((status) => Notification.permission === 'denied' ? 'denied'
          : status === 'unsupported-endpoint' ? status : 'inactive');
        return;
      }
      if (Notification.permission !== 'granted') {
        setVerified(null);
        setState(Notification.permission === 'denied' ? 'denied' : 'expired');
        return;
      }
      const owner = accountId;
      const id = advanceOperation();
      setState('pending');
      await Promise.all([
        fetch('/api/account/push/config', { cache: 'no-store' }),
        fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
          cache: 'no-store', headers: { 'X-TimeTag-Account': encodeURIComponent(owner) },
        }),
        navigator.serviceWorker.getRegistration('/'),
      ])
        .then(async ([configResponse, response, reg]) => {
          const [config, result] = await Promise.all([json(configResponse), json(response)]);
          if (!ownsScope() || !current(id, owner) || !sameStored(read(), stored)) return;
          const key = applicationServerKey(config?.applicationServerKey);
          if (response.status === 403) {
            setVerified(null);
            setState('unavailable');
            return;
          }
          if (!response.ok) {
            setState(configResponse.status >= 500 || response.status >= 500 ? 'unavailable' : 'failed');
            return;
          }
          const receipt = subscriptionReceipt(result);
          if (!receipt) {
            setVerified(null);
            setState('failed');
            return;
          }
          if (receipt.state === 'missing') {
            const removed = await persistReconciliation(() => current(id, owner) && sameStored(read(), stored) && remove());
            if (!current(id, owner)) return;
            setVerified(null);
            setState(removed ? 'expired' : 'failed');
            return;
          }
          if (stored.subscriptionVersion !== undefined && receipt.subscriptionVersion < stored.subscriptionVersion) {
            setVerified(null);
            setState('failed');
            return;
          }
          const refreshed: Stored = {
            ...stored,
            subscriptionVersion: receipt.subscriptionVersion,
            expiresAt: receipt.expiresAt,
          };
          if (!sameStored(stored, refreshed) || stored.expiresAt !== refreshed.expiresAt) {
            const written = await persistReconciliation(() => current(id, owner) && sameStored(read(), stored) && write(refreshed));
            if (!current(id, owner)) return;
            if (!written) {
              setVerified(null);
              setState('failed');
              return;
            }
          }
          if (!configResponse.ok || !key) {
            setState(configResponse.status >= 500 ? 'unavailable' : 'failed');
            return;
          }
          if (!reg || !isOurWorker(reg) || receipt.state !== 'active' || !future(receipt.expiresAt)) {
            setVerified(null);
            setState('expired');
            return;
          }
          const sub = await reg.pushManager.getSubscription();
          if (
            !sub ||
            !same(sub.options.applicationServerKey, key) ||
            (await fingerprint(sub)) !== stored.fingerprint
          ) {
            if (current(id, owner) && sameStored(read(), refreshed)) {
              setVerified(null);
              setState('expired');
            }
            return;
          }
          if (!ownsScope() || !current(id, owner) || !sameStored(read(), refreshed)) return;
          if (Notification.permission !== 'granted') {
            setVerified(null);
            setState(Notification.permission === 'denied' ? 'denied' : 'inactive');
            return;
          }
          verifiedGeneration.current = generation;
          setVerified(refreshed);
          setState('active');
        })
        .catch(() => {
          if (ownsScope() && current(id, owner)) setState('unavailable');
        });
    };
    void reconcile().catch(() => { if (ownsScope()) setState('unavailable'); });
    return () => {
      controller.abort();
      window.clearTimeout(recheck);
    };
  }, [account.kind, accountId, advanceOperation, clearOwned, credentialLost, current, disableRecovery, generation, pushDisabled, releaseDepartedPending, revision, revokeKnown]);

  useEffect(() => {
    const reconcile = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) setRevision((v) => v + 1);
    };
    const storage = (event: StorageEvent) => {
      const owner = currentAccount.current;
      if (owner && event.key === pendingKey(owner)) {
        const attempt = enabling.current;
        if (attempt && current(attempt.id, owner)) attempt.reconcileAfterSettlement = true;
        else setRevision((value) => value + 1);
        return;
      }
      if (event.key !== KEY && event.key !== CLEANUP_KEY && event.key !== null) return;
      const stored = read();
      const pendingDisable = settlingDisable.current;
      if (pendingDisable && current(pendingDisable.id, pendingDisable.owner)) {
        if (event.key === KEY && stored?.accountId === pendingDisable.owner) pendingDisable.replacementObserved = true;
        return;
      }
      const pendingEnable = enabling.current;
      if (event.key === KEY && pendingEnable && current(pendingEnable.id, pendingEnable.owner)
        && stored?.accountId === pendingEnable.owner && !sameStored(stored, pendingEnable.observedConsent)) {
        pendingEnable.reconcileAfterSettlement = true;
        return;
      }
      if (!stored || stored.accountId !== currentAccount.current) {
        advanceOperation();
        setVerified(null);
        setState('inactive');
        if (event.key === CLEANUP_KEY) setRevision((v) => v + 1);
        return;
      }
      setRevision((v) => v + 1);
    };
    addEventListener('online', reconcile);
    document.addEventListener('visibilitychange', reconcile);
    addEventListener('storage', storage);
    return () => {
      removeEventListener('online', reconcile);
      document.removeEventListener('visibilitychange', reconcile);
      removeEventListener('storage', storage);
    };
  }, [advanceOperation, current]);
  const pending = readPending(accountId);
  const persistedConsent = read();
  const persistedCleanup = readCleanup();
  const disabling = disableScope?.owner === accountId && disableScope?.generation === generation;
  const cleanupOnly = !disabling && pause === null && state === 'failed' && (pending?.withdrawn === true || (pendingWithdrawal !== null && samePending(pending, pendingWithdrawal)) || (disableRecovery?.accountId === accountId
    && (sameStored(persistedCleanup, disableRecovery) || sameStored(persistedConsent, disableRecovery))));
  const transientAccountRefresh = account.kind === 'loading' || account.kind === 'unavailable';
  const retainsVerifiedHandoff = pause === null && (state === 'active' || state === 'pending' || state === 'unavailable')
    && verified !== null
    && (!pending || (!pending.withdrawn && sameInstallation(verified, pending)))
    && (account.kind === 'ready'
      ? verified.accountId === account.account.id && generation !== null && verifiedGeneration.current === generation
      : transientAccountRefresh && currentAccount.current === verified.accountId && verifiedGeneration.current === currentGeneration.current)
    && sameStored(persistedConsent, verified)
    && typeof Notification !== 'undefined'
    && Notification.permission === 'granted'
    && future(persistedConsent?.expiresAt);
  const activePair = retainsVerifiedHandoff ? verified : null;
  const pendingCanDisable = pending && !(state === 'pending' && enabling.current?.freshCreation);
  const canDisable = !disabling && pause === null && generation !== null
    && (Boolean(activePair || pendingCanDisable) || persistedConsent?.accountId === accountId || persistedCleanup?.accountId === accountId);
  const refusedDisable = canDisable && disableRefusal?.owner === accountId && disableRefusal.generation === generation
    && matchesDisableTarget(disableRefusal, persistedConsent, pending, persistedCleanup);
  return {
    installationId: activePair?.installationId ?? null,
    accountId: activePair?.accountId ?? null,
    state: disabling ? 'pending' : state,
    canDisable,
    requiresDisableRetry: cleanupOnly || refusedDisable,
    enable,
    disable,
    retry,
  };
}
