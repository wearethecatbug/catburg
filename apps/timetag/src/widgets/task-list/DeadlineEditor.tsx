'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import type { Task } from '@/domain/task.types';
import { formatLocalDateTime, formatLocalDateTimeInput, isCanonicalIsoTimestamp, parseLocalDateTime, parseLocalDateTimeInput } from '@/domain/task.date';
import { DateTimePicker } from '@/shared/ui/date-time/DateTimePicker';
import styles from './DeadlineEditor.module.css';
import { useTranslation } from 'react-i18next';
import { useRegionalPreferences } from '@/features/settings/useRegionalPreferences';

interface DeadlineEditorProps {
  task: Task;
  openedTargetAt: string | undefined;
  onClose: () => void;
  onSave: (id: string, targetAt: string) => void;
}

function toPickerSecondPrecision(value: string) {
  return value.replace(/(\d{2}:\d{2}:\d{2})\.\d{1,3}$/, '$1');
}

export function DeadlineEditor({ task, openedTargetAt, onClose, onSave }: DeadlineEditorProps) {
  const { t, i18n } = useTranslation();
  const { weekStart } = useRegionalPreferences();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const [error, setError] = useState('');
  const openedDraft = formatLocalDateTime(openedTargetAt);
  const [fallbackDraft] = useState(() => openedDraft || formatLocalDateTime(new Date().toISOString()));
  const [draft, setDraft] = useState(openedDraft);
  const [dateInput, setDateInput] = useState(() => formatLocalDateTimeInput(openedDraft, language));
  const [inputLanguage, setInputLanguage] = useState(language);
  const parsedDraft = parseLocalDateTimeInput(dateInput, inputLanguage, draft || fallbackDraft);
  const displayedInput = parsedDraft && inputLanguage !== language ? formatLocalDateTimeInput(parsedDraft, language) : dateInput;
  const isRussian = language.toLowerCase().startsWith('ru');
  // The app-owned calendar is the only calendar affordance here so the saved
  // Monday/Sunday preference applies in every interface language. Manual
  // entry remains locale-aware and validates the local instant on save.
  const calendarValue = toPickerSecondPrecision((parsedDraft ?? draft) || fallbackDraft);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const close = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };

  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!parsedDraft || !inputRef.current?.checkValidity()) {
      setError(t('plannerText.invalidDeadline'));
      inputRef.current?.focus();
      return;
    }
    if (parsedDraft === openedDraft) {
      // Do not rewrite a canonical value merely because datetime-local cannot
      // express every original UTC detail (for example, milliseconds).
      if (isCanonicalIsoTimestamp(openedTargetAt)) close();
      else {
        setError(t('plannerText.invalidDeadline'));
        inputRef.current?.focus();
      }
      return;
    }
    const targetAt = parseLocalDateTime(parsedDraft);
    if (!targetAt) {
      setError(t('plannerText.invalidDeadline'));
      inputRef.current?.focus();
      return;
    }
    if (targetAt !== openedTargetAt) onSave(task.id, targetAt);
    close();
  };

  const cancelWithEvent = (event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  return <dialog
    ref={dialogRef}
    className={styles.dialog}
    aria-labelledby={titleId}
    onCancel={cancelWithEvent}
    onKeyDown={(event) => {
      if (event.key === 'Escape') cancelWithEvent(event);
    }}
  >
    <form className={styles.form} onSubmit={save}>
      <h2 id={titleId}>{t('plannerText.editDeadlineTitle')}</h2>
      <div className={styles.field}>
        <label htmlFor={`deadline-date-${task.id}`}>{t('plannerText.deadlineDateTime')}</label>
        <div className={styles.dateInput}>
          <input
            ref={inputRef}
            id={`deadline-date-${task.id}`}
            type="text"
            inputMode={isRussian ? 'numeric' : undefined}
            placeholder={isRussian ? 'ДД.ММ.ГГГГ ЧЧ:ММ:СС' : 'YYYY-MM-DD HH:MM:SS'}
            value={displayedInput}
            onBlur={() => {
              if (!parsedDraft) return;
              setDraft(parsedDraft);
              setDateInput(formatLocalDateTimeInput(parsedDraft, language));
              setInputLanguage(language);
            }}
            onChange={(event) => {
              setDateInput(event.currentTarget.value);
              setInputLanguage(language);
              setError('');
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `deadline-error-${task.id}` : undefined}
          />
          <DateTimePicker
            id={`deadline-calendar-${task.id}`}
            label={t('composer.chooseDateTime')}
            value={calendarValue}
            onChange={(next) => {
              const current = parsedDraft ?? draft;
              // DateTimePicker is second-precise. Selecting the already-entered
              // local clock must not silently discard fractional seconds.
              const nextDraft = current && toPickerSecondPrecision(current) === next ? current : next;
              setDraft(nextDraft);
              setDateInput(formatLocalDateTimeInput(nextDraft, language));
              setInputLanguage(language);
              setError('');
            }}
            precision="second"
            localizedManualDate
            iconOnly
            weekStart={weekStart}
            labels={{ enterLocalDateTime: t('plannerText.deadlineDateTime') }}
          />
        </div>
      </div>
      {error && <p id={`deadline-error-${task.id}`} className={styles.error} role="alert">{error}</p>}
      {!isCanonicalIsoTimestamp(task.targetAt) && <p className={styles.hint}>{t('plannerText.olderDeadlineHint')}</p>}
      <div className={styles.actions}>
        <button type="button" onClick={close}>{t('common.cancel')}</button>
        <button type="submit">{t('common.save')}</button>
      </div>
    </form>
  </dialog>;
}
