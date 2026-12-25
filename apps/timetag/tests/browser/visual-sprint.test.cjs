const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must be an isolated loopback origin and cannot target the normal :3003 development server.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 }, language = 'en-US', initScript } = {}) {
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
  if (initScript) await page.addInitScript(initScript);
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
  let trigger = page.getByRole('button', { name: 'Settings', exact: true });
  if (!await trigger.isVisible()) {
    const account = page.getByRole('button', { name: /^(Open profile|Profile)$/ });
    await account.click();
    const menu = page.getByRole('menu', { name: 'Account', exact: true });
    await menu.waitFor({ state: 'visible' });
    trigger = menu.getByRole('menuitem', { name: 'Settings', exact: true });
  }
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
        assert.equal(await navigation.getByRole('button').count(), 7, 'desktop navigation exposes all functional Settings sections');
        await openSettingsSection(dialog, 'Timers');
      } else {
        await dialog.getByRole('button', { name: 'All sections', exact: true }).click();
        for (const name of ['General', 'Timers', 'Notifications', 'Appearance', 'Data & backup', 'Lists', 'Profile']) {
          assert.equal(await dialog.getByRole('button', { name, exact: true }).count(), 1, `narrow Settings exposes ${name}`);
        }
        await dialog.getByRole('button', { name: 'Timers', exact: true }).click();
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
      if (viewport.width <= 640) {
        await dialog.getByRole('button', { name: 'All sections', exact: true }).click();
        await dialog.getByRole('button', { name: 'Back to tasks', exact: true }).click();
      } else {
        await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
      }
      await dialog.waitFor({ state: 'hidden' });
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
    const sort = page.getByRole('button', { name: /^Sort: / });
    await sort.focus();
    await page.keyboard.press('ArrowDown');
    const sortMenu = page.getByRole('menu');
    await sortMenu.waitFor({ state: 'visible' });
    const firstSortAction = sortMenu.locator('[role="menuitemradio"], [role="menuitem"]').first();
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
    assert.equal(await reopened.getByRole('link', { name: 'Configure sounds', exact: true }).count(), 0, 'Notifications no longer duplicates its event-specific sound routes with a generic bottom link');
    const timerRoute = reopened.getByRole('button', { name: 'Configure sounds for Timer ends', exact: true });
    await timerRoute.click();
    const timerSound = reopened.getByLabel('Timer ends sound', { exact: true });
    await page.waitForFunction((element) => document.activeElement === element, await timerSound.elementHandle());
    assert.equal(await timerSound.evaluate((element) => document.activeElement === element), true, 'the Timer event route focuses its matching Sounds control');
  });
});

test('the signed-out header opens its accessible account dialog directly on desktop and through the compact guest menu on narrow widths', async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 800 }]) {
    await withPage(async (page) => {
      const header = page.locator('.timetag-header');
      assert.equal(await header.getByRole('button', { name: 'Sign in', exact: true }).count(), 0, 'the header no longer exposes separate sign-in buttons');
      assert.equal(await header.getByRole('button', { name: 'Sign up', exact: true }).count(), 0, 'the header no longer exposes separate sign-up buttons');
      const launcher = header.getByRole('button', { name: 'Open profile', exact: true });
      await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await launcher.elementHandle());
      await launcher.click();
      const dialog = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
      if (viewport.width <= 480) {
        const accountMenu = page.getByRole('menu', { name: 'Account', exact: true });
        await accountMenu.waitFor({ state: 'visible' });
        await accountMenu.getByRole('menuitem', { name: /^Sign in/ }).click();
      } else {
        assert.equal(await page.getByRole('menu', { name: 'Account', exact: true }).count(), 0, 'desktop activation does not stage through the guest menu');
      }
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

test('a later rejected language choice survives a delayed notification from an already committed reset', async () => {
  await withPage(async (page) => {
    const settings = await openSettings(page);
    await openSettingsSection(settings, 'Data & backup');
    const dangerZone = settings.locator('details').first();
    if (!await dangerZone.evaluate((element) => element.open)) await dangerZone.locator('summary').click();
    await settings.getByRole('button', { name: 'Reset settings', exact: true }).click();
    const reset = page.getByRole('dialog', { name: 'Restore default settings?', exact: true });
    await reset.getByRole('button', { name: 'Reset settings', exact: true }).click();
    await page.waitForFunction(() => localStorage.getItem('timetag-language') === null);
    await page.waitForFunction(() => window.__timetagDelayedReset.events().length > 0);

    await openSettingsSection(settings, 'General');
    await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    const error = settings.getByRole('status').filter({ hasText: 'Не удалось сохранить выбор языка.' });
    await error.waitFor({ state: 'visible' });

    await page.evaluate(() => window.__timetagDelayedReset.release());
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'ru', 'a reset notification that predates the rejected selection cannot replace its optimistic locale');
    assert.equal(await error.isVisible(), true, 'the rejected later selection remains visibly unsaved after the stale reset notification');
  }, {
    initScript: () => {
      const nativeDispatch = window.dispatchEvent.bind(window);
      const delayed = [];
      let holdResetNotifications = true;
      window.dispatchEvent = (event) => {
        if (holdResetNotifications && event.type === 'timetag-planner-storage-change') {
          delayed.push(event);
          return true;
        }
        return nativeDispatch(event);
      };
      const storage = Object.getPrototypeOf(window.localStorage);
      const setItem = storage.setItem;
      storage.setItem = function(key, value) {
        if (key === 'timetag-language' && value === 'ru')
          throw new DOMException('blocked Russian write', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
      window.__timetagDelayedReset = {
        events: () => delayed,
        release: () => {
          holdResetNotifications = false;
          delayed.splice(0).forEach((event) => nativeDispatch(event));
        },
      };
    },
  });
});

test('only a matching peer save clears a rejected language export block', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => new Promise((acquired) => {
      let release;
      window.__timetagLanguagePeerExport = { release: () => release(), storageEvents: 0 };
      window.addEventListener('storage', (event) => {
        if (event.key === 'timetag-language') window.__timetagLanguagePeerExport.storageEvents += 1;
      });
      void navigator.locks.request('timetag-tasks', async () => {
        acquired();
        await new Promise((resolve) => { release = resolve; });
      });
    }));

    const settings = await openSettings(page);
    await openSettingsSection(settings, 'General');
    await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await settings.getByRole('combobox', { name: 'Язык интерфейса', exact: true }).click();
    await page.getByRole('option', { name: 'Английский', exact: true }).click();
    await page.evaluate(() => window.__timetagLanguagePeerExport.release());
    await settings.getByRole('status').filter({ hasText: 'Your language choice couldn’t be saved.' }).waitFor({ state: 'visible' });

    await openSettingsSection(settings, 'Data & backup');
    const backup = () => settings.getByRole('button', { name: /Download TimeTag backup|Скачать резервную копию/ });
    const exportError = settings.getByRole('alert');
    let downloads = 0;
    const countDownload = () => { downloads += 1; };
    page.on('download', countDownload);
    try {
      await backup().click();
      await exportError.waitFor({ state: 'visible' });
      assert.equal(downloads, 0, 'a rejected local language choice makes export fail closed');

      // Seed the peer's initial locale without delivering a same-document
      // storage event: the next peer save must be the first observable
      // competing intent in this tab.
      await page.evaluate(() => localStorage.setItem('timetag-language', 'en'));
      const peer = await page.context().newPage();
      try {
        await peer.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
        await peer.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        const peerSettings = await openSettings(peer);
        await openSettingsSection(peerSettings, 'General');
        await peerSettings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
        await peer.getByRole('option', { name: 'Russian', exact: true }).click();
        await page.waitForFunction(() => window.__timetagLanguagePeerExport.storageEvents === 1);
        await backup().click();
        await exportError.waitFor({ state: 'visible' });
        assert.equal(downloads, 0, 'a different peer language does not clear the rejected English write intent');

        await peerSettings.getByRole('combobox', { name: 'Язык интерфейса', exact: true }).click();
        await peer.getByRole('option', { name: 'Английский', exact: true }).click();
        await page.waitForFunction(() => window.__timetagLanguagePeerExport.storageEvents === 2);
        const download = page.waitForEvent('download', { timeout: 5_000 });
        await backup().click();
        await download;
        assert.ok(downloads >= 1, 'the matching durable peer save makes the current backup eligible again');
      } finally {
        await peer.close();
      }
    } finally {
      page.off('download', countDownload);
    }
  }, {
    initScript: () => {
      const storage = Object.getPrototypeOf(window.localStorage);
      const setItem = storage.setItem;
      let failEnglish = true;
      storage.setItem = function(key, value) {
        if (key === 'timetag-language' && value === 'en' && failEnglish) {
          failEnglish = false;
          throw new DOMException('blocked English write', 'QuotaExceededError');
        }
        return setItem.call(this, key, value);
      };
    },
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

test('the compact composer Options control follows the selected interface language', async () => {
  await withPage(async (page) => {
    const englishOptions = page.getByRole('button', { name: 'Show options', exact: true });
    await englishOptions.click();
    await page.getByRole('region', { name: 'Task options', exact: true }).waitFor();
    await page.getByRole('region', { name: 'Task options', exact: true }).getByRole('button', { name: 'Hide options', exact: true }).filter({ hasText: 'Hide options' }).click();

    const settings = await openSettings(page);
    await openSettingsSection(settings, 'General');
    await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    await settings.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();

    await page.getByRole('button', { name: 'Показать параметры', exact: true }).click();
    await page.getByRole('region', { name: 'Параметры задачи', exact: true }).waitFor();
    await page.getByRole('region', { name: 'Параметры задачи', exact: true }).getByRole('button', { name: 'Свернуть параметры', exact: true }).filter({ hasText: 'Свернуть параметры' }).click();
  });
});

test('mobile navigation/actions and the 760px search toolbar remain reachable without horizontal overflow', async () => {
  for (const viewport of [{ width: 390, height: 740 }, { width: 760, height: 800 }]) {
    await withPage(async (page) => {
      const workspaceTabs = page.getByRole('tablist', { name: 'Lists', exact: true });
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      const compact = viewport.width <= 640;
      const tools = page.getByRole(compact ? 'navigation' : 'group', { name: 'Task tools', exact: true });
      await assert.doesNotReject(workspaceTabs.waitFor());
      if (compact) {
        await tools.getByRole('button', { name: 'Search', exact: true }).waitFor();
        assert.equal(await search.isVisible(), false, 'compact Search starts collapsed');
      } else {
        await assert.doesNotReject(search.waitFor());
      }
      assert.equal(await tools.getByRole('button', { name: 'Filter', exact: true }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: /^Pinned · 0$/ }).isVisible(), false, 'empty Pinned has no disclosure');
      assert.equal(await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'planner layout does not cause page-level horizontal overflow');
    }, { viewport });
  }
});

test('Deadline keeps exact date and time in its own picker while Options retains the separate task-context date entry', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
    const deadlineTrigger = page.getByRole('button', { name: /^Deadline:/ });
    await deadlineTrigger.click();
    const outer = page.getByRole('dialog', { name: 'Deadline', exact: true });
    const custom = outer.getByRole('button', { name: 'Choose a date and time…', exact: true });
    await custom.click();
    const picker = page.getByRole('dialog', { name: 'Deadline date and time', exact: true });
    await assert.doesNotReject(picker.waitFor());
    await picker.getByRole('button', { name: 'Set deadline', exact: true }).click();
    assert.equal(await outer.isVisible(), true, 'applying a date closes only the nested editor');
    await page.waitForFunction((element) => document.activeElement === element, await custom.elementHandle());
    await page.keyboard.press('Escape');
    await page.waitForFunction((element) => document.activeElement === element, await deadlineTrigger.elementHandle());
    await page.getByLabel('Show options', { exact: true }).click();
    const options = page.locator('#task-composer-details');
    await options.waitFor({ state: 'visible' });
    assert.equal(await options.locator('#task-composer-date-time').count(), 1, 'Options retains its approved task-context date/time launcher, separate from the deadline preset picker');
    assert.equal(await options.getByRole('button', { name: 'Timer mode', exact: true }).count(), 0, 'mode selection is not duplicated in Options');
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
