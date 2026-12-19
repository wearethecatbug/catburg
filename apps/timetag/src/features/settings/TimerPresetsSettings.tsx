'use client';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DEADLINE_PRESETS, DURATION_PRESETS, POMODORO_PRESETS, addCustomDurationPreset, getVisibleDeadlinePresets, getVisibleDurationPresets, getVisiblePomodoroPresets, removeCustomDurationPreset, setCustomDurationVisibility, setDeadlineDefaultPreset, setPomodoroDefaultPreset, setPresetVisibility, type DeadlinePresetId, type PomodoroPreset, type PomodoroPresetId, type TimerPresetSettings } from '@/domain/timer.presets';
import type { TimerModePreferences, TimerPresetSettingsUpdate } from '@/features/theme/useThemePreference';
import styles from './TimerPresetsSettings.module.css';
import { customDurationPresetLabel, deadlinePresetLabel, durationPresetLabel, pomodoroPresetLabel } from '@/features/language/presetLabels';

interface Props {
  defaultDurationMin: number;
  settings: TimerPresetSettings;
  modePreferences: TimerModePreferences;
  onDurationChange: (minutes: number) => void;
  onSettingsChange: (update: TimerPresetSettingsUpdate) => void;
  // A selected default can seed new, untouched composers. Custom values remain
  // authoritative when they no longer match the previously selected default.
  onModePreferencesChange: (value: TimerModePreferences) => void;
  mode?: 'duration' | 'pomodoro' | 'deadline';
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

function VisibilityGroup({ label, entries, id, visible, onChange, protectedId, protectedLabel }: VisibilityGroupProps) {
  const { t } = useTranslation();
  return (
    <fieldset id={`${id}-group`} className={styles.group} aria-labelledby={id} tabIndex={-1}>
      <legend id={id}>{label}</legend>
      {entries.map((entry) => {
        const locked = entry.id === protectedId;
        return (
          <label key={String(entry.id)} className={styles.option}>
            <input type="checkbox" checked={visible.has(entry.id)} disabled={locked} tabIndex={locked ? -1 : undefined} aria-label={t('timerPresets.presetVisibility', { label: entry.label })} onChange={(event) => onChange(entry.id, event.target.checked)} />
            <span>{entry.label}</span>
            {locked && <small>{protectedLabel}</small>}
          </label>
        );
      })}
    </fieldset>
  );
}

export function TimerPresetsSettings({ defaultDurationMin, settings, modePreferences, onDurationChange, onSettingsChange, onModePreferencesChange, mode }: Props) {
  const { t } = useTranslation();
  const pomodoroPresetSelectRef = useRef<HTMLSelectElement>(null);
  const [customMinutes, setCustomMinutes] = useState('');
  const [customError, setCustomError] = useState<'invalid' | 'duplicate' | null>(null);
  const durationVisible = new Set(getVisibleDurationPresets(settings, defaultDurationMin).map((preset) => preset.minutes));
  const durationEntries = DURATION_PRESETS.map((preset) => ({ id: preset.minutes, label: durationPresetLabel(t, preset.minutes) }));
  const pomodoroEntries = POMODORO_PRESETS.map((preset) => ({ ...preset, label: pomodoroPresetLabel(t, preset) }));
  const deadlineEntries = DEADLINE_PRESETS.map((preset) => ({ ...preset, label: deadlinePresetLabel(t, preset) }));
  const pomodoroVisible = new Set(getVisiblePomodoroPresets(settings).map((preset) => preset.id));
  const deadlineVisible = new Set(getVisibleDeadlinePresets(settings).map((preset) => preset.id));
  const selectedPomodoroPreset = POMODORO_PRESETS.find((preset) => preset.id === settings.pomodoro.defaultId);
  const isPomodoroDefaultCurrent = selectedPomodoroPreset?.cycles === modePreferences.pomodoro.cycles &&
    selectedPomodoroPreset.workDurationMin === modePreferences.pomodoro.workDurationMin &&
    selectedPomodoroPreset.shortBreakMin === modePreferences.pomodoro.shortBreakMin &&
    selectedPomodoroPreset.longBreakMin === modePreferences.pomodoro.longBreakMin;
  const formatFocusSummary = (cycles: number, workDurationMin: number) => {
    const totalMinutes = cycles * workDurationMin;
    const hours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;
    return hours > 0
      ? t('timerPresets.workSummary', { cycles, minutes: workDurationMin, hours, remainingMinutes })
      : t('timerPresets.workSummaryMinutes', { cycles, minutes: workDurationMin, totalMinutes });
  };
  const applyPomodoroPreset = (preset: PomodoroPreset) => {
    onModePreferencesChange({
      ...modePreferences,
      pomodoro: {
        ...modePreferences.pomodoro,
        cycles: preset.cycles,
        workDurationMin: preset.workDurationMin,
        shortBreakMin: preset.shortBreakMin,
        longBreakMin: preset.longBreakMin,
      },
    });
  };
  const selectPomodoroDefault = (id: PomodoroPresetId) => {
    const preset = POMODORO_PRESETS.find((item) => item.id === id);
    if (!preset) return;
    const currentMatchesPreviousPreset = isPomodoroDefaultCurrent;
    onSettingsChange((current) => setPomodoroDefaultPreset(current, preset.id));
    if (currentMatchesPreviousPreset) {
      applyPomodoroPreset(preset);
    }
  };
  const applySelectedPomodoroPreset = () => {
    if (!selectedPomodoroPreset) return;
    applyPomodoroPreset(selectedPomodoroPreset);
    requestAnimationFrame(() => pomodoroPresetSelectRef.current?.focus());
  };
  const addCustom = () => {
    const minutes = Math.round(Number(customMinutes) * 10) / 10;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 525_600 || Math.abs(minutes * 10 - Math.round(minutes * 10)) > 1e-8) { setCustomError('invalid'); return; }
    if ([...DURATION_PRESETS, ...(settings.customDurationPresets ?? [])].some((preset) => preset.minutes === minutes)) { setCustomError('duplicate'); return; }
    const preset = { id: `duration-${Date.now()}`, minutes };
    onSettingsChange((current, activeDurationMinutes) => addCustomDurationPreset(current, preset, activeDurationMinutes));
    setCustomMinutes('');
    setCustomError(null);
  };

  return <section className="timetag-settings-group" aria-labelledby="timetag-settings-timer-presets"><h4 id="timetag-settings-timer-presets">{t('settings.timerTabs.presets')}</h4>
    {(mode === undefined || mode === 'duration') && <><label className="timetag-settings-row"><span><strong>{t('settings.defaultDuration')}</strong><small>{durationPresetLabel(t, defaultDurationMin)}</small></span><select aria-label={t('settings.defaultDuration')} value={defaultDurationMin} onChange={(event) => onDurationChange(Number(event.currentTarget.value))}>{durationEntries.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></label>
    <VisibilityGroup label={t('timerPresets.visibleDuration')} id="timetag-visible-duration-presets" entries={durationEntries} visible={durationVisible} protectedId={defaultDurationMin} protectedLabel={t('timerPresets.defaultLabel')} onChange={(id, checked) => onSettingsChange((current, activeDurationMinutes) => setPresetVisibility(current, 'duration', Number(id), checked, activeDurationMinutes))} />
    <fieldset className={styles.group} aria-labelledby="timetag-custom-duration-presets"><legend id="timetag-custom-duration-presets">{t('timerPresets.customDuration')}</legend>
      {(settings.customDurationPresets ?? []).map((preset) => { const label = customDurationPresetLabel(t, preset); return <div key={preset.id} className={styles.option}><label><input type="checkbox" checked={!(settings.hiddenCustomDurationIds ?? []).includes(preset.id)} onChange={(event) => { const visible = event.currentTarget.checked; onSettingsChange((current, activeDurationMinutes) => setCustomDurationVisibility(current, preset.id, visible, activeDurationMinutes)); }} /> <span>{label}</span></label><button type="button" onClick={() => onSettingsChange((current, activeDurationMinutes) => removeCustomDurationPreset(current, preset.id, activeDurationMinutes))} aria-label={t('timerPresets.removePreset', { label })}>{t('common.delete')}</button></div>; })}
      <div className={styles.customEditor}><label>{t('timerPresets.minutes')}<input value={customMinutes} inputMode="decimal" type="number" min="0.1" max="525600" step="0.1" onChange={(event) => { setCustomMinutes(event.target.value); setCustomError(null); }} aria-invalid={customError ? true : undefined} /></label><button type="button" onClick={addCustom}>{t('timerPresets.addPreset')}</button></div>
      {customError && <p className={styles.error} role="alert">{t(customError === 'invalid' ? 'timerPresets.invalidCustomDuration' : 'timerPresets.duplicateDuration')}</p>}
    </fieldset></>}
    {(mode === undefined || mode === 'pomodoro') && <><label className="timetag-settings-row"><span><strong>{t('timerPresets.defaultPomodoro')}</strong><small>{isPomodoroDefaultCurrent ? pomodoroPresetLabel(t, selectedPomodoroPreset!) : t('timerPresets.customLabel')}</small></span><select ref={pomodoroPresetSelectRef} aria-label={t('timerPresets.defaultPomodoro')} value={settings.pomodoro.defaultId} onChange={(event) => selectPomodoroDefault(event.currentTarget.value as PomodoroPresetId)}>{pomodoroEntries.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></label>
    {selectedPomodoroPreset && <section className={styles.preview} aria-label={t('timerPresets.defaultPomodoro')}>
      <strong>{t('timerPresets.defaultLabel')}: {pomodoroPresetLabel(t, selectedPomodoroPreset)}</strong>
      <output>{formatFocusSummary(selectedPomodoroPreset.cycles, selectedPomodoroPreset.workDurationMin)}</output>
      {!isPomodoroDefaultCurrent && <small>{t('timerPresets.customLabel')}: {formatFocusSummary(modePreferences.pomodoro.cycles, modePreferences.pomodoro.workDurationMin)}</small>}
      {!isPomodoroDefaultCurrent && <button type="button" className={styles.applyPreset} onClick={applySelectedPomodoroPreset}>{t('timerPresets.applyPomodoroPreset')}</button>}
    </section>}
    <VisibilityGroup label={t('timerPresets.visiblePomodoro')} id="timetag-visible-pomodoro-presets" entries={pomodoroEntries} visible={pomodoroVisible} protectedId={settings.pomodoro.defaultId} protectedLabel={isPomodoroDefaultCurrent ? t('timerPresets.defaultLabel') : t('timerPresets.lastSelected')} onChange={(id, checked) => onSettingsChange((current, activeDurationMinutes) => setPresetVisibility(current, 'pomodoro', id as PomodoroPresetId, checked, activeDurationMinutes))} /></>}
    {(mode === undefined || mode === 'deadline') && <><label className="timetag-settings-row"><span><strong>{t('timerPresets.defaultDeadline')}</strong><small>{deadlineEntries.find((preset) => preset.id === settings.deadline.defaultId)?.label}</small></span><select aria-label={t('timerPresets.defaultDeadline')} value={settings.deadline.defaultId} onChange={(event) => { const id = event.currentTarget.value as DeadlinePresetId; onSettingsChange((current) => setDeadlineDefaultPreset(current, id)); }}>{deadlineEntries.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></label>
    <VisibilityGroup label={t('timerPresets.visibleDeadline')} id="timetag-visible-deadline-presets" entries={deadlineEntries} visible={deadlineVisible} protectedId={settings.deadline.defaultId} protectedLabel={t('timerPresets.defaultLabel')} onChange={(id, checked) => onSettingsChange((current, activeDurationMinutes) => setPresetVisibility(current, 'deadline', id as DeadlinePresetId, checked, activeDurationMinutes))} /></>}
  </section>;
}
