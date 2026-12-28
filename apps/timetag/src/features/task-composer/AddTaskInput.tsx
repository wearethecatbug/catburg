'use client';

import React, { useCallback, useEffect, useId, useState, forwardRef, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useTasks } from '@/store';
import type { WorkspaceType, CreateTaskInput } from '@/domain/task.types';
import { MAX_STRING_LENGTH } from '@/domain/sync-contract/index.cjs';
import {
    PlusIcon,
    ChevronDownIcon,
    SlidersIcon,
} from '@/shared';
import { Dropdown, DeadlinePresetPicker, DetailsPanel, PomodoroPresetPicker, type DropdownOption } from './components';
import { DurationPicker } from './components/DurationPicker';
import { Tooltip } from '@/shared/ui';
import styles from './AddTaskInput.module.css';
import { parseLocalDateTime } from '@/domain/task.date';
import { DEFAULT_WORKSPACES, getWorkspaceLabel, localizeBuiltInWorkspaceLabel } from '@/domain/workspaces';
import type { TimerModePreferences } from '@/features/theme/useThemePreference';
import { useRegionalPreferences } from '@/features/settings/useRegionalPreferences';
import { DEADLINE_PRESETS, formatDeadlineLocalDateTime, getVisibleDeadlinePresets, getVisibleDurationPresets, getVisiblePomodoroPresets, POMODORO_PRESETS, type DeadlinePresetId, type TimerPresetSettings } from '@/domain/timer.presets';
import { customDurationPresetLabel, durationPresetLabel } from '@/features/language/presetLabels';

/**
 * Composer keeps title, mode/preset, a compact calendar toggle, and submit
 * controls in the same form while the expanded panel owns optional date and
 * workspace fields.
 */

interface AddTaskInputProps {
    defaultWorkspace?: WorkspaceType;
    defaultDurationMin?: number;
    autoStartNewTasks: boolean;
    timerModePreferences: TimerModePreferences;
    timerPresetSettings: TimerPresetSettings;
    /** The planner owns reminder persistence. Composer only hosts its inline form. */
    renderReminderEditor?: (modeSelector: React.ReactNode) => React.ReactNode;
    reminderEditorOpen?: boolean;
    onReminderModeChange?: (active: boolean, titleDraft: string) => boolean | void;
}

const DEFAULT_DURATION_MIN = 30;

type TimerMode = 'duration' | 'deadline' | 'pomodoro' | 'reminder';
type DateField = 'title' | 'deadline' | 'due';
type PomodoroDraftField = 'cycles' | 'workDurationMin' | 'shortBreakMin' | 'longBreakMin';
type DeadlineDraft = { kind: 'untouched' } | { kind: 'explicit'; presetId?: DeadlinePresetId };

function ComposerModeIcon({ mode }: { mode: TimerMode }) {
    return (
        <svg className={styles.modeGlyph} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {mode === 'duration' && <path d="M6 3.5h12M6 20.5h12M7 3.5v3.3c0 1.9 1.7 3.2 5 5.2-3.3 2-5 3.3-5 5.2v3.3M17 3.5v3.3c0 1.9-1.7 3.2-5 5.2 3.3 2 5 3.3 5 5.2v3.3" />}
            {mode === 'pomodoro' && <>
                <path d="M8.2 6.4C5 7 3 9.6 3 13c0 4.5 3.8 8 9 8s9-3.5 9-8c0-3.4-2-6-5.2-6.6M12 2.5v4M7.8 4.5 12 6.7l4.2-2.2M8.3 9.3 12 6.7l3.7 2.6" />
                <path d="M6.8 12.1c-.65 1.9.1 3.9 1.6 4.9" />
            </>}
            {mode === 'deadline' && <>
                <rect x="3.5" y="5" width="17" height="16" rx="2" />
                <path d="M7.5 3v4M16.5 3v4M3.5 10h17M8 14h2M14 14h2M8 17.5h2" />
            </>}
            {mode === 'reminder' && <path d="M5 17c1.1-1.4 1.5-3.2 1.5-5.2V10a5.5 5.5 0 0 1 11 0v1.8c0 2 .4 3.8 1.5 5.2ZM9.5 20a2.8 2.8 0 0 0 5 0M12 2.5v2" />}
        </svg>
    );
}

interface TimerDraftContext {
    defaultDurationMin: number;
    timerModePreferences: TimerModePreferences;
    timerPresetSettings: TimerPresetSettings;
}

interface FormError {
    field: DateField;
    message: string;
}

export const AddTaskInput = forwardRef<HTMLInputElement, AddTaskInputProps>(function AddTaskInput(
    { defaultWorkspace, defaultDurationMin = DEFAULT_DURATION_MIN, autoStartNewTasks, timerModePreferences, timerPresetSettings, renderReminderEditor, reminderEditorOpen = false, onReminderModeChange },
    ref,
) {
    const { t } = useTranslation();
    const [value, setValue] = useState('');
    const [timerDraftContext, setTimerDraftContext] = useState<TimerDraftContext | null>(null);
    const [deadlinePresetId, setDeadlinePresetId] = useState(timerPresetSettings.deadline.defaultId);
    const [showDetails, setShowDetails] = useState(false);
    const [durationOverrideSec, setDurationOverrideSec] = useState<number | null>(null);
    const [timerMode, setTimerMode] = useState<TimerMode>('duration');
    const [isOpeningReminder, setIsOpeningReminder] = useState(false);
    const previousTaskModeRef = useRef<Exclude<TimerMode, 'reminder'>>('duration');
    const restoreTaskFocusAfterReminderRef = useRef(false);
    const [deadlineDate, setDeadlineDate] = useState('');
    const [deadlineDraft, setDeadlineDraft] = useState<DeadlineDraft>({ kind: 'untouched' });
    const [dueDate, setDueDate] = useState('');
    const [workspace, setWorkspace] = useState<WorkspaceType | undefined>(undefined);
    const [formError, setFormError] = useState<FormError | null>(null);

    // Pomodoro-specific settings
    const [pomodoroOverrides, setPomodoroOverrides] = useState<Partial<Record<PomodoroDraftField, string>>>({});

    // Control toggles
    const [autoStartOverride, setAutoStartOverride] = useState<boolean | undefined>(undefined);
    const [playEnabled, setPlayEnabled] = useState(true);
    const [durationOverdueOverride, setDurationOverdueOverride] = useState<boolean | undefined>(undefined);
    const [deadlineOverdueOverride, setDeadlineOverdueOverride] = useState<boolean | undefined>(undefined);
    const defaultModeResolvedRef = useRef(false);
    const draftInteractionRef = useRef(false);

    const { addTask, state, workspaceEntries } = useTasks();
    const { newTaskDefaultMode, ready: regionalPreferencesReady } = useRegionalPreferences();
    const markDraftInteraction = useCallback(() => {
        draftInteractionRef.current = true;
    }, []);
    const preserveTimerDraftContext = useCallback(() => {
        // Settings publish immutable replacements, so a first-interaction reference is stable for this draft.
        setTimerDraftContext((current) => current ?? {
            defaultDurationMin,
            timerModePreferences,
            timerPresetSettings,
        });
    }, [defaultDurationMin, timerModePreferences, timerPresetSettings]);
    const draftDefaultDurationMin = timerDraftContext?.defaultDurationMin ?? defaultDurationMin;
    const draftTimerModePreferences = timerDraftContext?.timerModePreferences ?? timerModePreferences;
    const draftTimerPresetSettings = timerDraftContext?.timerPresetSettings ?? timerPresetSettings;
    const autoEnabled = autoStartOverride ?? autoStartNewTasks;
    const pomoCycles = pomodoroOverrides.cycles ?? String(draftTimerModePreferences.pomodoro.cycles);
    const pomoWorkMin = pomodoroOverrides.workDurationMin ?? String(draftTimerModePreferences.pomodoro.workDurationMin);
    const pomoShortBreakMin = pomodoroOverrides.shortBreakMin ?? String(draftTimerModePreferences.pomodoro.shortBreakMin);
    const pomoLongBreakMin = pomodoroOverrides.longBreakMin ?? String(draftTimerModePreferences.pomodoro.longBreakMin);
    const overdueEnabled = timerMode === 'deadline'
        ? deadlineOverdueOverride ?? draftTimerModePreferences.deadlineAllowOverdue
        : durationOverdueOverride ?? draftTimerModePreferences.durationAllowOverdue;
    const composerWorkspaces = [
        ...DEFAULT_WORKSPACES.map((entry) => {
            const label = getWorkspaceLabel(entry.id, workspaceEntries);
            return { ...entry, label: localizeBuiltInWorkspaceLabel(entry.id, label, { work: t('workspace.defaultWork'), home: t('workspace.defaultHome') }) };
        }),
        ...workspaceEntries.filter((entry) => !DEFAULT_WORKSPACES.some((base) => base.id === entry.id)),
    ];
    const requestedWorkspace = workspace ?? (defaultWorkspace && defaultWorkspace !== 'all' ? defaultWorkspace : state.workspace === 'all' ? 'work' : state.workspace);
    const effectiveWorkspace = composerWorkspaces.some((entry) => entry.id === requestedWorkspace)
        ? requestedWorkspace
        : composerWorkspaces[0]?.id ?? 'work';
    const effectiveWorkspaceLabel = getWorkspaceLabel(effectiveWorkspace, workspaceEntries);
    const compactDestination = state.workspace === 'all' || (workspace !== undefined && effectiveWorkspace !== state.workspace)
        ? localizeBuiltInWorkspaceLabel(effectiveWorkspace, effectiveWorkspaceLabel, { work: t('workspace.defaultWork'), home: t('workspace.defaultHome') })
        : null;
    const showsAutoStartHint = autoEnabled && timerMode !== 'deadline';
    const addBehavior = timerMode === 'deadline'
        ? { description: t('composer.addStartsDeadline'), label: t('common.add') }
        : showsAutoStartHint
            ? { description: t('composer.addStartsImmediately'), label: t('composer.addAndStart') }
            : { description: t('composer.addWithoutStarting'), label: t('common.add') };
    const localInputRef = useRef<HTMLInputElement | null>(null);
    const dateInputRef = useRef<HTMLButtonElement | null>(null);
    const deadlinePickerRef = useRef<HTMLButtonElement | null>(null);
    const modeTriggerRef = useRef<HTMLButtonElement | null>(null);
    const [durationTrigger, setDurationTrigger] = useState<HTMLButtonElement | null>(null);
    const optionsTriggerRef = useRef<HTMLButtonElement | null>(null);
    const addTriggerRef = useRef<HTMLButtonElement | null>(null);
    const [durationOpen, setDurationOpen] = useState(false);
    const formErrorId = useId();
    const destinationId = useId();
    const addBehaviorId = useId();

    useEffect(() => {
        if (timerMode !== 'reminder') {
            if (isOpeningReminder) setIsOpeningReminder(false);
            return;
        }
        if (reminderEditorOpen) {
            if (isOpeningReminder) setIsOpeningReminder(false);
            return;
        }
        if (!isOpeningReminder) {
            restoreTaskFocusAfterReminderRef.current = true;
            setTimerMode(previousTaskModeRef.current);
        }
    }, [isOpeningReminder, reminderEditorOpen, timerMode]);

    useEffect(() => {
        if (!restoreTaskFocusAfterReminderRef.current || timerMode === 'reminder') return;
        restoreTaskFocusAfterReminderRef.current = false;
        // The task controls remount only after the reminder form has closed.
        // Wait for that committed layout before putting focus back into the
        // title field, preserving the user's draft and prior timer mode.
        requestAnimationFrame(() => localInputRef.current?.focus({ preventScroll: true }));
    }, [timerMode]);

    useEffect(() => {
        if (timerMode !== 'duration') setDurationOpen(false);
    }, [timerMode]);

    useEffect(() => {
        if (!regionalPreferencesReady || defaultModeResolvedRef.current) return;
        defaultModeResolvedRef.current = true;
        // A delayed browser preference must never replace a draft the user
        // already started on the deterministic first render.
        if (!draftInteractionRef.current) setTimerMode(newTaskDefaultMode);
    }, [newTaskDefaultMode, regionalPreferencesReady]);

    // Dropdown states
    const [modeOpen, setModeOpen] = useState(false);

    // setRef supports both function and object refs
    const setRef = (el: HTMLInputElement | null) => {
        localInputRef.current = el;
        if (!ref) return;
        if (typeof ref === 'function') {
            ref(el);
        } else {
            (ref as React.MutableRefObject<HTMLInputElement | null>).current = el;
        }
    };

    useEffect(() => {
        if (!formError) return;

        if (formError.field === 'title') {
            localInputRef.current?.focus();
            return;
        }
        (formError.field === 'deadline' ? deadlinePickerRef.current : dateInputRef.current)?.focus();
    }, [formError]);

    const chosenDurationSec = durationOverrideSec ?? draftDefaultDurationMin * 60;
    const visibleDurationPresets = getVisibleDurationPresets(draftTimerPresetSettings, draftDefaultDurationMin).map((preset) => ({
        minutes: preset.minutes,
        label: 'id' in preset
            ? customDurationPresetLabel(t, preset)
            : durationPresetLabel(t, preset.minutes),
    }));
    const visiblePomodoroPresets = getVisiblePomodoroPresets(draftTimerPresetSettings);
    const visibleDeadlinePresets = getVisibleDeadlinePresets(draftTimerPresetSettings);
    const selectedPomodoroPreset = POMODORO_PRESETS.find((preset) => preset.cycles === Number(pomoCycles) && preset.workDurationMin === Number(pomoWorkMin) && preset.shortBreakMin === Number(pomoShortBreakMin) && preset.longBreakMin === Number(pomoLongBreakMin));

    const getDefaultDeadlinePreset = useCallback(() => (
        DEADLINE_PRESETS.find((preset) => preset.id === draftTimerPresetSettings.deadline.defaultId) ?? DEADLINE_PRESETS[0]
    ), [draftTimerPresetSettings.deadline.defaultId]);

    const seedDeadlineDraft = useCallback(() => {
        const preset = getDefaultDeadlinePreset();
        setDeadlinePresetId(preset.id);
        setDeadlineDate(formatDeadlineLocalDateTime(preset.days));
    }, [getDefaultDeadlinePreset]);

    useEffect(() => {
        if (timerMode !== 'deadline' || deadlineDraft.kind !== 'untouched') return;
        seedDeadlineDraft();
    }, [timerMode, deadlineDraft.kind, seedDeadlineDraft]);

    const showDateFieldError = (field: DateField, message: string) => {
        setShowDetails(true);
        setFormError({ field, message });
    };

    const clearDateFieldError = (field: DateField) => {
        setFormError((current) => current?.field === field ? null : current);
    };

    const handleTimerModeChange = (mode: Exclude<TimerMode, 'reminder'>) => {
        markDraftInteraction();
        preserveTimerDraftContext();
        setTimerMode(mode);
        setFormError(null);
    };

    const handleSubmit = (e?: React.FormEvent) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (timerMode === 'reminder') return;
        const title = value.trim();
        if (!title) {
            setFormError({ field: 'title', message: t('composer.titleRequired') });
            return;
        }
        if (title.length > MAX_STRING_LENGTH) {
            setFormError({ field: 'title', message: t('composer.titleTooLong', { max: MAX_STRING_LENGTH }) });
            return;
        }

        // For deadline mode: use targetAt (ISO date string), no durationSec
        // For duration mode: use durationMin
        // Pomodoro starts from its configured work phase.
        const taskDurationSec =
            timerMode === 'deadline'
                ? undefined
                : timerMode === 'pomodoro'
                  ? Math.floor(Number(pomoWorkMin)) * 60
                  : chosenDurationSec;

        // Convert local datetime-local to UTC ISO string for correct server parsing
        const seededDeadlineDate = deadlineDraft.kind === 'untouched' && !deadlineDate
            ? formatDeadlineLocalDateTime(getDefaultDeadlinePreset().days)
            : deadlineDate;
        const targetAt = timerMode === 'deadline' ? parseLocalDateTime(seededDeadlineDate) : undefined;
        const dueAt = timerMode === 'deadline' ? undefined : (dueDate ? parseLocalDateTime(dueDate) : undefined);
        if (timerMode === 'deadline' && (!targetAt || new Date(targetAt).getTime() <= Date.now())) {
            showDateFieldError('deadline', t('composer.validDeadlineRequired'));
            return;
        }
        if (dueDate && timerMode !== 'deadline' && !dueAt) {
            showDateFieldError('due', t('composer.validDueRequired'));
            return;
        }
        setFormError(null);

        const taskData: CreateTaskInput = {
            title,
            workspace: effectiveWorkspace,
            timerMode,
            durationSec: taskDurationSec,
            targetAt: targetAt ?? undefined,
            dueAt: dueAt ?? undefined,
            timerControls: {
                autoStart: autoEnabled,
                autoPlay: playEnabled,
                // New tasks never use the retired automatic reset behavior.
                // Existing persisted records retain their explicit setting.
                autoReset: false,
                allowOverdue: overdueEnabled,
            },
        };

        // Store the inline Pomodoro settings with the created task.
        if (timerMode === 'pomodoro') {
            taskData.pomodoro = {
                cycles: Math.floor(Number(pomoCycles)),
                workDurationMin: Math.floor(Number(pomoWorkMin)),
                shortBreakMin: Math.floor(Number(pomoShortBreakMin)),
                longBreakMin: Math.floor(Number(pomoLongBreakMin)),
                autoStart: autoEnabled,
                autoPlay: playEnabled,
                autoStartBreakAfterFocus: draftTimerModePreferences.pomodoro.autoStartBreakAfterFocus,
                autoStartFocusAfterBreak: draftTimerModePreferences.pomodoro.autoStartFocusAfterBreak,
            };
        }

        addTask(taskData);

        const nextDeadlinePreset = DEADLINE_PRESETS.find((preset) => preset.id === timerPresetSettings.deadline.defaultId) ?? DEADLINE_PRESETS[0];

        // Reset the next draft from current settings rather than this draft's snapshot.
        setValue('');
        setDurationOverrideSec(null);
        setDeadlinePresetId(nextDeadlinePreset.id);
        setDeadlineDate(timerMode === 'deadline' ? formatDeadlineLocalDateTime(nextDeadlinePreset.days) : '');
        setDeadlineDraft({ kind: 'untouched' });
        setDueDate('');
        setWorkspace(undefined);
        
        // reset timer control toggles to default values
        setAutoStartOverride(undefined);
        setPlayEnabled(true);
        setDurationOverdueOverride(undefined);
        setDeadlineOverdueOverride(undefined);
        setPomodoroOverrides({});
        setTimerDraftContext(null);

        // focus input again
        try {
            localInputRef.current?.focus();
        } catch {}
    };

    // Handle mode selection
    const onModeSelect = (mode: TimerMode) => {
        markDraftInteraction();
        if (mode === 'reminder') {
            const opened = onReminderModeChange?.(true, value);
            if (opened === false) {
                setModeOpen(false);
                return;
            }
            if (timerMode !== 'reminder') previousTaskModeRef.current = timerMode;
            setTimerMode(mode);
            setIsOpeningReminder(true);
            setShowDetails(false);
            setFormError(null);
        } else {
            if (timerMode === 'reminder') onReminderModeChange?.(false, value);
            handleTimerModeChange(mode);
        }
        setModeOpen(false);

        if (mode !== 'reminder') requestAnimationFrame(() => localInputRef.current?.focus());
    };

    // Prepare dropdown options
    const modeOptions: DropdownOption[] = [
        { id: 'duration', label: t('settingsText.mode.duration'), icon: <ComposerModeIcon mode="duration" /> },
        { id: 'pomodoro', label: t('settingsText.mode.pomodoro'), icon: <ComposerModeIcon mode="pomodoro" /> },
        { id: 'deadline', label: t('settingsText.mode.deadline'), icon: <ComposerModeIcon mode="deadline" /> },
        { id: 'reminder', label: t('composer.reminderMode'), icon: <ComposerModeIcon mode="reminder" /> },
    ];

    const modeLabel = timerMode === 'duration' ? t('settingsText.mode.duration') : timerMode === 'deadline' ? t('settingsText.mode.deadline') : timerMode === 'pomodoro' ? t('settingsText.mode.pomodoro') : t('composer.reminderMode');
    const modeSelector = <Dropdown
        id="task-mode-btn"
        label={t('composer.timerMode')}
        icon={<ComposerModeIcon mode={timerMode} />}
        buttonContent={<><span className={styles.controlLabel}>{modeLabel}</span><ChevronDownIcon size="sm" aria-hidden /></>}
        options={modeOptions}
        selectedId={timerMode}
        isOpen={modeOpen}
        onToggle={() => setModeOpen((isOpen) => {
            if (!isOpen) markDraftInteraction();
            return !isOpen;
        })}
        onSelect={(id) => onModeSelect(id as TimerMode)}
        onClose={() => setModeOpen(false)}
        ariaLabel={t('composer.timerModeOptions')}
        triggerRef={modeTriggerRef}
        triggerDescribedBy={modeOpen ? undefined : 'task-mode-tooltip'}
    />;
    const modeTooltip = <Tooltip anchorRef={modeTriggerRef} id="task-mode-tooltip" placement="bottom" disabled={modeOpen}>
        {t('composer.timerMode')}
    </Tooltip>;

    const currentDeadlinePreset = DEADLINE_PRESETS.find((preset) => preset.id === deadlinePresetId);
    const currentDeadlinePresetLabel = deadlineDraft.kind === 'explicit' && !deadlineDraft.presetId
        ? deadlineDate || 'Custom'
        : currentDeadlinePreset?.label ?? 'Preset';
    const handleDeadlinePresetSelect = (preset: typeof DEADLINE_PRESETS[number]) => {
        markDraftInteraction();
        preserveTimerDraftContext();
        setDeadlinePresetId(preset.id);
        setDeadlineDate(formatDeadlineLocalDateTime(preset.days));
        setDeadlineDraft({ kind: 'explicit', presetId: preset.id });
        clearDateFieldError('deadline');
        requestAnimationFrame(() => localInputRef.current?.focus());
    };

    const handleOverdueChange = (enabled: boolean) => {
        markDraftInteraction();
        preserveTimerDraftContext();
        if (timerMode === 'deadline') {
            setDeadlineOverdueOverride(enabled);
            return;
        }
        setDurationOverdueOverride(enabled);
    };
    const closeDetails = useCallback(() => {
        setShowDetails(false);
        requestAnimationFrame(() => optionsTriggerRef.current?.focus({ preventScroll: true }));
    }, []);

    // A reminder owns its own native form.  The ordinary composer remains a
    // form so existing Enter-to-add task behavior is retained.
    const ComposerRoot = timerMode === 'reminder' ? 'div' : 'form';

    return (
        <ComposerRoot {...(timerMode === 'reminder' ? {} : { onSubmit: handleSubmit })} className={`${styles.composer} ${timerMode === 'pomodoro' ? styles.pomodoroMode : ''} ${timerMode === 'reminder' ? styles.reminderMode : ''}`}>
            <div className={`${styles.main}${formError?.field === 'title' ? ` ${styles.hasTitleHint}` : ''}`}>
                {/* Title input */}
                {timerMode !== 'reminder' && <div className={styles.title}>
                    <label className={styles.titleIcon} htmlFor="task-title">
                        <span className="sr-only">{t('composer.taskTitle')}</span>
                        <PlusIcon size="sm" aria-hidden />
                    </label>
                    <input
                        id="task-title"
                        ref={setRef}
                        type="text"
                        value={value}
                        onChange={(e) => {
                            markDraftInteraction();
                            const nextValue = e.target.value;
                            if (nextValue) preserveTimerDraftContext();
                            setValue(nextValue);
                            if (nextValue.trim()) clearDateFieldError('title');
                        }}
                        placeholder={t('composer.addTaskPlaceholder')}
                        className="w-full rounded-lg border-0 !bg-transparent px-3 py-2.5 text-sm text-gray-700"
                        aria-label={t('composer.addTask')}
                        aria-invalid={formError?.field === 'title'}
                        aria-describedby={[formError?.field === 'title' ? formErrorId : undefined, compactDestination ? destinationId : undefined].filter(Boolean).join(' ') || undefined}
                    />
                    {compactDestination && <span id={destinationId} className={styles.workspaceDestination} title={t('composer.destination', { workspace: compactDestination })}>
                        {t('composer.destination', { workspace: compactDestination })}
                    </span>}
                </div>}
                {formError?.field === 'title' && <p id={formErrorId} className={styles.titleHint} role="alert">
                    <span className={styles.titleHintMarker} aria-hidden="true">!</span>
                    {formError.message}
                </p>}

                <div className={styles.actions}>
                    <div className={styles.compactActions}>
                    <div className={styles.settings}>
                        <div className={styles.modeControl}>
                        {timerMode !== 'reminder' && <>
                            {modeSelector}
                            {modeTooltip}
                        </>}
                        </div>

                        <div className={styles.modeValue}>
                        {timerMode === 'duration' && (
                            <div className={styles.duration}>
                                <DurationPicker valueSec={chosenDurationSec} presets={visibleDurationPresets} onTriggerChange={setDurationTrigger} triggerDescribedBy={durationOpen ? undefined : 'task-duration-tooltip'} onOpenChange={(isOpen) => {
                                    if (isOpen) markDraftInteraction();
                                    setDurationOpen(isOpen);
                                }} onChange={(value) => {
                                    markDraftInteraction();
                                    preserveTimerDraftContext();
                                    setDurationOverrideSec(value);
                                }} />
                                <Tooltip anchor={durationTrigger} id="task-duration-tooltip" placement="bottom" disabled={durationOpen}>
                                    {t('durationPicker.duration')}
                                </Tooltip>
                            </div>
                        )}

                        {timerMode === 'pomodoro' && <PomodoroPresetPicker
                            presets={visiblePomodoroPresets}
                            selectedPresetId={selectedPomodoroPreset?.id}
                            value={{ cycles: Number(pomoCycles), workDurationMin: Number(pomoWorkMin), shortBreakMin: Number(pomoShortBreakMin), longBreakMin: Number(pomoLongBreakMin) }}
                            onPresetSelect={(preset) => {
                                markDraftInteraction();
                                preserveTimerDraftContext();
                                setPomodoroOverrides({ cycles: String(preset.cycles), workDurationMin: String(preset.workDurationMin), shortBreakMin: String(preset.shortBreakMin), longBreakMin: String(preset.longBreakMin) });
                            }}
                            onCustomApply={(draft) => {
                                markDraftInteraction();
                                preserveTimerDraftContext();
                                setPomodoroOverrides({ cycles: String(draft.cycles), workDurationMin: String(draft.workDurationMin), shortBreakMin: String(draft.shortBreakMin), longBreakMin: String(draft.longBreakMin) });
                            }}
                        />}

                        {timerMode === 'deadline' && (
                            <DeadlinePresetPicker
                                value={deadlineDate}
                                presetId={deadlinePresetId}
                                presetLabel={currentDeadlinePresetLabel}
                                customSelected={deadlineDraft.kind === 'explicit' && !deadlineDraft.presetId}
                                presets={visibleDeadlinePresets}
                                invalid={formError?.field === 'deadline'}
                                describedBy={formError?.field === 'deadline' ? formErrorId : undefined}
                                triggerRef={deadlinePickerRef}
                                onPresetSelect={handleDeadlinePresetSelect}
                                onCustomChange={(date) => { markDraftInteraction(); preserveTimerDraftContext(); setDeadlineDate(date); setDeadlineDraft({ kind: 'explicit' }); clearDateFieldError('deadline'); }}
                            />
                        )}
                        </div>
                    </div>

                    {timerMode !== 'reminder' && <div className={`${styles.options} flex-shrink-0`}>
                            <button
                                ref={optionsTriggerRef}
                                type="button"
                                onClick={() => {
                                    markDraftInteraction();
                                    preserveTimerDraftContext();
                                    if (showDetails) closeDetails();
                                    else setShowDetails(true);
                                }}
                                onKeyDown={(event) => {
                                    if (event.key !== 'Escape' || !showDetails) return;
                                    event.preventDefault();
                                    closeDetails();
                                }}
                                className="timetag-composer-options-trigger flex items-center gap-1 px-3 py-2 text-sm border rounded-md bg-transparent text-gray-700"
                                aria-expanded={showDetails}
                                aria-controls="task-composer-details"
                                aria-label={showDetails ? t('composer.hideOptions') : t('composer.showOptions')}
                                aria-describedby={showDetails ? undefined : 'task-options-tooltip'}
                            >
                                <SlidersIcon size="sm" aria-hidden />
                                <span>{t('composer.options')}</span>
                            </button>
                            <Tooltip anchorRef={optionsTriggerRef} id="task-options-tooltip" placement="bottom" disabled={showDetails}>
                                {t('composer.showOptions')}
                            </Tooltip>
                    </div>}
                    </div>

                    {timerMode !== 'reminder' && <div className={styles.add}>
                            <button
                                type="submit"
                                ref={addTriggerRef}
                                className={`timetag-composer-add ${styles.addButton}`}
                                aria-describedby={`task-add-tooltip ${addBehaviorId}`}
                            >
                                {addBehavior.label}
                            </button>
                            {/* Describe the configured result without replacing the visible action name. */}
                            <span id={addBehaviorId} className="sr-only">{addBehavior.description}</span>
                            <Tooltip anchorRef={addTriggerRef} id="task-add-tooltip" placement="bottom">
                                {t('composer.addTask')}
                            </Tooltip>
                    </div>}
                </div>
            </div>

            {timerMode === 'reminder' && renderReminderEditor?.(<>{modeSelector}{modeTooltip}</>)}

            {/* Details panel */}
            {showDetails && (
                <DetailsPanel
                    timerMode={timerMode === 'reminder' ? 'duration' : timerMode}
                    dueDate={dueDate}
                    deadlineDate={deadlineDate}
                    workspace={effectiveWorkspace}
                    workspaces={composerWorkspaces}
                    autoEnabled={autoEnabled}
                    playEnabled={playEnabled}
                    overdueEnabled={overdueEnabled}
                    onClose={closeDetails}
                    onDueDateChange={(date) => {
                        markDraftInteraction();
                        preserveTimerDraftContext();
                        setDueDate(date);
                        clearDateFieldError('due');
                    }}
                    onDeadlineDateChange={(date) => {
                        markDraftInteraction();
                        preserveTimerDraftContext();
                        setDeadlineDate(date);
                        setDeadlineDraft({ kind: 'explicit' });
                        clearDateFieldError('deadline');
                    }}
                    onWorkspaceChange={(value) => {
                        markDraftInteraction();
                        preserveTimerDraftContext();
                        setWorkspace(value);
                    }}
                    onAutoEnabledChange={(value) => {
                        markDraftInteraction();
                        preserveTimerDraftContext();
                        setAutoStartOverride(value);
                    }}
                    onPlayEnabledChange={(value) => {
                        markDraftInteraction();
                        preserveTimerDraftContext();
                        setPlayEnabled(value);
                    }}
                    onOverdueEnabledChange={handleOverdueChange}
                    dateInputRef={dateInputRef}
                    invalidField={formError?.field === 'title' ? undefined : formError?.field}
                    formErrorId={formErrorId}
                />
            )}
            {formError && formError.field !== 'title' && <p id={formErrorId} className="text-sm text-red-600" role="alert">{formError.message}</p>}
        </ComposerRoot>
    );
});

