import type { AlertEventKind } from '@/features/notifications/notification-events';
import {
  DEFAULT_BUILTIN_SOUND_BY_EVENT,
  isBuiltinSoundId,
  type BuiltinSoundId,
} from './audio-catalog';

export const AUDIO_PREFERENCES_STORAGE_KEY = 'timetag-audio-preferences';
export const AUDIO_PREFERENCES_VERSION = 1 as const;

export type AudioSelection =
  | { kind: 'none' }
  | { kind: 'builtin'; id: BuiltinSoundId }
  | { kind: 'local'; id: string };
export interface LocalSoundMetadata {
  id: string;
  name: string;
}
export interface AudioPreferences {
  version: typeof AUDIO_PREFERENCES_VERSION;
  muted: boolean;
  volume: number;
  selections: Record<AlertEventKind, AudioSelection>;
  localSounds: LocalSoundMetadata[];
}

export const ALERT_EVENT_KINDS: readonly AlertEventKind[] = [
  'timer-ended',
  'pomodoro-break-ended',
  'reminder-due',
];

export const DEFAULT_AUDIO_PREFERENCES: AudioPreferences = {
  version: AUDIO_PREFERENCES_VERSION,
  muted: false,
  volume: 65,
  selections: {
    'timer-ended': {
      kind: 'builtin',
      id: DEFAULT_BUILTIN_SOUND_BY_EVENT['timer-ended'],
    },
    'pomodoro-break-ended': {
      kind: 'builtin',
      id: DEFAULT_BUILTIN_SOUND_BY_EVENT['pomodoro-break-ended'],
    },
    'reminder-due': {
      kind: 'builtin',
      id: DEFAULT_BUILTIN_SOUND_BY_EVENT['reminder-due'],
    },
  },
  localSounds: [],
};

function localSound(value: unknown): LocalSoundMetadata | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { id?: unknown; name?: unknown };
  return typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.name === 'string' &&
    candidate.name.length > 0
    ? { id: candidate.id, name: candidate.name }
    : null;
}

function selection(value: unknown, fallback: AudioSelection): AudioSelection {
  if (!value || typeof value !== 'object') return fallback;
  const candidate = value as { kind?: unknown; id?: unknown };
  if (candidate.kind === 'none') return { kind: 'none' };
  if (candidate.kind === 'builtin' && isBuiltinSoundId(candidate.id))
    return { kind: 'builtin', id: candidate.id };
  if (
    candidate.kind === 'local' &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0
  )
    return { kind: 'local', id: candidate.id };
  return fallback;
}

/** Stable, defensive parser for localStorage and narrow unit tests. */
export function parseAudioPreferences(value: string | null): AudioPreferences {
  if (!value) return DEFAULT_AUDIO_PREFERENCES;
  try {
    const candidate = JSON.parse(value) as Partial<AudioPreferences>;
    if (!candidate || typeof candidate !== 'object')
      return DEFAULT_AUDIO_PREFERENCES;
    const incomingSelections = candidate.selections as
      | Partial<Record<AlertEventKind, unknown>>
      | undefined;
    const metadata = Array.isArray(candidate.localSounds)
      ? candidate.localSounds
          .map(localSound)
          .filter((item): item is LocalSoundMetadata => item !== null)
      : [];
    const selections = ALERT_EVENT_KINDS.reduce(
      (result, kind) => {
        const parsed = selection(
          incomingSelections?.[kind],
          DEFAULT_AUDIO_PREFERENCES.selections[kind],
        );
        // An asset can be missing while its durable selection still exists. Keep
        // that identifier so playback can use the event's safe built-in fallback.
        result[kind] = parsed;
        return result;
      },
      {} as Record<AlertEventKind, AudioSelection>,
    );
    return {
      version: AUDIO_PREFERENCES_VERSION,
      muted: typeof candidate.muted === 'boolean' ? candidate.muted : false,
      volume:
        typeof candidate.volume === 'number' &&
        Number.isInteger(candidate.volume) &&
        candidate.volume >= 0 &&
        candidate.volume <= 100
          ? candidate.volume
          : 65,
      selections,
      localSounds: metadata,
    };
  } catch {
    return DEFAULT_AUDIO_PREFERENCES;
  }
}

export function serializeAudioPreferences(
  preferences: AudioPreferences,
): string {
  return JSON.stringify(preferences);
}
