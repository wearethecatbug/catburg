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
import { Dropdown, DetailsPanel, type DropdownOption } from './components';
import styles from './AddTaskInput.module.css';
import { parseLocalDateTime } from '@/domain/task.date';
import { DEFAULT_WORKSPACES, getWorkspaceLabel } from '@/domain/workspaces';

/**
 * Composer keeps title, mode/preset, a compact calendar toggle, and submit
 * controls in the same form while the expanded panel owns optional date and
 * workspace fields.
 */

interface AddTaskInputProps {
    defaultWorkspace?: WorkspaceType;
    defaultDurationMin?: number;
}

const PRESETS = [
    { id: '5', label: '5m', durationSec: 5 * 60 },
    { id: '10', label: '10m', durationSec: 10 * 60 },
    { id: '15', label: '15m', durationSec: 15 * 60 },
    { id: '25', label: '25m', durationSec: 25 * 60 }, // default: 25m (pomodoro-friendly)
    { id: '30', label: '30m', durationSec: 30 * 60 },
    { id: '45', label: '45m', durationSec: 45 * 60 },
    { id: '60', label: '1h', durationSec: 60 * 60 },
];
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

// Pomodoro presets: cycles, work time, short break, long break
const POMODORO_PRESETS = [
    {
        id: 'classic',
        label: 'Classic (1×25m)',
        cycles: 1,
        workDurationMin: 25,
        shortBreakMin: 5,
        longBreakMin: 15,
    },
    {
        id: 'focus',
        label: 'Focus (2×25m)',
        cycles: 2,
        workDurationMin: 25,
        shortBreakMin: 5,
        longBreakMin: 15,
    },
    {
        id: 'extended',
        label: 'Extended (4×25m)',
        cycles: 4,
        workDurationMin: 25,
        shortBreakMin: 5,
        longBreakMin: 15,
    },
    {
        id: 'quick',
        label: 'Quick (3×15m)',
        cycles: 3,
        workDurationMin: 15,
        shortBreakMin: 3,
        longBreakMin: 10,
    },
];

type TimerMode = 'duration' | 'deadline' | 'pomodoro';
type DateField = 'deadline' | 'due';

interface FormError {
    field: DateField;
    message: string;
}

export const AddTaskInput = forwardRef<HTMLInputElement, AddTaskInputProps>(function AddTaskInput(
    { defaultWorkspace, defaultDurationMin = DEFAULT_DURATION_MIN },
    ref,
) {
    const [value, setValue] = useState('');
    const [pomodoroPresetId, setPomodoroPresetId] = useState(POMODORO_PRESETS[0].id);
    const [deadlinePresetId, setDeadlinePresetId] = useState(DEADLINE_PRESETS[0].id);
    const [showDetails, setShowDetails] = useState(false);
    const [durationOverride, setDurationOverride] = useState<number | null>(null);
    const [timerMode, setTimerMode] = useState<TimerMode>('duration');
    const [deadlineDate, setDeadlineDate] = useState('');
    const [dueDate, setDueDate] = useState('');
    const [workspace, setWorkspace] = useState<WorkspaceType | undefined>(undefined);
    const [formError, setFormError] = useState<FormError | null>(null);

    // Pomodoro-specific settings
    const [pomoCycles, setPomoCycles] = useState(4);
    const [pomoWorkMin, setPomoWorkMin] = useState(25);
    const [pomoShortBreakMin, setPomoShortBreakMin] = useState(5);
    const [pomoLongBreakMin, setPomoLongBreakMin] = useState(15);

    // Control toggles
    const [autoEnabled, setAutoEnabled] = useState(false);
    const [playEnabled, setPlayEnabled] = useState(true);
    const [autoResetEnabled, setAutoResetEnabled] = useState(false);
    const [overdueEnabled, setOverdueEnabled] = useState(false);

    const { addTask, state, workspaceEntries } = useTasks();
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

    const durationMin = durationOverride ?? defaultDurationMin;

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
        // For pomodoro mode: use edited work duration from details panel
        const durationSec =
            timerMode === 'deadline'
                ? undefined
                : timerMode === 'pomodoro'
                  ? Math.max(1, Math.floor(Number(pomoWorkMin))) * 60
                  : Math.max(1, Math.floor(Number(durationMin))) * 60;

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
            durationSec,
            targetAt: targetAt ?? undefined,
            dueAt: dueAt ?? undefined,
            timerControls: {
                autoStart: autoEnabled,
                autoPlay: playEnabled,
                autoReset: autoResetEnabled,
                allowOverdue: overdueEnabled,
            },
        };

        // Add pomodoro-specific settings if mode is pomodoro
        if (timerMode === 'pomodoro') {
            taskData.pomodoro = {
                cycles: Math.max(1, Math.floor(Number(pomoCycles))),
                workDurationMin: Math.max(1, Math.floor(Number(pomoWorkMin))),
                shortBreakMin: Math.max(1, Math.floor(Number(pomoShortBreakMin))),
                longBreakMin: Math.max(1, Math.floor(Number(pomoLongBreakMin))),
                autoStart: autoEnabled,
                autoPlay: playEnabled,
            };
        }

        addTask(taskData);

        // reset input, keep selected preset and mode
        setValue('');
        // reset duration input to preset value
        setDurationOverride(null);
        // A deadline reset keeps its selected preset but starts the next task from a fresh local target.
        const selectedDeadlinePreset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId) ?? DEADLINE_PRESETS[0];
        setDeadlineDate(timerMode === 'deadline' ? getDeadlinePresetLocalDateTime(selectedDeadlinePreset) : '');
        setDueDate('');
        setWorkspace(undefined);
        
        // reset timer control toggles to default values
        setAutoEnabled(false);
        setPlayEnabled(true);
        setAutoResetEnabled(false);
        setOverdueEnabled(false);

        // focus input again
        try {
            localInputRef.current?.focus();
        } catch {}
    };

    // when preset changes — update durationMin
    const onPresetSelect = (id: string) => {
        const p = PRESETS.find((x) => x.id === id);
        if (p) setDurationOverride(p.durationSec / 60);
        setPresetOpen(false);
        // keep focus on input for quick typing
        requestAnimationFrame(() => localInputRef.current?.focus());
    };

    // Handle mode selection
    const onModeSelect = (mode: TimerMode) => {
        handleTimerModeChange(mode);
        setModeOpen(false);

        // Apply presets based on mode
        if (mode === 'pomodoro') {
            const pomPreset = POMODORO_PRESETS.find((p) => p.id === pomodoroPresetId) ?? POMODORO_PRESETS[0];
            setPomoCycles(pomPreset.cycles);
            setPomoWorkMin(pomPreset.workDurationMin);
            setPomoShortBreakMin(pomPreset.shortBreakMin);
            setPomoLongBreakMin(pomPreset.longBreakMin);
        } else if (mode === 'deadline') {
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

    const presetOptions: DropdownOption[] = PRESETS.map((p) => ({ id: p.id, label: p.label }));
    const pomodoroPresetOptions: DropdownOption[] = POMODORO_PRESETS.map((p) => ({ id: p.id, label: p.label }));
    const deadlinePresetOptions: DropdownOption[] = DEADLINE_PRESETS.map((p) => ({ id: p.id, label: p.label }));


    const modeLabel = timerMode === 'duration' ? 'Duration' : timerMode === 'deadline' ? 'Deadline' : 'Pomodoro';

    // Prepare current preset label and options based on mode
    const currentPomodoroPreset = POMODORO_PRESETS.find((p) => p.id === pomodoroPresetId);
    const currentDurationPreset = PRESETS.find((p) => p.durationSec === durationMin * 60);
    const currentDeadlinePreset = DEADLINE_PRESETS.find((p) => p.id === deadlinePresetId);
    const currentPresetLabel = timerMode === 'pomodoro'
        ? currentPomodoroPreset?.label ?? 'Preset'
        : currentDurationPreset?.label ?? 'Preset';
    const compactPresetLabel = timerMode === 'pomodoro'
        ? currentPomodoroPreset ? `${currentPomodoroPreset.cycles}×${currentPomodoroPreset.workDurationMin}m` : 'Preset'
        : currentPresetLabel;
    const currentDeadlinePresetLabel = currentDeadlinePreset?.label ?? 'Preset';
    const compactDeadlinePresetLabel = currentDeadlinePreset?.id ?? 'Preset';

    const currentPresetOptions = timerMode === 'pomodoro' ? pomodoroPresetOptions : presetOptions;
    const currentPresetId = timerMode === 'pomodoro' ? pomodoroPresetId : currentDurationPreset?.id ?? PRESETS[3].id;

    // Handlers for preset selection
    const handlePresetSelect = (id: string) => {
        if (timerMode === 'pomodoro') {
            const p = POMODORO_PRESETS.find((x) => x.id === id);
            if (p) {
                setPomodoroPresetId(id);
                setPomoCycles(p.cycles);
                setPomoWorkMin(p.workDurationMin);
                setPomoShortBreakMin(p.shortBreakMin);
                setPomoLongBreakMin(p.longBreakMin);
            }
        } else {
            onPresetSelect(id);
        }
    };

    const handleDeadlinePresetSelect = (id: string) => {
        setDeadlinePresetId(id);
        const p = DEADLINE_PRESETS.find((x) => x.id === id);
        if (p) {
            setDeadlineDate(getDeadlinePresetLocalDateTime(p));
            clearDateFieldError('deadline');
        }
        requestAnimationFrame(() => localInputRef.current?.focus());
    };

    // Handle Auto Reset toggle - disable Allow Overdue when enabled
    const handleAutoResetChange = (enabled: boolean) => {
        setAutoResetEnabled(enabled);
        // If enabling Auto Reset, disable Allow Overdue
        if (enabled && overdueEnabled) {
            setOverdueEnabled(false);
        }
    };

    // Handle Allow Overdue toggle - disable Auto Reset when enabled
    const handleOverdueChange = (enabled: boolean) => {
        setOverdueEnabled(enabled);
        // If enabling Allow Overdue, disable Auto Reset
        if (enabled && autoResetEnabled) {
            setAutoResetEnabled(false);
        }
    };

    return (
        <form onSubmit={(e) => handleSubmit(e)} className={`${styles.composer} space-y-2`}>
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
                        placeholder="Add a new task..."
                        className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-700"
                        aria-label="Add a new task"
                    />
                </div>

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

                {/* Preset dropdown - HIDDEN for deadline mode */}
                {timerMode !== 'deadline' && (
                    <Dropdown
                        id="task-preset-btn"
                        label={`${timerMode === 'pomodoro' ? 'Pomodoro preset' : 'Preset duration'}: ${currentPresetLabel}`}
                        icon={<ClockIcon size="sm" />}
                        buttonContent={
                            <>
                                <span className={`${styles.controlLabel} ${styles.presetFullLabel}`}>{currentPresetLabel}</span>
                                <span className={`${styles.controlLabel} ${styles.presetCompactLabel}`}>{compactPresetLabel}</span>
                                <ChevronDownIcon size="sm" />
                            </>
                        }
                        options={currentPresetOptions}
                        selectedId={currentPresetId}
                        isOpen={presetOpen}
                        onToggle={() => setPresetOpen((s) => !s)}
                        onSelect={handlePresetSelect}
                        onClose={() => setPresetOpen(false)}
                        title={timerMode === 'pomodoro' ? 'Pomodoro preset' : 'Preset duration'}
                    />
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

                {/* Calendar, workspace and optional-date controls */}
                <div className="flex-shrink-0">
                    <button
                        type="button"
                        onClick={() => setShowDetails((s) => !s)}
                        onKeyDown={(event) => {
                            if (event.key !== 'Escape' || !showDetails) return;
                            event.preventDefault();
                            setShowDetails(false);
                        }}
                        className="timetag-composer-calendar-trigger flex items-center gap-1 px-3 py-2 text-sm border border-gray-300 rounded-md bg-white text-gray-700 hover:bg-gray-50"
                        aria-expanded={showDetails}
                        aria-controls="task-composer-details"
                        aria-label={showDetails ? 'Hide calendar, workspace, and optional date' : 'Show calendar, workspace, and optional date'}
                        title={showDetails ? 'Hide calendar controls' : 'Show calendar controls'}
                    >
                        <CalendarIcon size="sm" aria-hidden />
                        <span className="sr-only">Calendar</span>
                    </button>
                </div>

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

            {/* Details panel */}
            {showDetails && (
                <DetailsPanel
                    timerMode={timerMode}
                    durationMin={durationMin}
                    deadlineDate={deadlineDate}
                    dueDate={dueDate}
                    workspace={effectiveWorkspace}
                    workspaces={composerWorkspaces}
                    pomoCycles={pomoCycles}
                    pomoWorkMin={pomoWorkMin}
                    pomoShortBreakMin={pomoShortBreakMin}
                    pomoLongBreakMin={pomoLongBreakMin}
                    autoEnabled={autoEnabled}
                    playEnabled={playEnabled}
                    autoResetEnabled={autoResetEnabled}
                    overdueEnabled={overdueEnabled}
                    presetLabel={currentDurationPreset?.label}
                    onTimerModeChange={handleDetailsTimerModeChange}
                    onDurationMinChange={setDurationOverride}
                    onDeadlineDateChange={(date) => {
                        setDeadlineDate(date);
                        clearDateFieldError('deadline');
                    }}
                    onDueDateChange={(date) => {
                        setDueDate(date);
                        clearDateFieldError('due');
                    }}
                    onWorkspaceChange={setWorkspace}
                    onPomoCyclesChange={setPomoCycles}
                    onPomoWorkMinChange={setPomoWorkMin}
                    onPomoShortBreakMinChange={setPomoShortBreakMin}
                    onPomoLongBreakMinChange={setPomoLongBreakMin}
                    onAutoEnabledChange={setAutoEnabled}
                    onPlayEnabledChange={setPlayEnabled}
                    onAutoResetEnabledChange={handleAutoResetChange}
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

