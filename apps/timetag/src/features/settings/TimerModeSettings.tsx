import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TimerModePreferences } from '@/features/theme/useThemePreference';
import styles from './TimerModeSettings.module.css';

interface TimerModeSettingsProps {
  preferences: TimerModePreferences;
  onChange: (preferences: TimerModePreferences) => void;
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
  value: string;
}

export function TimerModeSettings({ preferences, onChange, section }: TimerModeSettingsProps) {
  const { t } = useTranslation();
  const text = (key: string) => t(`settingsText.mode.${key}`);
  const [pomodoroNumberDraft, setPomodoroNumberDraft] = useState<PomodoroNumberDraft | null>(null);

  const getPomodoroNumberValue = (key: PomodoroNumberKey) => (
    pomodoroNumberDraft?.key === key ? pomodoroNumberDraft.value : String(preferences.pomodoro[key])
  );

  const startPomodoroNumberEdit = (key: PomodoroNumberKey) => {
    setPomodoroNumberDraft({ key, value: String(preferences.pomodoro[key]) });
  };

  const updatePomodoroNumber = (key: PomodoroNumberKey, rawValue: string, value: number) => {
    setPomodoroNumberDraft({ key, value: rawValue });
    if (!Number.isInteger(value) || value < 1 || value > POMODORO_LIMITS[key]) return;
    onChange({
      ...preferences,
      pomodoro: { ...preferences.pomodoro, [key]: value },
    });
  };

  const finishPomodoroNumberEdit = () => {
    setPomodoroNumberDraft(null);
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
        <label className="timetag-settings-row">
          <span>{text('focusDuration')}</span>
          <input className={styles.numberInput} type="number" min={1} max={60} step={1} value={getPomodoroNumberValue('workDurationMin')} aria-label={text('focusDurationMinutes')} onFocus={() => startPomodoroNumberEdit('workDurationMin')} onChange={(event) => updatePomodoroNumber('workDurationMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>{text('shortBreakDuration')}</span>
          <input className={styles.numberInput} type="number" min={1} max={30} step={1} value={getPomodoroNumberValue('shortBreakMin')} aria-label={text('shortBreakDurationMinutes')} onFocus={() => startPomodoroNumberEdit('shortBreakMin')} onChange={(event) => updatePomodoroNumber('shortBreakMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>{text('longBreakDuration')}</span>
          <input className={styles.numberInput} type="number" min={1} max={60} step={1} value={getPomodoroNumberValue('longBreakMin')} aria-label={text('longBreakDurationMinutes')} onFocus={() => startPomodoroNumberEdit('longBreakMin')} onChange={(event) => updatePomodoroNumber('longBreakMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>{text('workSessions')}</span>
          <input className={styles.numberInput} type="number" min={1} max={10} step={1} value={getPomodoroNumberValue('cycles')} aria-label={text('workSessionsPerTimer')} onFocus={() => startPomodoroNumberEdit('cycles')} onChange={(event) => updatePomodoroNumber('cycles', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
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
