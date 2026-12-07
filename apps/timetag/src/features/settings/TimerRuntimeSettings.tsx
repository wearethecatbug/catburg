import type { TimerRuntime } from '@/domain/timer.runtime';

interface TimerRuntimeSettingsProps {
  timerRuntime: TimerRuntime;
  onChange: (value: TimerRuntime) => void;
}

/** Controls how concurrently running working timers behave across workspaces. */
export function TimerRuntimeSettings({ timerRuntime, onChange }: TimerRuntimeSettingsProps) {
  return (
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-runtime">
      <h4 id="timetag-settings-timer-runtime">Runtime</h4>
      <fieldset className="timetag-settings-group" aria-label="Working timer concurrency">
        <div className="timetag-settings-row">
          <span>
            <label id="timetag-timer-runtime-one-label" htmlFor="timetag-timer-runtime-one">One timer</label>
            <small id="timetag-timer-runtime-one-help">Starting a work timer pauses other running work timers.</small>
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
            <label id="timetag-timer-runtime-multiple-label" htmlFor="timetag-timer-runtime-multiple">Multiple timers</label>
            <small id="timetag-timer-runtime-multiple-help">Running work timers continue independently.</small>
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
