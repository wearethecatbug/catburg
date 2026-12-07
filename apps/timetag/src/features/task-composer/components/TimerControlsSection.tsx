import React from 'react';
import { TimerControlToggle } from './TimerControlToggle';

type TimerMode = 'duration' | 'deadline' | 'pomodoro';

interface TimerControlsSectionProps {
    timerMode: TimerMode;
    autoEnabled: boolean;
    playEnabled: boolean;
    overdueEnabled: boolean;
    onAutoEnabledChange: (value: boolean) => void;
    onPlayEnabledChange: (value: boolean) => void;
    onOverdueEnabledChange: (value: boolean) => void;
}

export function TimerControlsSection({
    timerMode,
    autoEnabled,
    playEnabled,
    overdueEnabled,
    onAutoEnabledChange,
    onPlayEnabledChange,
    onOverdueEnabledChange,
}: TimerControlsSectionProps) {
    const usesWorkingTimer = timerMode !== 'deadline';

    return (
        <div className="pt-3 border-t border-gray-200">
            <label className="text-xs font-medium text-gray-700 mb-2 block">Timer Controls</label>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {usesWorkingTimer && (
                    <TimerControlToggle
                        checked={autoEnabled}
                        onChange={onAutoEnabledChange}
                        label="Auto Start"
                        description="Start timer immediately"
                        ariaLabel="Auto start timer when task is created"
                    />
                )}

                <TimerControlToggle
                    checked={playEnabled}
                    onChange={onPlayEnabledChange}
                    disabled={usesWorkingTimer && !autoEnabled}
                    label="Notifications"
                    description="Sound alerts for events"
                    ariaLabel="Sound alerts when timer events occur"
                />

                {/* Each new task starts from the selected Mode default; this
                    optional per-task override affects only this task. */}
                {timerMode !== 'pomodoro' && (
                    <TimerControlToggle
                        checked={overdueEnabled}
                        onChange={onOverdueEnabledChange}
                        label={timerMode === 'deadline' ? 'Show Overdue Time' : 'Continue Overtime'}
                        description={timerMode === 'deadline' ? 'Show time past the deadline' : 'Continue counting past zero'}
                        ariaLabel={timerMode === 'deadline' ? 'Show time past the deadline' : 'Continue counting past zero'}
                    />
                )}
            </div>
        </div>
    );
}

