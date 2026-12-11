import type { TFunction } from 'i18next';
import type { CustomDurationPreset, DeadlinePreset, PomodoroPreset } from '@/domain/timer.presets';

/** Localizes only catalog entries; user-authored preset labels remain untouched. */
export function durationPresetLabel(t: TFunction, minutes: number) {
  if (minutes % 1440 === 0) return t('durationPicker.stockDay', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('durationPicker.stockHour', { count: minutes / 60 });
  return t('durationPicker.stockMinutes', { count: minutes });
}

/** Imported and user-authored labels are durable; generated labels follow locale. */
export function customDurationPresetLabel(t: TFunction, preset: CustomDurationPreset) {
  return preset.label ?? durationPresetLabel(t, preset.minutes);
}

export function pomodoroPresetLabel(t: TFunction, preset: PomodoroPreset) {
  const names: Record<PomodoroPreset['id'], string> = { classic: 'classic', focus: 'focus', extended: 'extended', quick: 'quick' };
  return `${t(`timerPresets.pomodoro.${names[preset.id]}`)} (${preset.cycles}×${preset.workDurationMin})`;
}

export function deadlinePresetLabel(t: TFunction, preset: DeadlinePreset) {
  return t('durationPicker.stockDay', { count: preset.days });
}
