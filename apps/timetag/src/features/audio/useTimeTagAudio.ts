'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AlertEventKind } from '@/features/notifications/notification-events';
import {
  DEFAULT_BUILTIN_SOUND_BY_EVENT,
  getBuiltinSound,
  type BuiltinSoundId,
} from './audio-catalog';
import {
  AUDIO_PREFERENCES_STORAGE_KEY,
  DEFAULT_AUDIO_PREFERENCES,
  parseAudioPreferences,
  serializeAudioPreferences,
  type AudioPreferences,
  type AudioSelection,
} from './audio-preferences';
import {
  deleteLocalSound,
  getLocalSound,
  isMp3Bytes,
  putLocalSound,
} from './audio-storage';
import {
  getActivePlannerGenerationStrict,
  getPlannerPreferenceRevisionStrict,
  onPlannerStorageChange,
  readPlannerValueStrict,
  writePlannerValuesUnderLock,
  withPlannerWrite,
  withPlannerWriteForGeneration,
} from '@/features/data/planner-storage';
export type {
  AudioPreferences,
  AudioSelection,
  LocalSoundMetadata,
} from './audio-preferences';
export {
  AUDIO_PREFERENCES_STORAGE_KEY,
  DEFAULT_AUDIO_PREFERENCES,
  parseAudioPreferences,
} from './audio-preferences';
export interface TimeTagAudio {
  preferences: AudioPreferences;
  ready: boolean;
  previewing: AlertEventKind | null;
  update(change: Partial<Pick<AudioPreferences, 'muted' | 'volume'>>): Promise<void>;
  selectSound(kind: AlertEventKind, selection: AudioSelection): Promise<void>;
  validateImport(file: File): Promise<void>;
  saveImportedSound(kind: AlertEventKind, file: File): Promise<void>;
  preview(kind: AlertEventKind, file?: File): Promise<boolean>;
  stopPreview(): void;
  canPlayAlert(kind: AlertEventKind): boolean;
  prepareAlert(
    kind: AlertEventKind,
  ): Promise<((stillAllowed: () => boolean) => boolean) | null>;
}
type Voice = { stop: () => number; startAt: number; gain?: GainNode };
const RELEASE_SECONDS = 0.01;
function scheduleRelease(
  audio: BaseAudioContext,
  gate: GainNode,
  startAt: number,
): number {
  const now = audio.currentTime;
  gate.gain.cancelScheduledValues(now);
  if (now < startAt) {
    gate.gain.setValueAtTime(0.0001, now);
    return now;
  }
  const cutoff = now + RELEASE_SECONDS;
  gate.gain.setValueAtTime(Math.max(gate.gain.value, 0.0001), now);
  gate.gain.exponentialRampToValueAtTime(0.0001, cutoff);
  return cutoff;
}
const same = (a: AudioSelection, b: AudioSelection) =>
  a.kind === b.kind && (a.kind === 'none' || a.id === (b as { id: string }).id);
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `audio-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function useTimeTagAudio(): TimeTagAudio {
  const [preferences, setPreferences] = useState(DEFAULT_AUDIO_PREFERENCES);
  const [ready, setReady] = useState(false);
  const [previewing, setPreviewing] = useState<AlertEventKind | null>(null);
  const prefs = useRef(preferences),
    mounted = useRef(true),
    readyRef = useRef(false),
    contextRef = useRef<AudioContext | null>(null),
    plannerGeneration = useRef<string | null | undefined>(undefined),
    master = useRef(0),
    previewRequest = useRef(0),
    previewReleaseAt = useRef(0),
    previewVoice = useRef<Voice | null>(null),
    alerts = useRef(new Set<Voice>());
  prefs.current = preferences;
  const stopVoice = (voice: Voice) => {
    try {
      return voice.stop();
    } catch {
      /* already ended */
      return contextRef.current?.currentTime ?? 0;
    }
  };
  const stopPreview = useCallback(() => {
    previewRequest.current += 1;
    if (previewVoice.current) {
      previewReleaseAt.current = Math.max(
        previewReleaseAt.current,
        stopVoice(previewVoice.current),
      );
    }
    previewVoice.current = null;
    if (mounted.current) setPreviewing(null);
  }, []);
  const stopEverything = useCallback(() => {
    master.current += 1;
    stopPreview();
    alerts.current.forEach(stopVoice);
    alerts.current.clear();
  }, [stopPreview]);
  const setActiveVolume = useCallback((volume: number) => {
    const gain = (0.045 * volume) / 100;
    const updateGain = (voice: Voice) => {
      if (voice.gain)
        voice.gain.gain.setValueAtTime(
          gain,
          contextRef.current?.currentTime ?? 0,
        );
    };
    if (previewVoice.current) updateGain(previewVoice.current);
    alerts.current.forEach(updateGain);
  }, []);
  const commit = useCallback(async (
    change: (current: AudioPreferences) => AudioPreferences,
  ) => {
    // Capture before queueing so a published replacement cannot turn this into
    // a write against the successor generation.
    const generation = getActivePlannerGenerationStrict();
    const preferenceRevision = getPlannerPreferenceRevisionStrict();
    const next = await withPlannerWriteForGeneration(generation, () => {
      const current = parseAudioPreferences(
        readPlannerValueStrict(AUDIO_PREFERENCES_STORAGE_KEY),
      );
      const next = change(current);
      writePlannerValuesUnderLock({
        [AUDIO_PREFERENCES_STORAGE_KEY]: serializeAudioPreferences(next),
      });
      return next;
    }, preferenceRevision);
    prefs.current = next;
    setPreferences(next);
  }, []);
  const context = useCallback(async (resume: boolean) => {
    const Ctor =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctor) return null;
    const audio = contextRef.current ?? new Ctor();
    contextRef.current = audio;
    if (resume && audio.state !== 'running')
      try {
        await audio.resume();
      } catch {
        return null;
      }
    return audio;
  }, []);
  const restore = useCallback(() => {
    try {
      const generation = getActivePlannerGenerationStrict();
      const next = parseAudioPreferences(readPlannerValueStrict(AUDIO_PREFERENCES_STORAGE_KEY));
      const changed = plannerGeneration.current !== undefined &&
        plannerGeneration.current !== generation;
      plannerGeneration.current = generation;
      prefs.current = next;
      setPreferences(next);
      if (changed || next.muted) stopEverything();
      else setActiveVolume(next.volume);
    } catch {
      /* retain memory */
    }
  }, [setActiveVolume, stopEverything]);
  useEffect(() => {
    mounted.current = true;
    restore();
    readyRef.current = true;
    setReady(true);
    const unlock = () => {
      void context(true);
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    const unsubscribePlanner = onPlannerStorageChange((change) => {
      if (
        change.keys.length === 0 ||
        change.keys.includes(AUDIO_PREFERENCES_STORAGE_KEY)
      ) restore();
    });
    return () => {
      mounted.current = false;
      readyRef.current = false;
      stopEverything();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      unsubscribePlanner();
      void contextRef.current?.close();
      contextRef.current = null;
    };
  }, [context, restore, stopEverything]);
  const valid = useCallback(
    (file: File) =>
      file &&
      file.name.toLowerCase().endsWith('.mp3') &&
      (file.type === '' ||
        file.type === 'audio/mpeg' ||
        file.type === 'audio/mp3'),
    [],
  );
  const validateImport = useCallback(
    async (file: File) => {
      const bytes = await file.arrayBuffer();
      if (!valid(file) || !isMp3Bytes(new Uint8Array(bytes)))
        throw new Error('Choose a valid MP3 file.');
      const audio = await context(false);
      if (!audio)
        throw new Error('Audio playback is not available in this browser.');
      try {
        await audio.decodeAudioData(bytes);
      } catch {
        throw new Error('Choose a valid, playable MP3 file.');
      }
    },
    [context, valid],
  );
  const update = useCallback(
    (change: Partial<Pick<AudioPreferences, 'muted' | 'volume'>>) => {
      return commit((current) => {
        const volume =
          change.volume === undefined
            ? current.volume
            : Math.max(0, Math.min(100, Math.round(change.volume)));
        return {
          ...current,
          ...(typeof change.muted === 'boolean' ? { muted: change.muted } : {}),
          volume,
        };
      }).then(() => {
        if (prefs.current.muted) stopEverything();
        else setActiveVolume(prefs.current.volume);
      });
    },
    [commit, setActiveVolume, stopEverything],
  );
  const selectSound = useCallback(
    (kind: AlertEventKind, selection: AudioSelection) => {
      return commit((current) => {
        if (
          selection.kind === 'local' &&
          !current.localSounds.some((sound) => sound.id === selection.id)
        )
          throw new Error('The selected local sound is unavailable.');
        return {
          ...current,
          selections: { ...current.selections, [kind]: selection },
        };
      });
    },
    [commit],
  );
  const saveImportedSound = useCallback(
    async (kind: AlertEventKind, file: File) => {
      // Capture before decoding: an import selected for an old generation must
      // never be appended after a restore publishes a replacement.
      const generation = getActivePlannerGenerationStrict();
      const preferenceRevision = getPlannerPreferenceRevisionStrict();
      // Do not turn a denied preferences read into defaults after the file
      // validation/IndexedDB work has begun.
      parseAudioPreferences(readPlannerValueStrict(AUDIO_PREFERENCES_STORAGE_KEY));
      await validateImport(file);
      const id = newId();
      let stored = false;
      try {
        // IndexedDB is deliberately outside the synchronous preference commit.
        // In a pointerless browser this lets a concurrent ordinary preference
        // edit finish first; the following read then merges against its latest
        // durable value with no await before the localStorage write.
        await withPlannerWriteForGeneration(generation, () => putLocalSound({
          id,
          name: file.name,
          blob: new Blob([file], { type: 'audio/mpeg' }),
        }, generation), preferenceRevision);
        stored = true;
        const next = await withPlannerWriteForGeneration(generation, () => {
          const current = parseAudioPreferences(
            readPlannerValueStrict(AUDIO_PREFERENCES_STORAGE_KEY),
          );
          const next = {
            ...current,
            localSounds: [...current.localSounds, { id, name: file.name }],
            selections: {
              ...current.selections,
              [kind]: { kind: 'local' as const, id },
            },
          };
          writePlannerValuesUnderLock({
            [AUDIO_PREFERENCES_STORAGE_KEY]: serializeAudioPreferences(next),
          });
          return next;
        }, preferenceRevision);
        prefs.current = next;
        setPreferences(next);
      } catch (error) {
        if (stored)
          try {
            // Delete only the exact stage that this attempt created. A newer
            // replacement owns a different namespace, so it must not prevent
            // cleanup of this unreferenced unique ID. Keep the deletion under
            // the shared lock when it is available; legacy pointerless
            // browsers have no lock and can safely target this exact record.
            const lockManager = typeof navigator === 'undefined'
              ? undefined
              : (navigator as Navigator & { locks?: { request?: unknown } }).locks;
            if (lockManager && typeof lockManager.request === 'function')
              await withPlannerWrite(() => deleteLocalSound(id, generation));
            else await deleteLocalSound(id, generation);
          } catch {
            /* best effort cleanup of the failed generation write */
          }
        throw error;
      }
    },
    [validateImport],
  );
  const permitted = useCallback(
    (
      kind: AlertEventKind,
      selection: AudioSelection,
      epoch: number,
      generation: string | null,
      request?: number,
      allowed?: () => boolean,
      needsSelection = true,
    ) => {
      let current: AudioPreferences;
      try {
        if (getActivePlannerGenerationStrict() !== generation) return null;
        current = parseAudioPreferences(
          readPlannerValueStrict(AUDIO_PREFERENCES_STORAGE_KEY),
        );
      } catch {
        return null;
      }
      return mounted.current &&
        epoch === master.current &&
        (request === undefined || request === previewRequest.current) &&
        !current.muted &&
        current.volume > 0 &&
        (!needsSelection || current.selections[kind].kind !== 'none') &&
        (!needsSelection || same(current.selections[kind], selection)) &&
        (!allowed || allowed())
        ? current
        : null;
    },
    [],
  );
  const register = useCallback(
    (voice: Voice, preview: boolean, kind?: AlertEventKind) => {
      if (preview) {
        previewVoice.current = voice;
        if (kind) setPreviewing(kind);
      } else alerts.current.add(voice);
    },
    [],
  );
  const builtin = useCallback(
    (
      audio: AudioContext,
      id: BuiltinSoundId,
      volume: number,
      preview: boolean,
      kind?: AlertEventKind,
      startAt = audio.currentTime,
      canStart: () => boolean = () => true,
    ) => {
      if (!canStart() || audio.state !== 'running') return false;
      const motif = getBuiltinSound(id),
        gain = audio.createGain(),
        release = audio.createGain(),
        start = Math.max(audio.currentTime, startAt),
        nodes: OscillatorNode[] = [];
      let remainingNodes = motif.notes.length;
      let voice: Voice | null = null;
      gain.gain.setValueAtTime((0.045 * volume) / 100, start);
      release.gain.setValueAtTime(1, start);
      gain.connect(release);
      release.connect(audio.destination);
      try {
        if (!canStart() || audio.state !== 'running') {
          gain.disconnect();
          release.disconnect();
          return false;
        }
        motif.notes.forEach((note) => {
          const o = audio.createOscillator(),
            envelope = audio.createGain(),
            at = start + note.at,
            end = at + note.duration;
          o.type = 'sine';
          o.frequency.setValueAtTime(note.frequency, at);
          o.connect(envelope);
          envelope.connect(gain);
          envelope.gain.setValueAtTime(0.0001, at);
          envelope.gain.linearRampToValueAtTime(
            1,
            at + Math.min(0.025, note.duration / 3),
          );
          envelope.gain.exponentialRampToValueAtTime(0.0001, end);
          o.onended = () => {
            remainingNodes -= 1;
            if (remainingNodes === 0) {
              try {
                gain.disconnect();
                release.disconnect();
              } catch {
                /* normal cleanup */
              }
              if (previewVoice.current === voice) {
                previewVoice.current = null;
                if (mounted.current) setPreviewing(null);
              }
              if (voice) alerts.current.delete(voice);
            }
          };
          o.start(at);
          o.stop(end + 0.02);
          nodes.push(o);
        });
      } catch {
        nodes.forEach((node) => {
          try {
            node.stop();
          } catch {
            /* no partial voice */
          }
        });
        try {
          gain.disconnect();
          release.disconnect();
        } catch {
          /* no partial voice */
        }
        return false;
      }
      voice = {
        gain,
        startAt: start,
        stop: () => {
          const cutoff = scheduleRelease(audio, release, start);
          nodes.forEach((o) => {
            try {
              o.stop(cutoff);
            } catch {}
          });
          return cutoff;
        },
      };
      register(voice, preview, kind);
      return true;
    },
    [register],
  );
  const startBuffer = useCallback(
    (
      audio: AudioContext,
      buffer: AudioBuffer,
      volume: number,
      preview: boolean,
      kind: AlertEventKind | undefined,
      startAt: number,
      canStart: () => boolean,
    ) => {
      if (!canStart() || audio.state !== 'running') return false;
      const actualStartAt = Math.max(audio.currentTime, startAt);
      const source = audio.createBufferSource(),
        gain = audio.createGain(),
        release = audio.createGain();
      gain.gain.value = (0.045 * volume) / 100;
      release.gain.value = 1;
      source.buffer = buffer;
      source.connect(gain);
      gain.connect(release);
      release.connect(audio.destination);
      const voice: Voice = {
        gain,
        startAt: actualStartAt,
        stop: () => {
          const cutoff = scheduleRelease(audio, release, actualStartAt);
          try {
            source.stop(cutoff);
          } catch {
            /* already stopped */
          }
          return cutoff;
        },
      };
      source.onended = () => {
        if (previewVoice.current === voice) {
          previewVoice.current = null;
          if (mounted.current) setPreviewing(null);
        }
        alerts.current.delete(voice);
        try {
          source.disconnect();
          gain.disconnect();
          release.disconnect();
        } catch {
          /* normal cleanup */
        }
      };
      if (!canStart() || audio.state !== 'running') {
        voice.stop();
        return false;
      }
      register(voice, preview, kind);
      try {
        source.start(actualStartAt);
        return true;
      } catch {
        alerts.current.delete(voice);
        if (previewVoice.current === voice) {
          previewVoice.current = null;
          if (mounted.current) setPreviewing(null);
        }
        voice.stop();
        return false;
      }
    },
    [register],
  );
  const local = useCallback(
    async (
      audio: AudioContext,
      blob: Blob,
      latestVolume: () => number | null,
      preview: boolean,
      kind: AlertEventKind | undefined,
      fresh: () => boolean,
      startAt = audio.currentTime,
    ) => {
      const buffer = await audio.decodeAudioData(await blob.arrayBuffer());
      const volume = latestVolume();
      if (volume === null) return false;
      return startBuffer(
        audio,
        buffer,
        volume,
        preview,
        kind,
        startAt,
        fresh,
      );
    },
    [startBuffer],
  );
  const play = useCallback(
    async (
      kind: AlertEventKind,
      selection: AudioSelection,
      preview: boolean,
      explicit: boolean,
      allowed?: () => boolean,
      temporary?: Blob,
    ) => {
      let request: number | undefined;
      if (preview) {
        stopPreview();
        request = previewRequest.current;
      }
      const epoch = master.current;
      const fail = () => {
        if (preview && request === previewRequest.current && mounted.current) {
          setPreviewing(null);
        }
        return false;
      };
      let generation: string | null;
      try {
        generation = getActivePlannerGenerationStrict();
      } catch {
        return fail();
      }
      const fresh = () =>
        permitted(
          kind,
          selection,
          epoch,
          generation,
          request,
          allowed,
          temporary === undefined,
        ) !== null;
      if (preview && mounted.current) setPreviewing(kind);
      let current = permitted(
        kind,
        selection,
        epoch,
        generation,
        request,
        allowed,
        temporary === undefined,
      );
      if (!current) return fail();
      const audio = explicit ? await context(true) : contextRef.current;
      current = permitted(
        kind,
        selection,
        epoch,
        generation,
        request,
        allowed,
        temporary === undefined,
      );
      if (!audio || audio.state !== 'running' || !current) return fail();
      const startAt = preview
        ? Math.max(audio.currentTime, previewReleaseAt.current)
        : audio.currentTime;
      let blob = temporary;
      if (!blob && selection.kind === 'local')
        try {
          blob = (await getLocalSound(
            selection.id,
            generation,
          ))?.blob;
        } catch {
          blob = undefined;
        }
      current = permitted(
        kind,
        selection,
        epoch,
        generation,
        request,
        allowed,
        temporary === undefined,
      );
      if (!current) return fail();
      if (blob) {
        try {
          const result = await local(
            audio,
            blob,
            () => permitted(
              kind,
              selection,
              epoch,
              generation,
              request,
              allowed,
              temporary === undefined,
            )?.volume ?? null,
            preview,
            kind,
            fresh,
            startAt,
          );
          if (result) return true;
        } catch {}
        current = permitted(
          kind,
          selection,
          epoch,
          generation,
          request,
          allowed,
          temporary === undefined,
        );
        if (!current) return fail();
      }
      const didStart = builtin(
        audio,
        selection.kind === 'builtin'
          ? selection.id
          : DEFAULT_BUILTIN_SOUND_BY_EVENT[kind],
        current.volume,
        preview,
        kind,
        startAt,
        () => permitted(
          kind,
          selection,
          epoch,
          generation,
          request,
          allowed,
          temporary === undefined,
        ) !== null,
      );
      return didStart ? true : fail();
    },
    [builtin, context, local, permitted, stopPreview],
  );
  const preview = useCallback(
    async (kind: AlertEventKind, file?: File) => {
      if (!file)
        return play(
          kind,
          prefs.current.selections[kind],
          true,
          true,
          () => !prefs.current.muted,
        );
      stopPreview();
      const request = previewRequest.current,
        epoch = master.current;
      if (mounted.current) setPreviewing(kind);
      try {
        await validateImport(file);
      } catch (error) {
        if (request === previewRequest.current && mounted.current)
          setPreviewing(null);
        throw error;
      }
      if (request !== previewRequest.current || epoch !== master.current)
        return false;
      return play(
        kind,
        { kind: 'builtin', id: DEFAULT_BUILTIN_SOUND_BY_EVENT[kind] },
        true,
        true,
        () => !prefs.current.muted,
        file,
      );
    },
    [play, stopPreview, validateImport],
  );
  const canPlayAlert = useCallback(
    (kind: AlertEventKind) =>
      readyRef.current &&
      !prefs.current.muted &&
      prefs.current.volume > 0 &&
      prefs.current.selections[kind].kind !== 'none' &&
      contextRef.current?.state === 'running',
    [],
  );
  const prepareAlert = useCallback(
    async (kind: AlertEventKind) => {
      const selection = prefs.current.selections[kind];
      const epoch = master.current;
      let generation: string | null;
      try {
        generation = getActivePlannerGenerationStrict();
      } catch {
        return null;
      }
      const initial = permitted(kind, selection, epoch, generation, undefined, undefined);
      if (!initial) return null;

      let buffer: AudioBuffer | null = null;
      if (selection.kind === 'local') {
        try {
          const audio = await context(false);
          const stored = await getLocalSound(
            selection.id,
            generation,
          );
          if (audio && stored) {
            buffer = await audio.decodeAudioData(
              await stored.blob.arrayBuffer(),
            );
          }
        } catch {
          buffer = null;
        }
      }

      return (stillAllowed: () => boolean) => {
        const current = permitted(
          kind,
          selection,
          epoch,
          generation,
          undefined,
          stillAllowed,
        );
        const audio = contextRef.current;
        if (!current || !audio || audio.state !== 'running') return false;
        if (!buffer) {
          return builtin(
            audio,
            selection.kind === 'builtin'
              ? selection.id
              : DEFAULT_BUILTIN_SOUND_BY_EVENT[kind],
            current.volume,
            false,
            undefined,
            audio.currentTime,
            () => permitted(
              kind,
              selection,
              epoch,
              generation,
              undefined,
              stillAllowed,
            ) !== null,
          );
        }

        return startBuffer(
          audio,
          buffer,
          current.volume,
          false,
          undefined,
          audio.currentTime,
          () =>
            permitted(kind, selection, epoch, generation, undefined, stillAllowed) !== null,
        );
      };
    },
    [builtin, context, permitted, startBuffer],
  );
  return {
    preferences,
    ready,
    previewing,
    update,
    selectSound,
    validateImport,
    saveImportedSound,
    preview,
    stopPreview,
    canPlayAlert,
    prepareAlert,
  };
}
