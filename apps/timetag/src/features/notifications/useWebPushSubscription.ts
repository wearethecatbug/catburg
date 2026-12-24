'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProfileAccountState } from '@/features/profile/ProfileSettings';

const KEY = 'timetag-web-push-installation';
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
  state: SubscriptionState;
  canDisable: boolean;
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
  const [installationId, setInstallationId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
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

  const disable = useCallback(async () => {
    const owner = currentAccount.current;
    const id = ++operation.current;
    const stored = read();
    if (mounted.current) {
      setState('pending');
      setInstallationId(null);
    }
    remove();
    let remote = !stored || stored.accountId !== owner;
    if (owner && stored?.accountId === owner && current(id, owner))
      try {
        remote = (
          await fetch(`/api/account/push/subscriptions/${stored.installationId}`, {
            method: 'DELETE',
            cache: 'no-store',
            headers: { 'Idempotency-Key': crypto.randomUUID() },
          })
        ).ok;
      } catch {
        /* Local revocation remains required. */
      }
    const local = await clearOwned(stored?.accountId === owner ? stored.fingerprint : null, () =>
      current(id, owner),
    );
    if (current(id, owner)) setState(remote || local ? 'inactive' : 'failed');
  }, [clearOwned, current]);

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
        // The old account's record remains available until its browser endpoint is effectively released.
        if (previous && !reusing) remove();
      }
      if (!current(id, owner)) return;
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const hash = await fingerprint(sub);
      if (!current(id, owner)) return;
      const nextId = reusing && previous ? previous.installationId : crypto.randomUUID();
      const response = await fetch(`/api/account/push/subscriptions/${nextId}`, {
        method: 'PUT',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ consent: true, subscription: sub.toJSON() }),
      });
      const result = await json(response);
      if (!current(id, owner)) return;
      if (!response.ok || !active(result)) {
        setState(response.status === 503 ? 'unavailable' : 'failed');
        return;
      }
      if (
        !write({
          accountId: owner,
          installationId: nextId,
          consent: true,
          fingerprint: hash,
          expiresAt: typeof result?.expiresAt === 'string' ? result.expiresAt : null,
        })
      ) {
        try {
          await fetch(`/api/account/push/subscriptions/${nextId}`, {
            method: 'DELETE',
            cache: 'no-store',
            headers: { 'Idempotency-Key': crypto.randomUUID() },
          });
        } catch {}
        await clearOwned(hash, () => current(id, owner));
        if (current(id, owner)) setState('failed');
        return;
      }
      setInstallationId(nextId);
      setState('active');
    } catch {
      if (current(id, owner)) setState('failed');
    }
  }, [accountId, clearOwned, current]);

  useEffect(() => {
    const previous = bound.current;
    // Loading and unavailable are transient refresh states, not authoritative account transitions.
    if (account.kind === 'loading' || account.kind === 'unavailable') return;
    bound.current = accountId;
    if (previous && previous !== accountId) {
      cancel();
      const cleanupOperation = operation.current;
      setInstallationId(null);
      setState('inactive');
      const stored = read();
      if (stored?.accountId === previous) {
        const stillOwnsCleanup = () => {
          const latest = read();
          return (
            mounted.current &&
            operation.current === cleanupOperation &&
            currentAccount.current !== previous &&
            latest?.accountId === stored.accountId &&
            latest.installationId === stored.installationId &&
            latest.fingerprint === stored.fingerprint
          );
        };
        void clearOwned(stored.fingerprint, stillOwnsCleanup).then((released) => {
          if (released && stillOwnsCleanup()) remove();
        });
      }
      return;
    }
    if (!accountId || !supported()) {
      setInstallationId(null);
      setState(!accountId ? 'inactive' : 'unsupported');
      return;
    }
    const stored = read();
    if (!stored || stored.accountId !== accountId) {
      setState(Notification.permission === 'denied' ? 'denied' : 'inactive');
      return;
    }
    if (Notification.permission !== 'granted' || !future(stored.expiresAt)) {
      setInstallationId(null);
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
          setState(configResponse.status === 503 || response.status === 503 ? 'unavailable' : 'failed');
          return;
        }
        if (!reg || !isOurWorker(reg) || !active(result)) {
          setState('expired');
          return;
        }
        const sub = await reg.pushManager.getSubscription();
        const key = bytes(config.applicationServerKey);
        if (
          !sub ||
          !same(sub.options.applicationServerKey, key) ||
          (await fingerprint(sub)) !== stored.fingerprint ||
          !current(id, owner)
        ) {
          setState('expired');
          return;
        }
        setInstallationId(stored.installationId);
        setState('active');
      })
      .catch(() => {
        if (current(id, owner)) setState('failed');
      });
  }, [account, accountId, cancel, clearOwned, current, revision]);

  useEffect(() => {
    const reconcile = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) setRevision((v) => v + 1);
    };
    const storage = (event: StorageEvent) => {
      if (event.key !== KEY) return;
      const stored = read();
      if (!stored || stored.accountId !== currentAccount.current) {
        cancel();
        setInstallationId(null);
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
  const canDisable = state === 'active' || read()?.accountId === accountId;
  return {
    installationId: state === 'active' ? installationId : null,
    state,
    canDisable,
    enable,
    disable,
    retry: enable,
  };
}
