import {
  assertPlayableMp3Blob,
  getLocalSound,
  isMp3Bytes,
  listLocalSounds,
  stageLocalSounds,
  type StoredAudioSound,
} from './audio-storage';
import {
  ALERT_EVENT_KINDS,
  type AudioPreferences,
  type AudioSelection,
} from './audio-preferences';
import { isBuiltinSoundId } from './audio-catalog';

export const PORTABLE_AUDIO_VERSION = 1 as const;

export interface PortableAudioAsset {
  id: string;
  name: string;
  mime: 'audio/mpeg';
  bytesBase64: string;
  sha256: string;
}

export interface PortableAudioBackup {
  version: typeof PORTABLE_AUDIO_VERSION;
  preferences: AudioPreferences;
  assets: PortableAudioAsset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function encodeBase64(bytes: Uint8Array): string {
  let output = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize)
    output += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  return btoa(output);
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const decoded = atob(value);
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function checksum(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function selectionIds(preferences: AudioPreferences): Set<string> {
  return new Set(
    ALERT_EVENT_KINDS.flatMap((kind) => {
      const selection: AudioSelection = preferences.selections[kind];
      return selection.kind === 'local' ? [selection.id] : [];
    }),
  );
}

async function assetFromSound(
  sound: StoredAudioSound,
): Promise<PortableAudioAsset> {
  const bytes = new Uint8Array(await sound.blob.arrayBuffer());
  return {
    id: sound.id,
    name: sound.name,
    mime: 'audio/mpeg',
    bytesBase64: encodeBase64(bytes),
    sha256: await checksum(bytes),
  };
}

function validateSelection(value: unknown): AudioSelection | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null;
  if (value.kind === 'none')
    return hasExactKeys(value, ['kind']) ? { kind: 'none' } : null;
  if (value.kind === 'builtin' && hasExactKeys(value, ['kind', 'id']) &&
    isBuiltinSoundId(value.id)) return { kind: 'builtin', id: value.id };
  if (value.kind === 'local' && hasExactKeys(value, ['kind', 'id']) &&
    typeof value.id === 'string' && value.id.length > 0)
    return { kind: 'local', id: value.id };
  return null;
}

/** Strictly validates the portable shape; unlike the local parser, it never defaults fields. */
export function validatePortableAudioPreferences(
  value: unknown,
): AudioPreferences | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    'version', 'muted', 'volume', 'selections', 'localSounds',
  ]) || value.version !== 1 || typeof value.muted !== 'boolean' ||
    typeof value.volume !== 'number' || !Number.isInteger(value.volume) ||
    value.volume < 0 || value.volume > 100 || !isRecord(value.selections) ||
    !hasExactKeys(value.selections, ALERT_EVENT_KINDS) ||
    !Array.isArray(value.localSounds)) return null;

  const selections = {} as AudioPreferences['selections'];
  for (const kind of ALERT_EVENT_KINDS) {
    const selection = validateSelection(value.selections[kind]);
    if (!selection) return null;
    selections[kind] = selection;
  }
  const localSounds = [] as AudioPreferences['localSounds'];
  const ids = new Set<string>();
  for (const candidate of value.localSounds) {
    if (!isRecord(candidate) || !hasExactKeys(candidate, ['id', 'name']) ||
      typeof candidate.id !== 'string' || candidate.id.length === 0 ||
      typeof candidate.name !== 'string' || candidate.name.length === 0 ||
      ids.has(candidate.id)) return null;
    ids.add(candidate.id);
    localSounds.push({ id: candidate.id, name: candidate.name });
  }
  for (const selection of Object.values(selections))
    if (selection.kind === 'local' && !ids.has(selection.id)) return null;
  return { version: 1, muted: value.muted, volume: value.volume, selections, localSounds };
}

export async function readAudioBackup(
  preferences: AudioPreferences,
  generation: string | null,
): Promise<PortableAudioBackup> {
  const strictPreferences = validatePortableAudioPreferences(preferences);
  if (!strictPreferences)
    throw new Error('Audio preferences cannot be exported safely.');
  const sounds = await listLocalSounds(generation);
  const byId = new Map(sounds.map((sound) => [sound.id, sound]));
  const metadataIds = new Set<string>();
  for (const metadata of strictPreferences.localSounds) {
    if (metadataIds.has(metadata.id))
      throw new Error('Audio library contains duplicate sound IDs.');
    metadataIds.add(metadata.id);
    const sound = byId.get(metadata.id);
    if (!sound || sound.name !== metadata.name)
      throw new Error('A registered sound file is unavailable.');
  }
  for (const id of selectionIds(strictPreferences)) {
    if (!metadataIds.has(id))
      throw new Error('A selected local sound is not registered.');
  }
  return {
    version: PORTABLE_AUDIO_VERSION,
    preferences: strictPreferences,
    assets: await Promise.all(
      strictPreferences.localSounds.map(async (metadata) => {
        const sound = byId.get(metadata.id) as StoredAudioSound;
        await assertPlayableMp3Blob(sound.blob);
        return assetFromSound(sound);
      }),
    ),
  };
}

export async function validateAudioBackup(
  value: unknown,
): Promise<PortableAudioBackup | null> {
  if (!isRecord(value) || !hasExactKeys(value, ['version', 'preferences', 'assets']) ||
    value.version !== PORTABLE_AUDIO_VERSION || !Array.isArray(value.assets)) return null;
  const preferences = validatePortableAudioPreferences(value.preferences);
  if (!preferences) return null;
  const metadataById = new Map(
    preferences.localSounds.map((sound) => [sound.id, sound]),
  );
  const expectedIds = new Set(preferences.localSounds.map((sound) => sound.id));
  if (expectedIds.size !== preferences.localSounds.length ||
    value.assets.length !== expectedIds.size) return null;
  const assets: PortableAudioAsset[] = [];
  for (const candidate of value.assets) {
    if (!isRecord(candidate) || !hasExactKeys(candidate, [
      'id', 'name', 'mime', 'bytesBase64', 'sha256',
    ]) || typeof candidate.id !== 'string' ||
      candidate.id.length === 0 || typeof candidate.name !== 'string' ||
      candidate.name.length === 0 || candidate.mime !== 'audio/mpeg' ||
      typeof candidate.bytesBase64 !== 'string' ||
      typeof candidate.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.sha256) ||
      !expectedIds.delete(candidate.id))
      return null;
    const bytes = decodeBase64(candidate.bytesBase64);
    if (!bytes || !isMp3Bytes(bytes) ||
      candidate.sha256 !== await checksum(bytes)) return null;
    const metadata = metadataById.get(candidate.id);
    if (!metadata || metadata.name !== candidate.name) return null;
    assets.push({
      id: candidate.id,
      name: candidate.name,
      mime: candidate.mime,
      bytesBase64: candidate.bytesBase64,
      sha256: candidate.sha256,
    });
  }
  if (expectedIds.size !== 0) return null;
  for (const selectionId of selectionIds(preferences)) {
    if (!assets.some((asset) => asset.id === selectionId)) return null;
  }
  return { version: PORTABLE_AUDIO_VERSION, preferences, assets };
}

export async function stageAudioBackup(
  generation: string,
  backup: PortableAudioBackup,
): Promise<void> {
  const validated = await validateAudioBackup(backup);
  if (!validated) throw new Error('Audio backup is invalid.');
  await stageValidatedAudioBackup(generation, validated);
}

/** Stages a backup already accepted by validateAudioBackup without reparsing it. */
export async function stageValidatedAudioBackup(
  generation: string,
  backup: PortableAudioBackup,
): Promise<void> {
  const sounds = backup.assets.map((asset) => {
    const bytes = decodeBase64(asset.bytesBase64);
    if (!bytes) throw new Error('Audio backup bytes are invalid.');
    return {
      id: asset.id,
      name: asset.name,
      blob: new Blob([bytes], { type: asset.mime }),
    };
  });
  await Promise.all(sounds.map((sound) => assertPlayableMp3Blob(sound.blob)));
  await stageLocalSounds(generation, sounds);
}

export async function getAudioBackupSound(
  id: string,
  generation: string | null,
): Promise<StoredAudioSound | null> {
  return getLocalSound(id, generation);
}
