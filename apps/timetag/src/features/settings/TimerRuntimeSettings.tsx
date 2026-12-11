import type { TimerRuntime } from '@/domain/timer.runtime';
import { useTranslation } from 'react-i18next';

interface TimerRuntimeSettingsProps {
  timerRuntime: TimerRuntime;
  onChange: (value: TimerRuntime) => void;
}

/** Controls how concurrently running working timers behave across workspaces. */
export function TimerRuntimeSettings({ timerRuntime, onChange }: TimerRuntimeSettingsProps) {
  const { t } = useTranslation();
  const text = (key: string) => t(`settingsText.runtime.${key}`);
  return (
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-runtime">
      <h4 id="timetag-settings-timer-runtime">{text('title')}</h4>
      <fieldset className="timetag-settings-group" aria-label={text('concurrency')}>
        <div className="timetag-settings-row">
          <span>
            <label id="timetag-timer-runtime-one-label" htmlFor="timetag-timer-runtime-one">{text('one')}</label>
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
        </div>
        <div className="timetag-settings-row">
          <span>
            <label id="timetag-timer-runtime-multiple-label" htmlFor="timetag-timer-runtime-multiple">{text('multiple')}</label>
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
        </div>
      </fieldset>
    </section>
  );
}
