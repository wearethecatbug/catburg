'use client';

import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { CloseIcon } from '@/shared/icons';
import { useTranslation } from 'react-i18next';

// ============================================================================
// Toast
// ============================================================================

interface ToastProps {
  message: string;
  actions?: ToastAction[];
  expiresAt: number;
  onClose: () => void;
  inStack?: boolean;
}

interface ToastAction {
  label: string;
  onClick: () => void;
  emphasis?: 'primary' | 'quiet';
  isAvailable?: () => boolean;
  unavailableMessage?: string;
  dismiss?: boolean;
}

function effectiveToastMessage(message: string, actions: ToastAction[], expiresAt: number): string {
  const expired = Date.now() >= expiresAt;
  const available = actions.some((action) => !expired && (action.isAvailable?.() ?? true));
  const unavailable = actions.find((action) => action.isAvailable?.() === false);
  return !available && unavailable?.unavailableMessage ? unavailable.unavailableMessage : message;
}

export function Toast({ message, actions = [], expiresAt, onClose, inStack = false }: ToastProps) {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(() => Date.now() < expiresAt);
  const expired = Date.now() >= expiresAt;
  const displayMessage = effectiveToastMessage(message, actions, expiresAt);

  useEffect(() => {
    const remaining = Math.max(0, expiresAt - Date.now());
    const timer = setTimeout(() => setIsVisible(false), remaining);
    return () => {
      clearTimeout(timer);
    };
  }, [expiresAt]);

  return (
    <div
      className={`${inStack ? 'pointer-events-auto' : 'fixed bottom-4 left-1/2 z-50 -translate-x-1/2'} transform transition-all duration-300 ${
        isVisible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
      }`}
    >
      <div className="timetag-toast-card flex items-center gap-3 px-4 py-2">
        <span className="timetag-toast-message text-sm">{displayMessage}</span>
        {isVisible && actions.map((action) => (
          <button
            key={action.label}
            type="button"
            disabled={expired || action.isAvailable?.() === false}
            onClick={() => {
              if (Date.now() >= expiresAt || action.isAvailable?.() === false) return;
              action.onClick();
              if (action.dismiss !== false) onClose();
            }}
            className={`timetag-toast-action timetag-toast-action-${action.emphasis ?? 'quiet'}`}
          >
            {action.label}
          </button>
        ))}
        <button
          type="button"
          onClick={onClose}
          className="timetag-toast-close"
          aria-label={t('plannerText.closeNotification')}
        >
          <CloseIcon size="sm" />
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// useToast Hook
// ============================================================================

interface ToastItem {
  id: string;
  message: string;
  actions?: ToastAction[];
  expiresAt: number;
}

function hasAvailableToastAction(toast: ToastItem): boolean {
  if (Date.now() >= toast.expiresAt) return false;
  return (toast.actions ?? []).some((action) => action.isAvailable?.() ?? true);
}

export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  const expiryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const removeToast = useCallback((id: string) => {
    const timer = expiryTimersRef.current.get(id);
    if (timer) clearTimeout(timer);
    expiryTimersRef.current.delete(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback((message: string, action?: ToastAction | ToastAction[]) => {
    const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : (toastIdRef.current++).toString();
    // Receipt expiry belongs to queue creation, never to whichever card happens
    // to be mounted while a user pages through notifications.
    const expiresAt = Date.now() + 5000;
    setToasts((prev) => [...prev, { id, message, actions: action ? (Array.isArray(action) ? action : [action]) : undefined, expiresAt }]);
    expiryTimersRef.current.set(id, setTimeout(() => removeToast(id), 5300));
  }, [removeToast]);

  useEffect(() => () => {
    expiryTimersRef.current.forEach((timer) => clearTimeout(timer));
    expiryTimersRef.current.clear();
  }, []);

  return { toasts, showToast, removeToast };
}

interface ToastContainerProps {
  toasts: ToastItem[];
  onRemove: (id: string) => void;
}

export function ToastContainer({ toasts, onRemove }: ToastContainerProps) {
  const { t } = useTranslation();
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [pageAnnouncement, setPageAnnouncement] = useState<{ id: string } | null>(null);
  const knownToastIdsRef = useRef<string[]>([]);
  const selectedIndex = toasts.findIndex((toast) => toast.id === currentId);
  const currentIndex = Math.max(0, selectedIndex);
  const toast = toasts[currentIndex] ?? null;
  useLayoutEffect(() => {
    const knownIds = knownToastIdsRef.current;
    const hasNewReceipt = toasts.some((item) => !knownIds.includes(item.id));
    knownToastIdsRef.current = toasts.map((item) => item.id);
    const currentExists = selectedIndex >= 0;
    const latestActionableToast = [...toasts].reverse().find(hasAvailableToastAction);
    const preferredToast = latestActionableToast ?? toasts[toasts.length - 1] ?? null;
    if (!currentExists) {
      setCurrentId(preferredToast?.id ?? null);
      return;
    }
    // Keep a valid receipt in its existing place. A newer actionable receipt
    // replaces only a stale one, while manual paging still exposes every item.
    if (hasNewReceipt && (!toast || !hasAvailableToastAction(toast)) && preferredToast?.id !== currentId)
      setCurrentId(preferredToast.id);
  }, [currentId, selectedIndex, toast, toasts]);
  const removeCurrent = () => {
    if (!toast) return;
    const remaining = toasts.filter((item) => item.id !== toast.id);
    const next = remaining[Math.min(currentIndex, remaining.length - 1)]
      ?? null;
    setCurrentId(next?.id ?? null);
    onRemove(toast.id);
  };
  const changePage = (index: number) => {
    const next = toasts[index];
    if (!next) return;
    setCurrentId(next.id);
    setPageAnnouncement({ id: next.id });
  };
  return (
    <div className="timetag-toast-rail pointer-events-none flex flex-col-reverse items-center gap-2" role="status" aria-live="polite" aria-atomic="false">
      <div className="sr-only">
        {toasts.map((item) => <span key={item.id}>{effectiveToastMessage(item.message, item.actions ?? [], item.expiresAt)} </span>)}
        {pageAnnouncement && toast && pageAnnouncement.id === toast.id && <span key={`${pageAnnouncement.id}-page`}>{t('plannerText.notificationPosition', { current: currentIndex + 1, total: toasts.length, message: effectiveToastMessage(toast.message, toast.actions ?? [], toast.expiresAt) })} </span>}
      </div>
      <div className="contents" aria-live="off">
        {toast && (
          <Toast
            key={toast.id}
            message={toast.message}
            actions={toast.actions}
            expiresAt={toast.expiresAt}
            onClose={removeCurrent}
            inStack
          />
        )}
        {toasts.length > 1 && toast && (
          <div className="timetag-toast-pager pointer-events-auto flex items-center gap-1 text-xs">
            <button type="button" aria-label={t('plannerText.previousNotification')} onClick={() => changePage(Math.max(0, currentIndex - 1))} disabled={currentIndex === 0}><span aria-hidden="true">←</span></button>
            <span>{t('plannerText.notificationPager', { current: currentIndex + 1, total: toasts.length })}</span>
            <button type="button" aria-label={t('plannerText.nextNotification')} onClick={() => changePage(Math.min(toasts.length - 1, currentIndex + 1))} disabled={currentIndex === toasts.length - 1}><span aria-hidden="true">→</span></button>
          </div>
        )}
      </div>
    </div>
  );
}

