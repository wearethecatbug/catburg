import type { TimerRuntime } from '@/domain/timer.runtime';
import { useTranslation } from 'react-i18next';
import { useRegionalPreferences } from './useRegionalPreferences';

interface TimerRuntimeSettingsProps {
  timerRuntime: TimerRuntime;
  onChange: (value: TimerRuntime) => void;
  autoStartNewTasks: boolean;
  onAutoStartNewTasksChange: (enabled: boolean) => void;
}

/** Controls how concurrently running working timers behave across workspaces. */
export function TimerRuntimeSettings({ timerRuntime, onChange, autoStartNewTasks, onAutoStartNewTasksChange }: TimerRuntimeSettingsProps) {
  const { t } = useTranslation();
  const text = (key: string) => t(`settingsText.runtime.${key}`);
  const {
    newTaskDefaultMode,
    ready: regionalPreferencesReady,
    storageError,
    setNewTaskDefaultMode,
  } = useRegionalPreferences();
  return (
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-runtime">
      <h4 id="timetag-settings-timer-runtime">{text('title')}</h4>
      <label className="timetag-settings-row timetag-settings-toggle">
        <span><strong>{t('settings.autoStart')}</strong><small>{t('settings.autoStartHint')}</small></span>
        <input type="checkbox" checked={autoStartNewTasks} onChange={(event) => onAutoStartNewTasksChange(event.target.checked)} />
      </label>
      <label className="timetag-settings-row" htmlFor="timetag-new-task-default-mode">
        <span>
          <strong id="timetag-new-task-default-mode-label">{t('settings.newTaskMode')}</strong>
          <small id="timetag-new-task-default-mode-hint">{t('settings.newTaskModeHint')}</small>
        </span>
        <select
          id="timetag-new-task-default-mode"
          value={newTaskDefaultMode}
          disabled={!regionalPreferencesReady}
          aria-labelledby="timetag-new-task-default-mode-label"
          aria-describedby="timetag-new-task-default-mode-hint"
          onChange={(event) => setNewTaskDefaultMode(
            event.target.value === 'pomodoro' || event.target.value === 'deadline' ? event.target.value : 'duration',
          )}
        >
          <option value="duration">{t('settingsText.mode.duration')}</option>
          <option value="pomodoro">{t('settingsText.mode.pomodoro')}</option>
          <option value="deadline">{t('settingsText.mode.deadline')}</option>
        </select>
      </label>
      {storageError && <p role="status" className="timetag-settings-hint">{t('settings.preferencesSaveFailed')}</p>}
      <fieldset className="timetag-settings-group" aria-label={text('concurrency')}>
        <label className="timetag-settings-row" htmlFor="timetag-timer-runtime-one">
          <span>
            <strong id="timetag-timer-runtime-one-label">{text('one')}</strong>
            <small id="timetag-timer-runtime-one-help">{text('oneHelp')}</small>
          </span>
          <input
            id="timetag-timer-runtime-one"
            type="radio"
            name="timetag-timer-runtime"
            value="one"
            checked={timerRuntime === 'one'}
            aria-labelledby="timetag-timer-runtime-one-label"
            aria-describedby="timetag-timer-runtime-one-help"
            onChange={() => onChange('one')}
          />
        </label>
        <label className="timetag-settings-row" htmlFor="timetag-timer-runtime-multiple">
          <span>
            <strong id="timetag-timer-runtime-multiple-label">{text('multiple')}</strong>
            <small id="timetag-timer-runtime-multiple-help">{text('multipleHelp')}</small>
          </span>
          <input
            id="timetag-timer-runtime-multiple"
            type="radio"
            name="timetag-timer-runtime"
            value="multiple"
            checked={timerRuntime === 'multiple'}
            aria-labelledby="timetag-timer-runtime-multiple-label"
            aria-describedby="timetag-timer-runtime-multiple-help"
            onChange={() => onChange('multiple')}
          />
        </label>
      </fieldset>
    </section>
  );
}
