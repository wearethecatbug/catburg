import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getActivePlannerGenerationStrict, getPlannerPreferenceRevisionStrict } from '@/features/data/planner-storage';
import type { PlannerPreferenceVersion, TimerModePreferenceEdit, TimerModePreferences } from '@/features/theme/useThemePreference';
import styles from './TimerModeSettings.module.css';

interface TimerModeSettingsProps {
  preferences: TimerModePreferences;
  onChange: (preferences: TimerModePreferences, edit?: TimerModePreferenceEdit) => void;
  section?: 'duration' | 'pomodoro' | 'deadline';
}

const POMODORO_LIMITS = {
  cycles: 10,
  workDurationMin: 60,
  shortBreakMin: 30,
  longBreakMin: 60,
} as const;

type PomodoroNumberKey = keyof typeof POMODORO_LIMITS;

interface PomodoroNumberDraft {
  key: PomodoroNumberKey;
  initialValue: string;
  value: string;
  plannerPreferenceVersion: PlannerPreferenceVersion | null;
}

function readPlannerPreferenceVersion(): PlannerPreferenceVersion | null {
  try {
    return {
      generation: getActivePlannerGenerationStrict(),
      revision: getPlannerPreferenceRevisionStrict(),
    };
  } catch {
    // Continue with the in-memory preference when storage is unavailable.
    return null;
  }
}

function isPlannerPreferenceVersionCurrent(version: PlannerPreferenceVersion | null): boolean {
  const current = readPlannerPreferenceVersion();
  return version === null
    ? current === null
    : current !== null
      && current.generation === version.generation
      && current.revision === version.revision;
}

export function TimerModeSettings({ preferences, onChange, section }: TimerModeSettingsProps) {
  const { t } = useTranslation();
  const text = (key: string, options?: Record<string, number>) => t(`settingsText.mode.${key}`, options);
  const [pomodoroNumberDraft, setPomodoroNumberDraft] = useState<PomodoroNumberDraft | null>(null);
  const [pomodoroNumberError, setPomodoroNumberError] = useState<PomodoroNumberKey | null>(null);

  const getPomodoroNumberValue = (key: PomodoroNumberKey) => (
    pomodoroNumberDraft?.key === key ? pomodoroNumberDraft.value : String(preferences.pomodoro[key])
  );

  const startPomodoroNumberEdit = (key: PomodoroNumberKey) => {
    const value = String(preferences.pomodoro[key]);
    setPomodoroNumberDraft({
      key,
      initialValue: value,
      value,
      plannerPreferenceVersion: readPlannerPreferenceVersion(),
    });
    if (pomodoroNumberError === key) setPomodoroNumberError(null);
  };

  const updatePomodoroNumber = (key: PomodoroNumberKey, rawValue: string) => {
    const current = pomodoroNumberDraft;
    setPomodoroNumberDraft(current?.key === key
      ? { ...current, value: rawValue }
      : {
        key,
        initialValue: String(preferences.pomodoro[key]),
        value: rawValue,
        plannerPreferenceVersion: readPlannerPreferenceVersion(),
      });
    setPomodoroNumberError(null);
  };

  const finishPomodoroNumberEdit = (key: PomodoroNumberKey, rawValue: string) => {
    const draft = pomodoroNumberDraft?.key === key ? pomodoroNumberDraft : null;
    if (draft && !isPlannerPreferenceVersionCurrent(draft.plannerPreferenceVersion)) {
      setPomodoroNumberDraft(null);
      setPomodoroNumberError(null);
      return;
    }
    if (draft && rawValue === draft.initialValue) {
      setPomodoroNumberDraft(null);
      setPomodoroNumberError(null);
      return;
    }
    const value = Number(rawValue);
    if (!Number.isInteger(value) || value < 1 || value > POMODORO_LIMITS[key]) {
      setPomodoroNumberError(key);
      setPomodoroNumberDraft(null);
      return;
    }
    if (value === preferences.pomodoro[key]) {
      setPomodoroNumberDraft(null);
      setPomodoroNumberError(null);
      return;
    }
    onChange({
      ...preferences,
      pomodoro: { ...preferences.pomodoro, [key]: value },
    }, {
      key,
      initialValue: Number(draft?.initialValue ?? preferences.pomodoro[key]),
      plannerPreferenceVersion: draft ? draft.plannerPreferenceVersion : readPlannerPreferenceVersion(),
    });
    setPomodoroNumberDraft(null);
    setPomodoroNumberError(null);
  };

  const numberInput = (key: PomodoroNumberKey, label: string, ariaLabel: string) => {
    const errorId = `timetag-settings-pomodoro-${key}-error`;
    const hasError = pomodoroNumberError === key;
    return <label className="timetag-settings-row">
      <span>{label}</span>
      <span className={styles.numberField}>
        <input
          className={styles.numberInput}
          type="number"
          min={1}
          max={POMODORO_LIMITS[key]}
          step={1}
          value={getPomodoroNumberValue(key)}
          aria-label={ariaLabel}
          aria-describedby={hasError ? errorId : undefined}
          onFocus={() => startPomodoroNumberEdit(key)}
          onChange={(event) => updatePomodoroNumber(key, event.currentTarget.value)}
          onBlur={(event) => finishPomodoroNumberEdit(key, event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
        {hasError && <small id={errorId} className={styles.numberError} role="alert">{text('validPomodoroRange', { min: 1, max: POMODORO_LIMITS[key] })}</small>}
      </span>
    </label>;
  };

  const updatePomodoroBoolean = (
    key: 'autoStartBreakAfterFocus' | 'autoStartFocusAfterBreak',
    value: boolean,
  ) => onChange({
    ...preferences,
    pomodoro: { ...preferences.pomodoro, [key]: value },
  });

  return (
    <section className="timetag-settings-group" aria-label={section ? text(section) : text('title')}>
      {(section === undefined || section === 'duration') && <section className="timetag-settings-group" aria-labelledby="timetag-settings-duration-mode">
        <h5 className={styles.subheading} id="timetag-settings-duration-mode">{text('duration')}</h5>
        <fieldset className="timetag-settings-group" aria-labelledby="timetag-settings-after-zero">
          <legend className={styles.subheading} id="timetag-settings-after-zero">{text('afterZero')}</legend>
          <label className="timetag-settings-row" htmlFor="timetag-duration-stop-at-zero">
            <span>
              <strong id="timetag-duration-stop-at-zero-label">{text('stopAtZero')}</strong>
              <small id="timetag-duration-stop-at-zero-help">{text('stopsAtZero')}</small>
            </span>
            <input
              id="timetag-duration-stop-at-zero"
              type="radio"
              name="timetag-duration-after-zero"
              checked={!preferences.durationAllowOverdue}
              aria-labelledby="timetag-duration-stop-at-zero-label"
              aria-describedby="timetag-duration-stop-at-zero-help"
              onChange={() => onChange({ ...preferences, durationAllowOverdue: false })}
            />
          </label>
          <label className="timetag-settings-row" htmlFor="timetag-duration-continue-counting">
            <span>
              <strong id="timetag-duration-continue-counting-label">{text('continueCounting')}</strong>
              <small id="timetag-duration-continue-counting-help">{text('durationOverdue')}</small>
            </span>
            <input
              id="timetag-duration-continue-counting"
              type="radio"
              name="timetag-duration-after-zero"
              checked={preferences.durationAllowOverdue}
              aria-labelledby="timetag-duration-continue-counting-label"
              aria-describedby="timetag-duration-continue-counting-help"
              onChange={() => onChange({ ...preferences, durationAllowOverdue: true })}
            />
          </label>
        </fieldset>
      </section>}

      {(section === undefined || section === 'pomodoro') && <section className="timetag-settings-group" aria-labelledby="timetag-settings-pomodoro-mode">
        <h5 className={styles.subheading} id="timetag-settings-pomodoro-mode">{text('pomodoro')}</h5>
        {numberInput('workDurationMin', text('focusDuration'), text('focusDurationMinutes'))}
        {numberInput('shortBreakMin', text('shortBreakDuration'), text('shortBreakDurationMinutes'))}
        {numberInput('longBreakMin', text('longBreakDuration'), text('longBreakDurationMinutes'))}
        {numberInput('cycles', text('workSessions'), text('workSessionsPerTimer'))}
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>{text('autoStartBreak')}</span>
          <input type="checkbox" aria-label={text('autoStartBreak')} checked={preferences.pomodoro.autoStartBreakAfterFocus} onChange={(event) => updatePomodoroBoolean('autoStartBreakAfterFocus', event.target.checked)} />
        </label>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>{text('autoStartFocus')}</span>
          <input type="checkbox" aria-label={text('autoStartFocus')} checked={preferences.pomodoro.autoStartFocusAfterBreak} onChange={(event) => updatePomodoroBoolean('autoStartFocusAfterBreak', event.target.checked)} />
        </label>
      </section>}

      {(section === undefined || section === 'deadline') && <section className="timetag-settings-group" aria-labelledby="timetag-settings-deadline-mode">
        <h5 className={styles.subheading} id="timetag-settings-deadline-mode">{text('deadline')}</h5>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>
            {text('showOverdue')}
            <small>{preferences.deadlineAllowOverdue ? text('deadlineOverdue') : text('stopsAtZero')}</small>
          </span>
          <input type="checkbox" aria-label={text('showOverdue')} checked={preferences.deadlineAllowOverdue} onChange={(event) => onChange({ ...preferences, deadlineAllowOverdue: event.target.checked })} />
        </label>
      </section>}
    </section>
  );
}
