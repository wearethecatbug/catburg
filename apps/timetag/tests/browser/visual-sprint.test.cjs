const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be an isolated loopback origin and cannot target the normal :3003 development server.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 }, language = 'en-US' } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: language });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openSettings(page) {
  const trigger = page.getByRole('button', { name: 'Settings', exact: true });
  const dialog = page.locator('#timetag-settings-panel');
  for (let attempt = 0; attempt < 3 && !await dialog.isVisible(); attempt += 1) {
    await trigger.click();
    await dialog.waitFor({ state: 'visible', timeout: 1000 }).catch(() => undefined);
  }
  await dialog.waitFor({ state: 'visible' });
  return dialog;
}

async function openSettingsSection(dialog, label) {
  const navigation = dialog.getByRole('navigation');
  await navigation.getByRole('button', { name: label, exact: true }).click();
}

test('Settings presents one selected section and reachable Timer subnavigation at desktop and narrow widths', async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 430, height: 800 }]) {
    await withPage(async (page) => {
      const dialog = await openSettings(page);
      assert.equal(await page.getByRole('dialog', { name: 'Settings', exact: true }).count(), 0, 'Settings is a workspace region, not a modal dialog');
      const navigation = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
      if (await navigation.isVisible()) {
        assert.equal(await navigation.getByRole('button').count(), 8, 'desktop navigation exposes all functional Settings sections');
        await openSettingsSection(dialog, 'Timers');
      } else {
        const sectionPicker = dialog.getByRole('combobox', { name: 'Settings section', exact: true });
        assert.equal(await sectionPicker.locator('option').count(), 8, 'narrow Settings exposes every functional section through its picker');
        await sectionPicker.selectOption({ label: 'Timers' });
      }
      const timerTabs = dialog.getByRole('tablist', { name: 'Timer settings', exact: true });
      await assert.doesNotReject(timerTabs.waitFor());
      assert.deepEqual(await timerTabs.getByRole('tab').allTextContents(), ['Behavior', 'Timer', 'Pomodoro', 'Deadline']);
      await timerTabs.getByRole('tab', { name: 'Timer', exact: true }).click();
      assert.equal(await timerTabs.getByRole('tab', { name: 'Timer', exact: true }).getAttribute('aria-selected'), 'true');
      assert.equal(await dialog.locator('#timetag-timer-duration-panel').isVisible(), true);
      const box = await dialog.boundingBox();
      assert.ok(box && box.width <= viewport.width && box.height <= viewport.height, 'Settings stays within the active viewport');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Settings causes no document-level horizontal overflow');
    }, { viewport });
  }
});

test('the signed-out round header account launcher opens a standalone accessible account dialog at desktop and narrow widths', async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 800 }]) {
    await withPage(async (page) => {
      const header = page.locator('.timetag-header');
      assert.equal(await header.getByRole('button', { name: 'Sign in', exact: true }).count(), 0, 'the header no longer exposes separate sign-in buttons');
      assert.equal(await header.getByRole('button', { name: 'Sign up', exact: true }).count(), 0, 'the header no longer exposes separate sign-up buttons');
      const launcher = header.getByRole('button', { name: 'Open profile', exact: true });
      await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
      await launcher.click();
      const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
      await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
      const access = dialog.getByRole('tablist', { name: 'Open profile', exact: true });
      const signIn = access.getByRole('tab', { name: 'Sign in', exact: true });
      const signUp = access.getByRole('tab', { name: 'Sign up', exact: true });
      assert.equal(await signIn.getAttribute('aria-selected'), 'true', 'sign in is the default dialog tab');
      assert.equal(await dialog.getByLabel('Name', { exact: true }).count(), 0, 'sign in does not solicit a registration name');
      await signUp.click();
      assert.equal(await signUp.getAttribute('aria-selected'), 'true');
      const name = dialog.getByLabel('Name', { exact: true });
      await assert.doesNotReject(name.waitFor());
      assert.equal(await name.getAttribute('maxlength'), '80', 'registration name is constrained to the approved persisted bound');
      const password = dialog.getByLabel('Password', { exact: true });
      assert.equal(await password.getAttribute('type'), 'password');
      await dialog.getByRole('button', { name: 'Show password', exact: true }).click();
      assert.equal(await password.getAttribute('type'), 'text', 'the account dialog exposes password reveal');
      const box = await dialog.boundingBox();
      assert.ok(box && box.width <= viewport.width && box.height <= viewport.height, 'the account dialog stays within its active viewport');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await launcher.evaluate((element) => document.activeElement === element), true, 'Escape restores focus to the profile launcher');
    }, { viewport });
  }
});

test('language selection applies immediately to html and selected navigation text, then persists through Settings', async () => {
  await withPage(async (page) => {
    const dialog = await openSettings(page);
    await openSettingsSection(dialog, 'General');
    const language = dialog.getByRole('combobox', { name: 'Interface language', exact: true });
    await language.click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    await assert.doesNotReject(dialog.getByRole('navigation', { name: 'Разделы настроек', exact: true }).waitFor());
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Основные', exact: true }).waitFor());
    await openSettingsSection(dialog, 'Основные');
    assert.match(await dialog.getByRole('combobox', { name: 'Язык интерфейса', exact: true }).textContent(), /^Русский/);
    await dialog.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
    const launcher = page.getByRole('button', { name: 'Открыть профиль', exact: true });
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
    await launcher.click();
    const account = page.getByRole('dialog', { name: 'Аккаунт TimeTag', exact: true });
    await assert.doesNotReject(account.waitFor({ state: 'visible' }));
    const access = account.getByRole('tablist', { name: 'Открыть профиль', exact: true });
    assert.equal(await access.getByRole('tab', { name: 'Вход', exact: true }).getAttribute('aria-selected'), 'true', 'Russian account access also starts at sign in');
    await access.getByRole('tab', { name: 'Регистрация', exact: true }).click();
    await assert.doesNotReject(account.getByLabel('Имя', { exact: true }).waitFor());
  });
});

test('keyboard selection changes the language after a closed Russian picker', async () => {
  await withPage(async (page) => {
    const dialog = await openSettings(page);
    await openSettingsSection(dialog, 'General');
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');

    const russianPicker = dialog.getByRole('combobox', { name: 'Язык интерфейса', exact: true });
    await russianPicker.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    assert.equal(await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).isVisible(), true);
  });
});
