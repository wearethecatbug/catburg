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

function installPushBrowserFixture({ permission = 'default', requestResult = 'granted', supported = true, priorAccountSubscription = false, priorFingerprint = null, unsubscribeSucceeds = true } = {}) {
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
  let currentPermission = permission;
  let permissionRequests = 0;
  let registrations = 0;
  let subscriptions = 0;
  let unsubscriptions = 0;
  let unsubscribeAllowed = unsubscribeSucceeds;
  const systemNotifications = [];
  let currentSubscription = null;
  function NotificationFixture(title, options) {
    systemNotifications.push({ title, ...options });
  }
  const makeSubscription = (value, unsubscribe = () => true) => ({
    ...value,
    options: { applicationServerKey: fixtureApplicationServerKey },
    async unsubscribe() {
      unsubscriptions += 1;
      return unsubscribe();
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
    setUnsubscribeAllowed: (value) => { unsubscribeAllowed = Boolean(value); },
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
  const requestFailures = [];
  const unexpectedResponses = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !options.allowConsoleError?.(message.text())) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    requestFailures.push(`${request.method()} ${new URL(request.url()).pathname}: ${failure?.errorText ?? 'unknown failure'}`);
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
    assert.deepEqual(unexpectedResponses, [], `unexpected HTTP responses: ${unexpectedResponses.join('\n')}`);
    assert.deepEqual(expectedHttpErrors.map(({ responseLabel }) => responseLabel), options.expectedErrors ?? [], 'expected HTTP failures must occur exactly once each');
    assert.deepEqual(expectedHttpErrors.map(({ url }) => url), options.expectedErrorUrls ?? [], 'expected HTTP failures must target only their declared URLs');
    assert.deepEqual(requests, [], `no request may leave the disposable test origin: ${requests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function installAccountAndPushRoutes(page, { signedIn = true, configStatus = 200, initialState = 'missing', captures = [], reminderCommandResponse, focusStatus = 200, subscriptionStatus = 200 } = {}) {
  await page.route('**/api/account/current', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ account: signedIn ? account : null }),
  }));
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
    const status = typeof subscriptionStatus === 'function' ? subscriptionStatus(request) : subscriptionStatus;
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
  await page.route('**/api/account/push/reminders/commands', async (route) => {
    const request = route.request();
    const command = request.postDataJSON?.() ?? null;
    captures.push({ method: request.method(), path: new URL(request.url()).pathname, body: command, idempotencyKey: await request.headerValue('Idempotency-Key'), accountHeader: await request.headerValue('X-TimeTag-Account') });
    if (request.method() !== 'POST' || !command?.installationId || !command?.reminderId || !command?.schedule) {
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-command' }) });
      return;
    }
    const response = reminderCommandResponse?.(command) ?? {
      kind: 'success',
      reminder: {
        id: command.reminderId,
        ...(command.taskId === undefined ? {} : { taskId: command.taskId }),
        kind: 'scheduled',
        enabled: true,
        deleted: false,
        schedule: command.schedule,
        remote: {
          state: 'active',
          scheduleId: 'browser-test-schedule',
          version: 1,
          occurrenceId: `browser-test-schedule:${command.schedule.nextOccurrenceAt}`,
          ...(command.intentSequence === undefined ? {} : { intentSequence: command.intentSequence }),
          issuedAt: new Date().toISOString(),
        },
      },
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(response),
    });
  });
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
    await settings.getByText('Notifications are blocked in this browser.').waitFor();
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.permissionRequests()), 1);
    assert.match(
      await page.locator('#timetag-system-notification-permission').innerText(),
      /System permission: blocked\./,
      'the System permission status reflects the denied explicit Web Push request without a window focus event',
    );
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.registrations()), 0, 'denied permission never registers or subscribes');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0);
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
    await page.waitForFunction((expectedTitle) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      return Boolean(raw && JSON.parse(raw)?.reminders?.some((reminder) => reminder.title === expectedTitle && reminder.remote?.state === 'active'));
    }, title);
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
    const reminder = await page.waitForFunction(([expectedTitle, lowerBound]) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      const value = raw && JSON.parse(raw)?.reminders?.find((candidate) => candidate.title === expectedTitle);
      const snoozedAt = Date.parse(value?.snoozedUntil ?? '');
      return value?.remote?.state === 'active'
        && value.remote.pendingOperation === undefined
        && value.remote.version === 1
        && Number.isFinite(snoozedAt)
        && snoozedAt >= lowerBound + 10 * 60_000
        && snoozedAt <= Date.now() + 10 * 60_000
        && value.snoozeConsumedOccurrenceId === undefined
        ? value
        : false;
    }, [title, startedAt]);
    const stored = await reminder.jsonValue();
    assert.equal(stored.remote.version, 1, 'a device-only snooze does not increment the remote schedule version');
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
