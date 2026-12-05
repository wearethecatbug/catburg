'use client';

import React, { useState } from 'react';
import { Dropdown, DropdownDivider, Checkbox, FilterIcon } from '@/shared';
import { URGENCY_FILTER_OPTIONS } from '@/domain';
import { useTasks } from '@/store';
import type { TaskTimeBand, UrgencyLevel, TimerMode } from '@/domain/task.types';

const MODE_OPTIONS: { id: TimerMode; label: string }[] = [
  { id: 'duration', label: 'Duration' },
  { id: 'pomodoro', label: 'Pomodoro' },
  { id: 'deadline', label: 'Deadline' },
];

const AR_WINDOWS: { value: number; label: string }[] = [
  { value: 5, label: '5 min' },
  { value: 10, label: '10 min' },
  { value: 30, label: '30 min' },
];

const TIME_BAND_OPTIONS: { value: TaskTimeBand; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'within15Minutes', label: '15 min or less' },
  { value: 'withinHour', label: '1 hour or less' },
  { value: 'expired', label: 'Expired' },
  { value: 'critical', label: 'Critical time (10% or less)' },
  { value: 'approachingCritical', label: 'Approaching critical (over 10% to 25%)' },
];

export function FilterDropdown() {
  const { state, setFilter, clearFilters } = useTasks();
  const [isOpen, setIsOpen] = useState(false);

  const toggleUrgency = (urgency: UrgencyLevel) => {
    setFilter({
      urgency: { ...state.filter.urgency, [urgency]: !state.filter.urgency[urgency] },
    });
  };

  const toggleMode = (mode: TimerMode) => {
    setFilter({
      mode: { ...state.filter.mode, [mode]: !state.filter.mode[mode] },
    });
  };

  const setHasReminders = (value: 'any' | 'yes' | 'no') => {
    setFilter({ hasReminders: value });
  };

  const toggleApproachingRed = () => {
    setFilter({
      approachingRed: { ...state.filter.approachingRed, enabled: !state.filter.approachingRed.enabled },
    });
  };

  const setARWindow = (windowMinutes: number) => {
    setFilter({
      approachingRed: { ...state.filter.approachingRed, windowMinutes },
    });
  };

  const setTimeBand = (timeBand: TaskTimeBand) => setFilter({ timeBand });

  return (
      <Dropdown
          trigger={
            <span className="flex items-center gap-1 px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
          <FilterIcon size="sm" />
          Filter
        </span>
          }
          align="right"
          closeOnSelect={false}
          isOpen={isOpen}
          onOpen={() => setIsOpen(true)}
          onClose={() => setIsOpen(false)}
          dialogLabel="Task filters"
      >
        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Urgency</legend>
          {URGENCY_FILTER_OPTIONS.map((option) => (
              <div key={option.id} className="py-1">
                <Checkbox
                    checked={state.filter.urgency[option.id]}
                    onChange={() => toggleUrgency(option.id)}
                    label={option.label}
                />
              </div>
          ))}
          <p className="mt-1 text-xs text-gray-500">Red means less than 20% remaining.</p>
        </fieldset>

        <DropdownDivider />

        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Mode</legend>
          <div className="flex flex-col gap-1">
            {MODE_OPTIONS.map((m) => (
                <div key={m.id} className="py-1">
                  <Checkbox
                      checked={Boolean(state.filter.mode[m.id])}
                      onChange={() => toggleMode(m.id)}
                      label={m.label}
                  />
                </div>
            ))}
            <div className="text-xs text-gray-500 mt-1">If none selected — all modes are shown</div>
          </div>
        </fieldset>

        <DropdownDivider />

        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Forecast</legend>
          <div className="flex items-center gap-2 mb-2">
            <Checkbox
                checked={state.filter.approachingRed.enabled}
                onChange={toggleApproachingRed}
                label="Approaching Red, Red & Overdue"
            />
          </div>
          {state.filter.approachingRed.enabled && (
              <div className="flex gap-1 mt-2">
                {AR_WINDOWS.map((w) => (
                    <button
                        key={w.value}
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setARWindow(w.value); }}
                        aria-pressed={state.filter.approachingRed.windowMinutes === w.value}
                        className={`timetag-menu-option px-2 py-1 text-xs rounded ${
                            state.filter.approachingRed.windowMinutes === w.value
                                ? 'bg-blue-600 text-white'
                                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                        }`}
                    >
                      {w.label}
                    </button>
                ))}
              </div>
          )}
        </fieldset>

        <DropdownDivider />

        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Reminders</legend>
          <div className="flex items-center gap-2">
            <button
                type="button"
                onClick={(e) => { e.stopPropagation(); setHasReminders('any'); }}
                className={`timetag-menu-option px-2 py-1 text-xs rounded ${state.filter.hasReminders === 'any' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
            >
              Any
            </button>
            <button
                type="button"
                onClick={(e) => { e.stopPropagation(); setHasReminders('yes'); }}
                className={`timetag-menu-option px-2 py-1 text-xs rounded ${state.filter.hasReminders === 'yes' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
            >
              Yes
            </button>
            <button
                type="button"
                onClick={(e) => { e.stopPropagation(); setHasReminders('no'); }}
                className={`timetag-menu-option px-2 py-1 text-xs rounded ${state.filter.hasReminders === 'no' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
            >
              No
            </button>
          </div>
          <div className="text-xs text-gray-500 mt-2">Filter by presence of reminders</div>
        </fieldset>

        <DropdownDivider />

        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Task state</legend>
          <div className="flex flex-col gap-1">
            <Checkbox
              checked={Boolean(state.filter.runningOnly)}
              onChange={() => setFilter({ runningOnly: !state.filter.runningOnly })}
              label="Running only"
            />
            <Checkbox
              checked={Boolean(state.filter.hasDueDate)}
              onChange={() => setFilter({ hasDueDate: !state.filter.hasDueDate })}
              label="Has due date"
            />
          </div>
        </fieldset>

        <DropdownDivider />

        <fieldset className="px-4 py-2">
          <legend className="text-xs font-semibold text-gray-500 uppercase mb-2">Time bands</legend>
          <div className="flex flex-col gap-1">
            {TIME_BAND_OPTIONS.map((option) => (
              <label key={option.value} className="inline-flex items-center gap-2 py-1 text-sm text-gray-700">
                <input
                  type="radio"
                  name="timetag-time-band"
                  value={option.value}
                  checked={(state.filter.timeBand ?? 'any') === option.value}
                  onChange={() => setTimeBand(option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="px-4 py-2 flex justify-end gap-2 border-t border-gray-100">
          <button
              type="button"
              onClick={(e) => { e.stopPropagation(); clearFilters(); }}
              className="timetag-menu-option px-3 py-1 text-sm rounded bg-gray-100 text-gray-700 hover:bg-gray-200"
          >
            Clear
          </button>
          {/* Apply button closes the filter dropdown */}
          <button
              type="button"
              data-dropdown-close
              className="timetag-menu-option px-3 py-1 text-sm rounded bg-blue-600 text-white hover:bg-blue-700"
          >
            Apply
          </button>
        </div>
      </Dropdown>
  );
}
