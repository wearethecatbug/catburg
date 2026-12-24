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

function installPushBrowserFixture({ permission = 'default', requestResult = 'granted', supported = true, priorAccountSubscription = false, priorFingerprint = null } = {}) {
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
  let currentSubscription = null;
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
          currentSubscription = null;
          return true;
        });
        return currentSubscription;
      },
    },
    active: { state: 'activated', scriptURL: `${location.origin}/timetag-push-sw.js` },
  };
  if (supported) {
    function NotificationFixture() {}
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
  };
}

async function withPage(run, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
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
    if (message.type() === 'error') consoleErrors.push(message.text());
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
      if (options.expectedErrors?.includes(responseLabel)) expectedHttpErrors.push({ responseLabel, url: url.href });
      else unexpectedResponses.push(responseLabel);
    }
  });
  try {
    await page.addInitScript(installPushBrowserFixture, options.browser ?? {});
    await installAccountAndPushRoutes(page, options);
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

async function installAccountAndPushRoutes(page, { signedIn = true, configStatus = 200, initialState = 'missing', captures = [] } = {}) {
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
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, idempotencyKey: await request.headerValue('Idempotency-Key') });
    if (request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: initialState, subscriptionVersion: 7, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null }) });
    } else if (request.method() === 'PUT') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'active', subscriptionVersion: 8, expiresAt: '2035-02-01T00:00:00.000Z', quietUntil: null }) });
    } else if (request.method() === 'DELETE') {
      await route.fulfill({ status: 204 });
    } else {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
    }
  });
  await page.route('**/api/account/push/focus/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    captures.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null, idempotencyKey: await request.headerValue('Idempotency-Key') });
    if (request.method() !== 'PUT') {
      await route.fulfill({ status: 405, contentType: 'application/json', body: JSON.stringify({ error: 'method-not-allowed' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ quietUntil: null }) });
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
    assert.deepEqual(put.body, { consent: true, subscription }, 'the confirmation contains consent and exactly the browser subscription JSON');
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
  }, { captures });
});

test('Web Push never adopts a previous account subscription when its failed unsubscribe remains in the browser', async () => {
  const captures = [];
  await withPage(async (page) => {
    const settings = await openNotificationSettings(page);
    const enable = settings.getByRole('button', { name: 'Enable Web Push', exact: true });
    await enable.waitFor();
    const enableBounds = await enable.boundingBox();
    assert.ok(enableBounds && enableBounds.height >= 44, 'Enable Web Push remains a 44px minimum touch target');
    await enable.click();
    await page.waitForFunction(() => window.__timetagPushBrowserFixture.unsubscriptions() === 1);
    const failedStatus = settings.getByRole('status').filter({ hasText: 'Web Push could not be enabled. Try again.' });
    await failedStatus.waitFor();
    assert.equal(await failedStatus.innerText(), 'Web Push could not be enabled. Try again.', 'a failed old-subscription release is visible');
    const retry = settings.getByRole('button', { name: 'Retry Web Push', exact: true });
    await retry.waitFor({ state: 'visible' });
    assert.equal(await retry.isDisabled(), false, 'failed cleanup leaves an enabled retry action');
    assert.equal(await page.evaluate(() => window.__timetagPushBrowserFixture.subscriptions()), 0, 'a prior account subscription is never reused for the current account');
    assert.equal(await settings.getByRole('button', { name: 'Disable Web Push', exact: true }).count(), 0, 'a failed old-subscription unsubscribe never reports this account as active');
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
