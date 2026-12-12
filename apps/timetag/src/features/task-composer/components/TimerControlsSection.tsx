import React from 'react';
import { useTranslation } from 'react-i18next';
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
    const { t } = useTranslation();
    return (
        <div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                {timerMode !== 'deadline' && <TimerControlToggle
                    checked={autoEnabled}
                    onChange={onAutoEnabledChange}
                    label={t('composer.autoStart')}
                    description=""
                    ariaLabel={t('composer.autoStart')}
                />}
                <TimerControlToggle
                    checked={playEnabled}
                    onChange={onPlayEnabledChange}
                    label={t('composer.alertWhenTimeUp')}
                    description=""
                    ariaLabel={t('composer.alertWhenTimeUp')}
                />

                {/* Each new task starts from the selected Mode default; this
                    optional per-task override affects only this task. */}
                {timerMode !== 'pomodoro' && (
                    <TimerControlToggle
                        checked={overdueEnabled}
                        onChange={onOverdueEnabledChange}
                        label={timerMode === 'deadline' ? t('composer.showOverdue') : t('composer.continuePastZero')}
                        description=""
                        ariaLabel={timerMode === 'deadline' ? t('composer.showOverdue') : t('composer.continuePastZero')}
                    />
                )}
            </div>
        </div>
    );
}

