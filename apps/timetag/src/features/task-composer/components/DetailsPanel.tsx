import React from 'react';
import { ModeSelector } from './ModeSelector';
import { TimerControlsSection } from './TimerControlsSection';
import type { WorkspaceType } from '@/domain/task.types';
import type { WorkspaceEntry } from '@/domain/workspaces';

type TimerMode = 'duration' | 'deadline' | 'pomodoro';
type DateField = 'deadline' | 'due';

interface DetailsPanelProps {
    timerMode: TimerMode;
    deadlineDate: string;
    dueDate: string;
    workspace: WorkspaceType;
    workspaces: readonly WorkspaceEntry[];
    autoEnabled: boolean;
    playEnabled: boolean;
    autoResetEnabled: boolean;
    overdueEnabled: boolean;
    onTimerModeChange: (mode: TimerMode) => void;
    onDeadlineDateChange: (value: string) => void;
    onDueDateChange: (value: string) => void;
    onWorkspaceChange: (value: WorkspaceType) => void;
    onAutoEnabledChange: (value: boolean) => void;
    onPlayEnabledChange: (value: boolean) => void;
    onAutoResetEnabledChange: (value: boolean) => void;
    onOverdueEnabledChange: (value: boolean) => void;
    dateInputRef: React.RefObject<HTMLInputElement | null>;
    invalidField?: DateField;
    formErrorId: string;
}

export function DetailsPanel({
    timerMode,
    deadlineDate,
    dueDate,
    workspace,
    workspaces,
    autoEnabled,
    playEnabled,
    autoResetEnabled,
    overdueEnabled,
    onTimerModeChange,
    onDeadlineDateChange,
    onDueDateChange,
    onWorkspaceChange,
    onAutoEnabledChange,
    onPlayEnabledChange,
    onAutoResetEnabledChange,
    onOverdueEnabledChange,
    dateInputRef,
    invalidField,
    formErrorId,
}: DetailsPanelProps) {
    const deadlineInvalid = invalidField === 'deadline';
    const dueInvalid = invalidField === 'due';

    return (
        <div id="task-composer-details" className="p-3 border border-gray-100 rounded-md bg-gray-50 space-y-3">
            {/* Mode */}
            <ModeSelector timerMode={timerMode} onChange={onTimerModeChange} />

            {/* Deadline settings */}
            {timerMode === 'deadline' ? (
                /* Deadline Settings - only datetime picker */
                <div className="flex flex-col">
                    <label htmlFor="deadline-picker" className="text-xs font-medium text-gray-700 mb-1">
                        Deadline
                    </label>
                    <input
                        id="deadline-picker"
                        ref={dateInputRef}
                        type="datetime-local"
                        step={1}
                        value={deadlineDate}
                        onChange={(e) => onDeadlineDateChange(e.target.value)}
                        className="py-2 px-3 border border-gray-300 rounded text-sm text-gray-700"
                        aria-label="Deadline date and time"
                        aria-invalid={deadlineInvalid}
                        aria-describedby={deadlineInvalid ? formErrorId : undefined}
                    />
                    <div className="text-xs text-gray-500 mt-1">Set specific date and time for this task</div>
                </div>
            ) : null}

            {timerMode !== 'deadline' && (
                <label className="flex flex-col text-xs font-medium text-gray-700">
                    Due date (optional)
                    <input ref={dateInputRef} type="datetime-local" step={1} value={dueDate} onChange={(event) => onDueDateChange(event.target.value)} className="mt-1 py-2 px-3 border border-gray-300 rounded text-sm text-gray-700" aria-label="Due date and time" aria-invalid={dueInvalid} aria-describedby={dueInvalid ? formErrorId : undefined} />
                </label>
            )}
            <label className="flex flex-col text-xs font-medium text-gray-700">
                Workspace
                <select value={workspace} onChange={(event) => onWorkspaceChange(event.target.value)} className="mt-1 py-2 px-3 border border-gray-300 rounded text-sm text-gray-700" aria-label="Workspace">
                    {workspaces.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                </select>
            </label>

            {/* Timer Controls */}
            <TimerControlsSection
                timerMode={timerMode}
                autoEnabled={autoEnabled}
                playEnabled={playEnabled}
                autoResetEnabled={autoResetEnabled}
                overdueEnabled={overdueEnabled}
                onAutoEnabledChange={onAutoEnabledChange}
                onPlayEnabledChange={onPlayEnabledChange}
                onAutoResetEnabledChange={onAutoResetEnabledChange}
                onOverdueEnabledChange={onOverdueEnabledChange}
            />
        </div>
    );
}

