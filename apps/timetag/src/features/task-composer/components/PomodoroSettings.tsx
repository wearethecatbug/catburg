import React, { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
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
    const { t } = useTranslation();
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
        <section className={styles.pomodoroSettings} aria-label={t('settingsText.mode.pomodoro')}>
            <button
                ref={summaryRef}
                type="button"
                className={styles.pomodoroSummary}
                aria-expanded={isExpanded}
                aria-controls={editorId}
                onClick={() => setIsExpanded((current) => !current)}
            >
                <span>{t('settingsText.mode.pomodoro')} · {workMin} {t('timerPresets.minutes').toLowerCase()} · {shortBreakMin} {t('settingsText.mode.shortBreakDuration').toLowerCase()} · {cycles} {t('settingsText.mode.workSessions').toLowerCase()}</span>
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
                    <legend>{t('settingsText.mode.pomodoro')}</legend>
                    <NumberInput
                        id="pomo-work"
                        label={t('settingsText.mode.focusDuration')}
                        value={workMin}
                        onChange={onWorkMinChange}
                        min={1}
                        max={60}
                        ariaLabel={t('settingsText.mode.focusDurationMinutes')}
                    />
                    <NumberInput
                        id="pomo-short-break"
                        label={t('settingsText.mode.shortBreakDuration')}
                        value={shortBreakMin}
                        onChange={onShortBreakMinChange}
                        min={1}
                        max={30}
                        ariaLabel={t('settingsText.mode.shortBreakDurationMinutes')}
                    />
                    <NumberInput
                        id="pomo-long-break"
                        label={t('settingsText.mode.longBreakDuration')}
                        value={longBreakMin}
                        onChange={onLongBreakMinChange}
                        min={1}
                        max={60}
                        ariaLabel={t('settingsText.mode.longBreakDurationMinutes')}
                    />
                    <NumberInput
                        id="pomo-cycles"
                        label={t('settingsText.mode.workSessions')}
                        value={cycles}
                        onChange={onCyclesChange}
                        min={1}
                        max={10}
                        ariaLabel={t('settingsText.mode.workSessionsPerTimer')}
                    />
                    <p>{t('settingsText.mode.pomodoroPhaseHint')}</p>
                </fieldset>
            </div>
        </section>
    );
}

