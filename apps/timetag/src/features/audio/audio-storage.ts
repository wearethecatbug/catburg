export const AUDIO_DATABASE_NAME = 'timetag-audio';
export const AUDIO_DATABASE_VERSION = 1;
export const AUDIO_SOUNDS_STORE = 'sounds';

export interface StoredAudioSound {
  id: string;
  name: string;
  blob: Blob;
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

export async function putLocalSound(sound: StoredAudioSound): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(AUDIO_SOUNDS_STORE, 'readwrite');
    transaction.objectStore(AUDIO_SOUNDS_STORE).put(sound);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function getLocalSound(
  id: string,
): Promise<StoredAudioSound | null> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(AUDIO_SOUNDS_STORE, 'readonly');
    const result = await requestResult(
      transaction.objectStore(AUDIO_SOUNDS_STORE).get(id),
    );
    await transactionDone(transaction);
    return result ?? null;
  } finally {
    database.close();
  }
}

export async function deleteLocalSound(id: string): Promise<void> {
  const database = await openAudioDatabase();
  try {
    const transaction = database.transaction(AUDIO_SOUNDS_STORE, 'readwrite');
    transaction.objectStore(AUDIO_SOUNDS_STORE).delete(id);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}
