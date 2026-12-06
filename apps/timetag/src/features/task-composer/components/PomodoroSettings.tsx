import React from 'react';
import { NumberInput } from './NumberInput';
import styles from '../AddTaskInput.module.css';

interface PomodoroSettingsProps {
    cycles: string;
    workMin: string;
    shortBreakMin: string;
    longBreakMin: string;
    onCyclesChange: (value: string) => void;
    onWorkMinChange: (value: string) => void;
    onShortBreakMinChange: (value: string) => void;
    onLongBreakMinChange: (value: string) => void;
}

export function PomodoroSettings({
    cycles,
    workMin,
    shortBreakMin,
    longBreakMin,
    onCyclesChange,
    onWorkMinChange,
    onShortBreakMinChange,
    onLongBreakMinChange,
}: PomodoroSettingsProps) {
    return (
        <fieldset className={styles.pomodoroConfig}>
            <legend>Pomodoro</legend>
            <NumberInput
                id="pomo-work"
                label="Work, min"
                value={workMin}
                onChange={onWorkMinChange}
                min={1}
                max={60}
                ariaLabel="Work duration in minutes"
            />
            <NumberInput
                id="pomo-short-break"
                label="Short break, min"
                value={shortBreakMin}
                onChange={onShortBreakMinChange}
                min={1}
                max={30}
                ariaLabel="Short break duration in minutes"
            />
            <NumberInput
                id="pomo-long-break"
                label="Long break, min"
                value={longBreakMin}
                onChange={onLongBreakMinChange}
                min={1}
                max={60}
                ariaLabel="Long break duration in minutes"
            />
            <NumberInput
                id="pomo-cycles"
                label="Work sessions"
                value={cycles}
                onChange={onCyclesChange}
                min={1}
                max={10}
                ariaLabel="Work sessions per timer"
            />
            <p>Phases continue automatically. Pause stops the current phase. Reset returns to Work 1.</p>
        </fieldset>
    );
}

