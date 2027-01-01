'use client';

import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { Task } from '@/domain/task.types';
import type { TaskOrderPreview, TaskOrderView } from '@/features/sync/client';
import { useSyncCoordinator } from '@/features/sync/provider';
import styles from './ManualOrderEditor.module.css';

interface AccountOrderControlsProps {
  order: Exclude<TaskOrderView, { kind: 'inactive' }>;
  showManualOrder: boolean;
  tasks: readonly Task[];
  sortTriggerRef: RefObject<HTMLButtonElement | null>;
  inlineRetryRef: RefObject<HTMLButtonElement | null>;
  focusRetryAfterEditFailure: boolean;
  isScopeCurrent: () => boolean;
}

interface OrderAlternatives {
  kind: 'choice' | 'previous';
  preview: TaskOrderPreview;
}

interface PreviewDialogProps {
  alternative: OrderAlternatives;
  titles: ReadonlyMap<string, string>;
  busy: boolean;
  error: boolean;
  retryable: boolean;
  onChoose: (choice: 'account' | 'device') => void;
  onRetry: (trigger: HTMLButtonElement) => void;
  onClose: () => void;
  onRestoreFocus: () => void;
}

interface OrderRetryFocus {
  trigger: HTMLButtonElement;
  dialog: HTMLDialogElement | null;
}

function PreviewDialog({ alternative, titles, busy, error, retryable, onChoose, onRetry, onClose, onRestoreFocus }: PreviewDialogProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const hintId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const conflict = alternative.kind === 'choice';
  const { accountIds, deviceIds } = alternative.preview;
  const taskNumbers = useMemo(() => {
    const numbers = new Map<string, number>();
    // Assign numbers in account order once so a task keeps its label in both lists.
    for (const id of new Set([...accountIds, ...deviceIds])) {
      numbers.set(id, numbers.size + 1);
    }
    return numbers;
  }, [accountIds, deviceIds]);
  const hasVisibleTasks = accountIds.some((id) => titles.has(id)) || deviceIds.some((id) => titles.has(id));

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    headingRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      onRestoreFocus();
    };
  }, [onRestoreFocus]);

  const renderTasks = (ids: readonly string[]) => {
    const rows = ids.flatMap((id) => {
      const title = titles.get(id);
      const number = taskNumbers.get(id);
      if (title === undefined || number === undefined) return [];
      return (
        <li key={id}>
          <span className={styles.previewTaskMarker}>{t('plannerText.orderPreviewTaskMarker', { number })}</span>{' '}
          <bdi>{title}</bdi>
        </li>
      );
    });
    return rows.length > 0 ? (
      <ol tabIndex={0} className={styles.previewItems}>{rows}</ol>
    ) : <p>{t('plannerText.noOrderPreviewTasks')}</p>;
  };

  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-labelledby={headingId} aria-describedby={hintId} onCancel={(event) => {
      event.preventDefault();
      onClose();
    }} onKeyDown={(event) => {
      // The planner also handles Escape and its shortcuts on window.
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if ((event.ctrlKey || event.metaKey) && (event.key === 'k' || event.key === 'n')) {
        event.stopPropagation();
      }
    }}>
      <div className={styles.dialogContent} aria-busy={busy || undefined}>
        <h2 ref={headingRef} tabIndex={-1} id={headingId}>{t(conflict ? 'plannerText.orderChoiceTitle' : 'plannerText.reviewPreviousOrder')}</h2>
        <p id={hintId} className={styles.dialogTask}>
          {t(conflict ? 'plannerText.orderChoiceHint' : 'plannerText.previousOrderHint')}
          {hasVisibleTasks && ` ${t('plannerText.orderPreviewTaskMarkerHint')}`}
        </p>
        <div className={styles.orderAlternatives}>
          <section aria-label={t(conflict ? 'plannerText.deviceOrder' : 'plannerText.previousOrder')}>
            <h3>{t(conflict ? 'plannerText.deviceOrder' : 'plannerText.previousOrder')}</h3>
            {renderTasks(deviceIds)}
          </section>
          <section aria-label={t('plannerText.accountOrder')}>
            <h3>{t('plannerText.accountOrder')}</h3>
            {renderTasks(accountIds)}
          </section>
        </div>
        {error && <p role="alert" className={styles.dialogTask}>{t('plannerText.orderActionFailed')}</p>}
        <div className={styles.orderActions}>
          <button type="button" aria-disabled={busy || retryable || undefined} onClick={() => onChoose('device')}>
            {t(conflict ? 'plannerText.useDeviceOrder' : 'plannerText.usePreviousOrder')}
          </button>
          {conflict && <button type="button" aria-disabled={busy || retryable || undefined} onClick={() => onChoose('account')}>
            {t('plannerText.useAccountOrder')}
          </button>}
          {retryable && <button type="button" aria-disabled={busy || undefined} onClick={(event) => onRetry(event.currentTarget)}>{t('plannerText.retryOrder')}</button>}
          <button type="button" onClick={onClose}>{t(conflict ? 'plannerText.deferOrder' : 'common.cancel')}</button>
        </div>
      </div>
    </dialog>
  );
}

const orderStatusCopy = {
  loading: 'plannerText.orderLoading',
  pending: 'plannerText.orderPending',
  offline: 'plannerText.orderOffline',
  'storage-error': 'plannerText.orderStorageError',
  unavailable: 'plannerText.orderUnavailable',
} as const;

const orderCaptureErrorCopy = {
  'account-sync-blocked': 'plannerText.orderCaptureBlocked',
  'order-only': 'plannerText.orderStorageError',
} as const;

const orderIsolationCopy = {
  'foreign-order': 'plannerText.orderForeignStorage',
  'newer-order': 'plannerText.orderNewerStorage',
} as const;

const orderRecoveryCopy = {
  'with-previous-order': 'plannerText.orderStorageRecovered',
  'without-previous-order': 'plannerText.orderStorageRecoveredWithoutHistory',
} as const;

function samePreview(opened: TaskOrderPreview | null | undefined, current: TaskOrderPreview | undefined): boolean {
  return opened != null && current !== undefined && opened.token === current.token && opened.revision === current.revision;
}

export function AccountOrderControls({ order, showManualOrder, tasks, sortTriggerRef, inlineRetryRef, focusRetryAfterEditFailure, isScopeCurrent }: AccountOrderControlsProps) {
  const coordinator = useSyncCoordinator();
  const { t } = useTranslation();
  const titles = useMemo(() => new Map(tasks.map(({ id, title }) => [id, title])), [tasks]);
  const [deferred, setDeferred] = useState<TaskOrderPreview | null>(null);
  const [reviewPrevious, setReviewPrevious] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failedOrder, setFailedOrder] = useState<TaskOrderView | null>(null);
  const attempt = useRef<object | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const retryFocus = useRef<OrderRetryFocus | null>(null);
  const { uid, generation } = order;
  const choice = showManualOrder && order.kind === 'choice' ? order.choice : undefined;
  const choiceDeferred = samePreview(deferred, choice);
  const recoveryStatus = order.captureError ? orderCaptureErrorCopy[order.captureError]
    : order.storageIsolation ? orderIsolationCopy[order.storageIsolation] : null;
  const retryable = Boolean((showManualOrder || recoveryStatus) && (order.kind === 'storage-error' || order.kind === 'unavailable'));
  let alternative: OrderAlternatives | null = null;
  if (choice && !choiceDeferred) alternative = { kind: 'choice', preview: choice };
  else if (showManualOrder && reviewPrevious && order.legacyPreview) alternative = { kind: 'previous', preview: order.legacyPreview };

  useLayoutEffect(() => () => { attempt.current = null; }, []);

  const scopeStillCurrent = useCallback(() => {
    const status = coordinator.getStatus();
    return isScopeCurrent() && status.uid === uid && status.generation === generation;
  }, [coordinator, generation, isScopeCurrent, uid]);

  useLayoutEffect(() => {
    if (!retryable || !focusRetryAfterEditFailure) return;
    const trigger = inlineRetryRef.current;
    // Wait for the move dialog and the now-disabled editor controls to release focus.
    requestAnimationFrame(() => {
      if (!trigger?.isConnected || inlineRetryRef.current !== trigger || !scopeStillCurrent()) return;
      if (document.activeElement !== document.body || document.querySelector('dialog:modal')) return;
      trigger.focus();
    });
  }, [focusRetryAfterEditFailure, inlineRetryRef, retryable, scopeStillCurrent]);

  const restoreFocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (!scopeStillCurrent()) return;
      const trigger = opener.current;
      const target = trigger?.isConnected && trigger.getClientRects().length ? trigger : sortTriggerRef.current;
      if (target?.getClientRects().length) target.focus({ preventScroll: true });
    });
  }, [scopeStillCurrent, sortTriggerRef]);

  useLayoutEffect(() => {
    const previous = retryFocus.current;
    if (retryable || !previous) return;
    retryFocus.current = null;
    if (!scopeStillCurrent() || previous.trigger.isConnected || document.activeElement !== document.body) return;
    const target = previous.dialog?.open ? previous.dialog.querySelector('h2') : sortTriggerRef.current;
    if (target?.getClientRects().length) target.focus({ preventScroll: true });
  }, [retryable, scopeStillCurrent, sortTriggerRef]);

  const run = async (execute: () => Promise<void>) => {
    if (attempt.current || !scopeStillCurrent()) return;
    const current = {};
    attempt.current = current;
    setBusy(true);
    setFailedOrder(null);
    try {
      await execute();
    } catch {
      if (attempt.current === current && scopeStillCurrent()) setFailedOrder(order);
    } finally {
      if (attempt.current === current && scopeStillCurrent()) {
        attempt.current = null;
        setBusy(false);
      }
    }
  };

  const choose = (selection: 'account' | 'device') => {
    if (!alternative || retryable || !scopeStillCurrent()) return;
    const latest = coordinator.getTaskOrder();
    if (latest.kind === 'inactive' || latest.kind === 'storage-error' || latest.kind === 'unavailable'
      || latest.uid !== uid || latest.generation !== generation) return;
    const preview = alternative.kind === 'choice' ? (latest.kind === 'choice' ? latest.choice : undefined) : latest.legacyPreview;
    if (!samePreview(alternative.preview, preview)) return;
    const { token, revision } = alternative.preview;
    if (alternative.kind === 'choice') {
      void run(() => coordinator.chooseTaskOrder({ uid, generation, token, revision, choice: selection }));
    } else {
      void run(() => coordinator.restorePreviousTaskOrder({ uid, generation, token, revision }));
    }
  };

  const retry = (trigger: HTMLButtonElement) => {
    if (attempt.current || !scopeStillCurrent()) return;
    retryFocus.current = { trigger, dialog: trigger.closest('dialog') };
    void run(() => coordinator.retryTaskOrder({ uid, generation }));
  };
  const close = () => {
    if (alternative?.kind === 'choice') setDeferred(alternative.preview);
    setReviewPrevious(false);
    setFailedOrder(null);
  };

  const status = recoveryStatus ?? (showManualOrder && order.kind !== 'choice' && order.kind !== 'ready' ? orderStatusCopy[order.kind] : null);
  const recovered = order.recoveredStorage && !recoveryStatus ? orderRecoveryCopy[order.recoveredStorage] : null;
  const legacyAvailable = showManualOrder && !choice && order.legacyPreview !== undefined;
  return (
    <>
      {(status || recovered || choiceDeferred || legacyAvailable) && (
        <div className={styles.accountOrderBar}>
          {recovered && <p role="status">{t(recovered)}</p>}
          {status && <p role={retryable ? 'alert' : 'status'}>{t(status)}</p>}
          {failedOrder === order && !alternative && <p role="alert">{t('plannerText.orderActionFailed')}</p>}
          {retryable && <button ref={inlineRetryRef} type="button" aria-disabled={busy || undefined} onClick={(event) => retry(event.currentTarget)}>{t('plannerText.retryOrder')}</button>}
          {legacyAvailable && <button type="button" onClick={(event) => {
            opener.current = event.currentTarget;
            setReviewPrevious(true);
          }}>{t('plannerText.reviewPreviousOrder')}</button>}
          {choiceDeferred && <button type="button" onClick={(event) => {
            opener.current = event.currentTarget;
            setDeferred(null);
          }}>{t('plannerText.reviewOrderConflict')}</button>}
        </div>
      )}
      {alternative && <PreviewDialog
        alternative={alternative}
        titles={titles}
        busy={busy}
        error={failedOrder === order || retryable}
        retryable={retryable}
        onChoose={choose}
        onRetry={retry}
        onClose={close}
        onRestoreFocus={restoreFocus}
      />}
    </>
  );
}
