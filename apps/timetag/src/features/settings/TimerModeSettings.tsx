import { useState } from 'react';
import type { TimerModePreferences } from '@/features/theme/useThemePreference';
import styles from './TimerModeSettings.module.css';

interface TimerModeSettingsProps {
  preferences: TimerModePreferences;
  onChange: (preferences: TimerModePreferences) => void;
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

export function TimerModeSettings({ preferences, onChange }: TimerModeSettingsProps) {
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
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-mode">
      <h4 id="timetag-settings-timer-mode">Mode</h4>
      <section className="timetag-settings-group" aria-labelledby="timetag-settings-duration-mode">
        <h5 className={styles.subheading} id="timetag-settings-duration-mode">Duration</h5>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>
            Continue counting past zero
            <small>{preferences.durationAllowOverdue ? 'Shows overtime after the original duration.' : 'Stops at 00:00.'}</small>
          </span>
          <input
            type="checkbox"
            aria-label="Continue counting past zero"
            checked={preferences.durationAllowOverdue}
            onChange={(event) => onChange({ ...preferences, durationAllowOverdue: event.target.checked })}
          />
        </label>
      </section>

      <section className="timetag-settings-group" aria-labelledby="timetag-settings-pomodoro-mode">
        <h5 className={styles.subheading} id="timetag-settings-pomodoro-mode">Pomodoro</h5>
        <label className="timetag-settings-row">
          <span>Focus duration</span>
          <input className={styles.numberInput} type="number" min={1} max={60} step={1} value={getPomodoroNumberValue('workDurationMin')} aria-label="Focus duration in minutes" onFocus={() => startPomodoroNumberEdit('workDurationMin')} onChange={(event) => updatePomodoroNumber('workDurationMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>Short break duration</span>
          <input className={styles.numberInput} type="number" min={1} max={30} step={1} value={getPomodoroNumberValue('shortBreakMin')} aria-label="Short break duration in minutes" onFocus={() => startPomodoroNumberEdit('shortBreakMin')} onChange={(event) => updatePomodoroNumber('shortBreakMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>Long break duration</span>
          <input className={styles.numberInput} type="number" min={1} max={60} step={1} value={getPomodoroNumberValue('longBreakMin')} aria-label="Long break duration in minutes" onFocus={() => startPomodoroNumberEdit('longBreakMin')} onChange={(event) => updatePomodoroNumber('longBreakMin', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row">
          <span>Work sessions</span>
          <input className={styles.numberInput} type="number" min={1} max={10} step={1} value={getPomodoroNumberValue('cycles')} aria-label="Work sessions per timer" onFocus={() => startPomodoroNumberEdit('cycles')} onChange={(event) => updatePomodoroNumber('cycles', event.currentTarget.value, event.currentTarget.valueAsNumber)} onBlur={finishPomodoroNumberEdit} />
        </label>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>Automatically start break after focus</span>
          <input type="checkbox" aria-label="Automatically start break after focus" checked={preferences.pomodoro.autoStartBreakAfterFocus} onChange={(event) => updatePomodoroBoolean('autoStartBreakAfterFocus', event.target.checked)} />
        </label>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>Automatically start next focus after break</span>
          <input type="checkbox" aria-label="Automatically start next focus after break" checked={preferences.pomodoro.autoStartFocusAfterBreak} onChange={(event) => updatePomodoroBoolean('autoStartFocusAfterBreak', event.target.checked)} />
        </label>
      </section>

      <section className="timetag-settings-group" aria-labelledby="timetag-settings-deadline-mode">
        <h5 className={styles.subheading} id="timetag-settings-deadline-mode">Deadline</h5>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>
            Show overdue time
            <small>{preferences.deadlineAllowOverdue ? 'Shows how far past the deadline an active task is.' : 'Stops at 00:00.'}</small>
          </span>
          <input type="checkbox" aria-label="Show overdue time" checked={preferences.deadlineAllowOverdue} onChange={(event) => onChange({ ...preferences, deadlineAllowOverdue: event.target.checked })} />
        </label>
      </section>
    </section>
  );
}
