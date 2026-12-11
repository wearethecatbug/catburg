'use client';

import React from 'react';
import { useTranslation } from 'react-i18next';
import { PlayIcon, PauseIcon, RestartIcon } from '@/shared';

type Props = {
    isRunning: boolean;
    isRestart?: boolean;
    isOverdue?: boolean;
    disabled?: boolean;
    onClick?: () => void;
};

export function TimerRingButton({
                                    isRunning,
                                    isRestart = false,
                                    isOverdue = false,
                                    disabled,
                                    onClick,
                                }: Props) {
    const { t } = useTranslation();
    const label = isOverdue
        ? t('timerButton.overdue')
        : isRunning
            ? t('timerButton.pause')
            : isRestart
                ? t('timerButton.restart')
                : t('timerButton.start');
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            aria-label={label}
            className={[
                'inline-grid shrink-0 place-items-center rounded-[10px] border transition-colors',
                isRunning
                    ? 'border-[var(--tt-button-accent)] bg-[var(--tt-button-accent)] text-[var(--tt-on-accent)]'
                    : isOverdue
                        ? 'border-[var(--tt-line)] bg-[var(--tt-surface)] text-[var(--tt-danger)]'
                        : 'border-[var(--tt-line)] bg-[var(--tt-surface)] text-[var(--tt-accent)]',
                disabled ? 'cursor-not-allowed opacity-60' : !isRunning && 'hover:bg-[var(--tt-hover)]',
            ].join(' ')}
        >
            {isRunning ? <PauseIcon size="sm" /> : isRestart || isOverdue ? <RestartIcon size="sm" /> : <PlayIcon size="sm" />}
        </button>
    );
}
