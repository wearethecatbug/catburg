'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { SyncIdentityBridge, useGuestTransferConflictModel } from '@/features/sync/provider';
import type { SyncIdentity } from '@/features/sync/client';
import type { SyncChange, SyncOperation } from '@/domain/sync-contract/index.cjs';
import { profileSyncLocalOnlyMessages, profileSyncMessages, profileSyncRecoveryMessages } from '@/features/language/translations';
import styles from './ProfileSettings.module.css';

type AccountIdentity = { id: string; name?: string; email: string; proof: 'local-v1' | 'firebase-dev-v1' | 'firebase-production-v1'; generation: number } | null;
type DialogKind = 'transfer' | 'conflicts' | 'expired' | null;
type SyncCopy = {
  deleted: string; changed: string; timer: string; minutes: string; seconds: string;
  done: string; notDone: string; active: string; archived: string; date: string;
  targetAt: string; workspace: string; workspaceWork: string; reminder: string;
  enabled: string; disabled: string; recurrence: string; timeZone: string;
  recurrenceValues: Record<'once' | 'daily' | 'weekly' | 'monthly' | 'monthly-last-day' | 'yearly', string>;
};

function formatDuration(seconds: number, copy: SyncCopy): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)} ${copy.minutes} ${total % 60} ${copy.seconds}`;
}

function changeSummary(change: SyncOperation | SyncChange, copy: SyncCopy, locale: string): string {
  if (!('payload' in change)) return copy.deleted;
  switch (change.entity) {
    case 'task': {
      const { title, status, workspace, remainingSec, originalDurationSec, dueAt, targetAt } = change.payload;
      const workspaceName = workspace === 'work' ? copy.workspaceWork : workspace;
      const details = [copy.timer.replace('{{remaining}}', formatDuration(remainingSec, copy)).replace('{{original}}', formatDuration(originalDurationSec, copy)), status === 'done' ? copy.done : status === 'archived' ? copy.archived : copy.active, `${copy.workspace}: ${workspaceName}`];
      if (dueAt) {
        const date = new Date(dueAt);
        if (!Number.isNaN(date.valueOf())) details.push(`${copy.date}: ${date.toLocaleString(locale)}`);
      }
      if (targetAt) {
        const target = new Date(targetAt);
        if (!Number.isNaN(target.valueOf())) details.push(`${copy.targetAt}: ${target.toLocaleString(locale)}`);
      }
      return [title || copy.changed, ...details].join(' · ');
    }
    case 'todo':
      return [change.payload.title || copy.changed, change.payload.completedAt ? copy.done : copy.notDone].join(' · ');
    case 'workspace':
      return change.payload.label || copy.changed;
    case 'reminder': {
      const { title, enabled, schedule } = change.payload;
      const timing = schedule ? `${schedule.localDate} ${schedule.localTime}` : null;
      return [
        title || copy.reminder,
        enabled ? copy.enabled : copy.disabled,
        timing ? `${copy.date}: ${timing}` : null,
        schedule ? `${copy.recurrence}: ${copy.recurrenceValues[schedule.cadence]}` : null,
        schedule ? `${copy.timeZone}: ${schedule.timeZone}` : null,
      ].filter(Boolean).join(' · ');
    }
  }
}

function isVisible(element: HTMLElement | null): element is HTMLElement {
  return Boolean(element && !element.hidden && element.getClientRects().length);
}

function readPromptSuppression(promptKey: string): boolean {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(promptKey) === '1';
  } catch {
    return false;
  }
}

function ProfileSyncDialogs({ identity, account, accountModalOpen, onCloseAccountModal, portalHost }: {
  identity: SyncIdentity;
  account: AccountIdentity;
  accountModalOpen: boolean;
  onCloseAccountModal?: () => void;
  portalHost: HTMLElement | null;
}) {
  const { t, i18n } = useTranslation();
  const copy = profileSyncMessages[i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en'];
  const recoveryCopy = profileSyncRecoveryMessages[i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en'];
  const localOnlyCopy = profileSyncLocalOnlyMessages[i18n.resolvedLanguage?.startsWith('ru') ? 'ru' : 'en'];
  const model = useGuestTransferConflictModel(identity);
  const [wanted, setWanted] = useState<DialogKind>(null);
  const [shown, setShown] = useState<DialogKind>(null);
  const [deferredExpiredIds, setDeferredExpiredIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mounted, setMounted] = useState(false);
  const transferDialogRef = useRef<HTMLDialogElement>(null);
  const conflictsDialogRef = useRef<HTMLDialogElement>(null);
  const expiredDialogRef = useRef<HTMLDialogElement>(null);
  const entryRef = useRef<HTMLButtonElement>(null);
  const previousIdentityRef = useRef(`${identity.uid ?? 'guest'}:${identity.generation}`);
  const accountLabel = account?.email || account?.name || t('profile.account');
  const hasTransfer = (model.guestRecordCount > 0 && model.canTransfer) || model.canResume || model.canCleanup;
  const transferDialogAvailable = hasTransfer || (shown === 'transfer' && model.busy === 'transfer');
  const hasConflicts = model.conflicts.length > 0;
  const hasExpiredTasks = model.expiredTasks.length > 0;
  const hasRetainedLocalOnly = model.retainedLocalOnly.length > 0;
  const visibleExpiredTasks = model.expiredTasks.filter((expired) => !deferredExpiredIds.has(expired.local.operationId));
  const hasVisibleExpiredTasks = visibleExpiredTasks.length > 0;
  const conflictKey = model.conflicts.map((conflict) => conflict.local.operationId).join(':');
  const expiredPromptKey = model.expiredTasks.map((expired) => `timetag-sync-expired-later:${identity.uid ?? 'guest'}:${identity.generation}:${expired.local.operationId}`).find((key) => !readPromptSuppression(key)) ?? null;
  const promptKey = hasConflicts ? `timetag-sync-later:${identity.uid ?? 'guest'}:conflicts:${conflictKey}` : expiredPromptKey ?? `timetag-sync-later:${identity.uid ?? 'guest'}:transfer`;
  const [promptSuppression, setPromptSuppression] = useState(() => ({ key: promptKey, suppressed: readPromptSuppression(promptKey) }));
  const triggerLabel = hasConflicts ? copy.resolve : hasExpiredTasks ? copy.expiredReopen : model.canResume ? copy.resume : copy.moveTasks;

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    const nextIdentity = `${identity.uid ?? 'guest'}:${identity.generation}`;
    if (previousIdentityRef.current !== nextIdentity) {
      previousIdentityRef.current = nextIdentity;
      setWanted(null);
      setShown(null);
      setDeferredExpiredIds(new Set());
    }
  }, [identity.generation, identity.uid]);

  useEffect(() => {
    setPromptSuppression({ key: promptKey, suppressed: readPromptSuppression(promptKey) });
  }, [promptKey]);

  useEffect(() => {
    if (!identity.verified || promptSuppression.key !== promptKey || promptSuppression.suppressed || wanted || shown) return;
    if (hasConflicts) setWanted('conflicts');
    else if (expiredPromptKey) setWanted('expired');
    else if (hasTransfer) setWanted('transfer');
  }, [expiredPromptKey, hasConflicts, hasTransfer, identity.verified, promptKey, promptSuppression, shown, wanted]);

  useEffect(() => {
    if (wanted === 'transfer' && hasConflicts) {
      setWanted('conflicts');
      setShown('conflicts');
    }
  }, [hasConflicts, wanted]);

  useEffect(() => {
    if (!wanted) return;
    if (accountModalOpen) {
      onCloseAccountModal?.();
      return;
    }
    setShown(wanted);
  }, [accountModalOpen, onCloseAccountModal, wanted]);

  useEffect(() => {
    const dialog = shown === 'transfer' && transferDialogAvailable ? transferDialogRef.current : shown === 'conflicts' && hasConflicts ? conflictsDialogRef.current : shown === 'expired' && hasVisibleExpiredTasks ? expiredDialogRef.current : null;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [hasConflicts, hasVisibleExpiredTasks, shown, transferDialogAvailable]);

  useLayoutEffect(() => {
    const dialog = shown === 'transfer' && transferDialogAvailable ? transferDialogRef.current : shown === 'expired' && hasVisibleExpiredTasks ? expiredDialogRef.current : null;
    if (!dialog?.open) return;
    const active = document.activeElement;
    const activeControl = active instanceof HTMLElement && dialog.contains(active) && !active.matches(':disabled') && active.matches('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (activeControl) return;
    const nextControl = dialog.querySelector<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]):not(:disabled)');
    if (nextControl) nextControl.focus();
    else dialog.focus();
  }, [hasVisibleExpiredTasks, model.busy, shown, transferDialogAvailable, visibleExpiredTasks]);

  const close = useCallback((suppressPrompt = true) => {
    if (suppressPrompt) {
      if (shown === 'expired') {
        for (const expired of visibleExpiredTasks) {
          try { sessionStorage.setItem(`timetag-sync-expired-later:${identity.uid ?? 'guest'}:${identity.generation}:${expired.local.operationId}`, '1'); } catch { /* in-memory suppression still prevents a loop */ }
        }
      } else {
        try { sessionStorage.setItem(promptKey, '1'); } catch { /* in-memory suppression still prevents a loop */ }
      }
      setPromptSuppression({ key: promptKey, suppressed: true });
    }
    setShown(null);
    setWanted(null);
    requestAnimationFrame(() => {
      if (isVisible(entryRef.current)) entryRef.current.focus();
      else if (isVisible(document.querySelector<HTMLElement>('.timetag-menu-trigger'))) document.querySelector<HTMLElement>('.timetag-menu-trigger')?.focus();
      else document.body.focus();
    });
  }, [identity.generation, identity.uid, promptKey, shown, visibleExpiredTasks]);

  const move = async () => {
    try {
      await model.transfer();
      try { sessionStorage.setItem(promptKey, '1'); } catch { /* in-memory suppression still prevents a loop */ }
      setPromptSuppression({ key: promptKey, suppressed: true });
      setWanted(null);
      setShown(null);
    } catch {
      // The model retains the action state; the UI deliberately exposes no internal error text.
    }
  };
  const endTransfer = async () => {
    try {
      await model.endTransfer();
      close();
    } catch {
      // The model preserves the recovery state and the device records.
    }
  };

  const resolve = async (index: number, strategy: 'local' | 'server' | 'both') => {
    try {
      await model.conflicts[index]?.resolve(strategy);
      if (model.conflicts.length <= 1) close();
    } catch {
      // The model retains the action state; retry remains available.
    }
  };

  const copyExpired = async (operationId: string) => {
    try {
      await model.expiredTasks.find((expired) => expired.local.operationId === operationId)?.resolve();
    } catch {
      // The model keeps the failure visible and leaves the retained operation actionable.
    }
  };

  const deferExpired = (operationId: string) => {
    const key = `timetag-sync-expired-later:${identity.uid ?? 'guest'}:${identity.generation}:${operationId}`;
    try { sessionStorage.setItem(key, '1'); } catch { /* prompt state is refreshed from storage when available */ }
    setDeferredExpiredIds((current) => new Set([...current, operationId]));
    setPromptSuppression((current) => current.key === key ? { key, suppressed: true } : current);
    if (shown === 'expired' && visibleExpiredTasks.length <= 1) close(false);
  };

  useEffect(() => {
    // A transfer makes canTransfer/canResume false while it is in flight. Keep
    // its dialog open so the user can see progress, or explicitly choose Later.
    if (((shown === 'transfer' && !transferDialogAvailable) || (shown === 'conflicts' && !hasConflicts) || (shown === 'expired' && !hasVisibleExpiredTasks))) close(false);
  }, [close, hasConflicts, hasVisibleExpiredTasks, shown, transferDialogAvailable]);

  const description = useMemo(() => model.canResume ? copy.resumeDescription : copy.description.replace('{{account}}', accountLabel), [accountLabel, copy.description, copy.resumeDescription, model.canResume]);
  return <>
    {hasRetainedLocalOnly && <div className={styles.syncEntry}>
      <p className={`${styles.note} ${styles.alertNote}`} role="alert">{localOnlyCopy.notice}</p>
      <div className={styles.syncConflictList}>{model.retainedLocalOnly.map((operation) => <section key={operation.operationId} className={styles.syncConflict}>
        <p className={styles.syncVersion}>{changeSummary(operation, copy, i18n.resolvedLanguage ?? 'en')}</p>
        <p className={styles.note}>{localOnlyCopy.reason}</p>
      </section>)}</div>
    </div>}
    {(hasTransfer || hasConflicts || hasExpiredTasks || model.error) && <div className={styles.syncEntry}>
      <p className={styles.note}>{hasConflicts ? copy.conflict : hasExpiredTasks ? copy.expiredNotice : copy.ready}</p>
      <button ref={entryRef} type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={() => { if (hasExpiredTasks && !hasConflicts) setDeferredExpiredIds(new Set()); setWanted(hasConflicts ? 'conflicts' : hasExpiredTasks ? 'expired' : 'transfer'); }} disabled={Boolean(model.busy)}>{triggerLabel}</button>
      {model.error && !hasConflicts && <p className={`${styles.note} ${styles.alertNote}`} role="alert">{hasExpiredTasks ? copy.expiredFailed : copy.failed}</p>}
    </div>}
    {mounted && createPortal(<dialog ref={transferDialogRef} className={`timetag-account-dialog ${styles.syncDialog}`} aria-labelledby="timetag-sync-transfer-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }} onClose={() => setShown((current) => current === 'transfer' ? null : current)}>
      <h2 id="timetag-sync-transfer-title">{model.canEndGuestTransfer ? recoveryCopy.interruptedTitle : model.canResume ? copy.resumeTitle : copy.title}</h2>
        <p>{model.canEndGuestTransfer ? recoveryCopy.interruptedDescription : description}</p>{!model.canResume && <div className={styles.syncTransferSummary}><p>{copy.guestCount.replace('{{count}}', String(model.guestRecordCount))}{model.guestTaskCount > 0 ? ` · ${copy.guestTasks.replace('{{count}}', String(model.guestTaskCount))}` : ''}</p><p>{copy.transferIncludes}</p></div>}
        {model.busy === 'transfer' && <p className={styles.note} role="status">{t('profile.working')}</p>}
      {model.status.kind === 'offline' && <p className={`${styles.note} ${styles.alertNote}`} role="status">{copy.offline}</p>}
        {model.error && <p className={`${styles.note} ${styles.alertNote}`} role="alert">{copy.failed}</p>}
      <div className={styles.actionRow}>
          <button type="button" className={`timetag-settings-inline-button ${styles.primaryAction}`} onClick={() => void move()} disabled={!hasTransfer || Boolean(model.busy)} aria-busy={model.busy === 'transfer'}>{model.busy === 'transfer' ? t('profile.working') : model.error ? copy.retry : model.canCleanup ? copy.recover : model.canResume ? copy.resume : copy.move}</button>
          {model.canEndGuestTransfer && <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={() => void endTransfer()} disabled={Boolean(model.busy)}>{recoveryCopy.endTransfer}</button>}
          <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={() => close()}>{copy.later}</button>
      </div>
    </dialog>, portalHost ?? document.body)}
    {mounted && createPortal(<dialog ref={conflictsDialogRef} className={`timetag-account-dialog ${styles.syncDialog}`} aria-labelledby="timetag-sync-conflicts-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }} onClose={() => setShown((current) => current === 'conflicts' ? null : current)}>
      <h2 id="timetag-sync-conflicts-title">{copy.conflictTitle}</h2>
      <p>{copy.conflictDescription}</p>
      {model.status.kind === 'offline' && <p className={`${styles.note} ${styles.alertNote}`} role="status">{copy.offline}</p>}
      <div className={styles.syncConflictList}>{model.conflicts.map((conflict, index) => <section key={conflict.local.operationId} className={styles.syncConflict} aria-label={copy.conflictItem.replace('{{number}}', String(index + 1))}>
        <p>{copy.conflictItem.replace('{{number}}', String(index + 1))}</p>
        <p className={styles.syncVersion}><strong>{copy.device}:</strong> {changeSummary(conflict.local, copy, i18n.resolvedLanguage ?? 'en')}</p>
        <p className={styles.syncVersion}><strong>{copy.account}:</strong> {changeSummary(conflict.server, copy, i18n.resolvedLanguage ?? 'en')}</p>
        <div className={styles.actionRow}>
          <button type="button" className={`timetag-settings-inline-button ${styles.primaryAction}`} disabled={Boolean(model.busy)} onClick={() => void resolve(index, 'local')}>{copy.keepDevice}</button>
          <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} disabled={Boolean(model.busy)} onClick={() => void resolve(index, 'server')}>{copy.keepAccount}</button>
          {conflict.canKeepBoth && <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} disabled={Boolean(model.busy)} onClick={() => void resolve(index, 'both')}>{copy.keepBoth}</button>}
        </div>
      </section>)}</div>
      {model.error && <p className={`${styles.note} ${styles.alertNote}`} role="alert">{copy.failed}</p>}
      <div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={() => close()} disabled={Boolean(model.busy)}>{t('common.close')}</button></div>
    </dialog>, portalHost ?? document.body)}
    {mounted && createPortal(<dialog ref={expiredDialogRef} className={`timetag-account-dialog ${styles.syncDialog}`} aria-labelledby="timetag-sync-expired-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }} onClose={() => setShown((current) => current === 'expired' ? null : current)}>
      <h2 id="timetag-sync-expired-title">{copy.expiredTitle}</h2>
      <p>{copy.expiredDescription.replace('{{account}}', accountLabel)}</p>
      <div className={styles.syncConflictList}>{visibleExpiredTasks.map((expired) => <section key={expired.local.operationId} className={styles.syncConflict}>
        <p className={styles.syncVersion}>{changeSummary(expired.local, copy, i18n.resolvedLanguage ?? 'en')}</p>
        <div className={styles.actionRow}>
          <button type="button" className={`timetag-settings-inline-button ${styles.primaryAction}`} disabled={Boolean(model.busy)} aria-busy={model.busy === 'expired'} onClick={() => void copyExpired(expired.local.operationId)}>{model.busy === 'expired' ? t('profile.working') : copy.expiredCopy}</button>
          <button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} disabled={Boolean(model.busy)} onClick={() => deferExpired(expired.local.operationId)}>{copy.later}</button>
        </div>
      </section>)}</div>
      {model.error && <p className={`${styles.note} ${styles.alertNote}`} role="alert">{copy.expiredFailed}</p>}
      <div className={styles.actionRow}><button type="button" className={`timetag-settings-inline-button ${styles.secondaryAction}`} onClick={() => close()} disabled={Boolean(model.busy)}>{t('common.close')}</button></div>
    </dialog>, portalHost ?? document.body)}
  </>;
}

export function ProfileSyncIntegration({ account, accountModalOpen, onCloseAccountModal, portalHost, onIdentityRejected }: {
  account: AccountIdentity;
  accountModalOpen: boolean;
  onCloseAccountModal?: () => void;
  portalHost: HTMLElement | null;
  onIdentityRejected?: () => void;
}) {
  const generationRef = useRef(0);
  const uidRef = useRef<string | null>(null);
  const sessionKey = account ? `${account.id}:${account.proof}:${account.generation}` : null;
  if (uidRef.current !== sessionKey) {
    uidRef.current = sessionKey;
    generationRef.current += 1;
  }
  const uid = account?.id ?? null;
  const identity: SyncIdentity = uid ? { uid, generation: generationRef.current, verified: true } : { uid: null, generation: generationRef.current, verified: false };
  return <><SyncIdentityBridge identity={identity} onIdentityRejected={onIdentityRejected} /><ProfileSyncDialogs identity={identity} account={account} accountModalOpen={accountModalOpen} onCloseAccountModal={onCloseAccountModal} portalHost={portalHost} /></>;
}
