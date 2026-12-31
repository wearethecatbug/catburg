const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { chromium } = require('playwright');
const { createAuthService } = require('../../backend/auth/service.cjs');
const { handleAccountRequest, closeCachedAuthService } = require('../../backend/auth/http.cjs');
const { handleSyncRequest } = require('../../backend/sync/http.cjs');
const { createSyncPostgresFixture } = require('../../backend/sync/tests/postgres-fixture.cjs');

// This suite intentionally receives only a disposable URL and directories. It
// never starts TimeTag, targets the protected :3003 listener, or prints a test
// account password, email address, verification token, or mailbox content.
const baseUrl = process.env.TIMETAG_E2E_URL;
const authDataDir = process.env.TIMETAG_AUTH_DATA_DIR;

if (!baseUrl || !authDataDir) {
  throw new Error('TIMETAG_E2E_URL and TIMETAG_AUTH_DATA_DIR must name disposable test resources.');
}
let isolatedOrigin;
try {
  isolatedOrigin = new URL(baseUrl);
} catch {
  throw new Error('TIMETAG_E2E_URL must be an isolated loopback origin.');
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(isolatedOrigin.hostname) || isolatedOrigin.port === '3003' || isolatedOrigin.username || isolatedOrigin.password || isolatedOrigin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be a credential-free isolated loopback root and must not target port 3003.');
}

const runId = crypto.randomBytes(12).toString('hex');
const account = {
  email: `browser-${runId}@example.test`,
  password: crypto.randomBytes(24).toString('base64url'),
};
const trustedLocalMailbox = createAuthService({ origin: isolatedOrigin.origin, dataDir: authDataDir });
test.after(async () => {
  try {
    if (process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS === '1') await closeCachedAuthService();
  } finally {
    trustedLocalMailbox.close?.();
  }
});

function apiUrl(pathname) {
  return new URL(pathname, baseUrl).href;
}

function requestLabel(request) {
  const url = new URL(request.url());
  return `${request.method()} ${url.pathname}`;
}

function safeResponseLabel(response) {
  const url = new URL(response.url());
  return `${response.status()} ${url.pathname}`;
}

function responseKey(response) {
  const request = response.request();
  return `${request.method()} ${new URL(response.url()).pathname} ${response.status()}`;
}

async function installOptInInProcessAccountApi(context, syncService) {
  if (process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS !== '1') return false;
  // This route keeps browser assertions on the public HTTP handler while the
  // test-owned disposable auth directory remains outside the user service.
  process.env.TIMETAG_AUTH_PROVIDER = 'local';
  process.env.TIMETAG_AUTH_ORIGIN = isolatedOrigin.origin;
  process.env.TIMETAG_AUTH_DATA_DIR = authDataDir;
  await closeCachedAuthService();

  await context.route('**/api/account/**', async (route) => {
    const request = route.request();
    const requestUrl = new URL(request.url());
    if (requestUrl.origin !== isolatedOrigin.origin) return route.continue();
    const headers = new Headers(await request.allHeaders());
    if (!headers.has('host')) headers.set('host', requestUrl.host);
    const body = request.postDataBuffer();
    const handlerRequest = new Request(request.url(), {
      method: request.method(),
      headers,
      body: body?.byteLength ? body : undefined,
      duplex: body?.byteLength ? 'half' : undefined,
    });
    const response = syncService && handlerRequest.method === 'POST' && handlerRequest.url === apiUrl('/api/account/sync')
      ? await handleSyncRequest(handlerRequest, { service: syncService })
      : await handleAccountRequest(handlerRequest);
    const responseHeaders = Object.fromEntries(response.headers.entries());
    await route.fulfill({ status: response.status, headers: responseHeaders, body: Buffer.from(await response.arrayBuffer()) });
  });
  return true;
}

async function withPage(run, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: options.locale ?? 'en-US' });
  if (options.language) await context.addInitScript((language) => localStorage.setItem('timetag-language', language), options.language);
  if (process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS === '1') await installOptInInProcessAccountApi(context, options.syncService);
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const errorResponses = [];
  const expectedResponses = new Map(options.expectedResponses ?? []);
  const seenExpectedResponses = new Map();
  const expectedConsoleErrors = new Map(options.expectedConsoleErrors ?? []);
  const seenExpectedConsoleErrors = new Map();
  let faviconResponseCount = 0;
  let faviconConsoleCount = 0;
  const expectedFailedRequests = new Map(options.expectedFailedRequests ?? []);
  const seenExpectedFailedRequests = new Map();

  const observedPages = new WeakSet();
  const observePage = (candidate) => {
    if (observedPages.has(candidate)) return;
    observedPages.add(candidate);
    candidate.on('pageerror', (error) => pageErrors.push(error.message));
    candidate.on('console', (message) => {
      const location = message.location();
      const isFavicon404 = message.type() === 'error'
        && location.url
        && new URL(location.url).pathname === '/favicon.ico'
        && message.text().includes('404');
      if (isFavicon404) {
        faviconConsoleCount += 1;
      } else if (message.type() === 'error') {
        const status = message.text().match(/status of (\d{3})/u)?.[1];
        const key = location.url && status ? `${new URL(location.url).pathname} ${status}` : null;
        if (key && expectedConsoleErrors.has(key)) seenExpectedConsoleErrors.set(key, (seenExpectedConsoleErrors.get(key) ?? 0) + 1);
        else consoleErrors.push(message.text());
      }
    });
    candidate.on('requestfailed', (request) => {
      const key = requestLabel(request);
      if (expectedFailedRequests.has(key)) seenExpectedFailedRequests.set(key, (seenExpectedFailedRequests.get(key) ?? 0) + 1);
      else failedRequests.push(`${key} (${request.failure()?.errorText ?? 'unknown browser transport failure'})`);
    });
    candidate.on('response', (response) => {
      if (response.status() >= 400) {
        const key = responseKey(response);
        if (key === 'GET /favicon.ico 404') faviconResponseCount += 1;
        if (expectedResponses.has(key)) seenExpectedResponses.set(key, (seenExpectedResponses.get(key) ?? 0) + 1);
        else if (key !== 'GET /favicon.ico 404') errorResponses.push(safeResponseLabel(response));
      }
    });
  };
  observePage(page);
  context.on('page', observePage);

  try {
    await run({ page, context });
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(errorResponses, [], `unexpected HTTP responses: ${errorResponses.join('\n')}`);
    assert.deepEqual(seenExpectedResponses, expectedResponses, 'expected HTTP failure diagnostics have exact method, path, status, and count');
    assert.deepEqual(seenExpectedFailedRequests, expectedFailedRequests, 'expected failed-request diagnostics have exact method, path, and count');
    assert.deepEqual(seenExpectedConsoleErrors, expectedConsoleErrors, 'expected console failure diagnostics have exact path, status, and count');
    assert.ok(faviconResponseCount <= 1 && faviconConsoleCount <= 1, 'only the exact favicon 404 diagnostic may be absent or occur once');
  } finally {
    await context.close();
    await browser.close();
  }
}

function verificationMessage() {
  const message = trustedLocalMailbox.readLocalOutbox()
    .find((candidate) => candidate.recipientEmail === account.email);
  if (message?.verificationUrl) return message;
  throw new Error('Disposable mailbox did not contain a verification link for the test account.');
}

async function waitForHeaderHydration(page) {
  await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
}

const lateCurrentHeader = 'x-timetag-test-late-current';

async function installStaleProfileRenderSignal(page, staleText) {
  const signalKey = '__timetagStaleProfileSignal';
  await page.evaluate(({ key, header, text }) => {
    const signal = { delivered: [], renderSettled: [], staleTextRendered: false };
    window[key] = signal;
    const fetch = window.fetch;
    const observeRender = () => { signal.staleTextRendered ||= document.body.textContent.includes(text); };
    window.fetch = function (...args) {
      const pending = fetch.apply(this, args);
      // Observe delivery without replacing the app's promise or reading its response body.
      pending.then((response) => {
        const id = response.headers.get(header);
        if (id === null) return;
        signal.delivered.push(id);
        const observer = new MutationObserver(observeRender);
        observer.observe(document.body, { childList: true, characterData: true, subtree: true });
        requestAnimationFrame(() => {
          observeRender();
          requestAnimationFrame(() => {
            observeRender();
            observer.disconnect();
            signal.renderSettled.push(id);
          });
        });
      }, () => {});
      return pending;
    };
  }, { key: signalKey, header: lateCurrentHeader, text: staleText });
  return signalKey;
}

async function waitForStaleProfileRenderSettlement(page, signalKey, expected) {
  await page.waitForFunction(({ key, count }) => window[key]?.renderSettled.length >= count, { key: signalKey, count: expected });
  return page.evaluate((key) => window[key], signalKey);
}

async function openProfileInSettings(page) {
  await waitForHeaderHydration(page);
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  const dialog = page.locator('#timetag-settings-panel');
  // Navigation reaches the server-rendered control before client handlers can
  // be attached. Retry only while the dialog remains closed so this helper
  // observes the user action rather than treating an unhydrated click as one.
  for (let attempt = 0; attempt < 3 && !await dialog.isVisible(); attempt += 1) {
    await settings.click();
    await dialog.waitFor({ state: 'visible', timeout: 1000 }).catch(() => undefined);
  }
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  await dialog.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Profile', exact: true }).click();
  await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: 'Profile' }).waitFor());
  const tabs = dialog.getByRole('tablist', { name: 'Profile', exact: true });
  await assert.doesNotReject(tabs.getByRole('tab', { name: 'Account', exact: true }).waitFor());
  await assert.doesNotReject(tabs.getByRole('tab', { name: 'Security', exact: true }).waitFor());
  await tabs.getByRole('tab', { name: 'Account', exact: true }).click();
  return dialog;
}

async function openAccount(page) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  return openProfileInSettings(page);
}

async function openAccountModal(page) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitForHeaderHydration(page);
  const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
  await assert.doesNotReject(launcher.waitFor());
  await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
  await launcher.click();
  const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  assert.equal(await page.getByRole('menu', { name: 'Account', exact: true }).count(), 0, 'desktop guest activation opens the account dialog without a guest menu');
  return { dialog, launcher };
}

async function closeProfileSettings(page) {
  const settings = page.locator('#timetag-settings-panel');
  const allSections = settings.getByRole('button', { name: /^(All sections|Все разделы)$/ });
  if (await allSections.isVisible()) await allSections.click();
  await settings.getByRole('button', { name: /^(Back to tasks|Вернуться к задачам)$/ }).click();
  await settings.waitFor({ state: 'hidden' });
}

async function openReadyProfileFromHeader(page) {
  const launcher = page.getByRole('button', { name: 'Profile', exact: true });
  await assert.doesNotReject(launcher.waitFor());
  await launcher.click();
  const menu = page.getByRole('menu', { name: 'Account', exact: true });
  await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
  await menu.getByRole('menuitem', { name: /Edit profile/ }).click();
  const dialog = page.locator('#timetag-settings-panel');
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: 'Profile' }).waitFor());
  return dialog;
}

test('desktop guest profile activation opens the account dialog directly with focus return and keyboard registration', async () => {
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account: null }),
    }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);

    const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
    await launcher.hover();
    assert.equal(await page.getByRole('menu', { name: 'Account', exact: true }).count(), 0, 'passive desktop hover never opens a guest menu or dialog');
    await launcher.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
    await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
    const email = dialog.getByLabel('Email', { exact: true });
    assert.equal(await email.evaluate((element) => document.activeElement === element), true, 'explicit keyboard activation focuses the email field');
    assert.equal(await dialog.getByRole('tab', { name: 'Sign in', exact: true }).getAttribute('aria-selected'), 'true', 'direct desktop activation starts in sign in');
    await dialog.getByRole('tab', { name: 'Sign in', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await dialog.getByRole('tab', { name: 'Sign up', exact: true }).getAttribute('aria-selected'), 'true', 'the selected sign-in tab reaches registration by keyboard arrow');
    await assert.doesNotReject(dialog.getByLabel('Name', { exact: true }).waitFor());
    await page.keyboard.press('Escape');
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    const launcherHandle = await launcher.elementHandle();
    assert.ok(launcherHandle, 'the direct guest launcher has a stable focus target after Escape');
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, launcherHandle, { timeout: 1_000 }), 'Escape returns focus to the direct guest launcher');
    await launcher.press('Space');
    await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
    await dialog.getByRole('button', { name: 'Close account dialog', exact: true }).click();
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, launcherHandle, { timeout: 1_000 }), 'closing the account dialog returns focus to the direct guest launcher');
  });
});

test('compact guest Account retains full-width signed-out and preferences rows through the language Back path', async () => {
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account: null }),
    }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
    for (const width of [320, 420, 480]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
      await launcher.click();
      const menu = page.getByRole('menu', { name: 'Account', exact: true });
      await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
      const contentWidth = await menu.evaluate((element) => {
        const style = getComputedStyle(element);
        return element.clientWidth - Number.parseFloat(style.paddingInlineStart) - Number.parseFloat(style.paddingInlineEnd);
      });
      const rows = ['Sign in', 'Sign up', 'Settings', 'Sounds'].map((name) => menu.getByRole('menuitem', { name, exact: true }));
      const language = menu.getByRole('menuitem', { name: /Language.*English/, exact: true });
      const boxes = [];
      for (const row of [...rows, language]) {
        await assert.doesNotReject(row.waitFor({ state: 'visible' }));
        boxes.push(await row.boundingBox());
      }
      assert.equal(boxes.every((box) => box && box.height >= 44 && Math.abs(box.width - contentWidth) <= 2), true, `guest rows fill the available compact content width at ${width}px`);
      assert.equal(boxes.every((box, index) => index === 0 || box.y > boxes[index - 1].y), true, `guest rows remain visually ordered at ${width}px`);
      const icons = await Promise.all([...rows, language].map((row) => row.locator('svg').first().evaluate((icon) => icon.outerHTML)));
      assert.equal(new Set(icons).size, 5, `guest rows retain distinct visible icons at ${width}px`);
      assert.equal(boxes[2].y > boxes[1].y + boxes[1].height, true, `a positive visual gap separates compact guest actions at ${width}px`);
      assert.equal(await menu.evaluate((element, boundary) => {
        const hasVisibleColor = (color) => color !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(color);
        return [...element.querySelectorAll('*')].some((child) => {
          const rect = child.getBoundingClientRect();
          const style = getComputedStyle(child);
          const topBorder = Number.parseFloat(style.borderTopWidth) > 0 && hasVisibleColor(style.borderTopColor) && rect.top >= boundary.signUpBottom && rect.top <= boundary.settingsTop;
          const bottomBorder = Number.parseFloat(style.borderBottomWidth) > 0 && hasVisibleColor(style.borderBottomColor) && rect.bottom >= boundary.signUpBottom && rect.bottom <= boundary.settingsTop;
          return topBorder || bottomBorder;
        });
      }, { signUpBottom: boxes[1].y + boxes[1].height, settingsTop: boxes[2].y }), true, `a rendered horizontal border separates compact guest actions at ${width}px`);
      await language.click();
      await assert.doesNotReject(menu.getByRole('menuitemradio', { name: 'English', exact: true }).waitFor());
      await assert.doesNotReject(menu.getByRole('menuitemradio', { name: 'Русский', exact: true }).waitFor());
      const back = menu.getByRole('menuitem', { name: 'Back', exact: true });
      await back.click();
      const returnedLanguage = menu.getByRole('menuitem', { name: /Language.*English/, exact: true });
      await assert.doesNotReject(returnedLanguage.waitFor({ state: 'visible' }));
      const returnedLanguageHandle = await returnedLanguage.elementHandle();
      assert.ok(returnedLanguageHandle, 'Language has a fresh focus target after returning from its submenu');
      await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, returnedLanguageHandle, { timeout: 1_000 }), 'Back returns focus to Language');
      await page.keyboard.press('Escape');
    }
    await launcher.click();
    const signUp = page.getByRole('menu', { name: 'Account', exact: true }).getByRole('menuitem', { name: 'Sign up', exact: true });
    await signUp.focus();
    const launcherHandle = await launcher.elementHandle();
    assert.ok(launcherHandle, 'the guest launcher has a stable focus target before the desktop breakpoint');
    await page.setViewportSize({ width: 481, height: 800 });
    await assert.doesNotReject(page.getByRole('menu', { name: 'Account', exact: true }).waitFor({ state: 'hidden' }));
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, launcherHandle, { timeout: 1_000 }), 'crossing to desktop returns focus to the guest launcher');
    assert.equal(await page.getByRole('dialog', { name: 'TimeTag account', exact: true }).count(), 0, 'resizing a compact guest menu never opens the dialog');
  });
});

test('session transitions clear stale Account surfaces without passive guest dialog reopening', async () => {
  const ready = { id: 'transition-ready', name: 'Fresh ready account', email: 'ready@example.test', emailVerified: true };
  await withPage(async ({ page }) => {
    let response = { account: ready };
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const readyLauncher = page.getByRole('button', { name: 'Profile', exact: true });
    await readyLauncher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    response = { account: null };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const guestLauncher = page.getByRole('button', { name: 'Open profile', exact: true });
    await assert.doesNotReject(guestLauncher.waitFor());
    await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
    await guestLauncher.hover();
    assert.equal(await page.getByRole('dialog', { name: 'TimeTag account', exact: true }).count(), 0, 'a passive guest hover after ready-to-guest never opens the credential dialog');

    await guestLauncher.click();
    const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
    await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
    await dialog.getByLabel('Email', { exact: true }).fill('stale@example.test');
    response = { account: ready };
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    await assert.doesNotReject(page.getByRole('button', { name: 'Profile', exact: true }).waitFor());
    assert.equal(await page.getByLabel('Email', { exact: true }).count(), 0, 'guest credentials do not survive a fresh ready session');
  });
});

test('compact unavailable Account retries one current read at a time and returns focus to the fresh guest action', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let recover = false;
    await page.route('**/api/account/current', (route) => {
      currentCalls += 1;
      return route.fulfill(recover
        ? { status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }
        : { status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'auth-unavailable' }) });
    });

    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
    await waitForHeaderHydration(page);
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
    await launcher.press('ArrowDown');
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    const retry = menu.getByRole('menuitem', { name: 'Try again', exact: true });
    await assert.doesNotReject(retry.waitFor());
    assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'an unavailable Account retry stays in the compact menu');

    const beforeFailedRetry = currentCalls;
    const failedRetry = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/account/current' && response.status() === 503);
    await retry.click();
    await failedRetry;
    assert.equal(currentCalls, beforeFailedRetry + 1, 'one unavailable retry makes exactly one additional current request');
    assert.equal(await retry.evaluate((element) => document.activeElement === element), true, 'a failed retry restores focus to Try again');

    recover = true;
    const signedOut = page.waitForResponse(async (response) => {
      if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== '/api/account/current' || response.status() !== 200) return false;
      return (await response.json().catch(() => null))?.account === null;
    });
    await retry.click();
    await signedOut;
    const signIn = menu.getByRole('menuitem', { name: 'Sign in', exact: true });
    await assert.doesNotReject(signIn.waitFor());
    const signInHandle = await signIn.elementHandle();
    assert.ok(signInHandle, 'the recovered guest action has a stable target');
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, signInHandle, { timeout: 1_000 }));
    assert.equal(currentCalls, beforeFailedRetry + 2, 'the successful retry adds one current request after the failed retry');
  }, {
    expectedResponses: [['GET /api/account/current 503', 3]],
    expectedConsoleErrors: [['/api/account/current 503', 3]],
  });
});

test('desktop loading Account keyboard intent focuses the fresh action and keeps delayed guest sign-in deliberate', async () => {
  const ready = { id: 'loading-ready', name: 'Loaded account', email: 'loaded@example.test', emailVerified: true };
  for (const scenario of [
    { key: 'Enter', response: { account: ready }, action: 'Edit profile' },
    { key: 'Space', response: { error: 'auth-unavailable' }, status: 503, action: 'Try again' },
    { key: 'Enter', response: { account: null }, action: null },
  ]) {
    await withPage(async ({ page }) => {
      let releaseCurrent;
      const current = new Promise((resolve) => { releaseCurrent = resolve; });
      await page.route('**/api/account/current', async (route) => {
        await current;
        await route.fulfill({ status: scenario.status ?? 200, contentType: 'application/json', body: JSON.stringify(scenario.response) });
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await waitForHeaderHydration(page);

      const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
      await launcher.press(scenario.key);
      const menu = page.getByRole('menu', { name: 'Account', exact: true });
      await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
      releaseCurrent();

      if (scenario.action) {
        const action = menu.getByRole('menuitem', { name: scenario.action, exact: true });
        await assert.doesNotReject(action.waitFor());
        const actionHandle = await action.elementHandle();
        assert.ok(actionHandle, `${scenario.key} has a stable ${scenario.action} focus target`);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, actionHandle, { timeout: 1_000 }), `${scenario.key} focuses ${scenario.action} after the delayed Account response`);
        await page.keyboard.press('Escape');
        await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await page.mouse.move(2, 300);
        const resolvedLauncher = page.getByRole('button', { name: scenario.response.account ? 'Profile' : 'Open profile', exact: true });
        assert.equal(await resolvedLauncher.evaluate((element) => document.activeElement === element), true, 'dismissing the resolved menu prevents later pointer movement from stealing focus');
        return;
      }

      const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
      await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
      const email = dialog.getByLabel('Email', { exact: true });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert.equal(await email.evaluate((element) => document.activeElement === element), true, 'an explicit delayed guest activation still opens the sign-in dialog with its first field focused');
      await page.keyboard.press('Escape');
      await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.mouse.move(2, 300);
      assert.equal(await launcher.evaluate((element) => document.activeElement === element), true, 'dismissing delayed guest sign-in prevents pointer movement from stealing focus');
    }, scenario.status ? {
      expectedResponses: [['GET /api/account/current 503', 1]],
      expectedConsoleErrors: [['/api/account/current 503', 1]],
    } : {});
  }
});

test('ready account card exposes profile details and opens Settings only through Edit profile', async () => {
  const fixture = {
    id: 'ready-account',
    name: 'Fixture account',
    email: 'fixture@example.test',
    emailVerified: true,
  };
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account: fixture }),
    }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(launcher.waitFor());
    await launcher.click();
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    await assert.doesNotReject(menu.getByText(fixture.name, { exact: true }).waitFor());
    await assert.doesNotReject(menu.getByText(fixture.email, { exact: true }).waitFor());
    assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'opening the account card does not enter Settings');
    await menu.getByRole('menuitem', { name: /Edit profile/ }).click();
    const settings = page.locator('#timetag-settings-panel');
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }));
    await assert.doesNotReject(settings.locator('#timetag-settings-page-title').filter({ hasText: 'Profile' }).waitFor());
    await assert.doesNotReject(settings.getByText('Email verified', { exact: true }).waitFor());
  }, { accountFixture: fixture });
});

test('ready desktop Account retains its hover bridge, outside dismissal, and Escape focus return', async () => {
  const account = { id: 'ready-hover', name: 'Hover person', email: 'hover@example.test', emailVerified: true };
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account }) }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await launcher.hover();
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    const box = await menu.boundingBox();
    assert.ok(box, 'the ready Account menu has a hover bridge target');
    await page.mouse.move(box.x + (box.width / 2), box.y + Math.min(12, box.height / 2));
    await page.waitForTimeout(220);
    assert.equal(await menu.isVisible(), true, 'crossing from the ready launcher to its menu keeps it open');
    await page.mouse.click(2, 300);
    await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
    await launcher.hover();
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    await page.keyboard.press('Escape');
    await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
    const launcherHandle = await launcher.elementHandle();
    assert.ok(launcherHandle, 'the ready launcher has a stable focus target after Escape');
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, launcherHandle, { timeout: 1_000 }), 'Escape restores focus to the ready launcher');
  });
});

test('compact account menu keeps localized account actions reachable from 320px through the language breakpoint', async () => {
  const cases = [
    { language: 'en', launcher: 'Profile', menu: 'Account', signOut: 'Sign out', edit: 'Edit profile' },
    { language: 'ru', launcher: 'Профиль', menu: 'Аккаунт', signOut: 'Выйти', edit: 'Редактировать профиль' },
  ];
  for (const variant of cases) {
    await withPage(async ({ page }) => {
      await page.route('**/api/account/current', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ account: { id: `${variant.language}-compact`, name: 'Compact account', email: `${variant.language}@example.test`, emailVerified: true }, profile: { displayName: 'Compact account', avatar: { kind: 'initials' }, revision: 'compact-revision-0001' } }),
      }));
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      const launcher = page.getByRole('button', { name: variant.launcher, exact: true });
      for (const width of [320, 420, 430, 431, 480, 481]) {
        await page.setViewportSize({ width, height: 800 });
        await launcher.click();
        const menu = page.getByRole('menu', { name: variant.menu, exact: true });
        await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
        await assert.doesNotReject(menu.getByRole('menuitem', { name: variant.edit, exact: true }).waitFor());
        const signOut = menu.getByRole('menuitem', { name: variant.signOut, exact: true });
        await assert.doesNotReject(signOut.waitFor());
        await signOut.click({ trial: true });
        assert.equal(await menu.getByRole('menuitem').last().innerText(), variant.signOut, `${variant.language} Sign out remains last at ${width}px`);
        const box = await signOut.boundingBox();
        assert.ok(box && box.width > 0 && box.height >= 44 && box.x >= 0 && box.x + box.width <= width, `${variant.language} Sign out stays fully tappable at ${width}px`);
        await page.keyboard.press('Escape');
      }
    }, { language: variant.language, locale: variant.language === 'ru' ? 'ru-RU' : 'en-US' });
  }
});

test('profile editor sends one revision-bound update, retains its draft on conflict, and keeps Sign out last', async () => {
  const account = { id: 'profile-editor-account', name: 'Legacy name', email: 'profile-editor@example.test', emailVerified: true };
  const initialProfile = { displayName: 'Visible name', nickname: 'friend', firstName: 'Visible', lastName: 'Name', avatar: { kind: 'initials' }, revision: 'profile-revision-0001' };
  const currentProfile = { displayName: 'Updated elsewhere', nickname: 'fresh', firstName: 'Updated', lastName: 'Elsewhere', avatar: { kind: 'preset', id: 'leaf' }, revision: 'profile-revision-0002' };
  const confirmedProfile = { displayName: 'Draft that survives', nickname: 'friend', firstName: 'Visible', lastName: 'Name', avatar: { kind: 'initials' }, revision: 'profile-revision-0003' };

  await withPage(async ({ page }) => {
    let updateCalls = 0;
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account, profile: initialProfile }),
    }));
    await page.route('**/api/account/profile', async (route) => {
      updateCalls += 1;
      assert.equal(route.request().method(), 'POST', 'profile update uses the public mutation endpoint');
      const payload = route.request().postDataJSON();
      assert.equal(payload.expectedAccountId, account.id, 'profile update protects the current account identity');
      assert.equal(payload.profile.displayName, 'Draft that survives', 'the edited draft reaches the server unchanged');
      if (updateCalls === 1) {
        assert.equal(await route.request().headerValue('if-match'), initialProfile.revision, 'the first update carries the revision returned by current');
        await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'profile-conflict', profile: currentProfile }) });
        return;
      }
      assert.equal(await route.request().headerValue('if-match'), currentProfile.revision, 'an explicit retry uses the current conflict revision');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account, profile: confirmedProfile }) });
    });

    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    await launcher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    const menuItems = menu.getByRole('menuitem');
    const signOut = menu.getByRole('menuitem', { name: 'Sign out', exact: true });
    await assert.doesNotReject(signOut.waitFor());
    assert.equal(await signOut.isEnabled(), true, 'the authenticated menu has settled on an actionable Sign out control');
    assert.equal(await menuItems.last().innerText(), 'Sign out', 'Sign out is separated as the last compact menu action');
    await menu.getByRole('menuitem', { name: 'Edit profile', exact: true }).click();

    const settings = page.locator('#timetag-settings-panel');
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }));
    const accountPanel = settings.locator('#timetag-profile-account-panel');
    await accountPanel.getByLabel('Display name', { exact: true }).fill('Draft that survives');
    await accountPanel.getByRole('button', { name: 'Save', exact: true }).click();
    await assert.doesNotReject(accountPanel.getByRole('alert').waitFor());
    assert.equal(await accountPanel.getByLabel('Display name', { exact: true }).inputValue(), 'Draft that survives', 'a same-account conflict preserves the user draft for an explicit retry');
    assert.equal(await accountPanel.evaluate((element) => {
      const text = element.textContent ?? '';
      return ['Updated elsewhere', 'fresh', 'Updated', 'Elsewhere'].every((value) => text.includes(value));
    }), true, 'the Account panel exposes the complete current same-owner profile without discarding the draft');
    assert.equal(updateCalls, 1, 'Save remains single-flight for one activation');
    await assert.doesNotReject(accountPanel.getByRole('button', { name: 'Use current', exact: true }).waitFor());
    const retry = accountPanel.getByRole('button', { name: 'Try again', exact: true });
    await assert.doesNotReject(retry.waitFor());
    const retryResponse = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/profile' && response.status() === 200);
    await retry.click();
    await retryResponse;
    assert.equal(updateCalls, 2, 'Retry save makes exactly one revision-bound second update');
    assert.equal(await accountPanel.getByLabel('Display name', { exact: true }).inputValue(), confirmedProfile.displayName, 'the confirmed server profile replaces the in-memory draft after a successful retry');
    assert.equal(await accountPanel.getByText(currentProfile.displayName, { exact: true }).count(), 0, 'the resolved conflict no longer renders stale server profile details');
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some((key) => /profile|account|session|revision/i.test(key))), false, 'profile drafts and revisions are not persisted in browser storage');
  }, {
    expectedResponses: [['POST /api/account/profile 409', 1]],
    expectedConsoleErrors: [['/api/account/profile 409', 1]],
  });
});

test('a 412 profile response refreshes the current owner and removes the previous owner draft', async () => {
  const former = { id: 'former-owner', name: 'Former owner', email: 'former@example.test', emailVerified: true };
  const replacement = { id: 'replacement-owner', name: 'Replacement owner', email: 'replacement@example.test', emailVerified: true };
  const formerProfile = { displayName: 'Former profile', avatar: { kind: 'initials' }, revision: 'former-revision-0001' };
  const replacementProfile = { displayName: 'Replacement profile', avatar: { kind: 'preset', id: 'star' }, revision: 'replacement-revision-0001' };

  await withPage(async ({ page }) => {
    let ownerChanged = false;
    await page.route('**/api/account/current', (route) => {
      const next = ownerChanged ? { account: replacement, profile: replacementProfile } : { account: former, profile: formerProfile };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(next) });
    });
    await page.route('**/api/account/profile', (route) => {
      ownerChanged = true;
      return route.fulfill({ status: 412, contentType: 'application/json', body: JSON.stringify({ error: 'precondition-failed' }) });
    });
    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    await launcher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await menu.getByRole('menuitem', { name: 'Edit profile', exact: true }).click();
    const accountPanel = page.locator('#timetag-profile-account-panel');
    await accountPanel.getByLabel('Display name', { exact: true }).fill('Former private draft');
    const refresh = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/account/current' && response.status() === 200 && ownerChanged);
    await accountPanel.getByRole('button', { name: 'Save', exact: true }).click();
    await refresh;
    await accountPanel.getByLabel('Display name', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await accountPanel.getByLabel('Display name', { exact: true }).count(), 0, 'the former owner editor closes instead of retaining their private draft');
    await page.keyboard.press('Escape');
    await page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).click();
    await assert.doesNotReject(menu.getByText('Replacement profile', { exact: true }).waitFor());
  }, {
    expectedResponses: [['POST /api/account/profile 412', 1]],
    expectedConsoleErrors: [['/api/account/profile 412', 1]],
  });
});

test('Sign out keeps the menu actionable after failure, then closes only after current confirms guest', async () => {
  const account = { id: 'logout-owner', name: 'Logout owner', email: 'logout@example.test', emailVerified: true };
  const profile = { displayName: 'Logout owner', avatar: { kind: 'initials' }, revision: 'logout-revision-0001' };
  await withPage(async ({ page }) => {
    let logoutCalls = 0;
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: logoutCalls >= 2 ? null : account, profile: logoutCalls >= 2 ? undefined : profile }) }));
    await page.route('**/api/account/logout', (route) => {
      logoutCalls += 1;
      return route.fulfill(logoutCalls === 1
        ? { status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'logout-unavailable' }) }
        : { status: 204 });
    });
    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const readyLauncher = page.getByRole('button', { name: 'Profile', exact: true });
    await readyLauncher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    const signOut = menu.getByRole('menuitem', { name: 'Sign out', exact: true });
    const firstFailure = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/logout' && response.status() === 500);
    await signOut.click();
    await firstFailure;
    await assert.doesNotReject(menu.getByRole('alert').waitFor());
    assert.equal(await signOut.evaluate((element) => document.activeElement === element), true, 'a failed sign-out keeps focus on its retry action');
    const success = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/logout' && response.status() === 204);
    const confirmedGuest = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/account/current' && response.status() === 200 && logoutCalls >= 2);
    await signOut.click();
    await success;
    await confirmedGuest;
    await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
    const guestLauncher = page.getByRole('button', { name: 'Open profile', exact: true });
    assert.equal(await guestLauncher.evaluate((element) => document.activeElement === element), true, 'confirmed sign-out restores the guest launcher focus');
  }, {
    expectedResponses: [['POST /api/account/logout 500', 1]],
    expectedConsoleErrors: [['/api/account/logout 500', 1]],
  });
});

test('a delayed logout success cannot replace a newer authoritative account with guest state', async () => {
  const oldAccount = { id: 'old-session', name: 'Old session', email: 'old@example.test', emailVerified: true };
  const newAccount = { id: 'new-session', name: 'New session', email: 'new@example.test', emailVerified: true };
  let releaseLogout;
  let captureLogout;
  let newerSession = false;
  const logoutStarted = new Promise((resolve) => { releaseLogout = resolve; });
  const logoutCaptured = new Promise((resolve) => { captureLogout = resolve; });
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => {
      const account = newerSession ? newAccount : oldAccount;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account, profile: { displayName: account.name, avatar: { kind: 'initials' }, revision: `${account.id}-revision-0001` } }) });
    });
    await page.route('**/api/account/logout', async (route) => {
      const payload = route.request().postDataJSON();
      assert.equal(payload.expectedAccountId, oldAccount.id, 'the delayed logout remains bound to the old session owner');
      captureLogout();
      await logoutStarted;
      newerSession = true;
      await route.fulfill({ status: 204 });
    });
    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const launcher = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
    await launcher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await menu.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await logoutCaptured;
    const confirmedNewer = page.waitForResponse((response) => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/api/account/current' && response.status() === 200 && newerSession);
    await releaseLogout();
    await confirmedNewer;
    if (!(await menu.isVisible())) await launcher.click();
    await assert.doesNotReject(menu.getByText('New session', { exact: true }).waitFor());
    assert.equal(await menu.getByRole('menuitem', { name: 'Sign out', exact: true }).count(), 1, 'the newer authenticated account remains ready after the delayed logout response');
    assert.equal(await menu.getByRole('alert').count(), 0, 'the previous session logout does not announce a stale failure for the newer account');
  });
});

async function reopenAccount(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.locator('#timetag-settings-panel');
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  await dialog.getByRole('navigation', { name: 'Settings sections', exact: true })
    .getByRole('button', { name: 'Profile', exact: true }).click();
  return dialog;
}

async function signInAndReadAccountId(page, dialog, password) {
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/account/login'
    && response.status() === 204);
  const authenticatedCurrent = page.waitForResponse(async (response) => {
    if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== '/api/account/current' || response.status() !== 200) return false;
    const payload = await response.json().catch(() => null);
    return typeof payload?.account?.id === 'string' && payload.account.email === account.email;
  });
  await dialog.getByLabel('Email', { exact: true }).fill(account.email);
  await dialog.getByLabel('Password', { exact: true }).fill(password);
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).last().click();
  await loginResponse;
  const payload = await (await authenticatedCurrent).json();
  assert.equal(typeof payload?.account?.id, 'string', 'successful sign-in returns one account identifier');
  await assert.doesNotReject(page.getByRole('button', { name: 'Profile', exact: true }).waitFor(), 'the authenticated current-account response updates the visible header state');
  return payload.account.id;
}

async function verifySyncForAccount(page, syncService, accountId) {
  if (!syncService) return;
  const sync = await page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url() === apiUrl('/api/account/sync'));
  assert.equal(await sync.request().headerValue('origin'), isolatedOrigin.origin, 'Sync is a same-origin account mutation');
  assert.equal(await sync.request().headerValue('x-timetag-account'), encodeURIComponent(accountId), 'Sync binds to the verified account from this sign-in');
  assert.equal(sync.status(), 200, 'the real Sync handler accepts the verified account request');
  assert.equal(await sync.finished(), null, 'the real Sync response finishes in the verified browser session');
}

test('opt-in in-process account handler persists a profile and logs out only the current browser session', { skip: process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS !== '1' }, async (t) => {
  const { service: syncService } = await createSyncPostgresFixture(t);
  const runId = crypto.randomBytes(12).toString('hex');
  const fixture = { email: `inprocess-${runId}@example.test`, password: crypto.randomBytes(24).toString('base64url'), name: 'In-process account' };
  await trustedLocalMailbox.register(fixture);
  const message = trustedLocalMailbox.readLocalOutbox().find((candidate) => candidate.recipientEmail === fixture.email);
  assert.ok(message, 'the disposable local account has an isolated verification receipt');
  const verification = new URLSearchParams(new URL(message.verificationUrl).hash.slice(1));
  assert.equal(trustedLocalMailbox.verify({ email: fixture.email, token: verification.get('token') }).state, 'verified');

  await withPage(async ({ page }) => {
    assert.equal(process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS, '1', 'the test explicitly enabled the real in-process handler');
    const { dialog } = await openAccountModal(page);
    await dialog.getByLabel('Email', { exact: true }).fill(fixture.email);
    await dialog.getByLabel('Password', { exact: true }).fill(fixture.password);
    const login = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/login' && response.status() === 204);
    await Promise.all([
      login,
      verifySyncForAccount(page, syncService, message.accountId),
      dialog.getByRole('button', { name: 'Sign in', exact: true }).last().click(),
    ]);
    const launcher = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
    await assert.doesNotReject(launcher.waitFor());
    await launcher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await menu.getByRole('menuitem', { name: 'Edit profile', exact: true }).click();
    const accountPanel = page.locator('#timetag-profile-account-panel');
    await accountPanel.getByLabel('Display name', { exact: true }).fill('Persisted through handler');
    const update = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/profile' && response.status() === 200);
    await accountPanel.getByRole('button', { name: 'Save', exact: true }).click();
    await update;
    await assert.doesNotReject(accountPanel.getByText('Profile saved.', { exact: true }).waitFor());

    await closeProfileSettings(page);
    await launcher.click();
    await assert.doesNotReject(menu.getByText('Persisted through handler', { exact: true }).waitFor());
    const signOut = menu.getByRole('menuitem', { name: 'Sign out', exact: true });
    const logout = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/logout' && response.status() === 204);
    const confirmedGuest = page.waitForResponse(async (response) => {
      if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== '/api/account/current' || response.status() !== 200) return false;
      return (await response.json().catch(() => null))?.account === null;
    });
    await signOut.click();
    await logout;
    await confirmedGuest;
    await assert.doesNotReject(page.getByRole('button', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some((key) => /profile|account|session|revision/i.test(key))), false, 'the real handler result leaves no account data in browser storage');
  }, { syncService });
  await closeCachedAuthService();
});

test('local registration, one explicit confirmation, and a fresh verified sign-in preserve one account', async (t) => {
  const syncService = process.env.TIMETAG_PROFILE_ACCOUNT_INPROCESS === '1' ? (await createSyncPostgresFixture(t)).service : undefined;
  let registeredAccountId;
  let outboxCountAfterVerificationRequest;
  await withPage(async ({ page, context }) => {
    const { dialog, launcher } = await openAccountModal(page);
    const access = dialog.getByRole('tablist', { name: 'Open profile', exact: true });
    assert.equal(await access.getByRole('tab', { name: 'Sign in', exact: true }).getAttribute('aria-selected'), 'true', 'the account menu starts with sign-in selected');
    await access.getByRole('tab', { name: 'Sign up', exact: true }).click();
    await dialog.getByLabel('Name', { exact: true }).fill('Browser account');
    await dialog.getByLabel('Email', { exact: true }).fill(account.email);
    await dialog.getByLabel('Password', { exact: true }).fill(account.password);
    const firstRegistration = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/register'
      && response.status() === 202);
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    await firstRegistration;
    await assert.doesNotReject(dialog.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    const firstMessage = verificationMessage();
    registeredAccountId = firstMessage.accountId;
    assert.equal(trustedLocalMailbox.readLocalOutbox().filter((message) => message.recipientEmail === account.email).length, 1, 'first registration emits exactly one private message');
    await dialog.getByLabel('Password', { exact: true }).fill(account.password);
    const duplicateRegistration = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/register'
      && response.status() === 202);
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    await duplicateRegistration;
    await assert.doesNotReject(dialog.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    assert.equal(
      trustedLocalMailbox.readLocalOutbox().filter((message) => message.recipientEmail === account.email).length,
      1,
      'a duplicate registration does not produce another verification message',
    );
    const verificationRequest = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/verification/request'
      && response.status() === 202);
    await dialog.getByRole('button', { name: 'Request verification link', exact: true }).click();
    await verificationRequest;
    await assert.doesNotReject(dialog.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    outboxCountAfterVerificationRequest = trustedLocalMailbox.readLocalOutbox().filter((message) => message.recipientEmail === account.email).length;

    // The exact 202 response, rendered status, and disposable outbox receipt
    // establish the resend boundary; Next dev/HMR activity is not test state.
    const link = verificationMessage();
    assert.equal(link.accountId, firstMessage.accountId, 'resend retains the original account identity');
    const verificationPage = await context.newPage();
    await verificationPage.goto(link.verificationUrl, { waitUntil: 'domcontentloaded' });
    await verificationPage.getByRole('button', { name: 'Verify email', exact: true }).click();
    await assert.doesNotReject(verificationPage.getByText('Email address verified.', { exact: true }).waitFor());
    await verificationPage.close();
    await dialog.getByRole('button', { name: 'Close account dialog', exact: true }).click();
    assert.equal(await launcher.evaluate((element) => document.activeElement === element), true, 'closing the account menu restores its round launcher');
  });

  await withPage(async ({ page }) => {
    const { dialog } = await openAccountModal(page);
    await dialog.getByLabel('Email', { exact: true }).fill(account.email);
    await dialog.getByLabel('Password', { exact: true }).fill(crypto.randomBytes(24).toString('base64url'));
    await dialog.getByRole('button', { name: 'Sign in', exact: true }).last().click();
    await assert.doesNotReject(dialog.locator('#timetag-profile-error').waitFor());
    const [firstSignedInId] = await Promise.all([
      signInAndReadAccountId(page, dialog, account.password),
      verifySyncForAccount(page, syncService, registeredAccountId),
    ]);
    assert.equal(firstSignedInId, registeredAccountId, 'the first sign-in resolves the verified registration account');
    assert.equal(trustedLocalMailbox.readLocalOutbox().filter((message) => message.recipientEmail === account.email).length, outboxCountAfterVerificationRequest, 'sign-in does not issue a verification message');
    const profile = await openReadyProfileFromHeader(page);
    await assert.equal(await profile.locator('#timetag-profile-account-panel').evaluate((panel, email) => panel.textContent?.includes(email) ?? false, account.email), true, 'the authoritative account email is rendered in Settings');
    await assert.doesNotReject(profile.getByText('Email verified', { exact: true }).waitFor());
    await assert.equal(await profile.getByLabel('Display name', { exact: true }).inputValue(), 'Browser account', 'an editable profile exposes its authoritative display name as a field');
    const tabs = profile.getByRole('tablist', { name: 'Profile', exact: true });
    assert.equal(await tabs.getByRole('tab').count(), 2, 'Profile has exactly Account and Security tabs');
    await tabs.getByRole('tab', { name: 'Security', exact: true }).click();
    const security = profile.locator('#timetag-profile-security-panel');
    await assert.doesNotReject(security.waitFor({ state: 'visible' }));
    assert.equal(await security.getByRole('button').count(), 0, 'Security exposes no unapproved controls');
  }, {
    syncService,
    expectedResponses: [['POST /api/account/login 401', 1]],
    expectedConsoleErrors: [['/api/account/login 401', 1]],
  });

  await withPage(async ({ page }) => {
    const { dialog } = await openAccountModal(page);
    const [secondSignedInId] = await Promise.all([
      signInAndReadAccountId(page, dialog, account.password),
      verifySyncForAccount(page, syncService, registeredAccountId),
    ]);
    assert.equal(secondSignedInId, registeredAccountId, 'the second fresh sign-in resolves the same verified account');
    assert.equal(trustedLocalMailbox.readLocalOutbox().filter((message) => message.recipientEmail === account.email).length, outboxCountAfterVerificationRequest, 'repeat sign-in does not issue a verification message');
    const profile = await openReadyProfileFromHeader(page);
    await assert.equal(await profile.locator('#timetag-profile-account-panel').evaluate((panel, email) => panel.textContent?.includes(email) ?? false, account.email), true, 'the same account email is rendered after a fresh sign-in');
    await assert.doesNotReject(profile.getByText('Email verified', { exact: true }).waitFor());
  }, { syncService });
});

test('Account renders fixture-only unavailable, unverified, and signed-out source states without expanding auth access', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (currentCalls <= 2) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: { id: 'fixture-account', email: 'unverified@example.test', emailVerified: false } }) });
      if (currentCalls <= 4) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });

    const dialog = await openAccount(page);
    await assert.doesNotReject(dialog.getByText('Email not yet verified', { exact: true }).waitFor());
    assert.equal(await dialog.locator('#timetag-profile-account-panel').evaluate((panel) => panel.textContent?.includes('Email: unverified@example.test') ?? false), true, 'fixture unverified email is rendered with its status');
    await page.reload({ waitUntil: 'networkidle' });
    const unavailableDialog = await openProfileInSettings(page);
    await assert.doesNotReject(unavailableDialog.getByRole('button', { name: 'Try again', exact: true }).waitFor());
    const profileTabs = unavailableDialog.getByRole('tablist', { name: 'Profile', exact: true });
    await profileTabs.getByRole('tab', { name: 'Security', exact: true }).click();
    const unavailableSecurity = unavailableDialog.locator('#timetag-profile-security-panel');
    await assert.doesNotReject(unavailableSecurity.getByRole('alert').filter({ hasText: 'The account service is unavailable. Try again later.' }).waitFor());
    await profileTabs.getByRole('tab', { name: 'Account', exact: true }).click();
    const callsBeforeRetry = currentCalls;
    const signedOutResponse = page.waitForResponse((response) => response.url().endsWith('/api/account/current')
      && response.request().method() === 'GET' && response.status() === 200);
    await unavailableDialog.getByRole('button', { name: 'Try again', exact: true }).click();
    await signedOutResponse;
    await assert.doesNotReject(unavailableDialog.getByRole('tablist', { name: 'Open profile', exact: true }).waitFor(), 'the post-retry authoritative signed-out response replaces the unavailable Account state');
    assert.equal(currentCalls, callsBeforeRetry + 1, 'one Account retry makes exactly one additional current-account request after the signed-out UI is reached');
  }, {
    expectedResponses: [['GET /api/account/current 503', 2]],
    expectedConsoleErrors: [['/api/account/current 503', 2]],
  });
});

test('opening Profile refreshes a cached account session without a window-focus event', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      const account = currentCalls === 1
        ? { id: 'expired-fixture', email: 'expired@example.test', emailVerified: true }
        : null;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account }) });
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    await assert.doesNotReject(page.getByRole('button', { name: 'Profile', exact: true }).waitFor());
    assert.equal(currentCalls, 1, 'the header owns the initial current-account request');

    const profile = await openProfileInSettings(page);
    await assert.doesNotReject(profile.getByRole('tablist', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(currentCalls, 2, 'opening the Profile surface refreshes the authoritative account without waiting for a window focus event');
    assert.equal(await profile.locator('#timetag-profile-account-panel').evaluate((panel) => panel.textContent?.includes('expired@example.test') ?? false), false, 'the expired cached account is not rendered after the open-time refresh');
  });
});

test('keyboard Account opening refreshes a ready header session without exposing cached identity while signed-out confirmation is pending', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let releaseSignedOut;
    let notifySignedOutRequest;
    let signedOutRequestTimeout = null;
    const delayedSignedOut = new Promise((resolve) => { releaseSignedOut = resolve; });
    const signedOutRequestStarted = new Promise((resolve) => {
      notifySignedOutRequest = resolve;
    });
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (currentCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ account: { id: 'cached-ready', name: 'Cached person', email: 'cached@example.test', emailVerified: true } }),
        });
        return;
      }
      notifySignedOutRequest();
      await delayedSignedOut;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });

    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(launcher.waitFor());
    assert.equal(currentCalls, 1, 'the header initially receives the cached ready session');
    assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'Settings remains closed before Account is explicitly opened');

    const viewport = page.viewportSize();
    await page.mouse.move(1, (viewport?.height ?? 800) - 1);
    const freshRequestOrDeadline = Promise.race([
      signedOutRequestStarted.then(() => true),
      new Promise((resolve) => {
        signedOutRequestTimeout = setTimeout(() => resolve(false), 2_000);
      }),
    ]);
    try {
      await launcher.press('ArrowDown');
      await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
      assert.equal(await freshRequestOrDeadline, true, 'opening Account starts a fresh current-account request within 2 seconds');
      assert.equal(currentCalls, 2, 'keyboard Account opening starts a fresh current-account request while the tab remains focused');
      await assert.doesNotReject(menu.getByRole('status').filter({ hasText: 'Checking your account…' }).waitFor());
      assert.equal(await menu.getByText('Cached person', { exact: true }).count(), 0, 'the pending card does not expose the cached account name');
      assert.equal(await menu.getByText('cached@example.test', { exact: true }).count(), 0, 'the pending card does not expose the cached account email');
      assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'opening Account never opens Settings while the fresh session is pending');

      releaseSignedOut();
      const signIn = menu.getByRole('menuitem', { name: /Sign in/ });
      await assert.doesNotReject(signIn.waitFor());
      await assert.doesNotReject(menu.getByRole('menuitem', { name: /Sign up/ }).waitFor());
      const signInHandle = await signIn.elementHandle();
      assert.ok(signInHandle, 'the fresh Sign in action has a stable DOM target');
      await assert.doesNotReject(
        page.waitForFunction((element) => document.activeElement === element, signInHandle, { timeout: 1_000 }),
        'keyboard opening transfers focus to the first signed-out account action after the result arrives',
      );
      assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'the signed-out result remains in the compact Account card');
    } finally {
      if (signedOutRequestTimeout !== null) clearTimeout(signedOutRequestTimeout);
      releaseSignedOut();
    }
  });
});

test('keyboard Account keeps the signed-out action usable while a fresh ready session is pending, then focuses Edit profile', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let releaseReady;
    let notifyReadyRequest;
    let readyRequestTimeout = null;
    const delayedReady = new Promise((resolve) => { releaseReady = resolve; });
    const readyRequestStarted = new Promise((resolve) => { notifyReadyRequest = resolve; });
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (currentCalls === 1) {
        await new Promise((resolve) => setTimeout(resolve, 75));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
        return;
      }
      notifyReadyRequest();
      await delayedReady;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ account: { id: 'fresh-ready', name: 'Fresh person', email: 'fresh@example.test', emailVerified: true } }),
      });
    });

    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Open profile', exact: true });
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(launcher.waitFor());
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
    assert.equal(currentCalls, 1, 'the header initially receives the signed-out account state');

    const viewport = page.viewportSize();
    await page.mouse.move(1, (viewport?.height ?? 800) - 1);
    const freshRequestOrDeadline = Promise.race([
      readyRequestStarted.then(() => true),
      new Promise((resolve) => {
        readyRequestTimeout = setTimeout(() => resolve(false), 2_000);
      }),
    ]);
    try {
      await launcher.press('ArrowDown');
      await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
      assert.equal(await freshRequestOrDeadline, true, 'opening Account starts a fresh authoritative request from the cached signed-out state');
      assert.equal(currentCalls, 2, 'keyboard Account opening performs exactly one fresh read while signed out');
      const signIn = menu.getByRole('menuitem', { name: /Sign in/ });
      await assert.doesNotReject(signIn.waitFor());
      assert.equal(await signIn.isEnabled(), true, 'the signed-out Sign in action remains enabled while the ready response is pending');
      const signInHandle = await signIn.elementHandle();
      assert.ok(signInHandle, 'the pending signed-out action has a stable DOM target');
      await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, signInHandle, { timeout: 1_000 }));

      releaseReady();
      const manageProfile = menu.getByRole('menuitem', { name: /Edit profile/ });
      await assert.doesNotReject(manageProfile.waitFor());
      assert.equal(await signIn.count(), 0, 'the fresh ready session replaces the stale signed-out action');
      const manageProfileHandle = await manageProfile.elementHandle();
      assert.ok(manageProfileHandle, 'the fresh ready action has a stable DOM target');
      await assert.doesNotReject(
        page.waitForFunction((element) => document.activeElement === element, manageProfileHandle, { timeout: 1_000 }),
        'the fresh ready result transfers keyboard focus to Edit profile',
      );
      assert.equal(await page.locator('#timetag-settings-panel').isVisible(), false, 'the ready result remains in the compact Account card');
    } finally {
      if (readyRequestTimeout !== null) clearTimeout(readyRequestTimeout);
      releaseReady();
    }
  });
});

test('Profile tabs retain both controlled panels, one visible panel, and keyboard roving focus', async () => {
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    const dialog = await openAccount(page);
    const tabs = dialog.getByRole('tablist', { name: 'Profile', exact: true });
    const accountTab = tabs.getByRole('tab', { name: 'Account', exact: true });
    const securityTab = tabs.getByRole('tab', { name: 'Security', exact: true });
    const accountPanel = dialog.locator('#timetag-profile-account-panel');
    const securityPanel = dialog.locator('#timetag-profile-security-panel');

    for (const tab of [accountTab, securityTab]) {
      const target = await tab.getAttribute('aria-controls');
      assert.ok(target, 'each Profile tab declares an aria-controls target');
      assert.equal(await dialog.locator(`#${target}`).count(), 1, 'each aria-controls target exists exactly once');
    }
    assert.equal(await accountPanel.isVisible(), true);
    assert.equal(await securityPanel.isVisible(), false);

    await accountTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await securityTab.evaluate((element) => document.activeElement === element), true);
    assert.equal(await securityTab.getAttribute('aria-selected'), 'true');
    assert.equal(await accountPanel.isVisible(), false);
    assert.equal(await securityPanel.isVisible(), true);
    await page.keyboard.press('Home');
    assert.equal(await accountTab.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('End');
    assert.equal(await securityTab.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('ArrowLeft');
    assert.equal(await accountTab.evaluate((element) => document.activeElement === element), true);
    assert.equal(await accountPanel.isVisible(), true);
    assert.equal(await securityPanel.isVisible(), false);
  });
});

test('Profile keeps compact underlined tabs and divided ready rows contained at the 430px breakpoint', async () => {
  const fixture = {
    id: 'narrow-profile',
    name: 'Narrow fixture',
    email: 'narrow-profile@example.test',
    emailVerified: true,
  };
  await withPage(async ({ page }) => {
    await page.setViewportSize({ width: 430, height: 800 });
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account: fixture }),
    }));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('button', { name: 'Profile', exact: true });
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(launcher.waitFor());
    await launcher.click();
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    const manageProfile = menu.getByRole('menuitem', { name: /Edit profile/ });
    await assert.doesNotReject(manageProfile.waitFor());
    await manageProfile.click();
    const dialog = page.locator('#timetag-settings-panel');
    await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
    await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: 'Profile' }).waitFor());
    const tabs = dialog.getByRole('tablist', { name: 'Profile', exact: true });
    const accountTab = tabs.getByRole('tab', { name: 'Account', exact: true });
    const securityTab = tabs.getByRole('tab', { name: 'Security', exact: true });
    const panel = dialog.locator('#timetag-profile-account-panel');
    const emailRow = panel.locator('p').filter({ hasText: `Email: ${fixture.email}` });
    const statusRow = panel.locator('p').filter({ hasText: 'Email verified' });

    await assert.doesNotReject(emailRow.waitFor());
    await assert.doesNotReject(statusRow.waitFor());
    assert.equal(await emailRow.count(), 1, 'the email is rendered in one ready-row paragraph');
    assert.equal(await statusRow.count(), 1, 'verification is rendered in one ready-row paragraph');
    const narrowLayout = await page.evaluate(() => {
      const scope = document.querySelector('#timetag-settings-panel');
      const tablist = document.querySelector('[role="tablist"][aria-label="Profile"]');
      const accountTab = document.querySelector('#timetag-profile-account-tab');
      const accountPanel = document.querySelector('#timetag-profile-account-panel');
      const emailRow = [...document.querySelectorAll('#timetag-profile-account-panel p')]
        .find((node) => node.textContent === 'Email: narrow-profile@example.test');
      const statusRow = [...document.querySelectorAll('#timetag-profile-account-panel p')]
        .find((node) => node.textContent === 'Email verified');
      if (!(scope instanceof HTMLElement)
        || !(tablist instanceof HTMLElement)
        || !(accountTab instanceof HTMLButtonElement)
        || !(accountPanel instanceof HTMLElement)
        || !(emailRow instanceof HTMLElement)
        || !(statusRow instanceof HTMLElement)) throw new Error('Profile ready layout is incomplete');
      const bounds = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      };
      const style = getComputedStyle(accountTab);
      const emailStyle = getComputedStyle(emailRow);
      const statusStyle = getComputedStyle(statusRow);
      return {
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        scope: bounds(scope),
        tablist: bounds(tablist),
        panel: bounds(accountPanel),
        accountTab: {
          borderTopWidth: style.borderTopWidth,
          borderRightWidth: style.borderRightWidth,
          borderBottomWidth: style.borderBottomWidth,
          borderLeftWidth: style.borderLeftWidth,
          borderBottomStyle: style.borderBottomStyle,
        },
        emailRow: { borderTopWidth: emailStyle.borderTopWidth, borderTopStyle: emailStyle.borderTopStyle },
        statusRow: { borderTopWidth: statusStyle.borderTopWidth, borderTopStyle: statusStyle.borderTopStyle },
      };
    });

    assert.equal(narrowLayout.documentWidth, narrowLayout.viewportWidth, 'Profile creates no horizontal document overflow at the approved mobile breakpoint');
    for (const [name, bounds] of Object.entries({ tablist: narrowLayout.tablist, panel: narrowLayout.panel })) {
      assert.ok(bounds.left >= narrowLayout.scope.left - 0.5 && bounds.right <= narrowLayout.scope.right + 0.5, `${name} stays inside the Settings surface at 430px`);
    }
    assert.equal(narrowLayout.accountTab.borderTopWidth, '0px', 'the selected Profile tab has no card-like top border');
    assert.equal(narrowLayout.accountTab.borderRightWidth, '0px', 'the selected Profile tab has no card-like right border');
    assert.equal(narrowLayout.accountTab.borderLeftWidth, '0px', 'the selected Profile tab has no card-like left border');
    assert.equal(narrowLayout.accountTab.borderBottomWidth, '2px', 'the selected Profile tab retains the approved two-pixel underline');
    assert.equal(narrowLayout.accountTab.borderBottomStyle, 'solid', 'the selected Profile tab underline remains visible');
    assert.equal(narrowLayout.emailRow.borderTopWidth, '1px', 'the ready email row is separated by a thin divider');
    assert.equal(narrowLayout.emailRow.borderTopStyle, 'solid', 'the ready email divider is visible');
    assert.equal(narrowLayout.statusRow.borderTopWidth, '1px', 'the verification row is separated by a thin divider');
    assert.equal(narrowLayout.statusRow.borderTopStyle, 'solid', 'the verification divider is visible');

    await accountTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await securityTab.evaluate((element) => document.activeElement === element), true, 'keyboard navigation remains focused at the 430px breakpoint');
    assert.equal(await securityTab.getAttribute('aria-selected'), 'true', 'keyboard navigation selects the Security tab at the 430px breakpoint');
    assert.equal(await accountTab.getAttribute('aria-selected'), 'false', 'the previous Profile tab is no longer selected after keyboard navigation');
  });
});

test('too-short registration password stays client-side, focuses correction, and allows a valid control', async () => {
  await withPage(async ({ page }) => {
    let registerPosts = 0;
    let resolveValidRegistration;
    const validRegistration = new Promise((resolve) => { resolveValidRegistration = resolve; });
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.route('**/api/account/register', async (route) => {
      registerPosts += 1;
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'verification-required' }) });
      resolveValidRegistration();
    });
    const dialog = await openAccount(page);
    await dialog.getByRole('tablist', { name: 'Open profile', exact: true }).getByRole('tab', { name: 'Sign up', exact: true }).click();
    const password = dialog.getByLabel('Password', { exact: true });
    await dialog.getByLabel('Name', { exact: true }).fill('Browser fixture');
    await dialog.getByLabel('Email', { exact: true }).fill('fixture-password@example.test');
    await password.fill('short');
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    assert.equal(await password.getAttribute('minlength'), '12', 'registration password declares the approved minimum length');
    assert.equal(await password.evaluate((element) => element instanceof HTMLInputElement && element.validity.tooShort), true, 'too-short password exposes a native validation failure');
    assert.notEqual(await password.evaluate((element) => element instanceof HTMLInputElement ? element.validationMessage : ''), '', 'too-short password has an accessible browser validation message');
    assert.equal(await password.evaluate((element) => document.activeElement === element), true, 'too-short password returns focus for correction');
    assert.equal(registerPosts, 0, 'too-short password does not issue a registration POST');
    await password.fill('corrected-password');
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    await validRegistration;
    assert.equal(registerPosts, 1, 'valid password remains a registration control');
  });
});

test('Account exposes loading before a delayed authoritative response resolves', async () => {
  await withPage(async ({ page }) => {
    let releaseCurrent;
    const delayedCurrent = new Promise((resolve) => { releaseCurrent = resolve; });
    await page.route('**/api/account/current', async (route) => {
      await delayedCurrent;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });
    const dialog = await openAccount(page);
    await assert.doesNotReject(dialog.getByText('Checking your account…', { exact: true }).waitFor());
    releaseCurrent();
  });
});

test('signed-out Account focus refresh keeps an in-progress credential draft and focused password field', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let releaseRefresh;
    let notifyRefreshStarted;
    let notifyRefreshSettled;
    const delayedRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    const refreshStarted = new Promise((resolve) => { notifyRefreshStarted = resolve; });
    const refreshSettled = new Promise((resolve) => { notifyRefreshSettled = resolve; });
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (currentCalls === 3) {
        notifyRefreshStarted();
        await delayedRefresh;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
        notifyRefreshSettled();
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });
    const dialog = await openAccount(page);
    await assert.doesNotReject(dialog.getByRole('tablist', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(currentCalls, 2, 'opening a fresh Profile refreshes the account after the initial header read');
    const email = dialog.getByLabel('Email', { exact: true });
    const password = dialog.getByLabel('Password', { exact: true });
    await email.fill('fixture-focus@example.test');
    await password.fill('draft-password-not-submitted');
    await password.focus();

    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshStarted;
    assert.equal(currentCalls, 3, 'the signed-out focus refresh reaches one delayed authoritative current-account read');
    assert.equal(await email.inputValue(), 'fixture-focus@example.test', 'focus refresh preserves the in-progress email draft');
    assert.equal(await password.inputValue(), 'draft-password-not-submitted', 'focus refresh preserves the in-progress password draft');
    assert.equal(await password.evaluate((element) => document.activeElement === element), true, 'focus refresh preserves password-field focus');
    assert.equal(await dialog.getByRole('tablist', { name: 'Open profile', exact: true }).count(), 1, 'the null authoritative response remains signed out and fabricates no session');

    releaseRefresh();
    await refreshSettled;
    assert.equal(await email.inputValue(), 'fixture-focus@example.test', 'the delayed signed-out response still preserves the email draft');
    assert.equal(await password.inputValue(), 'draft-password-not-submitted', 'the delayed signed-out response still preserves the password draft');
    assert.equal(await password.evaluate((element) => document.activeElement === element), true, 'the delayed signed-out response still preserves focus');
  });
});

test('fixture-only resend recovers from one bounded source failure without another registration or password submission', async () => {
  await withPage(async ({ page }) => {
    let releaseRequest;
    let notifyRequestStarted;
    let registerPosts = 0;
    const resendPayloads = [];
    const delayedRequest = new Promise((resolve) => { releaseRequest = resolve; });
    const requestStarted = new Promise((resolve) => { notifyRequestStarted = resolve; });
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.route('**/api/account/register', (route) => {
      registerPosts += 1;
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'verification-required' }) });
    });
    await page.route('**/api/account/verification/request', async (route) => {
      resendPayloads.push(route.request().postDataJSON());
      notifyRequestStarted();
      await delayedRequest;
      if (resendPayloads.length === 1) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'auth-unavailable' }) });
        return;
      }
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'verification-required' }) });
    });
    const dialog = await openAccount(page);
    await dialog.getByRole('tablist', { name: 'Open profile', exact: true }).getByRole('tab', { name: 'Sign up', exact: true }).click();
    await dialog.getByLabel('Name', { exact: true }).fill('Fixture resend');
    await dialog.getByLabel('Email', { exact: true }).fill('fixture-unverified@example.test');
    await dialog.getByLabel('Password', { exact: true }).fill('fixture-resend-password');
    await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Request verification link', exact: true }).waitFor());
    await dialog.getByRole('button', { name: 'Request verification link', exact: true }).click();
    await requestStarted;
    assert.equal(await dialog.getByRole('button', { name: 'Request verification link', exact: true }).count(), 0, 'resend is unavailable while its request is deferred');
    releaseRequest();
    await assert.doesNotReject(dialog.locator('#timetag-profile-error').waitFor());
    const retry = dialog.getByRole('button', { name: 'Request verification link', exact: true });
    await assert.doesNotReject(retry.waitFor());
    assert.equal(await retry.isDisabled(), false, 'a bounded resend error leaves a direct retry available');
    const retryResponse = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/verification/request'
      && response.status() === 202);
    await retry.click();
    await retryResponse;
    await assert.doesNotReject(dialog.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    assert.equal(registerPosts, 1, 'retrying verification does not submit registration again');
    assert.deepEqual(resendPayloads, [
      { email: 'fixture-unverified@example.test' },
      { email: 'fixture-unverified@example.test' },
    ], 'each resend sends only the same email and never the password or unrelated fields');
  }, {
    expectedResponses: [['POST /api/account/verification/request 503', 1]],
    expectedConsoleErrors: [['/api/account/verification/request 503', 1]],
  });
});

test('an email-only verification resend remains explicit after Account is reopened without registering again', async () => {
  await withPage(async ({ page }) => {
    let registerPosts = 0;
    let releaseResend;
    let notifyResendStarted;
    let notifyResendSettled;
    const resendPayloads = [];
    const delayedResend = new Promise((resolve) => { releaseResend = resolve; });
    const resendStarted = new Promise((resolve) => { notifyResendStarted = resolve; });
    const resendSettled = new Promise((resolve) => { notifyResendSettled = resolve; });
    const email = 'reopen-resend@example.test';

    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.route('**/api/account/register', (route) => {
      registerPosts += 1;
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'verification-required' }) });
    });
    await page.route('**/api/account/verification/request', async (route) => {
      resendPayloads.push(route.request().postDataJSON());
      notifyResendStarted();
      await delayedResend;
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ state: 'verification-request-accepted' }) });
      notifyResendSettled();
    });

    const firstOpen = await openAccount(page);
    const firstTabs = firstOpen.getByRole('tablist', { name: 'Open profile', exact: true });
    await firstTabs.getByRole('tab', { name: 'Sign up', exact: true }).click();
    await firstOpen.getByLabel('Name', { exact: true }).fill('Reopen resend');
    await firstOpen.getByLabel('Email', { exact: true }).fill(email);
    await firstOpen.getByLabel('Password', { exact: true }).fill('reopen-resend-password');
    await firstOpen.getByRole('button', { name: 'Create account', exact: true }).click();
    await assert.doesNotReject(firstOpen.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    const registrationForm = firstOpen.getByRole('tabpanel', { name: 'Sign up', exact: true });
    await page.waitForFunction((form) => form.getAttribute('aria-busy') === 'false', await registrationForm.elementHandle());
    assert.equal(registerPosts, 1, 'the fixture account is registered exactly once before the Settings session closes');
    await firstOpen.getByRole('button', { name: 'Close settings', exact: true }).click();
    await firstOpen.waitFor({ state: 'hidden' });

    const reopened = await reopenAccount(page);
    const reopenedTabs = reopened.getByRole('tablist', { name: 'Open profile', exact: true });
    await reopenedTabs.getByRole('tab', { name: 'Sign up', exact: true }).click();
    const reopenedEmail = reopened.getByLabel('Email', { exact: true });
    assert.equal(resendPayloads.length, 0, 'reopening Account never sends a verification request automatically');
    await reopenedEmail.fill(email);
    const resend = reopened.getByRole('button', { name: 'Request verification link', exact: true });
    await assert.doesNotReject(resend.waitFor({ timeout: 2000 }));
    await resend.click();
    await resendStarted;
    const requesting = reopened.getByRole('button', { name: 'Requesting…', exact: true });
    await assert.doesNotReject(requesting.waitFor());
    assert.equal(await requesting.isDisabled(), true, 'the explicit email-only resend is pending until its own response settles');
    assert.equal(registerPosts, 1, 'email-only resend never submits registration again');
    releaseResend();
    await resendSettled;
    await assert.doesNotReject(reopened.getByText('If verification is needed, look for the link in the local test outbox.', { exact: true }).waitFor());
    assert.deepEqual(resendPayloads, [{ email }], 'the reopened resend sends only the requested email');
  });
});

test('a delayed stale account response cannot replace a freshly opened Account panel', async () => {
  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let releaseStale;
    const staleResponse = new Promise((resolve) => { releaseStale = resolve; });
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (currentCalls === 1) {
        await staleResponse;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: { id: 'stale', email: 'stale@example.test', emailVerified: false } }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });
    const dialog = await openAccount(page);
    await assert.doesNotReject(dialog.getByRole('tablist', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(currentCalls, 2, 'opening Account receives a newer authoritative response before the delayed initial response settles');
    releaseStale();
    await page.waitForTimeout(50);
    assert.equal(await dialog.locator('#timetag-profile-account-panel').evaluate((panel) => panel.textContent?.includes('stale@example.test') ?? false), false, 'stale account data does not replace the freshly opened panel identity');
  });
});

test('closing during a delayed Profile refresh leaves the next account opening authoritative', async () => {
  await withPage(async ({ page }) => {
    const staleEmail = 'stale-after-close@example.test';
    const lateId = 'closed-refresh';
    let currentCalls = 0;
    let releaseClosedRefresh;
    let heldRequest;
    const closedRefresh = new Promise((resolve) => { releaseClosedRefresh = resolve; });
    await page.route(apiUrl('/api/account/current'), async (route) => {
      currentCalls += 1;
      if (currentCalls === 1) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: { id: 'cached', email: 'cached@example.test', emailVerified: true } }) });
      }
      if (currentCalls === 2) {
        heldRequest = route.request();
        await closedRefresh;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { [lateCurrentHeader]: lateId },
          body: JSON.stringify({ account: { id: 'stale', email: staleEmail, emailVerified: true } }),
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    await assert.doesNotReject(page.getByRole('button', { name: 'Profile', exact: true }).waitFor());
    const signalKey = await installStaleProfileRenderSignal(page, staleEmail);
    const openingRefresh = page.waitForRequest((request) => request.method() === 'GET'
      && request.url() === apiUrl('/api/account/current'));
    const profile = await openProfileInSettings(page);
    const openingRequest = await openingRefresh;
    assert.ok(heldRequest === openingRequest, 'opening Settings starts the exact held Current request');
    await assert.doesNotReject(profile.locator('#timetag-profile-account-panel').getByText(/cached@example\.test/).waitFor(), 'the ready identity stays visible during the held refresh');
    await profile.getByRole('button', { name: 'Close settings', exact: true }).click();
    await assert.doesNotReject(profile.waitFor({ state: 'hidden' }));

    const reopened = await reopenAccount(page);
    await assert.doesNotReject(reopened.getByRole('tablist', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(currentCalls, 3, 'reopening while the closed refresh is pending starts a newer authoritative account read');

    const lateResponse = page.waitForResponse((response) => response.request() === heldRequest);
    releaseClosedRefresh();
    const late = await lateResponse;
    assert.equal(late.status(), 200, 'the exact closed refresh returns a successful late response');
    assert.equal(await late.finished(), null, 'the closed refresh response finishes after reopening');
    assert.equal((await late.json()).account.email, staleEmail, 'the delayed response carries the old identity');
    const signal = await waitForStaleProfileRenderSettlement(page, signalKey, 1);
    assert.deepEqual(signal.delivered, [lateId], 'the browser fetch receives the exact closed refresh');
    assert.deepEqual(signal.renderSettled, [lateId], 'the browser renders through two frames after that response');
    assert.equal(signal.staleTextRendered, false, 'the reopened UI never shows the delayed account');
    assert.equal(await reopened.getByRole('tablist', { name: 'Open profile', exact: true }).isVisible(), true, 'the newer signed-out state survives late delivery');
    assert.equal(await reopened.locator('#timetag-profile-account-panel').evaluate((panel, email) => panel.textContent?.includes(email) ?? false, staleEmail), false, 'the response that resolved after Settings closed cannot overwrite the newer signed-out account state');
  });
});

async function runStaleSameOwnerProfileRevisionTest(refreshScenario) {
  const account = { id: 'same-owner-save', name: 'Same owner', email: 'same-owner@example.test', emailVerified: true };
  const staleProfile = { displayName: 'Before save', avatar: { kind: 'initials' }, revision: 'same-owner-revision-0001' };
  const confirmedProfile = { displayName: 'Confirmed after save', avatar: { kind: 'preset', id: 'star' }, revision: 'same-owner-revision-0002' };
  const draftDisplayName = 'Edited locally';
  let releaseSave;
  let notifySave;
  let releaseStaleRefresh;
  let notifyStaleRefreshRequest;
  const saveHeld = new Promise((resolve) => { releaseSave = resolve; });
  const saveStarted = new Promise((resolve) => { notifySave = resolve; });
  const staleRefreshHeld = new Promise((resolve) => { releaseStaleRefresh = resolve; });
  const staleRefreshRequested = new Promise((resolve) => { notifyStaleRefreshRequest = resolve; });

  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let saveSucceeded = false;
    let staleRefreshCalls = 0;
    const heldReads = [];
    let confirmedRevisionRead = false;
    await page.route(apiUrl('/api/account/current'), async (route) => {
      currentCalls += 1;
      if (currentCalls <= 2) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account, profile: staleProfile }) });
        return;
      }

      staleRefreshCalls += 1;
      const beganWhileSavePending = !saveSucceeded;
      let headers;
      if (beganWhileSavePending) {
        const id = String(staleRefreshCalls);
        heldReads.push({ id, request: route.request() });
        headers = { [lateCurrentHeader]: id };
        notifyStaleRefreshRequest();
        await staleRefreshHeld;
      }
      assert.equal(saveSucceeded, true, 'each current-profile read begun while Save is pending remains held until the successful POST confirms the new revision');
      const isFocusFollowUp = refreshScenario === 'focus' && !beganWhileSavePending;
      confirmedRevisionRead ||= isFocusFollowUp;
      const currentProfile = isFocusFollowUp ? confirmedProfile : staleProfile;
      await route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify({ account, profile: currentProfile }) });
    });
    await page.route('**/api/account/profile', async (route) => {
      assert.equal(await route.request().headerValue('if-match'), staleProfile.revision, 'Save starts from the rendered current revision');
      assert.equal(route.request().postDataJSON().profile.displayName, draftDisplayName, 'Save submits the user draft before the server confirms its canonical profile');
      notifySave();
      await saveHeld;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account, profile: confirmedProfile }) });
      saveSucceeded = true;
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const profile = await openProfileInSettings(page);
    const accountPanel = profile.locator('#timetag-profile-account-panel');
    if (refreshScenario === 'Account-menu') {
      await page.setViewportSize({ width: 420, height: 800 });
    }
    const staleSignalKey = await installStaleProfileRenderSignal(page, staleProfile.displayName);
    await accountPanel.getByLabel('Display name', { exact: true }).fill(draftDisplayName);
    await accountPanel.getByRole('button', { name: 'Save', exact: true }).click();
    await saveStarted;

    let menu;
    if (refreshScenario === 'focus') {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    } else {
      const launcher = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
      await launcher.click();
      menu = page.getByRole('menu', { name: 'Account', exact: true });
      await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    }
    await staleRefreshRequested;

    releaseSave();
    await assert.doesNotReject(accountPanel.getByText('Profile saved.', { exact: true }).waitFor());
    const lateResponses = heldReads.map(({ id, request }) => page.waitForResponse((response) => response.request() === request)
      .then(async (response) => {
        assert.equal(request.method(), 'GET', 'the delayed read is an exact Current GET');
        assert.equal(response.status(), 200, 'the delayed Current response is successful');
        assert.equal(await response.headerValue(lateCurrentHeader), id, 'each delayed Current response retains its fixture identity');
        assert.equal(await response.finished(), null, 'each delayed Current response finishes after Save');
        assert.deepEqual((await response.json()).profile, staleProfile, 'the delayed Current response carries the prior revision');
        return id;
      }));
    releaseStaleRefresh();
    const lateIds = await Promise.all(lateResponses);
    assert.ok(staleRefreshCalls >= 1, `${refreshScenario} starts at least one stale current-profile read`);
    assert.ok(lateIds.length >= 1, `${refreshScenario} delivers a delayed Current response after Save`);
    assert.equal(lateIds.length, heldReads.length, `${refreshScenario} observes every Current read held across Save`);
    const staleSignal = await waitForStaleProfileRenderSettlement(page, staleSignalKey, lateIds.length);
    assert.deepEqual(staleSignal.delivered.sort(), lateIds.sort(), `${refreshScenario} receives every delayed stale response in the browser fetch`);
    assert.deepEqual(staleSignal.renderSettled.sort(), lateIds, `${refreshScenario} waits through two render frames for every delayed stale response`);
    assert.equal(staleSignal.staleTextRendered, false, `${refreshScenario} never renders the stale profile while React settles the delayed responses`);
    assert.equal(await accountPanel.getByLabel('Display name', { exact: true }).inputValue(), confirmedProfile.displayName, `the confirmed server profile, rather than the submitted draft, remains after the stale ${refreshScenario} read`);
    assert.equal(await accountPanel.getByText(staleProfile.displayName, { exact: true }).count(), 0, `the delayed ${refreshScenario} read cannot render the prior same-owner profile`);
    if (refreshScenario === 'focus') {
      const headerProfile = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true }).getByRole('img', { name: confirmedProfile.displayName, exact: true });
      await assert.doesNotReject(headerProfile.waitFor({ state: 'visible' }));
      assert.equal(await headerProfile.locator('svg').count(), 1, 'the visible header avatar is the confirmed preset mark, not the stale initials');
      assert.equal(await headerProfile.locator('span[aria-hidden="true"]').count(), 0, 'the visible header avatar no longer renders the stale initials');
      await profile.getByRole('button', { name: 'Close settings', exact: true }).click();
      const launcher = page.getByRole('button', { name: 'Profile', exact: true });
      await launcher.click();
      menu = page.getByRole('menu', { name: 'Account', exact: true });
    }
    await assert.doesNotReject(menu.getByText(confirmedProfile.displayName, { exact: true }).waitFor());
    assert.equal(await menu.getByText(staleProfile.displayName, { exact: true }).count(), 0, 'the Account menu shows the POST-confirmed profile after stale current-profile reads');
    if (refreshScenario === 'focus') {
      assert.equal(confirmedRevisionRead, true, 'the focus case performs a fresh confirmed current-profile read after Save succeeds');
    }
  });
}

test('a stale focus refresh cannot replace a confirmed same-owner profile revision', () => runStaleSameOwnerProfileRevisionTest('focus'));
test('an Account-menu refresh cannot replace a confirmed same-owner profile revision', () => runStaleSameOwnerProfileRevisionTest('Account-menu'));

test('a same-owner focus refresh during pending Sign out submits once and settles as guest', async () => {
  const account = { id: 'same-owner-logout', name: 'Same owner logout', email: 'same-owner-logout@example.test', emailVerified: true };
  const profile = { displayName: 'Same owner logout', avatar: { kind: 'initials' }, revision: 'same-owner-logout-0001' };
  let releaseLogout;
  let notifyLogout;
  let notifyFocusRefresh;
  const logoutHeld = new Promise((resolve) => { releaseLogout = resolve; });
  const logoutStarted = new Promise((resolve) => { notifyLogout = resolve; });
  const focusRefreshStarted = new Promise((resolve) => { notifyFocusRefresh = resolve; });

  await withPage(async ({ page }) => {
    let currentCalls = 0;
    let logoutCalls = 0;
    let focusRequested = false;
    let logoutCanConfirm = false;
    await page.route('**/api/account/current', async (route) => {
      currentCalls += 1;
      if (focusRequested) {
        focusRequested = false;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account, profile }) });
        notifyFocusRefresh();
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: logoutCanConfirm ? null : account, profile: logoutCanConfirm ? undefined : profile }) });
    });
    await page.route('**/api/account/logout', async (route) => {
      logoutCalls += 1;
      assert.equal(route.request().postDataJSON().expectedAccountId, account.id, 'Sign out remains bound to the ready owner while focus refreshes');
      notifyLogout();
      await logoutHeld;
      logoutCanConfirm = true;
      await route.fulfill({ status: 204 });
    });

    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    const launcher = page.getByRole('banner').getByRole('button', { name: 'Profile', exact: true });
    await launcher.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    const editProfile = menu.getByRole('menuitem', { name: 'Edit profile', exact: true });
    await assert.doesNotReject(editProfile.waitFor());
    await editProfile.click();
    const settings = page.locator('#timetag-settings-panel');
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }));
    await assert.doesNotReject(settings.locator('#timetag-profile-account-panel').getByLabel('Display name', { exact: true }).waitFor());
    await launcher.click();
    await assert.doesNotReject(menu.waitFor({ state: 'visible' }));
    const signOut = menu.getByRole('menuitem', { name: 'Sign out', exact: true });
    await signOut.click();
    await logoutStarted;
    focusRequested = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await focusRefreshStarted;
    assert.equal(logoutCalls, 1, 'a focus refresh does not duplicate the pending Sign out submission');
    const pendingSignOut = menu.getByRole('menuitem', { name: 'Working…', exact: true });
    await assert.doesNotReject(pendingSignOut.waitFor());
    assert.equal(await pendingSignOut.isDisabled(), true, 'the pending Sign out control stays single-flight after the real focus read completes');

    releaseLogout();
    await assert.doesNotReject(menu.waitFor({ state: 'hidden' }));
    await assert.doesNotReject(page.getByRole('button', { name: 'Open profile', exact: true }).waitFor());
    assert.equal(logoutCalls, 1, 'the settled guest result has exactly one logout mutation');
    assert.ok(currentCalls >= 4, 'the initial, compact-profile, focus, and logout-confirmation reads each settle');
  });
});

test('compact Account contains long ready identity text without horizontal overflow', async () => {
  const longName = 'N'.repeat(180);
  const longEmail = `${'address'.repeat(22)}@example.test`;
  await withPage(async ({ page }) => {
    await page.route('**/api/account/current', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ account: { id: 'long-identity', name: longName, email: longEmail, emailVerified: true }, profile: { displayName: longName, avatar: { kind: 'initials' }, revision: 'long-identity-0001' } }),
    }));
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHeaderHydration(page);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await assert.doesNotReject(menu.getByText(longName, { exact: true }).waitFor());
    const identity = menu.getByText(longName, { exact: true }).locator('..');
    const identityName = identity.getByText(longName, { exact: true });
    assert.equal(await identityName.count(), 1, 'the ready account identity has one exact name element');
    assert.equal(await identity.getByText(longEmail, { exact: true }).count(), 1, 'the ready account identity pairs the exact long email with its exact name');
    const containment = await identityName.evaluate((name) => {
      const email = name.parentElement?.querySelector('small');
      const menuBox = name.closest('[role="menu"]')?.getBoundingClientRect();
      const nameBox = name.getBoundingClientRect();
      const emailBox = email?.getBoundingClientRect();
      return {
        hasEllipsis: getComputedStyle(name).textOverflow === 'ellipsis' && getComputedStyle(email).textOverflow === 'ellipsis',
        nameWithinMenu: Boolean(menuBox && nameBox.left >= menuBox.left && nameBox.right <= menuBox.right),
        emailWithinMenu: Boolean(menuBox && emailBox && emailBox.left >= menuBox.left && emailBox.right <= menuBox.right),
        pageDoesNotOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      };
    });
    assert.deepEqual(containment, { hasEllipsis: true, nameWithinMenu: true, emailWithinMenu: true, pageDoesNotOverflow: true }, 'the compact identity keeps long name and email within the menu and viewport');
  });
});

test('Email verification replaces a same-document obsolete fragment, posts only the fresh association, and ignores the stale response', async () => {
  await withPage(async ({ page }) => {
    let releaseObsolete;
    let notifyObsoleteRouteSettled;
    const obsoleteResponse = new Promise((resolve) => { releaseObsolete = resolve; });
    const obsoleteRouteSettled = new Promise((resolve) => { notifyObsoleteRouteSettled = resolve; });
    const posted = [];
    await page.route('**/api/account/verify', async (route) => {
      const body = route.request().postDataJSON();
      posted.push(body);
      if (posted.length === 1) {
        try {
          await obsoleteResponse;
          await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ state: 'verification-unavailable' }) });
        } finally {
          notifyObsoleteRouteSettled();
        }
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'verified' }) });
    });

    await page.goto(`${baseUrl}/verify-email#email=fixture-verify%40example.test&token=obsolete-token`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.location.hash === '');
    const verify = page.getByRole('button', { name: 'Verify email', exact: true });
    await verify.click();
    await assert.doesNotReject(page.getByRole('button', { name: 'Verifying…', exact: true }).waitFor());

    await page.evaluate(() => {
      window.location.hash = 'email=fixture-verify%40example.test&token=fresh-token';
    });
    await page.waitForFunction(() => window.location.hash === '');
    await assert.doesNotReject(verify.waitFor({ state: 'visible' }));
    await verify.click();
    await assert.doesNotReject(page.getByText('Email address verified.', { exact: true }).waitFor());
    assert.equal(posted.length, 2, 'each explicit confirmation produces one observed verify request');
    assert.equal(posted[0]?.token, 'obsolete-token', 'the initial explicit confirmation posts only the obsolete association');
    assert.equal(posted[1]?.token, 'fresh-token', 'the replacement fragment posts only the latest association');
    releaseObsolete();
    await obsoleteRouteSettled;
    await assert.doesNotReject(page.getByText('Email address verified.', { exact: true }).waitFor());
  }, { expectedFailedRequests: [['POST /api/account/verify', 1]] });
});

// A long valid email must remain contained before the user explicitly confirms its token.
test('Verify email keeps a long fragment address and explicit confirmation contained at 320px', async () => {
  let verificationPosts = 0;
  await withPage(async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.route('**/api/account/verify', (route) => {
      verificationPosts += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'verified' }) });
    });
    const localPart = 'a'.repeat(64);
    await page.goto(baseUrl + '/verify-email#email=' + encodeURIComponent(localPart + '@example.com') + '&token=contained-token', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.location.hash === '');

    const confirm = page.getByRole('button', { name: 'Verify email', exact: true });
    await assert.doesNotReject(confirm.waitFor());
    assert.equal(await confirm.isEnabled(), true, 'a valid fragment leaves the confirmation available');
    const layout = await page.locator('main').evaluate((main) => {
      const card = main.querySelector('section');
      const form = card?.querySelector('form');
      const message = form?.querySelector('p');
      const button = form?.querySelector('button');
      if (!(card instanceof HTMLElement) || !(form instanceof HTMLElement) || !(message instanceof HTMLElement) || !(button instanceof HTMLButtonElement)) throw new Error('Verification layout is incomplete');
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
      };
      return { viewportWidth: window.innerWidth, documentWidth: document.documentElement.scrollWidth, card: box(card), form: box(form), message: box(message), button: box(button) };
    });

    assert.equal(verificationPosts, 0, 'reading a fragment never submits verification automatically');
    assert.equal(layout.documentWidth, layout.viewportWidth, 'the verification page has no horizontal document overflow');
    assert.ok(layout.form.scrollWidth <= layout.form.clientWidth, 'the confirmation form has no horizontal overflow');
    assert.ok(layout.message.right <= layout.form.right + 0.5 && layout.message.left >= layout.form.left - 0.5, 'the long address stays inside the confirmation form');
    assert.ok(layout.button.right <= layout.card.right + 0.5 && layout.button.left >= layout.card.left - 0.5, 'the enabled confirmation remains visible inside the card');

    const verified = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/account/verify'
      && response.status() === 200);
    await confirm.click();
    await verified;
    await assert.doesNotReject(page.getByText('Email address verified.', { exact: true }).waitFor());
    assert.equal(verificationPosts, 1, 'verification posts exactly once after the explicit confirmation');
  });
});
