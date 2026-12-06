'use client';

import React from 'react';
import { Checkbox, SlidersIcon } from '@/shared';
import { URGENCY_FILTER_OPTIONS } from '@/domain';
import { useTasks } from '@/store';
import type { TaskTimeBand, TimerMode, UrgencyLevel } from '@/domain/task.types';
import styles from './FilterDropdown.module.css';

export const TASK_FILTERS_PANEL_ID = 'timetag-task-filters';

const MODE_OPTIONS: { id: TimerMode; label: string }[] = [
  { id: 'duration', label: 'Duration' },
  { id: 'pomodoro', label: 'Pomodoro' },
  { id: 'deadline', label: 'Deadline' },
];
const AR_WINDOWS = [5, 10, 30];
const TIME_BAND_OPTIONS: { value: TaskTimeBand; label: string }[] = [
  { value: 'any', label: 'Any time left' },
  { value: 'within15Minutes', label: '15 minutes or less' },
  { value: 'withinHour', label: '1 hour or less' },
  { value: 'expired', label: 'Overdue / expired' },
  { value: 'critical', label: 'Critical time (10% or less, or expired)' },
  { value: 'approachingCritical', label: 'Approaching critical (more than 10% to 25%)' },
];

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
      Filter
    </button>
  );
}

export function InlineFilterPanel({ isOpen, onClose, triggerRef }: Omit<FilterDisclosureProps, 'onToggle'>) {
  const { state, setFilter, clearFilters } = useTasks();

  const selectedModes = MODE_OPTIONS.filter(({ id }) => state.filter.mode[id]);
  const quickMode = selectedModes.length === 0 || selectedModes.length === MODE_OPTIONS.length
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
      mode: Object.fromEntries(MODE_OPTIONS.map(({ id }) => [id, value === 'all' || value === id])) as Record<TimerMode, boolean>,
    });
  };

  return (
    <section
      id={TASK_FILTERS_PANEL_ID}
      aria-label="Task filters"
      hidden={!isOpen}
      className={styles.panel}
      onKeyDown={(event) => stopEscape(event, closeAndRestoreFocus)}
    >
      <div className={styles.quickControls}>
        <label className={styles.control}>
          <span>Mode</span>
          <select value={quickMode} onChange={(event) => setQuickMode(event.target.value)}>
            <option value="all">All modes</option>
            {MODE_OPTIONS.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
            {quickMode === 'custom' && <option value="custom">Custom modes</option>}
          </select>
        </label>
        <label className={styles.control}>
          <span>Urgency</span>
          <select value={state.filter.timeBand ?? 'any'} onChange={(event) => setFilter({ timeBand: event.target.value as TaskTimeBand })}>
            {TIME_BAND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <div className={styles.checkControl}>
          <Checkbox checked={state.filter.approachingRed.enabled} onChange={() => setFilter({ approachingRed: { ...state.filter.approachingRed, enabled: !state.filter.approachingRed.enabled } })} label="Approaching Red, Red & Overdue" />
        </div>
        <div className={styles.checkControl}>
          <Checkbox checked={Boolean(state.filter.runningOnly)} onChange={() => setFilter({ runningOnly: !state.filter.runningOnly })} label="Running timers" />
        </div>
        <div className={styles.checkControl}>
          <Checkbox checked={Boolean(state.filter.hasDueDate)} onChange={() => setFilter({ hasDueDate: !state.filter.hasDueDate })} label="Has due date" />
        </div>
        <button type="button" onClick={clearFilters} className={styles.clearButton}>Clear filters</button>
      </div>

      {state.filter.approachingRed.enabled && (
        <label className={styles.windowControl}>
          <span>Forecast window</span>
          <select value={state.filter.approachingRed.windowMinutes} onChange={(event) => setFilter({ approachingRed: { ...state.filter.approachingRed, windowMinutes: Number(event.target.value) } })}>
            {AR_WINDOWS.map((minutes) => <option key={minutes} value={minutes}>{minutes} minutes</option>)}
          </select>
        </label>
      )}

      <p className={styles.help}>Time bands use the task&apos;s remaining time. Critical time includes 10% or less remaining and expired tasks. Red urgency uses a separate 20% threshold.</p>

      <details className={styles.advanced}>
        <summary>More filters</summary>
        <div className={styles.advancedContent}>
          <fieldset>
            <legend>Urgency levels</legend>
            {URGENCY_FILTER_OPTIONS.map((option) => <Checkbox key={option.id} checked={state.filter.urgency[option.id]} onChange={() => toggleUrgency(option.id)} label={option.label} />)}
          </fieldset>
          <fieldset>
            <legend>Modes</legend>
            {MODE_OPTIONS.map((mode) => <Checkbox key={mode.id} checked={Boolean(state.filter.mode[mode.id])} onChange={() => toggleMode(mode.id)} label={mode.label} />)}
            <p>When no mode is selected, all modes are shown.</p>
          </fieldset>
          <label className={styles.control}>
            <span>Reminders</span>
            <select value={state.filter.hasReminders ?? 'any'} onChange={(event) => setFilter({ hasReminders: event.target.value as 'any' | 'yes' | 'no' })}>
              <option value="any">Any reminders</option>
              <option value="yes">Has reminders</option>
              <option value="no">No reminders</option>
            </select>
          </label>
        </div>
      </details>
    </section>
  );
}
