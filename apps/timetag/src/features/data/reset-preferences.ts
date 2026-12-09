import { AUDIO_PREFERENCES_STORAGE_KEY, DEFAULT_AUDIO_PREFERENCES, parseAudioPreferences, serializeAudioPreferences } from '@/features/audio/audio-preferences';
import { DEFAULT_TIMER_RUNTIME, TIMER_RUNTIME_STORAGE_KEY } from '@/domain/timer.runtime';
import { PLANNER_PREFERENCE_KEYS, PLANNER_PREFERENCE_RESET_KEYS } from './backup-preferences';
import { captureRestoreExpectation, isRestoreExpectationCurrent, type RestoreExpectation } from './portable-backup';
import {
  capturePlannerValuesExpectation,
  replacePlannerValues,
  type PlannerStoredValues,
  type PlannerValuesExpectation,
} from './planner-storage';

export { TIMER_RUNTIME_STORAGE_KEY } from '@/domain/timer.runtime';

export { PLANNER_PREFERENCE_RESET_KEYS } from './backup-preferences';

export type PreferenceResetExpectation = PlannerValuesExpectation & {
  content: RestoreExpectation;
};
export type PreferenceResetResult =
  | { ok: true }
  | { ok: false; reason: 'conflict' | 'storage' };

/**
 * Captures the exact raw preference state shown to the user before the
 * confirmation. A later semantic edit makes reset conflict instead of erasing
 * it. No task, workspace, reminder, or active timer key is included.
 */
export function capturePreferenceResetExpectation(): PreferenceResetExpectation {
  const preferences = capturePlannerValuesExpectation(PLANNER_PREFERENCE_RESET_KEYS);
  const content = captureRestoreExpectation();
  if (preferences.generation !== content.generation)
    throw new Error('Planner data changed while preferences were being read.');
  return { ...preferences, content };
}

function resetValues(values: PlannerStoredValues): PlannerStoredValues {
  const currentAudio = parseAudioPreferences(values[AUDIO_PREFERENCES_STORAGE_KEY] ?? null);
  return {
    ...Object.fromEntries(PLANNER_PREFERENCE_KEYS.map((key) => [key, null])),
    [TIMER_RUNTIME_STORAGE_KEY]: DEFAULT_TIMER_RUNTIME,
    [AUDIO_PREFERENCES_STORAGE_KEY]: serializeAudioPreferences({
      ...DEFAULT_AUDIO_PREFERENCES,
      // The reset returns audible defaults and built-in selections but keeps
      // registered MP3 metadata. IndexedDB bytes are never read or changed.
      localSounds: currentAudio.localSounds,
    }),
  };
}

/** Applies one durable preference-only transaction after explicit confirmation. */
export async function resetPlannerPreferences(
  expected: PreferenceResetExpectation,
): Promise<PreferenceResetResult> {
  return replacePlannerValues(expected, resetValues(expected.values), () => isRestoreExpectationCurrent(expected.content));
}
