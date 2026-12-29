'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';

const KEY = 'timetag-web-push-installation';
const CLEANUP_KEY = 'timetag-web-push-cleanup';
const PENDING_PREFIX = 'timetag-web-push-pending:';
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

function pendingReplacementUsesEndpoint(target: PendingCreation) {
  try {
    const targetKey = pendingKey(target.accountId);
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PENDING_PREFIX) || key === targetKey) continue;
      const pending = readPending(decodeURIComponent(key.slice(PENDING_PREFIX.length)));
      if (pending?.fingerprint === target.fingerprint && !pending.withdrawn) return true;
    }
    return false;
  } catch {
    return true;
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
function mutationHeaders(owner: string, jsonBody = false) {
  return {
    ...(jsonBody ? { 'content-type': 'application/json' } : {}),
    'Idempotency-Key': crypto.randomUUID(),
    'X-TimeTag-Account': encodeURIComponent(owner),
  };
}
async function json(response: Response) {
  try {
    const value = await response.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
async function fingerprint(subscription: PushSubscription) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
}
function isOurWorker(registration: ServiceWorkerRegistration) {
  const script = new URL(WORKER, location.origin).href;
  return [registration.installing, registration.waiting, registration.active].some((w) => w?.scriptURL === script);
}
async function registration() {
  const current = await navigator.serviceWorker.getRegistration('/');
  return current
    ? isOurWorker(current)
      ? current
      : null
    : navigator.serviceWorker.register(WORKER, { scope: '/' });
}

/** Owns browser permission and one opted-in account-installation subscription; never syncs reminder data. */
export function useWebPushSubscription(account: ProfileAccountState): WebPushSubscriptionControl {
  const [state, setState] = useState<SubscriptionState>('inactive');
  const [verified, setVerified] = useState<Stored | null>(null);
  const [revision, setRevision] = useState(0);
  const [disableRecovery, setDisableRecovery] = useState<Stored | null>(null);
  const [pendingWithdrawal, setPendingWithdrawal] = useState<PendingCreation | null>(null);
  const accountId = account.kind === 'ready' ? account.account.id : null;
  const operation = useRef(0);
  const enabling = useRef<EnableAttempt | null>(null);
  const readOnlyReconcile = useRef<string | null>(null);
  const settlingDisable = useRef<DisableAttempt | null>(null);
  const mounted = useRef(false);
  const bound = useRef<string | null>(null);
  const currentAccount = useRef<string | null>(accountId);
  if (account.kind === 'ready') currentAccount.current = accountId;
  else if (account.kind === 'signed-out') currentAccount.current = null;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current += 1;
    };
  }, []);
  const current = useCallback(
    (id: number, owner: string | null) =>
      mounted.current && operation.current === id && currentAccount.current === owner,
    [],
  );
  const cancel = useCallback(() => {
    operation.current += 1;
  }, []);
  const clearOwned = useCallback(async (known: string, guard: () => boolean): Promise<BrowserRevocation> => {
    if (!guard()) return 'unconfirmed';
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      if (reg === undefined) return guard() ? 'absent' : 'unconfirmed';
      if (!isOurWorker(reg)) return 'unconfirmed';
      const sub = await reg.pushManager.getSubscription();
      if (sub === null) return guard() ? 'absent' : 'unconfirmed';
      if ((await fingerprint(sub)) !== known || !guard()) return 'unconfirmed';
      return (await sub.unsubscribe()) ? 'unsubscribed' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }, []);

  const releaseDepartedPending = useCallback((target: PendingCreation) => {
    const pending = readPending(target.accountId);
    const withdrawn: PendingCreation = { ...target, withdrawn: true };
    if (!pending || (!samePending(pending, target) && !samePending(pending, withdrawn))
      || sameInstallation(read(), pending)) return;
    // Preserve the request identity for an authenticated Disable if this PUT already committed.
    const owned = pending.withdrawn || writePending(withdrawn, pending) ? withdrawn : pending;
    const release = () => clearOwned(owned.fingerprint, () => {
      if (!samePending(readPending(target.accountId), owned) || read()?.fingerprint === owned.fingerprint) return false;
      const replacementAttempt = enabling.current;
      return !(replacementAttempt && current(replacementAttempt.id, replacementAttempt.owner))
        && !pendingReplacementUsesEndpoint(owned);
    });
    const explicit = settlingDisable.current?.pendingBrowserRevocation;
    if (explicit && samePending(explicit.pending, pending)) {
      void explicit.result.then((result) => {
        if (result === 'unconfirmed') void release();
      });
    } else {
      void release();
    }
  }, [clearOwned, current]);

  const deleteRemote = useCallback(async (
    stored: Pick<Stored, 'accountId' | 'installationId'>,
    owner: string | null,
    pendingCreate: PendingCreation | null = null,
  ): Promise<ServerRevocation> => {
    if (!owner || stored.accountId !== owner) return 'unconfirmed';
    try {
      const response = await fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
        method: 'DELETE',
        cache: 'no-store',
        headers: { ...mutationHeaders(owner), ...(pendingCreate ? {
          'X-TimeTag-Pending-Create': '1', 'Idempotency-Key': `withdraw-${pendingCreate.idempotencyKey}`,
        } : {}) },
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
    owner: string | null,
    guard: () => boolean = () => true,
  ) => {
    if (!guard()) return false;
    const consent = read();
    if (sameInstallation(consent, target) && !sameStored(consent, target)) {
      removeCleanup(target);
      return true;
    }
    // Installation storage was written after confirmation, including legacy consent without a version.
    const stored: Stored = sameStored(consent, target) ? { ...target, creationOutcomeKnown: true } : target;
    // Start both channels at once. Their outcome is durable separately so a
    // browser or service outage cannot turn an opted-out device into consent.
    const cleanupPersisted = writeCleanup(stored);
    if (cleanupPersisted && sameStored(read(), stored)) remove();
    const [remote, local] = await Promise.all([
      deleteRemote(stored, owner),
      clearOwned(stored.fingerprint, () => {
        const consent = read();
        return guard() && (!consent || sameStored(consent, stored));
      }),
    ]);
    if (!guard()) return false;
    // If cleanup storage is unavailable, retain the original consent record
    // until one revocation channel succeeds. It remains a retryable recovery
    // identity and must not prevent either revocation attempt.
    if (!cleanupPersisted && remote === 'unconfirmed' && local === 'unconfirmed') return false;
    const released = remote === 'revoked' || (!stored.needsRemoteRevoke && (
      local === 'unsubscribed' || (local === 'absent' && remote === 'missing' && stored.creationOutcomeKnown === true)
    ));
    return finishCleanup(stored, released);
  }, [clearOwned, deleteRemote, finishCleanup]);

  const disable = useCallback(async () => {
    const owner = currentAccount.current;
    if (settlingDisable.current?.owner === owner && current(settlingDisable.current.id, owner)) return;
    const id = ++operation.current;
    const consent = read();
    const pending = readPending(owner);
    const cleanup = readCleanup() ?? disableRecovery;
    const stored = sameStored(consent, cleanup) ? cleanup : consent ?? cleanup;
    if (mounted.current) {
      setState('pending');
      setVerified(null);
    }
    if (!stored && !pending) {
      if (current(id, owner)) setState('inactive');
      return;
    }
    const attempt: DisableAttempt = { id, owner, replacementObserved: false };
    settlingDisable.current = attempt;
    let reconcileAfterSettlement = false;
    try {
      if (pending) {
        const withdrawn: PendingCreation = { ...pending, withdrawn: true };
        const marked = pending.withdrawn || writePending(withdrawn, pending);
        const owned = marked ? withdrawn : pending;
        if (!samePending(readPending(owner), owned)) {
          if (current(id, owner)) setState('failed');
          return;
        }
        setPendingWithdrawal(owned);
        const ownsWithdrawal = () => current(id, owner) && samePending(readPending(owner), owned);
        const remoteRevocation = deleteRemote(withdrawn, owner, withdrawn);
        const browserRevocation = clearOwned(withdrawn.fingerprint, () => ownsWithdrawal() && sameStored(read(), consent));
        attempt.pendingBrowserRevocation = { pending: owned, result: browserRevocation };
        const [remote] = await Promise.all([remoteRevocation, browserRevocation]);
        if (!ownsWithdrawal()) {
          reconcileAfterSettlement = current(id, owner);
          return;
        }
        const revoked = remote === 'revoked'
          && (!sameInstallation(read(), withdrawn) || (sameStored(read(), consent) && remove()))
          && removePending(owned);
        if (revoked) setPendingWithdrawal(null);
        setState(revoked ? 'inactive' : 'failed');
        if (revoked && read()) setRevision((value) => value + 1);
        return;
      }
      if (!stored) return;
      const revoked = await revokeKnown(stored, owner, () => current(id, owner));
      if (current(id, owner)) {
        const replacement = read();
        if (replacement?.accountId === owner && (attempt.replacementObserved || !sameStored(replacement, consent))) {
          setRevision((value) => value + 1);
        } else {
          const recovery = revoked ? null : stored;
          setDisableRecovery(recovery);
          setState(recovery ? 'failed' : 'inactive');
        }
      }
    } finally {
      if (settlingDisable.current === attempt) {
        settlingDisable.current = null;
        if (reconcileAfterSettlement && owner !== null) {
          // A peer may have removed the pending record while reconciliation was blocked.
          readOnlyReconcile.current = owner;
          setRevision((value) => value + 1);
        }
      }
    }
  }, [clearOwned, current, deleteRemote, disableRecovery, revokeKnown]);

  const enable = useCallback(async () => {
    if (!accountId) {
      setState('inactive');
      return;
    }
    if (!supported()) {
      setState('unsupported');
      return;
    }
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    const owner = accountId;
    if (enabling.current?.owner === owner && current(enabling.current.id, owner)) return;
    let pending = readPending(owner);
    if (pending?.withdrawn || (pendingWithdrawal && samePending(pending, pendingWithdrawal))) return;
    const id = ++operation.current;
    const attempt: EnableAttempt = { id, owner, observedConsent: read(), reconcileAfterSettlement: false, pendingCreation: pending };
    enabling.current = attempt;
    setState('pending');
    setVerified(null);
    try {
      const permission =
        Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      if (!current(id, owner)) return;
      if (permission === 'denied') {
        setState('denied');
        return;
      }
      if (permission !== 'granted') {
        setState('failed');
        return;
      }
      const configResponse = await fetch('/api/account/push/config', { cache: 'no-store' });
      const config = await json(configResponse);
      if (!current(id, owner)) return;
      const key = applicationServerKey(config?.applicationServerKey);
      if (!configResponse.ok || !key) {
        setState(configResponse.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      let previous = attempt.observedConsent;
      const stillOwnsAttempt = () => current(id, owner) && sameStored(read(), previous)
        && samePending(readPending(owner), pending);
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      const reg = pending ? await navigator.serviceWorker.getRegistration('/') : await registration();
      if (!current(id, owner)) return;
      if (!reg || !isOurWorker(reg)) {
        setState('failed');
        return;
      }
      await navigator.serviceWorker.ready;
      if (!current(id, owner)) return;
      let sub = await reg.pushManager.getSubscription();
      const previousFingerprint = sub ? await fingerprint(sub) : null;
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      if (pending && (!sub || previousFingerprint !== pending.fingerprint || !same(sub.options.applicationServerKey, key)
        || (previous?.accountId === owner && previous.fingerprint === pending.fingerprint && !sameInstallation(previous, pending)))) {
        setState('failed');
        return;
      }
      const reused = !pending && (
        sub &&
          previous &&
          previous.accountId === owner &&
          previous.fingerprint === previousFingerprint &&
          same(sub.options.applicationServerKey, key)
      ) ? previous : null;
      if (reused && reused.subscriptionVersion === undefined) {
        // Reconcile legacy consent before a later explicit retry can renew it.
        attempt.reconcileAfterSettlement = true;
        return;
      }
      if (sub && !reused && !pending) {
        if (!stillOwnsAttempt()) return;
        const oldEndpoint = sub.endpoint;
        if (!(await sub.unsubscribe())) {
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
        if (!stillOwnsAttempt()) {
          attempt.reconcileAfterSettlement = true;
          return;
        }
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        if (sub.endpoint === oldEndpoint) {
          if (!stillOwnsAttempt()) return;
          await sub.unsubscribe();
          if (current(id, owner)) setState('failed');
          return;
        }
        // Do not carry a prior account's consent into a new subscription.
        if (previous && stillOwnsAttempt() && remove()) {
          previous = null;
          attempt.observedConsent = null;
        }
      }
      if (!stillOwnsAttempt()) {
        attempt.reconcileAfterSettlement = true;
        return;
      }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const hash = await fingerprint(sub);
      if (!current(id, owner)) return;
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
      const showInterruptedState = () => {
        if (current(id, owner)) {
          if (!stillOwnsAttempt()) attempt.reconcileAfterSettlement = true;
          else setState(Notification.permission === 'denied' ? 'denied' : 'failed');
        }
      };
      if (!canConfirm()) {
        if (!reused && !pending) await clearOwned(hash, stillOwnsAttempt);
        showInterruptedState();
        return;
      }
      const recovering = pending !== null;
      if (!reused && !pending) {
        const tentative: PendingCreation = { accountId: owner, installationId: nextId, fingerprint: hash, idempotencyKey: crypto.randomUUID() };
        if (!writePending(tentative, null)) {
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
        const live = await reg.pushManager.getSubscription();
        if (!live || !same(live.options.applicationServerKey, key) || (await fingerprint(live)) !== hash || !canConfirm()) {
          showInterruptedState();
          return;
        }
        sub = live;
        // Recovery can replay only the original create after an authoritative missing result.
        if (observed.state === 'missing') response = null;
      }
      if (!response) {
        if (!canConfirm()) {
          showInterruptedState();
          return;
        }
        response = await fetch(url, {
          method: 'PUT',
          cache: 'no-store',
          headers: {
            ...mutationHeaders(owner, true),
            ...(pending ? { 'Idempotency-Key': pending.idempotencyKey } : {}),
            ...(reused?.subscriptionVersion === undefined ? {} : { 'If-Match': `"${reused.subscriptionVersion}"` }),
          },
          body: JSON.stringify({ consent: true, subscription: sub.toJSON() }),
        }).catch(() => null);
        result = response ? await json(response) : null;
      }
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
        if (!stillOwnsAttempt()) {
          // A definitive first-create rejection cannot need remote recovery.
          if (!recovering && pending && currentAccount.current === owner && read()) removePending(pending);
          showInterruptedState();
          return;
        }
        if (reused) {
          // Endpoint validation may reject before the server checks the version.
          // Leave the established endpoint available for an explicit Disable.
          if (permissionGranted()) setState('unsupported-endpoint');
          else showInterruptedState();
          return;
        }
        const released = (await clearOwned(hash, stillOwnsAttempt)) === 'unsubscribed';
        if (!current(id, owner)) return;
        const replacement = read();
        if (replacement && !sameStored(replacement, previous)) {
          if (!recovering && pending) removePending(pending);
          attempt.reconcileAfterSettlement = true;
          return;
        }
        if (!stillOwnsAttempt()) {
          showInterruptedState();
          return;
        }
        let recoverable = released;
        if (!released) {
          const cleanup: Stored = { ...next, creationOutcomeKnown: true };
          recoverable = writeCleanup(cleanup);
          if (recoverable) setDisableRecovery(cleanup);
        }
        if (recoverable && pending && removePending(pending)) pending = null;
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
          if (writePending(withdrawn, pending) && await deleteRemote(withdrawn, owner, withdrawn) === 'revoked') removePending(withdrawn);
        }
        return;
      }
      if (response.status === 422 && !recovering && pending && stillOwnsAttempt()) {
        removePending(pending);
      }
      if (!response.ok || receipt?.state !== 'active' || !future(receipt.expiresAt)
        || (reused?.subscriptionVersion !== undefined && receipt.subscriptionVersion <= reused.subscriptionVersion)) {
        if (response.ok && reused) {
          attempt.reconcileAfterSettlement = true;
        }
        setState(response.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      next.expiresAt = receipt.expiresAt;
      next.subscriptionVersion = receipt.subscriptionVersion;
      if (!write(next)) {
        showInterruptedState();
        return;
      }
      if (pending) removePending(pending);
      removeCleanup(reused ?? next);
      setVerified(next);
      setState('active');
    } catch {
      if (current(id, owner)) setState('failed');
    } finally {
      if (enabling.current?.id === id) enabling.current = null;
      if (attempt.reconcileAfterSettlement && mounted.current && currentAccount.current === owner) {
        setRevision((value) => value + 1);
      }
    }
  }, [accountId, clearOwned, current, deleteRemote, pendingWithdrawal]);

  useEffect(() => {
    const previous = bound.current;
    // Loading and unavailable are transient refresh states, not authoritative account transitions.
    if (account.kind === 'loading' || account.kind === 'unavailable') return;
    bound.current = accountId;
    const pendingEnable = enabling.current;
    const pendingDisable = settlingDisable.current;
    if (previous && previous !== accountId) {
      const departedEnable = pendingEnable?.owner === previous ? pendingEnable : null;
      if (departedEnable && operation.current === departedEnable.id) cancel();
      const departedDisable = pendingDisable?.owner === previous ? pendingDisable : null;
      // A lost or late response can settle before this effect and leave only the stored PUT identity.
      const departedPending = departedEnable?.pendingCreation ?? departedDisable?.pendingBrowserRevocation?.pending
        ?? readPending(previous);
      if (departedPending) releaseDepartedPending(departedPending);
    }
    if (pendingEnable && current(pendingEnable.id, pendingEnable.owner)) return;
    if (pendingDisable && current(pendingDisable.id, pendingDisable.owner)) return;
    const readOnly = accountId !== null && readOnlyReconcile.current === accountId;
    readOnlyReconcile.current = null;
    const stored = read();
    const pending = readPending(accountId);
    if (pending && (pending.withdrawn || !sameInstallation(stored, pending))) {
      setVerified(null);
      setState((status) => typeof Notification !== 'undefined' && Notification.permission === 'denied' && !pending.withdrawn
        ? 'denied'
        : status === 'unavailable' && !pending.withdrawn ? status : 'failed');
      return;
    }
    if (pending && !readOnly) removePending(pending);
    let cleanup = readCleanup();
    if (cleanup && stored && sameInstallation(stored, cleanup)
      && (cleanup.withdrawalId || !sameStored(stored, cleanup))) {
      // A newer consent takes precedence over recovery for the old version.
      if (!readOnly) removeCleanup(cleanup);
      cleanup = null;
    }
    const clean = (entry: Stored, remoteOwner: string | null) => {
      void revokeKnown(entry, remoteOwner, () => mounted.current).then((released) => {
        if (released && mounted.current) setRevision((value) => value + 1);
      });
    };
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
    // The first authoritative account result has the same responsibility as a
    // later account transition. A persisted endpoint never becomes usable by
    // a different account merely because this component just mounted.
    if (cleanup?.accountId === accountId && !stored) {
      setVerified(null);
      setDisableRecovery(cleanup);
      setState('failed');
      return;
    }
    if (cleanup && !readOnly) clean(cleanup, cleanup.accountId === accountId ? accountId : null);
    if (stored && stored.accountId !== accountId) {
      cancel();
      setVerified(null);
      setState('inactive');
      if (!readOnly) clean(stored, null);
      return;
    }
    if (previous && previous !== accountId) {
      cancel();
      setVerified(null);
      setState('inactive');
      return;
    }
    if (!accountId || !supported()) {
      setVerified(null);
      setState(!accountId ? 'inactive' : 'unsupported');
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
    const id = ++operation.current;
    setState('pending');
    void Promise.all([
      fetch('/api/account/push/config', { cache: 'no-store' }),
      fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
        cache: 'no-store', headers: { 'X-TimeTag-Account': encodeURIComponent(owner) },
      }),
      navigator.serviceWorker.getRegistration('/'),
    ])
      .then(async ([configResponse, response, reg]) => {
        const [config, result] = await Promise.all([json(configResponse), json(response)]);
        if (!current(id, owner) || !sameStored(read(), stored)) return;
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
          setVerified(null);
          setState(remove() ? 'expired' : 'failed');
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
        if ((!sameStored(stored, refreshed) || stored.expiresAt !== refreshed.expiresAt) && !write(refreshed)) {
          setVerified(null);
          setState('failed');
          return;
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
        if (!current(id, owner) || !sameStored(read(), refreshed)) return;
        if (Notification.permission !== 'granted') {
          setVerified(null);
          setState(Notification.permission === 'denied' ? 'denied' : 'inactive');
          return;
        }
        setVerified(refreshed);
        setState('active');
      })
      .catch(() => {
        if (current(id, owner)) setState('unavailable');
      });
  }, [account, accountId, cancel, current, disableRecovery, releaseDepartedPending, revision, revokeKnown]);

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
        cancel();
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
  }, [cancel, current]);
  const pending = readPending(accountId);
  const cleanupOnly = state === 'failed' && (pending?.withdrawn === true || (pendingWithdrawal !== null && samePending(pending, pendingWithdrawal)) || (disableRecovery?.accountId === accountId
    && (sameStored(readCleanup(), disableRecovery) || sameStored(read(), disableRecovery))));
  const persistedConsent = read();
  const transientAccountRefresh = account.kind === 'loading' || account.kind === 'unavailable';
  const retainsVerifiedHandoff = (state === 'active' || state === 'pending' || state === 'unavailable')
    && verified !== null
    && (!pending || (!pending.withdrawn && sameInstallation(verified, pending)))
    && (account.kind === 'ready'
      ? verified.accountId === account.account.id
      : transientAccountRefresh && currentAccount.current === verified.accountId)
    && sameStored(persistedConsent, verified)
    && typeof Notification !== 'undefined'
    && Notification.permission === 'granted'
    && future(persistedConsent?.expiresAt);
  const activePair = retainsVerifiedHandoff ? verified : null;
  const pendingCanDisable = pending && !(state === 'pending' && enabling.current?.freshCreation);
  const canDisable = Boolean(activePair || pendingCanDisable) || persistedConsent?.accountId === accountId || readCleanup()?.accountId === accountId;
  return {
    installationId: activePair?.installationId ?? null,
    accountId: activePair?.accountId ?? null,
    state,
    canDisable,
    requiresDisableRetry: cleanupOnly,
    enable,
    disable,
    retry: enable,
  };
}
