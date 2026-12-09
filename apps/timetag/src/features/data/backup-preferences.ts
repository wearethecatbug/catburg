import { DEADLINE_PRESETS, DURATION_PRESETS, POMODORO_PRESETS } from '@/domain/timer.presets';
import { TIMER_RUNTIME_STORAGE_KEY } from '@/domain/timer.runtime';
import { AUDIO_PREFERENCES_STORAGE_KEY } from '@/features/audio/audio-preferences';

const APPEARANCE_STORAGE_KEY = 'timetag-theme';
const DENSITY_STORAGE_KEY = 'timetag-density';
const NIGHT_SHIFT_LAMP_STORAGE_KEY = 'timetag-night-shift-lamp';
const ANIMATIONS_STORAGE_KEY = 'timetag-animations';
const DEFAULT_DURATION_STORAGE_KEY = 'timetag-default-duration-minutes';
const AUTO_START_NEW_TASKS_STORAGE_KEY = 'timetag-auto-start-new-tasks';
const TIMER_MODE_PREFERENCES_STORAGE_KEY = 'timetag-timer-mode-preferences';
const TIMER_PRESET_SETTINGS_STORAGE_KEY = 'timetag-timer-preset-settings';
const NOTIFICATION_PREFERENCES_STORAGE_KEY = 'timetag-notification-preferences';

export const PLANNER_PREFERENCE_KEYS = [
  APPEARANCE_STORAGE_KEY,
  DENSITY_STORAGE_KEY,
  NIGHT_SHIFT_LAMP_STORAGE_KEY,
  ANIMATIONS_STORAGE_KEY,
  DEFAULT_DURATION_STORAGE_KEY,
  AUTO_START_NEW_TASKS_STORAGE_KEY,
  TIMER_MODE_PREFERENCES_STORAGE_KEY,
  TIMER_PRESET_SETTINGS_STORAGE_KEY,
  NOTIFICATION_PREFERENCES_STORAGE_KEY,
] as const;

/** The only keys a confirmed planner-preferences reset may replace. */
export const PLANNER_PREFERENCE_RESET_KEYS = [
  ...PLANNER_PREFERENCE_KEYS,
  TIMER_RUNTIME_STORAGE_KEY,
  AUDIO_PREFERENCES_STORAGE_KEY,
] as const;

export type PlannerPreferenceKey = (typeof PLANNER_PREFERENCE_KEYS)[number];
export type PortablePlannerPreferences = Record<PlannerPreferenceKey, string | null>;

const appearances = new Set(['system', 'classic-light', 'classic-dark', 'airy-pink', 'night-shift']);
const densities = new Set(['comfortable', 'compact']);
const toggles = new Set(['on', 'off']);
const durationValues = new Set(DURATION_PRESETS.map((preset) => String(preset.minutes)));
const durationNumbers = new Set([...durationValues].map(Number));
const pomodoroIds = new Set<string>(POMODORO_PRESETS.map((preset) => preset.id));
const deadlineIds = new Set<string>(DEADLINE_PRESETS.map((preset) => preset.id));
const alertKinds = ['timer-ended', 'pomodoro-break-ended', 'reminder-due'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isIntegerIn(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function parseJson(value: string): unknown | null {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isTimerModePreferences(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ['durationAllowOverdue', 'deadlineAllowOverdue', 'pomodoro'])) return false;
  if (typeof value.durationAllowOverdue !== 'boolean' || typeof value.deadlineAllowOverdue !== 'boolean' || !isRecord(value.pomodoro)) return false;
  const pomodoro = value.pomodoro;
  return hasOnlyKeys(pomodoro, [
    'cycles',
    'workDurationMin',
    'shortBreakMin',
    'longBreakMin',
    'autoStartBreakAfterFocus',
    'autoStartFocusAfterBreak',
  ]) &&
    isIntegerIn(pomodoro.cycles, 1, 10) &&
    isIntegerIn(pomodoro.workDurationMin, 1, 60) &&
    isIntegerIn(pomodoro.shortBreakMin, 1, 30) &&
    isIntegerIn(pomodoro.longBreakMin, 1, 60) &&
    typeof pomodoro.autoStartBreakAfterFocus === 'boolean' &&
    typeof pomodoro.autoStartFocusAfterBreak === 'boolean';
}

function isUniqueSubset(value: unknown, allowed: ReadonlySet<unknown>): boolean {
  return Array.isArray(value) && value.every((entry) => allowed.has(entry)) && new Set(value).size === value.length;
}

function isTimerPresetSettings(value: unknown, durationMinutes: number): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ['hiddenDurationMinutes', 'pomodoro', 'deadline'])) return false;
  if (!isUniqueSubset(value.hiddenDurationMinutes, durationNumbers) ||
    !Array.isArray(value.hiddenDurationMinutes) ||
    value.hiddenDurationMinutes.includes(durationMinutes) ||
    !isRecord(value.pomodoro) ||
    !isRecord(value.deadline)) return false;

  const pomodoro = value.pomodoro;
  const deadline = value.deadline;
  if (!hasOnlyKeys(pomodoro, ['defaultId', 'hiddenIds']) ||
    !hasOnlyKeys(deadline, ['defaultId', 'hiddenIds']) ||
    typeof pomodoro.defaultId !== 'string' ||
    typeof deadline.defaultId !== 'string' ||
    !pomodoroIds.has(pomodoro.defaultId) ||
    !deadlineIds.has(deadline.defaultId) ||
    !isUniqueSubset(pomodoro.hiddenIds, pomodoroIds) ||
    !isUniqueSubset(deadline.hiddenIds, deadlineIds) ||
    !Array.isArray(pomodoro.hiddenIds) ||
    !Array.isArray(deadline.hiddenIds)) return false;

  return !pomodoro.hiddenIds.includes(pomodoro.defaultId) &&
    !deadline.hiddenIds.includes(deadline.defaultId);
}

function isNotificationPreferences(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ['alerts', 'focusMode']) || typeof value.focusMode !== 'boolean' || !isRecord(value.alerts)) return false;
  const alerts = value.alerts;
  if (!hasOnlyKeys(alerts, alertKinds)) return false;
  return alertKinds.every((kind) => {
    const alert = alerts[kind];
    return isRecord(alert) &&
      hasOnlyKeys(alert, ['visual', 'sound', 'system']) &&
      typeof alert.visual === 'boolean' &&
      typeof alert.sound === 'boolean' &&
      typeof alert.system === 'boolean';
  });
}

function isRawPreference(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

/**
 * Validates only values that the current TimeTag settings owners can author.
 * Missing keys are represented by null and preserve the owners' established
 * default-on-hydration behavior.
 */
export function validatePlannerPreferences(value: unknown): value is PortablePlannerPreferences {
  if (!isRecord(value) || !hasOnlyKeys(value, PLANNER_PREFERENCE_KEYS) ||
    !PLANNER_PREFERENCE_KEYS.every((key) => isRawPreference(value[key]))) return false;
  const raw = value as Record<PlannerPreferenceKey, string | null>;

  const duration = raw[DEFAULT_DURATION_STORAGE_KEY];
  const durationMinutes = duration === null ? 25 : durationValues.has(duration) ? Number(duration) : null;
  if (durationMinutes === null) return false;

  const appearance = raw[APPEARANCE_STORAGE_KEY];
  const density = raw[DENSITY_STORAGE_KEY];
  const lamp = raw[NIGHT_SHIFT_LAMP_STORAGE_KEY];
  const animations = raw[ANIMATIONS_STORAGE_KEY];
  const autoStart = raw[AUTO_START_NEW_TASKS_STORAGE_KEY];
  const timerMode = raw[TIMER_MODE_PREFERENCES_STORAGE_KEY];
  const timerPresets = raw[TIMER_PRESET_SETTINGS_STORAGE_KEY];
  const notifications = raw[NOTIFICATION_PREFERENCES_STORAGE_KEY];

  return (appearance === null || appearances.has(appearance)) &&
    (density === null || densities.has(density)) &&
    (lamp === null || toggles.has(lamp)) &&
    (animations === null || toggles.has(animations)) &&
    (autoStart === null || toggles.has(autoStart)) &&
    (timerMode === null || isTimerModePreferences(parseJson(timerMode))) &&
    (timerPresets === null || isTimerPresetSettings(parseJson(timerPresets), durationMinutes)) &&
    (notifications === null || isNotificationPreferences(parseJson(notifications)));
}
