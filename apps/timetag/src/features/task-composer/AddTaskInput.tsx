'use client';

import React, { useEffect, useId, useState, forwardRef, useRef } from 'react';
import { useTasks } from '@/store';
import type { WorkspaceType, CreateTaskInput } from '@/domain/task.types';
import {
    PlusIcon,
    ClockIcon,
    ChevronDownIcon,
    HourglassIcon,
    CalendarIcon,
    PomodoroIcon,
} from '@/shared';
import { Dropdown, DetailsPanel, PomodoroSettings, type DropdownOption } from './components';
import { DurationPicker } from './components/DurationPicker';
import styles from './AddTaskInput.module.css';
import { parseLocalDateTime } from '@/domain/task.date';
import { DEFAULT_WORKSPACES, getWorkspaceLabel } from '@/domain/workspaces';
import type { TimerModePreferences } from '@/features/theme/useThemePreference';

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
}

const DEFAULT_DURATION_MIN = 25;

// Deadline presets: quick dates from now
const DEADLINE_PRESETS = [
    { id: '1d', label: '1 day', days: 1 },
    { id: '2d', label: '2 days', days: 2 },
    { id: '5d', label: '5 days', days: 5 },
    { id: '10d', label: '10 days', days: 10 },
];

function getDeadlinePresetLocalDateTime(preset: { days: number }) {
    const date = new Date();
    date.setDate(date.getDate() + preset.days);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}`;
}

type TimerMode = 'duration' | 'deadline' | 'pomodoro';
type DateField = 'deadline' | 'due';
type PomodoroDraftField = 'cycles' | 'workDurationMin' | 'shortBreakMin' | 'longBreakMin';

interface FormError {
    field: DateField;
    message: string;
}

export const AddTaskInput = forwardRef<HTMLInputElement, AddTaskInputProps>(function AddTaskInput(
    { defaultWorkspace, defaultDurationMin = DEFAULT_DURATION_MIN, autoStartNewTasks, timerModePreferences },
    ref,
) {
    const [value, setValue] = useState('');
    const [deadlinePresetId, setDeadlinePresetId] = useState(DEADLINE_PRESETS[0].id);
    const [showDetails, setShowDetails] = useState(false);
    const [durationOverrideSec, setDurationOverrideSec] = useState<number | null>(null);
    const [timerMode, setTimerMode] = useState<TimerMode>('duration');
    const [deadlineDate, setDeadlineDate] = useState('');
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

    const { addTask, state, workspaceEntries } = useTasks();
    const autoEnabled = autoStartOverride ?? autoStartNewTasks;
    const pomoCycles = pomodoroOverrides.cycles ?? String(timerModePreferences.pomodoro.cycles);
    const pomoWorkMin = pomodoroOverrides.workDurationMin ?? String(timerModePreferences.pomodoro.workDurationMin);
    const pomoShortBreakMin = pomodoroOverrides.shortBreakMin ?? String(timerModePreferences.pomodoro.shortBreakMin);
    const pomoLongBreakMin = pomodoroOverrides.longBreakMin ?? String(timerModePreferences.pomodoro.longBreakMin);
    const overdueEnabled = timerMode === 'deadline'
        ? deadlineOverdueOverride ?? timerModePreferences.deadlineAllowOverdue
        : durationOverdueOverride ?? timerModePreferences.durationAllowOverdue;
    const composerWorkspaces = [
        ...DEFAULT_WORKSPACES.map((entry) => ({ ...entry, label: getWorkspaceLabel(entry.id, workspaceEntries) })),
        ...workspaceEntries.filter((entry) => !DEFAULT_WORKSPACES.some((base) => base.id === entry.id)),
    ];
    const requestedWorkspace = workspace ?? (defaultWorkspace && defaultWorkspace !== 'all' ? defaultWorkspace : state.workspace === 'all' ? 'work' : state.workspace);
    const effectiveWorkspace = composerWorkspaces.some((entry) => entry.id === requestedWorkspace)
        ? requestedWorkspace
        : composerWorkspaces[0]?.id ?? 'work';
    const localInputRef = useRef<HTMLInputElement | null>(null);
    const dateInputRef = useRef<HTMLInputElement | null>(null);
    const formErrorId = useId();

    // Dropdown states
    const [presetOpen, setPresetOpen] = useState(false);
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

        dateInputRef.current?.focus();
    }, [formError]);

    const chosenDurationSec = durationOverrideSec ?? defaultDurationMin * 60;

    const showDateFieldError = (field: DateField, message: string) => {
        setShowDetails(true);
        setFormError({ field, message });
    };

    const clearDateFieldError = (field: DateField) => {
        setFormError((current) => current?.field === field ? null : current);
    };

    const handleTimerModeChange = (mode: TimerMode) => {
        setTimerMode(mode);
        setFormError(null);
    };

    const handleDetailsTimerModeChange = (mode: TimerMode) => {
        handleTimerModeChange(mode);
        if (mode === 'deadline' && !deadlineDate) {
            const preset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId) ?? DEADLINE_PRESETS[0];
            setDeadlineDate(getDeadlinePresetLocalDateTime(preset));
        }
    };

    const handleSubmit = (e?: React.FormEvent) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        const title = value.trim();
        if (!title) return;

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
        const targetAt = timerMode === 'deadline' ? parseLocalDateTime(deadlineDate) : undefined;
        const dueAt = timerMode === 'deadline' ? undefined : (dueDate ? parseLocalDateTime(dueDate) : undefined);
        if (timerMode === 'deadline' && !targetAt) {
            showDateFieldError('deadline', 'A valid deadline date and time is required.');
            return;
        }
        if (dueDate && timerMode !== 'deadline' && !dueAt) {
            showDateFieldError('due', 'Enter a valid due date and time.');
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
                autoStartBreakAfterFocus: timerModePreferences.pomodoro.autoStartBreakAfterFocus,
                autoStartFocusAfterBreak: timerModePreferences.pomodoro.autoStartFocusAfterBreak,
            };
        }

        addTask(taskData);

        // reset input, keep selected preset and mode
        setValue('');
        // reset duration input to the configured default value
        setDurationOverrideSec(null);
        // A deadline reset keeps its selected preset but starts the next task from a fresh local target.
        const selectedDeadlinePreset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId) ?? DEADLINE_PRESETS[0];
        setDeadlineDate(timerMode === 'deadline' ? getDeadlinePresetLocalDateTime(selectedDeadlinePreset) : '');
        setDueDate('');
        setWorkspace(undefined);
        
        // reset timer control toggles to default values
        setAutoStartOverride(undefined);
        setPlayEnabled(true);
        setDurationOverdueOverride(undefined);
        setDeadlineOverdueOverride(undefined);
        setPomodoroOverrides({});

        // focus input again
        try {
            localInputRef.current?.focus();
        } catch {}
    };

    // Handle mode selection
    const onModeSelect = (mode: TimerMode) => {
        handleTimerModeChange(mode);
        setModeOpen(false);

        if (mode === 'deadline') {
            const dlPreset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId) ?? DEADLINE_PRESETS[0];
            setDeadlineDate(getDeadlinePresetLocalDateTime(dlPreset));
        }

        requestAnimationFrame(() => localInputRef.current?.focus());
    };

    // Prepare dropdown options
    const modeOptions: DropdownOption[] = [
        { id: 'duration', label: 'Duration', icon: <HourglassIcon size="sm" /> },
        { id: 'pomodoro', label: 'Pomodoro', icon: <PomodoroIcon size="sm" /> },
        { id: 'deadline', label: 'Deadline', icon: <CalendarIcon size="sm" /> },
    ];

    const deadlinePresetOptions: DropdownOption[] = DEADLINE_PRESETS.map((p) => ({ id: p.id, label: p.label }));


    const modeLabel = timerMode === 'duration' ? 'Duration' : timerMode === 'deadline' ? 'Deadline' : 'Pomodoro';

    const currentDeadlinePreset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId);
    const currentDeadlinePresetLabel = currentDeadlinePreset?.label ?? 'Preset';
    const compactDeadlinePresetLabel = currentDeadlinePreset?.id ?? 'Preset';

    const handleDeadlinePresetSelect = (id: string) => {
        setDeadlinePresetId(id);
        const p = DEADLINE_PRESETS.find((x) => x.id === id);
        if (p) {
            setDeadlineDate(getDeadlinePresetLocalDateTime(p));
            clearDateFieldError('deadline');
        }
        requestAnimationFrame(() => localInputRef.current?.focus());
    };

    const handleOverdueChange = (enabled: boolean) => {
        if (timerMode === 'deadline') {
            setDeadlineOverdueOverride(enabled);
            return;
        }
        setDurationOverdueOverride(enabled);
    };

    const setPomodoroOverride = (field: PomodoroDraftField, value: string) => {
        setPomodoroOverrides((current) => ({ ...current, [field]: value }));
    };

    return (
        <form onSubmit={(e) => handleSubmit(e)} className={`${styles.composer} ${timerMode === 'pomodoro' ? styles.pomodoroMode : ''} space-y-2`}>
            <div className={styles.main}>
                {/* Title input */}
                <div className={styles.title}>
                    <label className="sr-only" htmlFor="task-title">
                        Task title
                    </label>
                    <input
                        id="task-title"
                        ref={setRef}
                        type="text"
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                        placeholder="Add something to your list..."
                        className="w-full rounded-lg border-0 !bg-transparent px-3 py-2.5 text-sm text-gray-700"
                        aria-label="Add a new task"
                    />
                </div>

                <div className={styles.actions}>
                    <div className={styles.settings}>
                        {/* Mode dropdown */}
                        <Dropdown
                            id="task-mode-btn"
                            label="Timer mode"
                            icon={null}
                            buttonContent={
                                <>
                                    <span className={styles.controlLabel}>{modeLabel}</span>
                                    <ChevronDownIcon size="sm" />
                                </>
                            }
                            options={modeOptions}
                            selectedId={timerMode}
                            isOpen={modeOpen}
                            onToggle={() => setModeOpen((s) => !s)}
                            onSelect={(id) => onModeSelect(id as TimerMode)}
                            onClose={() => setModeOpen(false)}
                            title="Timer mode"
                            ariaLabel="Timer mode options"
                        />

                        {timerMode === 'duration' && (
                            <div className={styles.duration}>
                                <DurationPicker valueSec={chosenDurationSec} onChange={setDurationOverrideSec} />
                            </div>
                        )}

                        {/* Deadline Preset Button - shows ONLY in deadline mode */}
                        {timerMode === 'deadline' && (
                            <Dropdown
                                id="task-deadline-preset-btn"
                                label={`Deadline preset: ${currentDeadlinePresetLabel}`}
                                icon={<ClockIcon size="sm" />}
                                buttonContent={
                                    <>
                                        <span className={`${styles.controlLabel} ${styles.presetFullLabel}`}>{currentDeadlinePresetLabel}</span>
                                        <span className={`${styles.controlLabel} ${styles.presetCompactLabel}`}>{compactDeadlinePresetLabel}</span>
                                        <ChevronDownIcon size="sm" />
                                    </>
                                }
                                options={deadlinePresetOptions}
                                selectedId={deadlinePresetId}
                                isOpen={presetOpen}
                                onToggle={() => setPresetOpen((s) => !s)}
                                onSelect={handleDeadlinePresetSelect}
                                onClose={() => setPresetOpen(false)}
                                title="Deadline preset"
                                ariaLabel="Deadline preset options"
                            />
                        )}

                    </div>

                    <div className={styles.trailingActions}>
                        {/* Calendar, workspace and optional-date controls */}
                        <div className={`${styles.calendar} flex-shrink-0`}>
                            <button
                                type="button"
                                onClick={() => setShowDetails((s) => !s)}
                                onKeyDown={(event) => {
                                    if (event.key !== 'Escape' || !showDetails) return;
                                    event.preventDefault();
                                    setShowDetails(false);
                                }}
                                className="timetag-composer-calendar-trigger flex items-center gap-1 px-3 py-2 text-sm border rounded-md bg-transparent text-gray-700"
                                aria-expanded={showDetails}
                                aria-controls="task-composer-details"
                                aria-label={showDetails ? 'Hide calendar, workspace, and optional date' : 'Show calendar, workspace, and optional date'}
                                title={showDetails ? 'Hide calendar controls' : 'Show calendar controls'}
                            >
                                <CalendarIcon size="sm" aria-hidden />
                                <span className="sr-only">Calendar</span>
                            </button>
                        </div>

                        {/* Add button */}
                        <div className={styles.add}>
                            <button
                                type="submit"
                                className="timetag-composer-add flex items-center gap-2 px-3 py-2 bg-blue-600 text-white text-sm font-medium rounded-md hover:bg-blue-700"
                                aria-label="Add task"
                                title="Add task"
                            >
                                <PlusIcon size="sm" />
                                <span className={styles.addLabel}>Add</span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {timerMode === 'pomodoro' && (
                <PomodoroSettings
                    cycles={pomoCycles}
                    workMin={pomoWorkMin}
                    shortBreakMin={pomoShortBreakMin}
                    longBreakMin={pomoLongBreakMin}
                    onCyclesChange={(value) => setPomodoroOverride('cycles', value)}
                    onWorkMinChange={(value) => setPomodoroOverride('workDurationMin', value)}
                    onShortBreakMinChange={(value) => setPomodoroOverride('shortBreakMin', value)}
                    onLongBreakMinChange={(value) => setPomodoroOverride('longBreakMin', value)}
                />
            )}

            {/* Details panel */}
            {showDetails && (
                <DetailsPanel
                    timerMode={timerMode}
                    deadlineDate={deadlineDate}
                    dueDate={dueDate}
                    workspace={effectiveWorkspace}
                    workspaces={composerWorkspaces}
                    autoEnabled={autoEnabled}
                    playEnabled={playEnabled}
                    overdueEnabled={overdueEnabled}
                    onTimerModeChange={handleDetailsTimerModeChange}
                    onDeadlineDateChange={(date) => {
                        setDeadlineDate(date);
                        clearDateFieldError('deadline');
                    }}
                    onDueDateChange={(date) => {
                        setDueDate(date);
                        clearDateFieldError('due');
                    }}
                    onWorkspaceChange={setWorkspace}
                    onAutoEnabledChange={setAutoStartOverride}
                    onPlayEnabledChange={setPlayEnabled}
                    onOverdueEnabledChange={handleOverdueChange}
                    dateInputRef={dateInputRef}
                    invalidField={formError?.field}
                    formErrorId={formErrorId}
                />
            )}
            {formError && <p id={formErrorId} className="text-sm text-red-600" role="alert">{formError.message}</p>}
        </form>
    );
});

