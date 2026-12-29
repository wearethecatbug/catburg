const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable TimeTag browser target.');

const target = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || target.port === '3003' || target.username || target.password || target.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and cannot target :3003.');
}

const account = {
  id: '0fcb36e9-b2f4-4e61-9c4c-d20e8acdf5f9',
  name: 'Push test account',
  email: 'push-account@example.test',
  emailVerified: true,
};
const subscription = {
  endpoint: 'https://push.invalid/subscription/device-0001',
  expirationTime: null,
  keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
};
const priorSubscription = {
  endpoint: 'https://push.invalid/subscription/previous-account-device',
  expirationTime: null,
  keys: { p256dh: 'previous-p256dh', auth: 'previous-auth' },
};
const applicationServerKey = `BA${'A'.repeat(85)}`;
const priorSubscriptionFingerprint = createHash('sha256').update(priorSubscription.endpoint, 'utf8').digest('hex');

function waitForFixtureSignal(signal, label, timeoutMs = 5_000) {
  let timeout;
  return Promise.race([
    signal,
    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`fixture signal timed out: ${label}`)), timeoutMs); }),
  ]).finally(() => clearTimeout(timeout));
}

function installPushBrowserFixture({ permission = 'default', requestResult = 'granted', supported = true, priorAccountSubscription = false, priorFingerprint = null, unsubscribeSucceeds = true, cleanupStorageFails = false, withoutWebLocks = false, replacementEndpoint } = {}) {
  if (withoutWebLocks) Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  // This is the same decoded 65-byte VAPID key returned by the config route,
  // rather than a string stand-in. A real PushSubscription exposes a
  // BufferSource here, so equal-key detection must see the prior subscription.
  const fixtureApplicationServerKey = Uint8Array.from(
    atob(`BA${'A'.repeat(85)}=`),
    (character) => character.charCodeAt(0),
  ).buffer;
  const previousSubscription = {
    endpoint: 'https://push.invalid/subscription/previous-account-device',
    expirationTime: null,
    keys: { p256dh: 'previous-p256dh', auth: 'previous-auth' },
  };
  const fixtureStateKey = 'timetag-test-push-browser-fixture';
  let cleanupStorageFailureEnabled = cleanupStorageFails;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function setFixtureStorageItem(key, value) {
    if (cleanupStorageFailureEnabled && key === 'timetag-web-push-cleanup') throw new DOMException('fixture cleanup storage failure', 'QuotaExceededError');
    return setItem.call(this, key, value);
  };
  let persisted = null;
  try { persisted = JSON.parse(sessionStorage.getItem(fixtureStateKey) ?? 'null'); } catch { /* fixture starts clean */ }
  let currentPermission = persisted?.permission ?? permission;
  let permissionRequests = persisted?.permissionRequests ?? 0;
  let registrations = persisted?.registrations ?? 0;
  let subscriptions = persisted?.subscriptions ?? 0;
  let unsubscriptions = persisted?.unsubscriptions ?? 0;
  let unsubscribeAllowed = persisted?.unsubscribeAllowed ?? unsubscribeSucceeds;
  const systemNotifications = [];
  let currentSubscription = null;
  const persist = () => sessionStorage.setItem(fixtureStateKey, JSON.stringify({
    permission: currentPermission,
    permissionRequests,
    registrations,
    subscriptions,
    unsubscriptions,
    unsubscribeAllowed,
    subscription: currentSubscription?.toJSON?.() ?? null,
  }));
  function NotificationFixture(title, options) {
    systemNotifications.push({ title, ...options });
  }
  const makeSubscription = (value, unsubscribe = () => true) => ({
    ...value,
    options: { applicationServerKey: fixtureApplicationServerKey },
    async unsubscribe() {
      unsubscriptions += 1;
      const result = unsubscribe();
      persist();
      return result;
    },
    toJSON() { return { endpoint: this.endpoint, expirationTime: this.expirationTime, keys: this.keys }; },
  });
  if (priorAccountSubscription) {
    localStorage.setItem('timetag-web-push-installation', JSON.stringify({
      accountId: 'different',
      installationId: '2a6a0d20-e2b7-48dd-96a7-6d2129602dcc',
      consent: true,
      expiresAt: null,
      fingerprint: priorFingerprint,
    }));
    currentSubscription = makeSubscription(previousSubscription, () => false);
    registrations = 1;
  } else if (persisted?.subscription) {
    currentSubscription = makeSubscription(persisted.subscription, () => {
      if (!unsubscribeAllowed) return false;
      currentSubscription = null;
      return true;
    });
  }
  const registered = {
    scope: `${location.origin}/`,
    pushManager: {
      async getSubscription() { return currentSubscription; },
      async subscribe(options) {
        if (replacementEndpoint && currentSubscription) return currentSubscription;
        subscriptions += 1;
        currentSubscription = makeSubscription({
          endpoint: subscriptions > 1 && replacementEndpoint ? replacementEndpoint : 'https://push.invalid/subscription/device-0001',
          expirationTime: null,
          keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
        }, () => {
          if (!unsubscribeAllowed) return false;
          currentSubscription = null;
          return true;
        });
        persist();
        return currentSubscription;
      },
    },
    active: { state: 'activated', scriptURL: `${location.origin}/timetag-push-sw.js` },
  };
  if (supported) {
    Object.defineProperties(NotificationFixture, {
      permission: { get() { return currentPermission; } },
      requestPermission: { value: async () => {
        permissionRequests += 1;
        currentPermission = requestResult;
        persist();
        return currentPermission;
      } },
    });
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      value: NotificationFixture,
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        async register(url) { registrations += 1; registered.scriptURL = String(url); return registered; },
        async getRegistration() { return registrations > 0 ? registered : undefined; },
        get ready() { return Promise.resolve(registered); },
      },
    });
  } else {
    delete Window.prototype.Notification;
    delete Navigator.prototype.serviceWorker;
  }
  window.__timetagPushBrowserFixture = {
    permissionRequests: () => permissionRequests,
    registrations: () => registrations,
    subscriptions: () => subscriptions,
    unsubscriptions: () => unsubscriptions,
    systemNotifications: () => systemNotifications.slice(),
    setUnsubscribeAllowed: (value) => { unsubscribeAllowed = Boolean(value); persist(); },
    dropSubscription: () => { currentSubscription = null; persist(); },
    setCleanupStorageFails: (value) => { cleanupStorageFailureEnabled = Boolean(value); },
  };
}

async function withPage(run, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const requests = [];
  const pageErrors = [];
  const consoleErrors = [];
  const expectedHttpErrors = [];
  const expectedRequestFailures = [];
  const requestFailures = [];
  const unexpectedResponses = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !options.allowConsoleError?.(message.text())) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    const failureLabel = `${request.method()} ${new URL(request.url()).pathname}: ${failure?.errorText ?? 'unknown failure'}`;
    if (options.allowRequestFailure?.({ request, failure, failureLabel })) expectedRequestFailures.push(failureLabel);
    else requestFailures.push(failureLabel);
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== target.origin) requests.push(`${request.method()} ${url.href}`);
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    const responseLabel = `${response.request().method()} ${url.pathname} ${response.status()}`;
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') {
      if (options.allowHttpError?.({ responseLabel, url: url.href })) return;
      if (options.expectedErrors?.includes(responseLabel)) expectedHttpErrors.push({ responseLabel, url: url.href });
      else unexpectedResponses.push(responseLabel);
    }
  });
  try {
    await page.addInitScript(installPushBrowserFixture, options.browser ?? {});
    if (options.iphoneStandalone) await page.addInitScript(() => {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1' });
      Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
      const originalMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => query === '(display-mode: standalone)'
        ? { ...originalMatchMedia(query), matches: true, media: query, addEventListener() {}, removeEventListener() {} }
        : originalMatchMedia(query);
    });
    await installAccountAndPushRoutes(page, options);
    if (options.clockTime !== undefined) await page.clock.install({ time: new Date(options.clockTime) });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page, requests);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, options.expectedConsoleErrors ?? [], `unexpected browser console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(requestFailures, [], `unexpected browser request failures: ${requestFailures.join('\n')}`);
    assert.equal(expectedRequestFailures.length, options.expectedRequestFailureCount ?? 0, 'expected transport failures must occur exactly the declared number of times');
    assert.deepEqual(unexpectedResponses, [], `unexpected HTTP responses: ${unexpectedResponses.join('\n')}`);
    assert.deepEqual(expectedHttpErrors.map(({ responseLabel }) => responseLabel), options.expectedErrors ?? [], 'expected HTTP failures must occur exactly once each');
    assert.deepEqual(expectedHttpErrors.map(({ url }) => url), options.expectedErrorUrls ?? [], 'expected HTTP failures must target only their declared URLs');
    assert.deepEqual(requests, [], `no request may leave the disposable test origin: ${requests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function createSyncServer() {
  return { acknowledgements: new Map(), revisions: new Map(), remoteChanges: new Map() };
}

function publishRemoteReminder(syncServer, reminder, revision) {
  syncServer.revisions.set(`reminder:${reminder.id}`, revision);
  const { remote: _remote, ...payload } = reminder;
  syncServer.remoteChanges.set(`reminder:${reminder.id}`, {
    entity: 'reminder', entityId: reminder.id, revision, deleted: false,
    payload: { ...payload, state: reminder.remote?.state ?? 'active' },
  });
}

function removeRemoteReminder(syncServer, id, revision) {
  syncServer.revisions.set(`reminder:${id}`, revision);
  syncServer.remoteChanges.set(`reminder:${id}`, { entity: 'reminder', entityId: id, revision, deleted: true });
}

async function installAccountAndPushRoutes(page, { signedIn = true, currentStatus = 200, configStatus = 200, initialState = 'missing', captures = [], syncCaptures, reminderCommandResponse, fallbackResponse, focusStatus = 200, subscriptionStatus = 200, subscriptionError = 'push-unavailable', subscriptionStoreRestored = () => false, subscriptionRecords = new Map(), syncStatus = 200, syncServer = createSyncServer(), beforeSyncResponse } = {}) {
  // Commands that retire an existing reminder deliberately omit the schedule.
  // Keep the last server schedule per reminder so a cancellation response
  // has the same complete shape as the real API.
  const scheduleByReminderId = new Map();
  // A verified account now creates its sync projection before the Settings
  // push controls load. Model that account-scoped baseline here instead of
  // allowing the production route to fall through to an unconfigured server.
  // Echoing each accepted operation is deliberately enough for this browser
  // suite: the client applies its acknowledged local record, as it does after
  // a successful server write, while an empty first pull establishes the
  // current account projection without inventing remote data.
  let syncCursor = 0;
  await page.route('**/api/account/sync', async (route) => {
    const request = route.request();
    const body = request.postDataJSON?.() ?? null;
    const accountHeader = await request.headerValue('X-TimeTag-Account');
    if (request.method() !== 'POST' || !signedIn || accountHeader !== encodeURIComponent(account.id)
      || body?.expectedUid !== account.id || !body?.requestId || !body?.deviceId || !Array.isArray(body?.operations)) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'UNAUTHENTICATED' }) });
      return;
    }
    syncCaptures?.push({ accountHeader, operations: body.operations });
    const status = typeof syncStatus === 'function' ? syncStatus() : syncStatus;
    if (status !== 200) {
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code: 'UNAVAILABLE' }) });
      return;
    }
    const acknowledgements = body.operations.map((operation) => {
      const replay = syncServer.acknowledgements.get(operation.operationId);
      if (replay) return replay;
      const entityKey = `${operation.entity}:${operation.entityId}`;
      const revision = (syncServer.revisions.get(entityKey) ?? 0) + 1;
      syncServer.revisions.set(entityKey, revision);
      const acknowledgement = { operationId: operation.operationId, entityId: operation.entityId, revision };
      syncServer.acknowledgements.set(operation.operationId, acknowledgement);
      return acknowledgement;
    });
    const changes = [...syncServer.remoteChanges.values()];
    syncServer.remoteChanges.clear();
    syncCursor += 1;
    await beforeSyncResponse?.({ body, acknowledgements });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        protocolVersion: 1,
        requestId: body.requestId,
        expectedUid: account.id,
        deviceId: body.deviceId,
        cursor: `browser-sync-${syncCursor}`,
        changes,
        acknowledgements,
        conflicts: [],
        rejected: [],
        ...(body.transferId === undefined ? {} : { transferId: body.transferId }),
      }),
    });
  });
  await page.route('**/api/account/current', (route) => {
    const status = typeof currentStatus === 'function' ? currentStatus() : currentStatus;
    return route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? {
        account: signedIn ? account : null,
        // The browser client now explicitly negotiates session capabilities;
        // this existing local fixture remains an allowed verified dev mode.
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: signedIn && account.emailVerified === true },
      } : { error: 'unavailable' }),
    });
  });
  await page.route('**/api/account/push/config', (route) => {
    const status = typeof configStatus === 'function' ? configStatus() : configStatus;
    return route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? { applicationServerKey } : { error: 'unavailable' }),
    });
  });
  await page.route('**/api/account/push/subscriptions/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const ifMatch = await request.headerValue('If-Match');
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, ifMatch, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (subscriptionStoreRestored()) subscriptionRecords.clear();
    const record = subscriptionRecords.get(path) ?? { state: initialState, version: initialState === 'missing' ? null : 7 };
    const status = typeof subscriptionStatus === 'function' ? await subscriptionStatus(request) : subscriptionStatus;
    if (request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: record.state, subscriptionVersion: record.version, expiresAt: record.state === 'active' ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null }) });
    } else if (request.method() === 'PUT') {
      if (status === 200) subscriptionRecords.set(path, { state: 'active', version: (record.version ?? 0) + 1 });
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status === 200 ? { state: 'active', subscriptionVersion: (record.version ?? 0) + 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null } : { error: subscriptionError }) });
    } else if (request.method() === 'DELETE') {
      if (status === 204) subscriptionRecords.set(path, { state: 'inactive', version: (record.version ?? 0) + 1 });
      await route.fulfill(status === 204 ? { status: 204 } : { status, contentType: 'application/json', body: JSON.stringify({ error: status === 404 ? 'subscription-not-found' : 'push-unavailable' }) });
    } else {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
    }
  });
  await page.route('**/api/account/push/focus/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (request.method() !== 'PUT') {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
      return;
    }
    const status = typeof focusStatus === 'function' ? focusStatus(request.postDataJSON?.() ?? null) : focusStatus;
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? { quietUntil: request.postDataJSON?.()?.quietUntil ?? null } : { error: 'push-unavailable' }),
    });
  });
  await page.route('**/api/account/push/reminders/fallback', async (route) => {
    const request = route.request();
    const body = request.postDataJSON?.() ?? null;
    const pendingTask = await request.headerValue('X-TimeTag-Pending-Task');
    const taskRevision = await request.headerValue('X-TimeTag-Task-Revision');
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account'), pendingTask, taskRevision });
    if (request.method() !== 'POST' || !body?.installationId || !body?.reminderId || typeof body?.occurredAt !== 'string') {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-fallback' }) });
      return;
    }
    const result = (await fallbackResponse?.(body, { pendingTask, taskRevision })) ?? { state: 'remote' };
    if (result?.transportError) {
      await route.abort(result.transportError);
      return;
    }
    const status = typeof result?.status === 'number' ? result.status : 200;
    const response = status === 200 ? (result?.body ?? result) : (result?.body ?? { error: 'push-unavailable' });
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
  });
  await page.route('**/api/account/push/reminders/commands', async (route) => {
    const request = route.request();
    const command = request.postDataJSON?.() ?? null;
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body: command, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    const needsSchedule = command?.operation === 'create' || command?.operation === 'update';
    if (request.method() !== 'POST' || !command?.installationId || !command?.reminderId || (needsSchedule && !command?.schedule)) {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-command' }) });
      return;
    }
    if (command.schedule) scheduleByReminderId.set(command.reminderId, command.schedule);
    const schedule = command.schedule ?? scheduleByReminderId.get(command.reminderId);
    const response = (await reminderCommandResponse?.(command, request)) ?? {
      kind: 'success',
      reminder: {
        id: command.reminderId,
        ...(command.taskId === undefined ? {} : { taskId: command.taskId }),
        kind: 'scheduled',
        enabled: true,
        deleted: false,
        schedule,
        remote: {
          state: 'active',
          scheduleId: 'browser-test-schedule',
          version: 1,
          occurrenceId: `browser-test-schedule:${schedule.nextOccurrenceAt}`,
          ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
          issuedAt: new Date().toISOString(),
        },
      },
    };
    if (response?.transportError) {
      await route.abort(response.transportError);
      return;
    }
    const status = typeof response?.status === 'number' ? response.status : 200;
    const body = status === 200 ? response : (response?.body ?? response);
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: response.rawBody ?? JSON.stringify(body),
    });
  });
}

async function createConfirmedRemoteReminder(page, { title, time = '09:01', cadence = 'once', confirmed = true }) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = page.getByRole('form', { name: 'New reminder', exact: true });
  await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
  await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
  await editor.getByLabel('Time', { exact: true }).fill(time);
  await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
  await editor.getByRole('option', { name: 'UTC', exact: true }).click();
  if (cadence === 'daily') {
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
  }
  const createRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
    && request.postDataJSON()?.operation === 'create');
  await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
  await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).waitFor();
  const createCommand = (await createRequest).postDataJSON();
  assert.equal(createCommand?.operation, 'create', 'the account reminder must post its create command');
  assert.ok(createCommand?.reminderId, 'the account reminder create command has a concrete identity');
  if (!confirmed) {
    await page.getByText('Waiting for server confirmation.', { exact: true }).waitFor();
    return {
      id: createCommand.reminderId,
      schedule: createCommand.schedule,
      remote: { state: 'pending', intentSequence: createCommand.intentSequence },
    };
  }
  const reminder = await page.waitForFunction(([expectedTitle, reminderId, accountId]) => {
    const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
    const snapshotReminder = sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId && candidate.title === expectedTitle);
    const visible = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].some((heading) => heading.textContent === expectedTitle);
    if (!visible || !snapshotReminder || snapshotReminder.remote?.state !== 'active') return false;
    const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
    const installation = ledger?.accountId === accountId && ledger?.reminders?.find((candidate) => candidate.id === reminderId && candidate.active === true);
    return installation?.scheduleId && installation.version ? snapshotReminder : false;
  }, [title, createCommand.reminderId, account.id]);
  return reminder.jsonValue();
}

async function removeAccountReminderAndPull(page, syncServer, reminderId) {
  removeRemoteReminder(syncServer, reminderId, (syncServer.revisions.get(`reminder:${reminderId}`) ?? 0) + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(([accountId, id]) => {
    const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
    return !sync?.snapshot?.reminders?.some((reminder) => reminder.id === id);
  }, [account.id, reminderId]);
}

async function replacePersistedReminderWithPortableState(page, syncServer, { reminder, enabled, localTime, nextOccurrenceAt }) {
  assert.ok(reminder?.id, 'the fixture must publish a concrete account reminder through the sync feed');
  publishRemoteReminder(syncServer, {
    ...reminder,
    enabled,
    schedule: { ...reminder.schedule, localTime, nextOccurrenceAt },
    remote: { state: 'active' },
  }, (syncServer.revisions.get(`reminder:${reminder.id}`) ?? 0) + 1);
  await page.reload({ waitUntil: 'networkidle' });
}

async function deletePlannerDataFromSettings(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Data & backup', exact: true }).click();
  const dangerZone = settings.locator('details').first();
  if (!await dangerZone.evaluate((element) => element.open)) await dangerZone.locator('summary').click();
  await settings.getByRole('button', { name: 'Delete TimeTag data from this device', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete TimeTag data from this device?', exact: true });
  await confirmation.getByRole('button', { name: 'Delete data', exact: true }).click();
  await confirmation.waitFor({ state: 'hidden' });
}

async function openNotificationSettings(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('#timetag-settings-panel');
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Notifications', exact: true }).click();
  return settings;
}

async function assertGenericReminderNotification(page, reminderId, occurredAt, body = 'Reminder due') {
  const notifications = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
  assert.deepEqual(notifications.map(({ title, body, tag }) => ({ title, body, tag })),
    [{ title: 'TimeTag', body, tag: `reminder:${reminderId}:${occurredAt}` }],
    'exactly one linked reminder system notification uses generic copy and the due occurrence tag');
}

function assertMutationsBoundTo(accountId, captures, message) {
  const mutations = captures.filter((entry) => ['PUT', 'POST', 'DELETE'].includes(entry.method));
  assert.ok(mutations.length > 0, `${message}: expected at least one push mutation`);
  assert.deepEqual(
    mutations.map((entry) => entry.accountHeader),
    mutations.map(() => encodeURIComponent(accountId)),
    `${message}: every push mutation is bound to the account that started it`,
  );
}

test('deleting a synced reminder retains its local tombstone after a successful remote cancellation', async () => {
  const captures = [];
  const title = 'Delete without resurrection';
  let schedule;
  let version = 0;

  const remoteReminder = (command, { enabled, deleted, state }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'delete-tombstone-schedule',
        version,
        occurrenceId: `delete-tombstone-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === reminder.id
      && response.status() === 200);
    await card.getByRole('button', { name: `Delete reminder: ${title}`, exact: true }).click();
    await cancellation;
    await card.waitFor({ state: 'detached' });

    await page.waitForFunction(([reminderId, accountId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const record = sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId);
      return record?.deleted === true && record.remote?.pendingOperation === undefined;
    }, [reminder.id, account.id]);
    const cancellationCommand = captures.findLast((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.equal(cancellationCommand.body.operation, 'cancel', 'manual Delete uses reminder cancellation rather than task lifecycle commands');
    assert.equal(cancellationCommand.body.schedule, undefined, 'manual Delete never uploads an unchanged schedule');
    assert.equal(cancellationCommand.body.title, undefined, 'manual Delete never uploads the reminder title');

    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    const remindersHeading = page.getByRole('heading', { name: 'Reminders', exact: true });
    if (await remindersHeading.count() === 0) await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await remindersHeading.waitFor();
    assert.equal(await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).count(), 0, 'the successfully cancelled reminder stays hidden after reload');
    const tombstone = await page.evaluate(([reminderId, accountId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      return sync?.snapshot?.reminders?.find((candidate) => candidate.id === reminderId) ?? null;
    }, [reminder.id, account.id]);
    assert.equal(tombstone?.deleted, true, 'a successful cancellation response cannot replace the local deletion tombstone');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the tombstone does not replay cancellation on reload');
    assertMutationsBoundTo(account.id, captures, 'synced reminder deletion');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, { enabled: true, deleted: false, state: 'active' });
      }
      assert.equal(command.operation, 'cancel', 'only the explicit Delete action may cancel this reminder');
      assert.equal(command.expectedVersion, 1, 'Delete targets the acknowledged remote version');
      assert.equal(command.intentSequence, 2, 'Delete advances the reminder intent once');
      version = 2;
      // This is the real cancellation contract. The server does not know the
      // device-local tombstone, so its successful response is disabled but not deleted.
      return remoteReminder(command, { enabled: false, deleted: false, state: 'cancelled' });
    },
  });
});

test('a confirmed schedule can be explicitly cancelled without a sync baseline, but absent ledger entries are not retired', async () => {
  const captures = [];
  const title = 'Cancel while account sync is unavailable';
  let syncStatus = 200;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();

    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    const known = await page.evaluate((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((entry) => entry.id === reminderId) ?? null;
    }, reminder.id);
    assert.ok(known?.active && known.scheduleId && Number.isInteger(known.version), 'the browser-created account/installation ledger contains the acknowledged active schedule');

    await page.evaluate(([accountId, localReminder, unknown]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      ledger.reminders.push({ ...unknown, id: 'unknown-absent-ledger-reminder', scheduleId: 'unknown-absent-ledger-schedule', version: unknown.version + 10 });
      localStorage.setItem('timetag-push-synced-reminders', JSON.stringify(ledger));
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: [],
        reminders: [{
          ...localReminder,
          remote: {
            ...localReminder.remote,
            state: 'pending',
            pendingOperation: 'cancel',
            idempotencyKey: 'baseline-free-explicit-cancel',
            scheduleId: unknown.scheduleId,
            version: unknown.version,
            occurrenceId: unknown.occurrenceId,
            intentSequence: (unknown.intentSequence ?? 0) + 1,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        }],
        todos: [],
      }));
      localStorage.removeItem(`timetag-sync-v1:${accountId}`);
    }, [account.id, reminder, known]);
    syncStatus = 503;
    const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === reminder.id
      && response.status() === 200);
    await page.reload({ waitUntil: 'networkidle' });

    await cancellation;
    const cancellations = captures.filter((entry) => entry.body?.operation === 'cancel');
    assert.equal(cancellations.length, 1, 'only the user-requested cancellation leaves the device while account sync has no baseline');
    assert.equal(cancellations[0].body.scheduleId, known.scheduleId, 'the cancellation keeps the acknowledged schedule identity');
    assert.equal(cancellations[0].body.expectedVersion, known.version, 'the cancellation keeps the acknowledged schedule version');
    assert.equal(cancellations.some((entry) => entry.body?.reminderId === 'unknown-absent-ledger-reminder'), false, 'an absent ledger entry never infers a retirement cancellation');
    assertMutationsBoundTo(account.id, captures, 'baseline-free explicit reminder cancellation');
  }, {
    captures,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/sync 503'],
    expectedErrorUrls: [`${target.origin}/api/account/sync`],
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

async function assertPendingTaskDoneRebase({ projectBeforeRetry, operation = 'task-done', changedTargetConflict = false }) {
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  const taskTitle = 'Complete before account projection';
  const reminderTitle = 'Cancel the confirmed linked schedule';
  const guestTaskId = 'guest-never-imported-task';
  const guestReminderId = 'guest-retained-reminder';
  const commandFaults = [];
  let syncStatus = 200;
  let taskId;
  let schedule;
  let version = 0;
  let confirmedVersion;
  let savedReminderId;
  let confirmedLedger;
  let pushAvailable = false;
  let returnConflictOnce = true;
  const conflictCommands = [];

  const remoteReminder = (command, enabled, state, deleted = false) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'projection-linked-schedule',
        version,
        occurrenceId: `projection-linked-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    const create = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
      && response.status() === 200);
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const createCommand = (await create).request().postDataJSON();

    const linked = await page.waitForFunction(({ taskTitle, reminderTitle, accountId, command }) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const task = sync?.snapshot?.tasks?.find(({ id, title }) => id === command.taskId && title === taskTitle);
      const reminder = sync?.snapshot?.reminders?.find(({ id, title }) => id === command.reminderId && title === reminderTitle);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const known = ledger?.accountId === accountId && ledger.installationId === command.installationId
        && ledger.reminders?.find(({ id, taskId }) => id === command.reminderId && taskId === command.taskId);
      return task?.status === 'active' && reminder?.taskId === task.id && reminder.remote?.state === 'active'
        && known?.active === true && known.confirmed === true && known.scheduleId && Number.isInteger(known.version)
        && known.intentSequence === command.intentSequence && sync.pending?.length === 0
        && sync.revisions?.[`task:${task.id}`] > 0 && sync.revisions?.[`reminder:${reminder.id}`] > 0
        ? { task, reminder, known } : false;
    }, { taskTitle, reminderTitle, accountId: account.id, command: createCommand });
    const saved = await linked.jsonValue();
    savedReminderId = saved.reminder.id;
    const { known } = saved;
    assert.ok(known?.active && known.scheduleId && Number.isInteger(known.version), 'the opted-in account installation has a confirmed linked schedule before the projection gap');
    confirmedLedger = known;
    confirmedVersion = known.version;

    // End the setup document so its acknowledged Sync state cannot overwrite the offline fixture.
    const seedUrl = new URL('/__timetag_test_projection_seed', baseUrl).href;
    await page.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TimeTag projection seed</title>' }), { times: 1 });
    await page.goto(seedUrl);
    assert.equal(await page.title(), 'TimeTag projection seed');

    const persisted = await page.evaluate(([accountId, localTask, localReminder, knownReminder, unimportedGuestTaskId, unimportedGuestReminderId, pendingOperation]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      ledger.reminders.push({
        ...knownReminder,
        id: unimportedGuestReminderId,
        taskId: unimportedGuestTaskId,
        scheduleId: 'guest-retained-schedule',
        occurrenceId: 'guest-retained-schedule:2035-01-02T09:01:00.000Z',
      });
      localStorage.setItem('timetag-push-synced-reminders', JSON.stringify(ledger));
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: [
          { ...localTask, status: 'done' },
          { ...localTask, id: unimportedGuestTaskId, title: 'Guest task must remain local', status: 'active' },
        ],
        reminders: [{
          ...localReminder,
          remote: {
            ...localReminder.remote,
            state: 'pending',
            pendingOperation,
            scheduleId: knownReminder.scheduleId,
            version: knownReminder.version,
            occurrenceId: knownReminder.occurrenceId,
            intentSequence: (knownReminder.intentSequence ?? 0) + 1,
            idempotencyKey: `${pendingOperation}:${localReminder.id}:${knownReminder.scheduleId}:${(knownReminder.intentSequence ?? 0) + 1}`,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        }, {
          ...localReminder,
          id: unimportedGuestReminderId,
          taskId: unimportedGuestTaskId,
          title: 'Guest reminder must remain local',
          enabled: true,
          remote: {
            ...localReminder.remote,
            state: 'active',
            scheduleId: 'guest-retained-schedule',
            version: knownReminder.version,
            occurrenceId: 'guest-retained-schedule:2035-01-02T09:01:00.000Z',
            intentSequence: knownReminder.intentSequence,
            idempotencyKey: undefined,
          },
        }],
        todos: [],
      }));
      const syncKey = `timetag-sync-v1:${accountId}`;
      localStorage.removeItem(syncKey);
      const { tasks, reminders } = JSON.parse(localStorage.getItem(taskKey));
      return {
        sync: localStorage.getItem(syncKey),
        completedTask: tasks.find(({ id }) => id === localTask.id)?.status,
        pendingOperation: reminders.find(({ id }) => id === localReminder.id)?.remote?.pendingOperation,
      };
    }, [account.id, saved.task, saved.reminder, known, guestTaskId, guestReminderId, operation]);
    assert.deepEqual(persisted, { sync: null, completedTask: 'done', pendingOperation: operation }, 'the offline fixture is persisted before the application starts again');

    syncServer.remoteChanges.clear();
    assert.equal(syncServer.remoteChanges.size, 0, 'the first authoritative account pull is deliberately empty');
    syncStatus = 503;
    const unavailableCompletion = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === operation
      && response.request().postDataJSON()?.reminderId === saved.reminder.id
      && response.status() === 503);
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await unavailableCompletion;
    if (operation === 'task-done') {
      assert.equal(captures.some((entry) => ['cancel', 'task-delete'].includes(entry.body?.operation)), false, 'a verified task lifecycle choice is never downgraded to a generic manual cancellation before account projection');
    }
    assert.equal(syncCaptures.flatMap((entry) => entry.operations).some((operation) => operation.entityId === guestTaskId), false, 'the retained guest task is not included in the unavailable pre-projection sync request');

    if (projectBeforeRetry) {
      syncStatus = 200;
      const firstProjection = page.waitForResponse((response) => response.url().endsWith('/api/account/sync') && response.status() === 200);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
      });
      await firstProjection;
    } else {
      assert.equal(syncStatus, 503, 'the account projection remains unavailable throughout the task-done conflict retry');
    }

    pushAvailable = true;
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === operation
      && response.request().postDataJSON()?.reminderId === saved.reminder.id
      && response.status() === 409);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await conflict;
    if (changedTargetConflict) {
      await page.waitForFunction((reminderId) => {
        const entry = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.retired?.find((candidate) => candidate.id === reminderId);
        return entry?.retired === true && entry.pendingRetirement === false;
      }, savedReminderId);
    } else {
      const cancellation = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === operation
        && response.request().postDataJSON()?.reminderId === saved.reminder.id
        && response.status() === 200);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
      });
      await cancellation;
    }
    await page.waitForFunction((guestId) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.reminders
      ?.some((entry) => entry.id === guestId) === true, guestReminderId);

    const cancellations = captures.filter((entry) => entry.body?.operation === operation);
    assert.equal(cancellations.length, changedTargetConflict ? 2 : 3, changedTargetConflict ? 'the changed target conflict retires the local cancellation without a third retargeted command' : 'the unavailable send, one same-target conflict, and one valid retry are the complete task-done command history');
    assert.equal(conflictCommands.length, 1, 'the synthetic Push service observed one concrete lifecycle conflict after account projection');
    assert.equal(conflictCommands[0].taskId, taskId, 'the lifecycle conflict stays bound to the original eligible task');
    assert.equal(conflictCommands[0].scheduleId, confirmedLedger.scheduleId, 'the lifecycle conflict stays bound to the original active schedule');
    assert.equal(conflictCommands[0].expectedVersion, confirmedVersion, 'the lifecycle conflict starts from the confirmed ledger version');
    assert.equal(conflictCommands[0].schedule, undefined, 'the lifecycle conflict is a retirement command, not a schedule update');
    if (!changedTargetConflict) {
      assert.equal(cancellations[2].body.expectedVersion, version, 'the sole valid retry uses the server-provided version after the same-target conflict');
      assert.equal(cancellations[2].body.intentSequence, (confirmedLedger.intentSequence ?? 0) + (projectBeforeRetry ? 1 : 2), projectBeforeRetry ? 'the projected same-target retry retains the already-recorded user intent sequence' : 'the continuous-outage retry advances the retained known intent once after the conflict');
      assert.notEqual(cancellations[2].idempotencyKey, cancellations[1].idempotencyKey, 'the valid retry uses a fresh idempotency key rather than replaying the conflicted request');
      assert.equal(cancellations.every((entry) => entry.body.scheduleId === confirmedLedger.scheduleId), true, 'every retry keeps the confirmed device schedule identity');
      assert.equal(cancellations.every((entry) => entry.body.taskId === taskId), true, 'every task-done retry keeps the schedule owner identity');
    } else {
      assert.equal(cancellations.every((entry) => entry.body.expectedVersion === confirmedVersion), true, 'the changed-target manual cancellation never switches to the conflicting version');
      assert.equal(cancellations.every((entry) => entry.body.scheduleId === confirmedLedger.scheduleId), true, 'the changed-target manual cancellation never switches schedule identity');
    }
    assert.equal(cancellations.every((entry) => entry.body.schedule === undefined), true, 'every retry remains a lifecycle retirement rather than uploading a schedule body');
    assert.equal(captures.some((entry) => ['cancel', 'task-done', 'task-delete'].includes(entry.body?.operation) && entry.body?.reminderId === guestReminderId), false, 'the active retained guest schedule is never cancelled without an explicit local action');
    assert.equal(syncCaptures.flatMap((entry) => entry.operations).some((operation) => operation.entityId === guestTaskId), false, 'the retained guest task is not uploaded automatically while the account projection reconnects');
    assert.deepEqual(commandFaults, [], 'the synthetic command endpoint observed only the literal confirmed task-done contract');
    assertMutationsBoundTo(account.id, captures, 'reconnected pending task completion');
  }, {
    captures,
    syncCaptures,
    syncServer,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    allowHttpError: ({ responseLabel }) => responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('409 (Conflict)'),
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        taskId = command.taskId;
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, true, 'active');
      }
      if (!pushAvailable) return { status: 503, body: { error: 'push-unavailable' } };
      if (returnConflictOnce) {
        conflictCommands.push(command);
        returnConflictOnce = false;
        version = confirmedVersion + 1;
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: command.reminderId,
              taskId,
              kind: 'scheduled',
              enabled: true,
              deleted: false,
              schedule,
              remote: {
                state: 'active', scheduleId: changedTargetConflict ? `${confirmedLedger.scheduleId}-different-schedule` : confirmedLedger.scheduleId, version,
                // The version changed independently, while this active schedule
                // still precedes the locally chosen retirement intent.
                occurrenceId: confirmedLedger.occurrenceId, intentSequence: Math.max(0, (command.intentSequence ?? 1) - 1),
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      if (command.operation !== operation || command.reminderId !== savedReminderId || command.taskId !== taskId || command.expectedVersion !== version || command.schedule !== undefined) {
        commandFaults.push({ operation: command.operation, reminderId: command.reminderId, taskId: command.taskId, expectedVersion: command.expectedVersion, schedule: command.schedule });
      }
      version = 2;
      return remoteReminder(command, false, 'cancelled', true);
    },
  });
}

test('a verified task completion waits out a temporary Push outage before first account projection without touching an active retained guest schedule', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: true });
});

test('a pending task-done rebases one same-target conflict while account projection remains unavailable', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: false });
});

test('a retained manual cancellation does not retarget after an empty account projection returns a changed schedule', async () => {
  await assertPendingTaskDoneRebase({ projectBeforeRetry: true, operation: 'cancel', changedTargetConflict: true });
});

test('a delayed accepted update cannot override a same-schedule task completion rebase', async () => {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let updateReleaseRequested = false;
  const releaseHeldUpdate = () => {
    if (updateReleaseRequested) return;
    updateReleaseRequested = true;
    releaseUpdate();
  };
  let updateWasHeld = false;
  let taskId;
  let reminderId;
  let schedule;
  let updatedSchedule;
  let taskDoneAttempts = 0;
  const scheduleId = 'held-update-schedule';

  const remoteReminder = (command, { state, enabled, version, currentSchedule }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted: false,
      schedule: currentSchedule,
      remote: {
        state,
        scheduleId,
        version,
        occurrenceId: `${scheduleId}:${currentSchedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskTitle = 'Complete during a held reminder update';
    const reminderTitle = 'Held update linked schedule';
    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' ? { task, reminder } : false;
    }, [taskTitle, reminderTitle, account.id]);
    const saved = await linked.jsonValue();
    reminderId = saved.reminder.id;
    const initialLedger = await page.waitForFunction(([accountId, id]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.accountId === accountId
        ? ledger.reminders?.find((candidate) => candidate.id === id && candidate.active === true) ?? false
        : false;
    }, [account.id, reminderId]);
    const initialRemote = await initialLedger.jsonValue();
    assert.equal(initialRemote.scheduleId, scheduleId, 'the projected account reminder starts with the fixture schedule identity');
    assert.equal(initialRemote.version, 1, 'the projected account reminder starts at the acknowledged version');

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: reminderTitle, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
    const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await edit.getByLabel('Time', { exact: true }).fill('09:12');
    const heldUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await heldUpdate;

    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 409);
    const retry = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200).catch((error) => error);
    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await row.waitFor();
    const delayedUpdateResponse = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    try {
      await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
      await conflict;
      const retryResponse = await retry;
      if (retryResponse instanceof Error) throw retryResponse;
      releaseHeldUpdate();
      await delayedUpdateResponse;
    } finally {
      releaseHeldUpdate();
    }

    await page.waitForFunction(([accountId, id]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const reminder = snapshot?.reminders?.find((candidate) => candidate.id === id);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return reminder?.remote?.state === 'cancelled'
        && ledger?.reminders?.some((candidate) => candidate.id === id
          && candidate.active === false
          && candidate.confirmed === true
          && candidate.version === 3)
        && !ledger?.retired?.some((candidate) => candidate.id === id);
    }, [account.id, reminderId]);

    const update = captures.filter((entry) => entry.body?.operation === 'update' && entry.body?.reminderId === reminderId);
    const cancellations = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
    assert.equal(update.length, 1, 'the fixture held one server-accepted reminder update');
    assert.equal(updateWasHeld, true, 'the update response stayed delayed until task completion was requested');
    assert.equal(cancellations.length, 2, 'one same-target conflict produces exactly one cancellation retry');
    assert.deepEqual(cancellations.map((entry) => entry.body.expectedVersion), [1, 2], 'the retry cancels the server-updated version, not the stale acknowledged version');
    assert.equal(cancellations.every((entry) => entry.body.scheduleId === scheduleId), true, 'both cancellations remain bound to the same active schedule identity');
    assert.equal(cancellations.every((entry) => entry.body.taskId === taskId && entry.body.schedule === undefined), true, 'the lifecycle retry retains task ownership and never turns into an update');
    assertMutationsBoundTo(account.id, captures, 'held update then task completion rebase');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    allowConsoleError: (message) => message.includes('409 (Conflict)'),
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        taskId = command.taskId;
        schedule = command.schedule;
        return remoteReminder(command, { state: 'active', enabled: true, version: 1, currentSchedule: schedule });
      }
      if (command.operation === 'update') {
        updatedSchedule = command.schedule;
        updateWasHeld = true;
        await updateReleased;
        return remoteReminder(command, { state: 'active', enabled: true, version: 2, currentSchedule: updatedSchedule });
      }
      assert.equal(command.operation, 'task-done', 'only task completion may follow the held update');
      assert.equal(command.reminderId, reminderId, 'task completion targets the updated reminder');
      if (taskDoneAttempts++ === 0) {
        assert.equal(command.expectedVersion, 1, 'the first cancellation uses the version known before the held update reply');
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: reminderId,
              taskId,
              kind: 'scheduled',
              enabled: true,
              deleted: false,
              schedule: updatedSchedule,
              remote: {
                state: 'active', scheduleId, version: 2,
                occurrenceId: `${scheduleId}:${updatedSchedule.nextOccurrenceAt}`,
                intentSequence: Math.max(0, (command.intentSequence ?? 1) - 1),
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      assert.equal(command.expectedVersion, 2, 'the valid retry must use the newer active version supplied by the conflict');
      return remoteReminder(command, { state: 'cancelled', enabled: false, version: 3, currentSchedule: updatedSchedule });
    },
  });
});

async function assertPreProjectionTaskCompletion({ replayedUpdateUnavailable = false } = {}) {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let taskId;
  let reminderId;
  let initialSchedule;
  let updatedSchedule;
  let knownReminder;
  let syncStatus = 200;
  const scheduleId = 'pre-projection-held-update-schedule';
  let cancellationAttempts = 0;
  let updateAttempts = 0;

  const remoteReminder = (command, { state, enabled, version, schedule }) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted: false,
      schedule,
      remote: {
        state,
        scheduleId,
        version,
        occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskTitle = 'Complete before projection during held update';
    const reminderTitle = 'Pre-projection held update schedule';
    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId, expectedScheduleId]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const confirmed = ledger?.accountId === accountId && ledger.reminders?.find((candidate) => candidate.id === reminder?.id
        && candidate.active === true && candidate.confirmed === true && candidate.scheduleId === expectedScheduleId
        && Number.isInteger(candidate.version) && candidate.occurrenceId);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' && confirmed
        ? { task, reminder, confirmed }
        : false;
    }, [taskTitle, reminderTitle, account.id, scheduleId]);
    const saved = await linked.jsonValue();
    taskId = saved.task.id;
    reminderId = saved.reminder.id;
    knownReminder = saved.confirmed;
    assert.ok(knownReminder?.active && knownReminder.scheduleId && Number.isInteger(knownReminder.version) && knownReminder.occurrenceId,
      'the opted-in account installation has a confirmed linked schedule before the projection gap');
    syncStatus = 503;

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: reminderTitle, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
    const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await edit.getByLabel('Time', { exact: true }).fill('09:12');
    const heldUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await heldUpdate;

    // The update is durable locally, but its response is still in flight. Reload
    // while sync is unavailable so the completion is genuinely pre-projection.
    const replayedUpdate = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update' && request.postDataJSON()?.reminderId === reminderId);
    await page.evaluate(([accountId, id, known]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      localStorage.setItem(taskKey, JSON.stringify({
        formatVersion: 2,
        tasks: snapshot.tasks,
        reminders: snapshot.reminders.map((reminder) => reminder.id === id ? {
          ...reminder,
          remote: {
            ...reminder.remote,
            state: 'pending',
            pendingOperation: 'update',
            scheduleId: known.scheduleId,
            version: known.version,
            occurrenceId: known.occurrenceId,
            intentSequence: (known.intentSequence ?? 0) + 1,
            idempotencyKey: `update:${reminder.id}:${known.scheduleId}:${(known.intentSequence ?? 0) + 1}`,
            issuedAt: '2035-01-01T09:02:00.000Z',
          },
        } : reminder),
        todos: [],
      }));
      localStorage.removeItem(`timetag-sync-v1:${accountId}`);
    }, [account.id, reminderId, knownReminder]);
    const replayedUpdateFailure = replayedUpdateUnavailable && page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update' && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 503);
    await page.reload();
    await replayedUpdate;
    if (replayedUpdateFailure) await replayedUpdateFailure;
    await page.getByText(taskTitle, { exact: true }).waitFor();
    const persistedUpdate = await page.waitForFunction(([accountId, id]) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      const planner = JSON.parse(localStorage.getItem(taskKey) ?? '{}');
      const reminder = planner?.reminders?.find((candidate) => candidate.id === id);
      return reminder?.schedule?.localTime === '09:12' ? reminder : false;
    }, [account.id, reminderId]);
    assert.ok(await persistedUpdate.jsonValue(), 'the locally persisted update survives the reload without a sync projection');

    const assertPersistedCancellation = async (version) => {
      await page.waitForFunction(([id, expectedVersion]) => {
        const generation = localStorage.getItem('timetag-planner-active-generation');
        const taskKey = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
        const planner = JSON.parse(localStorage.getItem(taskKey) ?? '{}');
        const reminder = planner?.reminders?.find((candidate) => candidate.id === id);
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return reminder?.remote?.state === 'cancelled'
          && ledger?.reminders?.some((candidate) => candidate.id === id && candidate.active === false && candidate.version === expectedVersion);
      }, [reminderId, version]);
    };

    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await row.waitFor();
    if (replayedUpdateFailure) {
      const acknowledgedCompletion = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === 'task-done' && response.request().postDataJSON()?.reminderId === reminderId
        && response.status() === 200);
      await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
      const completionResponse = await acknowledgedCompletion;
      assert.equal(await completionResponse.finished(), null, 'task completion is acknowledged while the sync projection remains unavailable');
      const completions = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
      assert.equal(completions.length, 1, 'exactly one task completion is sent after the replayed schedule update fails');
      assert.deepEqual(completions[0].body, {
        installationId: captures.find((entry) => entry.body?.operation === 'create' && entry.body?.reminderId === reminderId)?.body.installationId,
        operation: 'task-done', reminderId, taskId, scheduleId, expectedVersion: 1, occurrenceId: knownReminder.occurrenceId,
        intentSequence: (knownReminder.intentSequence ?? 0) + 2,
      }, 'the acknowledged completion retains the confirmed schedule identity without an update payload');
      assert.match(completions[0].idempotencyKey ?? '', /\S/, 'the acknowledged completion carries a nonempty Idempotency-Key header');
      await assertPersistedCancellation(2);
      assertMutationsBoundTo(account.id, captures, 'pre-projection unavailable update then acknowledged task completion');
      releaseUpdate();
      return;
    }
    const retryableFailure = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done' && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 503);
    await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await retryableFailure;
    const acceptedUpdate = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    releaseUpdate();
    const acceptedUpdateResponse = await acceptedUpdate;
    assert.equal(await acceptedUpdateResponse.finished(), null, 'the replayed update finishes before the cancellation retry is activated');
    const retainedFloor = await page.waitForFunction((id) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.some((candidate) => candidate.id === id && candidate.active === true && candidate.version === 1);
    }, reminderId);
    assert.equal(await retainedFloor.jsonValue(), true, 'the missing sync projection must not adopt the accepted stale update');

    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 409);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await conflict;

    const rebased = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-done'
      && response.request().postDataJSON()?.reminderId === reminderId
      && response.status() === 200);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
    });
    await rebased;

    await assertPersistedCancellation(3);

    const cancellations = captures.filter((entry) => entry.body?.operation === 'task-done' && entry.body?.reminderId === reminderId);
    assert.equal(cancellations.length, 3, 'the unavailable cancellation retries once before the stale server update can rebase it');
    assert.deepEqual(cancellations.map((entry) => entry.body.expectedVersion), [1, 1, 2], 'a retryable result never advances the cancellation version; only the conflict may rebase it');
    assert.equal(cancellations[0].idempotencyKey, cancellations[1].idempotencyKey, 'the unavailable cancellation retries with its exact original idempotency key');
    assert.equal(cancellations.every((entry) => entry.body.scheduleId === scheduleId && entry.body.taskId === taskId && entry.body.schedule === undefined), true, 'all cancellations retain the exact linked schedule identity and never upload a schedule body');
    assertMutationsBoundTo(account.id, captures, 'pre-projection held update cancellation retry');
  }, {
    captures,
    initialState: 'active',
    syncStatus: () => syncStatus,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    allowHttpError: ({ responseLabel }) => responseLabel.endsWith(' 503') || responseLabel.endsWith(' 409'),
    allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED' || message.includes('503 (Service Unavailable)') || message.includes('409 (Conflict)'),
    allowRequestFailure: ({ request }) => request.url().endsWith('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'update',
    expectedRequestFailureCount: 1,
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        initialSchedule = command.schedule;
        return remoteReminder(command, { state: 'active', enabled: true, version: 1, schedule: initialSchedule });
      }
      if (command.operation === 'update') {
        updatedSchedule = command.schedule;
        updateAttempts += 1;
        if (replayedUpdateUnavailable && updateAttempts === 2) {
          return { status: 503, body: { error: 'push-unavailable' } };
        }
        await updateReleased;
        return remoteReminder(command, { state: 'active', enabled: true, version: 2, schedule: updatedSchedule });
      }
      assert.equal(command.operation, 'task-done', 'only task completion may replace the held update');
      assert.equal(command.reminderId, reminderId, 'the lifecycle command keeps the edited reminder identity');
      if (replayedUpdateUnavailable) {
        assert.equal(command.expectedVersion, 1, 'the acknowledged completion starts from the confirmed schedule despite the unavailable replay');
        return remoteReminder(command, { state: 'cancelled', enabled: false, version: 2, schedule: initialSchedule });
      }
      if (cancellationAttempts++ === 0) {
        assert.equal(command.expectedVersion, 1, 'the first cancellation begins from the last confirmed schedule version');
        return { status: 503, body: { error: 'push-unavailable' } };
      }
      if (cancellationAttempts === 2) {
        assert.equal(command.expectedVersion, 1, 'the first retry must retain the original cancellation version while projection is unavailable');
        return { status: 409, body: { current: remoteReminder(command, { state: 'active', enabled: true, version: 2, schedule: updatedSchedule }).reminder } };
      }
      assert.equal(command.expectedVersion, 2, 'the post-conflict retry advances to the server-supplied version');
      return remoteReminder(command, { state: 'cancelled', enabled: false, version: 3, schedule: updatedSchedule });
    },
  });
}

test('a pre-projection task completion preserves its cancellation identity across a retryable failure before rebasing a stale update', async () => {
  await assertPreProjectionTaskCompletion();
});

test('a pre-projection task completion is acknowledged after its replayed schedule update is unavailable', async () => {
  await assertPreProjectionTaskCompletion({ replayedUpdateUnavailable: true });
});

test('archiving a linked task suspends its remote schedule and unarchiving resumes it without duplicate commands', async () => {
  const captures = [];
  const taskTitle = 'Archive a linked remote reminder';
  const reminderTitle = 'Follow up after archive';
  let taskId;
  let schedule;
  let version = 0;

  const remoteReminder = (command, enabled, state, deleted = false) => ({
    kind: 'success',
    reminder: {
      id: command.reminderId,
      taskId,
      kind: 'scheduled',
      enabled,
      deleted,
      schedule,
      remote: {
        state,
        scheduleId: 'archive-linked-schedule',
        version,
        occurrenceId: `archive-linked-schedule:${schedule.nextOccurrenceAt}`,
        intentSequence: command.intentSequence,
        issuedAt: new Date().toISOString(),
      },
    },
  });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskInput.fill(taskTitle);
    await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'New reminder', exact: true }).click();

    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' ? { task, reminder } : false;
    }, [taskTitle, reminderTitle, account.id]);
    const saved = await linked.jsonValue();
    assert.equal(saved.reminder.enabled, true, 'an archive suspension preserves the linked reminder preference');

    const archiveSuspension = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-delete' && response.status() === 200);
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByText('Archive', { exact: true }).first().click();
    await archiveSuspension;
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task?.status === 'archived' && reminder?.enabled === true && reminder.remote?.pendingOperation === undefined;
    }, [taskTitle, reminderTitle, account.id]);

    const archiveCommand = captures.findLast((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.equal(archiveCommand.body.operation, 'task-delete', 'archive suspends delivery without treating the task as completed');
    assert.equal(archiveCommand.body.taskId, saved.task.id, 'archive lifecycle command remains bound to its linked task');
    assert.equal(archiveCommand.body.schedule, undefined, 'archive suspension never uploads an unchanged schedule');
    assert.equal(archiveCommand.body.title, undefined, 'archive suspension never uploads the reminder title');

    await page.getByRole('button', { name: /^Archived 1$/ }).click();
    const archivedRow = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await archivedRow.getByRole('button', { name: 'Task options', exact: true }).click();
    const resume = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'task-undo-delete' && response.status() === 200);
    await page.getByText('Unarchive', { exact: true }).first().click();
    await resume;
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task?.status === 'active' && reminder?.enabled === true && reminder.remote?.state === 'active';
    }, [taskTitle, reminderTitle, account.id]);

    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const snapshot = raw && JSON.parse(raw);
      return snapshot?.tasks?.some((candidate) => candidate.title === expectedTask && candidate.status === 'active')
        && snapshot?.reminders?.some((candidate) => candidate.title === expectedReminder && candidate.remote?.state === 'active');
    }, [taskTitle, reminderTitle, account.id]);
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the acknowledged unarchive never replays a remote command after reload');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').every((entry) => entry.body?.title === undefined), true, 'the remote archive lifecycle never exposes the reminder title');
    assertMutationsBoundTo(account.id, captures, 'archive and unarchive linked reminder lifecycle');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.operation === 'create') {
        assert.equal(typeof command.taskId, 'string', 'the initial linked Create carries its owning task identity');
        taskId = command.taskId;
        schedule = command.schedule;
        version = 1;
        return remoteReminder(command, true, 'active');
      }
      if (command.operation === 'task-delete') {
        assert.equal(command.taskId, taskId, 'archive suspension remains linked to its original task');
        assert.equal(command.expectedVersion, 1, 'archive suspension keeps the known remote version');
        assert.equal(command.intentSequence, 2, 'archive suspension advances reminder ordering once');
        assert.equal(command.schedule, undefined, 'archive suspension keeps the existing server schedule private');
        version = 2;
        return remoteReminder(command, false, 'cancelled', true);
      }
      assert.equal(command.operation, 'task-undo-delete', 'unarchive restores the temporary archive suspension instead of reopening a completed task');
      assert.equal(command.taskId, taskId, 'unarchive preserves the original task association');
      assert.equal(command.expectedVersion, 2, 'unarchive targets the archived schedule version');
      assert.equal(command.intentSequence, 3, 'unarchive advances the archive cancellation fence');
      assert.equal(command.schedule, undefined, 'unarchive restores the retained future recurring schedule without uploading it again');
      version = 3;
      return remoteReminder(command, true, 'active');
    },
  });
});

test('Web Push is user-only: a signed-out Settings page does not register or request permission', async () => {
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0);
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0);
    assert.equal(await settings.getByText('Sign in to enable Web Push for this account and this device.', { exact: true }).count(), 1);
  }, { signedIn: false });
});

test('a guest save remains local across reload in English and Russian without requesting Web Push', async () => {
  const captures = [];
  const title = 'Guest local reminder';
  await withPage(async (page) => {
    const pushRequests = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/account/push/')) pushRequests.push(`${request.method()} ${path}`);
    });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const englishStatus = 'Saved on this device. Keep this tab open.';
    await page.getByText(englishStatus, { exact: true }).waitFor();
    assert.equal(await page.getByText(/waiting for server confirmation/i).count(), 0, 'a guest save never promises remote confirmation');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'saving locally never asks a guest for notification permission');
    assert.equal(captures.length, 0, 'saving locally never sends a Web Push request for a guest');
    assert.deepEqual(pushRequests, [], 'saving locally never starts a Web Push request for a guest');

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByText(englishStatus, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'reload does not request notification permission for a guest');
    assert.equal(captures.length, 0, 'reload does not create a deferred Web Push request for a guest');
    assert.deepEqual(pushRequests, [], 'reload does not start a deferred Web Push request for a guest');

    await page.evaluate(() => localStorage.setItem('timetag-language', 'ru'));
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Напоминания', exact: true }).click();
    await page.getByRole('heading', { name: 'Напоминания', exact: true }).waitFor();
    await page.getByText('Сохранено на этом устройстве. Оставьте вкладку открытой.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'Russian guest status does not request notification permission');
    assert.equal(captures.length, 0, 'Russian guest status does not create a Web Push request');
    assert.deepEqual(pushRequests, [], 'Russian guest status does not start a Web Push request');
  }, { signedIn: false, captures });
});

test('a confirmed installation shows pending confirmation only while its create request is in flight', async () => {
  let releaseCreate;
  const createHeld = new Promise((resolve) => { releaseCreate = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    await createConfirmedRemoteReminder(page, { title: 'Confirmed pending reminder', time: '09:01', confirmed: false });
    await page.getByText('Waiting for server confirmation.', { exact: true }).waitFor();
    releaseCreate();
  }, {
    async reminderCommandResponse(command) {
      if (command.operation === 'create') await createHeld;
      return undefined;
    },
  });
});

async function assertLinkedReminderWaitsForTaskAck({ dueBeforeAck, dueDuringCreate = false, createNotAdmitted = false, rejectionBeforeTick = false }) {
  const taskTitle = 'Task awaiting account acknowledgement';
  const reminderTitle = createNotAdmitted && !rejectionBeforeTick ? taskTitle : 'Reminder awaiting its task';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const captures = [];
  let releaseAck;
  const ackGate = new Promise((resolve) => { releaseAck = resolve; });
  let releaseLaterSync;
  const laterSyncGate = new Promise((resolve) => { releaseLaterSync = resolve; });
  let reportHeld;
  const heldRequest = new Promise((resolve) => { reportHeld = resolve; });
  let held = false;
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  let reportCommit;
  const createCommitted = new Promise((resolve) => { reportCommit = resolve; });
  let committedCommand;
  let fixturePage;
  let expectedAck;
  let fallbackGranted = false;
  let reportFallback;
  const fallbackRequested = new Promise((resolve) => { reportFallback = resolve; });
  let releaseFallback;
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });

  await withPage(async (page) => {
    fixturePage = page;
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.waitFor();
      const receipt = await waitForFixtureSignal(heldRequest, 'task acknowledgement held');
      const taskOperation = receipt.body.operations.find((operation) => operation.entity === 'task' && operation.kind === 'upsert');
      assert.ok(taskOperation?.entityId && taskOperation.operationId, 'a concrete task upsert reached the sync boundary');
      const ack = receipt.acknowledgements.find((entry) => entry.operationId === taskOperation.operationId && entry.entityId === taskOperation.entityId);
      assert.ok(ack && Number.isInteger(ack.revision) && ack.revision > 0, 'the held response contains the matching positive task revision');
      expectedAck = ack;

      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const local = await page.waitForFunction(({ uid, taskId, operationId, title }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        const reminder = state?.snapshot?.reminders?.find((candidate) => candidate.title === title && candidate.taskId === taskId);
        return reminder && state.pending?.some((entry) => entry.operationId === operationId)
          && !state.revisions?.[`task:${taskId}`] ? reminder : false;
      }, { uid: account.id, taskId: taskOperation.entityId, operationId: taskOperation.operationId, title: reminderTitle }).then((handle) => handle.jsonValue());
      assert.ok(local.id, 'the linked reminder exists in the account projection while its task operation remains pending');
      await page.clock.fastForward(3_000);
      const scheduleCommands = () => captures.filter((entry) => entry.path === '/api/account/push/reminders/commands' && entry.body?.schedule);
      assert.equal(scheduleCommands().length, 0, 'no active schedule is uploaded before this task is acknowledged');
      if (dueBeforeAck) {
        await page.clock.fastForward(60_000);
        await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
        await assertGenericReminderNotification(page, local.id, occurredAt);
        assert.equal(scheduleCommands().length, 0, 'the already due occurrence was not uploaded while acknowledgement was held');
      }

      releaseAck();
      await page.waitForFunction(({ uid, taskId, operationId, revision }) => {
        const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        return state?.revisions?.[`task:${taskId}`] === revision && !state.pending?.some((entry) => entry.operationId === operationId);
      }, { uid: account.id, taskId: taskOperation.entityId, operationId: taskOperation.operationId, revision: ack.revision });
      releaseLaterSync();
      if (dueDuringCreate) {
        const command = await waitForFixtureSignal(createCommitted, createNotAdmitted ? 'linked create held before admission' : 'linked create committed before its response');
        const enabledInstallation = captures.find((entry) => entry.method === 'PUT'
          && entry.path.startsWith('/api/account/push/subscriptions/'));
        assert.ok(enabledInstallation, 'the browser enabled a concrete installation before scheduling');
        assert.equal(enabledInstallation.path, `/api/account/push/subscriptions/${command.installationId}`);
        assert.equal(command.reminderId, local.id);
        assert.equal(command.taskId, taskOperation.entityId);
        assert.equal(command.taskRevision, ack.revision);
        assert.equal(command.schedule.nextOccurrenceAt, occurredAt);
        assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the create reaches the server while the occurrence is still in the future');

        const fallbackPath = '/api/account/push/reminders/fallback';
        const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
        const receiveCreateResponse = async () => {
          const createResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/push/reminders/commands'
            && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
            && response.request().postDataJSON()?.reminderId === local.id);
          releaseCreate();
          const created = await createResponse;
          assert.equal(created.status(), createNotAdmitted ? 422 : 200);
          if (createNotAdmitted) assert.deepEqual(await created.json(), { kind: 'rejected', code: 'invalid-schedule' });
          assert.equal(await created.finished(), null);
        };
        if (rejectionBeforeTick) {
          assert.equal(command.schedule.cadence, 'once');
          // The server clock has reached the due instant when it rejects Create.
          // The browser is still 50 ms behind and has not run its due tick.
          const beforeDue = Date.parse(occurredAt) - 50;
          await page.clock.pauseAt(new Date(beforeDue));
          await receiveCreateResponse();
          await page.clock.runFor(25);
          assert.equal(await page.evaluate(() => Date.now()), beforeDue + 25);
          assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 0, 'the rejected Create cannot request fallback before the occurrence is due');
          assert.deepEqual(await notifications(), [], 'the rejected Create cannot notify before the occurrence is due');
          await page.clock.fastForward(3_500);
          await waitForFixtureSignal(fallbackRequested, 'linked Once fallback after pre-tick Create rejection');
          assert.deepEqual(await notifications(), [], 'the due occurrence must wait for the account-bound local grant');
        }
        const fallbackResponse = page.waitForResponse((response) => new URL(response.url()).pathname === fallbackPath
          && response.request().method() === 'POST');
        if (rejectionBeforeTick) releaseFallback();
        else await page.clock.fastForward(60_000);
        const fallback = await fallbackResponse;
        assert.equal(fallback.status(), 200);
        assert.deepEqual(await fallback.json(), { state: createNotAdmitted ? 'local' : 'remote' });
        assert.equal(await fallback.finished(), null);
        const fallbacks = captures.filter((entry) => entry.path === fallbackPath);
        assert.equal(fallbacks.length, 1, 'the due occurrence asks the server once');
        assert.equal(fallbacks[0].accountHeader, encodeURIComponent(account.id));
        assert.deepEqual(fallbacks[0].body, { installationId: command.installationId, reminderId: local.id, occurredAt });
        if (createNotAdmitted) {
          assert.equal(fallbacks[0].pendingTask, encodeURIComponent(taskOperation.entityId));
          assert.equal(fallbacks[0].taskRevision, String(ack.revision));
          assert.equal(fallbackGranted, true, 'the server grants local ownership only for the due, unadmitted create');
          if (rejectionBeforeTick) await page.clock.runFor(1_000);
          await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
          await page.locator('.timetag-toast-card').getByText(`Reminder: ${reminderTitle}`, { exact: true }).waitFor();
          await assertGenericReminderNotification(page, local.id, occurredAt);
        }
        await page.clock.fastForward(3_000);
        assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), createNotAdmitted ? 1 : 0,
          'the fallback decision determines local delivery while create is in flight');

        if (!rejectionBeforeTick) await receiveCreateResponse();
      } else if (!dueBeforeAck) {
        await page.waitForFunction((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')?.reminders
          ?.some((entry) => entry.id === id && entry.active && entry.scheduleId), local.id);
      }
      await page.clock.fastForward(3_000);
      const commands = scheduleCommands();
      if (dueBeforeAck) {
        assert.equal(commands.length, 0, 'acknowledgement cannot upload the expired one-off occurrence');
        assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 1, 'acknowledgement cannot duplicate the local delivery');
      } else {
        assert.equal(commands.length, 1, 'the eligible reminder is scheduled exactly once after acknowledgement');
        assert.equal(commands[0].body.reminderId, local.id);
        assert.equal(commands[0].body.taskId, taskOperation.entityId);
        assert.equal(commands[0].body.taskRevision, ack.revision, 'the linked schedule is fenced by the verified task sync revision');
        if (dueDuringCreate) {
          assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), createNotAdmitted ? 1 : 0,
            'subsequent ticks and the create response cannot duplicate the fallback decision');
          if (rejectionBeforeTick) {
            assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback').length, 1,
              'subsequent ticks do not request another decision for the delivered occurrence');
          }
        }
      }
      assertMutationsBoundTo(account.id, captures, 'acknowledged linked reminder');
    } finally {
      releaseAck();
      releaseLaterSync();
      releaseCreate();
      releaseFallback();
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    async reminderCommandResponse(command) {
      if (!dueDuringCreate || command.operation !== 'create') return;
      committedCommand = command;
      reportCommit(command);
      await waitForFixtureSignal(createGate, 'release held linked create', 15_000);
      if (createNotAdmitted) return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
    },
    async fallbackResponse(body, headers) {
      if (!dueDuringCreate) return;
      if (rejectionBeforeTick) {
        reportFallback();
        await waitForFixtureSignal(fallbackGate, 'release the Once fallback grant', 15_000);
        const request = captures.find((entry) => entry.body === body);
        if (request?.accountHeader !== encodeURIComponent(account.id)) return { status: 409 };
      }
      if (body.installationId === committedCommand?.installationId
        && body.reminderId === committedCommand?.reminderId
        && body.occurredAt === committedCommand?.schedule.nextOccurrenceAt) {
        if (!createNotAdmitted) return { state: 'remote' };
        if (headers.pendingTask === encodeURIComponent(committedCommand.taskId)
          && headers.taskRevision === String(expectedAck?.revision)
          && await fixturePage.evaluate((instant) => Date.now() >= Date.parse(instant), body.occurredAt)) {
          fallbackGranted = true;
          return { state: 'local' };
        }
      }
      return { status: 409 };
    },
    ...(createNotAdmitted ? {
      expectedErrors: ['POST /api/account/push/reminders/commands 422'],
      expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
      allowConsoleError: (message) => message.includes('422'),
    } : {}),
    async beforeSyncResponse(receipt) {
      if (!held && receipt.body.operations.some((operation) => operation.entity === 'task' && operation.kind === 'upsert')) {
        held = true;
        reportHeld(receipt);
        await ackGate;
      } else if (held && dueBeforeAck) {
        await laterSyncGate;
      }
    },
  });
}

test('a linked reminder stays local until its task is acknowledged, then schedules once with consent', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false });
});

test('a linked one-off due before task acknowledgement delivers locally once without a stale upload', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: true });
});

test('a committed linked create owns its due occurrence while its response is held', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true });
});

test('a due linked create held before admission transfers once to local delivery', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true, createNotAdmitted: true });
});

test('a linked one-off still arbitrates its due occurrence after Create is rejected before the first due tick', async () => {
  await assertLinkedReminderWaitsForTaskAck({ dueBeforeAck: false, dueDuringCreate: true, createNotAdmitted: true, rejectionBeforeTick: true });
});

async function assertLateLinkedOnceCreate({ peerRestoresTask = false, paginatedPeerRestore = false } = {}) {
  const taskTitle = 'Task with a linked Once Create in flight';
  const originalTitle = 'Original linked Once title';
  const peerTitle = 'Linked Once title from another device';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const scheduleId = 'linked-once-portable-edit-schedule';
  const occurrenceId = `${scheduleId}:${occurredAt}`;
  const commandPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let releaseCreate;
  const heldCreate = new Promise((resolve) => { releaseCreate = resolve; });
  let releaseRestoredActivation;
  const heldRestoredActivation = new Promise((resolve) => { releaseRestoredActivation = resolve; });
  let originalCommand;
  let queueRestoredPage;

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      const addTask = input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      await input.fill(taskTitle);
      await addTask.click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(originalTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === commandPath
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const create = await createRequest;
      const { installationId, reminderId, taskId, taskRevision, schedule } = create.postDataJSON();
      assert.ok(installationId && reminderId && taskId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(taskRevision, syncServer.revisions.get(`task:${taskId}`));
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, occurredAt);

      let panelButton = row.getByRole('button', { name: `Inspect reminders for ${taskTitle}`, exact: true });
      await panelButton.click();
      let panel = page.getByRole('group', { name: `Reminders for ${taskTitle}`, exact: true });
      await panel.getByText(/Waiting for server confirmation\./).waitFor();
      const originalRevision = await page.waitForFunction(({ key, id }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        return !state?.pending?.some((entry) => entry.entity === 'reminder' && entry.entityId === id)
          && state?.revisions?.[`reminder:${id}`];
      }, { key: syncKey, id: reminderId }).then((handle) => handle.jsonValue());

      const restoredTaskTitle = 'Restored task from another device';
      const restoredTaskRevision = taskRevision + 2;
      const peerRevision = originalRevision + (paginatedPeerRestore ? 2 : 1);
      // The portable reminder retains the same intent and carries no installation receipt.
      const peerReminder = {
        id: reminderId, taskId, title: peerTitle, kind: 'scheduled', enabled: true, deleted: false,
        schedule, remote: { state: 'active' },
      };
      let peerPull;
      let restoredPull;
      if (peerRestoresTask) {
        const originalTask = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalTask?.payload?.title, taskTitle, 'the restoration uses the acknowledged task wire payload');
        const tombstone = { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true };
        const restored = { entity: 'task', entityId: taskId, revision: restoredTaskRevision, deleted: false, payload: { ...originalTask.payload, title: restoredTaskTitle } };
        syncServer.revisions.set(`task:${taskId}`, restoredTaskRevision);
        if (paginatedPeerRestore) {
          for (let index = 0; index < 998; index += 1) {
            const entityId = `f1a8a3ed-be00-4d18-a000-${String(index).padStart(12, '0')}`;
            syncServer.remoteChanges.set(`task:${entityId}`, { entity: 'task', entityId, revision: 2, deleted: true });
          }
          syncServer.remoteChanges.set(`deleted-task:${taskId}`, tombstone);
          removeRemoteReminder(syncServer, reminderId, originalRevision + 1);
          queueRestoredPage = () => {
            syncServer.remoteChanges.set(`task:${taskId}`, restored);
            publishRemoteReminder(syncServer, peerReminder, peerRevision);
          };
          restoredPull = page.waitForResponse(async (candidate) => new URL(candidate.url()).pathname === '/api/account/sync'
            && candidate.status() === 200 && (await candidate.json()).changes.some((change) => change.entityId === taskId && !change.deleted));
        } else {
          // Two peer commits for the same entity can also arrive in one incremental response.
          syncServer.remoteChanges.set(`deleted-task:${taskId}`, tombstone);
          syncServer.remoteChanges.set(`task:${taskId}`, restored);
        }
        peerPull = page.waitForResponse(async (candidate) => new URL(candidate.url()).pathname === '/api/account/sync'
          && candidate.status() === 200 && (await candidate.json()).changes.some((change) => change.entityId === taskId && change.deleted === true));
      }
      if (!paginatedPeerRestore) publishRemoteReminder(syncServer, peerReminder, peerRevision);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      if (peerPull) {
        const pull = await peerPull;
        const firstPage = await pull.json();
        if (restoredPull) {
          const secondPull = await restoredPull;
          const secondPage = await secondPull.json();
          assert.equal(firstPage.changes.length, 1000, 'deletion lands on the full page boundary');
          assert.deepEqual(firstPage.changes.slice(-2), [
            { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true },
            { entity: 'reminder', entityId: reminderId, revision: originalRevision + 1, deleted: true },
          ]);
          assert.equal(secondPull.request().postDataJSON().cursor, firstPage.cursor, 'restoration uses the continuation cursor');
          assert.deepEqual(secondPage.changes.map(({ entity, entityId, revision, deleted }) => [entity, entityId, revision, deleted]), [
            ['task', taskId, restoredTaskRevision, false], ['reminder', reminderId, peerRevision, false],
          ]);
        } else {
          assert.deepEqual(firstPage.changes.filter((change) => change.entity === 'task' && change.entityId === taskId)
            .map(({ deleted, revision }) => [deleted, revision]), [[true, taskRevision + 1], [false, restoredTaskRevision]]);
        }
        const restoredRow = page.getByText(restoredTaskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
        await restoredRow.waitFor();
        assert.equal(await row.count(), 0, 'the old task title is replaced by the peer restoration');
        panelButton = restoredRow.getByRole('button', { name: `Inspect reminders for ${restoredTaskTitle}`, exact: true });
        panel = page.getByRole('group', { name: `Reminders for ${restoredTaskTitle}`, exact: true });
        if (!(await panel.isVisible())) await panelButton.click();
        assert.equal(await panel.getByText(/ · Confirmed$/).count(), 0, 'the restored task starts without a confirmed schedule');
      }
      const projected = await page.waitForFunction(({ key, id, revision, title }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminder = state?.snapshot?.reminders?.find((entry) => entry.id === id);
        return state?.revisions?.[`reminder:${id}`] === revision && reminder?.title === title && reminder;
      }, { key: syncKey, id: reminderId, revision: peerRevision, title: peerTitle }).then((handle) => handle.jsonValue());
      assert.equal(projected.taskId, taskId);
      assert.equal(projected.enabled, true);
      assert.deepEqual(projected.schedule, schedule);
      assert.equal(projected.remote?.scheduleId, undefined, 'the live projection has no confirmed installation receipt');
      await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
      const commands = () => captures.filter(({ path, body }) => path === commandPath && body?.reminderId === reminderId);
      if (!peerRestoresTask) assert.equal(commands().length, 1, 'the portable edit must not start another command while Create is held');

      const response = page.waitForResponse((candidate) => candidate.request() === create);
      releaseCreate();
      const accepted = await response;
      assert.equal(accepted.status(), 200);
      const receipt = await accepted.json();
      assert.deepEqual(receipt.reminder.schedule, schedule);
      assert.equal(receipt.reminder.remote.version, 1);
      assert.equal(receipt.reminder.remote.scheduleId, scheduleId);
      assert.equal(await accepted.finished(), null);

      // Exercise the reconciler again before the due tick.
      const unrelatedTitle = 'Unrelated task added after Create acknowledgement';
      await input.fill(unrelatedTitle);
      await addTask.click();
      await page.getByText(unrelatedTitle, { exact: true }).waitFor();
      if (peerRestoresTask) {
        // Keep any fresh activation response pending while checking the outcome of the old receipt.
        await page.clock.fastForward(5_000);
        if (!(await panel.isVisible())) await panelButton.click();
        await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
        assert.equal(await panel.getByText(/ · Confirmed$/).count(), 0, 'the old receipt cannot confirm the restored task’s reminder');
        const ledger = await page.evaluate((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id) ?? [], reminderId);
        assert.ok(ledger.every((entry) => entry.scheduleId !== scheduleId || entry.version !== 1 || entry.active !== true || entry.confirmed !== true),
          'the old receipt cannot become the active confirmed remote schedule for the restored task');
        const laterActivations = commands().slice(1).filter(({ body }) => body.schedule);
        const priorKey = await create.headerValue('Idempotency-Key');
        assert.ok(priorKey, 'the original remote activation uses an idempotency key');
        assert.ok(laterActivations.every(({ body, idempotencyKey }) => body.taskId === taskId && body.taskRevision === restoredTaskRevision
          && idempotencyKey && idempotencyKey !== priorKey), 'any replacement activation uses the restored task revision and a distinct idempotency key');
        assertMutationsBoundTo(account.id, captures, 'late linked Once Create after peer task restoration');
        return;
      }
      await page.waitForFunction(({ uid, iid, id, tid, sid, oid, due }) => {
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const reminder = ledger?.reminders?.find((entry) => entry.id === id);
        return ledger?.accountId === uid && ledger.installationId === iid
          && reminder?.taskId === tid && reminder.active === true && reminder.confirmed === true
          && reminder.version === 1 && reminder.scheduleId === sid && reminder.occurrenceId === oid
          && reminder.schedule?.cadence === 'once' && reminder.schedule?.nextOccurrenceAt === due;
      }, { uid: account.id, iid: installationId, id: reminderId, tid: taskId, sid: scheduleId, oid: occurrenceId, due: occurredAt });
      if (!(await panel.isVisible())) await panelButton.click();
      await panel.getByRole('button', { name: `Edit reminder: ${peerTitle}`, exact: true }).waitFor();
      await panel.getByText(/ · Confirmed$/).waitFor();
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the confirmation and unrelated render both occur before the due tick');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 0);

      const fallbackResponse = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === fallbackPath
        && candidate.request().method() === 'POST');
      await page.clock.fastForward(60_000);
      const fallback = await fallbackResponse;
      assert.equal(fallback.status(), 200);
      assert.deepEqual(fallback.request().postDataJSON(), { installationId, reminderId, occurredAt });
      assert.deepEqual(await fallback.json(), { state: 'remote' });
      assert.equal(await fallback.finished(), null);
      await page.clock.fastForward(5_000);
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), [],
        'remote ownership of the due occurrence prevents a local system notification');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 1, 'the occurrence is arbitrated once');
      assert.equal(commands().length, 1, 'the original Create remains the only command for this reminder');
      assertMutationsBoundTo(account.id, captures, 'late linked Once Create after portable title edit');
    } finally {
      releaseCreate();
      releaseRestoredActivation();
    }
  }, {
    captures,
    syncCaptures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    beforeSyncResponse() {
      queueRestoredPage?.();
      queueRestoredPage = undefined;
    },
    async reminderCommandResponse(command) {
      if (peerRestoresTask && originalCommand && command.reminderId === originalCommand.reminderId) {
        if (command.schedule) await waitForFixtureSignal(heldRestoredActivation, 'release replacement activation after checking the old receipt', 15_000);
        return {
          kind: 'success',
          reminder: {
            id: command.reminderId, taskId: originalCommand.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
            schedule: command.schedule ?? originalCommand.schedule,
            remote: {
              state: command.schedule ? 'active' : 'cancelled', scheduleId,
              version: 2, occurrenceId,
              intentSequence: command.intentSequence, issuedAt: '2035-01-01T09:00:40.000Z',
            },
          },
        };
      }
      if (command.operation !== 'create' || originalCommand) return;
      originalCommand = command;
      await waitForFixtureSignal(heldCreate, 'release linked Once Create after the portable title edit', 15_000);
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, deleted: false,
          schedule: command.schedule,
          remote: {
            state: 'active', scheduleId, version: 1, occurrenceId,
            intentSequence: command.intentSequence, issuedAt: '2035-01-01T09:00:30.000Z',
          },
        },
      };
    },
    fallbackResponse(body) {
      const matches = originalCommand?.installationId === body.installationId && originalCommand.reminderId === body.reminderId
        && originalCommand.schedule.nextOccurrenceAt === body.occurredAt;
      return { state: matches ? 'remote' : 'pending' };
    },
  });
}

test('a late linked Once Create confirms the unchanged schedule after a live portable title edit', async () => {
  await assertLateLinkedOnceCreate();
});

test('a late linked Once Create cannot confirm a peer-restored task lifetime', async () => {
  await assertLateLinkedOnceCreate({ peerRestoresTask: true });
});

test('a late linked Once Create cannot confirm across a paginated peer restore', async () => {
  await assertLateLinkedOnceCreate({ peerRestoresTask: true, paginatedPeerRestore: true });
});

async function editLinkedTaskInSyncConflict(page, row, { syncKey, taskOperation, taskRevision }) {
  const taskId = taskOperation.entityId;
  const syncPath = '/api/account/sync';
  const serverRecord = { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true };
  const isTaskEdit = (operation) => operation.entity === 'task' && operation.entityId === taskId && operation.kind === 'upsert';
  const cursor = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null')?.cursor, syncKey);
  assert.ok(cursor, 'the linked task and edited reminder already have an incremental Sync checkpoint');

  await page.route(`**${syncPath}`, async (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    const operation = body?.operations?.find(isTaskEdit);
    if (!operation || request.method() !== 'POST' || body.expectedUid !== account.id
      || await request.headerValue('X-TimeTag-Account') !== encodeURIComponent(account.id)) return route.fallback();
    return route.fulfill({ status: 409, json: {
      protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
      cursor: body.cursor, changes: [], acknowledgements: [], rejected: [],
      conflicts: [{ operationId: operation.operationId, entityId: taskId, baseRevision: operation.baseRevision, serverRecord }],
    } });
  });

  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
  const deadline = editor.getByLabel('Deadline date and time', { exact: true });
  const newDeadline = '2035-01-02T10:30';
  assert.notEqual((await deadline.inputValue()).slice(0, 16), newDeadline);
  await deadline.fill(newDeadline);
  const conflictResponse = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath
    && response.status() === 409 && response.request().postDataJSON()?.operations?.some(isTaskEdit));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  const response = await conflictResponse;
  const request = response.request().postDataJSON();
  assert.equal(request.operations.length, 1, 'only the local task edit is awaiting Sync');
  const [operation] = request.operations;
  assert.ok(operation.operationId && request.requestId && request.deviceId);
  assert.equal(operation.baseRevision, taskRevision, 'the edit uses the last acknowledged task revision');
  assert.equal(operation.payload.title, taskOperation.payload.title);
  assert.notDeepEqual(operation.payload, taskOperation.payload, 'the UI deadline edit changes the portable task');
  assert.equal(request.cursor, cursor);
  const conflict = { operationId: operation.operationId, entityId: taskId, baseRevision: taskRevision, serverRecord };
  assert.deepEqual(await response.json(), {
    protocolVersion: 1, requestId: request.requestId, expectedUid: account.id, deviceId: request.deviceId,
    cursor, changes: [], acknowledgements: [], rejected: [], conflicts: [conflict],
  }, 'the deletion arrives only as the authoritative record of the matching write conflict');

  const readConflict = ({ key, operationId }) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    const stored = state?.conflicts?.find((entry) => entry.operation.operationId === operationId);
    return stored && { cursor: state.cursor, conflict: stored, pending: state.pending?.find((entry) => entry.operationId === operationId) };
  };
  const lookup = { key: syncKey, operationId: operation.operationId };
  const expected = { cursor, conflict: { operation, serverRecord }, pending: operation };
  const observed = await page.waitForFunction(readConflict, lookup).then((handle) => handle.jsonValue());
  assert.deepEqual(observed, expected, 'the unresolved conflict is durably observed before the held Update is released');
  const conflictDialog = page.locator('dialog[aria-labelledby="timetag-sync-conflicts-title"]');
  await conflictDialog.waitFor();
  await page.keyboard.press('Escape');
  await conflictDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(readConflict, lookup), expected, 'dismissing the dialog leaves the conflict unresolved');
  return async () => assert.deepEqual(await page.evaluate(readConflict, lookup), expected,
    'the late Push receipt leaves the task edit and its unresolved Sync conflict intact');
}

async function assertLateLinkedOnceUpdate({ peerRestoresTask = false, peerDeletesTaskInConflict = false }) {
  const taskTitle = 'Task with a linked Once Update in flight';
  const peerTitle = 'Same task after a peer change';
  const reminderTitle = 'Linked Once with an edited time';
  const initialDue = '2035-01-01T09:10:00.000Z';
  const updatedDue = '2035-01-01T09:25:00.000Z';
  const scheduleId = 'held-linked-once-update-schedule';
  const commandPath = '/api/account/push/reminders/commands';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let releaseUpdate;
  let releaseActivation;
  let signalActivation;
  const heldUpdate = new Promise((resolve) => { releaseUpdate = resolve; });
  const heldActivation = new Promise((resolve) => { releaseActivation = resolve; });
  const activationStarted = new Promise((resolve) => { signalActivation = resolve; });
  let initialCommand;
  let updateCommand;

  const isCommand = (request) => request.method() === 'POST' && new URL(request.url()).pathname === commandPath;
  const taskRow = (page, title) => page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
  const waitForReceipt = (page, { reminderId, taskId, installationId, version, due }) => page.waitForFunction((expected) => {
    const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
    return ledger?.accountId === expected.accountId && ledger.installationId === expected.installationId
      && ledger.reminders?.some((entry) => entry.id === expected.reminderId && entry.taskId === expected.taskId
        && entry.scheduleId === expected.scheduleId && entry.active === true && entry.confirmed === true
        && entry.version === expected.version && entry.schedule?.nextOccurrenceAt === expected.due);
  }, { accountId: account.id, scheduleId, reminderId, taskId, installationId, version, due });
  const settledReminder = (page, reminderId, due) => page.waitForFunction(({ key, id, due }) => {
    const state = JSON.parse(localStorage.getItem(key) ?? 'null');
    const reminder = state?.snapshot?.reminders?.find((entry) => entry.id === id);
    const revision = state?.revisions?.[`reminder:${id}`];
    return Number.isInteger(revision) && !state.pending?.some((entry) => entry.entity === 'reminder' && entry.entityId === id)
      && reminder?.schedule?.nextOccurrenceAt === due
      ? { revision, schedule: reminder.schedule, title: reminder.title, taskId: reminder.taskId, enabled: reminder.enabled }
      : false;
  }, { key: syncKey, id: reminderId, due }).then((handle) => handle.jsonValue());

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
      const addTask = taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      if (peerDeletesTaskInConflict) {
        await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
      }
      await taskInput.fill(taskTitle);
      await addTask.click();
      const row = taskRow(page, taskTitle);
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:10');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createResponse = page.waitForResponse((response) => isCommand(response.request())
        && response.request().postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const created = await createResponse;
      assert.equal(created.status(), 200);
      const { installationId, reminderId, taskId, taskRevision, schedule } = created.request().postDataJSON();
      assert.ok(installationId && reminderId && taskId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, initialDue);
      const identity = { installationId, reminderId, taskId };
      await waitForReceipt(page, { ...identity, version: 1, due: initialDue });
      const beforeEdit = await settledReminder(page, reminderId, initialDue);
      assert.equal(beforeEdit.taskId, taskId);
      assert.equal(beforeEdit.enabled, true);

      await page.getByRole('button', { name: 'Reminders', exact: true }).click();
      await page.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).click();
      const edit = page.getByRole('form', { name: 'Edit reminder', exact: true });
      await edit.getByLabel('Time', { exact: true }).fill('09:25');
      const updateRequest = page.waitForRequest((request) => isCommand(request)
        && request.postDataJSON()?.reminderId === reminderId && request.postDataJSON()?.operation === 'update');
      await edit.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const update = await updateRequest;
      const updateBody = update.postDataJSON();
      assert.equal(updateBody.taskId, taskId);
      assert.equal(updateBody.taskRevision, taskRevision);
      assert.equal(updateBody.expectedVersion, 1);
      assert.equal(updateBody.schedule.nextOccurrenceAt, updatedDue);
      const updateKey = await update.headerValue('Idempotency-Key');
      assert.ok(updateKey, 'the held Update sends a concrete idempotency key');
      const edited = await settledReminder(page, reminderId, updatedDue);
      assert.ok(edited.revision > beforeEdit.revision, 'Sync acknowledges the edited business schedule while Push remains held');
      assert.deepEqual(edited.schedule, updateBody.schedule);

      const taskOperation = syncCaptures.flatMap(({ operations }) => operations)
        .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
      assert.equal(taskOperation?.payload?.title, taskTitle);
      const peerRevision = taskRevision + (peerRestoresTask ? 2 : 1);
      let assertConflictRetained;
      if (peerDeletesTaskInConflict) {
        await page.getByRole('button', { name: 'Tasks', exact: true }).click();
        assertConflictRetained = await editLinkedTaskInSyncConflict(page, row, { syncKey, taskOperation, taskRevision });
      } else {
        const peerTask = { entity: 'task', entityId: taskId, revision: peerRevision, deleted: false,
          payload: { ...taskOperation.payload, title: peerTitle } };
        if (peerRestoresTask) {
          syncServer.remoteChanges.set(`deleted-task:${taskId}`,
            { entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true });
        }
        syncServer.revisions.set(`task:${taskId}`, peerRevision);
        syncServer.remoteChanges.set(`task:${taskId}`, peerTask);
        const peerPull = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/sync'
          && response.status() === 200 && (await response.json()).changes.some((entry) => entry.entityId === taskId));
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const { changes } = await (await peerPull).json();
        assert.deepEqual(changes, peerRestoresTask
          ? [{ entity: 'task', entityId: taskId, revision: taskRevision + 1, deleted: true }, peerTask]
          : [peerTask], 'the incremental pull changes only the task');
        await page.getByRole('button', { name: 'Tasks', exact: true }).click();
        await page.waitForFunction(({ key, id, revision }) => {
          return JSON.parse(localStorage.getItem(key) ?? 'null')?.revisions?.[`task:${id}`] === revision;
        }, { key: syncKey, id: taskId, revision: peerRevision });
      }

      const panelTitle = peerDeletesTaskInConflict ? taskTitle : peerTitle;
      const projectedRow = taskRow(page, panelTitle);
      await projectedRow.getByRole('button', { name: `Inspect reminders for ${panelTitle}`, exact: true }).click();
      const panel = page.getByRole('group', { name: `Reminders for ${panelTitle}`, exact: true });
      const editButton = panel.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true });
      const confirmed = panel.getByText(/ · Confirmed$/);
      await editButton.waitFor();
      assert.deepEqual(await settledReminder(page, reminderId, updatedDue), edited,
        'the observed task replacement or edit leaves the reminder business and Sync revision intact');

      const updateResponse = page.waitForResponse((response) => response.request() === update);
      releaseUpdate();
      const late = await updateResponse;
      assert.equal(late.status(), 200);
      const receipt = (await late.json()).reminder;
      assert.deepEqual(receipt.schedule, edited.schedule);
      assert.equal(receipt.remote.version, 2);
      assert.equal(receipt.remote.scheduleId, scheduleId);
      assert.equal(await late.finished(), null);

      if (peerDeletesTaskInConflict) {
        await page.clock.fastForward(5_000);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const active = await page.evaluate(({ id, taskId }) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id && entry.taskId === taskId && entry.active === true && entry.confirmed === true) ?? [],
        { id: reminderId, taskId });
        assert.deepEqual(active, [], 'the late Update 200 cannot confirm a schedule for the task deleted in the Sync conflict');
        await editButton.waitFor();
        assert.equal(await confirmed.count(), 0, 'the unresolved task edit shows no Confirmed reminder');
        assert.deepEqual(captures.filter(({ path, body }) => path === commandPath && body?.taskId === taskId && body.schedule)
          .map(({ body }) => body.operation), ['create', 'update'], 'no fresh activation is sent for the deleted task');
        await assertConflictRetained();
      } else if (!peerRestoresTask) {
        await waitForReceipt(page, { ...identity, version: 2, due: updatedDue });
        await confirmed.waitFor();
        assert.deepEqual(captures.filter(({ path, body }) => path === commandPath && body?.reminderId === reminderId)
          .map(({ body }) => body.operation), ['create', 'update'], 'the ordinary same-task edit retains the in-flight Update');
      } else {
        // Run reconciliation while every replacement success is still held.
        await page.clock.fastForward(5_000);
        await editButton.waitFor();
        assert.equal(await confirmed.count(), 0, 'the held Update 200 cannot confirm the restored task’s reminder');
        const active = await page.evaluate((id) => JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null')
          ?.reminders?.filter((entry) => entry.id === id && entry.active === true && entry.confirmed === true) ?? [], reminderId);
        assert.deepEqual(active, [], 'neither the old Create nor the held Update remains an active confirmed schedule');

        await waitForFixtureSignal(activationStarted, 'fresh activation after the task restore');
        const activations = captures.filter(({ path, body }) => path === commandPath
          && body?.reminderId === reminderId && body.schedule);
        assert.equal(activations.length, 3, 'the Create and held Update are followed by one fresh activation');
        const fresh = activations[2];
        assert.equal(fresh.body.taskId, taskId);
        assert.equal(fresh.body.taskRevision, peerRevision);
        assert.equal(fresh.body.installationId, installationId);
        assert.deepEqual(fresh.body.schedule, edited.schedule);
        assert.ok(fresh.idempotencyKey && fresh.idempotencyKey !== updateKey, 'the restored task starts a distinct activation');
        releaseActivation();
        await waitForReceipt(page, { ...identity, version: 4, due: updatedDue });
        await confirmed.waitFor();
        assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), updatedDue), 'the new confirmation precedes the future occurrence');
      }
      assertMutationsBoundTo(account.id, captures, 'held linked Once Update');
    } finally {
      releaseUpdate();
      releaseActivation();
    }
  }, {
    captures,
    syncCaptures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    ...(peerDeletesTaskInConflict ? {
      expectedErrors: ['POST /api/account/sync 409'],
      expectedErrorUrls: [new URL('/api/account/sync', baseUrl).href],
      allowConsoleError: (message) => message.includes('409 (Conflict)'),
    } : {}),
    async reminderCommandResponse(command) {
      let version;
      if (!initialCommand && command.operation === 'create') {
        initialCommand = command;
        version = 1;
      } else if (!updateCommand && command.operation === 'update') {
        updateCommand = command;
        version = 2;
        await waitForFixtureSignal(heldUpdate, 'release old linked Update after the peer pull', 15_000);
      } else if (command.schedule) {
        signalActivation(command);
        version = 4;
        await waitForFixtureSignal(heldActivation, 'release the new linked activation after checking the old Update', 15_000);
      } else {
        version = 3;
      }
      const schedule = command.schedule ?? updateCommand?.schedule ?? initialCommand.schedule;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
          schedule,
          remote: {
            state: command.schedule ? 'active' : 'cancelled', scheduleId, version,
            occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`, intentSequence: command.intentSequence,
            issuedAt: `2035-01-01T09:00:0${version}.000Z`,
          },
        },
      };
    },
  });
}

test('a late linked Once Update confirms after an ordinary peer edit of the same task', async () => {
  await assertLateLinkedOnceUpdate({ peerRestoresTask: false });
});

test('a late linked Once Update cannot confirm a peer-restored task lifetime', async () => {
  await assertLateLinkedOnceUpdate({ peerRestoresTask: true });
});

test('a late linked Once Update cannot confirm a task deleted in a Sync write conflict', async () => {
  await assertLateLinkedOnceUpdate({ peerDeletesTaskInConflict: true });
});

test('a clean resync cannot retain a confirmed Once schedule from the previous task lifetime', async () => {
  const taskTitle = 'Task before retention reset';
  const restoredTitle = 'Same task restored after retention reset';
  const reminderTitle = 'Confirmed Once before retention reset';
  const due = '2035-01-01T09:25:00.000Z';
  const capturePath = '/api/account/push/reminders/commands';
  const syncPath = '/api/account/sync';
  const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
  const newCursor = 'bootstrap-after-retention-reset';
  const scheduleId = 'retention-reset-once-schedule';
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  let originalSchedule;
  let releaseActivation;
  let signalActivation;
  const heldActivation = new Promise((resolve) => { releaseActivation = resolve; });
  const activationStarted = new Promise((resolve) => { signalActivation = resolve; });

  await withPage(async (page) => {
    const taskRow = (title) => page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    const openReminders = async (title) => {
      const panel = page.getByRole('group', { name: `Reminders for ${title}`, exact: true });
      if (!await panel.isVisible()) await taskRow(title).getByRole('button', { name: `Inspect reminders for ${title}`, exact: true }).click();
      await panel.getByRole('button', { name: `Edit reminder: ${reminderTitle}`, exact: true }).waitFor();
      return panel;
    };
    const confirmed = (panel) => panel.getByText(/ · Confirmed$/);
    const confirmedVersion = (reminderId) => page.evaluate((id) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((entry) => entry.id === id && entry.active === true && entry.confirmed === true)?.version ?? null;
    }, reminderId);

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      await taskRow(taskTitle).getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:25');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const initialResponse = page.waitForResponse((response) => new URL(response.url()).pathname === capturePath
        && response.request().postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const created = await initialResponse;
      assert.equal(created.status(), 200);
      const { taskId, taskRevision, reminderId, installationId, schedule } = created.request().postDataJSON();
      const originalKey = await created.request().headerValue('Idempotency-Key');
      assert.ok(taskId && reminderId && installationId && originalKey && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, due);
      await confirmed(await openReminders(taskTitle)).waitFor();
      assert.equal(await confirmedVersion(reminderId), 1, 'the old task has a confirmed browser schedule before the reset');

      const baseline = await page.waitForFunction(({ key, taskId, reminderId }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminderRevision = state?.revisions?.[`reminder:${reminderId}`];
        return state?.cursor && state.pending?.length === 0 && state.revisions?.[`task:${taskId}`] && reminderRevision
          && { cursor: state.cursor, reminderRevision };
      }, { key: syncKey, taskId, reminderId }).then((handle) => handle.jsonValue());
      const operations = syncCaptures.flatMap((entry) => entry.operations);
      const taskPayload = operations.find((entry) => entry.entity === 'task' && entry.entityId === taskId)?.payload;
      const reminderPayload = operations.find((entry) => entry.entity === 'reminder' && entry.entityId === reminderId)?.payload;
      assert.equal(taskPayload?.title, taskTitle);
      assert.equal(reminderPayload?.taskId, taskId);
      assert.deepEqual(reminderPayload.schedule, schedule);

      const firstLiveRevision = taskRevision + 2;
      const liveRevision = firstLiveRevision + 2;
      const restoredTask = { entity: 'task', entityId: taskId, revision: liveRevision, deleted: false,
        payload: { ...taskPayload, title: restoredTitle } };
      const liveReminder = { entity: 'reminder', entityId: reminderId, revision: baseline.reminderRevision,
        deleted: false, payload: reminderPayload };
      syncServer.revisions.set(`task:${taskId}`, liveRevision);
      await page.route(`**${syncPath}`, async (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        if (body.cursor === baseline.cursor) {
          return route.fulfill({ status: 409, json: { code: 'RESYNC_REQUIRED', retryable: false } });
        }
        if (body.cursor !== null) return route.fallback();
        // A legacy client receives the compatible bootstrap so it can reach the behavioral assertion.
        const optedIn = await request.headerValue('X-TimeTag-Task-Lifetime') === '1';
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: account.id, deviceId: body.deviceId,
          cursor: newCursor, changes: [optedIn ? { ...restoredTask, firstLiveRevision } : restoredTask, liveReminder],
          acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      const expired = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath && response.status() === 409);
      const nextBootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === syncPath
        && response.status() === 200 && response.request().postDataJSON()?.cursor === null);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      assert.equal((await expired).request().postDataJSON().cursor, baseline.cursor);
      const bootstrap = await nextBootstrap;
      const bootstrapRequest = bootstrap.request();
      assert.equal(await bootstrapRequest.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(bootstrapRequest.postDataJSON().operations, [], 'clean resync fetches the current snapshot without replaying old writes');
      const { changes } = await bootstrap.json();
      assert.deepEqual(changes.map(({ entity, entityId, deleted }) => [entity, entityId, deleted]), [
        ['task', taskId, false], ['reminder', reminderId, false],
      ], 'the bootstrap never supplies a tombstone or the old lifetime');
      await page.waitForFunction(({ key, cursor, taskId, liveRevision }) => {
        const state = JSON.parse(localStorage.getItem(key) ?? 'null');
        return state?.cursor === cursor && state.revisions?.[`task:${taskId}`] === liveRevision;
      }, { key: syncKey, cursor: newCursor, taskId, liveRevision });
      const restoredPanel = await openReminders(restoredTitle);
      assert.equal(await taskRow(taskTitle).count(), 0);
      await page.clock.fastForward(5_000);
      assert.equal(await confirmed(restoredPanel).count(), 0, 'the restored task cannot show Confirmed while its fresh activation is held');
      assert.equal(await confirmedVersion(reminderId), null, 'the old active receipt is not attached to the restored task');
      assert.equal(await bootstrapRequest.headerValue('X-TimeTag-Task-Lifetime'), '1');
      assert.deepEqual(changes, [{ ...restoredTask, firstLiveRevision }, liveReminder]);

      await waitForFixtureSignal(activationStarted, 'fresh activation after retention reset');
      const activations = captures.filter(({ path, body }) => path === capturePath && body?.reminderId === reminderId && body.schedule);
      assert.equal(activations.length, 2, 'one fresh activation follows the original create');
      const fresh = activations[1];
      assert.deepEqual([fresh.body.installationId, fresh.body.taskId, fresh.body.taskRevision], [installationId, taskId, liveRevision]);
      assert.deepEqual(fresh.body.schedule, schedule, 'the restored activation keeps the future Once intent');
      assert.ok(fresh.idempotencyKey && fresh.idempotencyKey !== originalKey);
      releaseActivation();
      await confirmed(restoredPanel).waitFor();
      assert.equal(await confirmedVersion(reminderId), 3, 'only the fresh activation confirms delivery for the restored task');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), due), 'the newly confirmed Once is still in the future');
      assertMutationsBoundTo(account.id, captures, 'linked Once after clean resync');
    } finally {
      releaseActivation();
    }
  }, {
    captures, syncCaptures, syncServer, clockTime: '2035-01-01T09:00:00.000Z', timezoneId: 'UTC',
    expectedErrors: ['POST /api/account/sync 409'],
    expectedErrorUrls: [new URL(syncPath, baseUrl).href],
    allowConsoleError: (message) => message.includes('409 (Conflict)'),
    async reminderCommandResponse(command) {
      const version = !originalSchedule ? 1 : command.schedule ? 3 : 2;
      originalSchedule ??= command.schedule;
      if (version === 3) {
        signalActivation();
        await waitForFixtureSignal(heldActivation, 'release the fresh activation after checking the old schedule', 15_000);
      }
      const schedule = command.schedule ?? originalSchedule;
      return { kind: 'success', reminder: {
        id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: Boolean(command.schedule), deleted: false,
        schedule, remote: {
          state: command.schedule ? 'active' : 'cancelled', scheduleId, version,
          occurrenceId: `${scheduleId}:${schedule.nextOccurrenceAt}`,
          intentSequence: command.intentSequence, issuedAt: `2035-01-01T09:00:0${version}.000Z`,
        },
      } };
    },
  });
});

async function assertLegacyLinkedReminderAfterImport(outcome = 'renewed') {
  const taskTitle = 'Task retained during Push import';
  const editedTaskTitle = 'Task renamed before its Sync acknowledgement';
  const ackBeforeTick = outcome === 'daily-ack-before-tick';
  const daily = ackBeforeTick || outcome === 'daily-ack-after-tick';
  const cadence = daily ? 'daily' : 'once';
  const reminderTitle = outcome === 'daily-ack-after-tick' ? taskTitle
    : daily ? 'Daily reminder retained during Push import' : 'Future Once retained during Push import';
  const clockTime = '2035-01-01T09:00:00.000Z';
  const due = '2035-01-01T09:25:00.000Z';
  const tomorrow = '2035-01-02T09:25:00.000Z';
  const commandsPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const ledgerKey = 'timetag-push-synced-reminders';
  const scheduleId = `legacy-import-${cadence}-schedule`;
  const occurrenceId = `${scheduleId}:${due}`;
  const captures = [];
  const syncCaptures = [];
  const syncServer = createSyncServer();
  const waitsThroughDue = outcome === 'pending-edit-due';
  const pendingEdit = outcome === 'pending-edit' || waitsThroughDue;
  const peerEdit = outcome === 'peer-edit';
  const interrupted = outcome === 'interrupted';
  const unreadableAck = outcome === 'unreadable-ack';
  const retries = interrupted || unreadableAck;
  const renews = daily || outcome === 'renewed' || outcome === 'pending-edit' || retries || peerEdit;
  const expectedStatus = renews || waitsThroughDue ? 200 : outcome === 'cancelled' ? 409 : 422;
  const failureStatus = interrupted ? 503 : expectedStatus;
  const editOperationId = 'legacy-import-pending-title-edit';
  const truncatedAck = '{"kind":"success","reminder":';
  const isTaskEdit = (operation) => operation.operationId === editOperationId;
  let serverReminder;
  let committedRenewal;
  let renewalMutations = 0;
  let occurrenceState = 'queued';
  let releaseEdit;
  const heldEdit = new Promise((resolve) => { releaseEdit = resolve; });
  let releaseFallback;
  const heldFallback = new Promise((resolve) => { releaseFallback = resolve; });
  let releaseReopen;
  const heldReopen = new Promise((resolve) => { releaseReopen = resolve; });
  let releaseRetry;
  const heldRetry = new Promise((resolve) => { releaseRetry = resolve; });
  let failFirstReopen = interrupted;
  const subscriptionRecords = new Map();
  let releaseFirstPeerCommand;
  const heldFirstPeerCommand = new Promise((resolve) => { releaseFirstPeerCommand = resolve; });
  const peerReceipt = new Map();

  async function settlePeerRenewal(command, request, firstTab) {
    if (firstTab) await waitForFixtureSignal(heldFirstPeerCommand, 'release the first tab renewal after its peer commits', 20_000);
    const key = await request.headerValue('Idempotency-Key');
    const payload = request.postData();
    const receipt = peerReceipt.get(key);
    if (receipt) {
      return receipt.payload === payload ? receipt.result : { status: 409, body: { error: 'idempotency-key-reused' } };
    }
    const original = captures.find(({ path }) => path === commandsPath)?.body;
    const currentTaskRevision = syncServer.revisions.get(`task:${original.taskId}`);
    if (!key || await request.headerValue('X-TimeTag-Account') !== encodeURIComponent(account.id)
      || command.operation !== 'task-reopen' || command.installationId !== original.installationId
      || command.reminderId !== original.reminderId || command.taskId !== original.taskId
      || command.scheduleId !== scheduleId || Object.hasOwn(command, 'schedule')
      || ![currentTaskRevision - 1, currentTaskRevision].includes(command.taskRevision)) {
      return { status: 422, body: { kind: 'rejected', code: 'task_not_confirmed' } };
    }
    if (command.expectedVersion !== serverReminder.remote.version) {
      return { status: 409, body: { kind: 'conflict', current: serverReminder } };
    }
    serverReminder = {
      ...serverReminder,
      remote: { ...serverReminder.remote, version: serverReminder.remote.version + 1, intentSequence: command.intentSequence },
    };
    renewalMutations += 1;
    occurrenceState = 'queued';
    const result = { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
    peerReceipt.set(key, { payload, result });
    return result;
  }

  await withPage(async (page) => {
    const task = (title, tab = page) => tab.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    let displayedTitle = taskTitle;
    let imported = false;
    const panel = () => page.getByRole('group', { name: `Reminders for ${displayedTitle}`, exact: true });
    const confirmed = () => panel().getByText(/ · Confirmed$/);
    const commands = () => captures.filter(({ path }) => path === commandsPath);
    const isCommandRequest = (request) => new URL(request.url()).pathname === commandsPath && request.method() === 'POST';
    const isFallbackRequest = (request) => new URL(request.url()).pathname === fallbackPath;
    const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
    const assertGenericSystemAlert = async (tag) => {
      assert.deepEqual((await notifications()).map(({ title, body, tag }) => ({ title, body, tag })),
        [{ title: 'TimeTag', body: 'Reminder due', tag }],
        'exactly one imported linked grant uses generic lock-screen copy for its own occurrence');
    };
    const inAppAlert = (title) => page.locator('.timetag-toast-card').getByText(`Reminder: ${title}`, { exact: true });
    const seedUrl = new URL('/__timetag_test_push_tab_seed', baseUrl).href;
    const openSeedDocument = async (tab) => {
      await tab.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TimeTag test seed</title>' }), { times: 1 });
      await tab.goto(seedUrl);
      assert.equal(await tab.title(), 'TimeTag test seed');
    };
    const commandRequests = [];
    const fallbackRequests = [];
    const commandStatuses = [];
    page.on('request', (request) => {
      if (isCommandRequest(request)) commandRequests.push(request);
      if (isFallbackRequest(request)) fallbackRequests.push(request);
    });
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === commandsPath) commandStatuses.push(response.status());
    });
    const openReminders = async (tab = page, title = displayedTitle) => {
      const reminders = tab.getByRole('group', { name: `Reminders for ${title}`, exact: true });
      if (!await reminders.isVisible()) {
        await task(title, tab).getByRole('button', { name: `Inspect reminders for ${title}`, exact: true }).click();
      }
      const editName = imported && waitsThroughDue ? /^Edit reminder:/ : `Edit reminder: ${reminderTitle}`;
      await reminders.getByRole('button', { name: editName, exact: typeof editName === 'string' }).waitFor();
      return reminders;
    };

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      if (waitsThroughDue || daily) {
        await settings.getByRole('checkbox', { name: 'Reminder due: In-app message', exact: true }).check();
        await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      }
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      await task(taskTitle).getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:25');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      if (daily) {
        await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
        await editor.getByRole('option', { name: 'Daily', exact: true }).click();
      }
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      await openReminders();
      await confirmed().waitFor();

      assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), [['POST', 'create']],
        'the original linked schedule was confirmed once');
      assert.deepEqual(commandStatuses, [200]);
      const original = commands()[0];
      const { installationId, reminderId, taskId, schedule, intentSequence } = original.body;
      assert.ok(installationId && reminderId && taskId && original.idempotencyKey && Number.isSafeInteger(intentSequence));
      assert.equal(schedule.cadence, cadence);
      assert.equal(schedule.nextOccurrenceAt, due);
      const taskRevision = syncServer.revisions.get(`task:${taskId}`);
      assert.ok(Number.isSafeInteger(taskRevision) && taskRevision > 0);
      const liveRevision = pendingEdit ? taskRevision + 1 : outcome === 'task-restored' ? taskRevision + 2 : taskRevision;
      const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
      await page.waitForFunction(({ syncKey, taskId, reminderId, taskRevision, due }) => {
        const sync = JSON.parse(localStorage.getItem(syncKey) ?? 'null');
        const reminder = sync?.snapshot?.reminders?.find((entry) => entry.id === reminderId);
        return sync?.pending?.length === 0 && sync.revisions?.[`task:${taskId}`] === taskRevision
          && sync.revisions?.[`reminder:${reminderId}`] > 0 && reminder?.enabled === true
          && reminder.taskId === taskId && reminder.schedule.nextOccurrenceAt === due;
      }, { syncKey, taskId, reminderId, taskRevision, due });
      const reminderRevision = syncServer.revisions.get(`reminder:${reminderId}`);
      const firedOccurrenceId = `reminder:${reminderId}:${due}`;

      // Reproduce the SQLite-era persisted receipt. The import keeps its server
      // identity and subscription while cancelling the unproved queued occurrence.
      let edit;
      if (pendingEdit) {
        const originalWrite = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalWrite?.payload.title, taskTitle);
        edit = {
          ...originalWrite, operationId: editOperationId, baseRevision: taskRevision,
          occurredAt: await page.evaluate(() => new Date().toISOString()),
          payload: { ...originalWrite.payload, title: editedTaskTitle },
        };
        displayedTitle = editedTaskTitle;
      }
      if (peerEdit) {
        // End the setup document before publishing the imported ledger and removing its Sync proof.
        // Its running app still has the previously acknowledged revision in memory.
        await openSeedDocument(page);
      }
      const legacy = await page.evaluate(({ ledgerKey, reminderId, syncKey, taskId, restoredRevision, edit, untitled, awaitsProof }) => {
        const ledger = JSON.parse(localStorage.getItem(ledgerKey));
        const { taskRevision: _taskRevision, linkedIntent: _linkedIntent, ...entry } = ledger.reminders.find(({ id }) => id === reminderId);
        ledger.reminders = [entry];
        localStorage.setItem(ledgerKey, JSON.stringify(ledger));
        if (restoredRevision !== null || edit || untitled || awaitsProof) {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          if (awaitsProof) delete sync.revisions[`task:${taskId}`];
          if (restoredRevision !== null) {
            // The peer restored the task. The legacy Push receipt cannot prove that lifetime.
            sync.revisions[`task:${taskId}`] = restoredRevision;
          }
          if (edit) {
            // A persisted title edit uses the existing account outbox and optimistic projection.
            sync.pending.push(edit);
            sync.snapshot.tasks.find(({ id }) => id === taskId).title = edit.payload.title;
          }
          if (untitled) {
            // Older linked records can omit their label and display the linked task title in-app.
            delete sync.snapshot.reminders.find(({ id }) => id === reminderId).title;
          }
          localStorage.setItem(syncKey, JSON.stringify(sync));
        }
        return entry;
      }, { ledgerKey, reminderId, syncKey, taskId, restoredRevision: outcome === 'task-restored' ? liveRevision : null,
        edit, untitled: waitsThroughDue, awaitsProof: peerEdit });
      imported = true;
      assert.deepEqual(legacy, {
        id: reminderId, taskId, confirmed: true, active: true, schedule, scheduleId, version: 1, occurrenceId, intentSequence,
      });
      occurrenceState = waitsThroughDue ? 'migration-cancelled' : 'cancelled';
      if (!pendingEdit) syncServer.revisions.set(`task:${taskId}`, liveRevision);
      if (outcome === 'cancelled') {
        serverReminder = {
          ...serverReminder, enabled: false,
          remote: { ...serverReminder.remote, state: 'cancelled', version: 2, cancelledBy: 'cancel', manualDisabled: true },
        };
      }

      const subscriptionPath = `/api/account/push/subscriptions/${installationId}`;
      const reloadRetainedReminder = async () => {
        const subscription = page.waitForResponse((response) => new URL(response.url()).pathname === subscriptionPath
          && response.request().method() === 'GET');
        if (peerEdit) await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        else await page.reload({ waitUntil: 'domcontentloaded' });
        const status = await subscription;
        assert.equal(status.status(), 200);
        assert.equal((await status.json()).state, 'active', 'the same installation remains subscribed');
        await openReminders();
      };

      if (peerEdit) {
        const tabB = await page.context().newPage();
        tabB.setDefaultTimeout(5_000);
        const peerErrors = [];
        tabB.on('pageerror', (error) => peerErrors.push(error.message));
        tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
        tabB.on('requestfailed', (request) => peerErrors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
        tabB.on('response', (response) => {
          if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
            peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
          }
        });
        await tabB.route('**/*', (route) => {
          if (new URL(route.request().url()).origin === target.origin) return route.fallback();
          peerErrors.push(`off-origin request: ${route.request().url()}`);
          return route.abort();
        });
        const fixtureKey = 'timetag-test-push-browser-fixture';
        const browserSubscription = await page.evaluate((key) => sessionStorage.getItem(key), fixtureKey);
        assert.ok(browserSubscription && JSON.parse(browserSubscription).subscription, 'the original mock browser owns a subscription');
        await openSeedDocument(tabB);
        await tabB.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: fixtureKey, value: browserSubscription });
        await tabB.addInitScript(installPushBrowserFixture, {});
        await installAccountAndPushRoutes(tabB, {
          captures, syncCaptures, syncServer, subscriptionRecords,
          reminderCommandResponse: (command, request) => settlePeerRenewal(command, request, false),
        });
        await tabB.clock.install({ time: new Date(clockTime) });
        const subscriptionUrl = new URL(subscriptionPath, baseUrl).href;
        const activeSubscription = () => tabB.waitForResponse((response) => response.url() === subscriptionUrl
          && response.request().method() === 'GET');
        const initialPeerSubscription = activeSubscription();
        initialPeerSubscription.catch(() => {});
        await tabB.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        assert.equal((await (await initialPeerSubscription).json()).state, 'active');
        const initialPeerPanel = await openReminders(tabB, taskTitle);
        await reloadRetainedReminder();
        const peerSeed = await tabB.evaluate(({ ledgerKey, syncKey, reminderId, taskId }) => {
          const ledger = JSON.parse(localStorage.getItem(ledgerKey));
          const sync = JSON.parse(localStorage.getItem(syncKey));
          const receipt = ledger.reminders.find(({ id }) => id === reminderId);
          return [ledger.installationId, receipt.scheduleId, receipt.version, receipt.taskRevision, sync.revisions[`task:${taskId}`]];
        }, { ledgerKey, syncKey, reminderId, taskId });
        assert.deepEqual(peerSeed, [installationId, scheduleId, legacy.version, undefined, undefined],
          'both subscribed documents hydrate the same legacy schedule before receiving task proof');
        assert.deepEqual([await confirmed().count(), await initialPeerPanel.getByText(/ · Confirmed$/).count()], [0, 0]);
        assert.equal(commands().length, 1, 'neither tab has started renewal');

        const originalTask = syncCaptures.flatMap(({ operations }) => operations)
          .find(({ entity, entityId, kind }) => entity === 'task' && entityId === taskId && kind === 'upsert');
        assert.equal(originalTask?.payload?.title, taskTitle);
        const acceptTaskProof = async (tab, revision, payload) => {
          const proof = { entity: 'task', entityId: taskId, revision, deleted: false, payload };
          syncServer.revisions.set(`task:${taskId}`, revision);
          syncServer.remoteChanges.set(`task:${taskId}`, proof);
          const received = tab.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/sync'
            && response.status() === 200 && (await response.json()).changes.some(({ entityId, revision: actual }) => entityId === taskId && actual === revision));
          received.catch(() => {});
          await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
          const response = await received;
          assert.deepEqual((await response.json()).changes, [proof], 'Sync proves one live task revision without a deletion or replacement');
          assert.equal(await response.request().headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        };
        const firstRequest = page.waitForRequest(isCommandRequest);
        firstRequest.catch(() => {});
        await acceptTaskProof(page, taskRevision, originalTask.payload);
        const first = await firstRequest;
        const renewedSequence = first.postDataJSON().intentSequence;
        assert.ok(Number.isSafeInteger(renewedSequence) && renewedSequence > intentSequence);
        assert.deepEqual(first.postDataJSON(), {
          operation: 'task-reopen', installationId, reminderId, taskId, taskRevision, expectedVersion: legacy.version,
          scheduleId, occurrenceId, intentSequence: renewedSequence,
        });
        const key = await first.headerValue('Idempotency-Key');
        assert.ok(key && key !== original.idempotencyKey);
        assert.equal(await first.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.equal(await confirmed().count(), 0, 'the first tab awaits acknowledgement of its legacy renewal');

        const newRevision = taskRevision + 1;
        assert.equal(syncServer.revisions.get(`task:${taskId}`), taskRevision, 'the fixture starts the title edit at the held revision');
        const peerRequest = tabB.waitForRequest(isCommandRequest);
        peerRequest.catch(() => {});
        await acceptTaskProof(tabB, newRevision, { ...originalTask.payload, title: editedTaskTitle });
        await task(editedTaskTitle, tabB).waitFor();
        await tabB.waitForFunction(({ syncKey, taskId, revision }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return sync.revisions[`task:${taskId}`] === revision;
        }, { syncKey, taskId, revision: newRevision });
        const peer = await peerRequest;
        const peerResponse = await peer.response();
        assert.equal(peerResponse?.status(), 200);
        const peerResult = await peerResponse.json();
        assert.deepEqual([peerResult.kind, peerResult.reminder.remote.scheduleId, peerResult.reminder.remote.version,
          peerResult.reminder.remote.occurrenceId, peerResult.reminder.schedule], ['success', scheduleId, 2, occurrenceId, schedule]);
        const peerPanel = await openReminders(tabB, editedTaskTitle);
        await peerPanel.getByText(/ · Confirmed$/).waitFor();
        releaseFirstPeerCommand();
        const firstResponse = await first.response();
        const firstResult = await firstResponse?.json();
        assert.deepEqual({ key: await peer.headerValue('Idempotency-Key'), payload: peer.postDataJSON(),
          delayedStatus: firstResponse?.status(), delayedError: firstResult?.error },
        { key, payload: first.postDataJSON(), delayedStatus: 200, delayedError: undefined },
        'a peer at r+1 must reuse the original pinned command, so its earlier commit can be replayed by the first tab');

        assert.deepEqual(firstResult, peerResult, 'both browsers receive the same server receipt');
        await confirmed().waitFor();
        await page.clock.fastForward(20_000);
        await tabB.clock.fastForward(20_000);
        const reloadedPeer = activeSubscription();
        reloadedPeer.catch(() => {});
        await tabB.reload({ waitUntil: 'domcontentloaded' });
        assert.equal((await (await reloadedPeer).json()).state, 'active');
        await (await openReminders(tabB, editedTaskTitle)).getByText(/ · Confirmed$/).waitFor();
        const settled = await tabB.evaluate(({ ledgerKey, reminderId }) => JSON.parse(localStorage.getItem(ledgerKey))
          .reminders.find(({ id }) => id === reminderId), { ledgerKey, reminderId });
        assert.deepEqual([settled?.taskRevision, settled?.scheduleId, settled?.version, settled?.active, settled?.confirmed,
          settled?.occurrenceId, settled?.schedule], [taskRevision, scheduleId, 2, true, true, occurrenceId, schedule]);
        assert.deepEqual(commands().map(({ body }) => body.operation), ['create', 'task-reopen', 'task-reopen']);
        assert.equal(renewalMutations, 1, 'two browser requests and a reload mutate the remote reminder only once');
        assert.equal(occurrenceState, 'queued');
        assert.equal(captures.filter(({ path, method }) => path === subscriptionPath && method !== 'GET').length, 1,
          'the original opt-in is the only mutation of this shared installation');
        assertMutationsBoundTo(account.id, captures, 'two tabs renewing the same imported reminder');
        assert.deepEqual(peerErrors, []);
        return;
      }

      const reopenRequest = waitsThroughDue ? null : page.waitForRequest(isCommandRequest);
      // A stale Confirmed result is the primary regression, even when no command is sent.
      reopenRequest?.catch(() => {});
      const editRequest = pendingEdit && page.waitForRequest((request) => new URL(request.url()).pathname === '/api/account/sync'
        && request.method() === 'POST' && request.postDataJSON()?.operations.some(isTaskEdit));
      if (editRequest) editRequest.catch(() => {});
      await reloadRetainedReminder();
      await page.clock.fastForward(2_000);
      if (editRequest) {
        const request = await editRequest;
        assert.deepEqual(request.postDataJSON().operations, [edit], 'the reloaded browser submits the original pending title edit');
        assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        const pendingSync = await page.evaluate(({ syncKey, taskId }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return { revision: sync.revisions[`task:${taskId}`], pending: sync.pending };
        }, { syncKey, taskId });
        assert.equal(pendingSync.revision, taskRevision, 'the browser still has only the old acknowledged revision');
        assert.deepEqual(pendingSync.pending, [edit], 'the title edit remains durable with its Sync response held');
        assert.deepEqual([await confirmed().count(), commandRequests.length], [0, 1],
          'a pending task edit permits neither old Confirmed nor an early reopen');

        if (waitsThroughDue) {
          const untitled = await page.evaluate(({ syncKey, reminderId, taskId }) => {
            const { snapshot } = JSON.parse(localStorage.getItem(syncKey));
            const reminder = snapshot.reminders.find(({ id }) => id === reminderId);
            return [reminder.taskId, Object.hasOwn(reminder, 'title'), snapshot.tasks.find(({ id }) => id === taskId).title];
          }, { syncKey, reminderId, taskId });
          assert.deepEqual(untitled, [taskId, false, editedTaskTitle], 'the retained reminder has no label of its own');
          const dueTime = Date.parse(due);
          assert.ok(await page.evaluate((instant) => Date.now() < instant, dueTime));
          await page.clock.pauseAt(new Date(dueTime - 2_000));
          assert.equal(fallbackRequests.length, 0, 'the linked Once never requests fallback before its due time');
          assert.deepEqual(await notifications(), [], 'there is no system alert before the due time');

          const dueFallback = page.waitForRequest(isFallbackRequest);
          dueFallback.catch(() => {});
          await page.clock.runFor(3_000);
          const fallback = await dueFallback;
          assert.ok(await page.evaluate((instant) => Date.now() >= instant, dueTime));
          assert.equal(fallback.method(), 'POST');
          assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt: due });
          assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
          assert.equal(await fallback.headerValue('X-TimeTag-Pending-Task'), null);
          assert.equal(await fallback.headerValue('X-TimeTag-Task-Revision'), null);
          assert.deepEqual([await confirmed().count(), commandRequests.length], [0, 1],
            'the due tick cannot restore confirmation or send another schedule command without live task proof');
          assert.deepEqual(await notifications(), [], 'no system alert is delivered while the arbiter decision is held');

          await page.clock.resume();
          const grant = page.waitForResponse((response) => response.request() === fallback);
          releaseFallback();
          const granted = await grant;
          assert.equal(granted.status(), 200);
          assert.deepEqual(await granted.json(), { state: 'local' });
          await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
          await inAppAlert(editedTaskTitle).waitFor();
          await assertGenericSystemAlert(firedOccurrenceId);
          assert.equal(commandRequests.length, 1, 'account-bound local delivery did not need a schedule command');
        }

        releaseEdit();
        const ack = await request.response();
        assert.equal(ack?.status(), 200);
        assert.deepEqual((await ack.json()).acknowledgements, [{ operationId: editOperationId, entityId: taskId, revision: liveRevision }]);

        if (waitsThroughDue) {
          // A running timer checkpoint may advance the task revision again
          // before the Sync outbox drains.
          await page.clock.runFor(20_000);
          const projection = await page.waitForFunction(({ syncKey, taskId, reminderId, liveRevision, reminderRevision, editedTaskTitle, due, firedOccurrenceId }) => {
            const sync = JSON.parse(localStorage.getItem(syncKey));
            const taskRevision = sync.revisions[`task:${taskId}`];
            const firedRevision = sync.revisions[`reminder:${reminderId}`];
            const reminder = sync.snapshot.reminders.find(({ id }) => id === reminderId);
            if (taskRevision >= liveRevision && firedRevision > reminderRevision
              && sync.pending.length === 0
              && sync.snapshot.tasks.find(({ id }) => id === taskId)?.title === editedTaskTitle
              && reminder?.lastFiredAt === due && reminder.lastFiredOccurrenceId === firedOccurrenceId) {
              return { taskRevision, firedRevision };
            }
            return false;
          }, { syncKey, taskId, reminderId, liveRevision, reminderRevision, editedTaskTitle, due, firedOccurrenceId });

          const writes = syncCaptures.flatMap(({ operations }) => operations);
          assert.equal(writes.filter(isTaskEdit).length, 1, 'the original title edit was sent only once');
          const subsequentWrites = writes.slice(writes.findIndex(isTaskEdit) + 1);
          const checkpoints = subsequentWrites.filter(({ entity }) => entity === 'task');
          const firedWrites = subsequentWrites.filter(({ entity }) => entity === 'reminder');
          assert.equal(firedWrites.length, 1, 'the due occurrence produces one fired reminder write');
          assert.equal(subsequentWrites.length, checkpoints.length + 1, 'no other entities are written after the held edit');
          let expectedTaskRevision = liveRevision;
          let previousRemainingSec = edit.payload.remainingSec;
          for (const { operationId, kind, entityId, baseRevision, payload } of checkpoints) {
            assert.deepEqual(
              [kind, entityId, baseRevision, payload.title, payload.timerStatus, payload.originalDurationSec],
              ['upsert', taskId, expectedTaskRevision, editedTaskTitle, 'running', edit.payload.originalDurationSec],
            );
            assert.ok(payload.remainingSec > 0 && payload.remainingSec < previousRemainingSec,
              'the checkpoint advances the existing running timer without replacing the title edit');
            previousRemainingSec = payload.remainingSec;
            expectedTaskRevision += 1;
            assert.deepEqual(syncServer.acknowledgements.get(operationId),
              { operationId, entityId: taskId, revision: expectedTaskRevision });
          }
          const [firedReminder] = firedWrites;
          assert.deepEqual(
            [firedReminder.kind, firedReminder.entityId, firedReminder.baseRevision, firedReminder.payload.taskId,
              firedReminder.payload.schedule, firedReminder.payload.lastFiredAt, firedReminder.payload.lastFiredOccurrenceId],
            ['upsert', reminderId, reminderRevision, taskId, schedule, due, firedOccurrenceId],
          );
          assert.deepEqual(await projection.jsonValue(),
            { taskRevision: expectedTaskRevision, firedRevision: reminderRevision + 1 });
          await assertGenericSystemAlert(firedOccurrenceId);
          assert.equal(fallbackRequests.length, 1, 'the consumed occurrence is not arbitrated again after Sync acknowledgement');
          assert.equal(await confirmed().count(), 0, 'Sync acknowledgement never confirms the consumed Once occurrence');
          assert.deepEqual(commandStatuses, [200], 'only the original Create was acknowledged');
          assert.equal(commandRequests.length, 1, 'Sync acknowledgement does not reschedule a consumed Once occurrence');
          assertMutationsBoundTo(account.id, captures, 'legacy linked Once due after Push import');
          return;
        }
        await page.waitForFunction(({ syncKey, taskId, liveRevision }) => {
          const sync = JSON.parse(localStorage.getItem(syncKey));
          return sync.revisions[`task:${taskId}`] === liveRevision && sync.pending.length === 0;
        }, { syncKey, taskId, liveRevision });
      }
      assert.equal(await confirmed().count(), 0, 'the legacy receipt cannot show Confirmed while renewal is unacknowledged');

      const request = await reopenRequest;
      const reopen = request.postDataJSON();
      assert.deepEqual([
        reopen.operation, reopen.installationId, reopen.reminderId, reopen.taskId, reopen.taskRevision,
        reopen.expectedVersion, reopen.scheduleId,
      ], ['task-reopen', installationId, reminderId, taskId, liveRevision, legacy.version, scheduleId]);
      assert.equal(Object.hasOwn(reopen, 'schedule'), false, 'automatic renewal uses the server schedule and respects the deletion fence');
      assert.ok(Number.isSafeInteger(reopen.intentSequence) && reopen.intentSequence > intentSequence);
      const key = await request.headerValue('Idempotency-Key');
      assert.ok(key && key !== original.idempotencyKey, 'renewal has a new server receipt key');

      if (daily) {
        const dueTime = Date.parse(due);
        await page.clock.pauseAt(new Date(dueTime - 2_000));
        assert.equal(fallbackRequests.length, 0, 'the browser cannot arbitrate a future occurrence');
        assert.deepEqual(await notifications(), [], 'there is no alert before today is due');
        const fallbackRequest = page.waitForRequest(isFallbackRequest);
        fallbackRequest.catch(() => {});
        const reachDueFallback = async () => {
          await page.clock.runFor(3_000);
          const fallback = await fallbackRequest.catch((error) => {
            if (error.name === 'TimeoutError') {
              assert.equal(fallbackRequests.length, 1, 'the imported Daily must request fallback for the exact due occurrence');
            }
            throw error;
          });
          assert.ok(await page.evaluate((instant) => Date.now() >= instant, dueTime));
          assert.equal(fallback.method(), 'POST');
          assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt: due });
          assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
          return fallback;
        };
        let fallback;
        if (!ackBeforeTick) fallback = await reachDueFallback();

        releaseReopen();
        const ack = await request.response();
        assert.equal(ack?.status(), 200);
        const result = await ack.json();
        const taskWrites = syncCaptures.flatMap(({ operations }) => operations)
          .filter(({ entity, entityId }) => entity === 'task' && entityId === taskId);
        assert.ok(taskWrites.length > 0, 'the fixture observed the linked task in Sync');
        for (const write of taskWrites) {
          assert.deepEqual([write.kind, write.payload?.title], ['upsert', taskTitle],
            'timer checkpoints are updates to the same live task lifetime');
        }
        const tomorrowSchedule = { ...schedule, localDate: '2035-01-02', nextOccurrenceAt: tomorrow };
        assert.equal(result.kind, 'success');
        assert.equal(result.nextOccurrenceAt, tomorrow);
        assert.deepEqual(result.reminder.schedule, tomorrowSchedule);
        const readAdvancedOccurrence = ({ ledgerKey, syncKey, reminderId }) => {
          const ledger = JSON.parse(localStorage.getItem(ledgerKey));
          const receipt = ledger?.reminders.find(({ id }) => id === reminderId);
          const sync = JSON.parse(localStorage.getItem(syncKey));
          const reminder = sync?.snapshot?.reminders.find(({ id }) => id === reminderId);
          return [ledger?.installationId, receipt?.taskId, receipt?.taskRevision, receipt?.version, receipt?.active,
            receipt?.confirmed, receipt?.occurrenceId, receipt?.schedule?.nextOccurrenceAt, reminder?.schedule?.nextOccurrenceAt];
        };
        const identity = { ledgerKey, syncKey, reminderId };
        const advanced = [installationId, taskId, liveRevision, 2, true, true, `${scheduleId}:${tomorrow}`, tomorrow, tomorrow];
        await page.clock.runFor(500);
        await confirmed().waitFor();
        assert.deepEqual(await page.evaluate(readAdvancedOccurrence, identity), advanced,
          'the browser applies tomorrow to the account reminder and installation receipt while today is awaiting fallback');

        if (ackBeforeTick) {
          assert.ok(await page.evaluate((instant) => Date.now() < instant, dueTime), 'the advancing ACK was applied before the browser due tick');
          assert.equal(fallbackRequests.length, 0, 'the ACK does not arbitrate the occurrence before the browser due tick');
          fallback = await reachDueFallback();
        }
        assert.deepEqual(await notifications(), [], 'today must wait for the local grant even after renewal advances the schedule');

        releaseFallback();
        const grant = await fallback.response();
        assert.equal(grant?.status(), 200);
        assert.deepEqual(await grant.json(), { state: 'local' });
        await page.clock.resume();
        await inAppAlert(reminderTitle).waitFor();
        await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
        await assertGenericSystemAlert(firedOccurrenceId);
        await page.clock.runFor(12_000);
        await assertGenericSystemAlert(firedOccurrenceId);
        assert.deepEqual(await page.evaluate(readAdvancedOccurrence, identity), advanced, 'local delivery leaves tomorrow confirmed');
        assert.equal(fallbackRequests.length, 1, 'subsequent due ticks do not arbitrate today again or arbitrate tomorrow early');
        assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), [['POST', 'create'], ['POST', 'task-reopen']],
          'the local grant does not submit another schedule command');
        assert.deepEqual(commandStatuses, [200, 200]);
        assertMutationsBoundTo(account.id, captures, 'local grant after legacy linked Daily renewal');
        return;
      }

      releaseReopen();
      let response = await request.response();
      if (retries) {
        assert.equal(response?.status(), failureStatus);
        if (interrupted) {
          assert.deepEqual(await response.json(), { error: 'push-unavailable' });
          assert.equal(occurrenceState, 'cancelled', 'the first request failed before admission');
          assert.equal(serverReminder.remote.version, legacy.version);
        } else {
          assert.equal(await response.text(), truncatedAck);
          await assert.rejects(response.json(), SyntaxError);
          assert.equal(occurrenceState, 'queued', 'the server already committed the renewal despite the unreadable response');
          assert.equal(serverReminder.remote.version, 2);
          assert.equal(renewalMutations, 1);
          await page.clock.runFor(250);
        }
        assert.equal(await response.finished(), null);
        assert.deepEqual(commandStatuses, [200, failureStatus]);
        assert.equal(commands().length, 2, 'the document reloads before a retry is sent');

        const retryRequest = page.waitForRequest(isCommandRequest);
        retryRequest.catch(() => {});
        await reloadRetainedReminder();
        await page.clock.fastForward(unreadableAck ? 20_000 : 2_000);
        assert.equal(await confirmed().count(), 0, 'reload cannot present the old legacy receipt as Confirmed after an unacknowledged renewal');

        const retry = await retryRequest.catch((error) => {
          if (unreadableAck && error.name === 'TimeoutError') {
            assert.equal(commandRequests.length, 3, 'a committed renewal with an unreadable HTTP 200 must be replayed after reload');
          }
          throw error;
        });
        assert.equal(await retry.headerValue('Idempotency-Key'), key, 'reload retries the original server receipt key');
        assert.equal(await retry.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.deepEqual(retry.postDataJSON(), reopen, 'reload retries the same versioned task reopen payload without a schedule');
        if (unreadableAck) {
          assert.equal(await retry.headerValue('Content-Type'), await request.headerValue('Content-Type'));
          assert.equal(await retry.headerValue('X-TimeTag-Account'), await request.headerValue('X-TimeTag-Account'));
          assert.equal(retry.postData(), request.postData(), 'the receipt replay preserves the original command bytes');
        }
        assert.equal(await confirmed().count(), 0, 'the retried renewal remains unconfirmed while its ACK is held');
        assert.equal(occurrenceState, interrupted ? 'cancelled' : 'queued');
        releaseRetry();
        response = await retry.response();
      }
      assert.equal(response?.status(), expectedStatus);
      const result = await response.json();
      if (unreadableAck) {
        assert.deepEqual(result, committedRenewal?.result, 'the retry receives the stored result of the initial commit');
        assert.equal(renewalMutations, 1, 'exact replay performs no second renewal mutation');
      }
      const readReceipt = () => page.evaluate(({ ledgerKey, reminderId }) => JSON.parse(localStorage.getItem(ledgerKey))
        ?.reminders.find(({ id }) => id === reminderId), { ledgerKey, reminderId });
      if (renews) {
        assert.equal(result.kind, 'success');
        assert.equal(result.nextOccurrenceAt, due);
        await confirmed().waitFor();
        const receipt = await readReceipt();
        assert.deepEqual(
          [receipt?.active, receipt?.confirmed, receipt?.taskRevision, receipt?.scheduleId, receipt?.version, receipt?.occurrenceId, receipt?.schedule],
          [true, true, liveRevision, scheduleId, 2, occurrenceId, schedule],
        );
      } else if (outcome === 'cancelled') {
        assert.equal(result.kind, 'conflict');
        assert.deepEqual(
          [result.current.enabled, result.current.remote.state, result.current.remote.scheduleId, result.current.remote.version],
          [false, 'cancelled', scheduleId, 2],
        );
      } else {
        assert.deepEqual(result, { kind: 'rejected', code: 'restore_ineligible' });
      }

      await page.clock.fastForward(20_000);
      const expectedConfirmations = renews ? 1 : 0;
      assert.equal(await confirmed().count(), expectedConfirmations, 'the UI reflects the settled server outcome');
      await reloadRetainedReminder();
      await page.clock.fastForward(20_000);
      assert.equal(await confirmed().count(), expectedConfirmations, 'another reload preserves the settled server outcome');
      const settledReceipt = await readReceipt();
      assert.equal(Boolean(settledReceipt?.active && settledReceipt.confirmed), renews,
        'the ledger only retains an active confirmation after successful renewal');
      assert.equal(occurrenceState, renews ? 'queued' : 'cancelled');
      const expectedCommands = [['POST', 'create'], ['POST', 'task-reopen']];
      if (retries) expectedCommands.push(['POST', 'task-reopen']);
      assert.deepEqual(commands().map(({ method, body }) => [method, body.operation]), expectedCommands,
        'ACK, retry timers, and reload do not generate another schedule command or rebase a rejected renewal');
      assert.deepEqual(commandStatuses, retries ? [200, failureStatus, 200] : [200, expectedStatus]);
      assert.equal(renewalMutations, renews ? 1 : 0);
      assert.equal(captures.filter(({ path, method }) => path === subscriptionPath && method !== 'GET').length, 1,
        'the initial explicit opt-in is the only subscription mutation');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), due));
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), []);
      assertMutationsBoundTo(account.id, captures, 'legacy linked Once after Push import');
    } finally {
      releaseEdit();
      releaseFallback();
      releaseReopen();
      releaseRetry();
      releaseFirstPeerCommand();
    }
  }, {
    captures, syncCaptures, syncServer, subscriptionRecords, clockTime, timezoneId: 'UTC',
    ...(failureStatus !== 200 ? {
      expectedErrors: [`POST ${commandsPath} ${failureStatus}`],
      expectedErrorUrls: [new URL(commandsPath, baseUrl).href],
      ...(interrupted ? {
        expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
      } : {
        allowConsoleError: (message) => message.includes(expectedStatus === 409 ? '409 (Conflict)' : '422'),
      }),
    } : {}),
    async beforeSyncResponse({ body }) {
      if (pendingEdit && body.operations.some(isTaskEdit)) {
        await waitForFixtureSignal(heldEdit, 'release the pending task title Sync acknowledgement', 15_000);
      }
    },
    async reminderCommandResponse(command, request) {
      if (serverReminder) {
        if (peerEdit) return settlePeerRenewal(command, request, true);
        const revisionAtRequest = syncServer.revisions.get(`task:${command.taskId}`);
        await waitForFixtureSignal(heldReopen, 'release the imported schedule renewal', 15_000);
        if (failFirstReopen) {
          failFirstReopen = false;
          return { status: 503, body: { error: 'push-unavailable' } };
        }
        if (interrupted || committedRenewal) await waitForFixtureSignal(heldRetry, 'release the retried imported schedule renewal', 15_000);
        // The held Daily renewal proved its live task on arrival. Any later
        // timer checkpoint belongs to that same lifetime.
        const confirmedRevision = daily ? revisionAtRequest : syncServer.revisions.get(`task:${command.taskId}`);
        if (command.taskRevision !== confirmedRevision) {
          return { status: 422, body: { kind: 'rejected', code: 'task_not_confirmed' } };
        }
        if (committedRenewal && await request.headerValue('Idempotency-Key') === committedRenewal.key) {
          if (request.postData() === committedRenewal.payload) return committedRenewal.result;
          return { status: 409, body: { error: 'idempotency-key-reused' } };
        }
        if (command.expectedVersion !== serverReminder.remote.version) {
          return { status: 409, body: { kind: 'conflict', current: serverReminder } };
        }
        if (outcome === 'task-restored' && command.operation === 'task-reopen' && !Object.hasOwn(command, 'schedule')) {
          // Deleting an already-inactive imported row leaves its version and saved
          // schedule intact. The server fence still blocks reopen after restoration.
          return { status: 422, body: { kind: 'rejected', code: 'restore_ineligible' } };
        }
        serverReminder = {
          ...serverReminder,
          ...(daily ? { schedule: { ...serverReminder.schedule, localDate: '2035-01-02', nextOccurrenceAt: tomorrow } } : {}),
          remote: {
            ...serverReminder.remote, state: 'active', version: serverReminder.remote.version + 1, intentSequence: command.intentSequence,
            ...(daily ? { occurrenceId: `${scheduleId}:${tomorrow}`, issuedAt: due } : {}),
          },
        };
        renewalMutations += 1;
        if (unreadableAck) {
          const result = { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
          committedRenewal = { key: await request.headerValue('Idempotency-Key'), payload: request.postData(), result };
          occurrenceState = 'queued';
          return { rawBody: truncatedAck };
        }
      } else {
        serverReminder = {
          id: command.reminderId, taskId: command.taskId, kind: 'scheduled', enabled: true, deleted: false,
          schedule: command.schedule, remote: {
            state: 'active', scheduleId, occurrenceId, version: 1, intentSequence: command.intentSequence, issuedAt: clockTime,
          },
        };
      }
      occurrenceState = 'queued';
      return { kind: 'success', reminder: serverReminder, nextOccurrenceAt: serverReminder.schedule.nextOccurrenceAt };
    },
    async fallbackResponse(body) {
      if (!waitsThroughDue && !daily) return { state: occurrenceState === 'cancelled' ? 'remote' : 'pending' };
      await waitForFixtureSignal(heldFallback, 'release the retained legacy occurrence fallback decision', 15_000);
      const original = captures.find(({ path }) => path === commandsPath)?.body;
      const exactOccurrence = body.installationId === original?.installationId && body.reminderId === original?.reminderId
        && body.occurredAt === due;
      if (!exactOccurrence || (!daily && occurrenceState !== 'migration-cancelled')) return { state: 'remote' };
      // The advancing Daily renewal queues tomorrow; the imported handoff for today remains separately eligible.
      if (!daily) occurrenceState = 'local';
      return { state: 'local' };
    },
  });
}

test('a legacy linked Once shows Confirmed only after a versioned task reopen following Push import', async () => {
  await assertLegacyLinkedReminderAfterImport();
});

test('a legacy linked Once retries the same task reopen after a failed renewal and reload', async () => {
  await assertLegacyLinkedReminderAfterImport('interrupted');
});

test('a legacy linked Once waits for Sync proof to renew and arbitrates an occurrence that comes due first', async () => {
  await assertLegacyLinkedReminderAfterImport('pending-edit');
  await assertLegacyLinkedReminderAfterImport('pending-edit-due');
});

test('a legacy linked Once replays a committed renewal after an unreadable success response and reload', async () => {
  await assertLegacyLinkedReminderAfterImport('unreadable-ack');
});

test('two tabs renewing an imported linked reminder reuse the pinned task revision after a peer title edit', async () => {
  await assertLegacyLinkedReminderAfterImport('peer-edit');
});

test('a legacy linked Once does not overwrite a newer server cancellation after Push import', async () => {
  await assertLegacyLinkedReminderAfterImport('cancelled');
});

test('a legacy linked Once does not bypass the task deletion fence after Push import and task restoration', async () => {
  await assertLegacyLinkedReminderAfterImport('task-restored');
});

test('a legacy linked Daily delivers the exact local grant after a late reopen advances the schedule', async () => {
  await assertLegacyLinkedReminderAfterImport('daily-ack-after-tick');
});

test('a legacy linked Daily requests the exact local grant when the advancing reopen ACK precedes the due tick', async () => {
  await assertLegacyLinkedReminderAfterImport('daily-ack-before-tick');
});

test('a reloaded portable linked Once reminder retains its pending Create proof and alerts locally once', async () => {
  const taskTitle = 'Task with a durable pending Create';
  const title = 'Portable linked Once reminder';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  const commandPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  const captures = [];
  const syncServer = createSyncServer();
  let command;
  let releaseCreate;
  let releaseRetry;
  let releaseFallback;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  const fallbackGate = new Promise((resolve) => { releaseFallback = resolve; });

  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === commandPath
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const create = await createRequest;
      const { installationId, taskId, taskRevision, reminderId, schedule } = create.postDataJSON();
      assert.ok(installationId && taskId && reminderId && Number.isInteger(taskRevision) && taskRevision > 0);
      assert.ok(captures.some(({ method, path }) => method === 'PUT' && path === `/api/account/push/subscriptions/${installationId}`),
        'the original Create belongs to the installation enabled in this browser');
      assert.equal(taskRevision, syncServer.revisions.get(`task:${taskId}`));
      assert.equal(schedule.cadence, 'once');
      assert.equal(schedule.nextOccurrenceAt, occurredAt);
      const syncKey = `timetag-sync-v1:${encodeURIComponent(account.id)}`;
      await page.waitForFunction(([key, id, tid]) => {
        const snapshot = JSON.parse(localStorage.getItem(key) ?? 'null')?.snapshot;
        return snapshot?.reminders?.some((record) => record.id === id && record.taskId === tid && record.enabled);
      }, [syncKey, reminderId, taskId]);

      // Model a portable account snapshot on document startup. Only its
      // private reminder metadata is stripped. The installation ledger is real.
      await page.addInitScript(([key, id]) => {
        const envelope = JSON.parse(localStorage.getItem(key) ?? 'null');
        const reminder = envelope?.snapshot?.reminders?.find((record) => record.id === id);
        if (!reminder) return;
        reminder.remote = { state: 'active' };
        localStorage.setItem(key, JSON.stringify(envelope));
        window.__portableOnceStartupReminder = JSON.parse(localStorage.getItem(key)).snapshot.reminders.find((record) => record.id === id);
      }, [syncKey, reminderId]);
      const unavailable = page.waitForResponse((response) => response.request() === create);
      releaseCreate();
      const failedCreate = await unavailable;
      assert.equal(failedCreate.status(), 503);
      assert.deepEqual(await failedCreate.json(), { error: 'push-unavailable' });
      assert.equal(await failedCreate.finished(), null);
      const [retry] = await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname === commandPath && request.method() === 'POST'),
        page.reload({ waitUntil: 'domcontentloaded' }),
      ]);
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), occurredAt), 'the reloaded document is ready before the occurrence is due');
      const projected = await page.evaluate(() => window.__portableOnceStartupReminder);
      assert.equal(projected?.id, reminderId);
      assert.equal(projected.taskId, taskId);
      assert.deepEqual(projected.remote, { state: 'active' }, 'the startup projection has no installation receipt or pending command');

      const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      assert.deepEqual(await notifications(), [], 'the reloaded reminder does not notify before it is due');
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 0, 'the reloaded reminder does not request fallback before it is due');
      const fallbackRequest = page.waitForRequest((request) => new URL(request.url()).pathname === fallbackPath && request.method() === 'POST');
      await page.clock.fastForward(60_000);
      const fallback = await fallbackRequest;
      assert.deepEqual(fallback.postDataJSON(), { installationId, reminderId, occurredAt });
      assert.equal(await fallback.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await fallback.headerValue('X-TimeTag-Pending-Task'), encodeURIComponent(taskId));
      assert.equal(await fallback.headerValue('X-TimeTag-Task-Revision'), String(taskRevision));
      assert.deepEqual(await notifications(), [], 'the account-bound fallback decision precedes the local system alert');
      const localGrant = page.waitForResponse((response) => response.request() === fallback);
      releaseFallback();
      const granted = await localGrant;
      assert.equal(granted.status(), 200);
      assert.deepEqual(await granted.json(), { state: 'local' });
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
      const retryResponse = page.waitForResponse((response) => response.request() === retry);
      releaseRetry();
      const rejectedRetry = await retryResponse;
      assert.equal(rejectedRetry.status(), 422);
      assert.deepEqual(await rejectedRetry.json(), { kind: 'rejected', code: 'invalid-schedule' });
      assert.equal(await rejectedRetry.finished(), null);
      await page.clock.fastForward(5_000);
      await assertGenericReminderNotification(page, reminderId, occurredAt);
      assert.equal(captures.filter(({ path }) => path === fallbackPath).length, 1, 'later ticks do not arbitrate this occurrence again');
      const commands = captures.filter(({ path }) => path === commandPath);
      assert.equal(commands.length, 2, 'only the initial Create and one retry reach the command endpoint');
      assert.match(commands[0].idempotencyKey ?? '', /\S/, 'the original Create has a nonempty idempotency key');
      assert.equal(commands[1].idempotencyKey, commands[0].idempotencyKey, 'reload retries the original Create with the same idempotency key');
      assert.deepEqual(commands[1].body, commands[0].body, 'reload retries the original Create with the same request body');
      assertMutationsBoundTo(account.id, captures, 'portable linked Once fallback');
    } finally {
      releaseCreate();
      releaseRetry();
      releaseFallback();
    }
  }, {
    captures,
    syncServer,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    expectedErrors: [`POST ${commandPath} 503`, `POST ${commandPath} 422`],
    expectedErrorUrls: [`${target.origin}${commandPath}`, `${target.origin}${commandPath}`],
    expectedConsoleErrors: [
      'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
      'Failed to load resource: the server responded with a status of 422 (Unprocessable Entity)',
    ],
    async reminderCommandResponse(request) {
      if (!command) {
        command = request;
        await waitForFixtureSignal(createGate, 'release unadmitted linked Once Create', 15_000);
        return { status: 503, body: { error: 'push-unavailable' } };
      }
      // Admission remains blocked until the Once occurrence is due and fallback owns it.
      await waitForFixtureSignal(retryGate, 'reject the now-due linked Once Create retry', 15_000);
      return { status: 422, body: { kind: 'rejected', code: 'invalid-schedule' } };
    },
    async fallbackResponse(body, headers) {
      await waitForFixtureSignal(fallbackGate, 'release the restored Once fallback decision', 15_000);
      const matches = command?.installationId === body.installationId && command.reminderId === body.reminderId
        && command.schedule.nextOccurrenceAt === body.occurredAt
        && encodeURIComponent(command.taskId) === headers.pendingTask && String(command.taskRevision) === headers.taskRevision;
      return { state: matches ? 'local' : 'remote' };
    },
  });
});

async function assertLinkedDailyGrantSurvivesCreate({ dueDate, nextDate, advanceToDue, order, holdStaleSync = false }) {
  const captures = [];
  const taskTitle = 'Task with a daily reminder awaiting admission';
  const reminderTitle = 'Daily reminder with a late local grant';
  const today = `${dueDate}T09:01:00.000Z`;
  const tomorrow = `${nextDate}T09:01:00.000Z`;
  const scheduleId = 'linked-daily-next-day-schedule';
  const commandsPath = '/api/account/push/reminders/commands';
  const fallbackPath = '/api/account/push/reminders/fallback';
  let reportCreate;
  const createStarted = new Promise((resolve) => { reportCreate = resolve; });
  let admitCreate;
  const admissionGate = new Promise((resolve) => { admitCreate = resolve; });
  let reportAdmission;
  const createAdmitted = new Promise((resolve) => { reportAdmission = resolve; });
  let releaseCreateAck;
  const createAckGate = new Promise((resolve) => { releaseCreateAck = resolve; });
  let reportGrant;
  const grantSelected = new Promise((resolve) => { reportGrant = resolve; });
  let releaseGrant;
  const grantGate = new Promise((resolve) => { releaseGrant = resolve; });
  let reportStaleSync;
  const staleSyncStarted = new Promise((resolve) => { reportStaleSync = resolve; });
  let releaseStaleSync;
  const staleSyncGate = new Promise((resolve) => { releaseStaleSync = resolve; });
  let staleSyncHeld = false;

  await withPage(async (page) => {
    try {
      const notifications = () => page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(taskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
      await editor.getByRole('option', { name: 'Daily', exact: true }).click();
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

      const command = await waitForFixtureSignal(createStarted, 'linked Daily Create waiting for admission');
      assert.ok(command.reminderId && command.taskId && command.installationId, 'Create identifies the linked reminder, task and installation');
      assert.ok(Number.isInteger(command.taskRevision) && command.taskRevision > 0, 'Create carries the acknowledged task revision');
      assert.equal(command.schedule.cadence, 'daily');
      assert.equal(command.schedule.nextOccurrenceAt, '2035-01-01T09:01:00.000Z');
      assert.ok(await page.evaluate((instant) => Date.now() < Date.parse(instant), command.schedule.nextOccurrenceAt), 'Create reaches the boundary before its first occurrence is due');

      const receiveCreateAck = async () => {
        const createResponse = page.waitForResponse((response) => new URL(response.url()).pathname === commandsPath
          && response.request().method() === 'POST' && response.request().postDataJSON()?.operation === 'create'
          && response.request().postDataJSON()?.reminderId === command.reminderId);
        admitCreate();
        releaseCreateAck();
        const created = await createResponse;
        assert.equal(created.status(), 200);
        assert.equal(await created.finished(), null);
      };
      const nextOccurrence = {
        accountId: account.id,
        installationId: command.installationId,
        reminderId: command.reminderId,
        taskId: command.taskId,
        scheduleId,
        tomorrow,
      };
      const hasConfirmedNextOccurrence = ({ accountId, installationId, reminderId, taskId, scheduleId, tomorrow, ledgerOnly = false }) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        const reminder = sync?.snapshot?.reminders?.find((entry) => entry.id === reminderId);
        // Push schedule and occurrence IDs belong to the installation ledger.
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const confirmed = ledger?.reminders?.find((entry) => entry.id === reminderId);
        const snapshotConfirmed = reminder?.taskId === taskId && reminder.enabled === true && reminder.remote?.state === 'active'
          && reminder.schedule?.cadence === 'daily' && reminder.schedule?.nextOccurrenceAt === tomorrow;
        return (ledgerOnly || snapshotConfirmed)
          && ledger?.accountId === accountId && ledger.installationId === installationId
          && confirmed?.taskId === taskId && confirmed.active === true && confirmed.confirmed === true
          && confirmed.scheduleId === scheduleId && confirmed.occurrenceId === `${scheduleId}:${tomorrow}`
          && confirmed.schedule?.cadence === 'daily' && confirmed.schedule?.nextOccurrenceAt === tomorrow;
      };
      if (order === 'create-ack-before-tick') {
        // The server admits at the due instant while the paused browser is 50 ms behind.
        const beforeDue = Date.parse(today) - 50;
        await page.clock.pauseAt(new Date(beforeDue));
        await receiveCreateAck();
        assert.equal(await page.evaluate(() => Date.now()), beforeDue, 'the browser receives the Create ACK before the due tick');
        assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 0, 'no fallback is requested before the due tick');
        await page.clock.fastForward(3_500);
      } else {
        await page.clock.fastForward(advanceToDue);
        assert.ok(await page.evaluate((instant) => Date.now() >= Date.parse(instant), today), 'today is due before Create can be admitted');
      }

      const grant = await waitForFixtureSignal(grantSelected, 'linked Daily fallback for the due occurrence');
      assert.deepEqual(grant.body, { installationId: command.installationId, reminderId: command.reminderId, occurredAt: today });
      assert.equal(grant.headers.pendingTask, encodeURIComponent(command.taskId));
      assert.equal(grant.headers.taskRevision, String(command.taskRevision));

      if (order === 'grant-before-create-ack') {
        admitCreate();
        await waitForFixtureSignal(createAdmitted, 'Daily Create committed before the fallback response');
      } else if (order === 'grant-after-create-ack') {
        const staleSync = holdStaleSync
          ? await waitForFixtureSignal(staleSyncStarted, 'Sync with the fired reminder still scheduled for today')
          : null;
        if (staleSync) {
          assert.equal(staleSync.operation.entityId, command.reminderId);
          assert.equal(staleSync.operation.payload.taskId, command.taskId);
          assert.ok(staleSync.acknowledgement, 'the held Sync request acknowledges this reminder operation');
        }
        await receiveCreateAck();
        if (staleSync) {
          await page.waitForFunction(hasConfirmedNextOccurrence, { ...nextOccurrence, ledgerOnly: true });
          releaseStaleSync();
          const { operationId, revision } = staleSync.acknowledgement;
          await page.waitForFunction(({ uid, reminderId, operationId, revision }) => {
            const state = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
            return state?.revisions?.[`reminder:${reminderId}`] >= revision
              && !state.pending?.some((entry) => entry.operationId === operationId);
          }, { uid: account.id, reminderId: command.reminderId, operationId, revision });
        }
        await page.waitForFunction(hasConfirmedNextOccurrence, nextOccurrence);
      }
      assert.deepEqual(await notifications(), [], 'today has not alerted while the grant response is still held');

      const fallbackResponse = page.waitForResponse((response) => new URL(response.url()).pathname === fallbackPath
        && response.request().method() === 'POST' && response.request().postDataJSON()?.reminderId === command.reminderId
        && response.request().postDataJSON()?.occurredAt === today);
      releaseGrant();
      const granted = await fallbackResponse;
      assert.equal(granted.status(), 200);
      assert.deepEqual(await granted.json(), { state: 'local' });
      if (order === 'create-ack-before-tick') await page.clock.runFor(1_000);
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
      if (order === 'grant-before-create-ack') {
        await receiveCreateAck();
        await page.waitForFunction(hasConfirmedNextOccurrence, nextOccurrence);
      }
      await page.clock.runFor(12_000);

      await assertGenericReminderNotification(page, command.reminderId, today);
      assert.equal(await page.evaluate(hasConfirmedNextOccurrence, nextOccurrence), true,
        'the linked daily reminder and its confirmed installation occurrence still point to tomorrow after the late grant');
      assert.equal(captures.filter((entry) => entry.path === fallbackPath).length, 1, 'the browser does not ask for today again');
      assert.deepEqual(captures.filter((entry) => entry.path === commandsPath).map((entry) => entry.body.operation), ['create'], 'the late grant does not re-upload, cancel or replace the active schedule');
      assertMutationsBoundTo(account.id, captures, 'local grant for a linked Daily Create');
    } finally {
      admitCreate();
      releaseCreateAck();
      releaseGrant();
      releaseStaleSync();
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async beforeSyncResponse({ body, acknowledgements }) {
      if (!holdStaleSync || staleSyncHeld) return;
      const operation = body.operations.find((entry) => entry.entity === 'reminder' && entry.kind === 'upsert'
        && entry.payload?.title === reminderTitle && entry.payload.schedule?.nextOccurrenceAt === today
        && typeof entry.payload.lastFiredAt === 'string');
      if (!operation) return;
      staleSyncHeld = true;
      reportStaleSync({
        operation,
        acknowledgement: acknowledgements.find((entry) => entry.operationId === operation.operationId),
      });
      await waitForFixtureSignal(staleSyncGate, 'release stale reminder Sync after Create confirms', 15_000);
    },
    async reminderCommandResponse(command) {
      if (command.operation !== 'create') return;
      reportCreate(command);
      await waitForFixtureSignal(admissionGate, 'admit the held Daily Create', 15_000);
      const result = {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          taskId: command.taskId,
          kind: 'scheduled',
          enabled: true,
          deleted: false,
          schedule: { ...command.schedule, localDate: nextDate, nextOccurrenceAt: tomorrow },
          remote: {
            state: 'active',
            scheduleId,
            version: 1,
            occurrenceId: `${scheduleId}:${tomorrow}`,
            intentSequence: command.intentSequence,
            issuedAt: order === 'create-ack-before-tick' ? today : `${dueDate}T09:01:01.000Z`,
          },
        },
      };
      reportAdmission();
      await waitForFixtureSignal(createAckGate, 'send the committed Daily Create response', 15_000);
      return result;
    },
    async fallbackResponse(body, headers) {
      reportGrant({ body, headers });
      await waitForFixtureSignal(grantGate, 'send the selected Daily fallback response', 15_000);
      return { state: 'local' };
    },
  });
}

test('a linked daily reminder delivers a late local grant after Create confirms tomorrow', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-01', nextDate: '2035-01-02', advanceToDue: 61_000, order: 'grant-after-create-ack',
  });
});

test('a linked daily reminder delivers a late local grant after its stale Sync acknowledgement follows Create', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-01', nextDate: '2035-01-02', advanceToDue: 61_000, order: 'grant-after-create-ack', holdStaleSync: true,
  });
});

test('a linked daily reminder held across midnight delivers day two locally before the committed Create ACK', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-02', nextDate: '2035-01-03', advanceToDue: 86_462_000, order: 'grant-before-create-ack',
  });
});

test('a linked daily reminder held across midnight delivers the day-two grant selected before the Create ACK', async () => {
  await assertLinkedDailyGrantSurvivesCreate({
    dueDate: '2035-01-02', nextDate: '2035-01-03', advanceToDue: 86_462_000, order: 'grant-after-create-ack',
  });
});

test('a linked daily reminder held across midnight requests day-two fallback when the Create ACK precedes the due tick', async () => {
  await assertLinkedDailyGrantSurvivesCreate({ dueDate: '2035-01-02', nextDate: '2035-01-03', order: 'create-ack-before-tick' });
});

test('a linked task reminder panel shows pending confirmation only while its create request is in flight', async () => {
  const taskTitle = 'Task with a pending linked reminder';
  const reminderTitle = 'Pending linked reminder';
  let releaseCreate;
  const createHeld = new Promise((resolve) => { releaseCreate = resolve; });
  await withPage(async (page) => {
    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });

      const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
      await taskInput.fill(taskTitle);
      await taskInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(taskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.waitFor();
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();

      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'create' && typeof request.postDataJSON()?.taskId === 'string');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      await createRequest;

      const panelButton = row.getByRole('button', { name: `Inspect reminders for ${taskTitle}`, exact: true });
      await panelButton.waitFor();
      await panelButton.click();
      const panel = page.getByRole('group', { name: `Reminders for ${taskTitle}`, exact: true });
      await panel.getByText(/Waiting for server confirmation\./).waitFor();

      releaseCreate();
      await panel.getByText(/ · Confirmed$/).waitFor();
      await panel.getByText(/Waiting for server confirmation\./).waitFor({ state: 'hidden' });
    } finally {
      releaseCreate();
    }
  }, {
    async reminderCommandResponse(command) {
      if (command.operation === 'create') {
        await createHeld;
      }
      return undefined;
    },
  });
});

test('Enable Web Push asks permission only on its explicit click, registers once, and confirms the server subscription', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    const enableBounds = await enable.boundingBox();
    assert.ok(enableBounds && enableBounds.height >= 44, 'Enable Web Push remains a 44px minimum touch target');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'mount does not invoke Notification.requestPermission');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0, 'mount does not register a worker');
    await enable.click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    const disableBounds = await disable.boundingBox();
    assert.ok(disableBounds && disableBounds.height >= 44, 'Disable Web Push remains a 44px minimum touch target');
    const enabledStatus = settings.getByRole('status').filter({ hasText: 'Web Push is enabled on this device.' });
    assert.equal(await enabledStatus.count(), 1, 'the enabled message is the active status among the notification statuses');
    assert.equal(await enabledStatus.innerText(), 'Web Push is enabled on this device.');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1);
    assert.match(
      await page.locator('#timetag-system-notification-permission').innerText(),
      /System permission: allowed\./,
      'the System permission status reflects the granted explicit Web Push request without a window focus event',
    );
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 1);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1);
    const put = captures.find((entry) => entry.method === 'PUT');
    assert.ok(put, 'opt-in confirms the newly obtained subscription with the server');
    assert.match(put.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(put.path.split('/').at(-1), account.id, 'the installation identity is browser-generated, not the account id');
    assert.ok(put.idempotencyKey, 'each server mutation carries an idempotency key');
    assert.equal(put.accountHeader, encodeURIComponent(account.id), 'the opt-in is bound to the authenticated initiating account');
    assert.deepEqual(put.body, { consent: true, subscription }, 'the confirmation contains consent and exactly the browser subscription JSON');
    assertMutationsBoundTo(account.id, captures, 'opt-in');
  }, { captures });
});

test('an explicitly unsupported endpoint is rejected and its owned browser subscription is released', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() === 1);
    const put = captures.filter((entry) => entry.method === 'PUT');
    assert.equal(put.length, 1, 'the unsupported response belongs to the attempted device subscription');
    assert.deepEqual(put[0].body.subscription, subscription);
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a rejected endpoint never becomes active');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'only the subscription created by this attempt is released');
    assertMutationsBoundTo(account.id, captures, 'unsupported endpoint');
  }, {
    captures,
    subscriptionStatus: 422,
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

test('a supported iPhone Home Screen session can opt in without a permission prompt on load', async () => {
  const captures = [];
  await withPage(async (page) => {
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'loading the standalone page never asks for permission');
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (!link) return null;
      const url = new URL(link.href, location.href);
      const response = await fetch(url);
      return { origin: url.origin, pageOrigin: location.origin, ok: response.ok, body: await response.json() };
    });
    assert.ok(manifest && manifest.ok, 'the page exposes a fetchable manifest');
    assert.equal(manifest.origin, manifest.pageOrigin, 'the manifest is same-origin');
    assert.equal(manifest.body.display, 'standalone', 'the manifest requests standalone display');
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    assert.equal(await enable.isEnabled(), true, 'supported iPhone standalone is eligible for opt-in');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 0, 'opening settings also does not ask for permission');
    await enable.click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'permission follows the explicit opt-in');
    assertMutationsBoundTo(account.id, captures, 'iPhone standalone opt-in');
  }, { captures, iphoneStandalone: true });
});

test('a generic 422 does not treat the subscription as an unsupported endpoint', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).waitFor();
    assert.equal(captures.filter((entry) => entry.method === 'PUT').length, 1, 'the failed opt-in reached the subscription API once');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the attempt created a browser subscription');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0, 'a generic validation failure does not destroy the subscription as an unsupported endpoint');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a rejected subscription is not shown as active');
    assertMutationsBoundTo(account.id, captures, 'generic 422');
  }, {
    captures,
    subscriptionStatus: 422,
    subscriptionError: 'push-unavailable',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

test('Web Push keeps denial, unsupported browsers, unavailable configuration, and revocation recoverable', async () => {
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const blockedStatus = settings.getByRole('status').filter({ hasText: 'Web Push is unavailable because notifications are blocked.' });
    await blockedStatus.waitFor();
    assert.equal(await blockedStatus.count(), 1, 'the Web Push status gives one short blocked explanation');
    assert.equal(await blockedStatus.innerText(), 'Web Push is unavailable because notifications are blocked.');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1);
    const systemPermission = page.locator('#timetag-system-notification-permission');
    assert.equal(await systemPermission.count(), 1, 'the detailed permission guidance has one stable system-permission location');
    assert.match(
      await systemPermission.innerText(),
      /System permission: blocked\./,
      'the System permission status reflects the denied explicit Web Push request without a window focus event',
    );
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0, 'denied permission never registers or subscribes');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor({ state: 'visible' });
    assert.equal(await enable.isDisabled(), true, 'blocked browser permission leaves the unusable enable action disabled');
  }, { browser: { permission: 'default', requestResult: 'denied' } });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByText('Web Push is not supported by this browser.', { exact: true }).waitFor();
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    const enableCount = await enable.count();
    assert.ok(enableCount === 0 || await enable.isDisabled(), 'unsupported browsers hide or disable the unusable opt-in');
  }, { browser: { supported: false } });

  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const unavailableStatus = settings.getByRole('status').filter({ hasText: 'Web Push is temporarily unavailable. Try again later.' });
    await unavailableStatus.waitFor();
    assert.equal(await unavailableStatus.innerText(), 'Web Push is temporarily unavailable. Try again later.');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'unavailable configuration never presents a revoke action');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await retry.waitFor();
    const retryBounds = await retry.boundingBox();
    assert.ok(retryBounds && retryBounds.height >= 44, 'Retry Web Push remains a 44px minimum touch target');
  }, {
    configStatus: 503,
    expectedErrors: ['GET /api/account/push/config 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/config`],
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });

  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    const deletion = captures.find((entry) => entry.method === 'DELETE');
    assert.ok(deletion, 'revocation calls the user subscription DELETE endpoint');
    assert.match(deletion.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(deletion.path.split('/').at(-1), account.id, 'revocation retains the browser installation identity');
    assert.ok(deletion.idempotencyKey, 'revocation is also idempotent');
    assert.equal(deletion.accountHeader, encodeURIComponent(account.id), 'revocation remains bound to its initiating account');
  }, { captures });
});

test('Web Push never adopts a previous account subscription when its failed unsubscribe remains in the browser', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await page.waitForFunction(() =>
      window.__timetagPushBrowserFixture.unsubscriptions() === 1 &&
      localStorage.getItem('timetag-web-push-installation') === null &&
      localStorage.getItem('timetag-web-push-cleanup') !== null,
    );
    const cleanupAttemptsBeforeClick = await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions());
    assert.equal(cleanupAttemptsBeforeClick, 1, 'the first authoritative account result starts foreign browser cleanup before any enable action');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'the mismatched persisted consent is removed before the user can enable push');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed foreign cleanup remains available for an explicit retry without becoming active consent');
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor();
    const enableBounds = await enable.boundingBox();
    assert.ok(enableBounds && enableBounds.height >= 44, 'Enable Web Push remains a 44px minimum touch target');
    await enable.click();
    await page.waitForFunction((before) => window.__timetagPushBrowserFixture.unsubscriptions() === before + 1, cleanupAttemptsBeforeClick);
    const failedStatus = settings.getByRole('status').filter({ hasText: 'Web Push could not be enabled. Try again.' });
    await failedStatus.waitFor();
    assert.equal(await failedStatus.innerText(), 'Web Push could not be enabled. Try again.', 'a failed old-subscription release is visible');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await retry.waitFor({ state: 'visible' });
    assert.equal(await retry.isDisabled(), false, 'failed cleanup leaves an enabled retry action');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 0, 'a prior account subscription is never reused for the current account');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a failed old-subscription unsubscribe never reports this account as active');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), cleanupAttemptsBeforeClick + 1, 'the explicit enable action retries browser cleanup before it can adopt or replace the foreign endpoint');
    assert.equal(captures.filter((entry) => ['PUT', 'POST', 'DELETE'].includes(entry.method)).length, 0, 'failed old-subscription cleanup makes no server mutation for the current account');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 0, 'the current account never deletes a previous account installation');
    assert.equal(captures.filter((entry) => ['PUT', 'POST'].includes(entry.method) && entry.body?.subscription?.endpoint === priorSubscription.endpoint).length, 0, 'the current account never confirms a previous account endpoint');
  }, { browser: { priorAccountSubscription: true, priorFingerprint: priorSubscriptionFingerprint }, captures });
});

test('Web Push preserves effective opt-out during an outage after this account explicitly opted in', async () => {
  const captures = [];
  let configStatus = 200;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const storedBeforeOutage = await page.evaluate(() => localStorage.getItem('timetag-web-push-installation'));
    assert.ok(storedBeforeOutage, 'the explicit opt-in stores this account installation before reconciliation');
    assert.equal(JSON.parse(storedBeforeOutage).accountId, account.id, 'the stored installation belongs to the current account');
    const mutationsBeforeOutage = captures.filter((entry) => ['PUT', 'DELETE'].includes(entry.method)).length;

    configStatus = 503;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const unavailable = settings.getByRole('status').filter({ hasText: 'Web Push is temporarily unavailable. Try again later.' });
    await unavailable.waitFor();
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await Promise.all([retry.waitFor({ state: 'visible' }), disable.waitFor({ state: 'visible' })]);
    const retryBounds = await retry.boundingBox();
    const disableBounds = await disable.boundingBox();
    assert.ok(retryBounds && retryBounds.height >= 44, 'Retry Web Push remains a 44px minimum touch target during reconciliation outage');
    assert.ok(disableBounds && disableBounds.height >= 44, 'Disable Web Push remains a 44px minimum touch target during reconciliation outage');
    assert.equal(
      captures.filter((entry) => ['PUT', 'DELETE'].includes(entry.method)).length,
      mutationsBeforeOutage,
      'a failed reconciliation performs no mutation before the user explicitly revokes consent',
    );
    assert.equal(
      captures.filter((entry) => entry.method === 'GET').length,
      1,
      'reconciliation still checks the active server subscription alongside unavailable configuration',
    );

    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'explicit opt-out removes the local account installation during an outage');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'explicit opt-out also releases the browser subscription');
    const deletion = captures.find((entry) => entry.method === 'DELETE');
    assert.ok(deletion, 'explicit opt-out sends the account installation revocation after the outage');
    assert.match(deletion.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
  }, {
    captures,
    initialState: 'active',
    configStatus: () => configStatus,
    expectedErrors: ['GET /api/account/push/config 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/config`],
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

test('ordinary subscription reconciliation preserves the original installation when the shared session changes', async () => {
  const captures = [];
  const subscriptionCalls = [];
  const revocations = [];
  const sessionB = 'ec5563c8-e086-4c91-98c5-98267d38adf6';
  const ownerHeader = encodeURIComponent(account.id);
  let sessionAccount = sessionB;
  let installationPath;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const sections = settings.getByRole('navigation', { name: 'Settings sections', exact: true });
    await sections.getByRole('button', { name: 'Profile', exact: true }).click();
    await settings.getByRole('tabpanel', { name: 'Account', exact: true }).getByText(account.email, { exact: false }).waitFor();
    await sections.getByRole('button', { name: 'Notifications', exact: true }).click();
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    const initialFocus = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await (await initialFocus).finished(), null);
    const readInstallation = () => page.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
    const original = await readInstallation();
    assert.ok(original?.installationId && original.fingerprint && original.consent === true);
    assert.equal(original.accountId, account.id);
    installationPath = `/api/account/push/subscriptions/${original.installationId}`;
    assert.ok(captures.some((entry) => entry.method === 'PUT' && entry.path === installationPath && entry.accountHeader === ownerHeader));
    const url = `${target.origin}${installationPath}`;
    const beforeSwitch = captures.length;

    // The profile still reports A. The subscription endpoint now authenticates
    // B, as it would after another tab replaced the shared session cookie.
    await page.route(url, async (route) => {
      const method = route.request().method();
      const accountHeader = await route.request().headerValue('X-TimeTag-Account');
      subscriptionCalls.push({ method, accountHeader, sessionAccount });
      if ((method !== 'GET' || accountHeader !== null) && accountHeader !== encodeURIComponent(sessionAccount)) {
        return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'account-mismatch' }) });
      }
      if (method === 'GET') {
        const status = sessionAccount === account.id
          ? { state: 'active', subscriptionVersion: 1, expiresAt: original.expiresAt, quietUntil: null }
          : { state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
      }
      if (method === 'DELETE') {
        revocations.push(sessionAccount);
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 405 });
    });

    const reconcile = page.waitForResponse((response) => response.url() === url && response.request().method() === 'GET');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const read = await reconcile;
    assert.equal(await read.request().headerValue('X-TimeTag-Account'), ownerHeader, 'the ordinary read is bound to A even though B now authenticates');
    assert.equal(read.status(), 403);
    assert.deepEqual(await read.json(), { error: 'account-mismatch' });
    await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
    assert.deepEqual(await readInstallation(), original, 'B cannot erase or replace the retained installation of A');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0);
    assert.deepEqual(subscriptionCalls, [{ method: 'GET', accountHeader: ownerHeader, sessionAccount: sessionB }]);

    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    const rejectedDelete = page.waitForResponse((response) => response.url() === url && response.request().method() === 'DELETE');
    await disable.click();
    assert.equal((await rejectedDelete).status(), 403);
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await readInstallation(), null, 'explicit opt-out drops active consent');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'the rejected withdrawal leaves the original cleanup retry available');
    assert.deepEqual(revocations, [], 'the account mismatch cannot revoke an installation under B');

    sessionAccount = account.id;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    const acceptedDelete = page.waitForResponse((response) => response.url() === url && response.request().method() === 'DELETE');
    await disable.click();
    assert.equal((await acceptedDelete).status(), 204);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    assert.deepEqual(revocations, [account.id], 'only the original account can complete the withdrawal');
    assert.deepEqual(subscriptionCalls, [
      { method: 'GET', accountHeader: ownerHeader, sessionAccount: sessionB },
      { method: 'DELETE', accountHeader: ownerHeader, sessionAccount: sessionB },
      { method: 'DELETE', accountHeader: ownerHeader, sessionAccount: account.id },
    ]);
    assert.deepEqual(captures.slice(beforeSwitch).filter((entry) => entry.method !== 'GET'), [],
      'reconciliation and cleanup never mutate another Push route or installation');
  }, {
    captures,
    allowHttpError: ({ responseLabel }) => [`GET ${installationPath} 403`, `DELETE ${installationPath} 403`].includes(responseLabel),
    allowConsoleError: (message) => message.includes('403 (Forbidden)'),
  });
});

test('a same-subscription reconciliation cannot revoke a delayed successful retry Enable', async () => {
  const captures = [];
  let configStatus = 200;
  let holdNextPut = false;
  let releasePut;
  const delayedPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const stored = JSON.parse(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')));
    configStatus = 503;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
    configStatus = 200;
    holdNextPut = true;
    const delayedRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/subscriptions/') && request.method() === 'PUT');
    await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
    await delayedRequest;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    releasePut();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 0, 'reconciliation leaves the reused browser subscription alone');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 0, 'a late same-consent Enable result never becomes a revocation');
    const active = JSON.parse(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')));
    assert.deepEqual([active.accountId, active.installationId, active.fingerprint], [stored.accountId, stored.installationId, stored.fingerprint], 'the same account and installation remain active after the race');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the race does not create a cleanup record for valid consent');
    assertMutationsBoundTo(account.id, captures, 'delayed Enable reconciliation');
  }, {
    captures,
    initialState: 'active',
    configStatus: () => configStatus,
    async subscriptionStatus(request) {
      if (request.method() === 'PUT' && holdNextPut) {
        holdNextPut = false;
        await delayedPut;
      }
      return 200;
    },
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503',
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('Disable fences a held same-installation Retry PUT after DELETE', async () => {
  const captures = [];
  let configStatus = 200;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    const enabledStatus = settings.getByText('Web Push is enabled on this device.', { exact: true });
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await enabledStatus.waitFor();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
    assert.equal(stored.accountId, account.id);
    assert.match(stored.installationId, /^[0-9a-f-]{36}$/i);
    const url = `${target.origin}/api/account/push/subscriptions/${stored.installationId}`;
    const initialPut = captures.find((entry) => entry.method === 'PUT');
    assert.equal(initialPut?.path, new URL(url).pathname);
    assert.deepEqual(initialPut.body, { consent: true, subscription });
    assert.equal(initialPut.ifMatch, null, 'fresh creation has no If-Match');

    // The held request is evaluated against the committed version at arrival.
    let serverActive = true;
    let version = 1;
    const commits = [];
    const retryRequests = [];
    await page.route(url, async (route) => {
      const request = route.request();
      const method = request.method();
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const ifMatch = await request.headerValue('If-Match');
      retryRequests.push({ method, accountHeader, ifMatch });
      if ((method === 'PUT' || method === 'DELETE') && accountHeader !== encodeURIComponent(account.id)) {
        await route.fulfill({ status: 401 });
        return;
      }
      if (method === 'PUT') {
        await heldPut;
        if (ifMatch !== `"${version}"`) {
          await route.fulfill({ status: 412, json: { error: 'subscription-version-conflict' } });
          return;
        }
        serverActive = true;
        version += 1;
        commits.push('PUT');
      }
      if (method === 'DELETE') {
        serverActive = false;
        version += 1;
        commits.push('DELETE');
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({
        json: {
          state: serverActive ? 'active' : 'inactive',
          subscriptionVersion: version,
          expiresAt: serverActive ? '2035-02-01T00:00:00.000Z' : null,
          quietUntil: null,
        },
      });
    });

    try {
      configStatus = 503;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      const delayedRequest = page.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const put = await delayedRequest;
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription }, 'Retry confirms the same browser endpoint');
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await put.headerValue('If-Match'), '"1"', 'Retry uses the observed strong version');

      const matchesWithdrawal = (response) => response.url() === url && response.request().method() === 'DELETE' && response.status() === 204;
      const firstWithdrawal = page.waitForResponse(matchesWithdrawal);
      await disable.click();
      await firstWithdrawal;
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() > 0
        && localStorage.getItem('timetag-web-push-installation') === null);
      assert.deepEqual(commits, ['DELETE'], 'explicit opt-out commits while the Retry PUT remains held');
      assert.equal(serverActive, false);
      const retained = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint);
      assert.equal(retained, subscription.endpoint, 'failed browser unsubscribe leaves the original endpoint installed');

      const lateConflict = page.waitForResponse((response) => response.request() === put && response.status() === 412);
      releasePut();
      assert.deepEqual(await (await lateConflict).json(), { error: 'subscription-version-conflict' });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(commits, ['DELETE'], 'the stale PUT never commits and needs no compensating DELETE');
      assert.equal(retryRequests.filter((entry) => entry.method === 'PUT').length, 1, 'conflict does not rebase or retry automatically');
      assert.equal(retryRequests.filter((entry) => entry.method === 'DELETE').length, 1, 'conflict does not revoke again');
      assert.equal(serverActive, false, 'the server installation is no longer effectively opted in');
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
      assert.equal(await enabledStatus.count(), 0, 'the conflict does not show active consent');
      assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'the conflict does not restore persisted consent');
      assertMutationsBoundTo(account.id, [...captures, ...retryRequests], 'same-installation withdrawal after late Retry');

      // Model a returning tab holding the old installation identity, then require
      // a server read before a new, deliberate opt-in may reuse that identity.
      await page.evaluate((record) => localStorage.setItem('timetag-web-push-installation', JSON.stringify(record)), stored);
      const inactiveRead = page.waitForResponse((response) => response.url() === url && response.request().method() === 'GET' && response.status() === 200);
      await page.reload();
      const readback = await (await inactiveRead).json();
      assert.deepEqual(readback, { state: 'inactive', subscriptionVersion: 2, expiresAt: null, quietUntil: null });
      assert.ok(readback.subscriptionVersion > 0, 'inactive record retains a positive version');
      assert.deepEqual(commits, ['DELETE'], 'readback does not renew consent');
      assert.equal(retryRequests.filter((entry) => entry.method === 'PUT').length, 1, 'no automatic PUT occurred through the completed readback');
      assert.equal(retryRequests.filter((entry) => entry.method === 'DELETE').length, 1, 'no duplicate DELETE occurred through the completed readback');
      const reopenedSettings = await openNotificationSettings(page);
      const retryRenewal = reopenedSettings.getByRole('button', { name: 'Retry Web Push', exact: true });
      await retryRenewal.waitFor({ state: 'visible' });
      const renewed = page.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await retryRenewal.click();
      const renewal = await renewed;
      assert.equal(await renewal.headerValue('If-Match'), `"${readback.subscriptionVersion}"`, 'deliberate renewal uses the version observed after withdrawal');
      assert.equal(await renewal.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(renewal.postDataJSON(), { consent: true, subscription });
      await reopenedSettings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      assert.deepEqual(commits, ['DELETE', 'PUT'], 'only explicit renewal may reactivate the installation');
    } finally {
      releasePut();
    }
  }, {
    captures,
    browser: { unsubscribeSucceeds: false },
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503' || (responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 412')),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('412 (Precondition Failed)'),
  });
});

test('Disable in another tab fences a held same-installation Retry PUT after DELETE', async () => {
  const captures = [];
  const installationKey = 'timetag-web-push-installation';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const enabledMessage = 'Web Push is enabled on this device.';
  const browserFixture = { unsubscribeSucceeds: false };
  let configStatus = 200;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (tabA) => {
    const settingsA = await openNotificationSettings(tabA);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settingsA.getByText(enabledMessage, { exact: true }).waitFor();
    const seed = await tabA.evaluate(({ installationKey, fixtureKey }) => ({
      installation: localStorage.getItem(installationKey),
      pushFixture: sessionStorage.getItem(fixtureKey),
    }), { installationKey, fixtureKey });
    assert.ok(seed.installation);
    assert.ok(seed.pushFixture);
    const { accountId, installationId } = JSON.parse(seed.installation);
    assert.equal(accountId, account.id);
    assert.match(installationId, /^[0-9a-f-]{36}$/i);
    const subscriptionPathPrefix = '/api/account/push/subscriptions/';
    const path = `${subscriptionPathPrefix}${installationId}`;
    const url = `${target.origin}${path}`;
    const isSubscriptionRequest = (entry) => entry.path.startsWith(subscriptionPathPrefix);
    const initialPut = captures.filter((entry) => entry.method === 'PUT' && isSubscriptionRequest(entry));
    assert.equal(initialPut.length, 1);
    assert.equal(initialPut[0].path, path);
    assert.deepEqual(initialPut[0].body, { consent: true, subscription });
    assert.equal(initialPut[0].ifMatch, null, 'fresh creation has no If-Match');

    // Both tabs use the same server model. Commit order is independent of request order.
    let serverActive = true;
    let version = 1;
    const commits = [];
    const installationRoute = async (route) => {
      const request = route.request();
      const method = request.method();
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const ifMatch = await request.headerValue('If-Match');
      captures.push({ method, path, accountHeader, ifMatch });
      if (method !== 'GET' && accountHeader !== encodeURIComponent(account.id)) {
        await route.fulfill({ status: 401 });
        return;
      }
      if (method === 'PUT') {
        await heldPut;
        if (ifMatch !== `"${version}"`) {
          await route.fulfill({ status: 412, json: { error: 'subscription-version-conflict' } });
          return;
        }
        serverActive = true;
        version += 1;
        commits.push('PUT');
      } else if (method === 'DELETE') {
        serverActive = false;
        version += 1;
        commits.push('DELETE');
        await route.fulfill({ status: 204 });
        return;
      } else if (method !== 'GET') {
        await route.fulfill({ status: 405 });
        return;
      }
      await route.fulfill({
        json: {
          state: serverActive ? 'active' : 'inactive',
          subscriptionVersion: version,
          expiresAt: serverActive ? '2035-02-01T00:00:00.000Z' : null,
          quietUntil: null,
        },
      });
    };

    const context = tabA.context();
    const tabB = await context.newPage();
    tabB.setDefaultTimeout(5_000);
    const offOrigin = [];
    const tabBErrors = [];
    tabB.on('pageerror', (error) => tabBErrors.push(error.message));
    try {
      await tabB.route('**/*', (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.origin === target.origin) return route.fallback();
        offOrigin.push(requestUrl.href);
        return route.abort();
      });
      // Only the mocked browser subscription needs seeding in the new tab.
      // Installation consent and its removal use the browser's shared localStorage.
      const seedUrl = `${target.origin}/__timetag_test_push_tab_seed`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(({ fixtureKey, value }) => sessionStorage.setItem(fixtureKey, value), { fixtureKey, value: seed.pushFixture });
      await tabB.addInitScript(installPushBrowserFixture, browserFixture);
      await installAccountAndPushRoutes(tabB, { captures });
      await tabA.route(url, installationRoute);
      await tabB.route(url, installationRoute);
      await tabB.goto(baseUrl);
      const settingsB = await openNotificationSettings(tabB);
      await settingsB.getByText(enabledMessage, { exact: true }).waitFor();
      assert.equal(await tabB.evaluate((key) => localStorage.getItem(key), installationKey), seed.installation);

      configStatus = 503;
      await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
      await settingsA.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      const delayedRequest = tabA.waitForRequest((request) => request.url() === url && request.method() === 'PUT');
      await settingsA.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const put = await delayedRequest;
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription }, 'Retry reuses the original endpoint and installation');
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.equal(await put.headerValue('If-Match'), '"1"', 'Retry uses the observed strong version');

      const matchesWithdrawal = (response) => response.url() === url && response.request().method() === 'DELETE' && response.status() === 204;
      await tabA.evaluate(({ key, installationId }) => {
        window.addEventListener('storage', (event) => {
          if (event.key === key && event.oldValue && event.newValue === null
            && JSON.parse(event.oldValue).installationId === installationId) {
            document.documentElement.dataset.observedPushConsentRemoval = 'true';
          }
        });
      }, { key: installationKey, installationId });
      const firstWithdrawal = tabB.waitForResponse(matchesWithdrawal);
      await settingsB.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
      await firstWithdrawal;
      await settingsB.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
      await tabA.waitForFunction(() => document.documentElement.dataset.observedPushConsentRemoval === 'true');
      assert.deepEqual(commits, ['DELETE'], 'Tab B commits its opt-out before the held PUT reaches the server');
      assert.equal(serverActive, false);
      const browserAfterDisable = await tabB.evaluate(async () => ({
        attempts: window.__timetagPushBrowserFixture.unsubscriptions(),
        endpoint: (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint,
      }));
      assert.ok(browserAfterDisable.attempts > 0, 'Tab B attempts browser unsubscribe');
      assert.equal(browserAfterDisable.endpoint, subscription.endpoint, 'failed unsubscribe leaves the original endpoint installed');

      const lateConflict = tabA.waitForResponse((response) => response.request() === put && response.status() === 412);
      releasePut();
      assert.deepEqual(await (await lateConflict).json(), { error: 'subscription-version-conflict' });
      await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(commits, ['DELETE'], 'the stale PUT never commits and needs no compensating DELETE');
      assert.equal(captures.filter((entry) => entry.path === path && entry.method === 'PUT').length, 2, 'only initial Enable and held Retry occur');
      assert.equal(captures.filter((entry) => entry.path === path && entry.method === 'DELETE').length, 1, 'no duplicate withdrawal occurs');
      assert.equal(serverActive, false, 'the server installation stays withdrawn after the retry settles');
      for (const [tab, settings] of [[tabA, settingsA], [tabB, settingsB]]) {
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        assert.equal(await settings.getByText(enabledMessage, { exact: true }).count(), 0, 'the conflict never shows active consent');
        assert.equal(await tab.evaluate((key) => localStorage.getItem(key), installationKey), null, 'the conflict never restores shared consent');
      }
      const mutations = captures.filter(({ method }) => ['PUT', 'POST', 'DELETE'].includes(method));
      const subscriptionMutations = mutations.filter(isSubscriptionRequest);
      assert.deepEqual([...new Set(subscriptionMutations.map((entry) => entry.path))], [path], 'all subscription mutations target the original installation');
      assertMutationsBoundTo(account.id, mutations, 'cross-tab withdrawal after late Retry');
      assert.deepEqual(offOrigin, []);
      assert.deepEqual(tabBErrors, []);
    } finally {
      releasePut();
      await tabB.close();
    }
  }, {
    captures,
    browser: browserFixture,
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503' || (responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 412')),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)') || message.includes('412 (Precondition Failed)'),
  });
});

test('Disable releases the shared endpoint after the Retry tab closes (without Web Locks)', async () => {
  const prefix = '/api/account/push/subscriptions/';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const browserFixture = { withoutWebLocks: true, unsubscribeSucceeds: true };
  const captures = [];
  const calls = [];
  const enabled = 'Web Push is enabled on this device.';
  let configStatus = 200;
  let reportRetry;
  let releaseRetry;
  const retryStarted = new Promise((resolve) => { reportRetry = resolve; });
  const retryHeld = new Promise((resolve) => { releaseRetry = resolve; });

  await withPage(async (tabA) => {
    const settingsA = await openNotificationSettings(tabA);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settingsA.getByText(enabled, { exact: true }).waitFor();
    const initial = captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));
    assert.equal(initial.length, 1, 'Tab A establishes exactly one confirmed installation');
    const [{ path, body }] = initial;
    assert.match(path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.deepEqual(body, { consent: true, subscription });
    const seed = await tabA.evaluate((key) => sessionStorage.getItem(key), fixtureKey);
    assert.equal(JSON.parse(seed)?.subscription?.endpoint, subscription.endpoint);
    assert.equal(await tabA.evaluate(() => navigator.locks), undefined);

    const url = `${target.origin}${path}`;
    const routeSubscription = (tab) => tab.route(url, async (route) => {
      const request = route.request();
      const method = request.method();
      calls.push({ method, path, accountHeader: await request.headerValue('X-TimeTag-Account') });
      if (method === 'GET') return route.fulfill({ json: {
        state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null,
      } });
      if (method === 'PUT' && tab === tabA) {
        reportRetry(request);
        await retryHeld;
        return; // Tab A and its in-flight browser request have been closed.
      }
      return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    });

    const tabB = await tabA.context().newPage();
    const errors = [];
    tabB.setDefaultTimeout(5_000);
    tabB.on('pageerror', (error) => errors.push(error.message));
    tabB.on('response', (response) => {
      if (response.status() < 400 || new URL(response.url()).pathname === '/favicon.ico') return;
      if (response.url() === url && response.request().method() === 'DELETE' && response.status() === 503) return;
      errors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
    });
    try {
      await tabB.route('**/*', (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.origin === target.origin) return route.fallback();
        errors.push(`off-origin request: ${requestUrl.href}`);
        return route.abort();
      });
      // Chromium shares product consent between the tabs. Seed only B's browser mock
      // with the already-installed subscription because the fixture uses sessionStorage.
      const seedUrl = `${target.origin}/__timetag_test_interrupted_push_retry`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(([key, value]) => sessionStorage.setItem(key, value), [fixtureKey, seed]);
      await tabB.addInitScript(installPushBrowserFixture, browserFixture);
      await installAccountAndPushRoutes(tabB, { captures });
      await routeSubscription(tabB);
      await routeSubscription(tabA);
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      let settingsB = await openNotificationSettings(tabB);
      await settingsB.getByText(enabled, { exact: true }).waitFor();
      assert.equal(await tabB.evaluate(() => navigator.locks), undefined);
      const readBrowser = () => tabB.evaluate(async () => ({
        endpoint: (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.endpoint ?? null,
        attempts: window.__timetagPushBrowserFixture.unsubscriptions(),
        subscriptions: window.__timetagPushBrowserFixture.subscriptions(),
      }));
      const before = await readBrowser();
      assert.deepEqual(before, { endpoint: subscription.endpoint, attempts: 0, subscriptions: 1 });

      configStatus = 503;
      await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
      await settingsA.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      configStatus = 200;
      await settingsA.getByRole('button', { name: 'Retry Web Push', exact: true }).click();
      const retry = await waitForFixtureSignal(retryStarted, 'Tab A versioned Retry PUT reached the held route');
      assert.equal(await retry.headerValue('If-Match'), '"1"');
      assert.deepEqual(retry.postDataJSON(), { consent: true, subscription });
      await tabA.close();

      const deleteFailed = tabB.waitForResponse((response) => response.url() === url
        && response.request().method() === 'DELETE' && response.status() === 503);
      await settingsB.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
      assert.equal(await (await deleteFailed).finished(), null, 'the original installation DELETE fails while the server is unavailable');
      await settingsB.getByRole('button', { name: /^(Enable|Disable) Web Push$/ })
        .and(tabB.locator(':enabled')).waitFor();
      assert.deepEqual(await readBrowser(), { ...before, endpoint: null, attempts: before.attempts + 1 },
        'Disable releases the browser endpoint despite the closed Retry tab and failed DELETE');

      await tabB.reload({ waitUntil: 'networkidle' });
      settingsB = await openNotificationSettings(tabB);
      await settingsB.getByRole('button', { name: /^(Enable|Disable) Web Push$/ }).waitFor();
      assert.equal(await settingsB.getByText(enabled, { exact: true }).count(), 0, 'reload cannot revive withdrawn consent');
      assert.equal((await readBrowser()).endpoint, null, 'reload leaves the shared browser registration without a subscription');
      assert.equal((await readBrowser()).subscriptions, before.subscriptions, 'reload does not subscribe again');
      assert.deepEqual([...captures, ...calls].filter(({ method, path: requestPath }) => requestPath.startsWith(prefix)
        && ['PUT', 'DELETE'].includes(method)).map(({ method, path: requestPath }) => [method, requestPath]),
      [['PUT', path], ['PUT', path], ['DELETE', path]], 'only the explicit Enable, interrupted Retry, and Disable mutate subscriptions');
      assertMutationsBoundTo(account.id, [...initial, ...calls], 'withdrawal after closing the Retry tab');
      assert.deepEqual(errors, []);
    } finally {
      if (!tabA.isClosed()) await tabA.close();
      releaseRetry();
      await tabB.close();
    }
  }, {
    captures,
    browser: browserFixture,
    configStatus: () => configStatus,
    allowHttpError: ({ responseLabel }) => responseLabel === 'GET /api/account/push/config 503',
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('an unsupported response from the previous installation does not revoke a same-endpoint replacement', async () => {
  const captures = [];
  const replacementId = '16b9a7ab-de7b-4c5f-919b-137b935b1d5b';
  const replacementPath = `/api/account/push/subscriptions/${replacementId}`;
  let releasePut;
  const heldPut = new Promise((resolve) => { releasePut = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    try {
      const firstPut = page.waitForRequest((request) => request.method() === 'PUT'
        && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      const put = await firstPut;
      const previousPath = new URL(put.url()).pathname;
      assert.match(previousPath, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.notEqual(previousPath, replacementPath);
      assert.equal(await put.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
      assert.deepEqual(put.postDataJSON(), { consent: true, subscription });
      const endpoint = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint);
      assert.equal(endpoint, subscription.endpoint, 'the replacement shares the exact live browser endpoint');
      const replacement = {
        accountId: account.id,
        installationId: replacementId,
        consent: true,
        expiresAt: '2035-02-01T00:00:00.000Z',
        fingerprint: createHash('sha256').update(endpoint, 'utf8').digest('hex'),
      };
      const replacementRead = page.waitForResponse((response) => response.url() === `${target.origin}${replacementPath}`
        && response.request().method() === 'GET' && response.status() === 200);
      await page.evaluate((record) => {
        const key = 'timetag-web-push-installation';
        const oldValue = localStorage.getItem(key);
        const newValue = JSON.stringify(record);
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage, url: location.href }));
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, replacement);
      const rejected = page.waitForResponse((response) => response.request() === put && response.status() === 422);
      releasePut();
      const [rejectedResponse, activeResponse] = await Promise.all([rejected, replacementRead]);
      assert.deepEqual(await rejectedResponse.json(), { error: 'unsupported-endpoint' });
      assert.equal((await activeResponse.json()).state, 'active');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

      await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      const current = await page.evaluate(async () => ({
        stored: JSON.parse(localStorage.getItem('timetag-web-push-installation')),
        endpoint: (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint,
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      }));
      assert.deepEqual(
        [current.stored?.accountId, current.stored?.installationId, current.stored?.consent, current.stored?.fingerprint],
        [replacement.accountId, replacement.installationId, true, replacement.fingerprint],
        'the rejected old PUT leaves the replacement consent and device identity intact',
      );
      assert.equal(current.endpoint, endpoint, 'the active replacement keeps the existing browser endpoint');
      assert.equal(current.unsubscriptions, 0, 'stale rejection never unsubscribes the replacement endpoint');
      assert.deepEqual(captures.filter(({ method }) => method === 'DELETE'), [], 'stale rejection sends no remote revocation');
    } finally {
      releasePut();
    }
  }, {
    captures,
    initialState: 'active',
    async subscriptionStatus(request) {
      if (request.method() === 'PUT') {
        await heldPut;
        return 422;
      }
      return 204;
    },
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/subscriptions/') && responseLabel.endsWith(' 422'),
    allowConsoleError: (message) => message.includes('422'),
  });
});

for (const replacement of [false, true]) {
  const scenario = replacement ? 'with B replacement consent' : 'as guest';
  test(`a delayed first Web Push PUT cannot reactivate an installation after peer sign-out (${scenario})`, async () => {
    const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
    const subscriptionPrefix = '/api/account/push/subscriptions/';
    const captures = [];
    const calls = [];
    const installations = new Map();
    let currentAccount = account;
    let releaseFirstPut;
    const heldFirstPut = new Promise((resolve) => { releaseFirstPut = resolve; });

    await withPage(async (page) => {
      await page.route('**/api/account/current', (route) => route.fulfill({ json: {
        account: currentAccount,
        capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentAccount !== null },
      } }));
      await page.route('**/api/account/sync', (route) => {
        const body = route.request().postDataJSON();
        if (body.expectedUid !== accountB.id) return route.fallback();
        assert.equal(currentAccount?.id, accountB.id);
        assert.deepEqual(body.operations, []);
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
          cursor: 'browser-sync-b', changes: [], acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      await page.route(`**${subscriptionPrefix}**`, async (route) => {
        const request = route.request();
        const method = request.method();
        const path = new URL(request.url()).pathname;
        const sessionId = currentAccount?.id ?? null;
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        calls.push({ method, path, sessionId, accountHeader });
        if (!sessionId || accountHeader !== encodeURIComponent(sessionId)) {
          return route.fulfill({ status: 403, json: { error: 'account-mismatch' } });
        }
        const key = `${sessionId}:${path}`;
        const existing = installations.get(key);
        if (method === 'GET') return route.fulfill({ json: existing ?? {
          state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null,
        } });
        if (method === 'DELETE') {
          installations.set(key, { state: 'inactive', subscriptionVersion: (existing?.subscriptionVersion ?? 0) + 1, expiresAt: null, quietUntil: null });
          return route.fulfill({ status: 204 });
        }
        assert.equal(method, 'PUT');
        const active = { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null };
        assert.equal(existing, undefined, 'this fixture accepts only the first PUT for each installation');
        installations.set(key, active);
        // The server committed A's create before sign-out. Only its response is delayed.
        if (sessionId === account.id) await waitForFixtureSignal(heldFirstPut, 'release the signed-out owner’s first PUT', 15_000);
        return route.fulfill({ json: active });
      });

      const readBrowser = () => page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return {
          installation: JSON.parse(localStorage.getItem('timetag-web-push-installation') ?? 'null'),
          endpoint: (await registration?.pushManager.getSubscription())?.endpoint ?? null,
          unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
        };
      });
      const isSubscriptionPut = (request) => request.method() === 'PUT' && new URL(request.url()).pathname.startsWith(subscriptionPrefix);
      const closeSettings = async (settings) => {
        await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
        await settings.waitFor({ state: 'hidden' });
      };
      try {
        let settings = await openNotificationSettings(page);
        const firstPut = page.waitForRequest(isSubscriptionPut);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
        const putA = await firstPut;
        const pathA = new URL(putA.url()).pathname;
        assert.equal(await putA.headerValue('X-TimeTag-Account'), encodeURIComponent(account.id));
        assert.deepEqual(putA.postDataJSON(), { consent: true, subscription });
        assert.equal((await readBrowser()).endpoint, subscription.endpoint);

        await closeSettings(settings);
        // A peer tab ends the shared session while this tab still owns the pending opt-in.
        currentAccount = null;
        const guestSession = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
          && response.status() === 200 && (await response.json()).account === null);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await guestSession;
        await page.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
        let replacementBeforeReceipt;
        let pathB;
        if (replacement) {
          // Another tab authenticates B. The actual Enable action creates B's independent consent.
          currentAccount = accountB;
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          const profile = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
          await profile.click();
          await page.getByRole('menu', { name: 'Account', exact: true }).getByText(accountB.name, { exact: true }).waitFor();
          await page.keyboard.press('Escape');
          settings = await openNotificationSettings(page);
          const secondPut = page.waitForRequest(isSubscriptionPut);
          await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
          const putB = await secondPut;
          pathB = new URL(putB.url()).pathname;
          assert.notEqual(pathB, pathA);
          assert.equal(await putB.headerValue('X-TimeTag-Account'), encodeURIComponent(accountB.id));
          assert.deepEqual(putB.postDataJSON(), { consent: true, subscription });
          await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          replacementBeforeReceipt = await readBrowser();
          assert.equal(replacementBeforeReceipt.installation?.accountId, accountB.id);
          assert.equal(replacementBeforeReceipt.installation?.consent, true);
          assert.equal(replacementBeforeReceipt.endpoint, subscription.endpoint);
        }

        const lateResponse = page.waitForResponse((response) => response.request() === putA);
        releaseFirstPut();
        const accepted = await lateResponse;
        assert.equal(accepted.status(), 200);
        assert.equal((await accepted.json()).state, 'active');
        assert.equal(await accepted.finished(), null);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

        if (replacement) {
          await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
          assert.deepEqual(await readBrowser(), replacementBeforeReceipt, 'A’s active response cannot alter B’s consent or unsubscribe its current endpoint');
        } else {
          await page.waitForFunction(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            return !await registration?.pushManager.getSubscription();
          }, undefined, { timeout: 5_000 });
          const guest = await readBrowser();
          assert.equal(guest.unsubscriptions, 1, 'the browser releases the endpoint acquired by A exactly once');
          assert.equal(guest.installation?.consent === true, false, 'the late response never restores active consent');
          settings = await openNotificationSettings(page);
          assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
        }
        assert.deepEqual(calls.filter(({ method }) => method === 'PUT').map(({ path }) => path), replacement ? [pathA, pathB] : [pathA], 'the old response never triggers a new opt-in');
        assert.ok(calls.filter(({ method }) => method === 'DELETE').every(({ path, accountHeader }) => path === pathA && accountHeader === encodeURIComponent(account.id)),
          'any attempted remote cleanup stays bound to A’s installation and account');
        assert.deepEqual(captures.filter(({ method, accountHeader, path }) => method !== 'GET' && accountHeader !== encodeURIComponent(account.id)
          && !(pathB && path === pathB.replace('/subscriptions/', '/focus/') && accountHeader === encodeURIComponent(accountB.id))), [], 'no other Push route performs stale work under the replacement account');
      } finally {
        releaseFirstPut();
      }
    }, {
      captures,
      browser: { permission: 'granted' },
      allowHttpError: ({ responseLabel }) => responseLabel.startsWith(`DELETE ${subscriptionPrefix}`) && responseLabel.endsWith(' 403'),
      allowConsoleError: (message) => message.includes('403 (Forbidden)'),
    });
  });
}

test('a fresh subscribe resolves after peer sign-out and releases the guest endpoint before any PUT', async () => {
  const captures = [];
  let currentStatus = account;
  let signalSubscribeStarted;
  let releaseSubscribe;
  const subscribeStarted = new Promise((resolve) => { signalSubscribeStarted = resolve; });
  const heldSubscribe = new Promise((resolve) => { releaseSubscribe = resolve; });
  const subscriptionPuts = () => captures.filter(({ method, path }) => method === 'PUT'
    && path.startsWith('/api/account/push/subscriptions/'));

  await withPage(async (page) => {
    await page.route('**/api/account/current', (route) => route.fulfill({ json: {
      account: currentStatus,
      capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentStatus !== null },
    } }));
    await page.exposeFunction('holdBrowserSubscribe', async () => {
      signalSubscribeStarted();
      await waitForFixtureSignal(heldSubscribe, 'release fresh browser subscribe after peer sign-out', 15_000);
    });
    await page.evaluate(async () => {
      const { pushManager } = await navigator.serviceWorker.ready;
      const subscribe = pushManager.subscribe.bind(pushManager);
      pushManager.subscribe = async (options) => {
        await window.holdBrowserSubscribe();
        return subscribe(options);
      };
    });

    try {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await waitForFixtureSignal(subscribeStarted, 'explicit Enable reaches PushManager.subscribe');
      const beforeSignOut = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return [Boolean(registration), await registration?.pushManager.getSubscription()];
      });
      assert.deepEqual(beforeSignOut, [true, null], 'the service worker is registered but the fresh subscription is still pending');
      assert.deepEqual(subscriptionPuts(), [], 'no installation PUT precedes browser subscription');

      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });
      currentStatus = null;
      const guestSession = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
        && response.status() === 200 && (await response.json()).account === null);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await guestSession;
      await page.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      releaseSubscribe();
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.subscriptions() === 1);
      await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() > 0);
      const guestDevice = await page.evaluate(async () => ({
        installation: JSON.parse(localStorage.getItem('timetag-web-push-installation') ?? 'null'),
        subscription: await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription(),
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      }));
      assert.equal(guestDevice.unsubscriptions, 1, 'the browser releases the late endpoint exactly once');
      assert.equal(guestDevice.subscription, null, 'no endpoint remains attached to the guest browser');
      assert.equal(guestDevice.installation?.consent === true, false, 'the stale Enable does not restore installation consent');
      assert.deepEqual(subscriptionPuts(), [], 'sign-out fences the first installation PUT');
    } finally {
      releaseSubscribe();
    }
  }, { captures, browser: { permission: 'granted' } });
});

async function installSharedPushRegistration(page, holdBeforeAcquire = null) {
  await page.evaluate(async ({ subscription, holdBeforeAcquire }) => {
    const registration = await navigator.serviceWorker.ready;
    const key = 'timetag-test-shared-push-endpoint';
    let unsubscriptions = 0;
    window.sharedPushUnsubscriptions = () => unsubscriptions;
    const applicationServerKey = Uint8Array.from(atob(`BA${'A'.repeat(85)}=`), (character) => character.charCodeAt(0)).buffer;
    const readSubscription = () => localStorage.getItem(key) === null ? null : {
      ...subscription,
      options: { applicationServerKey },
      toJSON: () => subscription,
      async unsubscribe() {
        unsubscriptions += 1;
        localStorage.removeItem(key);
        return true;
      },
    };
    navigator.serviceWorker.getRegistration = async () => registration;
    registration.pushManager.getSubscription = async () => readSubscription();
    registration.pushManager.subscribe = async () => {
      if (holdBeforeAcquire === true) await window.holdSharedPushSubscribe();
      localStorage.setItem(key, subscription.endpoint);
      const acquired = readSubscription();
      if (holdBeforeAcquire === false) await window.holdSharedPushSubscribe();
      document.documentElement.dataset.sharedPushSubscribeReturned = acquired.endpoint;
      return acquired;
    };
  }, { subscription, holdBeforeAcquire });
}

test('a late Web Push subscribe preserves the replacement tab endpoint before its first PUT', async () => {
  const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
  const captures = [];
  const browser = { permission: 'granted', withoutWebLocks: true };
  const prefix = '/api/account/push/subscriptions/';
  let currentAccount = account;
  const holds = [false, true].map(() => {
    let entered;
    let release;
    const started = new Promise((resolve) => { entered = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    return { entered, release, started, pending };
  });
  const [heldA, heldB] = holds;
  const installSessionRoute = (tab) => tab.route('**/api/account/current', (route) => route.fulfill({ json: {
    account: currentAccount,
    capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: currentAccount !== null },
  } }));
  const enable = (settings) => settings.getByRole('button', { name: 'Enable Web Push', exact: true });
  const readEndpoint = (tab) => tab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration.pushManager.getSubscription())?.endpoint ?? null;
  });
  const puts = () => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    try {
      await tabB.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === target.origin) return route.fallback();
        peerErrors.push(`off-origin request: ${route.request().url()}`);
        return route.abort();
      });
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, { captures });
      await installSessionRoute(tabA);
      await installSessionRoute(tabB);
      await tabB.route('**/api/account/logout', (route) => {
        assert.equal(route.request().method(), 'POST');
        currentAccount = null;
        return route.fulfill({ status: 204 });
      });
      await tabB.route('**/api/account/sync', (route) => {
        const request = route.request();
        const body = request.postDataJSON();
        if (body.expectedUid !== accountB.id) return route.fallback();
        assert.equal(currentAccount?.id, accountB.id);
        assert.deepEqual(body.operations, []);
        return route.fulfill({ json: {
          protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
          cursor: 'browser-sync-b', changes: [], acknowledgements: [], conflicts: [], rejected: [],
        } });
      });
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      for (const [tab, hold] of [[tabA, heldA], [tabB, heldB]]) {
        await tab.exposeFunction('holdSharedPushSubscribe', async () => {
          hold.entered();
          await waitForFixtureSignal(hold.pending, 'release shared browser subscribe', 15_000);
        });
        await installSharedPushRegistration(tab, hold === heldA);
        assert.equal(await tab.evaluate(() => navigator.locks), undefined);
      }

      const settingsA = await openNotificationSettings(tabA);
      await enable(settingsA).click();
      await waitForFixtureSignal(heldA.started, 'A reaches subscribe before creating an endpoint');
      assert.equal(await readEndpoint(tabB), null, 'A has not yet created an endpoint on the shared registration');
      await settingsA.getByRole('button', { name: 'Close settings', exact: true }).click();
      await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
      await tabB.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
      for (const tab of [tabB, tabA]) {
        await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
        await tab.getByRole('button', { name: 'Open profile', exact: true }).waitFor();
      }

      currentAccount = accountB;
      await tabB.evaluate(() => window.dispatchEvent(new Event('focus')));
      await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
      await tabB.getByRole('menu', { name: 'Account', exact: true }).getByText(accountB.name, { exact: true }).waitFor();
      await tabB.keyboard.press('Escape');
      const settingsB = await openNotificationSettings(tabB);
      assert.equal(await readEndpoint(tabB), null, 'B starts a fresh opt-in against an empty registration');
      await enable(settingsB).click();
      await waitForFixtureSignal(heldB.started, 'B acquires the endpoint while its subscribe result is still held');
      assert.equal(await readEndpoint(tabA), subscription.endpoint, 'both tabs see the endpoint acquired by B');
      assert.deepEqual(await tabB.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:'))), []);
      assert.deepEqual(puts(), [], 'neither account has sent its first PUT');

      heldA.release();
      await tabA.waitForFunction(() => Boolean(document.documentElement.dataset.sharedPushSubscribeReturned));
      // Keep B held while the late subscribe can release the shared endpoint.
      await tabA.waitForFunction(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return !await registration.pushManager.getSubscription();
      }, undefined, { timeout: 1_000 }).catch((error) => {
        if (error.name !== 'TimeoutError') throw error;
      });
      assert.equal(await readEndpoint(tabB), subscription.endpoint, 'A must leave B’s endpoint live before B finishes opting in');
      assert.deepEqual(puts(), []);

      heldB.release();
      await settingsB.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
      assert.equal(await readEndpoint(tabA), subscription.endpoint, 'B’s active status matches the live shared endpoint');
      assert.equal(await readEndpoint(tabB), subscription.endpoint);
      assert.equal(puts().length, 1);
      assert.match(puts()[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.equal(puts()[0].accountHeader, encodeURIComponent(accountB.id));
      assert.deepEqual(puts()[0].body, { consent: true, subscription });
      assertMutationsBoundTo(accountB.id, captures, 'replacement opt-in');
      assert.deepEqual(peerErrors, []);
    } finally {
      heldA.release();
      heldB.release();
      await tabB.close();
    }
  }, { captures, browser });
});

test('a Web Push Enable delayed before worker readiness cannot steal a peer first PUT', () => runWorkerReadinessRace());

test('a Web Push Enable delayed before worker readiness cannot steal a peer first PUT after shared account replacement', () => runWorkerReadinessRace({
  ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test',
}));

async function runWorkerReadinessRace(replacementAccount) {
  const browser = { permission: 'granted', withoutWebLocks: true };
  const prefix = '/api/account/push/subscriptions/';
  const capturesA = [];
  const capturesB = [];
  const subscriptionRecords = new Map();
  let currentAccount = account;
  let accountReadsA = 0;
  const puts = (captures) => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith(prefix));
  let reportReady;
  let releaseReady;
  const readyStarted = new Promise((resolve) => { reportReady = resolve; });
  const readyHeld = new Promise((resolve) => { releaseReady = resolve; });
  let reportPut;
  let releasePut;
  const putStarted = new Promise((resolve) => { reportPut = resolve; });
  const putHeld = new Promise((resolve) => { releasePut = resolve; });
  let holdProfileRefreshA = false;
  let profileRefreshResponsesA = 0;
  let reportProfileRefresh;
  let releaseProfileRefresh;
  const profileRefreshStarted = new Promise((resolve) => { reportProfileRefresh = resolve; });
  const profileRefreshHeld = new Promise((resolve) => { releaseProfileRefresh = resolve; });
  const enable = (settings) => settings.getByRole('button', { name: 'Enable Web Push', exact: true });
  const active = (settings) => settings.getByText('Web Push is enabled on this device.', { exact: true });
  const assertActive = async (settings) => {
    await active(settings).waitFor();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0);
  };
  const readBrowserPush = (tab) => tab.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return {
      endpoint: (await registration.pushManager.getSubscription())?.endpoint ?? null,
      unsubscriptions: window.sharedPushUnsubscriptions(),
    };
  });

  await withPage(async (tabA) => {
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const peerErrors = [];
    tabB.on('pageerror', (error) => peerErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') peerErrors.push(message.text()); });
    tabB.on('requestfailed', (request) => {
      peerErrors.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? 'unknown failure'}`);
    });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        peerErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    try {
      await tabB.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === target.origin) return route.fallback();
        peerErrors.push(`off-origin request: ${route.request().url()}`);
        return route.abort();
      });
      await tabB.addInitScript(installPushBrowserFixture, browser);
      await installAccountAndPushRoutes(tabB, {
        captures: capturesB,
        subscriptionRecords,
        async subscriptionStatus(request) {
          if (request.method() === 'PUT') {
            reportPut();
            await putHeld;
          }
          return 200;
        },
      });
      if (replacementAccount) {
        for (const tab of [tabA, tabB]) {
          await tab.route('**/api/account/current', async (route) => {
            if (tab === tabA) accountReadsA += 1;
            const held = tab === tabA && holdProfileRefreshA;
            if (held) {
              reportProfileRefresh();
              await profileRefreshHeld;
            }
            await route.fulfill({ json: {
              account: currentAccount,
              capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: true },
            } });
            if (held) profileRefreshResponsesA += 1;
          });
          await tab.route('**/api/account/sync', async (route) => {
            const request = route.request();
            const body = request.postDataJSON();
            if (body.expectedUid !== replacementAccount.id) return route.fallback();
            assert.equal(currentAccount.id, replacementAccount.id);
            assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(replacementAccount.id));
            assert.deepEqual(body.operations, []);
            return route.fulfill({ json: {
              protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
              cursor: 'browser-sync-replacement', changes: [], acknowledgements: [], conflicts: [], rejected: [],
            } });
          });
        }
      }
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      const settingsA = await openNotificationSettings(tabA);
      for (const tab of [tabA, tabB]) {
        await installSharedPushRegistration(tab);
        assert.deepEqual(await readBrowserPush(tab), { endpoint: null, unsubscriptions: 0 });
        assert.deepEqual(await tab.evaluate(() => [Notification.permission, Boolean(navigator.locks)]), ['granted', false]);
      }
      assert.deepEqual([...puts(capturesA), ...puts(capturesB)], [], 'no consent is sent before explicit Enable');
      await tabA.exposeFunction('holdPushWorkerReady', async () => {
        reportReady();
        await readyHeld;
      });
      await tabA.evaluate(() => {
        const worker = navigator.serviceWorker;
        const ready = worker.ready;
        Object.defineProperty(worker, 'ready', { get: async () => {
          await window.holdPushWorkerReady();
          return ready;
        } });
      });

      await enable(settingsA).click();
      await waitForFixtureSignal(readyStarted, 'A reaches worker readiness before B clicks Enable');
      const settledA = settingsA.getByRole('button', { name: /^(Enable|Retry|Disable) Web Push$/ })
        .and(tabA.locator(':enabled'));
      assert.equal(await settledA.count(), 0, 'A is still waiting at worker readiness');
      const readsBeforeReplacement = accountReadsA;
      if (replacementAccount) {
        // Both tabs share the authenticated session. Only B refreshes its profile here.
        currentAccount = replacementAccount;
        await tabB.evaluate(() => window.dispatchEvent(new Event('focus')));
        await tabB.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
        await tabB.getByRole('menu', { name: 'Account', exact: true }).getByText(replacementAccount.name, { exact: true }).waitFor();
        await tabB.keyboard.press('Escape');
      }
      const settingsB = await openNotificationSettings(tabB);
      await enable(settingsB).click();
      await waitForFixtureSignal(putStarted, 'B reaches its first PUT while A is held');
      assert.deepEqual(puts(capturesA), []);
      assert.equal(puts(capturesB).length, 1);
      const [put] = puts(capturesB);
      assert.match(put.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.equal(put.accountHeader, encodeURIComponent(currentAccount.id));
      assert.ok(put.idempotencyKey);
      assert.deepEqual(put.body, { consent: true, subscription });
      assert.equal(await active(settingsB).count(), 0, 'B has not received confirmation');
      const expectedBrowserPush = { endpoint: subscription.endpoint, unsubscriptions: 0 };
      for (const tab of [tabA, tabB]) assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush);
      if (replacementAccount) {
        assert.equal(accountReadsA, readsBeforeReplacement, 'A has not refreshed its account while B’s PUT is held');
      }

      releaseReady();
      await settledA.first().waitFor();
      assert.deepEqual(puts(capturesA), [], 'late A must not launch a competing PUT');
      assert.deepEqual(await readBrowserPush(tabA), expectedBrowserPush, 'A leaves B’s shared endpoint live');
      const successB = tabB.waitForResponse((response) => new URL(response.url()).pathname === put.path
        && response.request().method() === 'PUT' && response.status() === 200);
      releasePut();
      assert.equal(await (await successB).finished(), null);
      await assertActive(settingsB);
      if (!replacementAccount) {
        const peerRecheck = tabA.waitForResponse((response) => new URL(response.url()).pathname === put.path
          && response.request().method() === 'GET' && response.status() === 200);
        await tabA.evaluate(() => window.dispatchEvent(new Event('online')));
        assert.equal((await (await peerRecheck).json()).state, 'active', 'A reads B’s committed installation');
        await assertActive(settingsA);
        await assertActive(settingsB);
      } else {
        const mutationsA = () => capturesA.filter(({ method }) => method !== 'GET');
        assert.deepEqual(mutationsA(), [], 'stale A sends no Push mutation');
        const assertReplacementPreserved = async (phase) => {
          for (const tab of [tabA, tabB]) {
            assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush, `${phase}: B’s endpoint is live with no unsubscribe`);
          }
          const installation = await tabB.evaluate(() => JSON.parse(localStorage.getItem('timetag-web-push-installation')));
          assert.equal(installation?.consent, true, `${phase}: B keeps active device consent`);
          assert.equal(installation.accountId, replacementAccount.id, `${phase}: consent stays bound to B`);
          assert.equal(`${prefix}${installation.installationId}`, put.path);
          assert.equal(subscriptionRecords.get(put.path)?.state, 'active', `${phase}: B’s shared server installation stays active`);
          await assertActive(settingsB);
        };
        const recheckVisibleTabA = async () => {
          for (const eventType of ['online', 'visibilitychange', 'online', 'visibilitychange']) {
            await tabA.evaluate((type) => {
              if (document.visibilityState !== 'visible') throw new Error('Tab A must be visible during the Push recheck');
              (type === 'online' ? window : document).dispatchEvent(new Event(type));
              return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }, eventType);
          }
        };

        await assertReplacementPreserved('after B’s confirmed PUT');
        holdProfileRefreshA = true;
        await tabA.bringToFront();
        await tabA.evaluate(() => window.dispatchEvent(new Event('focus')));
        await waitForFixtureSignal(profileRefreshStarted, 'returning A requests its current profile');
        await recheckVisibleTabA();
        assert.equal(profileRefreshResponsesA, 0, 'A’s profile refresh stays pending through the passive rechecks');
        await assertReplacementPreserved('while A’s profile refresh is pending');
        assert.deepEqual(mutationsA(), [], 'A sends no Push mutation while its profile refresh is pending');

        // A still shows its own opt-in control after B has confirmed the shared
        // endpoint. Exercise the explicit action before serving B’s profile to A.
        const readConsent = () => tabA.evaluate(() => Object.keys(localStorage)
          .filter((key) => key === 'timetag-web-push-installation' || key === 'timetag-web-push-cleanup'
            || key.startsWith('timetag-web-push-pending:'))
          .sort().map((key) => [key, localStorage.getItem(key)]));
        const consentBeforeClick = await readConsent();
        const serverBeforeClick = structuredClone([...subscriptionRecords]);
        await tabA.evaluate(() => {
          const button = [...document.querySelectorAll('#timetag-settings-panel button')]
            .find((element) => element.textContent.trim() === 'Enable Web Push');
          if (!button) throw new Error('A must still offer Enable Web Push before its profile refresh completes');
          button.addEventListener('click', (event) => {
            document.documentElement.dataset.stalePushEnableClicked = String(event.isTrusted);
          }, { once: true });
        });
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.sharedPushSubscribeReturned ?? null), null);
        await enable(settingsA).click();
        await tabA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await settledA.first().waitFor();
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.stalePushEnableClicked), 'true', 'A receives the explicit Enable click');
        assert.equal(profileRefreshResponsesA, 0, 'A’s profile refresh stays held through the Enable attempt');
        await assertReplacementPreserved('after stale A clicks Enable while its profile refresh is pending');
        assert.equal(await tabA.evaluate(() => document.documentElement.dataset.sharedPushSubscribeReturned ?? null), null, 'A does not subscribe using B’s worker');
        assert.equal(await active(settingsA).count(), 0, 'A does not show B’s installation as its own');
        assert.deepEqual(await readConsent(), consentBeforeClick, 'A leaves shared installation, cleanup, and pending consent unchanged');
        assert.deepEqual([...subscriptionRecords], serverBeforeClick, 'A leaves the confirmed server installation unchanged');
        assert.deepEqual(mutationsA(), [], 'A sends no Push mutation after clicking Enable during its profile refresh');

        const refreshed = tabA.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/current'
          && response.request().method() === 'GET' && response.status() === 200);
        const synced = tabA.waitForResponse((response) => new URL(response.url()).pathname === '/api/account/sync'
          && response.request().method() === 'POST' && response.request().postDataJSON()?.expectedUid === replacementAccount.id
          && response.status() === 200);
        releaseProfileRefresh();
        const [profile, sync] = await Promise.all([refreshed, synced]);
        assert.equal((await profile.json()).account.id, replacementAccount.id);
        assert.equal(await sync.finished(), null, 'A has adopted B for account sync');
        await recheckVisibleTabA();
        await assertReplacementPreserved('after A learns the replacement account');
        for (const mutation of mutationsA()) {
          assert.equal(mutation.method, 'PUT');
          assert.equal(mutation.path, put.path.replace('/subscriptions/', '/focus/'), 'only focus reporting for B’s installation is permitted after A adopts B');
          assert.equal(mutation.accountHeader, encodeURIComponent(replacementAccount.id));
          assert.deepEqual(mutation.body, { quietUntil: null });
          assert.match(mutation.idempotencyKey ?? '', /^focus:.+/);
        }
      }
      assert.deepEqual(puts(capturesA), []);
      assert.deepEqual(puts(capturesB), [put], 'B’s explicit Enable is the only subscription PUT');
      for (const tab of [tabA, tabB]) assert.deepEqual(await readBrowserPush(tab), expectedBrowserPush);
      assert.deepEqual(peerErrors, []);
    } finally {
      releaseReady();
      releasePut();
      releaseProfileRefresh();
      await tabB.close();
    }
  }, { browser, captures: capturesA, subscriptionRecords });
}

test('a first Web Push pending quota failure releases the endpoint without a PUT', async () => {
  const captures = [];
  const puts = () => captures.filter(({ method, path }) => method === 'PUT' && path.startsWith('/api/account/push/subscriptions/'));
  await withPage(async (page) => {
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      window.__pendingWriteFailures = 0;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key.startsWith('timetag-web-push-pending:')) {
          window.__pendingWriteFailures += 1;
          throw new DOMException('fixture first pending storage failure', 'QuotaExceededError');
        }
        return setItem.call(this, key, value);
      };
      window.__restorePendingStorage = () => { Storage.prototype.setItem = setItem; };
    });
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: /^(Enable|Retry) Web Push$/ });
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await page.waitForFunction(() => window.__pendingWriteFailures > 0);
    await enable.click({ trial: true });
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the storage fault follows a real browser acquisition');
    assert.deepEqual(puts(), [], 'the failed pending write cannot issue a first PUT');
    assert.equal(await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return (await registration.pushManager.getSubscription())?.endpoint ?? null;
    }), null, 'the first failed opt-in leaves no orphaned browser endpoint');
    assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);

    await page.evaluate(() => window.__restorePendingStorage());
    await enable.click();
    await settings.getByText('Web Push is enabled on this device.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 2, 'recovery obtains a new browser subscription');
    assert.equal(puts().length, 1, 'only the explicit retry with available storage registers');
    assert.equal(puts()[0].accountHeader, encodeURIComponent(account.id));
    assert.deepEqual(puts()[0].body, { consent: true, subscription });
  }, { captures, browser: { permission: 'granted' } });
});

test('missing restored server installation and absent browser subscription can be disabled', async () => {
  const captures = [];
  const httpErrors = [];
  let deleteStatus = 204;
  let restored = false;
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    const initialFocusUpdate = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const focusResponse = await initialFocusUpdate;
    assert.equal(await focusResponse.finished(), null, 'initial focus update finishes before restoring the browser endpoint');
    assert.equal(focusResponse.status(), 200, 'the initial focus update succeeds before restoring the browser endpoint');
    const put = captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.equal(put.length, 1, 'preflight confirms one account device before the restore');
    assert.equal(put[0].accountHeader, encodeURIComponent(account.id));
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null, 'the registered browser has no subscription after restore');
    restored = true;
    deleteStatus = 404;
    const missing = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname === put[0].path && response.status() === 404);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    const response = await missing;
    assert.deepEqual(await response.json(), { error: 'subscription-not-found' }, 'the empty store returns the actual missing-installation contract');
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1, 'reload does not opt in automatically');
    const deletes = captures.filter((entry) => entry.method === 'DELETE');
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].path, put[0].path);
    assert.deepEqual(httpErrors, [`DELETE ${target.origin}${put[0].path} 404`], 'only the exact missing installation DELETE fails');
    assertMutationsBoundTo(account.id, captures, 'empty restored push store');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    subscriptionStoreRestored: () => restored,
    allowHttpError: ({ responseLabel, url }) => {
      if (!responseLabel.startsWith('DELETE /api/account/push/subscriptions/') || !responseLabel.endsWith(' 404')) return false;
      httpErrors.push(`DELETE ${url} 404`); return true;
    },
    allowConsoleError: (message) => message.includes('404 (Not Found)'),
  });
});

test('rejected first opt-in can finish cleanup after browser drops its endpoint', async () => {
  const captures = [];
  const httpErrors = [];
  const deleteResponses = [];
  await withPage(async (page) => {
    page.on('response', (response) => {
      if (response.request().method() === 'DELETE' && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/')) deleteResponses.push(response);
    });
    let settings = await openNotificationSettings(page);
    const rejected = page.waitForResponse((response) => response.request().method() === 'PUT'
      && response.url().includes('/api/account/push/subscriptions/') && response.status() === 422);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.deepEqual(await (await rejected).json(), { error: 'unsupported-endpoint' });
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() === 1);
    assert.equal(await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription())?.endpoint), subscription.endpoint, 'failed unsubscribe retains the attempted endpoint');
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1);
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed browser release retains cleanup');
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null, 'the registered browser now has no subscription');
    settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await disable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null);
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1, 'no automatic PUT follows rejection or reload');
    const put = captures.find((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    const deletes = captures.filter((entry) => entry.method === 'DELETE' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.ok(deletes.length <= 1, 'at most one DELETE targets the rejected installation');
    assert.ok(deletes.every((entry) => entry.path === put.path), 'any DELETE targets the attempted installation');
    assert.equal(deleteResponses.length, deletes.length, 'each observed DELETE has a response');
    for (const response of deleteResponses) {
      assert.equal(response.status(), 404);
      assert.deepEqual(await response.json(), { error: 'subscription-not-found' });
    }
    assert.deepEqual(httpErrors, [`PUT ${target.origin}${put.path} 422`, ...deletes.map(() => `DELETE ${target.origin}${put.path} 404`)], 'only the attempted PUT and any exact missing-installation DELETE fail');
    assertMutationsBoundTo(account.id, captures, 'rejected first opt-in cleanup');
  }, {
    captures,
    browser: { unsubscribeSucceeds: false },
    subscriptionStatus: (request) => request.method() === 'PUT' ? 422 : 404,
    subscriptionError: 'unsupported-endpoint',
    allowHttpError: ({ responseLabel, url }) => {
      const match = /^(PUT|DELETE) \/api\/account\/push\/subscriptions\/[^ ]+ (422|404)$/.exec(responseLabel);
      if (!match || !((match[1] === 'PUT' && match[2] === '422') || (match[1] === 'DELETE' && match[2] === '404'))) return false;
      httpErrors.push(`${match[1]} ${url} ${match[2]}`); return true;
    },
    allowConsoleError: (message) => message.includes('422') || message.includes('404 (Not Found)'),
  });
});

test('absent browser subscription does not erase uncertain remote revocation', async () => {
  const captures = [];
  const httpErrors = [];
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    const initialFocusUpdate = page.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith('/api/account/push/focus/'));
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const focusResponse = await initialFocusUpdate;
    assert.equal(await focusResponse.finished(), null, 'initial focus update finishes before dropping the browser endpoint');
    assert.equal(focusResponse.status(), 200, 'the initial focus update succeeds before dropping the browser endpoint');
    const put = captures.find((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/'));
    assert.ok(put, 'preflight confirms the remote installation');
    await page.evaluate(() => window.__timetagPushBrowserFixture.dropSubscription());
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).pushManager.getSubscription()), null);
    const failed = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname === put.path && response.status() === 503);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    assert.equal(await (await failed).finished(), null, 'the failed remote response finishes before reload');
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0, 'uncertain remote revoke remains retry-only');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')));
    assert.equal(captures.filter((entry) => entry.method === 'PUT' && entry.path.startsWith('/api/account/push/subscriptions/')).length, 1);
    assert.deepEqual(httpErrors, [`DELETE ${target.origin}${put.path} 503`], 'only the exact failed revocation is observed');
    assertMutationsBoundTo(account.id, captures, 'uncertain revoke with absent browser endpoint');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 503 : 200,
    allowHttpError: ({ responseLabel, url }) => {
      if (!responseLabel.startsWith('DELETE /api/account/push/subscriptions/') || !responseLabel.endsWith(' 503')) return false;
      httpErrors.push(`DELETE ${url} 503`); return true;
    },
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a failed remote and browser revocation remains retryable without retaining active consent', async () => {
  const captures = [];
  let deleteStatus = 204;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    deleteStatus = 503;
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'failed revocation removes active consent immediately');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'failed revocation retains only a private cleanup record for retry');
    const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await retryDisable.waitFor();
    assert.equal(await retryDisable.isDisabled(), false, 'the user can retry a failed revocation');
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0, 'a failed opt-out never exposes the action that could re-enable consent');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'the browser endpoint release was attempted even while the remote DELETE failed');

    deleteStatus = 204;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    await retryDisable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'a successful retry clears the cleanup record');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 2, 'the retry releases the original browser subscription');
    assertMutationsBoundTo(account.id, captures, 'failed revocation retry');
  }, {
    captures,
    subscriptionStatus(request) {
      return request.method() === 'DELETE' ? deleteStatus : 200;
    },
    browser: { unsubscribeSucceeds: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a reload after failed remote and browser revocation preserves cleanup-only recovery', async () => {
  const captures = [];
  let deleteStatus = 503;
  await withPage(async (page) => {
    let settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    const failedInitialDelete = page.waitForResponse((response) => response.request().method() === 'DELETE'
      && response.url().includes('/api/account/push/subscriptions/') && response.status() === 503);
    const failedInitialDeleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE'
      && request.url().includes('/api/account/push/subscriptions/'));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await Promise.all([failedInitialDelete, failedInitialDeleteFinished]);
    await page.reload({ waitUntil: 'networkidle' });
    settings = await openNotificationSettings(page);
    const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await retryDisable.waitFor();
    assert.equal(await retryDisable.isDisabled(), false, 'the persisted cleanup-only identity remains retryable after reload');
    assert.equal(await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).count(), 0, 'cleanup-only recovery cannot expose a new opt-in');
    assert.equal(await settings.getByRole('button', { name: 'Retry Web Push', exact: true }).count(), 0, 'cleanup-only recovery cannot expose an opt-in retry');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'reload does not revive active consent from the cleanup record');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), 'reload retains the cleanup identity while both channels remain unavailable');

    deleteStatus = 204;
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true));
    const retryDeleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE'
      && request.url().includes('/api/account/push/subscriptions/'));
    await retryDisable.click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    await retryDeleteFinished;
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the explicit cleanup retry clears its durable identity after either channel succeeds');
    assertMutationsBoundTo(account.id, captures, 'reloaded cleanup-only revocation');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a cleanup storage failure still attempts both revocation channels and retains retryable consent', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 1, 'a failed cleanup write cannot suppress browser revocation');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 1, 'a failed cleanup write cannot suppress remote revocation');
    assert.ok(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), 'when neither revocation channel succeeds, the original consent remains a retry identity');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the fixture rejects only the separate cleanup record');
    assertMutationsBoundTo(account.id, captures, 'cleanup storage failure');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? 503 : 200,
    browser: { cleanupStorageFails: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a recovered cleanup store lets the Disable retry unsubscribe the retained browser endpoint', async () => {
  const captures = [];
  let deleteStatus = 503;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await page.evaluate(() => window.__timetagPushBrowserFixture.setUnsubscribeAllowed(false));
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByText('Web Push could not be disabled. Try again.', { exact: true }).waitFor();
    await page.evaluate(() => {
      window.__timetagPushBrowserFixture.setCleanupStorageFails(false);
      window.__timetagPushBrowserFixture.setUnsubscribeAllowed(true);
    });
    deleteStatus = 204;
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()), 2, 'the recovered retry invokes the browser unsubscription instead of only clearing UI state');
    assert.equal(captures.filter((entry) => entry.method === 'DELETE').length, 2, 'the recovered retry also retries remote revocation');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'no active consent remains after the recovered retry');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-cleanup')), null, 'the recovered retry clears durable cleanup state');
    assertMutationsBoundTo(account.id, captures, 'recovered cleanup-storage revocation');
  }, {
    captures,
    subscriptionStatus: (request) => request.method() === 'DELETE' ? deleteStatus : 200,
    browser: { cleanupStorageFails: true },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('DELETE /api/account/push/subscriptions/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('Focus delivery retries its first unavailable update and keeps the initiating account binding', async () => {
  const captures = [];
  let focusedAttempts = 0;
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    await title.fill('Focus retry task');
    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pomodoro', exact: true }).click();
    await page.getByRole('button', { name: 'Add & start', exact: true }).click();
    await page.getByText('Focus retry task', { exact: true }).waitFor();

    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    const firstFailure = page.waitForResponse((response) =>
      response.url().includes('/api/account/push/focus/') && response.status() === 503,
    );
    await settings.getByRole('checkbox', { name: 'Mute ordinary reminder sound and system notifications during Pomodoro focus sessions', exact: true }).check();
    await firstFailure;
    const recovered = page.waitForResponse((response) =>
      response.url().includes('/api/account/push/focus/') && response.status() === 200,
    );
    await recovered;

    const focused = captures.filter((entry) => entry.path.startsWith('/api/account/push/focus/') && entry.body?.quietUntil !== null);
    assert.equal(focused.length, 2, 'one failed focus update is retried exactly once after the bounded retry delay');
    assertMutationsBoundTo(account.id, captures, 'focus retry');
  }, {
    captures,
    focusStatus(body) {
      if (body?.quietUntil === null) return 200;
      focusedAttempts += 1;
      return focusedAttempts === 1 ? 503 : 200;
    },
    allowHttpError: ({ responseLabel }) => responseLabel.startsWith('PUT /api/account/push/focus/') && responseLabel.endsWith(' 503'),
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a portable restore with the same reminder id reconciles changed intent and retires its disabled copy', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  let lastSchedule = null;
  let version = 0;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const original = await createConfirmedRemoteReminder(page, { title: 'Portable same-id reminder', time: '09:01' });
    const originalCommands = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    const changedOccurrence = '2035-01-01T09:20:00.000Z';
    const changedResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.schedule?.nextOccurrenceAt === changedOccurrence
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: true,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await changedResponse;
    const reconciliation = captures.slice(originalCommands).find((entry) => entry.body?.reminderId === original.id
      && entry.body?.schedule?.nextOccurrenceAt === changedOccurrence);
    assert.ok(reconciliation, 'a restored active reminder with stripped remote metadata sends its changed local schedule instead of trusting the old same-id ledger entry');
    assert.ok(['create', 'update'].includes(reconciliation.body.operation), 'the portable reconciliation is an observable schedule create or update, not a no-op');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'loading the restored snapshot preserves the original permission request count');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'loading the restored snapshot preserves the original browser subscription count');

    const disabledCancel = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: false,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await disabledCancel;
    const cancellation = captures.findLast((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === original.id);
    assert.ok(cancellation, 'the disabled same-id restore targets the previously remote schedule for cancellation');
    assert.ok(cancellation.body.scheduleId || cancellation.body.expectedVersion, 'the restore cancellation retains a scoped remote identity rather than broadcasting an unscoped delete');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'the disabled restored snapshot never asks for notification permission');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'the disabled restored snapshot never creates a browser subscription');
    const commandsBeforeReactivation = captures.length;
    const reactivatedResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.schedule?.nextOccurrenceAt === changedOccurrence
      && response.status() === 200);
    await replacePersistedReminderWithPortableState(page, syncServer, {
      reminder: original,
      enabled: true,
      localTime: '09:20',
      nextOccurrenceAt: changedOccurrence,
    });
    await reactivatedResponse;
    assert.ok(
      captures.slice(commandsBeforeReactivation).some((entry) => ['create', 'update'].includes(entry.body?.operation)
        && entry.body?.reminderId === original.id && entry.body?.schedule?.nextOccurrenceAt === changedOccurrence),
      'an enabled same-id restore after cancellation explicitly reactivates its schedule instead of assuming the server is still active',
    );
    assertMutationsBoundTo(account.id, captures, 'portable same-id restore');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    reminderCommandResponse(command) {
      if (command.schedule) lastSchedule = command.schedule;
      version += 1;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: command.operation !== 'cancel',
          deleted: false,
          schedule: lastSchedule,
          remote: {
            state: command.operation === 'cancel' ? 'cancelled' : 'active',
            scheduleId: 'portable-restore-schedule',
            version,
            occurrenceId: `portable-restore-schedule:${lastSchedule.nextOccurrenceAt}`,
            ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  }, { captures, syncServer });
});

async function assertDelayedCreateRetirement({ firstCancelTransportFailure = false, restoreAfterRetirement = false, restoreWhileCancellationPending = false } = {}) {
  const captures = [];
  let releaseCreate;
  const createRelease = new Promise((resolve) => { releaseCreate = resolve; });
  let acknowledgeCreate;
  const createAcknowledged = new Promise((resolve) => { acknowledgeCreate = resolve; });
  let latestSchedule = null;
  let cancelAttempts = 0;
  let remoteVersion = 0;
  let remoteActive = false;
  const syncServer = createSyncServer();
  let pageUnderTest;
  let releaseCancellation;
  const cancellationReleased = new Promise((resolve) => { releaseCancellation = resolve; });
  await withPage(async (page) => {
    pageUnderTest = page;
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const title = 'Create acknowledged after planner deletion';
    const createRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'create');
    await createConfirmedRemoteReminder(page, { title, time: '09:05', confirmed: false });
    const pendingCreate = await createRequest;
    const createCommand = pendingCreate.postDataJSON();
    assert.equal(createCommand.reminderId !== undefined, true, 'the held request is a concrete remote create');
    const cancelRequest = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel'
      && request.postDataJSON()?.reminderId === createCommand.reminderId);
    const createResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'create'
      && response.request().postDataJSON()?.reminderId === createCommand.reminderId
      && response.status() === 200);
    const cancelResponse = firstCancelTransportFailure ? null : page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'cancel'
      && response.request().postDataJSON()?.reminderId === createCommand.reminderId
      && response.status() === 200);
    const firstCancelFailure = firstCancelTransportFailure
      ? page.waitForEvent('requestfailed', (request) => request.url().includes('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === createCommand.reminderId)
      : null;
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, createCommand.reminderId);
    releaseCreate();
    let restoredWhileCancellationPending = false;
    let restoreResponse = null;
    if (restoreWhileCancellationPending) {
      await Promise.all([cancelRequest, createResponse]);
      restoreResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      publishRemoteReminder(syncServer, { id: createCommand.reminderId, title, kind: 'scheduled', enabled: true, deleted: false, schedule: createCommand.schedule, remote: { state: 'active' } }, remoteVersion + 1);
      const restoredAccountSnapshot = page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active') === true;
      }, [account.id, createCommand.reminderId]);
      // Publishing only makes the synthetic feed eligible for the next pull.
      // A focus-triggered pull proves the client has actually observed the
      // restored account record before the held cancellation can complete.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await restoredAccountSnapshot;
      restoredWhileCancellationPending = true;
      releaseCancellation();
      await cancelResponse;
    } else if (firstCancelTransportFailure) {
      await Promise.all([cancelRequest, createResponse, firstCancelFailure]);
      await page.waitForFunction((reminderId) => {
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return ledger?.retired?.some((reminder) => reminder.id === reminderId && reminder.pendingRetirement === true) === true;
      }, createCommand.reminderId);
      const retryResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && response.request().postDataJSON()?.operation === 'cancel'
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      await page.clock.fastForward(1_000);
      await retryResponse;
    } else {
      await Promise.all([cancelRequest, createResponse, cancelResponse]);
    }
    if (!restoredWhileCancellationPending) await page.waitForFunction((expectedTitle) => ![...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .some((heading) => heading.textContent === expectedTitle), title);
    if (!restoredWhileCancellationPending) await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return Array.isArray(ledger?.reminders) && !ledger.reminders.some((reminder) => reminder.id === reminderId);
    }, createCommand.reminderId);
    const cancelCountBeforeReload = captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId).length;
    assert.equal(cancelCountBeforeReload, firstCancelTransportFailure ? 2 : 1, 'retirement has exactly one initial cancellation and, only after the injected transport failure, one bounded retry');
    assert.equal(remoteActive, false, 'the completed retirement leaves the remote schedule inactive after either the first cancellation or its bounded retry');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'deleting data during a pending command never re-asks permission in the active document');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'deleting data during a pending command never creates another browser subscription in the active document');
    if (restoreAfterRetirement) {
      restoreResponse = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
        && ['create', 'update'].includes(response.request().postDataJSON()?.operation)
        && response.request().postDataJSON()?.reminderId === createCommand.reminderId
        && response.status() === 200);
      publishRemoteReminder(syncServer, { id: createCommand.reminderId, title, kind: 'scheduled', enabled: true, deleted: false, schedule: createCommand.schedule, remote: { state: 'active' } }, remoteVersion + 1);
    }
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: 'All', exact: true }).waitFor();
    const postReloadSettings = await openNotificationSettings(page);
    await postReloadSettings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await postReloadSettings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await postReloadSettings.waitFor({ state: 'hidden' });
    if (!restoreAfterRetirement && !restoredWhileCancellationPending) await page.waitForFunction((expectedTitle) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ![...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].some((heading) => heading.textContent === expectedTitle)
        && Array.isArray(ledger?.reminders) && ledger.reminders.length === 0;
    }, title);
    if (!restoreAfterRetirement && !restoredWhileCancellationPending) {
      assert.equal(await page.getByText(title, { exact: true }).count(), 0, 'the late create acknowledgement never recreates the deleted local reminder');
    }
    assert.equal(
      captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId).length,
      cancelCountBeforeReload,
      'the retirement receipt survives reload and does not send a duplicate cancellation',
    );
    const createCapture = captures.find((entry) => entry.body?.operation === 'create' && entry.body?.reminderId === createCommand.reminderId);
    const cancelCapture = captures.find((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId);
    assert.ok(createCapture && cancelCapture, 'the observable lifecycle includes both the delayed create and its compensating cancel');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1, 'reload after retirement never asks permission again');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 1, 'reload after retirement never creates another browser subscription');
    if (restoreAfterRetirement || restoredWhileCancellationPending) {
      const cancellation = captures.findLast((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === createCommand.reminderId);
      assert.ok(cancellation?.body?.intentSequence, 'the retirement establishes a server-facing intent floor');
      await restoreResponse;
      const restoredCommand = captures.findLast((entry) => ['create', 'update'].includes(entry.body?.operation) && entry.body?.reminderId === createCommand.reminderId);
      assert.ok(restoredCommand.body.intentSequence > cancellation.body.intentSequence, 'a portable restore starts above the durable retirement fence');
      assert.equal(restoredCommand.body.title, undefined, 'restoring a retired reminder still keeps its text on the device');
      await page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active')
          && ledger?.reminders?.some((reminder) => reminder.id === reminderId && reminder.active === true);
      }, [account.id, createCommand.reminderId]);
      const commandsBeforeSecondReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(([accountId, reminderId]) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
        return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active');
      }, [account.id, createCommand.reminderId]);
      assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeSecondReload, 'an acknowledged restored reminder does not send a duplicate command after reload');
    }
    assertMutationsBoundTo(account.id, captures, 'late create retirement');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    ...(firstCancelTransportFailure ? {
      allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED',
      allowRequestFailure: ({ request }) => request.url().includes('/api/account/push/reminders/commands')
        && request.postDataJSON()?.operation === 'cancel',
      expectedRequestFailureCount: 1,
    } : {}),
    async reminderCommandResponse(command) {
      if (command.schedule) latestSchedule = command.schedule;
      if (command.operation === 'create') {
        await waitForFixtureSignal(createRelease, 'delayed create release');
        acknowledgeCreate();
      }
      if (command.operation === 'cancel') {
        await waitForFixtureSignal(createAcknowledged, 'delayed create acknowledgement');
        if (restoreWhileCancellationPending) await waitForFixtureSignal(cancellationReleased, 'late cancellation release');
        cancelAttempts += 1;
        if (firstCancelTransportFailure && cancelAttempts === 1) {
          await pageUnderTest.waitForFunction((reminderId) => {
            const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
            return ledger?.retired?.some((reminder) => reminder.id === reminderId && reminder.pendingRetirement === true) === true;
          }, command.reminderId);
          return { transportError: 'failed' };
        }
      }
      if (command.operation === 'create') remoteActive = true;
      if (command.operation === 'cancel') remoteActive = false;
      remoteVersion += 1;
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: command.operation !== 'cancel',
          deleted: false,
          schedule: latestSchedule,
          remote: {
            state: command.operation === 'cancel' ? 'cancelled' : 'active',
            scheduleId: 'late-create-schedule',
            version: remoteVersion,
            occurrenceId: `late-create-schedule:${latestSchedule.nextOccurrenceAt}`,
            ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  });
}

test('a delayed create acknowledged after local data deletion is retired once without recreating local data', async () => {
  await assertDelayedCreateRetirement();
});

test('a delayed create retirement retries exactly once after its first post-acknowledgement transport failure', async () => {
  await assertDelayedCreateRetirement({ firstCancelTransportFailure: true });
});

test('a portable restore after retirement starts above the durable cancellation fence', async () => {
  await assertDelayedCreateRetirement({ restoreAfterRetirement: true });
});

test('a lost committed cancellation response cannot retire a restored same-id reminder', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  const title = 'Restore after a lost cancellation response';
  let schedule = null;
  let serverVersion = 0;
  let serverIntent = 0;
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });

    const original = await createConfirmedRemoteReminder(page, { title, time: '09:05' });
    const cancellationFailure = page.waitForEvent('requestfailed', (request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === original.id);
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, original.id);
    await cancellationFailure;

    const staleRestoreConflict = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.expectedVersion === 1
      && response.request().postDataJSON()?.intentSequence === 3
      && response.status() === 409);
    const restored = page.waitForResponse((response) => response.url().includes('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === 'update'
      && response.request().postDataJSON()?.reminderId === original.id
      && response.request().postDataJSON()?.expectedVersion === 2
      && response.request().postDataJSON()?.intentSequence === 4
      && response.status() === 200);
    publishRemoteReminder(syncServer, original, (syncServer.revisions.get(`reminder:${original.id}`) ?? 0) + 1);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await staleRestoreConflict;
    await restored;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([accountId, reminderId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId
        && reminder.remote?.state === 'active')
        && ledger?.reminders?.some((reminder) => reminder.id === reminderId && reminder.version === 3 && reminder.intentSequence === 4);
    }, [account.id, original.id]);
    const commandsBeforeReload = captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length;
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(([accountId, reminderId]) => {
      const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? 'null');
      return sync?.snapshot?.reminders?.some((reminder) => reminder.id === reminderId && reminder.remote?.state === 'active');
    }, [account.id, original.id]);
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/commands').length, commandsBeforeReload, 'the acknowledged restored reminder does not replay after reload');
    assertMutationsBoundTo(account.id, captures, 'lost cancellation response restore');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    allowConsoleError: (message) => message === 'Failed to load resource: net::ERR_FAILED' || message.includes('409 (Conflict)'),
    allowRequestFailure: ({ request }) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel',
    expectedRequestFailureCount: 1,
    expectedErrors: ['POST /api/account/push/reminders/commands 409'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/commands`],
    reminderCommandResponse(command) {
      if (command.schedule) schedule = command.schedule;
      if (command.operation === 'cancel') {
        assert.equal(command.expectedVersion, 1, 'the retirement targets the confirmed remote record');
        assert.equal(command.intentSequence, 2, 'the retirement raises the original intent sequence');
        serverVersion = 2;
        serverIntent = 2;
        return { transportError: 'failed' };
      }
      if (command.operation === 'update' && command.expectedVersion === 1) {
        assert.equal(command.intentSequence, 3, 'the restored copy starts above the cancellation fence');
        return {
          status: 409,
          body: {
            kind: 'conflict',
            current: {
              id: command.reminderId,
              kind: 'scheduled',
              enabled: false,
              deleted: false,
              schedule,
              remote: {
                state: 'cancelled', scheduleId: 'lost-response-schedule', version: serverVersion,
                occurrenceId: `lost-response-schedule:${schedule.nextOccurrenceAt}`, intentSequence: serverIntent,
                issuedAt: new Date().toISOString(),
              },
            },
          },
        };
      }
      if (command.operation === 'update') {
        assert.equal(command.expectedVersion, 2, 'the retry uses the server cancellation version');
        assert.equal(command.intentSequence, 4, 'the retry advances beyond both local intents');
        serverVersion = 3;
        serverIntent = 4;
      } else {
        serverVersion = 1;
        serverIntent = command.intentSequence;
      }
      return {
        kind: 'success',
        reminder: {
          id: command.reminderId,
          kind: 'scheduled',
          enabled: true,
          deleted: false,
          schedule,
          remote: {
            state: 'active', scheduleId: 'lost-response-schedule', version: serverVersion,
            occurrenceId: `lost-response-schedule:${schedule.nextOccurrenceAt}`, intentSequence: serverIntent,
            issuedAt: new Date().toISOString(),
          },
        },
      };
    },
  });
});

test('a same-id restore during pending retirement resumes above the late cancellation fence', async () => {
  await assertDelayedCreateRetirement({ restoreWhileCancellationPending: true });
});

test('a retirement ledger write failure cannot dispatch a cancellation from stale active identity', async () => {
  const captures = [];
  const syncServer = createSyncServer();
  const title = 'Retirement waits for its ledger fence';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:05' });
    const originalIntentSequence = await page.evaluate(([accountId, reminderId]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const installation = ledger?.accountId === accountId && ledger?.reminders?.find((entry) => entry.id === reminderId);
      if (typeof installation?.intentSequence !== 'number') throw new Error('missing confirmed installation intent sequence');
      return installation.intentSequence;
    }, [account.id, reminder.id]);
    const originalSetItem = await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      function failLedgerWrite(key, value) {
        if (key === 'timetag-push-synced-reminders') {
          window.__timetagLedgerWriteFaults = (window.__timetagLedgerWriteFaults ?? 0) + 1;
          throw new DOMException('fixture ledger write failure', 'QuotaExceededError');
        }
        return original.call(this, key, value);
      }
      failLedgerWrite.__timetagOriginal = original;
      Storage.prototype.setItem = failLedgerWrite;
      return true;
    });
    assert.equal(originalSetItem, true, 'the test installs a ledger-only persistence fault after the active identity is confirmed');
    await deletePlannerDataFromSettings(page);
    await removeAccountReminderAndPull(page, syncServer, reminder.id);
    await page.waitForFunction(() => window.__timetagLedgerWriteFaults > 0);
    assert.equal(captures.filter((entry) => entry.body?.operation === 'cancel' && entry.body?.reminderId === reminder.id).length, 0, 'a stale active ledger cannot issue cancellation before its retirement fence persists');
    const cancellationAfterRecovery = page.waitForRequest((request) => request.url().includes('/api/account/push/reminders/commands')
      && request.postDataJSON()?.operation === 'cancel' && request.postDataJSON()?.reminderId === reminder.id);
    await page.evaluate(() => {
      const failed = Storage.prototype.setItem;
      if (!failed.__timetagOriginal) throw new Error('missing original Storage.setItem');
      Storage.prototype.setItem = failed.__timetagOriginal;
    });
    await page.clock.fastForward(1_000);
    const cancellation = await cancellationAfterRecovery;
    assert.ok(cancellation.postDataJSON().intentSequence > originalIntentSequence, 'the first cancellation after recovery is above the confirmed active identity');
    await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.retired?.some((entry) => entry.id === reminderId && entry.retired === true)
        && !ledger?.reminders?.some((entry) => entry.id === reminderId);
    }, reminder.id);
    assertMutationsBoundTo(account.id, captures, 'ledger-write retirement recovery');
  }, {
    captures,
    syncServer,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
  });
});

async function assertRemoteSnoozeStaysLocal({ cadence, title }) {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
    await page.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:01');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    if (cadence === 'daily') {
      await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
      await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    }
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await card.waitFor();
    const confirmedInstallation = await page.waitForFunction(() => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((candidate) => candidate.active === true && candidate.version === 1) ?? false;
    });
    const reminder = await confirmedInstallation.jsonValue();
    const command = captures.find((entry) => entry.path === '/api/account/push/reminders/commands');
    assert.ok(command, 'the active installation receives a title-free reminder schedule command');
    assert.equal(command.body.title, undefined, 'remote scheduling never uploads the reminder title');
    assertMutationsBoundTo(account.id, captures, `${cadence} reminder scheduling`);

    await page.clock.fastForward(60_000);
    const toast = page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${title}` });
    await toast.waitFor({ state: 'visible' });
    assert.deepEqual(
      await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()),
      [],
      'the confirmed remote occurrence does not duplicate a local system alert',
    );

    const startedAt = await page.evaluate(() => Date.now());
    await card.getByRole('button', { name: `Snooze for 10 minutes: ${title}`, exact: true }).click();
    const ledgerEntry = await page.waitForFunction((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      const value = ledger?.reminders?.find((candidate) => candidate.id === reminderId);
      return value?.active === true && value?.version === 1 ? value : false;
    }, reminder.id);
    const stored = await ledgerEntry.jsonValue();
    assert.equal(stored.version, 1, 'a device-only snooze does not increment the active installation ledger version');
    assert.equal(
      captures.filter((entry) => entry.path === '/api/account/push/reminders/commands' && entry.body?.operation === 'update').length,
      0,
      'a device-only snooze never writes an unchanged or past schedule to the push service',
    );

    await page.clock.fastForward(10 * 60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const delivered = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
    assert.equal(delivered.length, 1, 'the device-only snooze keeps exactly one local system alert');
    assert.equal(delivered[0].title, 'TimeTag', 'the snooze uses the regular local system-notification title');
    assert.equal(delivered[0].body, `Reminder: ${title}`, 'the snooze uses the regular local system-notification content');
    assert.match(delivered[0].tag, /^reminder:/, 'the local snooze retains its own occurrence receipt identity');
  }, { captures, clockTime: '2035-01-01T09:00:00.000Z', timezoneId: 'UTC' });
}

test('a confirmed remote schedule suppresses only regular local alerts and keeps daily and once snoozes device-local', async () => {
  await assertRemoteSnoozeStaysLocal({ cadence: 'daily', title: 'Remote daily reminder with local snooze' });
  await assertRemoteSnoozeStaysLocal({ cadence: 'once', title: 'Remote one-time reminder with local snooze' });
});

test('a delayed remote update cannot replace a newer device-only snooze receipt', async () => {
  const captures = [];
  let releaseUpdate;
  const updateReleased = new Promise((resolve) => { releaseUpdate = resolve; });
  let heldUpdate = false;
  const title = 'Daily reminder with delayed update';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await createConfirmedRemoteReminder(page, { title, time: '09:01', cadence: 'daily' });
    await page.clock.fastForward(60_000);
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${title}`, exact: true }).click();
    const editor = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill(`${title} edited`);
    const updateRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/commands') && request.postDataJSON()?.operation === 'update');
    const updateResponse = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands') && response.request().postDataJSON()?.operation === 'update');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await updateRequest;
    const editedCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: `${title} edited`, exact: true }) });
    await editedCard.getByRole('button', { name: `Snooze for 10 minutes: ${title} edited`, exact: true }).click();
    const beforeResponse = await page.waitForFunction(([expectedTitle, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const reminder = raw && JSON.parse(raw).reminders.find((item) => item.title === expectedTitle);
      return reminder?.snoozedUntil && reminder?.snoozedForOccurrenceId ? reminder : false;
    }, [`${title} edited`, account.id]);
    const snoozeBeforeResponse = await beforeResponse.jsonValue();
    releaseUpdate();
    const { reminder: { remote: { version: acknowledgedVersion } } } = await (await updateResponse).json();
    await page.waitForFunction(([reminderId, version]) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.some((reminder) => reminder.id === reminderId
        && reminder.active === true && reminder.version === version) === true;
    }, [snoozeBeforeResponse.id, acknowledgedVersion]);
    const afterResponse = await page.waitForFunction(([reminderId, snooze, accountId]) => {
      const raw = JSON.stringify(JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot ?? {});
      const reminder = raw && JSON.parse(raw).reminders.find((item) => item.id === reminderId);
      return reminder?.remote?.state === 'active' && reminder?.snoozedUntil === snooze.snoozedUntil && reminder?.snoozedForOccurrenceId === snooze.snoozedForOccurrenceId ? reminder : false;
    }, [snoozeBeforeResponse.id, snoozeBeforeResponse, account.id]);
    const persisted = await afterResponse.jsonValue();
    assert.equal(persisted.lastFiredOccurrenceId, snoozeBeforeResponse.lastFiredOccurrenceId, 'the earlier server response preserves the local observed occurrence');
    assert.equal(persisted.snoozeConsumedOccurrenceId, snoozeBeforeResponse.snoozeConsumedOccurrenceId, 'the earlier server response preserves local snooze delivery state');
    assert.equal(heldUpdate, true, 'the test observed the intended delayed update path');
    assertMutationsBoundTo(account.id, captures, 'delayed update snooze');
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async reminderCommandResponse(command) {
      if (command.operation === 'update') {
        heldUpdate = true;
        await updateReleased;
        const version = (command.expectedVersion ?? 0) + 1;
        return {
          kind: 'success',
          reminder: {
            id: command.reminderId,
            kind: 'scheduled',
            enabled: true,
            deleted: false,
            schedule: command.schedule,
            remote: {
              state: 'active',
              scheduleId: 'browser-test-schedule',
              version,
              occurrenceId: `browser-test-schedule:${command.schedule.nextOccurrenceAt}`,
              intentSequence: command.intentSequence,
              issuedAt: new Date().toISOString(),
            },
          },
        };
      }
      return undefined;
    },
  });
});

async function assertConfirmedDeliveryFallback({ linkedTaskTitle } = {}) {
  const captures = [];
  let fallbackCalls = 0;
  const title = 'Fallback after remote delivery failure';
  const occurredAt = '2035-01-01T09:01:00.000Z';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    let reminder;
    if (linkedTaskTitle) {
      const input = page.getByRole('textbox', { name: 'Add task', exact: true });
      await input.fill(linkedTaskTitle);
      await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(linkedTaskTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.getByRole('button', { name: 'New reminder', exact: true }).click();
      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.getByLabel('What would you like to remember?', { exact: true }).fill(linkedTaskTitle);
      await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
      await editor.getByLabel('Time', { exact: true }).fill('09:01');
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
      await editor.getByRole('option', { name: 'UTC', exact: true }).click();
      const createRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/account/push/reminders/commands'
        && request.method() === 'POST' && request.postDataJSON()?.operation === 'create');
      await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
      const { reminderId, taskId, taskRevision } = (await createRequest).postDataJSON();
      assert.ok(reminderId && taskId && taskRevision > 0, 'Create identifies a reminder linked to a confirmed task');
      reminder = await page.waitForFunction(({ uid, reminderId }) => {
        const sync = JSON.parse(localStorage.getItem(`timetag-sync-v1:${encodeURIComponent(uid)}`) ?? 'null');
        const record = sync?.snapshot?.reminders?.find(({ id }) => id === reminderId);
        const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
        const receipt = ledger?.reminders?.find(({ id }) => id === reminderId);
        return record?.remote?.state === 'active' && ledger?.accountId === uid
          && receipt?.confirmed && receipt.active && receipt.version === 1 ? record : false;
      }, { uid: account.id, reminderId }).then((handle) => handle.jsonValue());
      assert.equal(reminder.taskId, taskId);
      assert.equal(reminder.title, linkedTaskTitle, 'the confirmed reminder label repeats the private task title');

      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
        .getByRole('button', { name: 'General', exact: true }).click();
      await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
      await page.getByRole('option', { name: 'Russian', exact: true }).click();
      await page.waitForFunction(() => document.documentElement.lang === 'ru');
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
    } else {
      reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    }
    const firstFallback = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback') && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 0);
    await firstFallback;
    if (linkedTaskTitle) {
      await page.locator('.timetag-toast-card').getByText(`Напоминание: ${linkedTaskTitle}`, { exact: true }).waitFor();
    }
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length > 0);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 2, 'one pending fallback check is followed by one decisive local eligibility check');
    assert.deepEqual(fallback.map((entry) => entry.accountHeader), [encodeURIComponent(account.id), encodeURIComponent(account.id)], 'fallback calls remain bound to the initiating account');
    assert.deepEqual(fallback.map((entry) => Object.keys(entry.body).sort()), [['installationId', 'occurredAt', 'reminderId'], ['installationId', 'occurredAt', 'reminderId']], 'fallback never uploads reminder text or unrelated state');
    assert.equal(fallback[0].body.reminderId, reminder.id, 'fallback identifies the due reminder');
    assert.equal(fallback[0].body.occurredAt, occurredAt, 'fallback uses the canonical scheduled instant');
    if (linkedTaskTitle) {
      assert.deepEqual(fallback.map(({ pendingTask, taskRevision }) => [pendingTask, taskRevision]), [[null, null], [null, null]],
        'both checks arbitrate an ordinary confirmed occurrence without pending Create proof');
      await assertGenericReminderNotification(page, reminder.id, occurredAt, 'Напоминание');
    } else {
      const notifications = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
      assert.equal(notifications.length, 1, 'fallback still respects the local system-channel receipt');
      assert.equal(notifications[0].body, `Reminder: ${title}`, 'fallback uses the normal local notification copy');
    }
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    fallbackResponse() {
      fallbackCalls += 1;
      return { state: fallbackCalls === 1 ? 'pending' : 'local' };
    },
  });
}

test('a confirmed remote delivery failure releases one timely local system alert after one pending check', async () => {
  await assertConfirmedDeliveryFallback();
});

test('a confirmed linked reminder with a matching label keeps task text in the Russian toast after fallback', async () => {
  await assertConfirmedDeliveryFallback({ linkedTaskTitle: 'Private task awaiting confirmed fallback' });
});

test('a transient fallback 503 retries on the same scoped reminder before one local delivery', async () => {
  const captures = [];
  let fallbackCalls = 0;
  const title = 'Fallback retries after 503';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    await page.clock.fastForward(60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 0);
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 2, 'one retry follows a transient server rejection at the next bounded checkpoint');
    assert.deepEqual(fallback.map((entry) => entry.accountHeader), [encodeURIComponent(account.id), encodeURIComponent(account.id)], 'the retry remains bound to the initiating account');
    assert.deepEqual(fallback.map((entry) => entry.body.reminderId), [reminder.id, reminder.id], 'the retry cannot change reminder identity');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 1, 'a recovered fallback creates exactly one system notification');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    fallbackResponse() {
      fallbackCalls += 1;
      return fallbackCalls === 1 ? { status: 503 } : { state: 'local' };
    },
    expectedErrors: ['POST /api/account/push/reminders/fallback 503'],
    expectedErrorUrls: [`${target.origin}/api/account/push/reminders/fallback`],
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
});

test('a late local fallback grant cannot deliver after the reminder becomes ineligible', async () => {
  const captures = [];
  let releaseFallback;
  const fallbackReleased = new Promise((resolve) => { releaseFallback = resolve; });
  const title = 'Fallback becomes stale before grant';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    const fallbackRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback')
      && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    try {
      await fallbackRequest;
      await page.getByRole('switch', { name: `Disable reminder: ${title}`, exact: true }).click();
      await page.getByRole('switch', { name: `Enable reminder: ${title}`, exact: true }).waitFor();
    } finally {
      releaseFallback();
    }
    await page.clock.fastForward(70_000);
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications().length), 0, 'a local grant observed after disable cannot show the old reminder');
    assert.equal(captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback').length, 1, 'stale eligibility prevents further fallback retries for the old occurrence');
    assertMutationsBoundTo(account.id, captures, 'stale fallback eligibility');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    async fallbackResponse() {
      await waitForFixtureSignal(fallbackReleased, 'stale fallback release');
      return { state: 'local' };
    },
  });
});

async function assertTransientAccountAvailabilityOutage({ title, responseLabel, triggerRefresh, selectOutage }) {
  const captures = [];
  let configStatus = 200;
  let currentStatus = 200;
  let releaseFallback;
  const fallbackReleased = new Promise((resolve) => { releaseFallback = resolve; });
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    const unavailable = page.waitForResponse((response) => `${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}` === responseLabel);
    await selectOutage({ setConfigStatus: (value) => { configStatus = value; }, setCurrentStatus: (value) => { currentStatus = value; } });
    await triggerRefresh(page);
    await unavailable;
    const fallbackRequest = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback')
      && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    try {
      await fallbackRequest;
      assert.deepEqual(await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications()), [], 'an outage alone cannot turn remote suppression into an unconditional local system notification');
    } finally {
      releaseFallback();
    }
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 1, 'one acknowledged due occurrence asks the server for one atomic fallback decision');
    assert.equal(fallback[0].accountHeader, encodeURIComponent(account.id), 'fallback is bound to the account that consented to the remote schedule');
    assert.deepEqual(Object.keys(fallback[0].body).sort(), ['installationId', 'occurredAt', 'reminderId'], 'the fallback handoff carries no reminder text or unrelated planner data');
    assert.equal(fallback[0].body.reminderId, reminder.id, 'the fallback handoff targets the acknowledged remote reminder');
    assert.equal(fallback[0].body.occurredAt, '2035-01-01T09:01:00.000Z', 'the fallback handoff uses the canonical due instant');
  }, {
    captures,
    initialState: 'active',
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    configStatus: () => configStatus,
    currentStatus: () => currentStatus,
    async fallbackResponse() {
      await waitForFixtureSignal(fallbackReleased, 'account outage fallback release');
      return { state: 'local' };
    },
    allowHttpError: ({ responseLabel: actualResponseLabel }) => actualResponseLabel === responseLabel,
    allowConsoleError: (message) => message.includes('503 (Service Unavailable)'),
  });
}

test('temporary configuration and account outages cannot bypass the account-bound fallback decision for an acknowledged remote reminder', async () => {
  await assertTransientAccountAvailabilityOutage({
    title: 'Remote reminder during configuration outage',
    responseLabel: 'GET /api/account/push/config 503',
    selectOutage({ setConfigStatus }) { setConfigStatus(503); },
    async triggerRefresh(page) {
      const settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await settings.getByText('Web Push is temporarily unavailable. Try again later.', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    },
  });
  await assertTransientAccountAvailabilityOutage({
    title: 'Remote reminder during account outage',
    responseLabel: 'GET /api/account/current 503',
    selectOutage({ setCurrentStatus }) { setCurrentStatus(503); },
    async triggerRefresh(page) {
      const settings = await openNotificationSettings(page);
      await settings.getByRole('navigation', { name: 'Settings sections', exact: true })
        .getByRole('button', { name: 'Profile', exact: true }).click();
      await settings.getByRole('tabpanel', { name: 'Account', exact: true })
        .getByText(account.email, { exact: false }).waitFor();
      await page.keyboard.press('Escape');
    },
  });
});

for (const scenario of ['committed', 'missing retry', 'missing disable']) {
  const committed = scenario === 'committed';
  test(`uncertain first Web Push opt-in after reload (${scenario})`, async () => {
    const captures = [];
    const subscriptionCalls = [];
    const errors = [];
    const records = new Map();
    let firstPut = true;
    await withPage(async (page) => {
      // This route models the public subscription API, including the ambiguous
      // first response; the record map survives document reloads.
      await page.route('**/api/account/push/subscriptions/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const method = request.method();
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        const key = await request.headerValue('Idempotency-Key');
        const pending = await request.headerValue('X-TimeTag-Pending-Create');
        subscriptionCalls.push({ method, path, accountHeader, key, pending, body: request.postDataJSON?.() ?? null });
        if (accountHeader !== encodeURIComponent(account.id)) return route.fulfill({ status: 401 });
        if (method === 'GET') {
          const active = records.has(path);
          return route.fulfill({ status: 200, json: { state: active ? 'active' : 'missing', subscriptionVersion: active ? 1 : null, expiresAt: active ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null } });
        }
        if (method === 'PUT') {
          if (firstPut) {
            firstPut = false;
            if (committed) records.set(path, { key });
            return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
          }
          records.set(path, { key });
          return route.fulfill({ status: 200, json: { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null } });
        }
        if (method === 'DELETE') {
          if (!records.has(path) && pending !== '1') return route.fulfill({ status: 404, json: { error: 'subscription-not-found' } });
          records.delete(path);
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ status: 405 });
      });
      let settings = await openNotificationSettings(page);
      const failed = page.waitForResponse((response) => response.request().method() === 'PUT'
        && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/') && response.status() === 503);
      const finished = page.waitForEvent('requestfinished', (request) => request.method() === 'PUT'
        && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await Promise.all([failed, finished]);
      const initial = subscriptionCalls.filter((entry) => entry.method === 'PUT');
      assert.equal(initial.length, 1);
      assert.match(initial[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.ok(initial[0].key, 'the initial explicit request carries a retry identity');
      assert.deepEqual(initial[0].body, { consent: true, subscription });
      assert.equal(records.size, committed ? 1 : 0, 'the fixture establishes the intended server outcome');
      await page.reload({ waitUntil: 'networkidle' });
      settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForLoadState('networkidle');
      assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, 1, 'reload and focus never opt in again');
      assert.equal(records.size, committed ? 1 : 0, 'reload cannot create a duplicate server installation');
      const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
      const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      if (scenario === 'missing disable') {
        await disable.waitFor();
        const removed = page.waitForResponse((value) => value.request().method() === 'DELETE' && new URL(value.url()).pathname === initial[0].path && value.status() === 204);
        await disable.click();
        await removed;
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        const deletes = subscriptionCalls.filter((entry) => entry.method === 'DELETE');
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0].pending, '1', 'unconfirmed creation is fenced even when no server record exists');
        assert.equal(records.size, 0);
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, 1, 'withdrawal cannot become an automatic opt-in');
      } else if (!committed) {
        await retry.waitFor();
        const response = page.waitForResponse((value) => value.request().method() === 'PUT' && new URL(value.url()).pathname === initial[0].path && value.status() === 200);
        await retry.click();
        await response;
        await disable.waitFor();
        const puts = subscriptionCalls.filter((entry) => entry.method === 'PUT');
        assert.equal(puts.length, 2, 'only the explicit retry follows the first attempt');
        assert.equal(puts[1].path, initial[0].path, 'retry retains the original installation');
        assert.equal(puts[1].key, initial[0].key, 'retry retains the original idempotency key');
        assert.equal(records.size, 1);
      } else {
        // A recovered active record may be disabled directly; otherwise the
        // explicit recovery control must still be available for this device.
        if (!await disable.isVisible()) {
          await retry.waitFor();
          const response = page.waitForResponse((value) => value.request().method() === 'PUT' && new URL(value.url()).pathname === initial[0].path && value.status() === 200);
          await retry.click();
          await response;
          await disable.waitFor();
        }
        const removed = page.waitForResponse((value) => value.request().method() === 'DELETE' && new URL(value.url()).pathname === initial[0].path && value.status() === 204);
        await disable.click();
        await removed;
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        const deletes = subscriptionCalls.filter((entry) => entry.method === 'DELETE');
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0].path, initial[0].path, 'withdrawal revokes the original committed installation');
        assert.equal(records.size, 0);
        const putsBeforeReload = subscriptionCalls.filter((entry) => entry.method === 'PUT').length;
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(subscriptionCalls.filter((entry) => entry.method === 'PUT').length, putsBeforeReload, 'disabled identity cannot be automatically re-enabled');
      }
      assert.ok(subscriptionCalls.every((entry) => entry.path === initial[0].path && entry.accountHeader === encodeURIComponent(account.id)), 'every subscription call is bound to the original installation and account');
      assert.deepEqual(errors, [`PUT ${target.origin}${initial[0].path} 503`]);
    }, {
      captures,
      allowHttpError: ({ responseLabel, url }) => {
        if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
        errors.push(`PUT ${url} 503`); return true;
      },
      expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
    });
  });
}

test('cold account replacement after an uncertain first Web Push opt-in uses a fresh endpoint', async () => {
  const accountB = { ...account, id: 'ec5563c8-e086-4c91-98c5-98267d38adf6', name: 'Replacement owner', email: 'replacement@example.test' };
  const replacementEndpoint = 'https://push.invalid/subscription/device-0002';
  const prefix = '/api/account/push/subscriptions/';
  const calls = [];
  const records = new Map();
  const errors = [];
  let currentAccount = account;
  const active = { state: 'active', subscriptionVersion: 1, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null };
  const missing = { state: 'missing', subscriptionVersion: null, expiresAt: null, quietUntil: null };
  const mutations = () => calls.filter(({ method }) => method !== 'GET');

  await withPage(async (page) => {
    const focusResponses = [];
    page.on('response', (response) => {
      if (response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith('/api/account/push/focus/')) {
        focusResponses.push(response);
      }
    });
    await page.route('**/api/account/current', (route) => route.fulfill({ json: {
      account: currentAccount,
      capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: true },
    } }));
    await page.route('**/api/account/sync', async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      if (currentAccount === account) return route.fallback();
      assert.equal(body.expectedUid, accountB.id);
      assert.equal(await request.headerValue('X-TimeTag-Account'), encodeURIComponent(accountB.id));
      assert.deepEqual(body.operations, []);
      return route.fulfill({ json: {
        protocolVersion: 1, requestId: body.requestId, expectedUid: body.expectedUid, deviceId: body.deviceId,
        cursor: 'browser-sync-replacement', changes: [], acknowledgements: [], conflicts: [], rejected: [],
      } });
    });
    await page.route(`**${prefix}**`, async (route) => {
      const request = route.request();
      const method = request.method();
      const path = new URL(request.url()).pathname;
      const sessionId = currentAccount.id;
      const accountHeader = await request.headerValue('X-TimeTag-Account');
      const idempotencyKey = await request.headerValue('Idempotency-Key');
      const body = request.postDataJSON?.() ?? null;
      calls.push({ method, path, sessionId, accountHeader, idempotencyKey, body });
      if (accountHeader !== encodeURIComponent(sessionId)) return route.fulfill({ status: 403 });
      const recordKey = `${sessionId}:${path}`;
      if (method === 'GET') return route.fulfill({ json: records.has(recordKey) ? active : missing });
      if (method === 'PUT') {
        records.set(recordKey, body?.subscription?.endpoint);
        if (sessionId === account.id) return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
        return route.fulfill({ json: active });
      }
      if (method === 'DELETE') {
        if (!records.delete(recordKey)) return route.fulfill({ status: 404, json: { error: 'subscription-not-found' } });
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 405 });
    });

    const readBrowserPush = () => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return {
        endpoint: (await registration?.pushManager.getSubscription())?.endpoint ?? null,
        subscriptions: window.__timetagPushBrowserFixture.subscriptions(),
        unsubscriptions: window.__timetagPushBrowserFixture.unsubscriptions(),
      };
    });
    const reloadAs = async (owner) => {
      currentAccount = owner;
      const authenticated = page.waitForResponse(async (response) => new URL(response.url()).pathname === '/api/account/current'
        && response.status() === 200 && (await response.json()).account?.id === owner.id);
      await page.reload({ waitUntil: 'networkidle' });
      await authenticated;
    };
    const subscriptionResponse = (method, status) => page.waitForResponse((response) => response.request().method() === method
      && new URL(response.url()).pathname.startsWith(prefix) && response.status() === status);

    let settings = await openNotificationSettings(page);
    const failed = subscriptionResponse('PUT', 503);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.equal(await (await failed).finished(), null);
    assert.equal(mutations().length, 1, 'A makes one explicit first PUT before the reload');
    const [putA] = mutations();
    assert.match(putA.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.equal(putA.accountHeader, encodeURIComponent(account.id));
    assert.ok(putA.idempotencyKey, 'A has an original request identity');
    assert.deepEqual(putA.body, { consent: true, subscription });
    const keyA = `${account.id}:${putA.path}`;
    assert.equal(records.get(keyA), subscription.endpoint, 'the service committed A’s installation despite returning 503');
    assert.deepEqual(await readBrowserPush(), { endpoint: subscription.endpoint, subscriptions: 1, unsubscriptions: 0 },
      'A’s endpoint is still attached when the last authenticated document goes away');

    // Change the mocked session at the navigation boundary. The old document
    // never receives a sign-out or a successful account refresh as B.
    await reloadAs(accountB);
    settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor();
    assert.deepEqual(mutations(), [putA], 'the cold B session cannot opt in or withdraw A’s consent on load');
    await enable.click();
    const enabled = settings.getByText('Web Push is enabled on this device.', { exact: true });
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await enabled.or(retry).waitFor();
    assert.equal(mutations().length, 2, 'B’s explicit Enable must produce one new subscription PUT');
    const [, putB] = mutations();
    assert.equal(putB.method, 'PUT');
    assert.equal(putB.accountHeader, encodeURIComponent(accountB.id));
    assert.equal(putB.sessionId, accountB.id);
    assert.match(putB.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.notEqual(putB.path, putA.path, 'B receives a new installation identity');
    assert.deepEqual(putB.body, { consent: true, subscription: { ...subscription, endpoint: replacementEndpoint } });
    assert.equal(await enabled.isVisible(), true, 'B’s fresh subscription is enabled');
    assert.deepEqual(await readBrowserPush(), { endpoint: replacementEndpoint, subscriptions: 2, unsubscriptions: 1 },
      'B’s browser released A’s endpoint before creating its own');
    assert.equal(records.get(keyA), subscription.endpoint, 'B did not withdraw the uncertain A installation');

    const isBFocus = (response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname === putB.path.replace('/subscriptions/', '/focus/');
    const focusResponse = focusResponses.find(isBFocus) ?? await page.waitForResponse(isBFocus);
    assert.equal(focusResponse.status(), 200);
    assert.equal(await focusResponse.finished(), null, 'B’s initial focus update finishes before the next navigation');

    await reloadAs(account);
    settings = await openNotificationSettings(page);
    const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
    await disable.waitFor();
    await page.waitForFunction(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return await registration?.pushManager.getSubscription() === null;
    });
    assert.equal((await readBrowserPush()).subscriptions, 2, 'A’s cold return releases B’s browser endpoint without creating another');
    assert.deepEqual(mutations(), [putA, putB], 'A’s return preserves explicit withdrawal and does not create new consent');
    const withdrawn = subscriptionResponse('DELETE', 204);
    await disable.click();
    assert.equal(await (await withdrawn).finished(), null);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
    assert.deepEqual(mutations().map(({ method, path, sessionId, accountHeader }) => [method, path, sessionId, accountHeader]), [
      ['PUT', putA.path, account.id, encodeURIComponent(account.id)],
      ['PUT', putB.path, accountB.id, encodeURIComponent(accountB.id)],
      ['DELETE', putA.path, account.id, encodeURIComponent(account.id)],
    ], 'only A can withdraw its original uncertain installation after authenticating again');
    assert.deepEqual([...records.entries()], [[`${accountB.id}:${putB.path}`, replacementEndpoint]]);
    assert.deepEqual(errors, [`PUT ${target.origin}${putA.path} 503`]);
  }, {
    browser: { replacementEndpoint },
    allowHttpError: ({ responseLabel, url }) => {
      if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
      errors.push(`PUT ${url} 503`);
      return true;
    },
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

test('two tabs finish disabling the same pending Web Push creation after the first response clears shared storage', async () => {
  const prefix = '/api/account/push/subscriptions/';
  const fixtureKey = 'timetag-test-push-browser-fixture';
  const expectedAccount = encodeURIComponent(account.id);
  const calls = [];
  const errors = [];
  const held = new Map();
  const release = new Map();
  for (const name of ['A', 'B']) {
    held.set(name, new Promise((resolve) => release.set(`seen${name}`, resolve)));
    release.set(name, new Promise((resolve) => release.set(`done${name}`, resolve)));
  }
  let inactive = false;
  const installSubscriptionRoute = (page, name) => page.route(`**${prefix}**`, async (route) => {
    const request = route.request();
    const call = {
      name, method: request.method(), path: new URL(request.url()).pathname,
      accountHeader: await request.headerValue('X-TimeTag-Account'),
      key: await request.headerValue('Idempotency-Key'),
      pending: await request.headerValue('X-TimeTag-Pending-Create'),
    };
    calls.push(call);
    if (call.accountHeader !== expectedAccount) return route.fulfill({ status: 401 });
    if (call.method === 'GET') return route.fulfill({ json: {
      state: inactive ? 'inactive' : 'missing', subscriptionVersion: inactive ? 1 : null, expiresAt: null, quietUntil: null,
    } });
    if (call.method === 'PUT') return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
    if (call.method !== 'DELETE' || call.pending !== '1' || !call.key) return route.fulfill({ status: 400 });
    release.get(`seen${name}`)(call);
    await waitForFixtureSignal(release.get(name), `release tab ${name} withdrawal`, 15_000);
    inactive = true;
    return route.fulfill({ status: 204 });
  });

  await withPage(async (tabA) => {
    await installSubscriptionRoute(tabA, 'A');
    const settingsA = await openNotificationSettings(tabA);
    const firstPut = tabA.waitForResponse((response) => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.startsWith(prefix) && response.status() === 503);
    await settingsA.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    assert.equal(await (await firstPut).finished(), null);
    const pending = await tabA.evaluate((key) => ({
      keys: Object.keys(localStorage).filter((entry) => entry.startsWith('timetag-web-push-pending:')),
      subscription: sessionStorage.getItem(key),
    }), fixtureKey);
    assert.equal(pending.keys.length, 1);
    assert.ok(pending.subscription, 'the first explicit Enable created a browser subscription');
    const [pendingKey] = pending.keys;
    const puts = () => calls.filter(({ method }) => method === 'PUT');
    assert.equal(puts().length, 1);
    const initial = puts()[0];
    assert.match(initial.path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
    assert.ok(initial.key);

    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5_000);
    const tabBErrors = [];
    tabB.on('pageerror', (error) => tabBErrors.push(error.message));
    tabB.on('console', (message) => { if (message.type() === 'error') tabBErrors.push(message.text()); });
    tabB.on('response', (response) => {
      if (response.status() >= 400 && new URL(response.url()).pathname !== '/favicon.ico') {
        tabBErrors.push(`${response.request().method()} ${response.url()} ${response.status()}`);
      }
    });
    tabB.on('requestfailed', (request) => tabBErrors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
    try {
      await tabB.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === target.origin) return route.fallback();
        tabBErrors.push(`off-origin request: ${url.href}`);
        return route.abort();
      });
      // localStorage is shared by Chromium. Seed only the mocked browser subscription.
      const seedUrl = `${target.origin}/__timetag_test_pending_push_tab`;
      await tabB.route(seedUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
      await tabB.goto(seedUrl);
      await tabB.evaluate(([key, value]) => sessionStorage.setItem(key, value), [fixtureKey, pending.subscription]);
      await tabB.addInitScript(installPushBrowserFixture);
      await installAccountAndPushRoutes(tabB);
      await installSubscriptionRoute(tabB, 'B');
      await tabB.goto(baseUrl, { waitUntil: 'networkidle' });
      const settingsB = await openNotificationSettings(tabB);

      await tabB.evaluate((key) => {
        window.addEventListener('storage', ({ key: changedKey, oldValue, newValue }) => {
          if (changedKey === key && oldValue !== null && newValue === null) {
            document.documentElement.dataset.observedPendingRemoval = 'true';
          }
        });
      }, pendingKey);
      const disable = (settings) => settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      await Promise.all([disable(settingsA).click(), disable(settingsB).click()]);
      const withdrawals = await Promise.all([...held].map(([name, signal]) => waitForFixtureSignal(signal, `tab ${name} withdrawal reached`)));
      for (const withdrawal of withdrawals) {
        assert.equal(withdrawal.path, initial.path);
        assert.equal(withdrawal.accountHeader, expectedAccount);
        assert.equal(withdrawal.pending, '1');
        assert.notEqual(withdrawal.key, initial.key);
      }
      assert.equal(await tabB.evaluate((key) => localStorage.getItem(key) !== null, pendingKey), true, 'pending identity still exists while both responses are held');
      const isWithdrawal = (response) => response.url() === `${target.origin}${initial.path}`
        && response.request().method() === 'DELETE' && response.status() === 204;
      const finishedA = tabA.waitForResponse(isWithdrawal);
      release.get('doneA')();
      assert.equal(await (await finishedA).finished(), null);
      await tabB.waitForFunction(() => document.documentElement.dataset.observedPendingRemoval === 'true');

      const finishedB = tabB.waitForResponse(isWithdrawal);
      release.get('doneB')();
      assert.equal(await (await finishedB).finished(), null);
      for (const [tab, settings] of [[tabA, settingsA], [tabB, settingsB]]) {
        await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
        await enable.waitFor();
        assert.equal(await enable.isEnabled(), true, 'withdrawal settles and a fresh user opt-in is available');
        assert.equal(await disable(settings).count(), 0);
        assert.equal(await settings.getByText('Web Push is enabled on this device.', { exact: true }).count(), 0);
        assert.deepEqual(await tab.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:'))), []);
        assert.equal(await tab.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null);
      }
      assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 2);
      assert.equal(puts().length, 1, 'neither tab automatically opts back in');
      assert.deepEqual(errors, [`PUT ${target.origin}${initial.path} 503`]);
      assert.deepEqual(tabBErrors, []);
    } finally {
      release.get('doneA')();
      release.get('doneB')();
      await tabB.close();
    }
  }, {
    allowHttpError: ({ responseLabel, url }) => {
      if (!/^PUT \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
      errors.push(`PUT ${url} 503`);
      return true;
    },
    expectedConsoleErrors: ['Failed to load resource: the server responded with a status of 503 (Service Unavailable)'],
  });
});

for (const scenario of ['pending storage failure', 'withdrawal response lost']) {
  test(`uncertain first Web Push opt-in: ${scenario}`, async () => {
    const calls = [];
    const errors = [];
    const receipts = new Map();
    let active = false;
    let transitions = 0;
    await withPage(async (page) => {
      await page.route('**/api/account/push/subscriptions/**', async (route) => {
        const request = route.request();
        const method = request.method();
        const path = new URL(request.url()).pathname;
        const accountHeader = await request.headerValue('X-TimeTag-Account');
        const key = await request.headerValue('Idempotency-Key');
        const pending = await request.headerValue('X-TimeTag-Pending-Create');
        calls.push({ method, path, accountHeader, key, pending });
        if (accountHeader !== encodeURIComponent(account.id)) return route.fulfill({ status: 401 });
        if (method === 'GET') return route.fulfill({ status: 200, json: { state: active ? 'active' : 'inactive', subscriptionVersion: active ? 1 : 2, expiresAt: active ? '2035-02-01T00:00:00.000Z' : null, quietUntil: null } });
        if (method === 'PUT') {
          active = true;
          return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
        }
        if (method === 'DELETE') {
          if (pending !== '1' || !key) return route.fulfill({ status: 400 });
          if (!receipts.has(key)) {
            receipts.set(key, path);
            active = false;
            transitions += 1;
            if (scenario === 'withdrawal response lost') return route.fulfill({ status: 503, json: { error: 'push-unavailable' } });
          } else if (receipts.get(key) !== path) return route.fulfill({ status: 409 });
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ status: 405 });
      });
      let settings = await openNotificationSettings(page);
      const putFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'PUT' && new URL(request.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      const putFailed = page.waitForResponse((response) => response.request().method() === 'PUT' && response.status() === 503 && new URL(response.url()).pathname.startsWith('/api/account/push/subscriptions/'));
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
      await Promise.all([putFinished, putFailed]);
      const puts = calls.filter((entry) => entry.method === 'PUT');
      assert.equal(puts.length, 1);
      assert.match(puts[0].path, /^\/api\/account\/push\/subscriptions\/[0-9a-f-]{36}$/i);
      assert.ok(puts[0].key);
      assert.equal(active, true, 'first PUT committed despite the 503');
      const pendingKeys = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('timetag-web-push-pending:')));
      assert.equal(pendingKeys.length, 1, 'initial uncertain operation was persisted before fault injection');
      await page.reload({ waitUntil: 'networkidle' });
      settings = await openNotificationSettings(page);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForLoadState('networkidle');
      assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 1, 'reload and focus cannot opt in again');
      const disable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
      await disable.waitFor();
      if (scenario === 'pending storage failure') {
        await page.evaluate((pendingKey) => {
          const setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (this === localStorage && key === pendingKey) throw new DOMException('fixture pending storage failure', 'QuotaExceededError');
            return setItem.call(this, key, value);
          };
        }, pendingKeys[0]);
      }
      const firstStatus = scenario === 'withdrawal response lost' ? 503 : 204;
      const deleteFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE' && new URL(request.url()).pathname === puts[0].path);
      const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === puts[0].path && response.status() === firstStatus);
      await disable.click();
      await Promise.all([deleteFinished, deleted]);
      assert.ok(await page.evaluate(() => window.__timetagPushBrowserFixture.unsubscriptions()) > 0, 'explicit withdrawal attempts browser unsubscribe');
      if (scenario === 'withdrawal response lost') {
        await page.reload({ waitUntil: 'networkidle' });
        settings = await openNotificationSettings(page);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForLoadState('networkidle');
        assert.equal(calls.filter((entry) => entry.method === 'PUT').length, 1, 'uncertain withdrawal never automatically opts in');
        const retryDisable = settings.getByRole('button', { name: 'Disable Web Push', exact: true });
        await retryDisable.waitFor();
        const retryFinished = page.waitForEvent('requestfinished', (request) => request.method() === 'DELETE' && new URL(request.url()).pathname === puts[0].path);
        const retryResponse = page.waitForResponse((response) => response.request().method() === 'DELETE' && new URL(response.url()).pathname === puts[0].path && response.status() === 204);
        await retryDisable.click();
        await Promise.all([retryFinished, retryResponse]);
      }
      await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).waitFor();
      const deletes = calls.filter((entry) => entry.method === 'DELETE');
      assert.equal(deletes.length, scenario === 'withdrawal response lost' ? 2 : 1);
      assert.ok(deletes[0].key);
      assert.notEqual(deletes[0].key, puts[0].key, 'withdrawal is a distinct operation');
      assert.ok(deletes.every((entry) => entry.path === puts[0].path && entry.pending === '1' && entry.key === deletes[0].key), 'withdrawal retries retain installation, pending fence and key');
      assert.ok(calls.every((entry) => entry.path === puts[0].path && entry.accountHeader === encodeURIComponent(account.id)));
      assert.equal(transitions, 1, 'idempotent withdrawal causes exactly one server transition');
      assert.equal(active, false);
      assert.equal(await page.evaluate((pendingKey) => localStorage.getItem(pendingKey), pendingKeys[0]), null, 'withdrawn pending identity is cleared');
      assert.equal(await page.evaluate(() => localStorage.getItem('timetag-web-push-installation')), null, 'withdrawn installation identity is cleared');
      assert.deepEqual(errors, scenario === 'withdrawal response lost' ? [`PUT ${target.origin}${puts[0].path} 503`, `DELETE ${target.origin}${puts[0].path} 503`] : [`PUT ${target.origin}${puts[0].path} 503`]);
    }, {
      allowHttpError: ({ responseLabel, url }) => {
        if (!/^(PUT|DELETE) \/api\/account\/push\/subscriptions\/[0-9a-f-]{36} 503$/i.test(responseLabel)) return false;
        errors.push(`${responseLabel.split(' ')[0]} ${url} 503`); return true;
      },
      expectedConsoleErrors: Array(scenario === 'withdrawal response lost' ? 2 : 1).fill('Failed to load resource: the server responded with a status of 503 (Service Unavailable)'),
    });
  });
}
