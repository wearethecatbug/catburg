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

function installPushBrowserFixture({ permission = 'default', requestResult = 'granted', supported = true, priorAccountSubscription = false, priorFingerprint = null, unsubscribeSucceeds = true, cleanupStorageFails = false } = {}) {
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
        subscriptions += 1;
        currentSubscription = makeSubscription({
          endpoint: 'https://push.invalid/subscription/device-0001',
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

async function installAccountAndPushRoutes(page, { signedIn = true, currentStatus = 200, configStatus = 200, initialState = 'missing', captures = [], syncCaptures, reminderCommandResponse, fallbackResponse, focusStatus = 200, subscriptionStatus = 200, syncStatus = 200, syncServer = createSyncServer() } = {}) {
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
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    const status = typeof subscriptionStatus === 'function' ? await subscriptionStatus(request) : subscriptionStatus;
    if (request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: initialState, subscriptionVersion: 7, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null }) });
    } else if (request.method() === 'PUT') {
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status === 200 ? { state: 'active', subscriptionVersion: 8, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null } : { error: 'push-unavailable' }) });
    } else if (request.method() === 'DELETE') {
      await route.fulfill(status === 204 ? { status: 204 } : { status, contentType: 'application/json', body: JSON.stringify({ error: 'push-unavailable' }) });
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
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (request.method() !== 'POST' || !body?.installationId || !body?.reminderId || typeof body?.occurredAt !== 'string') {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-fallback' }) });
      return;
    }
    const result = (await fallbackResponse?.(body)) ?? { state: 'remote' };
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
    const response = (await reminderCommandResponse?.(command)) ?? {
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
      body: JSON.stringify(body),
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
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const linked = await page.waitForFunction(([expectedTask, expectedReminder, accountId]) => {
      const snapshot = JSON.parse(localStorage.getItem(`timetag-sync-v1:${accountId}`) ?? '{}').snapshot;
      const task = snapshot?.tasks?.find((candidate) => candidate.title === expectedTask);
      const reminder = snapshot?.reminders?.find((candidate) => candidate.title === expectedReminder);
      return task && reminder?.taskId === task.id && reminder.remote?.state === 'active' ? { task, reminder } : false;
    }, [taskTitle, reminderTitle, account.id]);
    const saved = await linked.jsonValue();
    savedReminderId = saved.reminder.id;
    const known = await page.evaluate((reminderId) => {
      const ledger = JSON.parse(localStorage.getItem('timetag-push-synced-reminders') ?? 'null');
      return ledger?.reminders?.find((entry) => entry.id === reminderId) ?? null;
    }, saved.reminder.id);
    assert.ok(known?.active && known.scheduleId && Number.isInteger(known.version), 'the opted-in account installation has a confirmed linked schedule before the projection gap');
    confirmedLedger = known;
    confirmedVersion = known.version;

    await page.evaluate(([accountId, localTask, localReminder, knownReminder, unimportedGuestTaskId, unimportedGuestReminderId, pendingOperation]) => {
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
      localStorage.removeItem(`timetag-sync-v1:${accountId}`);
    }, [account.id, saved.task, saved.reminder, known, guestTaskId, guestReminderId, operation]);

    syncServer.remoteChanges.clear();
    assert.equal(syncServer.remoteChanges.size, 0, 'the first authoritative account pull is deliberately empty');
    syncStatus = 503;
    const unavailableCompletion = page.waitForResponse((response) => response.url().endsWith('/api/account/push/reminders/commands')
      && response.request().postDataJSON()?.operation === operation
      && response.request().postDataJSON()?.reminderId === saved.reminder.id
      && response.status() === 503);
    await page.reload({ waitUntil: 'networkidle' });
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

test('a confirmed remote delivery failure releases one timely local system alert after one pending check', async () => {
  const captures = [];
  let fallbackCalls = 0;
  const title = 'Fallback after remote delivery failure';
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    await settings.getByRole('button', { name: 'Enable Web Push', exact: true }).click();
    await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).waitFor();
    await settings.getByRole('checkbox', { name: 'Reminder due: System notification', exact: true }).check();
    await page.keyboard.press('Escape');
    const reminder = await createConfirmedRemoteReminder(page, { title, time: '09:01' });
    const firstFallback = page.waitForRequest((request) => request.url().endsWith('/api/account/push/reminders/fallback') && request.method() === 'POST');
    await page.clock.fastForward(60_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 0);
    await firstFallback;
    await page.clock.fastForward(10_000);
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.systemNotifications().length === 1);
    const fallback = captures.filter((entry) => entry.path === '/api/account/push/reminders/fallback');
    assert.equal(fallback.length, 2, 'one pending fallback check is followed by one decisive local eligibility check');
    assert.deepEqual(fallback.map((entry) => entry.accountHeader), [encodeURIComponent(account.id), encodeURIComponent(account.id)], 'fallback calls remain bound to the initiating account');
    assert.deepEqual(fallback.map((entry) => Object.keys(entry.body).sort()), [['installationId', 'occurredAt', 'reminderId'], ['installationId', 'occurredAt', 'reminderId']], 'fallback never uploads reminder text or unrelated state');
    assert.equal(fallback[0].body.reminderId, reminder.id, 'fallback identifies the due reminder');
    assert.equal(fallback[0].body.occurredAt, '2035-01-01T09:01:00.000Z', 'fallback uses the canonical scheduled instant');
    const notifications = await page.evaluate(() => window.__timetagPushBrowserFixture.systemNotifications());
    assert.equal(notifications.length, 1, 'fallback still respects the local system-channel receipt');
    assert.equal(notifications[0].body, `Reminder: ${title}`, 'fallback uses the normal local notification copy');
  }, {
    captures,
    clockTime: '2035-01-01T09:00:00.000Z',
    timezoneId: 'UTC',
    fallbackResponse() {
      fallbackCalls += 1;
      return { state: fallbackCalls === 1 ? 'pending' : 'local' };
    },
  });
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
