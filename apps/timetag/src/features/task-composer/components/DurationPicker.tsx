'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, CloseIcon, TimerIcon } from '@/shared';
import { Dropdown } from '@/shared/ui/Dropdown';
import { resolvePlannerPortalHost } from '@/shared/ui/useMenuPlacement';
import styles from './DurationPicker.module.css';

interface DurationDraft {
    days: string;
    hours: string;
    minutes: string;
}

interface DurationPickerProps {
    valueSec: number;
    onChange: (valueSec: number) => void;
    presets?: readonly { label: string; minutes: number }[];
}

const PRESETS = [
    { label: '5 min', valueSec: 5 * 60 },
    { label: '15 min', valueSec: 15 * 60 },
    { label: '30 min', valueSec: 30 * 60 },
    { label: '1 hour', valueSec: 60 * 60 },
    { label: '1 day', valueSec: 24 * 60 * 60 },
    { label: '5 days', valueSec: 5 * 24 * 60 * 60 },
];

function toDraft(valueSec: number): DurationDraft {
    const wholeSeconds = Math.round(Math.max(0, valueSec));
    const days = Math.floor(wholeSeconds / 86_400);
    const hours = Math.floor((wholeSeconds % 86_400) / 3_600);
    const minutes = Math.round((((wholeSeconds % 3_600) / 60) + Number.EPSILON) * 10) / 10;

    return {
        days: String(days),
        hours: String(hours),
        minutes: String(minutes),
    };
}

export function formatDuration(valueSec: number, compact = false): string {
    const value = Math.max(0, valueSec);
    const days = Math.floor(value / 86_400);
    const hours = Math.floor((value % 86_400) / 3_600);
    const minutes = Math.round(((((value % 3_600) / 60) + Number.EPSILON) * 10)) / 10;
    const parts: string[] = [];

    if (days) parts.push(compact ? `${days}d` : `${days} day${days === 1 ? '' : 's'}`);
    if (hours) parts.push(compact ? `${hours}h` : `${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes || parts.length === 0) parts.push(compact ? `${minutes}m` : `${minutes} min`);

    return compact && parts.length > 2 ? `${parts[0]} ${parts[1]}` : parts.join(' ');
}

function invalidDraftField(draft: DurationDraft): keyof DurationDraft | null {
    const days = Number(draft.days || 0);
    const hours = Number(draft.hours || 0);
    const minutes = Number(draft.minutes || 0);

    if (!Number.isInteger(days) || days < 0 || days > 365) return 'days';
    if (!Number.isInteger(hours) || hours < 0 || hours > 23) return 'hours';
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 59.9 || Math.abs(minutes * 10 - Math.round(minutes * 10)) > 1e-8) return 'minutes';
    if ((days * 86_400) + (hours * 3_600) + (minutes * 60) <= 0) return 'minutes';
    return null;
}

function parseDraft(draft: DurationDraft): number | null {
    if (invalidDraftField(draft)) return null;
    const days = Number(draft.days || 0);
    const hours = Number(draft.hours || 0);
    const minutes = Number(draft.minutes || 0);
    const seconds = Math.round((days * 86_400) + (hours * 3_600) + (minutes * 60));
    return seconds;
}

export function DurationPicker({ valueSec, onChange, presets: suppliedPresets }: DurationPickerProps) {
    const [isOpen, setIsOpen] = useState(false);
    const [isCompact, setIsCompact] = useState(false);
    const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
    const [draft, setDraft] = useState<DurationDraft>(() => toDraft(valueSec));
    const [error, setError] = useState('');
    const errorId = useId();
    const triggerLabelRef = useRef<HTMLSpanElement | null>(null);
    const compactDialogRef = useRef<HTMLDialogElement | null>(null);
    const inputRefs = {
        days: useRef<HTMLInputElement | null>(null),
        hours: useRef<HTMLInputElement | null>(null),
        minutes: useRef<HTMLInputElement | null>(null),
    };
    const label = formatDuration(valueSec);
    const compactLabel = formatDuration(valueSec, true);
    const selectedValueSec = Math.round(Math.max(0, valueSec));
    const resolvedPresets = suppliedPresets?.map((preset) => ({ label: preset.label, valueSec: Math.round(preset.minutes * 60) })) ?? PRESETS;
    const minutePresets = resolvedPresets.filter((preset) => preset.valueSec < 3600);
    const longPresets = resolvedPresets.filter((preset) => preset.valueSec >= 3600);

    useEffect(() => {
        const media = window.matchMedia('(max-width: 520px)');
        const update = () => setIsCompact(media.matches);
        update();
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);

    useEffect(() => {
        setPortalRoot(resolvePlannerPortalHost(triggerLabelRef.current));
    }, [isCompact]);

    useLayoutEffect(() => {
        const dialog = compactDialogRef.current;
        if (!isCompact || !isOpen || !dialog || dialog.open) return;
        dialog.showModal();
    }, [isCompact, isOpen, portalRoot]);

    const restoreTriggerFocus = () => requestAnimationFrame(() => triggerLabelRef.current?.closest('button')?.focus());
    const open = () => {
        setDraft(toDraft(valueSec));
        setError('');
        setIsOpen(true);
    };
    const close = (restoreFocus = false) => {
        setIsOpen(false);
        if (restoreFocus) restoreTriggerFocus();
    };
    const apply = (nextValueSec: number) => {
        onChange(nextValueSec);
        close(true);
    };
    const applyCustom = () => {
        const invalidField = invalidDraftField(draft);
        const nextValueSec = parseDraft(draft);
        if (nextValueSec === null || invalidField) {
            setError('Use 0–365 days, 0–23 hours, 0–59.9 minutes, and a nonzero total.');
            requestAnimationFrame(() => inputRefs[invalidField ?? 'minutes'].current?.focus());
            return;
        }
        apply(nextValueSec);
    };
    const updateDraft = (key: keyof DurationDraft, nextValue: string) => {
        setDraft((current) => ({ ...current, [key]: nextValue }));
        setError('');
    };

    const triggerContent = (
        <>
            <TimerIcon size="sm" aria-hidden />
            <span ref={triggerLabelRef} className="sr-only">Choose duration: {label}</span>
            <span className={styles.fullLabel} aria-hidden>{label}</span>
            <span className={styles.compactLabel} aria-hidden>{compactLabel}</span>
            <ChevronDownIcon size="xs" aria-hidden />
        </>
    );
    const panel = (
        <section className={styles.content} aria-labelledby="duration-picker-heading" onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('[data-dropdown-close]')) close(true);
        }}>
            <header className={styles.header}>
                <h2 id="duration-picker-heading">Duration</h2>
                <button type="button" data-dropdown-close className={styles.close} aria-label="Close duration picker">
                    <CloseIcon size="sm" aria-hidden />
                </button>
            </header>

            {minutePresets.length > 0 && <section className={styles.section} aria-labelledby="duration-minutes-heading">
                <h3 id="duration-minutes-heading">Minutes</h3>
                <div className={styles.presets}>
                    {minutePresets.map((preset) => (
                        <button
                            key={preset.valueSec}
                            type="button"
                            className={selectedValueSec === preset.valueSec ? styles.selected : undefined}
                            aria-pressed={selectedValueSec === preset.valueSec}
                            onClick={() => apply(preset.valueSec)}
                        >
                            {preset.label}{selectedValueSec === preset.valueSec && <CheckIcon size="xs" aria-hidden />}
                        </button>
                    ))}
                </div>
            </section>}

            {longPresets.length > 0 && <section className={styles.section} aria-labelledby="duration-hours-heading">
                <h3 id="duration-hours-heading">Hours &amp; days</h3>
                <div className={styles.presets}>
                    {longPresets.map((preset) => (
                        <button
                            key={preset.valueSec}
                            type="button"
                            className={selectedValueSec === preset.valueSec ? styles.selected : undefined}
                            aria-pressed={selectedValueSec === preset.valueSec}
                            onClick={() => apply(preset.valueSec)}
                        >
                            {preset.label}{selectedValueSec === preset.valueSec && <CheckIcon size="xs" aria-hidden />}
                        </button>
                    ))}
                </div>
            </section>}

            <section className={styles.custom} aria-labelledby="duration-custom-heading">
                <h3 id="duration-custom-heading">Custom duration</h3>
                <div className={styles.fields} onKeyDown={(event) => {
                    if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    applyCustom();
                }}>
                    <label>
                        Days
                        <input ref={inputRefs.days} type="number" inputMode="numeric" min="0" max="365" step="1" value={draft.days} onChange={(event) => updateDraft('days', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'days')} aria-describedby={error ? errorId : undefined} />
                    </label>
                    <label>
                        Hours
                        <input ref={inputRefs.hours} type="number" inputMode="numeric" min="0" max="23" step="1" value={draft.hours} onChange={(event) => updateDraft('hours', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'hours')} aria-describedby={error ? errorId : undefined} />
                    </label>
                    <label>
                        Minutes
                        <input ref={inputRefs.minutes} type="number" inputMode="decimal" min="0" max="59.9" step="0.1" value={draft.minutes} onChange={(event) => updateDraft('minutes', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'minutes')} aria-describedby={error ? errorId : undefined} />
                    </label>
                </div>
                {error && <p id={errorId} className={styles.error} role="alert">{error}</p>}
                <button type="button" className={styles.apply} onClick={applyCustom}>Apply duration</button>
            </section>
        </section>
    );

    if (isCompact) {
        return (
            <>
                <button type="button" className={styles.compactTrigger} onClick={() => isOpen ? close() : open()} aria-expanded={isOpen} aria-haspopup="dialog">
                    {triggerContent}
                </button>
                {isOpen && portalRoot && createPortal(
                    <dialog
                        ref={compactDialogRef}
                        className={styles.compactDialog}
                        aria-labelledby="duration-picker-heading"
                        onCancel={(event) => {
                            event.preventDefault();
                            close(true);
                        }}
                        onKeyDown={(event) => {
                            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                            event.preventDefault();
                            event.stopPropagation();
                            close(true);
                        }}
                        onClick={(event) => {
                            if (event.target === event.currentTarget) close(true);
                        }}
                    >
                        <span className={styles.grip} aria-hidden />
                        {panel}
                    </dialog>,
                    portalRoot,
                )}
            </>
        );
    }

    return (
        <Dropdown
            className={styles.dropdown}
            menuClassName={styles.dialog}
            align="left"
            closeOnSelect={false}
            dialogLabel="Duration"
            isOpen={isOpen}
            onOpen={open}
            onClose={close}
            trigger={triggerContent}
        >
            {panel}
        </Dropdown>
    );
}
