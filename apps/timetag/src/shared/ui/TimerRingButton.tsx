'use client';

import React from 'react';
import { useTranslation } from 'react-i18next';
import { IconBase, PlayIcon, PauseIcon, RestartIcon } from '@/shared';

type Props = {
    isRunning: boolean;
    isRestart?: boolean;
    isOverdue?: boolean;
    disabled?: boolean;
    onClick?: () => void;
};

type RowTimerIconKind = 'play' | 'pause' | 'restart';

function RowTimerIcon({ kind }: { kind: RowTimerIconKind }) {
    const compactIcon = kind === 'play'
        ? <PlayIcon size="sm" className="min-[361px]:hidden" aria-hidden />
        : kind === 'pause'
            ? <PauseIcon size="sm" className="min-[361px]:hidden" aria-hidden />
            : <RestartIcon size="sm" className="min-[361px]:hidden" aria-hidden />;

    if (kind === 'restart') {
        return <>
            <IconBase size="sm" className="hidden min-[361px]:block" fill="none" stroke="currentColor" aria-hidden>
                <path d="M20 8.5a8 8 0 1 0 .25 6M20 4.5v4h-4" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
            </IconBase>
            {compactIcon}
        </>;
    }

    return <>
        <IconBase size="sm" className="hidden min-[361px]:block" fill="currentColor" aria-hidden>
            {kind === 'play'
                ? <path d="M8 5.8a.9.9 0 0 1 1.39-.75l9.2 6.2a.9.9 0 0 1 0 1.5l-9.2 6.2A.9.9 0 0 1 8 18.2Z" stroke="none" />
                : <>
                    <rect x="6.5" y="5.5" width="3.75" height="13" rx="1" stroke="none" />
                    <rect x="13.75" y="5.5" width="3.75" height="13" rx="1" stroke="none" />
                </>}
        </IconBase>
        {compactIcon}
    </>;
}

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
                'inline-grid shrink-0 place-items-center rounded-[10px] border transition-colors min-[361px]:rounded-full',
                isRunning
                    ? 'border-[var(--tt-button-accent)] bg-[var(--tt-button-accent)] text-[var(--tt-on-accent)] min-[361px]:border-[var(--tt-accent)] min-[361px]:bg-[var(--tt-accent)] min-[361px]:enabled:hover:border-[var(--tt-accent-active)] min-[361px]:enabled:hover:bg-[var(--tt-accent-active)]'
                    : isOverdue
                        ? 'border-[var(--tt-line)] bg-[var(--tt-surface)] text-[var(--tt-danger)]'
                        : 'border-[var(--tt-line)] bg-[var(--tt-surface)] text-[var(--tt-accent)] min-[361px]:bg-[var(--tt-hover)] min-[361px]:enabled:hover:border-[var(--tt-accent)] min-[361px]:enabled:hover:bg-[var(--tt-surface)] min-[361px]:enabled:hover:text-[var(--tt-accent-active)]',
                disabled ? 'cursor-not-allowed opacity-60' : !isRunning && 'hover:bg-[var(--tt-hover)]',
            ].join(' ')}
        >
            <RowTimerIcon kind={isRunning ? 'pause' : isRestart || isOverdue ? 'restart' : 'play'} />
        </button>
    );
}
