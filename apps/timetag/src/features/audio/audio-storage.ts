export const AUDIO_DATABASE_NAME = 'timetag-audio';
export const AUDIO_DATABASE_VERSION = 2;
export const AUDIO_SOUNDS_STORE = 'sounds';
export const AUDIO_BACKUP_SOUNDS_STORE = 'backup-sounds';

export interface StoredAudioSound {
  id: string;
  name: string;
  blob: Blob;
}

export interface StagedAudioSound {
  generation: string;
  soundId: string;
  name: string;
  blob: Blob;
}

function mp3FrameOffset(bytes: Uint8Array): number {
  if (bytes.length < 10 || String.fromCharCode(...bytes.subarray(0, 3)) !== 'ID3')
    return 0;
  return 10 +
    ((bytes[6] & 127) << 21) +
    ((bytes[7] & 127) << 14) +
    ((bytes[8] & 127) << 7) +
    (bytes[9] & 127) +
    (bytes[5] & 16 ? 10 : 0);
}

export function isMp3Bytes(bytes: Uint8Array): boolean {
  const offset = mp3FrameOffset(bytes);
  if (bytes.length < offset + 4) return false;
  const [a, b, c] = bytes.subarray(offset, offset + 3);
  const version = (b >> 3) & 3;
  const layer = (b >> 1) & 3;
  const bitrateIndex = (c >> 4) & 15;
  const sampleRateIndex = (c >> 2) & 3;
  if (
    a !== 255 || (b & 224) !== 224 || version === 1 || layer === 0 ||
    bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3
  ) return false;

  const sampleRate = (version === 3 ? [44100, 48000, 32000] :
    version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000])[sampleRateIndex];
  const bitrate = (version === 3
    ? (layer === 3 ? [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448] :
      layer === 2 ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384] :
      [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320])
    : (layer === 3 ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256] :
      [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]))[bitrateIndex];
  const padding = (c >> 1) & 1;
  const frameLength = layer === 3
    ? (Math.floor((12 * bitrate * 1000) / sampleRate) + padding) * 4
    : Math.floor(((layer === 1 && version !== 3 ? 72 : 144) * bitrate * 1000) / sampleRate) + padding;
  return bytes.length >= offset + frameLength;
}

/** Validates MP3 bytes through the browser decoder without beginning playback. */
export async function assertPlayableMp3Blob(blob: Blob): Promise<void> {
  if (blob.type !== 'audio/mpeg')
    throw new Error('Audio backup must contain MPEG audio.');
  const bytes = await blob.arrayBuffer();
  if (!isMp3Bytes(new Uint8Array(bytes)))
    throw new Error('Audio backup contains an invalid MP3 frame.');
  const OfflineContext = window.OfflineAudioContext ??
    (window as Window & { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!OfflineContext)
    throw new Error('Audio decoding is unavailable in this browser.');
  try {
    const context = new OfflineContext(1, 1, 44100);
    await context.decodeAudioData(bytes);
  } catch {
    throw new Error('Audio backup contains an unplayable MP3.');
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Audio storage request failed.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(
        transaction.error ??
          new Error('Audio storage transaction was aborted.'),
      );
    transaction.onerror = () =>
      reject(
        transaction.error ?? new Error('Audio storage transaction failed.'),
      );
  });
}

export function openAudioDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(
      AUDIO_DATABASE_NAME,
      AUDIO_DATABASE_VERSION,
    );
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(AUDIO_SOUNDS_STORE))
        request.result.createObjectStore(AUDIO_SOUNDS_STORE, { keyPath: 'id' });
      if (!request.result.objectStoreNames.contains(AUDIO_BACKUP_SOUNDS_STORE))
        request.result.createObjectStore(AUDIO_BACKUP_SOUNDS_STORE, {
          keyPath: ['generation', 'soundId'],
        });
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () =>
      reject(request.error ?? new Error('Audio storage is unavailable.'));
    request.onblocked = () =>
      reject(new Error('Audio storage upgrade is blocked.'));
  });
}

export async function putLocalSound(
  sound: StoredAudioSound,
  generation: string | null = null,
): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const store = generation === null
      ? AUDIO_SOUNDS_STORE
      : AUDIO_BACKUP_SOUNDS_STORE;
    const transaction = database.transaction(store, 'readwrite');
    transaction.objectStore(store).put(
      generation === null
        ? sound
        : {
          generation,
          soundId: sound.id,
          name: sound.name,
          blob: sound.blob,
        } satisfies StagedAudioSound,
    );
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function getLocalSound(
  id: string,
  generation: string | null = null,
): Promise<StoredAudioSound | null> {
  const database = await openAudioDatabase();
  try {
    const store = generation === null
      ? AUDIO_SOUNDS_STORE
      : AUDIO_BACKUP_SOUNDS_STORE;
    const transaction = database.transaction(store, 'readonly');
    const result = await requestResult(
      transaction.objectStore(store).get(
        generation === null ? id : [generation, id],
      ),
    );
    await transactionDone(transaction);
    if (!result) return null;
    if (generation === null) return result as StoredAudioSound;
    const staged = result as StagedAudioSound;
    return { id: staged.soundId, name: staged.name, blob: staged.blob };
  } finally {
    database.close();
  }
}

export async function listLocalSounds(
  generation: string | null = null,
): Promise<StoredAudioSound[]> {
  const database = await openAudioDatabase();
  try {
    const store = generation === null
      ? AUDIO_SOUNDS_STORE
      : AUDIO_BACKUP_SOUNDS_STORE;
    const transaction = database.transaction(store, 'readonly');
    const records = await requestResult(
      transaction.objectStore(store).getAll(),
    );
    await transactionDone(transaction);
    return generation === null
      ? records as StoredAudioSound[]
      : (records as StagedAudioSound[])
        .filter((sound) => sound.generation === generation)
        .map((sound) => ({
        id: sound.soundId,
        name: sound.name,
        blob: sound.blob,
        }));
  } finally {
    database.close();
  }
}

export async function stageLocalSounds(
  generation: string,
  sounds: readonly StoredAudioSound[],
): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(
      AUDIO_BACKUP_SOUNDS_STORE,
      'readwrite',
    );
    const store = transaction.objectStore(AUDIO_BACKUP_SOUNDS_STORE);
    const existingKeys = await requestResult(store.getAllKeys());
    existingKeys.forEach((key) => {
      if (Array.isArray(key) && key[0] === generation) store.delete(key);
    });
    sounds.forEach((sound) => {
      store.put({
        generation,
        soundId: sound.id,
        name: sound.name,
        blob: sound.blob,
      } satisfies StagedAudioSound);
    });
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function discardStagedLocalSounds(
  generation: string,
): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(
      AUDIO_BACKUP_SOUNDS_STORE,
      'readwrite',
    );
    const store = transaction.objectStore(AUDIO_BACKUP_SOUNDS_STORE);
    const records = await requestResult(store.getAllKeys());
    records.forEach((key) => {
      if (Array.isArray(key) && key[0] === generation) store.delete(key);
    });
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

/** Removes legacy/retired audio while preserving records written to the active successor. */
export async function discardRetiredLocalSounds(activeGeneration: string): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(
      [AUDIO_SOUNDS_STORE, AUDIO_BACKUP_SOUNDS_STORE],
      'readwrite',
    );
    transaction.objectStore(AUDIO_SOUNDS_STORE).clear();
    const staged = transaction.objectStore(AUDIO_BACKUP_SOUNDS_STORE);
    const keys = await requestResult(staged.getAllKeys());
    keys.forEach((key) => {
      if (!Array.isArray(key) || key[0] !== activeGeneration) staged.delete(key);
    });
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function deleteLocalSound(
  id: string,
  generation: string | null = null,
): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const store = generation === null
      ? AUDIO_SOUNDS_STORE
      : AUDIO_BACKUP_SOUNDS_STORE;
    const transaction = database.transaction(store, 'readwrite');
    transaction.objectStore(store).delete(
      generation === null ? id : [generation, id],
    );
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}
