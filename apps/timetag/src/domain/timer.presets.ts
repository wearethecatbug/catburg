export type TimerPresetMode = 'duration' | 'pomodoro' | 'deadline';

export interface DurationPreset {
  minutes: number;
  label: string;
}

export interface PomodoroPreset {
  id: 'classic' | 'focus' | 'extended' | 'quick';
  label: string;
  cycles: number;
  workDurationMin: number;
  shortBreakMin: number;
  longBreakMin: number;
}

export interface DeadlinePreset {
  id: '1d' | '2d' | '5d' | '10d';
  label: string;
  days: number;
}

export const DURATION_PRESETS: readonly DurationPreset[] = [
  { minutes: 5, label: '5 min' },
  { minutes: 10, label: '10 min' },
  { minutes: 15, label: '15 min' },
  { minutes: 25, label: '25 min' },
  { minutes: 30, label: '30 min' },
  { minutes: 45, label: '45 min' },
  { minutes: 60, label: '1 hour' },
  { minutes: 1440, label: '1 day' },
  { minutes: 7200, label: '5 days' },
] as const;
export const POMODORO_PRESETS: readonly PomodoroPreset[] = [
  { id: 'classic', label: 'Classic (1×25)', cycles: 1, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 15 },
  { id: 'focus', label: 'Focus (2×25)', cycles: 2, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 15 },
  { id: 'extended', label: 'Extended (4×25)', cycles: 4, workDurationMin: 25, shortBreakMin: 5, longBreakMin: 15 },
  { id: 'quick', label: 'Quick (3×15)', cycles: 3, workDurationMin: 15, shortBreakMin: 3, longBreakMin: 10 },
] as const;
export const DEADLINE_PRESETS: readonly DeadlinePreset[] = [
  { id: '1d', label: '1 day', days: 1 },
  { id: '2d', label: '2 days', days: 2 },
  { id: '5d', label: '5 days', days: 5 },
  { id: '10d', label: '10 days', days: 10 },
] as const;
export type PomodoroPresetId = PomodoroPreset['id'];
export type DeadlinePresetId = DeadlinePreset['id'];
export interface TimerPresetSettings {
  hiddenDurationMinutes: number[];
  pomodoro: { defaultId: PomodoroPresetId; hiddenIds: PomodoroPresetId[] };
  deadline: { defaultId: DeadlinePresetId; hiddenIds: DeadlinePresetId[] };
}
export const DEFAULT_TIMER_PRESET_SETTINGS: TimerPresetSettings = {
  hiddenDurationMinutes: [],
  pomodoro: { defaultId: 'extended', hiddenIds: [] },
  deadline: { defaultId: '1d', hiddenIds: [] },
};
const durationSet = new Set(DURATION_PRESETS.map((preset) => preset.minutes));
const pomodoroSet = new Set(POMODORO_PRESETS.map((preset) => preset.id));
const deadlineSet = new Set(DEADLINE_PRESETS.map((preset) => preset.id));
function ids<T>(value: unknown, valid: Set<T>): T[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is T => valid.has(id as T)))];
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}
export function normalizeTimerPresetSettings(raw: unknown, activeDurationMinutes: number): TimerPresetSettings {
  const value = object(raw);
  const pomodoro = object(value.pomodoro);
  const deadline = object(value.deadline);
  const pomodoroDefault = pomodoroSet.has(pomodoro.defaultId as PomodoroPresetId) ? pomodoro.defaultId as PomodoroPresetId : 'extended';
  const deadlineDefault = deadlineSet.has(deadline.defaultId as DeadlinePresetId) ? deadline.defaultId as DeadlinePresetId : '1d';
  return {
    hiddenDurationMinutes: ids(value.hiddenDurationMinutes, durationSet).filter((minutes) => minutes !== activeDurationMinutes),
    pomodoro: { defaultId: pomodoroDefault, hiddenIds: ids(pomodoro.hiddenIds, pomodoroSet).filter((id) => id !== pomodoroDefault) },
    deadline: { defaultId: deadlineDefault, hiddenIds: ids(deadline.hiddenIds, deadlineSet).filter((id) => id !== deadlineDefault) },
  };
}
export function getVisibleDurationPresets(settings: TimerPresetSettings, activeDurationMinutes: number) {
  const hidden = normalizeTimerPresetSettings(settings, activeDurationMinutes).hiddenDurationMinutes;
  return DURATION_PRESETS.filter((preset) => !hidden.includes(preset.minutes));
}

export function getVisiblePomodoroPresets(settings: TimerPresetSettings) {
  return POMODORO_PRESETS.filter((preset) => !settings.pomodoro.hiddenIds.includes(preset.id) || preset.id === settings.pomodoro.defaultId);
}

export function getVisibleDeadlinePresets(settings: TimerPresetSettings) {
  return DEADLINE_PRESETS.filter((preset) => !settings.deadline.hiddenIds.includes(preset.id) || preset.id === settings.deadline.defaultId);
}
export function setPresetVisibility(settings: TimerPresetSettings, mode: TimerPresetMode, id: number | PomodoroPresetId | DeadlinePresetId, visible: boolean, activeDurationMinutes: number): TimerPresetSettings {
  const normalized = normalizeTimerPresetSettings(settings, activeDurationMinutes);
  if (mode === 'duration') {
    if (typeof id !== 'number' || !durationSet.has(id) || id === activeDurationMinutes) return normalized;
    const hidden = normalized.hiddenDurationMinutes;
    if (!visible && DURATION_PRESETS.filter((preset) => !hidden.includes(preset.minutes)).length <= 1) return normalized;
    return { ...normalized, hiddenDurationMinutes: visible ? hidden.filter((value) => value !== id) : [...hidden, id] };
  }
  if (typeof id !== 'string') return normalized;
  if (mode === 'pomodoro') {
    if (!pomodoroSet.has(id as PomodoroPresetId)) return normalized;
    const entry = normalized.pomodoro;
    if (id === entry.defaultId || (!visible && getVisiblePomodoroPresets(normalized).length <= 1)) return normalized;
    return { ...normalized, pomodoro: { defaultId: entry.defaultId, hiddenIds: visible ? entry.hiddenIds.filter((value) => value !== id) : [...entry.hiddenIds, id as PomodoroPresetId] } };
  }
  if (!deadlineSet.has(id as DeadlinePresetId)) return normalized;
  const entry = normalized.deadline;
  if (id === entry.defaultId || (!visible && getVisibleDeadlinePresets(normalized).length <= 1)) return normalized;
  return { ...normalized, deadline: { defaultId: entry.defaultId, hiddenIds: visible ? entry.hiddenIds.filter((value) => value !== id) : [...entry.hiddenIds, id as DeadlinePresetId] } };
}
export function setPomodoroDefaultPreset(settings: TimerPresetSettings, id: PomodoroPresetId) {
  if (!pomodoroSet.has(id)) return settings;
  return { ...settings, pomodoro: { defaultId: id, hiddenIds: settings.pomodoro.hiddenIds.filter((value) => value !== id) } };
}
export function setDeadlineDefaultPreset(settings: TimerPresetSettings, id: DeadlinePresetId) {
  if (!deadlineSet.has(id)) return settings;
  return { ...settings, deadline: { defaultId: id, hiddenIds: settings.deadline.hiddenIds.filter((value) => value !== id) } };
}
export function formatDeadlineLocalDateTime(days: number, now = new Date()) { const date = new Date(now); date.setDate(date.getDate() + days); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; }
