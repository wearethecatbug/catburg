import type { AlertEventKind } from '@/features/notifications/notification-events';

export const BUILTIN_SOUND_IDS = ['chime', 'rise', 'tap'] as const;
export type BuiltinSoundId = (typeof BUILTIN_SOUND_IDS)[number];

export interface BuiltinSound {
  id: BuiltinSoundId;
  label: string;
  /** Original, small in-app Web Audio motifs. These are not sampled files. */
  notes: readonly { frequency: number; at: number; duration: number }[];
}

export const BUILTIN_SOUNDS: readonly BuiltinSound[] = [
  {
    id: 'chime',
    label: 'Soft Chime',
    notes: [
      { frequency: 659.25, at: 0, duration: 0.32 },
      { frequency: 783.99, at: 0.16, duration: 0.38 },
    ],
  },
  {
    id: 'rise',
    label: 'Rising Notes',
    notes: [
      { frequency: 440, at: 0, duration: 0.12 },
      { frequency: 554.37, at: 0.09, duration: 0.13 },
      { frequency: 659.25, at: 0.18, duration: 0.19 },
    ],
  },
  {
    id: 'tap',
    label: 'Gentle Tap',
    notes: [{ frequency: 587.33, at: 0, duration: 0.11 }],
  },
];

export const DEFAULT_BUILTIN_SOUND_BY_EVENT: Record<
  AlertEventKind,
  BuiltinSoundId
> = {
  'timer-ended': 'chime',
  'pomodoro-break-ended': 'rise',
  'reminder-due': 'tap',
};

export function isBuiltinSoundId(value: unknown): value is BuiltinSoundId {
  return (
    typeof value === 'string' &&
    (BUILTIN_SOUND_IDS as readonly string[]).includes(value)
  );
}

export function getBuiltinSound(id: BuiltinSoundId): BuiltinSound {
  return BUILTIN_SOUNDS.find((sound) => sound.id === id) ?? BUILTIN_SOUNDS[0];
}
