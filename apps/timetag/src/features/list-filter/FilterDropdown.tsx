'use client';

import React from 'react';
import { Checkbox, SlidersIcon } from '@/shared';
import { ThemedSelect } from '@/shared/ui/ThemedSelect';
import { URGENCY_FILTER_OPTIONS } from '@/domain';
import { useTasks } from '@/store';
import type { TaskTimeBand, TimerMode, UrgencyLevel } from '@/domain/task.types';
import styles from './FilterDropdown.module.css';
import { useTranslation } from 'react-i18next';

export const TASK_FILTERS_PANEL_ID = 'timetag-task-filters';

const AR_WINDOWS = [5, 10, 30];

type FilterDisclosureProps = {
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
};

function stopEscape(event: React.KeyboardEvent<HTMLElement>, onClose: () => void) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  onClose();
}

export function FilterDropdown({ isOpen, onToggle, onClose, triggerRef }: FilterDisclosureProps) {
  const { t } = useTranslation();
  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isOpen) stopEscape(event, onClose);
  };

  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={onToggle}
      onKeyDown={handleKeyDown}
      aria-expanded={isOpen}
      aria-controls={TASK_FILTERS_PANEL_ID}
      className="timetag-task-toolbar-control"
      data-active={isOpen || undefined}
    >
      <SlidersIcon size="sm" aria-hidden />
      {t('plannerText.filter')}
    </button>
  );
}

export function InlineFilterPanel({ isOpen, onClose, triggerRef }: Omit<FilterDisclosureProps, 'onToggle'>) {
  const { state, setFilter, clearFilters, filteredTasks } = useTasks();
  const { t } = useTranslation();
  const modeOptions: { id: TimerMode; label: string }[] = [{ id: 'duration', label: t('plannerText.duration') }, { id: 'pomodoro', label: t('plannerText.pomodoro') }, { id: 'deadline', label: t('plannerText.deadline') }];
  const timeBandOptions: { value: TaskTimeBand; label: string }[] = [
    { value: 'any', label: t('plannerText.anyTimeLeft') }, { value: 'within15Minutes', label: t('plannerText.within15') }, { value: 'withinHour', label: t('plannerText.withinHour') }, { value: 'expired', label: t('plannerText.overdueExpired') }, { value: 'critical', label: t('plannerText.criticalTime') }, { value: 'approachingCritical', label: t('plannerText.approachingCritical') },
  ];

  const selectedModes = modeOptions.filter(({ id }) => state.filter.mode[id]);
  const quickMode = selectedModes.length === 0 || selectedModes.length === modeOptions.length
    ? 'all'
    : selectedModes.length === 1 ? selectedModes[0].id : 'custom';
  const closeAndRestoreFocus = () => {
    onClose();
    requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const toggleUrgency = (urgency: UrgencyLevel) => setFilter({
    urgency: { ...state.filter.urgency, [urgency]: !state.filter.urgency[urgency] },
  });
  const toggleMode = (mode: TimerMode) => setFilter({
    mode: { ...state.filter.mode, [mode]: !state.filter.mode[mode] },
  });
  const setQuickMode = (value: string) => {
    if (value === 'custom') return;
    setFilter({
    mode: Object.fromEntries(modeOptions.map(({ id }) => [id, value === 'all' || value === id])) as Record<TimerMode, boolean>,
    });
  };

  return (
    <section
      id={TASK_FILTERS_PANEL_ID}
      aria-label={t('plannerText.filters')}
      hidden={!isOpen}
      className={styles.panel}
      onKeyDown={(event) => stopEscape(event, closeAndRestoreFocus)}
    >
      <header className={styles.header}>
        <div>
          <h2>{t('toolbar.filter')}</h2>
          <p>{t('filter.appliesInstantly')}</p>
        </div>
        <button type="button" className={styles.closeButton} onClick={closeAndRestoreFocus} aria-label={t('filter.close')}>
          ×
        </button>
      </header>
      <div className={styles.quickControls}>
        <div className={styles.control}>
          <span>{t('plannerText.mode')}</span>
          <ThemedSelect ariaLabel={t('plannerText.mode')} value={quickMode} onValueChange={setQuickMode} options={[
            { value: 'all', label: t('plannerText.allModes') },
            ...modeOptions.map((mode) => ({ value: mode.id, label: mode.label })),
            ...(quickMode === 'custom' ? [{ value: 'custom', label: t('plannerText.customModes'), disabled: true }] : []),
          ]} />
        </div>
        <div className={styles.control}>
          <span>{t('plannerText.urgency')}</span>
          <ThemedSelect ariaLabel={t('plannerText.urgency')} value={state.filter.timeBand ?? 'any'} onValueChange={(value) => setFilter({ timeBand: value as TaskTimeBand })} options={timeBandOptions} />
        </div>
        <div className={styles.checkControl}>
          <Checkbox checked={state.filter.approachingRed.enabled} onChange={() => setFilter({ approachingRed: { ...state.filter.approachingRed, enabled: !state.filter.approachingRed.enabled } })} label={t('plannerText.approachingRed')} />
        </div>
        <div className={styles.checkControl}>
          <Checkbox checked={Boolean(state.filter.runningOnly)} onChange={() => setFilter({ runningOnly: !state.filter.runningOnly })} label={t('plannerText.runningTimers')} />
        </div>
        <div className={styles.checkControl}>
          <Checkbox checked={Boolean(state.filter.hasDueDate)} onChange={() => setFilter({ hasDueDate: !state.filter.hasDueDate })} label={t('plannerText.hasDueDate')} />
        </div>
        <button type="button" onClick={clearFilters} className={styles.clearButton}>{t('plannerText.clearFilters')}</button>
      </div>

      {state.filter.approachingRed.enabled && (
        <div className={styles.windowControl}>
          <span>{t('plannerText.forecastWindow')}</span>
          <ThemedSelect ariaLabel={t('plannerText.forecastWindow')} value={String(state.filter.approachingRed.windowMinutes)} onValueChange={(value) => setFilter({ approachingRed: { ...state.filter.approachingRed, windowMinutes: Number(value) } })} options={AR_WINDOWS.map((minutes) => ({ value: String(minutes), label: t('plannerText.minutes', { count: minutes }) }))} />
        </div>
      )}

      <details className={styles.advanced}>
        <summary>{t('plannerText.moreFilters')}</summary>
        <div className={styles.advancedContent}>
          <fieldset>
            <legend>{t('plannerText.urgencyLevels')}</legend>
            {URGENCY_FILTER_OPTIONS.map((option) => <Checkbox key={option.id} checked={state.filter.urgency[option.id]} onChange={() => toggleUrgency(option.id)} label={t(`urgency.${option.id}`)} />)}
          </fieldset>
          <fieldset>
            <legend>{t('plannerText.modes')}</legend>
            {modeOptions.map((mode) => <Checkbox key={mode.id} checked={Boolean(state.filter.mode[mode.id])} onChange={() => toggleMode(mode.id)} label={mode.label} />)}
            <p>{t('plannerText.noModeSelected')}</p>
          </fieldset>
          <div className={styles.control}>
            <span>{t('plannerText.reminders')}</span>
            <ThemedSelect ariaLabel={t('plannerText.reminders')} value={state.filter.hasReminders ?? 'any'} onValueChange={(value) => setFilter({ hasReminders: value as 'any' | 'yes' | 'no' })} options={[
              { value: 'any', label: t('plannerText.anyReminders') },
              { value: 'yes', label: t('plannerText.hasReminders') },
              { value: 'no', label: t('plannerText.noReminders') },
            ]} />
          </div>
        </div>
      </details>
      <footer className={styles.footer}>
        <span>{t('plannerText.taskListResults')}: {filteredTasks.length}</span>
        <button type="button" onClick={clearFilters} className={styles.clearButton}>{t('filter.clear')}</button>
      </footer>
    </section>
  );
}
