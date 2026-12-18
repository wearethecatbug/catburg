import React from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon } from '@/shared';
import { TimerControlsSection } from './TimerControlsSection';
import { DateTimePicker, ThemedSelect } from '@/shared/ui';
import type { WorkspaceType } from '@/domain/task.types';
import { localizeBuiltInWorkspaceLabel, type WorkspaceEntry } from '@/domain/workspaces';
import { useRegionalPreferences } from '@/features/settings/useRegionalPreferences';
import styles from './DetailsPanel.module.css';

type TimerMode = 'duration' | 'deadline' | 'pomodoro';
type DateField = 'deadline' | 'due';

interface DetailsPanelProps {
    timerMode: TimerMode;
    dueDate: string;
    deadlineDate: string;
    workspace: WorkspaceType;
    workspaces: readonly WorkspaceEntry[];
    autoEnabled: boolean;
    playEnabled: boolean;
    overdueEnabled: boolean;
    onClose: () => void;
    onDueDateChange: (value: string) => void;
    onDeadlineDateChange: (value: string) => void;
    onWorkspaceChange: (value: WorkspaceType) => void;
    onAutoEnabledChange: (value: boolean) => void;
    onPlayEnabledChange: (value: boolean) => void;
    onOverdueEnabledChange: (value: boolean) => void;
    dateInputRef: React.RefObject<HTMLButtonElement | null>;
    invalidField?: DateField;
    formErrorId: string;
}

function localTimeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** Compact task-only options. Saved timer defaults remain managed in Settings. */
export function DetailsPanel({
    timerMode, dueDate, deadlineDate, workspace, workspaces, autoEnabled, playEnabled, overdueEnabled, onClose,
    onDueDateChange, onDeadlineDateChange, onWorkspaceChange, onAutoEnabledChange, onPlayEnabledChange, onOverdueEnabledChange,
    dateInputRef, invalidField, formErrorId,
}: DetailsPanelProps) {
    const { t } = useTranslation();
    const { weekStart } = useRegionalPreferences();
    const dueInvalid = invalidField === 'due';
    const timeZone = localTimeZone();
    const pickerLabels = {
        chooseDateTime: t('composer.chooseDateTime'), previousMonth: t('composer.previousMonth'), nextMonth: t('composer.nextMonth'),
        time: t('composer.time'), hour: t('composer.hour'), minute: t('composer.minute'), second: t('composer.second'),
        enterLocalDateTime: t('composer.enterLocalDateTime'), invalidLocal: t('composer.invalidLocal'), clear: t('composer.clear'), today: t('composer.today'), apply: t('composer.apply'),
    };

    return (
        <section id="task-composer-details" className={styles.panel} aria-label={t('composer.taskOptions')}>
            <header className={styles.header}>
                <h2>{t('composer.taskOptions')}</h2>
                <button type="button" className={styles.close} onClick={onClose} aria-label={t('composer.closeOptions')}>
                    <CloseIcon size="sm" aria-hidden />
                </button>
            </header>
            <div className={styles.context}>
                <div className={styles.field}>
                    <span>{timerMode === 'deadline' ? t('timer.deadlineDateTime') : t('composer.dueDateOptional')} <small>{timeZone}</small></span>
                    <DateTimePicker id="task-composer-date-time" label={timerMode === 'deadline' ? t('timer.deadlineDateTime') : t('composer.dueDateTime')} value={timerMode === 'deadline' ? deadlineDate : dueDate} onChange={timerMode === 'deadline' ? onDeadlineDateChange : onDueDateChange} inputRef={dateInputRef} invalid={timerMode !== 'deadline' && dueInvalid} describedBy={timerMode !== 'deadline' && dueInvalid ? formErrorId : undefined} timeZone={timeZone} precision={timerMode === 'deadline' ? 'second' : 'minute'} localizedManualDate={timerMode === 'deadline'} applyLabel={timerMode === 'deadline' ? t('timer.applyDeadline') : t('composer.apply')} labels={pickerLabels} className={timerMode === 'deadline' ? undefined : styles.dueDatePicker} trailingCalendarIcon={timerMode !== 'deadline'} weekStart={weekStart} />
                </div>
                <div className={styles.field}>
                    <span>{t('composer.workspace')}</span>
                    <ThemedSelect ariaLabel={t('composer.workspace')} value={workspace} options={workspaces.map((entry) => ({ value: entry.id, label: localizeBuiltInWorkspaceLabel(entry.id, entry.label, { work: t('workspace.defaultWork'), home: t('workspace.defaultHome') }) }))} onValueChange={onWorkspaceChange} className={styles.workspaceSelect} menuClassName={styles.workspaceMenu} showSelectedCheck useSvgChevron />
                </div>
            </div>
            <footer className={styles.footer}>
                <TimerControlsSection timerMode={timerMode} autoEnabled={autoEnabled} playEnabled={playEnabled} overdueEnabled={overdueEnabled} onAutoEnabledChange={onAutoEnabledChange} onPlayEnabledChange={onPlayEnabledChange} onOverdueEnabledChange={onOverdueEnabledChange} />
                <button type="button" className={styles.closeOptions} onClick={onClose}>{t('composer.closeOptions')}</button>
            </footer>
        </section>
    );
}
