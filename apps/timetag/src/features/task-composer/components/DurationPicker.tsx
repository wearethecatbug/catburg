'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CheckIcon, ChevronDownIcon, CloseIcon, TimerIcon } from '@/shared';
import { IconBase } from '@/shared/icons';
import { Dropdown } from '@/shared/ui/Dropdown';
import { resolvePlannerPortalHost } from '@/shared/ui/useMenuPlacement';
import { DURATION_PRESETS } from '@/domain/timer.presets';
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
    triggerRef?: RefObject<HTMLButtonElement | null>;
    onTriggerChange?: (node: HTMLButtonElement | null) => void;
    triggerDescribedBy?: string;
    onOpenChange?: (open: boolean) => void;
}

const PRESETS = [
    { label: '5 min', valueSec: 5 * 60 },
    { label: '15 min', valueSec: 15 * 60 },
    { label: '30 min', valueSec: 30 * 60 },
    { label: '1 hour', valueSec: 60 * 60 },
    { label: '1 day', valueSec: 24 * 60 * 60 },
    { label: '5 days', valueSec: 5 * 24 * 60 * 60 },
];
const builtInDurationMinutes = new Set(DURATION_PRESETS.map((preset) => preset.minutes));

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

export function DurationPicker({
    valueSec,
    onChange,
    presets: suppliedPresets,
    triggerRef: externalTriggerRef,
    onTriggerChange,
    triggerDescribedBy,
    onOpenChange,
}: DurationPickerProps) {
    const { t } = useTranslation();
    const [isOpen, setIsOpen] = useState(false);
    const [isCompact, setIsCompact] = useState(false);
    const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
    const [view, setView] = useState<'presets' | 'custom'>('presets');
    const [draft, setDraft] = useState<DurationDraft>(() => toDraft(valueSec));
    const [error, setError] = useState('');
    const errorId = useId();
    const triggerLabelRef = useRef<HTMLSpanElement | null>(null);
    const durationTriggerRef = useRef<HTMLButtonElement | null>(null);
    const customActionRef = useRef<HTMLButtonElement | null>(null);
    const compactDialogRef = useRef<HTMLDialogElement | null>(null);
    const inputRefs = {
        days: useRef<HTMLInputElement | null>(null),
        hours: useRef<HTMLInputElement | null>(null),
        minutes: useRef<HTMLInputElement | null>(null),
    };
    const selectedValueSec = Math.round(Math.max(0, valueSec));
    const localizedDuration = (seconds: number, compact = false) => {
        const value = Math.max(0, seconds);
        const days = Math.floor(value / 86_400);
        const hours = Math.floor((value % 86_400) / 3_600);
        const minutes = Math.round(((((value % 3_600) / 60) + Number.EPSILON) * 10)) / 10;
        const parts: string[] = [];
        if (days) parts.push(t('durationPicker.stockDay', { count: days }));
        if (hours) parts.push(t('durationPicker.stockHour', { count: hours }));
        if (minutes || parts.length === 0) parts.push(t('durationPicker.stockMinutes', { count: minutes }));
        return compact && parts.length > 2 ? `${parts[0]} ${parts[1]}` : parts.join(' ');
    };
    const label = localizedDuration(valueSec);
    const compactLabel = localizedDuration(valueSec, true);
    const resolvedPresets = (suppliedPresets?.map((preset) => ({ label: preset.label, valueSec: Math.round(preset.minutes * 60), isBuiltIn: builtInDurationMinutes.has(preset.minutes) })) ?? PRESETS.map((preset) => ({ ...preset, isBuiltIn: true }))).map((preset) => ({
        ...preset,
        label: preset.isBuiltIn ? localizedDuration(preset.valueSec) : preset.label,
    }));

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

    const setDurationTriggerRef = useCallback((node: HTMLButtonElement | null) => {
        durationTriggerRef.current = node;
        if (externalTriggerRef) externalTriggerRef.current = node;
        onTriggerChange?.(node);
    }, [externalTriggerRef, onTriggerChange]);
    const restoreTriggerFocus = () => requestAnimationFrame(() => durationTriggerRef.current?.focus());
    const open = () => {
        setDraft(toDraft(valueSec));
        setError('');
        setView('presets');
        setIsOpen(true);
        onOpenChange?.(true);
    };
    const close = (restoreFocus = false) => {
        setIsOpen(false);
        onOpenChange?.(false);
        if (restoreFocus) restoreTriggerFocus();
    };
    const apply = (nextValueSec: number) => {
        onChange(Math.round(nextValueSec));
        close(true);
    };
    const applyCustom = () => {
        const invalidField = invalidDraftField(draft);
        const nextValueSec = parseDraft(draft);
        if (nextValueSec === null || invalidField) {
            setError(t('durationPicker.invalidDurationDraft'));
            requestAnimationFrame(() => inputRefs[invalidField ?? 'minutes'].current?.focus());
            return;
        }
        apply(nextValueSec);
    };
    const updateDraft = (key: keyof DurationDraft, nextValue: string) => {
        setDraft((current) => ({ ...current, [key]: nextValue }));
        setError('');
    };
    const showCustom = () => {
        setView('custom');
        requestAnimationFrame(() => inputRefs.days.current?.focus());
    };
    const showPresets = () => {
        setView('presets');
        setError('');
        requestAnimationFrame(() => customActionRef.current?.focus());
    };
    const managePresets = () => {
        close(false);
        requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('timetag:open-settings', {
            detail: { section: 'timer', tab: 'presets', presetMode: 'duration', returnFocusTo: durationTriggerRef.current },
        })));
    };

    const triggerContent = (
        <>
            <TimerIcon size="sm" aria-hidden />
            <span ref={triggerLabelRef} className="sr-only">{t('durationPicker.chooseDuration', { label })}</span>
            <span className={styles.fullLabel} aria-hidden>{label}</span>
            <span className={styles.compactLabel} aria-hidden>{compactLabel}</span>
            <ChevronDownIcon size="xs" aria-hidden />
        </>
    );
    const panel = (
        <section className={styles.content} aria-labelledby="duration-picker-heading" onKeyDown={(event) => {
            if (event.key === 'Escape' && view === 'custom') {
                event.preventDefault();
                event.stopPropagation();
                showPresets();
            }
        }} onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('[data-dropdown-close]')) close(true);
        }}>
            <header className={styles.header}>
                <div className={styles.heading}>
                    {view === 'custom' && <button type="button" className={styles.back} onClick={showPresets} aria-label={t('durationPicker.backToPresets')}>←</button>}
                    <h2 id="duration-picker-heading">{view === 'custom' ? t('durationPicker.customDuration') : t('durationPicker.duration')}</h2>
                </div>
                <button type="button" data-dropdown-close className={styles.close} aria-label={t('durationPicker.closeDurationPicker')}>
                    <CloseIcon size="sm" aria-hidden />
                </button>
            </header>

            {view === 'presets' ? <>
            <section className={styles.section} aria-label={t('durationPicker.durationPresets')}>
                <div className={styles.presets}>
                    {resolvedPresets.map((preset) => (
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
            </section>
            <div className={styles.more}>
                <button ref={customActionRef} type="button" className={styles.customLink} aria-expanded={false} onClick={showCustom}>
                    {t('durationPicker.customDurationAction')}
                    <IconBase size="sm" className={styles.presetActionIcon} aria-hidden>
                        <path d="m9 18 6-6-6-6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </IconBase>
                </button>
                <button type="button" className={styles.managePresets} onClick={managePresets}>
                    {t('durationPicker.manageDurationPresets')}
                    <IconBase size="sm" className={styles.presetActionIcon} aria-hidden>
                        <path d="M5 19 19 5m-7 0h7v7" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </IconBase>
                </button>
            </div>
            </> : <section className={styles.custom} aria-describedby="duration-custom-hint">
                <p id="duration-custom-hint" className={styles.hint}>{t('durationPicker.customDurationHint')}</p>
                <div className={styles.fields} onKeyDown={(event) => {
                    if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    applyCustom();
                }}>
                    <label>
                        {t('durationPicker.days')}
                        <input ref={inputRefs.days} type="number" inputMode="numeric" min="0" max="365" step="1" value={draft.days} onChange={(event) => updateDraft('days', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'days')} aria-describedby={error ? errorId : undefined} />
                    </label>
                    <label>
                        {t('durationPicker.hours')}
                        <input ref={inputRefs.hours} type="number" inputMode="numeric" min="0" max="23" step="1" value={draft.hours} onChange={(event) => updateDraft('hours', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'hours')} aria-describedby={error ? errorId : undefined} />
                    </label>
                    <label>
                        {t('durationPicker.minutes')}
                        <input ref={inputRefs.minutes} type="number" inputMode="decimal" min="0" max="59.9" step="0.1" value={draft.minutes} onChange={(event) => updateDraft('minutes', event.target.value)} aria-invalid={Boolean(error && invalidDraftField(draft) === 'minutes')} aria-describedby={error ? errorId : undefined} />
                    </label>
                </div>
                {error && <p id={errorId} className={styles.error} role="alert">{error}</p>}
                <button type="button" className={styles.apply} onClick={applyCustom}>{t('durationPicker.applyDuration')}</button>
            </section>}
        </section>
    );

    if (isCompact) {
        return (
            <>
                <button ref={setDurationTriggerRef} type="button" className={styles.compactTrigger} onClick={() => isOpen ? close() : open()} aria-expanded={isOpen} aria-haspopup="dialog" aria-describedby={triggerDescribedBy}>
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
            dialogLabel={t('durationPicker.duration')}
            isOpen={isOpen}
            onOpen={open}
            onClose={close}
            triggerRef={setDurationTriggerRef}
            triggerDescribedBy={triggerDescribedBy}
            trigger={triggerContent}
        >
            {panel}
        </Dropdown>
    );
}
