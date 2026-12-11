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

test('Escape closes Settings from its initial heading or focused settings controls without losing the planner search', async () => {
  await withPage(async (page) => {
    const trigger = page.getByRole('button', { name: 'Settings', exact: true });
    const search = page.getByLabel('Search tasks', { exact: true });
    await search.fill('Keep this search after Settings closes');

    let settings = await openSettings(page);
    const initialHeading = settings.locator('#timetag-settings-page-title');
    await page.waitForFunction((element) => document.activeElement === element, await initialHeading.elementHandle());
    assert.equal(await initialHeading.evaluate((element) => document.activeElement === element), true, 'Settings initially focuses its page heading');
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape from the initial heading returns focus to the Settings launcher');
    assert.equal(await search.inputValue(), 'Keep this search after Settings closes', 'the hidden planner search draft survives closing Settings');

    settings = await openSettings(page);
    const general = settings.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'General', exact: true });
    await general.focus();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape from focused Settings navigation returns to the launcher');

    settings = await openSettings(page);
    const back = settings.getByRole('button', { name: 'Back to tasks', exact: true });
    await back.focus();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape from the Back control returns to the launcher');

    settings = await openSettings(page);
    await openSettingsSection(settings, 'General');
    const language = settings.getByRole('combobox', { name: 'Interface language', exact: true });
    await language.click();
    await settings.getByRole('listbox', { name: 'Interface language', exact: true }).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await settings.getByRole('listbox', { name: 'Interface language', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await settings.isVisible(), true, 'Escape first dismisses the nested language picker instead of Settings');
    assert.equal(await language.evaluate((element) => document.activeElement === element), true, 'dismissing the nested picker keeps its trigger as focus owner');
  });
});

test('Settings closes an active planner popup and owns keyboard focus through theme, lists, and sounds destinations', async () => {
  await withPage(async (page) => {
    const sort = page.getByRole('button', { name: 'Created: newest', exact: true });
    await sort.focus();
    await page.keyboard.press('ArrowDown');
    const sortMenu = page.getByRole('menu');
    await sortMenu.waitFor({ state: 'visible' });
    const firstSortAction = sortMenu.getByRole('menuitem').first();
    await page.waitForFunction((element) => document.activeElement === element, await firstSortAction.elementHandle());

    const settingsTrigger = page.getByRole('button', { name: 'Settings', exact: true });
    await settingsTrigger.focus();
    await page.keyboard.press('Enter');
    const settings = page.locator('#timetag-settings-panel');
    await settings.waitFor({ state: 'visible' });
    const settingsHeading = settings.locator('#timetag-settings-page-title');
    await page.waitForFunction((element) => document.activeElement === element, await settingsHeading.elementHandle());
    await sortMenu.waitFor({ state: 'hidden' });
    await page.keyboard.press('Control+k');
    assert.equal(await page.locator('input[aria-label="Search tasks"]').evaluate((element) => document.activeElement === element), false, 'opening Settings disables planner keyboard shortcuts rather than sending focus into its hidden search');

    const themeTrigger = page.getByRole('button', { name: /^Change theme\. Current theme:/ });
    await themeTrigger.focus();
    await page.keyboard.press('Enter');
    const themeMenu = page.getByRole('menu', { name: 'Choose planner style', exact: true });
    await themeMenu.waitFor({ state: 'visible' });
    await page.waitForFunction((element) => element.contains(document.activeElement), await themeMenu.elementHandle());
    await settings.waitFor({ state: 'hidden' });

    const reopened = await openSettings(page);
    await openSettingsSection(reopened, 'General');
    await reopened.getByRole('button', { name: 'Manage lists', exact: true }).click();
    const listsHeading = reopened.locator('#timetag-settings-page-title');
    await page.waitForFunction((element) => document.activeElement === element, await listsHeading.elementHandle());
    assert.match(await listsHeading.textContent(), /^Lists$/, 'managing lists announces the destination before its controls');

    await openSettingsSection(reopened, 'Notifications');
    const configureSounds = reopened.getByRole('link', { name: 'Configure sounds', exact: true });
    await configureSounds.click();
    const audioHeading = reopened.locator('#timetag-audio-controls');
    await page.waitForFunction((element) => document.activeElement === element, await audioHeading.elementHandle());
    assert.match(await audioHeading.textContent(), /^TimeTag sounds$/, 'Configure sounds moves focus to the audio settings heading');
  });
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

test('a failed newest locked language choice stays optimistic, reports its failure, then recovers from a peer success', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => new Promise((acquired) => {
      const storage = Object.getPrototypeOf(window.localStorage);
      const setItem = storage.setItem;
      let release;
      let failEnglish = true;
      storage.setItem = function(key, value) {
        if (key === 'timetag-language' && value === 'en' && failEnglish) {
          failEnglish = false;
          throw new DOMException('blocked English write', 'QuotaExceededError');
        }
        return setItem.call(this, key, value);
      };
      window.__timetagLanguageRace = {
        release: () => release(),
        peerEnglish: () => {
          setItem.call(window.localStorage, 'timetag-language', 'en');
          window.dispatchEvent(new StorageEvent('storage', { key: 'timetag-language', storageArea: window.localStorage }));
        },
      };
      void navigator.locks.request('timetag-tasks', async () => {
        acquired();
        await new Promise((resolve) => { release = resolve; });
      });
    }));

    const dialog = await openSettings(page);
    await openSettingsSection(dialog, 'General');
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    await dialog.getByRole('combobox', { name: 'Язык интерфейса', exact: true }).click();
    await page.getByRole('option', { name: 'Английский', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    await page.evaluate(() => window.__timetagLanguageRace.release());

    const error = dialog.getByRole('status').filter({ hasText: 'Your language choice couldn’t be saved.' });
    await error.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', 'the failed latest choice remains optimistic rather than reverting to the earlier Russian write');

    await page.evaluate(() => window.__timetagLanguageRace.peerEnglish());
    await error.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', 'a later durable peer confirmation clears only the legitimate failure');
  });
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
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor({ state: 'visible' });
  });
});
