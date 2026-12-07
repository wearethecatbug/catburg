import React, { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDownIcon } from '@/shared';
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
    const [isExpanded, setIsExpanded] = useState(false);
    const summaryRef = useRef<HTMLButtonElement | null>(null);
    const isRevealingInvalidEditorRef = useRef(false);
    const editorId = 'task-pomodoro-settings';

    const collapseEditor = () => {
        setIsExpanded(false);
        requestAnimationFrame(() => summaryRef.current?.focus());
    };

    const handleEditorInvalid = () => {
        if (isExpanded || isRevealingInvalidEditorRef.current) return;

        isRevealingInvalidEditorRef.current = true;
        flushSync(() => setIsExpanded(true));
        requestAnimationFrame(() => {
            isRevealingInvalidEditorRef.current = false;
        });
    };

    return (
        <section className={styles.pomodoroSettings} aria-label="Pomodoro settings">
            <button
                ref={summaryRef}
                type="button"
                className={styles.pomodoroSummary}
                aria-expanded={isExpanded}
                aria-controls={editorId}
                onClick={() => setIsExpanded((current) => !current)}
            >
                <span>Pomodoro · {workMin} min work · {shortBreakMin} min break · {cycles} sessions</span>
                <ChevronDownIcon size="sm" aria-hidden />
            </button>

            <div id={editorId} hidden={!isExpanded}>
                <fieldset
                    className={styles.pomodoroConfig}
                    onInvalidCapture={handleEditorInvalid}
                    onKeyDown={(event) => {
                        if (event.key !== 'Escape') return;

                        event.preventDefault();
                        collapseEditor();
                    }}
                >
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
                    <p>Phase transitions follow Timer Mode settings. Pause stops the current phase. Reset returns to Work 1.</p>
                </fieldset>
            </div>
        </section>
    );
}

