'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n';
import { PLANNER_PREFERENCE_RESET_KEYS } from '@/features/data/backup-preferences';
import {
  capturePlannerWriteIntent,
  getActivePlannerGenerationStrict,
  getPlannerPreferenceRevisionStrict,
  onPlannerStorageChange,
  readPlannerValue,
  reconcilePlannerWriteIntent,
  writePlannerValue,
  type PlannerWriteIntentSnapshot,
} from '@/features/data/planner-storage';
import { supportedLanguages, type TimeTagLanguage } from './translations';

export const LANGUAGE_STORAGE_KEY = 'timetag-language';

function isLanguage(value: string | null): value is TimeTagLanguage {
  return value !== null && (supportedLanguages as readonly string[]).includes(value);
}

function browserLanguage(): TimeTagLanguage {
  if (typeof navigator === 'undefined') return 'en';
  const primary = navigator.languages[0] ?? navigator.language;
  return primary.toLowerCase().split('-')[0] === 'ru' ? 'ru' : 'en';
}

const LanguageContext = createContext<{ language: TimeTagLanguage; selectLanguage: (language: TimeTagLanguage) => void; storageError: boolean } | null>(null);

type PendingLanguageRequest = {
  language: TimeTagLanguage;
  intent: PlannerWriteIntentSnapshot | null;
  failed: boolean;
};

function isAuthoritativePlannerReplacement(change: { keys: readonly string[]; activated?: boolean }): boolean {
  return change.activated === true || change.keys.length === 0 || PLANNER_PREFERENCE_RESET_KEYS.every((key) => change.keys.includes(key));
}

function isCurrentOrOlderReplacement(change: { generation: string | null }, request: PendingLanguageRequest): boolean {
  if (!request.intent || request.intent.generation !== change.generation || request.intent.preferenceRevision === undefined) return false;
  try {
    return getActivePlannerGenerationStrict() === request.intent.generation &&
      getPlannerPreferenceRevisionStrict() <= request.intent.preferenceRevision;
  } catch {
    return false;
  }
}

export function localeFor(language: string): string {
  return language === 'ru' ? 'ru-RU' : 'en-GB';
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState<TimeTagLanguage>('en');
  const [storageError, setStorageError] = useState(false);
  const pendingLanguageRef = useRef<PendingLanguageRequest | null>(null);

  useEffect(() => {
    const apply = (value: TimeTagLanguage) => {
      setLanguage(value);
      void i18n.changeLanguage(value);
      document.documentElement.lang = value;
    };
    const stored = readPlannerValue(LANGUAGE_STORAGE_KEY);
    apply(isLanguage(stored) ? stored : browserLanguage());
    return onPlannerStorageChange((change) => {
      if (change.keys.length === 0 || change.keys.includes(LANGUAGE_STORAGE_KEY)) {
        // A local older write emits after it has committed. While a newer
        // language choice is still writing, it is not an authoritative peer
        // decision and must not replace that newer optimistic choice.
        const next = readPlannerValue(LANGUAGE_STORAGE_KEY);
        const resolved = isLanguage(next) ? next : browserLanguage();
        const pending = pendingLanguageRef.current;
        const authoritative = isAuthoritativePlannerReplacement(change);
        if (pending && authoritative && isCurrentOrOlderReplacement(change, pending)) return;
        if (pending && !authoritative) {
          if (!pending.failed) return;
          if (resolved !== pending.language || !pending.intent || !reconcilePlannerWriteIntent(LANGUAGE_STORAGE_KEY, pending.intent, resolved)) {
            apply(resolved);
            return;
          }
        }
        apply(resolved);
        pendingLanguageRef.current = null;
        setStorageError(false);
      }
    });
  }, []);

  const value = useMemo(() => ({ language, selectLanguage: (next: TimeTagLanguage) => {
    const request: PendingLanguageRequest = { language: next, intent: null, failed: false };
    pendingLanguageRef.current = request;
    setLanguage(next);
    void i18n.changeLanguage(next);
    document.documentElement.lang = next;
    const write = writePlannerValue(LANGUAGE_STORAGE_KEY, next);
    request.intent = capturePlannerWriteIntent(LANGUAGE_STORAGE_KEY);
    void write
      .then(() => {
        if (pendingLanguageRef.current === request) {
          pendingLanguageRef.current = null;
          setStorageError(false);
        }
      })
      .catch(() => {
        if (pendingLanguageRef.current === request) {
          request.failed = true;
          setStorageError(true);
        }
      });
  }, storageError }), [language, storageError]);

  return <LanguageContext.Provider value={value}><I18nextProvider i18n={i18n}>{children}</I18nextProvider></LanguageContext.Provider>;
}

export function useLanguagePreference() {
  const context = useContext(LanguageContext);
  if (!context) throw new Error('useLanguagePreference must be used within LanguageProvider.');
  return context;
}
