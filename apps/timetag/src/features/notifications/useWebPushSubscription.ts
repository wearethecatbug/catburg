'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';

const KEY = 'timetag-web-push-installation';
const CLEANUP_KEY = 'timetag-web-push-cleanup';
const WORKER = '/timetag-push-sw.js';
type Stored = {
  accountId: string;
  installationId: string;
  consent: true;
  fingerprint: string;
  expiresAt: string | null;
};
type SubscriptionState =
  | 'inactive'
  | 'unsupported'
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

function read(): Stored | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Stored> | null;
    return v?.consent === true &&
      typeof v.accountId === 'string' &&
      typeof v.installationId === 'string' &&
      typeof v.fingerprint === 'string' &&
      v.fingerprint.length > 0 &&
      (v.expiresAt === null || typeof v.expiresAt === 'string')
      ? (v as Stored)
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
      ? { accountId: v.accountId, installationId: v.installationId, consent: true, fingerprint: v.fingerprint, expiresAt: v.expiresAt ?? null }
      : null;
  } catch {
    return null;
  }
}
function sameStored(left: Stored | null, right: Stored) {
  return left?.accountId === right.accountId &&
    left.installationId === right.installationId &&
    left.fingerprint === right.fingerprint;
}
function writeCleanup(value: Stored) {
  try {
    localStorage.setItem(CLEANUP_KEY, JSON.stringify(value));
    return localStorage.getItem(CLEANUP_KEY) !== null;
  } catch {
    return false;
  }
}
function removeCleanup(value?: Stored) {
  try {
    if (value && !sameStored(readCleanup(), value)) return false;
    localStorage.removeItem(CLEANUP_KEY);
    return true;
  } catch {
    return false;
  }
}
function write(value: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}
function supported() {
  return (
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof crypto.randomUUID === 'function' &&
    Boolean(crypto.subtle)
  );
}
function bytes(value: string) {
  const pad = '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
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
function active(value: Record<string, unknown> | null) {
  return (
    value?.state === 'active' &&
    typeof value.subscriptionVersion === 'number' &&
    Object.hasOwn(value, 'expiresAt') &&
    future(value.expiresAt)
  );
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
  const accountId = account.kind === 'ready' ? account.account.id : null;
  const operation = useRef(0);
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
  const clearOwned = useCallback(async (known: string | null, guard: () => boolean = () => true) => {
    if (!known || !guard()) return false;
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      if (!reg || !isOurWorker(reg)) return false;
      const sub = await reg.pushManager.getSubscription();
      return Boolean(sub && (await fingerprint(sub)) === known && guard() && (await sub.unsubscribe()));
    } catch {
      return false;
    }
  }, []);

  const deleteRemote = useCallback(async (stored: Stored, owner: string | null) => {
    if (!owner || stored.accountId !== owner) return false;
    try {
      return (await fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
        method: 'DELETE',
        cache: 'no-store',
        headers: mutationHeaders(owner),
      })).ok;
    } catch {
      return false;
    }
  }, []);

  const finishCleanup = useCallback((stored: Stored, remote: boolean, local: boolean) => {
    if (remote || local) {
      removeCleanup(stored);
      if (sameStored(read(), stored)) remove();
      return true;
    }
    writeCleanup(stored);
    if (sameStored(read(), stored)) remove();
    return false;
  }, []);

  const revokeKnown = useCallback(async (stored: Stored, owner: string | null, guard: () => boolean = () => true) => {
    // Start both channels at once. Their outcome is durable separately so a
    // browser or service outage cannot turn an opted-out device into consent.
    const cleanupPersisted = writeCleanup(stored);
    if (cleanupPersisted && sameStored(read(), stored)) remove();
    const [remote, local] = await Promise.all([
      deleteRemote(stored, owner),
      clearOwned(stored.fingerprint, guard),
    ]);
    if (!guard()) return false;
    // If cleanup storage is unavailable, retain the original consent record
    // until one revocation channel succeeds. It remains a retryable recovery
    // identity and must not prevent either revocation attempt.
    if (!cleanupPersisted && !remote && !local) return false;
    return finishCleanup(stored, remote, local);
  }, [clearOwned, deleteRemote, finishCleanup]);

  const disable = useCallback(async () => {
    const owner = currentAccount.current;
    const id = ++operation.current;
    const stored = read() ?? readCleanup();
    if (mounted.current) {
      setState('pending');
      setVerified(null);
    }
    if (!stored) {
      if (current(id, owner)) setState('inactive');
      return;
    }
    const revoked = await revokeKnown(stored, owner, () => current(id, owner));
    if (current(id, owner)) {
      setDisableRecovery(revoked ? null : stored);
      setState(revoked ? 'inactive' : 'failed');
    }
  }, [current, revokeKnown]);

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
    const id = ++operation.current;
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
      if (!configResponse.ok || typeof config?.applicationServerKey !== 'string') {
        setState(configResponse.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      const previous = read();
      const reg = await registration();
      if (!reg) {
        setState('failed');
        return;
      }
      await navigator.serviceWorker.ready;
      if (!current(id, owner)) return;
      const key = bytes(config.applicationServerKey);
      let sub = await reg.pushManager.getSubscription();
      const previousFingerprint = sub ? await fingerprint(sub) : null;
      const reusing = Boolean(
        sub &&
          previous &&
          previous.accountId === owner &&
          previous.fingerprint === previousFingerprint &&
          same(sub.options.applicationServerKey, key),
      );
      if (sub && !reusing) {
        if (!current(id, owner)) return;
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
        if (!current(id, owner)) return;
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        if (sub.endpoint === oldEndpoint) {
          if (!current(id, owner)) return;
          await sub.unsubscribe();
          setState('failed');
          return;
        }
        // Do not carry a prior account's consent into a new subscription.
        if (previous && !reusing) {
          if (sameStored(read(), previous)) remove();
        }
      }
      if (!current(id, owner)) return;
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const hash = await fingerprint(sub);
      if (!current(id, owner)) return;
      const nextId = reusing && previous ? previous.installationId : crypto.randomUUID();
      const next: Stored = {
        accountId: owner,
        installationId: nextId,
        consent: true,
        fingerprint: hash,
        expiresAt: null,
      };
      const response = await fetch(`/api/account/push/subscriptions/${nextId}`, {
        method: 'PUT',
        cache: 'no-store',
        headers: mutationHeaders(owner, true),
        body: JSON.stringify({ consent: true, subscription: sub.toJSON() }),
      });
      const result = await json(response);
      if (!current(id, owner)) {
        // A reconciliation for the same still-consenting account can supersede
        // this Enable operation. Its response confirms that same subscription,
        // so treating it as a withdrawal would incorrectly revoke consent.
        if (response.ok && active(result) && currentAccount.current === owner && sameStored(read(), next)) return;
        // A late successful enable must not survive a withdrawn consent. If
        // the session changed, retain an isolated cleanup record for the next
        // authoritative reconciliation instead of touching another account.
        if (response.ok && active(result)) {
          next.expiresAt = typeof result?.expiresAt === 'string' ? result.expiresAt : null;
          if (writeCleanup(next)) {
            if (currentAccount.current === owner) void revokeKnown(next, owner);
            else void clearOwned(next.fingerprint);
          }
        }
        return;
      }
      if (!response.ok || !active(result)) {
        setState(response.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      next.expiresAt = typeof result?.expiresAt === 'string' ? result.expiresAt : null;
      if (!write(next)) {
        await revokeKnown(next, owner, () => current(id, owner));
        if (current(id, owner)) setState('failed');
        return;
      }
      removeCleanup(next);
      setVerified(next);
      setState('active');
    } catch {
      if (current(id, owner)) setState('failed');
    }
  }, [accountId, clearOwned, current, revokeKnown]);

  useEffect(() => {
    const previous = bound.current;
    // Loading and unavailable are transient refresh states, not authoritative account transitions.
    if (account.kind === 'loading' || account.kind === 'unavailable') return;
    bound.current = accountId;
    const stored = read();
    const cleanup = readCleanup();
    const clean = (entry: Stored, remoteOwner: string | null) => {
      void revokeKnown(entry, remoteOwner, () => mounted.current).then((released) => {
        if (released && mounted.current) setRevision((value) => value + 1);
      });
    };
    // A failed explicit opt-out keeps either its cleanup record or the
    // original consent as the retry identity. Reconciliation must not revive
    // it as active while the user is being offered Disable Web Push again.
    if (disableRecovery?.accountId === accountId && (sameStored(cleanup, disableRecovery) || sameStored(stored, disableRecovery))) {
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
    if (cleanup) clean(cleanup, cleanup.accountId === accountId ? accountId : null);
    if (stored && stored.accountId !== accountId) {
      cancel();
      setVerified(null);
      setState('inactive');
      clean(stored, null);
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
      setState(Notification.permission === 'denied' ? 'denied' : 'inactive');
      return;
    }
    if (Notification.permission !== 'granted' || !future(stored.expiresAt)) {
      setVerified(null);
      setState(Notification.permission === 'denied' ? 'denied' : 'expired');
      return;
    }
    const owner = accountId;
    const id = ++operation.current;
    setState('pending');
    void Promise.all([
      fetch('/api/account/push/config', { cache: 'no-store' }),
      fetch(`/api/account/push/subscriptions/${stored.installationId}`, { cache: 'no-store' }),
      navigator.serviceWorker.getRegistration('/'),
    ])
      .then(async ([configResponse, response, reg]) => {
        const [config, result] = await Promise.all([json(configResponse), json(response)]);
        if (!current(id, owner)) return;
        if (!configResponse.ok || !response.ok || typeof config?.applicationServerKey !== 'string') {
          setState(configResponse.status >= 500 || response.status >= 500 ? 'unavailable' : 'failed');
          return;
        }
        if (!reg || !isOurWorker(reg) || !active(result)) {
          if (current(id, owner)) {
            setVerified(null);
            setState('expired');
          }
          return;
        }
        const sub = await reg.pushManager.getSubscription();
        const key = bytes(config.applicationServerKey);
        if (
          !sub ||
          !same(sub.options.applicationServerKey, key) ||
          (await fingerprint(sub)) !== stored.fingerprint
        ) {
          if (current(id, owner)) {
            setVerified(null);
            setState('expired');
          }
          return;
        }
        if (!current(id, owner)) return;
        setVerified(stored);
        setState('active');
      })
      .catch(() => {
        if (current(id, owner)) setState('unavailable');
      });
  }, [account, accountId, cancel, current, disableRecovery, revision, revokeKnown]);

  useEffect(() => {
    const reconcile = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) setRevision((v) => v + 1);
    };
    const storage = (event: StorageEvent) => {
      if (event.key !== KEY && event.key !== CLEANUP_KEY) return;
      const stored = read();
      if (!stored || stored.accountId !== currentAccount.current) {
        cancel();
        setVerified(null);
        setState('inactive');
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
  }, [cancel]);
  const cleanupOnly = state === 'failed' && disableRecovery?.accountId === accountId
    && (sameStored(readCleanup(), disableRecovery) || sameStored(read(), disableRecovery));
  const persistedConsent = read();
  const transientAccountRefresh = account.kind === 'loading' || account.kind === 'unavailable';
  const retainsVerifiedHandoff = (state === 'active' || state === 'pending' || state === 'unavailable')
    && verified !== null
    && (account.kind === 'ready'
      ? verified.accountId === account.account.id
      : transientAccountRefresh && currentAccount.current === verified.accountId)
    && sameStored(persistedConsent, verified)
    && typeof Notification !== 'undefined'
    && Notification.permission === 'granted'
    && future(persistedConsent?.expiresAt);
  const activePair = retainsVerifiedHandoff ? verified : null;
  const canDisable = Boolean(activePair) || read()?.accountId === accountId || readCleanup()?.accountId === accountId;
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
