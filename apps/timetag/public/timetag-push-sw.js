/* global self, clients */

const RECEIPT_DATABASE = 'timetag-push-receipts';
const RECEIPT_STORE = 'receipts';
const RECEIPT_INDEX = 'createdAt';
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REMINDER_ID = /^[A-Za-z0-9:._-]{1,160}$/;
const REQUIRED_KEYS = ['v', 'occurrenceId', 'reminderId', 'scheduleId', 'route', 'title', 'body', 'tag'];

function isExactObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === REQUIRED_KEYS.length && REQUIRED_KEYS.every((key) => Object.hasOwn(value, key));
}

function isValidPayload(value) {
  if (!isExactObject(value) || value.v !== 1 || value.route !== '/' || value.title !== 'Reminder' || value.body !== 'You have a reminder') return false;
  if (typeof value.occurrenceId !== 'string' || typeof value.reminderId !== 'string' || typeof value.scheduleId !== 'string' || typeof value.tag !== 'string') return false;
  if (!UUID.test(value.scheduleId) || !REMINDER_ID.test(value.reminderId)) return false;
  const prefix = `${value.scheduleId}:`;
  if (!value.occurrenceId.startsWith(prefix) || value.tag !== `timetag:${value.occurrenceId}`) return false;
  const occurredAt = value.occurrenceId.slice(prefix.length);
  const date = new Date(occurredAt);
  return occurredAt.length > 0 && Number.isFinite(date.getTime()) && date.toISOString() === occurredAt;
}

function openReceiptDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(RECEIPT_DATABASE, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(RECEIPT_STORE, { keyPath: 'occurrenceId' });
      store.createIndex(RECEIPT_INDEX, 'createdAt');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open push receipt storage'));
    request.onblocked = () => reject(new Error('Push receipt storage is blocked'));
  });
}

function claimReceipt(occurrenceId) {
  return openReceiptDatabase().then((database) => new Promise((resolve, reject) => {
    const transaction = database.transaction(RECEIPT_STORE, 'readwrite');
    const store = transaction.objectStore(RECEIPT_STORE);
    const now = Date.now();
    let claimed = false;
    const existing = store.get(occurrenceId);
    existing.onsuccess = () => {
      if (existing.result) return;
      const oldReceipts = store.index(RECEIPT_INDEX).openCursor(IDBKeyRange.upperBound(now - RECEIPT_RETENTION_MS));
      oldReceipts.onsuccess = () => {
        const cursor = oldReceipts.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
          return;
        }
        const count = store.count();
        count.onsuccess = () => {
          if (count.result < MAX_RECEIPTS) {
            store.add({ occurrenceId, createdAt: now });
            claimed = true;
            return;
          }
          const oldest = store.index(RECEIPT_INDEX).openCursor();
          oldest.onsuccess = () => {
            if (oldest.result) oldest.result.delete();
            store.add({ occurrenceId, createdAt: now });
            claimed = true;
          };
        };
      };
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(claimed);
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('Unable to commit push receipt'));
    };
    transaction.onerror = () => { /* onabort reports the final failure. */ };
  }));
}

function releaseReceipt(occurrenceId) {
  return openReceiptDatabase().then((database) => new Promise((resolve, reject) => {
    const transaction = database.transaction(RECEIPT_STORE, 'readwrite');
    transaction.objectStore(RECEIPT_STORE).delete(occurrenceId);
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('Unable to release push receipt'));
    };
  }));
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload;
    try { payload = event.data && event.data.json(); } catch { return; }
    if (!isValidPayload(payload)) return;
    let claimed;
    try { claimed = await claimReceipt(payload.occurrenceId); } catch { return; }
    if (!claimed) return;
    try {
      await self.registration.showNotification('Reminder', {
        body: 'You have a reminder',
        tag: `timetag:${payload.occurrenceId}`,
        silent: true,
      });
    } catch {
      // A rejected display is transient; permit a later delivery attempt.
      try { await releaseReceipt(payload.occurrenceId); } catch { /* Keep the durable receipt when release cannot be proven. */ }
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const appWindow = windows.find((client) => {
      const url = new URL(client.url);
      return url.origin === self.location.origin && url.pathname === '/';
    });
    if (appWindow) {
      await appWindow.focus();
      return;
    }
    await clients.openWindow('/');
  })());
});
