'use client';

import React, { useEffect, useId, useRef } from 'react';
import type { Task } from '@/domain/task.types';
import { useTranslation } from 'react-i18next';
import styles from './ManualOrderEditor.module.css';

interface MoveTaskDialogProps {
  task: Task;
  eligibleTasks: readonly Task[];
  isAvailable: boolean;
  onMove: (targetId: string, placement: 'before' | 'after') => void;
  onClose: () => void;
}

/** Presentation-only keyboard equivalent for the pointer drag affordance. */
export function MoveTaskDialog({ task, eligibleTasks, isAvailable, onMove, onClose }: MoveTaskDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const index = eligibleTasks.findIndex((candidate) => candidate.id === task.id);
  const previous = eligibleTasks[index - 1];
  const next = eligibleTasks[index + 1];

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    const frame = requestAnimationFrame(() => dialog.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = React.useCallback(() => {
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!isAvailable) close();
  }, [close, isAvailable]);
  const move = (targetId: string, placement: 'before' | 'after') => {
    if (isAvailable) onMove(targetId, placement);
    close();
  };
  const cancel = (event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  return <dialog ref={dialogRef} className={styles.dialog} aria-labelledby={titleId} aria-describedby={`${titleId}-hint`} onCancel={cancel} onKeyDown={(event) => {
    if (event.key === 'Escape') cancel(event);
  }}>
    <section className={styles.dialogContent}>
      <h2 id={titleId}>{t('plannerText.moveTask')}</h2>
      <p id={`${titleId}-hint`} className={styles.dialogTask}>{task.title}</p>
      <div className={styles.moveActions}>
        <button type="button" disabled={!previous} onClick={() => previous && move(previous.id, 'before')}>{t('plannerText.moveUp')}</button>
        <button type="button" disabled={!next} onClick={() => next && move(next.id, 'after')}>{t('plannerText.moveDown')}</button>
        <button type="button" disabled={index <= 0} onClick={() => eligibleTasks[0] && move(eligibleTasks[0].id, 'before')}>{t('plannerText.moveTop')}</button>
        <button type="button" disabled={index === eligibleTasks.length - 1} onClick={() => {
          const last = eligibleTasks[eligibleTasks.length - 1];
          if (last) move(last.id, 'after');
        }}>{t('plannerText.moveBottom')}</button>
      </div>
      <section className={styles.beforeChoices} aria-label={t('plannerText.moveBefore')}>
        <h3>{t('plannerText.moveBefore')}</h3>
        {eligibleTasks.filter((candidate) => candidate.id !== task.id).map((candidate) => (
          <button key={candidate.id} type="button" onClick={() => move(candidate.id, 'before')}>
            {t('plannerText.moveBeforeTask', { title: candidate.title })}
          </button>
        ))}
      </section>
      <div className={styles.dialogFooter}><button type="button" onClick={close}>{t('common.cancel')}</button></div>
    </section>
  </dialog>;
}

interface OrderGripProps {
  task: Task;
  onOpen: (task: Task, trigger: HTMLButtonElement) => void;
  onDragStart: (taskId: string, event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd: () => void;
}

export function OrderGrip({ task, onOpen, onDragStart, onDragEnd }: OrderGripProps) {
  const { t } = useTranslation();
  return <button
    type="button"
    draggable
    data-order-grip
    className={styles.grip}
    aria-label={t('plannerText.moveTaskHandle', { title: task.title })}
    onClick={(event) => onOpen(task, event.currentTarget)}
    onDragStart={(event) => onDragStart(task.id, event)}
    onDragEnd={onDragEnd}
  >
    <svg aria-hidden viewBox="0 0 24 24" focusable="false">
      <circle cx="8" cy="6" r="1.25" fill="currentColor" />
      <circle cx="16" cy="6" r="1.25" fill="currentColor" />
      <circle cx="8" cy="12" r="1.25" fill="currentColor" />
      <circle cx="16" cy="12" r="1.25" fill="currentColor" />
      <circle cx="8" cy="18" r="1.25" fill="currentColor" />
      <circle cx="16" cy="18" r="1.25" fill="currentColor" />
    </svg>
  </button>;
}
