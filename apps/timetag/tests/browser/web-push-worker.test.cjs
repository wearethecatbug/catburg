const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable TimeTag browser target.');
const target = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.port === '3003' || target.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

// This is a real browser Worker and real browser IndexedDB.  The bootstrap only
// supplies the Service Worker event/clients surface so synthetic PushEvent and
// NotificationEvent deliveries can exercise the public worker script without a
// network push provider or Node vm emulation.
async function runWorker(page, message, options = {}) {
  return page.evaluate(async ({ workerUrl, message, options }) => {
    const bootstrap = `
      const listeners = new Map();
      const notices = [];
      const opened = [];
      const focused = [];
      self.addEventListener = (kind, listener) => listeners.set(kind, listener);
      self.registration = { showNotification: async (...args) => { notices.push(args); } };
      self.clients = {
        matchAll: async () => ${options.clientExists ? '[{ url: self.location.origin + "/", focus: async () => { focused.push("/"); } }]' : '[]'},
        openWindow: async (route) => { opened.push(route); },
      };
      importScripts(${JSON.stringify(workerUrl)});
      self.onmessage = async ({ data }) => {
        const listener = listeners.get(data.kind);
        const waits = [];
        const event = data.kind === 'push'
          ? { data: { json: () => data.payload }, waitUntil: (promise) => waits.push(Promise.resolve(promise)) }
          : { notification: { data: data.payload, close: () => {} }, waitUntil: (promise) => waits.push(Promise.resolve(promise)) };
        try {
          listener?.(event);
          await Promise.all(waits);
          postMessage({ notices, opened, focused });
        } catch (error) { postMessage({ error: String(error), notices, opened, focused }); }
      };
    `;
    const worker = new Worker(URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' })));
    try {
      const result = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('worker delivery timed out')), 5_000);
        worker.onmessage = (event) => { clearTimeout(timeout); resolve(event.data); };
        worker.onerror = (event) => { clearTimeout(timeout); reject(new Error(event.message)); };
        worker.postMessage(message);
      });
      if (result.error) throw new Error(result.error);
      return result;
    } finally { worker.terminate(); }
  }, { workerUrl: new URL('/timetag-push-sw.js', baseUrl).href, message, options });
}

async function withPage(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await context.newPage();
  const remoteRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== target.origin) remoteRequests.push(request.url());
  });
  try {
    // The worker needs a same-origin document and the real worker script, not
    // the application or its account API. Keep app boot out of this fixture.
    await page.route(target.origin + '/', (route) => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><title>Worker fixture</title>',
    }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await run(page);
    assert.deepEqual(remoteRequests, [], `worker coverage must not contact a push provider: ${remoteRequests.join('\n')}`);
  } finally { await context.close(); await browser.close(); }
}

const scheduleId = '123e4567-e89b-12d3-a456-426614174000';
const occurrenceId = `${scheduleId}:2035-01-01T09:00:00.000Z`;
const validPayload = {
  v: 1,
  occurrenceId,
  reminderId: 'reminder-0001',
  scheduleId,
  route: '/',
  title: 'Reminder',
  body: 'You have a reminder',
  tag: `timetag:${occurrenceId}`,
};

test('the worker accepts only the generic v1 payload and durable-deduplicates an occurrence across worker reload', async () => {
  await withPage(async (page) => {
    const unsafeRoute = await runWorker(page, { kind: 'push', payload: { ...validPayload, route: '/unsafe' } });
    assert.deepEqual(unsafeRoute.notices, [], 'an unsafe route is ignored without a notification');
    const extraField = await runWorker(page, { kind: 'push', payload: { ...validPayload, privateTitle: 'leak' } });
    assert.deepEqual(extraField.notices, [], 'an exact-schema violation is ignored without a notification');
    const wrongVersion = await runWorker(page, { kind: 'push', payload: { ...validPayload, v: 2 } });
    assert.deepEqual(wrongVersion.notices, [], 'a payload outside the exact v1 schema is ignored');
    const badSchedule = await runWorker(page, { kind: 'push', payload: { ...validPayload, scheduleId: 'not-a-uuid' } });
    assert.deepEqual(badSchedule.notices, [], 'a payload with an invalid schedule UUID is ignored');

    const first = await runWorker(page, { kind: 'push', payload: validPayload });
    assert.deepEqual(first.notices, [['Reminder', { body: 'You have a reminder', tag: `timetag:${occurrenceId}`, silent: true }]], 'the first valid occurrence displays only the fixed generic silent notification');

    const duplicateAfterReload = await runWorker(page, { kind: 'push', payload: validPayload });
    assert.deepEqual(duplicateAfterReload.notices, [], 'the same occurrence remains deduplicated after the worker is reconstructed from durable IndexedDB');
  });
});

test('worker enforces the public reminder ID grammar and rejects private or audible payloads', async () => {
  await withPage(async (page) => {
    const schedule = '123e4567-e89b-12d3-a456-426614174002';
    const occurrence = `${schedule}:2035-01-01T09:02:00.000Z`;
    const payload = { ...validPayload, scheduleId: schedule, occurrenceId: occurrence, tag: `timetag:${occurrence}` };
    for (const reminderId of ['', 'a'.repeat(161), 'space here', 'slash/forbidden', 'é']) {
      const result = await runWorker(page, { kind: 'push', payload: { ...payload, reminderId } });
      assert.deepEqual(result.notices, [], `invalid reminder ID ${JSON.stringify(reminderId)} cannot display`);
    }
    for (const unsafe of [
      { title: 'Private task title' },
      { body: 'Private reminder text' },
      { sound: 'private-audio.mp3' },
      { audio: true },
    ]) {
      const result = await runWorker(page, { kind: 'push', payload: { ...payload, ...unsafe } });
      assert.deepEqual(result.notices, [], 'private or extra audio content is rejected');
    }
    const valid = await runWorker(page, { kind: 'push', payload: { ...payload, reminderId: `A0:._-${'z'.repeat(154)}` } });
    assert.deepEqual(valid.notices, [['Reminder', { body: 'You have a reminder', tag: `timetag:${occurrence}`, silent: true }]],
      'a 160-character ID using all permitted punctuation is accepted after invalid attempts');
  });
});

test('notification clicks retain deduplication and focus an existing root client or open the fixed root route', async () => {
  await withPage(async (page) => {
    const existing = await runWorker(page, { kind: 'notificationclick', payload: { occurrenceId, route: '/' } }, { clientExists: true });
    assert.deepEqual(existing.opened, [], 'an existing root client is focused instead of opening an arbitrary URL');
    assert.deepEqual(existing.focused, ['/']);

    const missing = await runWorker(page, { kind: 'notificationclick', payload: { occurrenceId, route: '/unsafe' } });
    assert.deepEqual(missing.opened, ['/'], 'click navigation is fixed to the safe root even when event data is unsafe');
    assert.deepEqual(missing.focused, [], 'opening a root client does not require a second focus call');

    const afterClickSchedule = '123e4567-e89b-12d3-a456-426614174001';
    const afterClickOccurrence = `${afterClickSchedule}:2035-01-01T09:01:00.000Z`;
    const afterClickPayload = {
      ...validPayload,
      occurrenceId: afterClickOccurrence,
      scheduleId: afterClickSchedule,
      tag: `timetag:${afterClickOccurrence}`,
    };
    await runWorker(page, { kind: 'push', payload: afterClickPayload });
    await runWorker(page, { kind: 'notificationclick', payload: { occurrenceId: afterClickOccurrence, route: '/' } });
    const duplicateAfterClick = await runWorker(page, { kind: 'push', payload: afterClickPayload });
    assert.deepEqual(duplicateAfterClick.notices, [], 'clicking the notification does not release its durable occurrence receipt');
  });
});
