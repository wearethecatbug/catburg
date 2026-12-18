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
export const LANGUAGE_STORAGE_KEY = 'timetag-language';
export const WEEK_START_STORAGE_KEY = 'timetag-week-start';
export const NEW_TASK_DEFAULT_MODE_STORAGE_KEY = 'timetag-new-task-default-mode';

export type WeekStart = 'monday' | 'sunday';
export type NewTaskDefaultMode = 'duration' | 'pomodoro' | 'deadline';

export const DEFAULT_WEEK_START: WeekStart = 'monday';
export const DEFAULT_NEW_TASK_DEFAULT_MODE: NewTaskDefaultMode = 'duration';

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
  LANGUAGE_STORAGE_KEY,
  WEEK_START_STORAGE_KEY,
  NEW_TASK_DEFAULT_MODE_STORAGE_KEY,
] as const;

/** The only keys a confirmed planner-preferences reset may replace. */
export const PLANNER_PREFERENCE_RESET_KEYS = [
  ...PLANNER_PREFERENCE_KEYS,
  TIMER_RUNTIME_STORAGE_KEY,
  AUDIO_PREFERENCES_STORAGE_KEY,
] as const;

export type PlannerPreferenceKey = (typeof PLANNER_PREFERENCE_KEYS)[number];
export type PortablePlannerPreferences = Record<PlannerPreferenceKey, string | null>;
const PRE_LANGUAGE_PLANNER_PREFERENCE_KEYS = PLANNER_PREFERENCE_KEYS.filter((key) =>
  key !== LANGUAGE_STORAGE_KEY && key !== WEEK_START_STORAGE_KEY && key !== NEW_TASK_DEFAULT_MODE_STORAGE_KEY,
);
const PRE_REGIONAL_PREFERENCE_KEYS = PLANNER_PREFERENCE_KEYS.filter((key) =>
  key !== WEEK_START_STORAGE_KEY && key !== NEW_TASK_DEFAULT_MODE_STORAGE_KEY,
);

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
  if (!isRecord(value) || !hasOnlyKeys(value, ['hiddenDurationMinutes', 'customDurationPresets', 'hiddenCustomDurationIds', 'pomodoro', 'deadline'])) return false;
  if (!isUniqueSubset(value.hiddenDurationMinutes, durationNumbers) ||
    !Array.isArray(value.hiddenDurationMinutes) ||
    value.hiddenDurationMinutes.includes(durationMinutes) ||
    !isRecord(value.pomodoro) ||
    !isRecord(value.deadline)) return false;

  const customDurationPresets = value.customDurationPresets;
  const hiddenCustomDurationIds = value.hiddenCustomDurationIds;
  if (customDurationPresets !== undefined && (!Array.isArray(customDurationPresets) || customDurationPresets.some((preset) => !isRecord(preset) || !hasOnlyKeys(preset, ['id', 'label', 'minutes']) || typeof preset.id !== 'string' || !preset.id || (preset.label !== undefined && (typeof preset.label !== 'string' || !preset.label.trim())) || typeof preset.minutes !== 'number' || !Number.isFinite(preset.minutes) || preset.minutes <= 0 || preset.minutes > 525_600 || durationNumbers.has(preset.minutes) || Math.abs(preset.minutes * 10 - Math.round(preset.minutes * 10)) > 1e-8) || new Set(customDurationPresets.map((preset) => (preset as { id: string }).id)).size !== customDurationPresets.length || new Set(customDurationPresets.map((preset) => (preset as { minutes: number }).minutes)).size !== customDurationPresets.length)) return false;
  const customIds = new Set((customDurationPresets ?? []).map((preset) => (preset as { id: string }).id));
  if (hiddenCustomDurationIds !== undefined && !isUniqueSubset(hiddenCustomDurationIds, customIds)) return false;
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

export function readWeekStart(value: string | null): WeekStart {
  return value === 'sunday' ? 'sunday' : DEFAULT_WEEK_START;
}

export function readNewTaskDefaultMode(value: string | null): NewTaskDefaultMode {
  return value === 'pomodoro' || value === 'deadline' ? value : DEFAULT_NEW_TASK_DEFAULT_MODE;
}

function hasExactPreferenceShape(
  value: Record<string, unknown>,
  present: readonly PlannerPreferenceKey[],
  absent: readonly PlannerPreferenceKey[],
): boolean {
  return present.every((key) => isRawPreference(value[key])) &&
    absent.every((key) => !Object.prototype.hasOwnProperty.call(value, key));
}

/**
 * Before the language setting existed, an omitted duration meant 25 minutes.
 * The only incompatible current projection is the old saved visibility choice
 * that hides 30 minutes; current 30-minute defaults cannot hide themselves.
 */
export function hasHistoricalImplicitDurationPreference(value: unknown): boolean {
  if (!isRecord(value) || value[DEFAULT_DURATION_STORAGE_KEY] !== null || typeof value[TIMER_PRESET_SETTINGS_STORAGE_KEY] !== 'string') return false;
  const presets = parseJson(value[TIMER_PRESET_SETTINGS_STORAGE_KEY]);
  return isTimerPresetSettings(presets, 25) && !isTimerPresetSettings(presets, 30);
}

/**
 * Validates only values that the current TimeTag settings owners can author.
 * Missing keys are represented by null and preserve the owners' established
 * default-on-hydration behavior.
 */
export function normalizePlannerPreferences(value: unknown): PortablePlannerPreferences | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const recognizedKeys = keys.every((key) => PLANNER_PREFERENCE_KEYS.includes(key as PlannerPreferenceKey));
  const hasCurrentShape = hasExactPreferenceShape(value, PLANNER_PREFERENCE_KEYS, []);
  // Portable backups did not carry these fields before this settings release.
  // Accept the two complete historic projections only; a partial current
  // projection must not be silently mistaken for a valid older backup.
  const hasPreRegionalShape = hasExactPreferenceShape(value, PRE_REGIONAL_PREFERENCE_KEYS, [WEEK_START_STORAGE_KEY, NEW_TASK_DEFAULT_MODE_STORAGE_KEY]);
  const hasPreLanguageShape = hasExactPreferenceShape(value, PRE_LANGUAGE_PLANNER_PREFERENCE_KEYS, [LANGUAGE_STORAGE_KEY, WEEK_START_STORAGE_KEY, NEW_TASK_DEFAULT_MODE_STORAGE_KEY]);
  if (!recognizedKeys || (!hasCurrentShape && !hasPreRegionalShape && !hasPreLanguageShape)) return null;
  const raw = Object.fromEntries(PLANNER_PREFERENCE_KEYS.map((key) => [key, value[key] ?? null])) as PortablePlannerPreferences;
  // Before the language preference was added, an absent value represented the
  // 25-minute duration default. Materialize it so legacy preset visibility is
  // validated against the same active duration it had when exported.
  if (hasPreLanguageShape && raw[DEFAULT_DURATION_STORAGE_KEY] === null)
    raw[DEFAULT_DURATION_STORAGE_KEY] = '25';

  const duration = raw[DEFAULT_DURATION_STORAGE_KEY];
  const durationMinutes = duration === null ? 30 : durationValues.has(duration) ? Number(duration) : null;
  if (durationMinutes === null) return null;

  const appearance = raw[APPEARANCE_STORAGE_KEY];
  const density = raw[DENSITY_STORAGE_KEY];
  const lamp = raw[NIGHT_SHIFT_LAMP_STORAGE_KEY];
  const animations = raw[ANIMATIONS_STORAGE_KEY];
  const autoStart = raw[AUTO_START_NEW_TASKS_STORAGE_KEY];
  const timerMode = raw[TIMER_MODE_PREFERENCES_STORAGE_KEY];
  const timerPresets = raw[TIMER_PRESET_SETTINGS_STORAGE_KEY];
  const notifications = raw[NOTIFICATION_PREFERENCES_STORAGE_KEY];
  const language = raw[LANGUAGE_STORAGE_KEY];
  const weekStart = raw[WEEK_START_STORAGE_KEY];
  const newTaskDefaultMode = raw[NEW_TASK_DEFAULT_MODE_STORAGE_KEY];

  const valid = (appearance === null || appearances.has(appearance)) &&
    (density === null || densities.has(density)) &&
    (lamp === null || toggles.has(lamp)) &&
    (animations === null || toggles.has(animations)) &&
    (autoStart === null || toggles.has(autoStart)) &&
    (timerMode === null || isTimerModePreferences(parseJson(timerMode))) &&
    (timerPresets === null || isTimerPresetSettings(parseJson(timerPresets), durationMinutes)) &&
    (notifications === null || isNotificationPreferences(parseJson(notifications))) &&
    (language === null || language === 'en' || language === 'ru') &&
    (weekStart === null || weekStart === 'monday' || weekStart === 'sunday') &&
    (newTaskDefaultMode === null || newTaskDefaultMode === 'duration' || newTaskDefaultMode === 'pomodoro' || newTaskDefaultMode === 'deadline');
  return valid ? raw : null;
}

/**
 * Normalizes values read directly from local storage. This deliberately keeps
 * import validation strict: only a locally observed historical projection may
 * be reinterpreted, then the complete current representation is validated.
 */
export function normalizeStoredPlannerPreferences(value: unknown): PortablePlannerPreferences | null {
  const current = normalizePlannerPreferences(value);
  if (current || !isRecord(value) || !hasHistoricalImplicitDurationPreference(value)) return current;
  return normalizePlannerPreferences({ ...value, [DEFAULT_DURATION_STORAGE_KEY]: '25' });
}

export function validatePlannerPreferences(value: unknown): value is PortablePlannerPreferences {
  return normalizePlannerPreferences(value) !== null;
}
