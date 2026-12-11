'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import type { Task } from '@/domain/task.types';
import { formatLocalDateTime, isCanonicalIsoTimestamp, parseLocalDateTime } from '@/domain/task.date';
import styles from './DeadlineEditor.module.css';
import { useTranslation } from 'react-i18next';

interface DeadlineEditorProps {
  task: Task;
  openedTargetAt: string | undefined;
  onClose: () => void;
  onSave: (id: string, targetAt: string) => void;
}

export function DeadlineEditor({ task, openedTargetAt, onClose, onSave }: DeadlineEditorProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [draft, setDraft] = useState(() => formatLocalDateTime(openedTargetAt));
  const [error, setError] = useState('');
  const openedDraft = formatLocalDateTime(openedTargetAt);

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
    if (draft === openedDraft) {
      // Do not rewrite a canonical value merely because datetime-local cannot
      // express every original UTC detail (for example, milliseconds).
      if (isCanonicalIsoTimestamp(openedTargetAt)) close();
      else {
        setError(t('plannerText.invalidDeadline'));
        inputRef.current?.focus();
      }
      return;
    }
    const targetAt = parseLocalDateTime(draft);
    if (!inputRef.current?.checkValidity() || !targetAt) {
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
      <label htmlFor={`deadline-date-${task.id}`}>
        {t('plannerText.deadlineDateTime')}
        <input
          ref={inputRef}
          id={`deadline-date-${task.id}`}
          type="datetime-local"
          step={1}
          value={draft}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setError('');
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `deadline-error-${task.id}` : undefined}
        />
      </label>
      {error && <p id={`deadline-error-${task.id}`} className={styles.error} role="alert">{error}</p>}
      {!isCanonicalIsoTimestamp(task.targetAt) && <p className={styles.hint}>{t('plannerText.olderDeadlineHint')}</p>}
      <div className={styles.actions}>
        <button type="button" onClick={close}>{t('common.cancel')}</button>
        <button type="submit">{t('common.save')}</button>
      </div>
    </form>
  </dialog>;
}
