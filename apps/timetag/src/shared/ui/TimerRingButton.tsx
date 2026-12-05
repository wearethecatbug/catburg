'use client';

import React from 'react';
import type { UrgencyLevel } from '@/domain/task.types';
import { PlayIcon, PauseIcon, RestartIcon } from '@/shared';
import { getRemainingRatio } from '@/domain/timer.ring';

type Props = {
    isRunning: boolean;
    isPaused: boolean;
    isRestart?: boolean;
    isOverdue?: boolean;

    remainingSec: number;
    totalSec: number;

    urgency?: UrgencyLevel;
    disabled?: boolean;
    onClick?: () => void;

    sizePx?: number;
    strokeWidth?: number;
};

export function TimerRingButton({
                                    isRunning,
                                    isPaused,
                                    isRestart = false,
                                    isOverdue = false,
                                    remainingSec,
                                    totalSec,
                                    urgency,
                                    disabled,
                                    onClick,
                                    sizePx = 28,
                                    strokeWidth = 3,
                                }: Props) {
    let ratio = getRemainingRatio(remainingSec, totalSec);
    const hasOverdueRing = isOverdue || remainingSec <= 0 || urgency === 'overdue';
    if (hasOverdueRing) {
        ratio = 1;
    }

    const colorClass = isOverdue || urgency === 'overdue'
        ? 'text-[var(--tt-danger)]'
        : isPaused || (!isRunning && !isRestart)
            ? 'text-[var(--tt-muted)]'
            : urgency === 'danger'
                ? 'text-[var(--tt-danger)]'
                : urgency === 'warn'
                    ? 'text-[var(--tt-warm)]'
                    : 'text-[var(--tt-accent)]';


    const r = 15;
    const cx = 18;
    const cy = 18;
    const circ = 2 * Math.PI * r;
    const dashoffset = circ * (1 - ratio);

    const surface = 'border border-[var(--tt-line)] bg-[var(--tt-soft)]';

    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            aria-label={isOverdue ? 'Overdue deadline' : isRunning ? 'Pause timer' : isRestart ? 'Restart timer' : 'Start timer'}
            className={[
                'relative inline-grid shrink-0 place-items-center rounded-lg',
                'transition-colors',
                surface,
                disabled ? 'cursor-not-allowed opacity-60' : 'hover:bg-[var(--tt-hover)]',
                colorClass,
            ].join(' ')}
            style={{ width: sizePx, height: sizePx }}
        >
            <svg
                aria-hidden
                className="absolute inset-0"
                viewBox="0 0 36 36"
                width="100%"
                height="100%"
            >
                <circle
                    cx={cx}
                    cy={cy}
                    r={r}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={circ}
                    strokeDashoffset={dashoffset}
                    transform={`rotate(-90 ${cx} ${cy})`}
                />
            </svg>

            <span className="relative z-10">
                {isOverdue ? null : isRunning ? <PauseIcon size="sm" /> : isRestart ? <RestartIcon size="sm" /> : <PlayIcon size="sm" />}
      </span>
        </button>
    );
}
