'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useThemePreference } from '@/features/theme';
import styles from './page.module.css';

type VerifyState = 'ready' | 'pending' | 'verified' | 'invalid-link' | 'source-unavailable';

function readVerificationFragment() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const email = fragment.get('email') ?? '';
  const token = fragment.get('token') ?? '';
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
  return { email, token };
}

/** A fragment-held token is consumed only after explicit user confirmation. */
export default function VerifyEmailPage() {
  const { t } = useTranslation();
  // Apply saved appearance here because verification renders outside the planner.
  const { theme, density, animations } = useThemePreference();
  const text = (key: string, options?: Record<string, string>) => t(`settingsText.verify.${key}`, options);
  const [credentials, setCredentials] = useState<{ email: string; token: string } | null>(null);
  const [state, setState] = useState<VerifyState>('ready');
  const fragmentReadRef = useRef(false);
  const requestVersionRef = useRef(0);
  const requestAbortControllerRef = useRef<AbortController | null>(null);

  const cancelVerification = useCallback(() => {
    requestVersionRef.current += 1;
    requestAbortControllerRef.current?.abort();
    requestAbortControllerRef.current = null;
  }, []);

  useEffect(() => {
    const replaceCredentials = () => {
      cancelVerification();
      setState('ready');
      setCredentials(readVerificationFragment());
    };

    if (!fragmentReadRef.current) {
      fragmentReadRef.current = true;
      replaceCredentials();
    }

    window.addEventListener('hashchange', replaceCredentials);
    return () => {
      window.removeEventListener('hashchange', replaceCredentials);
      cancelVerification();
    };
  }, [cancelVerification]);

  const confirmVerification = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!credentials?.email || !credentials.token || state === 'pending') {
      setState('invalid-link');
      return;
    }
    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;
    const abortController = new AbortController();
    requestAbortControllerRef.current = abortController;
    setState('pending');
    try {
      const response = await fetch('/api/account/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(credentials),
        signal: abortController.signal,
      });
      const verificationState = response.ok ? (await response.json() as { state?: unknown }).state : undefined;
      if (requestVersionRef.current !== requestVersion) return;
      requestAbortControllerRef.current = null;
      if (response.status === 503) setState('source-unavailable');
      else if (verificationState === 'verified') setState('verified');
      else setState('invalid-link');
    } catch {
      if (requestVersionRef.current !== requestVersion) return;
      requestAbortControllerRef.current = null;
      setState('source-unavailable');
    }
  };

  return <main
    className={`${styles.page} timetag-shell`}
    data-theme={theme}
    data-density={density}
    data-motion={animations === 'off' ? 'reduced' : undefined}
  >
    <section className={styles.card}>
      <h1 className={styles.title}>{text('title')}</h1>
      {state === 'verified' ? <p className={styles.message} role="status">{text('verified')}</p> : <form className={styles.form} onSubmit={confirmVerification} aria-busy={state === 'pending'}>
        <p className={styles.message}>{credentials?.email && credentials.token ? text('confirm', { email: credentials.email }) : text('linkUnavailable')}</p>
        {state === 'invalid-link' && <p className={styles.error} role="alert">{text('invalid')}</p>}
        {state === 'source-unavailable' && <p className={styles.error} role="alert">{text('unavailable')}</p>}
        <button className={styles.confirmButton} type="submit" disabled={state === 'pending' || !credentials?.email || !credentials.token}>{state === 'pending' ? text('verifying') : text('verify')}</button>
      </form>}
      <p className={styles.back}><Link href="/#timetag-settings-profile">{text('back')}</Link></p>
    </section>
  </main>;
}
