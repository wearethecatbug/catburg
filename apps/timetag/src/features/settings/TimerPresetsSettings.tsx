'use client';
import { DEADLINE_PRESETS, DURATION_PRESETS, POMODORO_PRESETS, getVisibleDeadlinePresets, getVisibleDurationPresets, getVisiblePomodoroPresets, setDeadlineDefaultPreset, setPomodoroDefaultPreset, setPresetVisibility, type DeadlinePresetId, type PomodoroPresetId, type TimerPresetSettings } from '@/domain/timer.presets';
import type { TimerModePreferences } from '@/features/theme/useThemePreference';
import styles from './TimerPresetsSettings.module.css';

interface Props {
  defaultDurationMin: number;
  settings: TimerPresetSettings;
  modePreferences: TimerModePreferences;
  onDurationChange: (minutes: number) => void;
  onSettingsChange: (value: TimerPresetSettings) => void;
  onModePreferencesChange: (value: TimerModePreferences) => void;
}

interface VisibilityGroupProps {
  label: string;
  entries: readonly { id: string | number; label: string }[];
  id: string;
  visible: ReadonlySet<string | number>;
  protectedId: string | number;
  protectedLabel?: string;
  onChange: (id: string | number, checked: boolean) => void;
}

function VisibilityGroup({ label, entries, id, visible, onChange, protectedId, protectedLabel = 'Default' }: VisibilityGroupProps) {
  return (
    <fieldset className={styles.group} aria-labelledby={id}>
      <legend id={id}>{label}</legend>
      {entries.map((entry) => {
        const locked = entry.id === protectedId;
        return (
          <label key={String(entry.id)} className={styles.option}>
            <input type="checkbox" checked={visible.has(entry.id)} disabled={locked} tabIndex={locked ? -1 : undefined} aria-label={`${entry.label} visible`} onChange={(event) => onChange(entry.id, event.target.checked)} />
            <span>{entry.label}</span>
            {locked && <small>{protectedLabel}</small>}
          </label>
        );
      })}
    </fieldset>
  );
}

export function TimerPresetsSettings({ defaultDurationMin, settings, modePreferences, onDurationChange, onSettingsChange, onModePreferencesChange }: Props) {
  const durationVisible = new Set(getVisibleDurationPresets(settings, defaultDurationMin).map((preset) => preset.minutes));
  const pomodoroVisible = new Set(getVisiblePomodoroPresets(settings).map((preset) => preset.id));
  const deadlineVisible = new Set(getVisibleDeadlinePresets(settings).map((preset) => preset.id));
  const selectedPomodoroPreset = POMODORO_PRESETS.find((preset) => preset.id === settings.pomodoro.defaultId);
  const isPomodoroDefaultCurrent = selectedPomodoroPreset?.cycles === modePreferences.pomodoro.cycles &&
    selectedPomodoroPreset.workDurationMin === modePreferences.pomodoro.workDurationMin &&
    selectedPomodoroPreset.shortBreakMin === modePreferences.pomodoro.shortBreakMin &&
    selectedPomodoroPreset.longBreakMin === modePreferences.pomodoro.longBreakMin;
  const selectPomodoroDefault = (id: PomodoroPresetId) => {
    const preset = POMODORO_PRESETS.find((item) => item.id === id);
    if (!preset) return;
    onSettingsChange(setPomodoroDefaultPreset(settings, preset.id));
    onModePreferencesChange({ ...modePreferences, pomodoro: { ...modePreferences.pomodoro, cycles: preset.cycles, workDurationMin: preset.workDurationMin, shortBreakMin: preset.shortBreakMin, longBreakMin: preset.longBreakMin } });
  };

  return <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-presets"><h4 id="timetag-settings-timer-presets">Presets</h4>
    <label className="timetag-settings-row"><span>Default Duration preset</span><select aria-label="Default Duration preset" value={defaultDurationMin} onChange={(event) => onDurationChange(Number(event.currentTarget.value))}>{DURATION_PRESETS.map((preset) => <option key={preset.minutes} value={preset.minutes}>{preset.label}</option>)}</select></label>
    <VisibilityGroup label="Visible duration presets" id="timetag-visible-duration-presets" entries={DURATION_PRESETS.map((preset) => ({ id: preset.minutes, label: preset.label }))} visible={durationVisible} protectedId={defaultDurationMin} onChange={(id, checked) => onSettingsChange(setPresetVisibility(settings, 'duration', Number(id), checked, defaultDurationMin))} />
    <label className="timetag-settings-row"><span>Default Pomodoro preset</span><select aria-label="Default Pomodoro preset" value={isPomodoroDefaultCurrent ? settings.pomodoro.defaultId : ''} onChange={(event) => selectPomodoroDefault(event.currentTarget.value as PomodoroPresetId)}>{!isPomodoroDefaultCurrent && <option value="" disabled>Custom</option>}{POMODORO_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></label>
    <VisibilityGroup label="Visible Pomodoro presets" id="timetag-visible-pomodoro-presets" entries={POMODORO_PRESETS} visible={pomodoroVisible} protectedId={settings.pomodoro.defaultId} protectedLabel={isPomodoroDefaultCurrent ? 'Default' : 'Last selected'} onChange={(id, checked) => onSettingsChange(setPresetVisibility(settings, 'pomodoro', id as PomodoroPresetId, checked, defaultDurationMin))} />
    <label className="timetag-settings-row"><span>Default Deadline preset</span><select aria-label="Default Deadline preset" value={settings.deadline.defaultId} onChange={(event) => onSettingsChange(setDeadlineDefaultPreset(settings, event.currentTarget.value as DeadlinePresetId))}>{DEADLINE_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></label>
    <VisibilityGroup label="Visible Deadline presets" id="timetag-visible-deadline-presets" entries={DEADLINE_PRESETS} visible={deadlineVisible} protectedId={settings.deadline.defaultId} onChange={(id, checked) => onSettingsChange(setPresetVisibility(settings, 'deadline', id as DeadlinePresetId, checked, defaultDurationMin))} />
  </section>;
}
