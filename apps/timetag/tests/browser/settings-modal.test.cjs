const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { appRoot, loadTypeScriptModule } = require('../helpers/load-typescript-module.cjs');
const { readSyncState } = loadTypeScriptModule(path.join(appRoot, 'src', 'features', 'sync', 'storage.ts'));
const { chromium } = require('playwright');

// Run against a local TimeTag URL. The caller supplies Playwright and Chrome;
// neither browser automation dependency is part of the app's dependency set.
const baseUrl = process.env.TIMETAG_E2E_URL;

if (!baseUrl) {
  throw new Error('TIMETAG_E2E_URL must name the disposable local TimeTag server to test.');
}

const faviconUrl = new URL('/favicon.ico', baseUrl).href;
// Same short, decodable MP3 fixture used by the portable-backup contract test.
// It is supplied to Chromium in memory; no fixture file is generated in the checkout.
const AUDIO_RACE_MP3 = Buffer.from('SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/+0DAAAAAAAAAAAAAAAAAAAAAAABYaW5nAAAADwAAAAYAAAUwAJubm5ubm5ubm5ubm5ubm5uvr6+vr6+vr6+vr6+vr6+vr8PDw8PDw8PDw8PDw8PDw8PX19fX19fX19fX19fX19fX1+vr6+vr6+vr6+vr6+vr6+vr/////////////////////wAAAABMYXZjNjMuMS4AAAAAAAAAAAAAAAAkBBQAAAAAAAAFMOeJw3wAAAAAAP/7sMQAAAOoIV20MAApCAyrvzLQAAAQAE9eAAAA7u7ucRwMDAwMDFnmQABwmOHj/8AAEeDYENnAHAIAOBQAAAAAAHSYlpWXJuJbIU9fw7mKIYUDYlAic6QHWE/oTUFd8J6O4Yb8LsSI9Rw/5kXi8ia/CQNFVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQD4cH7QAAAAmZmAEi8dKh6sLwGxSDZWtFN4AABfggCKykxBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAgA8AAAAAAVeBcJKinwKBFaTEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqgAI4PAAAAAACWWBcElQAH4NAAAp92Gg7tVMQU1FMy4xMDBVVVVVVVUAx2B7wAAAAP96BBKEwEOwNiQlnyehUjy4EJm4A4AoAoAAAAAGlU6xIXSyi0Ii5wwGIQKYDZcUG1pMYqTY/Aucy7/QhWgAkAcGcEYFUJQQAAAAAABLechgymAv8wYszZwKES5v+FBLGIYbH/gaVMBiiaJew4ILSg2gomKHBs+H7hsgntaLJeIVFzDQG8Lj1K/Jw4WUi8a//m4YGjFMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQxOaCwyQncdzAgCgdA264ApyFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xDE3wPBnBt1wB0kqBODboADpJVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7EMTigMGwG3XAFORoKoOuOAWklFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQxPgAAuQlbdSwACixhet7MnAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xDE/4AK+J9b+aoQCAAANIOAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==', 'base64');

// Settings regressions are auth-independent: default to a signed-out fixture so
// optional local auth configuration cannot alter unrelated keyboard assertions.
async function withPage(run, { fixedTime, clock = false, hasTouch = false, initScript, initScriptArg, accountFixture = null } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', hasTouch });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const errorResponses = [];
  const allowedFavicon404s = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    const isExpectedFavicon404 = message.location().url === faviconUrl
      && message.text().includes('404');
    if (message.type() === 'error' && !isExpectedFavicon404) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  page.on('response', (response) => {
    if (response.request().method() === 'GET' && response.url() === faviconUrl && response.status() === 404) {
      allowedFavicon404s.push(response.url());
    } else if (response.status() >= 400) {
      errorResponses.push(`${response.status()} ${response.url()}`);
    }
  });

  try {
    if (initScript) await page.addInitScript(initScript, initScriptArg);
    if (accountFixture !== undefined) {
      await page.route('**/api/account/current', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ account: accountFixture }),
      }));
    }
    if (clock) await page.clock.install({ time: fixedTime ?? new Date('2035-01-01T00:00:00Z') });
    if (fixedTime !== undefined && !clock) await page.clock.setFixedTime(fixedTime);
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(errorResponses, [], `unexpected HTTP errors: ${errorResponses.join('\n')}`);
    assert.ok(allowedFavicon404s.length <= 1, `favicon 404 must occur at most once: ${allowedFavicon404s.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openSettings(page, { section, timerTab, notificationTab } = {}) {
  const directTrigger = page.getByRole('button', { name: /^(Settings|Настройки)$/ });
  let trigger = directTrigger;
  let returnFocus = directTrigger;
  const width = await page.evaluate(() => window.innerWidth);
  if (width <= 480) {
    const accountLauncher = page.getByRole('button', { name: /^(Open profile|Profile|Открыть профиль|Профиль)$/ });
    await directTrigger.waitFor({ state: 'hidden' });
    await accountLauncher.waitFor({ state: 'visible' });
    await accountLauncher.click();
    const accountMenu = page.getByRole('menu', { name: /^(Account|Аккаунт)$/ });
    await assert.doesNotReject(accountMenu.waitFor({ state: 'visible' }));
    trigger = accountMenu.getByRole('menuitem', { name: /^(Settings|Настройки)$/ });
    returnFocus = accountLauncher;
  } else {
    await directTrigger.waitFor({ state: 'visible' });
  }
  await trigger.click();
  const dialog = page.locator('section#timetag-settings-panel[aria-label="Settings"], section#timetag-settings-panel[aria-label="Настройки"]');
  await assert.doesNotReject(dialog.waitFor({ state: 'visible' }));
  if (section) await selectSettingsSection(dialog, section);
  if (timerTab) await selectTimerSettingsTab(dialog, timerTab);
  if (notificationTab) await selectNotificationSettingsTab(dialog, notificationTab);
  return { dialog, trigger: returnFocus };
}

async function selectSettingsSection(dialog, name) {
  const navigation = dialog.getByRole('navigation', { name: /^(Settings sections|Разделы настроек)$/ });
  if (await navigation.isVisible()) {
    await navigation.getByRole('button', { name, exact: true }).click();
    return;
  }
  const title = dialog.locator('#timetag-settings-page-title');
  if (await title.textContent() === name) return;
  const allSections = dialog.getByRole('button', { name: /^(All sections|Все разделы)$/ });
  if (await allSections.isVisible()) await allSections.click();
  await dialog.getByRole('button', { name, exact: true }).click();
}

async function selectTimerSettingsTab(dialog, name) {
  await selectSettingsSection(dialog, 'Timers');
  await dialog.getByRole('tablist', { name: 'Timer settings', exact: true })
    .getByRole('tab', { name, exact: true }).click();
}

async function selectNotificationSettingsTab(dialog, name) {
  await selectSettingsSection(dialog, 'Notifications');
  await dialog.getByRole('tablist', { name: 'Notifications', exact: true })
    .getByRole('tab', { name, exact: true }).click();
}

async function withHeldPlannerLock(page, queueWrites) {
  await page.evaluate(() => new Promise((acquired) => {
    let release;
    window.__timetagTestPlannerLock = { release() { release(); } };
    void navigator.locks.request('timetag-tasks', async () => {
      acquired();
      await new Promise((resolve) => { release = resolve; });
    });
  }));
  try {
    return await queueWrites();
  } finally {
    await page.evaluate(() => {
      window.__timetagTestPlannerLock.release();
      delete window.__timetagTestPlannerLock;
    });
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
  }
}

async function queuePlannerLockGate(page, fixtureName) {
  await page.evaluate((name) => {
    let release;
    window[name] = {
      acquired: false,
      release() { release(); },
    };
    void navigator.locks.request('timetag-tasks', async () => {
      window[name].acquired = true;
      await new Promise((resolve) => { release = resolve; });
    });
  }, fixtureName);
}

async function waitForPlannerLockGate(page, fixtureName) {
  await page.waitForFunction((name) => window[name]?.acquired === true, fixtureName);
}

async function releasePlannerLockGate(page, fixtureName) {
  await page.evaluate((name) => {
    window[name].release();
    delete window[name];
  }, fixtureName);
}

async function drainPlannerLock(page) {
  await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
}

function installNotificationPermissionFixture({ permission, requestResult = permission, language, unsupported = false }) {
  if (language) localStorage.setItem('timetag-language', language);
  if (unsupported) {
    delete window.Notification;
    return;
  }

  let currentPermission = permission;
  let requestCount = 0;
  class FixtureNotification {
    static get permission() {
      return currentPermission;
    }

    static async requestPermission() {
      requestCount += 1;
      currentPermission = requestResult;
      return currentPermission;
    }
  }
  Object.defineProperty(window, 'Notification', { configurable: true, value: FixtureNotification });
  window.__timetagNotificationPermissionFixture = {
    requestCount: () => requestCount,
    set: (next) => { currentPermission = next; },
  };
}

async function profileTabStops(dialog) {
  const tabs = dialog.getByRole('tablist', { name: 'Profile settings', exact: true });
  const account = tabs.getByRole('tab', { name: 'Account', exact: true });
  const security = tabs.getByRole('tab', { name: 'Security', exact: true });
  await assert.doesNotReject(dialog.getByRole('group', { name: 'Open profile', exact: true }).waitFor());
  const access = dialog.getByRole('group', { name: 'Open profile', exact: true });
  return [
    account,
    access.getByRole('button', { name: 'Sign in', exact: true }),
    access.getByRole('button', { name: 'Register', exact: true }),
    dialog.getByLabel('Email', { exact: true }),
    dialog.getByLabel('Password', { exact: true }),
    dialog.getByRole('button', { name: 'Sign in', exact: true }).last(),
    security,
  ];
}

async function afterAnimationFrames(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

function appearanceThemeControl(dialog, name) {
  return dialog.getByRole('radio', { name, exact: true });
}

function taskSpacingControl(dialog, name) {
  return dialog.getByRole('radio', { name, exact: true });
}

function animationsControl(dialog) {
  return dialog.getByRole('checkbox', { name: /Subtle animations/ });
}

async function chooseSettingsRadio(radio) {
  await radio.locator('xpath=ancestor::label[1]').click();
}

function doneStatusControl(page) {
  return page.getByRole('button', { name: /^Completed\b/ });
}

function completionReceipt(page, title) {
  return page.locator('.timetag-toast-card').filter({ hasText: new RegExp(`${title}.*moved to Completed`) });
}

async function createActiveTask(page, title) {
  await composerTaskTitleControl(page).fill(title);
  await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = visibleTaskRow(page, title);
  await assert.doesNotReject(row.waitFor());
  return row;
}

function generalAutoStartControl(dialog) {
  return dialog.getByRole('checkbox', { name: /Start new timers automatically/ });
}

function runtimeControls(dialog) {
  return {
    one: dialog.getByRole('radio', { name: 'One timer', exact: true }),
    multiple: dialog.getByRole('radio', { name: 'Multiple timers', exact: true }),
  };
}

async function enabledTabStops(...controls) {
  const result = [];
  for (const control of controls) {
    const count = await control.count();
    assert.ok(count <= 1, `expected at most one semantic control, found ${count}`);
    if (count === 1 && !await control.isDisabled()) result.push(control);
  }
  return result;
}

async function notificationAndAudioTabStops(dialog) {
  const notifications = dialog.locator('section[aria-labelledby="timetag-settings-notifications"]');
  const eventControls = (label) => {
    const event = notifications.getByText(label, { exact: true }).locator('xpath=ancestor::fieldset[1]');
    return [
      event.getByRole('checkbox', { name: 'In-app message', exact: true }),
      event.getByRole('checkbox', { name: 'In-app sound', exact: true }),
      event.getByRole('checkbox', { name: 'System notification', exact: true }),
    ];
  };
  const audioControls = (label) => [
    dialog.getByLabel(`${label} sound`, { exact: true }),
    dialog.getByRole('button', { name: `Preview ${label} sound`, exact: true }),
    dialog.getByLabel(`Add an MP3 sound for ${label}`, { exact: true }),
  ];

  return enabledTabStops(
    ...eventControls('Timer ends'),
    ...eventControls('Pomodoro break ends'),
    ...eventControls('Reminder due'),
    notifications.getByRole('button', { name: 'Enable system notifications', exact: true }),
    notifications.getByLabel('Quiet ordinary reminders during Pomodoro work', { exact: true }),
    dialog.getByLabel('Mute all TimeTag sounds', { exact: true }),
    dialog.getByLabel('TimeTag sound volume', { exact: true }),
    ...audioControls('Timer ends'),
    ...audioControls('Pomodoro break ends'),
    ...audioControls('Reminder due'),
  );
}

function presetControls(dialog) {
  const durationGroup = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
  const pomodoroGroup = dialog.getByRole('group', { name: 'Presets shown in the Pomodoro menu', exact: true });
  const deadlineGroup = dialog.getByRole('group', { name: 'Quick deadline options', exact: true });
  return [
    dialog.getByRole('tabpanel', { name: 'Presets', exact: true }).getByLabel('Default timer duration', { exact: true }),
    ...['5 min', '10 min', '15 min', '30 min', '45 min', '1 hour', '1 day', '5 days'].map((label) => durationGroup.getByLabel(`${label} visible`, { exact: true })),
    dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true }),
    ...['Classic (1×25)', 'Focus (2×25)', 'Quick (3×15)'].map((label) => pomodoroGroup.getByLabel(`${label} visible`, { exact: true })),
    dialog.getByRole('combobox', { name: 'Default deadline', exact: true }),
    ...['2 days', '5 days', '10 days'].map((label) => deadlineGroup.getByLabel(`${label} visible`, { exact: true })),
  ];
}

function composerAutoStartControl(page) {
  return page.getByRole('region', { name: 'Task options', exact: true }).getByRole('checkbox', { name: 'Start immediately', exact: true });
}

function composerTaskTitleControl(page) {
  return page.getByRole('textbox', { name: 'Add task', exact: true });
}

async function openComposerTimerControls(page) {
  const trigger = page.getByRole('button', { name: 'Show options', exact: true });
  if (await trigger.count()) await trigger.click();
  await assert.doesNotReject(composerAutoStartControl(page).waitFor());
}

async function closeSettingsByBack(dialog) {
  const allSections = dialog.getByRole('button', { name: /^(All sections|Все разделы)$/ });
  if (await allSections.isVisible()) await allSections.click();
  await dialog.getByRole('button', { name: 'Back to tasks', exact: true }).click();
  await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
}

function taskRow(page, title) {
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[.//button[@aria-label="Start timer" or @aria-label="Pause timer"]][1]');
}

async function waitForTextChange(locator, initialText) {
  await locator.evaluate((element, initial) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const check = () => {
      if (element.textContent !== initial) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`text did not change from ${initial}`));
      window.setTimeout(check, 50);
    };
    check();
  }), initialText);
}

async function selectComposerMode(page, mode) {
  await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
  await page.getByRole('menuitem', { name: mode, exact: true }).click();
}

function visibleTaskRow(page, title) {
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

async function createDeadlineTask(page, title) {
  await selectComposerMode(page, 'Deadline');
  if (await page.getByLabel('Due date and time', { exact: true }).count() === 0) {
    const showOptions = page.getByRole('button', { name: 'Show options', exact: true });
    if (await showOptions.count()) await showOptions.click();
  }
  await assert.equal(await composerAutoStartControl(page).count(), 0, 'Deadline has no inapplicable Auto Start control');
  await composerTaskTitleControl(page).fill(title);
  await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = visibleTaskRow(page, title);
  await assert.doesNotReject(row.waitFor());
  return row;
}

function localDateTimeValue(instant) {
  const date = new Date(instant);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

test('Settings is a planner view below the live header with one navigable section at a time', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);

    await assert.doesNotReject(dialog.getByRole('heading', { name: 'Settings' }).waitFor());
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Back to tasks', exact: true }).waitFor());
    await assert.doesNotReject(dialog.getByRole('button', { name: 'Close settings', exact: true }).waitFor());
    assert.equal(await page.locator('.timetag-header').isVisible(), true, 'the live header remains above Settings');
    assert.equal(await page.getByRole('textbox', { name: 'Add task', exact: true }).isVisible(), false, 'the planner work area is replaced instead of obscured by a modal');
    await assert.doesNotReject(dialog.getByRole('tabpanel', { name: 'Behavior', exact: true }).waitFor());
    await assert.doesNotReject(dialog.getByRole('radio', { name: 'Multiple timers', exact: true }).waitFor());
    const navigation = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
    assert.equal(await navigation.getByRole('button').count(), 7, 'each Settings area is reached through one stable sidebar');
    assert.equal(await dialog.getByRole('heading', { name: 'Lists' }).count(), 0, 'unselected sections do not create the former mixed long scroll');
    await selectSettingsSection(dialog, 'Lists');
    await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: 'Lists' }).waitFor());
    await selectTimerSettingsTab(dialog, 'Timer');
    await assert.doesNotReject(dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).waitFor());
  });
});

test('Settings restores only valid manual locations while legacy routes keep Notifications Sounds and caller focus', async () => {
  await withPage(async (page) => {
    const settingsTrigger = page.getByRole('button', { name: 'Settings', exact: true });
    let { dialog } = await openSettings(page);
    await selectNotificationSettingsTab(dialog, 'Sounds');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page)).dialog;
    const sections = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
    assert.equal(await sections.getByRole('button', { name: 'Notifications', exact: true }).getAttribute('aria-current'), 'page', 'a manual section and tab survive reload');
    assert.equal(await dialog.getByRole('tab', { name: 'Sounds', exact: true }).getAttribute('aria-selected'), 'true', 'the manual Sounds tab survives reload');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => { window.location.hash = '#timetag-settings-profile'; });
    await assert.doesNotReject(page.locator('#timetag-settings-panel').waitFor({ state: 'visible' }));
    dialog = page.locator('#timetag-settings-panel');
    assert.equal(await dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Profile', exact: true }).getAttribute('aria-current'), 'page', 'the profile hash opens the canonical Profile section');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => { window.location.hash = '#timetag-settings-audio'; });
    await assert.doesNotReject(page.locator('#timetag-settings-panel').waitFor({ state: 'visible' }));
    dialog = page.locator('#timetag-settings-panel');
    assert.equal(await dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Notifications', exact: true }).getAttribute('aria-current'), 'page', 'the legacy audio hash opens Notifications instead of a removed Audio section');
    assert.equal(await dialog.getByRole('tab', { name: 'Sounds', exact: true }).getAttribute('aria-selected'), 'true', 'the legacy audio hash opens the canonical Sounds tab');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => {
      const trigger = document.querySelector('.timetag-header-desktop-settings');
      window.dispatchEvent(new CustomEvent('timetag:open-settings', { detail: { section: 'audio', returnFocusTo: trigger } }));
    });
    await assert.doesNotReject(page.locator('#timetag-settings-panel').waitFor({ state: 'visible' }));
    dialog = page.locator('#timetag-settings-panel');
    assert.equal(await dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Notifications', exact: true }).getAttribute('aria-current'), 'page', 'the legacy audio event opens Notifications instead of a removed Audio section');
    assert.equal(await dialog.getByRole('tab', { name: 'Sounds', exact: true }).getAttribute('aria-selected'), 'true', 'the legacy audio event opens the canonical Sounds tab');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, await settingsTrigger.elementHandle()));
    assert.equal(await settingsTrigger.evaluate((element) => document.activeElement === element), true, 'closing an event-opened Settings view restores its explicit caller focus');

    await page.evaluate(() => {
      const trigger = document.querySelector('.timetag-header-desktop-settings');
      window.dispatchEvent(new CustomEvent('timetag:open-settings', { detail: { section: 'timer', tab: 'presets', returnFocusTo: trigger } }));
    });
    await assert.doesNotReject(page.locator('#timetag-settings-panel').waitFor({ state: 'visible' }));
    dialog = page.locator('#timetag-settings-panel');
    assert.equal(await dialog.getByRole('tab', { name: 'Timer', exact: true }).getAttribute('aria-selected'), 'true', 'the legacy Timer Presets event still opens its Duration-compatible tab');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    dialog = (await openSettings(page)).dialog;
    assert.equal(await dialog.getByRole('tab', { name: 'Sounds', exact: true }).getAttribute('aria-selected'), 'true', 'hash and legacy event routes do not replace the user’s saved manual location');
  });

  await withPage(async (page) => {
    let { dialog } = await openSettings(page);
    assert.equal(await dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Timers', exact: true }).getAttribute('aria-current'), 'page', 'malformed stored settings location falls back to Timers');
    assert.equal(await dialog.getByRole('tab', { name: 'Behavior', exact: true }).getAttribute('aria-selected'), 'true', 'malformed stored settings location falls back to Behavior');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => localStorage.setItem('timetag-settings-location', JSON.stringify({ version: 999, section: 'audio' })));
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page)).dialog;
    assert.equal(await dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Timers', exact: true }).getAttribute('aria-current'), 'page', 'invalid stored settings location falls back to Timers');
    assert.equal(await dialog.getByRole('tab', { name: 'Behavior', exact: true }).getAttribute('aria-selected'), 'true', 'invalid stored settings location falls back to Behavior');
  }, {
    initScript: () => localStorage.setItem('timetag-settings-location', '{not valid JSON'),
  });
});

test('Appearance shares theme choice with the Header and follows the system color scheme', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const shell = page.locator('.timetag-shell');
    const themeNames = [
      ['Classic Light', 'classic-light'],
      ['Classic Dark', 'classic-dark'],
      ['Airy Pink', 'airy-pink'],
      ['Night Shift', 'night-shift'],
    ];
    assert.equal(await dialog.getByRole('group', { name: 'Color theme', exact: true }).getByRole('radio').count(), 4, 'the four selectable themes are grouped by the semantic Color theme fieldset');
    assert.equal(await dialog.getByRole('combobox', { name: 'Theme', exact: true }).count(), 0, 'the old Theme select is not retained alongside cards');
    for (const [name, value] of themeNames) {
      const theme = appearanceThemeControl(dialog, name);
      await chooseSettingsRadio(theme);
      assert.equal(await shell.getAttribute('data-theme'), value);
      assert.equal(await theme.isChecked(), true);
    }

    const followDevice = dialog.getByRole('checkbox', { name: /Use device theme/ });
    await followDevice.check();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'classic-dark');
    assert.equal(await followDevice.isChecked(), true);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'classic-light');

    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    const settingsAgain = await openSettings(page, { section: 'Appearance' });
    await chooseSettingsRadio(appearanceThemeControl(settingsAgain.dialog, 'Airy Pink'));
    assert.equal(await shell.getAttribute('data-theme'), 'airy-pink');
    const restoredDialog = settingsAgain.dialog;
    assert.equal(await appearanceThemeControl(restoredDialog, 'Airy Pink').isChecked(), true);
  });
});

test('Header theme menu exposes all saved styles, preserves the planner, and is keyboard-operable', async () => {
  await withPage(async (page) => {
    const shell = page.locator('.timetag-shell');
    const task = page.getByRole('textbox', { name: 'Add task', exact: true });
    await task.fill('Theme menu keeps this draft');
    const trigger = page.getByRole('button', { name: /^Change theme\. Current theme:/ });
    await trigger.click();
    const menu = page.getByRole('menu', { name: 'Choose planner style', exact: true });
    await menu.waitFor();
    const names = ['Device theme', 'Classic Light', 'Classic Dark', 'Airy Pink', 'Night Shift'];
    assert.equal(await menu.getByRole('menuitemradio').count(), names.length, 'the quick header menu contains the device choice and every real palette');
    for (const name of names) assert.equal(await menu.getByRole('menuitemradio', { name, exact: true }).count(), 1, `${name} has one named radio action`);
    assert.equal(await menu.getByRole('menuitemradio', { name: 'Classic Light', exact: true }).getAttribute('aria-checked'), 'true', 'the current saved palette is announced as selected');

    await menu.getByRole('menuitemradio', { name: 'Airy Pink', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'airy-pink');
    assert.equal(await task.inputValue(), 'Theme menu keeps this draft', 'choosing a palette does not reset a pending task draft');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'selection returns focus to the header theme launcher');

    await trigger.focus();
    await trigger.press('ArrowDown');
    await menu.waitFor();
    await page.waitForFunction((element) => document.activeElement === element, await menu.getByRole('menuitemradio', { name: 'Airy Pink', exact: true }).elementHandle());
    await page.keyboard.press('End');
    assert.equal(await menu.getByRole('menuitemradio', { name: 'Night Shift', exact: true }).evaluate((element) => document.activeElement === element), true, 'End reaches the final palette');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'night-shift');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'keyboard selection also restores launcher focus');

    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await shell.getAttribute('data-theme'), 'night-shift', 'the existing appearance preference persists a header selection across reload');

    await page.setViewportSize({ width: 320, height: 740 });
    await trigger.click();
    await menu.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the full theme menu stays within a narrow viewport');
    const menuBox = await menu.boundingBox();
    assert.ok(menuBox && menuBox.x >= 8 && menuBox.x + menuBox.width <= 312, 'the open theme menu itself keeps at least 8px gutters inside a 320px viewport');
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape closes the menu and restores focus');
  });
});

test('Header theme menu uses the selected interface language for its public choices', async () => {
  await withPage(async (page) => {
    const trigger = page.getByRole('button', { name: /^Изменить тему\. Текущая тема:/ });
    await trigger.click();
    const menu = page.getByRole('menu', { name: 'Выбрать стиль планировщика', exact: true });
    await menu.waitFor();
    for (const name of ['Как на устройстве', 'Классическая светлая', 'Классическая тёмная', 'Воздушная розовая', 'Ночная смена']) {
      assert.equal(await menu.getByRole('menuitemradio', { name, exact: true }).count(), 1, `Russian menu exposes ${name}`);
    }
  }, {
    initScript: () => localStorage.setItem('timetag-language', 'ru'),
  });
});

test('header mute and Sounds settings share audio preferences across compact and desktop layouts', async () => {
  await withPage(async (page) => {
    const theme = page.getByRole('button', { name: /^Change theme\. Current theme:/ });
    const mute = page.getByRole('button', { name: 'Mute all TimeTag sounds', exact: true });
    await assert.doesNotReject(mute.waitFor({ state: 'visible' }));
    assert.equal(await mute.getAttribute('aria-pressed'), 'false', 'sound starts enabled');

    const actions = await page.locator('.timetag-header-actions').evaluate((container) =>
      [...container.querySelectorAll('button')].map((button) => button.getAttribute('aria-label')),
    );
    assert.ok(
      actions.indexOf(await theme.getAttribute('aria-label')) < actions.indexOf('Mute all TimeTag sounds')
        && actions.indexOf('Mute all TimeTag sounds') < actions.indexOf('Settings'),
      'desktop header keeps Theme, sound, then Settings in action order',
    );

    const opened = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    const volume = opened.dialog.getByLabel('TimeTag sound volume', { exact: true });
    await volume.fill('43');
    await page.waitForFunction(() => {
      try { return JSON.parse(localStorage.getItem('timetag-audio-preferences')).volume === 43; } catch { return false; }
    });
    await opened.dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await mute.focus();
    await mute.press('Enter');
    await page.waitForFunction(() => {
      try {
        const preference = JSON.parse(localStorage.getItem('timetag-audio-preferences'));
        return preference.muted === true && preference.volume === 43;
      } catch { return false; }
    });
    await page.waitForFunction((element) => element?.getAttribute('aria-pressed') === 'true', await mute.elementHandle());
    assert.equal(await mute.getAttribute('aria-pressed'), 'true', 'keyboard activation exposes the muted state');

    const mutedAudio = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    assert.equal(await mutedAudio.dialog.getByLabel('Mute all TimeTag sounds', { exact: true }).isChecked(), true, 'Audio settings observes the shared header mute preference');
    assert.equal(await mutedAudio.dialog.getByLabel('TimeTag sound volume', { exact: true }).inputValue(), '43', 'muting leaves the chosen volume intact');
    await mutedAudio.dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    await mute.click();
    await page.waitForFunction(() => {
      try {
        const preference = JSON.parse(localStorage.getItem('timetag-audio-preferences'));
        return preference.muted === false && preference.volume === 43;
      } catch { return false; }
    });
    await page.waitForFunction((element) => element?.getAttribute('aria-pressed') === 'false', await mute.elementHandle());
    assert.equal(await mute.getAttribute('aria-pressed'), 'false', 'the next click restores TimeTag sound without changing volume');

    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.getByRole('button', { name: 'Mute all TimeTag sounds', exact: true }).getAttribute('aria-pressed'), 'false', 'restored sound state survives reload');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-audio-preferences')).volume), 43, 'the saved volume also survives reload');

    const headerMute = page.getByRole('banner').getByRole('button', { name: 'Mute all TimeTag sounds', exact: true });
    await page.setViewportSize({ width: 481, height: 740 });
    await headerMute.focus();
    for (const width of [481, 480, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await headerMute.waitFor({ state: 'visible' });
      assert.equal(await headerMute.evaluate((element) => element === document.activeElement), true, `header sound retains focus at ${width}px`);
      await headerMute.press('Enter');
      await page.waitForFunction((element) => element.getAttribute('aria-pressed') === 'true', await headerMute.elementHandle());
      assert.equal(await headerMute.getAttribute('aria-pressed'), 'true', `header sound is muted at ${width}px`);

      let opened;
      if (width <= 480) {
        const account = page.getByRole('button', { name: /^(Open profile|Profile)$/ });
        await account.click();
        await page.getByRole('menu').getByRole('menuitem', { name: 'Sounds', exact: true }).click();
        opened = { dialog: page.locator('section#timetag-settings-panel[aria-label="Settings"]'), trigger: account };
      } else {
        opened = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
      }
      const sounds = opened.dialog.getByRole('tab', { name: 'Sounds', exact: true, selected: true });
      await sounds.waitFor();
      const sharedMute = opened.dialog.getByLabel('Mute all TimeTag sounds', { exact: true });
      assert.equal(await sharedMute.isChecked(), true, `Sounds settings reads the live header mute at ${width}px`);
      assert.equal(await opened.dialog.getByLabel('TimeTag sound volume', { exact: true }).inputValue(), '43', `Sounds settings keeps volume at ${width}px`);
      await sharedMute.click();
      await page.waitForFunction((element) => element.checked === false, await sharedMute.elementHandle());
      await closeSettingsByBack(opened.dialog);
      await page.waitForFunction((element) => document.activeElement === element, await opened.trigger.elementHandle());
      await page.waitForFunction((element) => element.getAttribute('aria-pressed') === 'false', await headerMute.elementHandle());
      assert.equal(await headerMute.getAttribute('aria-pressed'), 'false', `header reads the live settings change at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `header has no horizontal overflow at ${width}px`);
      await headerMute.focus();
    }
  });
});

test('Audio explains mute and volume states separately and event links focus their matching sound', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    const volume = dialog.getByLabel('TimeTag sound volume', { exact: true });
    const mute = dialog.getByLabel('Mute all TimeTag sounds', { exact: true });
    const timerEvent = dialog.getByRole('group', { name: 'Timer ends', exact: true });
    const previewTimerSound = timerEvent.getByRole('button', { name: 'Preview Timer ends sound', exact: true });

    await volume.fill('0');
    await assert.doesNotReject(dialog.getByText('Volume is 0%, so TimeTag sounds are silent. System notifications use your device settings.', { exact: true }).waitFor());
    assert.equal(await previewTimerSound.isDisabled(), true, 'a zero volume makes the event preview unavailable');
    await volume.fill('1');
    await assert.doesNotReject(dialog.getByText('Volume is 1%. TimeTag sounds are enabled but may be difficult to hear.', { exact: true }).waitFor());
    assert.equal(await previewTimerSound.isDisabled(), false, 'one percent remains usable even though the preview may be difficult to hear');
    const previewFeedback = timerEvent.getByRole('status');
    assert.equal(await previewFeedback.count(), 1, 'the Timer ends event owns one persistent status region before preview starts');
    await previewTimerSound.click();
    const unavailableAudioMessage = 'This sound could not start in this browser.';
    await page.waitForFunction(({ element, expected }) => element?.textContent?.trim() === expected, {
      element: await previewFeedback.elementHandle(),
      expected: unavailableAudioMessage,
    });
    assert.equal(await previewFeedback.innerText(), unavailableAudioMessage, 'the event-owned status reports the exact unavailable-audio failure without putting the event name in its text');
    if (!await mute.isChecked()) {
      await page.getByRole('button', { name: 'Mute all TimeTag sounds', exact: true }).click();
    }
    assert.equal(await mute.isChecked(), true, 'the shared header action mutates the same Audio mute preference');
    await assert.doesNotReject(dialog.getByText('All TimeTag sounds are muted. Turn off mute to hear previews and alerts.', { exact: true }).waitFor());
    assert.equal(await previewTimerSound.isDisabled(), true, 'mute disables the otherwise usable event preview');

    await selectNotificationSettingsTab(dialog, 'Notification channels');
    const configureTimerSound = dialog.getByRole('button', { name: 'Configure sounds for Timer ends', exact: true });
    await configureTimerSound.click();
    const timerSound = dialog.getByLabel('Timer ends sound', { exact: true });
    await assert.doesNotReject(timerSound.waitFor({ state: 'visible' }));
    await page.waitForFunction((element) => document.activeElement === element, await timerSound.elementHandle());
    assert.equal(await timerSound.evaluate((element) => document.activeElement === element), true, 'an event-specific sound link sends focus to its matching sound control after the deferred transfer');
  }, {
    initScript: () => {
      Object.defineProperties(window, {
        AudioContext: {
          configurable: true,
          value: undefined,
        },
        webkitAudioContext: {
          configurable: true,
          value: undefined,
        },
      });
    },
  });
});

test('each notification event has a 44px named sound path that keyboard and touch Back return to its launcher', async () => {
  for (const activation of ['keyboard', 'touch']) {
    await withPage(async (page) => {
      const { dialog } = await openSettings(page, { section: 'Notifications', notificationTab: 'Notification channels' });
      const notifications = dialog.locator('#timetag-notification-delivery-panel');

      assert.equal(await notifications.getByRole('link', { name: 'Configure sounds', exact: true }).count(), 0, 'the duplicate generic sound route is absent');

      for (const label of ['Timer ends', 'Pomodoro break ends', 'Reminder due']) {
        const trigger = notifications.getByRole('button', { name: `Configure sounds for ${label}`, exact: true });
        const event = trigger.locator('xpath=ancestor::tr[1]');
        const switches = event.getByRole('checkbox');

        assert.equal(await trigger.count(), 1, `${label} has one unambiguous sound route`);
        const triggerBox = await trigger.boundingBox();
        assert.ok(triggerBox && triggerBox.width >= 44 && triggerBox.height >= 44, `${label} sound route has a 44px hit area`);
        assert.equal(await switches.count(), 3, `${label} retains its three named delivery switches`);
        for (const switchControl of await switches.all()) {
          const hitArea = switchControl.locator('xpath=ancestor::label[1]');
          const hitBox = await hitArea.boundingBox();
          assert.ok(hitBox && hitBox.width >= 44 && hitBox.height >= 44, `${label} delivery switch label has a 44px hit area`);
        }

        if (activation === 'keyboard') {
          await trigger.focus();
          await page.keyboard.press('Enter');
        } else {
          await trigger.tap();
        }
        const sound = dialog.getByLabel(`${label} sound`, { exact: true });
        await assert.doesNotReject(sound.waitFor({ state: 'visible' }));
        await page.waitForFunction((element) => document.activeElement === element, await sound.elementHandle());

        const back = dialog.getByRole('button', { name: /^(Back to Alerts|Вернуться к уведомлениям)$/ });
        await assert.doesNotReject(back.waitFor({ state: 'visible' }));
        if (activation === 'keyboard') {
          await back.focus();
          await page.keyboard.press('Enter');
        } else {
          await back.tap();
        }
        await assert.doesNotReject(trigger.waitFor({ state: 'visible' }));
        await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
      }
    }, { hasTouch: activation === 'touch' });
  }
});

test('Audio settings presents its event rows and controls in Russian', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'General' });
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    const localizedDialog = page.locator('#timetag-settings-panel');
    await localizedDialog.getByRole('navigation', { name: 'Разделы настроек', exact: true })
      .getByRole('button', { name: 'Уведомления', exact: true }).click();
    await localizedDialog.getByRole('tablist', { name: 'Уведомления', exact: true })
      .getByRole('tab', { name: 'Звуки', exact: true }).click();
    await assert.doesNotReject(localizedDialog.getByRole('heading', { name: 'Звуки TimeTag', exact: true }).waitFor());
    for (const [label, help] of [
      ['Конец таймера', 'Когда заканчивается обычный таймер или рабочий интервал помодоро.'],
      ['Конец перерыва', 'Когда в режиме «Помодоро» заканчивается короткий или длинный перерыв.'],
      ['Напоминание', 'Для разовых и повторяющихся напоминаний, в том числе о задачах и сроках.'],
    ]) {
      const row = localizedDialog.getByRole('group', { name: label, exact: true });
      await assert.doesNotReject(row.waitFor());
      await assert.doesNotReject(row.getByText(help, { exact: true }).waitFor());
      await assert.doesNotReject(row.getByRole('combobox', { name: `Звук для «${label}»`, exact: true }).waitFor());
      await assert.doesNotReject(row.getByRole('button', { name: `Прослушать звук для «${label}»`, exact: true }).waitFor());
      await assert.doesNotReject(row.getByLabel(`Добавить MP3 для «${label}»`, { exact: true }).waitFor());
    }
    await localizedDialog.getByRole('tablist', { name: 'Уведомления', exact: true })
      .getByRole('tab', { name: 'Способы уведомления', exact: true }).click();
    const configureTimerSound = localizedDialog.getByRole('button', { name: 'Настроить звуки для события «Конец таймера»', exact: true });
    await configureTimerSound.click();
    const timerSound = localizedDialog.getByRole('combobox', { name: 'Звук для «Конец таймера»', exact: true });
    await assert.doesNotReject(timerSound.waitFor({ state: 'visible' }));
    await page.waitForFunction((element) => document.activeElement === element, await timerSound.elementHandle());
    assert.equal(await timerSound.evaluate((element) => document.activeElement === element), true, 'локальная ссылка настраивает звуки и после отложенной передачи переводит фокус к звуку события');
  });
});

test('Appearance keeps local theme and compact spacing without Night Shift lamp controls', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const shell = page.locator('.timetag-shell');
    const theme = appearanceThemeControl(dialog, 'Night Shift');
    const spacing = taskSpacingControl(dialog, 'Compact');

    await chooseSettingsRadio(theme);
    assert.equal(await page.locator('.timetag-header-inner').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(9, 11, 12)', 'Night Shift gives the rendered header its neutral near-black background');
    assert.equal(await page.getByLabel(/Night Shift lamp/i).count(), 0, 'Night Shift does not expose a lamp control in the header');
    assert.equal(await dialog.getByLabel(/Night Shift lamp/i).count(), 0, 'Appearance does not expose a Night Shift lamp control');
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    const afterHeaderDialog = (await openSettings(page, { section: 'Appearance' })).dialog;

    await chooseSettingsRadio(taskSpacingControl(afterHeaderDialog, 'Compact'));
    assert.equal(await shell.getAttribute('data-density'), 'compact');
    await page.evaluate(() => localStorage.setItem('timetag-night-shift-lamp', 'on'));
    await page.reload({ waitUntil: 'networkidle' });
    const restoredDialog = (await openSettings(page, { section: 'Appearance' })).dialog;
    assert.equal(await appearanceThemeControl(restoredDialog, 'Night Shift').isChecked(), true);
    assert.equal(await taskSpacingControl(restoredDialog, 'Compact').isChecked(), true);
    assert.equal(await page.locator('.timetag-header-inner').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(9, 11, 12)', 'a legacy lamp preference cannot revive an olive header after reload');
    assert.equal(await page.getByLabel(/Night Shift lamp/i).count(), 0, 'a legacy lamp preference cannot revive the header lamp after reload');
    assert.equal(await restoredDialog.getByLabel(/Night Shift lamp/i).count(), 0, 'a legacy lamp preference cannot revive an Appearance lamp after reload');

    await page.evaluate(() => {
      localStorage.setItem('timetag-theme', 'unknown-theme');
      localStorage.setItem('timetag-density', 'oversized');
    });
    await page.reload({ waitUntil: 'networkidle' });
    const fallbackDialog = (await openSettings(page, { section: 'Appearance' })).dialog;
    assert.equal(await appearanceThemeControl(fallbackDialog, 'Classic Light').isChecked(), true);
    assert.equal(await taskSpacingControl(fallbackDialog, 'Comfortable').isChecked(), true);
  });
});

test('Appearance previews real theme tokens and makes compact spacing visibly smaller', async () => {
  await withPage(async (page) => {
    const title = 'Density evidence task';
    const composer = composerTaskTitleControl(page);
    await composer.fill(title);
    await composer.press('Enter');
    const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[contains(@class, "TaskRow_row")]');
    await assert.doesNotReject(row.waitFor());
    const comfortableHeight = await row.evaluate((element) => element.getBoundingClientRect().height);

    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const shell = page.locator('.timetag-shell');
    const theme = appearanceThemeControl(dialog, 'Classic Dark');
    const spacing = taskSpacingControl(dialog, 'Compact');
    const densityPreview = dialog.getByRole('group', { name: /^List density preview:/ });

    await chooseSettingsRadio(theme);
    assert.equal(await shell.getAttribute('data-theme'), 'classic-dark');
    assert.equal(await dialog.locator('[data-theme-card]').count(), 4, 'each theme card contains its own visual preview');
    const previews = dialog.locator('[data-theme-card] [aria-hidden="true"]');
    assert.equal(await previews.count(), 4, 'all four themes retain a visual preview rather than a color-only selector');
    for (const preview of await previews.all()) {
      const visibleCopy = await preview.innerText();
      assert.match(visibleCopy, /Prepare sprint update/, 'each theme preview includes a readable example task title');
      assert.match(visibleCopy, /(15|30) min/, 'each theme preview includes a readable example duration');
    }

    assert.equal(await densityPreview.count(), 1);
    await assert.doesNotReject(densityPreview.getByText('Prepare sprint update').waitFor());
    await assert.doesNotReject(densityPreview.getByText('Review design notes').waitFor());
    const comfortableSampleHeight = await densityPreview.evaluate((element) => element.getBoundingClientRect().height);

    await chooseSettingsRadio(spacing);
    const compactSampleHeight = await densityPreview.evaluate((element) => element.getBoundingClientRect().height);
    assert.ok(compactSampleHeight < comfortableSampleHeight, `compact sample ${compactSampleHeight}px must be shorter than comfortable ${comfortableSampleHeight}px`);
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    const compactHeight = await row.evaluate((element) => element.getBoundingClientRect().height);
    assert.ok(compactHeight < comfortableHeight, `compact row ${compactHeight}px must be shorter than comfortable ${comfortableHeight}px`);
  });
});

test('Appearance stays reachable at narrow and desktop widths without duplicate settings controls', async () => {
  await withPage(async (page) => {
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1468, height: 900 }]) {
      await page.setViewportSize(viewport);
      const { dialog, trigger } = await openSettings(page, { section: 'Appearance' });
      assert.equal(await dialog.getByRole('radio', { name: /Classic (Light|Dark)|Airy Pink|Night Shift/ }).count(), 4);
      assert.equal(await taskSpacingControl(dialog, 'Comfortable').count(), 1);
      assert.equal(await animationsControl(dialog).count(), 1);
      const desktopNavigation = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
      if (viewport.width <= 640) {
        assert.equal(await dialog.getByRole('button', { name: 'All sections', exact: true }).isVisible(), true, 'mobile detail exposes the section return');
        await selectSettingsSection(dialog, 'Data & backup');
        await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: 'Data & backup' }).waitFor());
      } else {
        assert.equal(await desktopNavigation.isVisible(), true, 'desktop keeps the sidebar navigation');
      }
      await closeSettingsByBack(dialog);
      await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
      assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
    }
  });
});

test('mobile header moves language and Settings into Account without overflow or focus loss', async () => {
  await withPage(async (page) => {
    const navigation = page.getByRole('navigation', { name: 'Planner sections', exact: true });
    const theme = page.getByRole('button', { name: /^Change theme\. Current theme:/ });
    const account = page.getByRole('button', { name: /^(Open profile|Profile)$/ });

    for (const width of [320, 390, 480]) {
      await page.setViewportSize({ width, height: 740 });
      await assert.doesNotReject(account.waitFor());
      await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).isVisible(), false, `${width}px hides the direct Settings action`);
      assert.equal(await page.locator('.timetag-header-inner > .timetag-header-actions .timetag-language-picker').isVisible(), false, `${width}px hides the direct language picker`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}px header does not cause horizontal overflow`);

      const tasks = navigation.getByRole('button', { name: 'Tasks', exact: true });
      const reminders = navigation.getByRole('button', { name: 'Reminders', exact: true });
      const todo = navigation.getByRole('button', { name: 'To-do', exact: true });
      const [identityBox, themeBox, accountBox, navigationBox, tasksBox, remindersBox, todoBox] = await Promise.all([
        page.locator('.timetag-header-identity').boundingBox(),
        theme.boundingBox(),
        account.boundingBox(),
        navigation.boundingBox(),
        tasks.boundingBox(),
        reminders.boundingBox(),
        todo.boundingBox(),
      ]);
      assert.ok(identityBox && themeBox && accountBox && navigationBox && tasksBox && remindersBox && todoBox, `${width}px header controls are measurable`);
      assert.ok(identityBox.y < themeBox.y + themeBox.height && themeBox.y < identityBox.y + identityBox.height, `${width}px theme overlaps the brand row vertically`);
      assert.ok(identityBox.y < accountBox.y + accountBox.height && accountBox.y < identityBox.y + identityBox.height, `${width}px Account overlaps the brand row vertically`);
      assert.ok(themeBox.x + themeBox.width <= accountBox.x || accountBox.x + accountBox.width <= themeBox.x, `${width}px theme and Account do not overlap horizontally`);
      assert.ok(themeBox.y < navigationBox.y && accountBox.y < navigationBox.y, `${width}px theme and Account stay in the brand row above section navigation`);
      const navLeft = Math.min(tasksBox.x, remindersBox.x, todoBox.x);
      const navRight = Math.max(tasksBox.x + tasksBox.width, remindersBox.x + remindersBox.width, todoBox.x + todoBox.width);
      assert.ok(Math.abs(((navLeft + navRight) / 2) - width / 2) <= 8, `${width}px Tasks, Reminders, and TODO stay centered on their own row`);

      await account.click();
      const accountMenu = page.getByRole('menu', { name: 'Account', exact: true });
      await assert.doesNotReject(accountMenu.waitFor({ state: 'visible' }));
      const settings = accountMenu.getByRole('menuitem', { name: 'Settings', exact: true });
      const language = accountMenu.getByRole('menuitem', { name: /Language.*English/ });
      await assert.doesNotReject(settings.waitFor());
      await assert.doesNotReject(language.waitFor());
      await page.keyboard.press('Escape');
      await assert.doesNotReject(accountMenu.waitFor({ state: 'hidden' }));
      assert.equal(await account.evaluate((element) => document.activeElement === element), true, `${width}px Escape returns focus from Account utilities to its launcher`);

      const opened = await openSettings(page);
      await page.keyboard.press('Escape');
      await assert.doesNotReject(opened.dialog.waitFor({ state: 'hidden' }));
      await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, await account.elementHandle()));
      assert.equal(await account.evaluate((element) => document.activeElement === element), true, `${width}px closing Account-launched Settings restores the profile launcher`);
    }

    await page.setViewportSize({ width: 480, height: 740 });
    await account.click();
    const compactMenu = page.getByRole('menu', { name: 'Account', exact: true });
    const language = compactMenu.getByRole('menuitem', { name: /Language.*English/ });
    await assert.doesNotReject(language.waitFor());
    await language.click();
    const back = compactMenu.getByRole('menuitem', { name: 'Back', exact: true });
    const english = compactMenu.getByRole('menuitemradio', { name: 'English', exact: true });
    const russian = compactMenu.getByRole('menuitemradio', { name: 'Русский', exact: true });
    await assert.doesNotReject(back.waitFor());
    await assert.doesNotReject(english.waitFor());
    await assert.doesNotReject(russian.waitFor());
    assert.equal(await back.evaluate((element) => document.activeElement === element), true, 'opening the language level focuses Back');
    assert.equal(await compactMenu.getByRole('menuitemradio', { checked: true }).count(), 1, 'exactly one compact language is selected');
    await back.press('End');
    assert.equal(await russian.evaluate((element) => document.activeElement === element), true, 'End reaches the final language choice');
    await russian.press('Home');
    assert.equal(await back.evaluate((element) => document.activeElement === element), true, 'Home returns to Back');
    await back.press('ArrowDown');
    assert.equal(await english.evaluate((element) => document.activeElement === element), true, 'arrow navigation enters the language choices');
    await back.press('Enter');
    await assert.doesNotReject(language.waitFor());
    assert.equal(await language.evaluate((element) => document.activeElement === element), true, 'Back returns to the root language action');
    await language.press('Space');
    await russian.click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    await assert.doesNotReject(compactMenu.waitFor({ state: 'hidden' }));
    const russianAccount = page.getByRole('button', { name: 'Открыть профиль', exact: true });
    await assert.doesNotReject(russianAccount.waitFor({ state: 'visible' }));
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, await russianAccount.elementHandle()));
    assert.equal(await russianAccount.evaluate((element) => document.activeElement === element), true, 'choosing a compact language closes the menu and restores its launcher');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    assert.equal(await page.locator('.timetag-header-inner > .timetag-header-actions .timetag-language-picker').isVisible(), false, 'a persisted compact language choice does not restore the direct picker');

    await page.setViewportSize({ width: 481, height: 740 });
    const directSettings = page.getByRole('button', { name: 'Настройки', exact: true });
    await assert.doesNotReject(directSettings.waitFor());
    assert.equal(await directSettings.isVisible(), true, '481px restores the direct Settings action');
    assert.equal(await page.locator('.timetag-header-inner > .timetag-header-actions .timetag-language-picker').isVisible(), true, '481px restores the direct language picker');
    await directSettings.focus();
    await page.setViewportSize({ width: 480, height: 740 });
    const compactAccount = page.getByRole('button', { name: /^(Открыть профиль|Профиль)$/ });
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, await compactAccount.elementHandle()));
    assert.equal(await compactAccount.evaluate((element) => document.activeElement === element), true, 'shrinking while direct Settings owns focus transfers focus to Account');

    await compactAccount.click();
    const compactUtilities = page.getByRole('menu', { name: 'Аккаунт', exact: true });
    const compactLanguage = compactUtilities.getByRole('menuitem', { name: /Язык.*Русский/ });
    await assert.doesNotReject(compactLanguage.waitFor());
    await compactLanguage.focus();
    assert.equal(await compactLanguage.evaluate((element) => document.activeElement === element), true, 'the compact language action receives real keyboard focus before growing');
    await page.setViewportSize({ width: 481, height: 740 });
    await assert.doesNotReject(compactUtilities.waitFor({ state: 'hidden' }), 'growing closes the obsolete compact Account menu');
    await assert.doesNotReject(page.waitForFunction((element) => document.activeElement === element, await compactAccount.elementHandle()));
    assert.equal(await compactAccount.evaluate((element) => document.activeElement === element), true, 'growing while a compact utility owns focus returns it to the Account launcher rather than body');
  });
});

test('Settings Back and close return focus to their caller and preserve planner drafts', async () => {
  await withPage(async (page) => {
    const taskInput = composerTaskTitleControl(page);
    const searchInput = page.getByLabel('Search tasks');
    await taskInput.fill('Draft preserved by Settings');
    await searchInput.fill('Search preserved by Settings');

    const { dialog, trigger } = await openSettings(page);

    await dialog.getByRole('button', { name: 'Back to tasks', exact: true }).click();
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
    assert.equal(await searchInput.inputValue(), 'Search preserved by Settings');
    assert.equal(await taskInput.inputValue(), 'Draft preserved by Settings');

    await page.keyboard.press('Control+k');
    assert.equal(await searchInput.evaluate((element) => document.activeElement === element), true);
    await page.keyboard.press('Control+n');
    assert.equal(await taskInput.evaluate((element) => document.activeElement === element), true);

    const reopened = await openSettings(page);
    await reopened.dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    await assert.doesNotReject(reopened.dialog.waitFor({ state: 'hidden' }));
    await page.waitForFunction((element) => document.activeElement === element, await reopened.trigger.elementHandle());
    assert.equal(await reopened.trigger.evaluate((element) => document.activeElement === element), true, 'the close X has the same return-focus contract');
  });
});

test('Settings section controls keep their own keyboard navigation without a modal focus trap', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const sections = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
    const appearance = sections.getByRole('button', { name: 'Appearance', exact: true });
    await appearance.focus();
    await appearance.press('End');
    const profile = sections.getByRole('button', { name: 'Profile', exact: true });
    assert.equal(await profile.evaluate((element) => document.activeElement === element), true);
    await profile.press('Home');
    const general = sections.getByRole('button', { name: 'General', exact: true });
    assert.equal(await general.evaluate((element) => document.activeElement === element), true);
  });
});

test('General has no blank spacer before its settings workspace at desktop or mobile widths', async () => {
  await withPage(async (page) => {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 611, height: 945 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const { dialog } = await openSettings(page, { section: 'General' });
      await assert.doesNotReject(dialog.getByRole('heading', { name: 'Preferences', exact: true }).waitFor());
      await assert.doesNotReject(dialog.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor());
      await assert.doesNotReject(dialog.getByRole('button', { name: 'Manage lists', exact: true }).waitFor());
      const geometry = await dialog.evaluate((panel) => {
        const back = [...panel.querySelectorAll('button')].find((button) => button.textContent?.includes('Back to tasks'))?.getBoundingClientRect();
        const layout = panel.querySelector('[class*="layout"]')?.getBoundingClientRect();
        const heading = panel.querySelector('#timetag-settings-page-title')?.getBoundingClientRect();
        return {
          layoutGap: back && layout ? layout.top - back.bottom : Number.POSITIVE_INFINITY,
          contentGap: back && heading ? heading.top - back.bottom : Number.POSITIVE_INFINITY,
        };
      });
      if (viewport.width > 640) {
        assert.ok(geometry.layoutGap <= 4, `General layout starts directly below Back at ${viewport.width}px (gap ${geometry.layoutGap}px)`);
        assert.ok(geometry.contentGap <= 36, `General title remains adjacent to Back at ${viewport.width}px (gap ${geometry.contentGap}px)`);
      } else {
        assert.equal(await dialog.getByRole('button', { name: 'Back to tasks', exact: true }).count(), 0, `compact ${viewport.width}px detail has no competing Back to tasks action`);
        assert.equal(await dialog.getByRole('button', { name: 'All sections', exact: true }).count(), 1, `compact ${viewport.width}px detail retains its one-level section return`);
      }
      await closeSettingsByBack(dialog);
    }
  });
});

test('compact Settings returns one level through all seven sections and preserves the selected tab across resize and reopen', async () => {
  await withPage(async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog, trigger } = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    const all = dialog.getByRole('button', { name: 'All sections', exact: true });
    const back = dialog.getByRole('button', { name: 'Back to tasks', exact: true });
    assert.equal(await back.count(), 0, 'the compact detail has no competing return to tasks');
    assert.equal(await all.count(), 1, 'the compact detail has one return to its section list');
    assert.equal(await dialog.getByRole('button', { name: 'Close settings', exact: true }).count(), 0, 'compact Settings has no second close control');
    const tabTo = async (control) => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (await control.evaluate((element) => document.activeElement === element)) return;
        await page.keyboard.press('Tab');
      }
      assert.fail('the Settings navigation control must be reachable by Tab');
    };
    await tabTo(all);
    await page.keyboard.press('Enter');
    assert.equal(await dialog.isVisible(), true, 'returning one level does not close Settings');
    assert.equal(await back.count(), 1, 'the compact section list exposes the only return to tasks');
    const names = ['General', 'Appearance', 'Timers', 'Notifications', 'Lists', 'Data & backup', 'Profile'];
    const buttons = [];
    for (const name of names) {
      const button = dialog.getByRole('button', { name, exact: true });
      assert.equal(await button.count(), 1, `the section list exposes exactly one ${name}`);
      assert.equal(await button.isVisible(), true, `${name} is visible in the section list`);
      buttons.push(await button.elementHandle());
    }
    const order = await dialog.evaluate((_, elements) => elements.every((element, index) => index === 0 || Boolean(elements[index - 1].compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)), buttons);
    assert.equal(order, true, 'the seven existing sections retain their order');
    const notifications = dialog.getByRole('button', { name: 'Notifications', exact: true });
    await tabTo(notifications);
    await page.keyboard.press('Enter');
    await dialog.getByRole('tab', { name: 'Sounds', exact: true, selected: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.getByRole('tab', { name: 'Sounds', exact: true, selected: true }).waitFor();
    const desktop = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
    const desktopButtons = [];
    for (const name of names) {
      const button = desktop.getByRole('button', { name, exact: true });
      assert.equal(await button.count(), 1, `desktop navigation exposes ${name}`);
      desktopButtons.push(await button.elementHandle());
    }
    assert.equal(await desktop.evaluate((_, elements) => elements.every((element, index) => index === 0 || Boolean(elements[index - 1].compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)), desktopButtons), true, 'desktop retains the same section order');
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.getByRole('tab', { name: 'Sounds', exact: true, selected: true }).waitFor();
    await tabTo(all);
    await page.keyboard.press('Enter');
    await tabTo(back);
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Back to tasks restores focus to the compact avatar launcher');
    const reopened = await openSettings(page);
    await reopened.dialog.getByRole('tab', { name: 'Sounds', exact: true, selected: true }).waitFor();
  });
});

test('Settings keeps visible keyboard focus when navigation changes at 640 and 641 pixels', async () => {
  await withPage(async (page) => {
    await page.setViewportSize({ width: 640, height: 800 });
    const { dialog } = await openSettings(page, { section: 'Timers' });
    const all = dialog.getByRole('button', { name: 'All sections', exact: true });
    const tabTo = async (control) => {
      await control.waitFor({ state: 'visible' });
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (await control.evaluate((element) => document.activeElement === element)) return;
        await page.keyboard.press('Tab');
      }
      assert.fail('the Settings control must be reachable by Tab');
    };
    const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const assertVisibleSettingsFocus = async (description) => {
      await settle();
      assert.equal(await dialog.evaluate((region) => {
        const active = document.activeElement;
        if (!(active instanceof HTMLElement) || !region.contains(active)) return false;
        const style = getComputedStyle(active);
        const rect = active.getBoundingClientRect();
        return style.display !== 'none' && style.visibility === 'visible' && rect.width > 0 && rect.height > 0;
      }), true, description);
    };

    await tabTo(all);
    await page.setViewportSize({ width: 641, height: 800 });
    await assertVisibleSettingsFocus('compact All sections retains visible focus in Settings when the desktop navigation appears');

    const close = dialog.getByRole('button', { name: 'Close settings', exact: true });
    await tabTo(close);
    await page.setViewportSize({ width: 640, height: 800 });
    await assertVisibleSettingsFocus('desktop Close settings retains visible focus in Settings when compact navigation appears');

    await tabTo(all);
    await page.setViewportSize({ width: 641, height: 800 });
    await assertVisibleSettingsFocus('a second compact-to-desktop transition keeps focus in Settings');
    const desktopSection = dialog.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: 'Timers', exact: true });
    await tabTo(desktopSection);
    await page.setViewportSize({ width: 640, height: 800 });
    await assertVisibleSettingsFocus('a focused desktop section retains visible focus in Settings at compact width');

    await tabTo(all);
    await page.setViewportSize({ width: 641, height: 800 });
    const desktopBack = dialog.getByRole('button', { name: 'Back to tasks', exact: true });
    await tabTo(desktopBack);
    await page.setViewportSize({ width: 640, height: 800 });
    await assertVisibleSettingsFocus('desktop Back to tasks retains visible focus in Settings when compact navigation appears');
    await settle();
    assert.equal(await dialog.getByRole('button', { name: 'Back to tasks', exact: true }).count(), 0, 'compact detail retains only All sections after resize');
    await tabTo(all);
    await page.keyboard.press('Enter');
    const back = dialog.getByRole('button', { name: 'Back to tasks', exact: true });
    await tabTo(back);
    await settle();
    assert.equal(await back.evaluate((element) => document.activeElement === element), true, 'new keyboard focus is not stolen by a delayed resize restoration');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
  });
});

test('Every Settings section fits the mobile workspace without a visible closed-portal spacer', async () => {
  await withPage(async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dialog } = await openSettings(page, { section: 'General' });
    for (const section of ['General', 'Timers', 'Notifications', 'Appearance', 'Data & backup', 'Lists', 'Profile']) {
      await selectSettingsSection(dialog, section);
      await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').filter({ hasText: section }).waitFor());
      const layout = await dialog.evaluate((panel) => ({
        overflowX: panel.scrollWidth > panel.clientWidth + 1,
        visibleNativeDialogs: [...document.querySelectorAll('dialog')].filter((node) => node.open && node.getClientRects().length > 0).length,
      }));
      assert.equal(layout.overflowX, false, `${section} does not create a horizontal mobile spacer`);
      assert.equal(layout.visibleNativeDialogs, 0, `${section} leaves no active portal/dialog behind`);
    }
  }, { accountFixture: null });
});

test('Settings exposes all sections and keeps settings-local controls reachable', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page);
    const theme = appearanceThemeControl(dialog, 'Classic Light');
    const spacing = taskSpacingControl(dialog, 'Comfortable');
    const animations = animationsControl(dialog);
    const sections = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
    const appearance = sections.getByRole('button', { name: 'Appearance', exact: true });
    await appearance.press('End');
    const profile = sections.getByRole('button', { name: 'Profile', exact: true });
    assert.equal(await profile.evaluate((element) => document.activeElement === element), true);
    await profile.press('Home');
    const general = sections.getByRole('button', { name: 'General', exact: true });
    assert.equal(await general.evaluate((element) => document.activeElement === element), true);

    await appearance.click();
    await theme.focus();
    assert.equal(await theme.evaluate((element) => document.activeElement === element), true);
    await spacing.focus();
    assert.equal(await spacing.evaluate((element) => document.activeElement === element), true);
    await animations.focus();
    assert.equal(await animations.evaluate((element) => document.activeElement === element), true);
  }, { accountFixture: null });
});

test('List settings remain reachable after removals leave only its heading', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Lists' });
    const workspaces = dialog.locator('#timetag-settings-page-title');

    page.once('dialog', (confirmation) => confirmation.accept());
    await dialog.getByRole('button', { name: 'Remove the “Work” list', exact: true }).click();
    await page.waitForFunction((heading) => document.activeElement === document.getElementById(heading), 'timetag-settings-page-title');

    page.once('dialog', (confirmation) => confirmation.accept());
    await dialog.getByRole('button', { name: 'Remove the “Home” list', exact: true }).click();
    await page.waitForFunction((heading) => document.activeElement === document.getElementById(heading), 'timetag-settings-page-title');
    assert.equal(await workspaces.evaluate((element) => document.activeElement === element), true);

    await closeSettingsByBack(dialog);
    await assert.doesNotReject(page.getByRole('button', { name: 'Settings', exact: true }).waitFor());
  }, { accountFixture: null });
});

test('Timer separates Behavior, Timer, Pomodoro, and Deadline while retaining saved defaults', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Behavior' });
    const tabs = dialog.getByRole('tablist', { name: 'Timer settings', exact: true });
    assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Behavior', 'Timer', 'Pomodoro', 'Deadline']);
    assert.equal(await tabs.getByRole('tab', { name: 'Behavior', exact: true }).getAttribute('aria-selected'), 'true');

    const behavior = dialog.getByRole('tabpanel', { name: 'Behavior', exact: true });
    const oneTimer = behavior.getByRole('radio', { name: 'One timer', exact: true });
    await oneTimer.check();
    assert.equal(await oneTimer.isChecked(), true, 'Behavior applies its current runtime choice immediately');

    await tabs.getByRole('tab', { name: 'Timer', exact: true }).click();
    const duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true });
    await assert.doesNotReject(duration.getByLabel('Default timer duration', { exact: true }).waitFor());
    const afterZero = duration.getByRole('group', { name: 'After 00:00', exact: true });
    const stopAtZero = afterZero.getByRole('radio', { name: 'Stop at 00:00', exact: true });
    const continueCounting = afterZero.getByRole('radio', { name: 'Continue counting', exact: true });
    await assert.doesNotReject(stopAtZero.waitFor());
    await assert.doesNotReject(continueCounting.waitFor());
    await stopAtZero.check();
    assert.equal(await stopAtZero.isChecked(), true, 'Duration exposes the full explicit stop-at-zero choice');
    assert.equal(await continueCounting.isChecked(), false, 'Duration keeps its after-zero choices mutually exclusive');
    await duration.getByLabel('Default timer duration', { exact: true }).selectOption('30');

    await tabs.getByRole('tab', { name: 'Pomodoro', exact: true }).click();
    const pomodoro = dialog.getByRole('tabpanel', { name: 'Pomodoro', exact: true });
    await assert.doesNotReject(pomodoro.getByLabel('Focus time in minutes', { exact: true }).waitFor());
    await assert.doesNotReject(pomodoro.getByLabel('Start breaks automatically after focus sessions', { exact: true }).waitFor());
    await assert.doesNotReject(pomodoro.getByLabel('Start focus sessions automatically after breaks', { exact: true }).waitFor());

    await tabs.getByRole('tab', { name: 'Deadline', exact: true }).click();
    const deadline = dialog.getByRole('tabpanel', { name: 'Deadline', exact: true });
    await assert.doesNotReject(deadline.getByLabel('Show time overdue', { exact: true }).waitFor());
    await tabs.getByRole('tab', { name: 'Deadline', exact: true }).press('Home');
    assert.equal(await tabs.getByRole('tab', { name: 'Behavior', exact: true }).getAttribute('aria-selected'), 'true', 'Timer tabs support keyboard return to the first category');

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Timer' })).dialog;
    assert.equal(await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).inputValue(), '30', 'the changed timer default survives reload');
    assert.equal(await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByRole('radio', { name: 'Stop at 00:00', exact: true }).isChecked(), true, 'the explicit after-zero selection survives reload');
    await selectTimerSettingsTab(dialog, 'Behavior');
    assert.equal(await runtimeControls(dialog).one.isChecked(), true, 'the changed Behavior choice survives reload');
  });
});

test('Pomodoro number drafts reject an invalid completed value without persisting its valid prefix', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
    const pomodoro = dialog.getByRole('tabpanel', { name: 'Pomodoro', exact: true });
    const focus = pomodoro.getByLabel('Focus time in minutes', { exact: true });
    const cycles = pomodoro.getByLabel('Number of focus sessions', { exact: true });

    const savedPomodoroValue = async (key, fallback) => page.evaluate(({ key, fallback }) => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw === null ? fallback : JSON.parse(raw).pomodoro[key];
    }, { key, fallback });

    await focus.focus();
    await focus.press('Control+A');
    await focus.type('90');
    assert.equal(await savedPomodoroValue('workDurationMin', 25), 25, 'typing the valid prefix 9 must not persist it before the edit completes');
    await focus.press('Enter');
    await assert.doesNotReject(pomodoro.getByRole('alert').filter({ hasText: 'Previous value restored. Enter a whole number from 1 to 60.' }).waitFor());
    assert.equal(await focus.inputValue(), '25', 'invalid focus time restores the saved valid value');
    assert.notEqual(await focus.getAttribute('aria-invalid'), 'true', 'the restored valid focus time is no longer marked invalid');
    assert.equal(await focus.getAttribute('aria-describedby'), await pomodoro.getByRole('alert').getAttribute('id'), 'the restored focus time keeps its range alert description');

    await cycles.focus();
    await cycles.press('Control+A');
    await cycles.type('12');
    assert.equal(await savedPomodoroValue('cycles', 4), 4, 'typing the valid prefix 1 must not persist it before the edit completes');
    await cycles.blur();
    await assert.doesNotReject(pomodoro.getByRole('alert').filter({ hasText: 'Enter a whole number from 1 to 10.' }).waitFor());
    assert.equal(await cycles.inputValue(), '4', 'invalid cycle count restores the saved valid value');

    await focus.fill('35');
    await focus.blur();
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await dialog.getByRole('tabpanel', { name: 'Pomodoro', exact: true }).getByLabel('Focus time in minutes', { exact: true }).inputValue(), '35', 'a completed valid value persists across reload');
  });
});

test('Pomodoro drafts discard a changed value across an active-generation read transition, but retain it when both endpoints are unavailable', async () => {
  await withPage(async (page) => {
    const savedPomodoroValue = () => page.evaluate(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw === null ? 25 : JSON.parse(raw).pomodoro.workDurationMin;
    });
    const setPointerUnavailable = (unavailable) => page.evaluate((next) => {
      window.__timetagActiveGenerationReadFixture.setUnavailable(next);
    }, unavailable);
    await setPointerUnavailable(true);
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
    const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
    await focus.focus();
    await focus.fill('35');
    await setPointerUnavailable(false);
    await focus.blur();
    assert.equal(await focus.inputValue(), '25', 'a draft changed while the pointer is unavailable is discarded when it becomes readable before blur');
    assert.equal(await savedPomodoroValue(), 25, 'the readable saved focus duration remains 25 after the unavailable-to-readable transition');

    await focus.focus();
    await focus.fill('35');
    await setPointerUnavailable(true);
    await focus.blur();
    assert.equal(await focus.inputValue(), '25', 'a draft changed while the pointer is readable is discarded when it becomes unavailable before blur');
    await setPointerUnavailable(false);
    assert.equal(await savedPomodoroValue(), 25, 'the saved focus duration remains 25 after the readable-to-unavailable transition');

    await setPointerUnavailable(true);
    await focus.focus();
    await focus.fill('35');
    await focus.blur();
    assert.equal(await focus.inputValue(), '35', 'a draft remains in memory when the active-generation pointer is unavailable at both endpoints');
    await setPointerUnavailable(false);
    assert.equal(await savedPomodoroValue(), 25, 'an in-memory-only draft does not replace the saved focus duration');
    await focus.focus();
    await focus.blur();
    assert.equal(await savedPomodoroValue(), 25, 'refocusing and blurring the live-only value without a new edit keeps the durable 25-minute value');
    await focus.focus();
    await focus.press('Control+A');
    await focus.pressSequentially('35');
    await focus.press('Enter');
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await page.waitForFunction(() => document.querySelector('input[aria-label="Focus time in minutes"]')?.value === '35');
    assert.equal(await savedPomodoroValue(), 35, 'explicitly re-entering 35 after recovery persists it normally');
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const reloadedFocus = dialog.getByLabel('Focus time in minutes', { exact: true });
    assert.equal(await reloadedFocus.inputValue(), '35', 'the explicitly re-entered value remains durable after reload');
    await setPointerUnavailable(true);
    await reloadedFocus.fill('34');
    await reloadedFocus.blur();
    assert.equal(await reloadedFocus.inputValue(), '34', 'a second both-endpoint denial retains a distinct memory-only value');
    await setPointerUnavailable(false);
    assert.equal(await savedPomodoroValue(), 35, 'the second memory-only value does not replace the durable explicit value');
    await reloadedFocus.fill('36');
    await reloadedFocus.blur();
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await page.waitForFunction(() => document.querySelector('input[aria-label="Focus time in minutes"]')?.value === '36');
    assert.equal(await savedPomodoroValue(), 36, 'a new valid edit after the second recovery persists normally');
    await page.reload({ waitUntil: 'networkidle' });
    const finalDialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await finalDialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '36', 'the final recovered valid edit remains durable after reload');
    const shortBreak = finalDialog.getByLabel('Short break duration in minutes', { exact: true });
    await setPointerUnavailable(true);
    await shortBreak.fill('7');
    await shortBreak.blur();
    assert.equal(await shortBreak.inputValue(), '7', 'a denied single-digit short-break edit remains live-only');
    await setPointerUnavailable(false);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-timer-mode-preferences')).pomodoro.shortBreakMin), 5, 'restoring reads reveals the durable 5-minute short break');
    await shortBreak.focus();
    await shortBreak.press('Control+A');
    await shortBreak.pressSequentially('7');
    await shortBreak.press('Enter');
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw !== null && JSON.parse(raw).pomodoro.shortBreakMin === 7;
    });
    await page.reload({ waitUntil: 'networkidle' });
    const shortBreakReloaded = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog.getByLabel('Short break duration in minutes', { exact: true });
    assert.equal(await shortBreakReloaded.inputValue(), '7', 'explicitly re-entered single-digit short break remains durable after reload');
    await page.evaluate(() => window.__timetagActiveGenerationReadFixture.restore());
  }, {
    initScript: () => {
      const nativeGet = Storage.prototype.getItem;
      let unavailable = false;
      Storage.prototype.getItem = function getItem(key) {
        if (unavailable && key === 'timetag-planner-active-generation') {
          throw new DOMException('injected active planner generation read denial', 'SecurityError');
        }
        return nativeGet.call(this, key);
      };
      window.__timetagActiveGenerationReadFixture = {
        setUnavailable(next) { unavailable = next; },
        restore() { Storage.prototype.getItem = nativeGet; },
      };
    },
  });
});

test('An untouched focused Pomodoro field cannot overwrite a peer focus-duration edit on blur', async () => {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
      const focusedField = dialog.getByLabel('Focus time in minutes', { exact: true });
      const peerUpdateSignal = dialog.getByLabel('Short break duration in minutes', { exact: true });
      await focusedField.focus();
      assert.equal(await focusedField.evaluate((element) => document.activeElement === element), true, 'the first Settings view has focused the untouched focus-duration field');

      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const peerFocus = peerDialog.getByLabel('Focus time in minutes', { exact: true });
      await peerFocus.fill('40');
      await peerFocus.blur();
      await peer.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 40;
      });
      const peerShortBreak = peerDialog.getByLabel('Short break duration in minutes', { exact: true });
      await peerShortBreak.fill('7');
      await peerShortBreak.blur();
      await peer.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.shortBreakMin === 7;
      });
      await page.waitForFunction((element) => element?.value === '7', await peerUpdateSignal.elementHandle());
      assert.equal(await peerUpdateSignal.inputValue(), '7', 'the first Settings view has received the peer preference update before its untouched focus field blurs');

      await focusedField.blur();
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 40;
      });
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '40', 'blurring an untouched stale field preserves the peer-saved focus duration through reload');
    } finally {
      await peer.close();
    }
  });
});

test('A changed Pomodoro draft loses to an ordinary peer same-field save while retaining the peer other-field save', async () => {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      const shortBreak = dialog.getByLabel('Short break duration in minutes', { exact: true });
      await focus.fill('35');

      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      await peerDialog.getByLabel('Focus time in minutes', { exact: true }).fill('40');
      await peerDialog.getByLabel('Focus time in minutes', { exact: true }).blur();
      await peerDialog.getByLabel('Short break duration in minutes', { exact: true }).fill('7');
      await peerDialog.getByLabel('Short break duration in minutes', { exact: true }).blur();
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        if (raw === null) return false;
        const pomodoro = JSON.parse(raw).pomodoro;
        return pomodoro.workDurationMin === 40 && pomodoro.shortBreakMin === 7;
      });
      await page.waitForFunction((element) => element?.value === '7', await shortBreak.elementHandle());

      await focus.press('Enter');
      await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
      await page.waitForFunction(() => document.querySelector('input[aria-label="Focus time in minutes"]')?.value === '40');
      assert.equal(await focus.inputValue(), '40', 'the stale 35-minute draft is restored to the ordinary peer’s same-field 40-minute save');
      assert.equal(await shortBreak.inputValue(), '7', 'the peer’s independent short-break save remains visible beside the rejected stale draft');
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        if (raw === null) return false;
        const pomodoro = JSON.parse(raw).pomodoro;
        return pomodoro.workDurationMin === 40 && pomodoro.shortBreakMin === 7;
      });
      await focus.fill('36');
      await focus.blur();
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        if (raw === null) return false;
        const pomodoro = JSON.parse(raw).pomodoro;
        return pomodoro.workDurationMin === 36 && pomodoro.shortBreakMin === 7;
      });
      assert.equal(await shortBreak.inputValue(), '7', 'a later valid local focus edit preserves the peer’s nonconflicting short-break save');
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '36', 'the later valid local same-field edit remains durable after reload');
      assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '7', 'the peer other-field edit remains durable after reload');
    } finally {
      await peer.close();
    }
  });
});

test('A queued Pomodoro switch preserves an observed peer same-field winner over a stale draft', async () => {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      const autoBreak = dialog.getByLabel('Start breaks automatically after focus sessions', { exact: true });
      await focus.fill('35');

      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const peerFocus = peerDialog.getByLabel('Focus time in minutes', { exact: true });
      await peerFocus.fill('40');
      await peerFocus.blur();
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 40;
      });

      await withHeldPlannerLock(page, async () => {
        await focus.blur();
        await autoBreak.uncheck();
      });
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        if (raw === null) return false;
        const pomodoro = JSON.parse(raw).pomodoro;
        return pomodoro.workDurationMin === 40 && pomodoro.autoStartBreakAfterFocus === false;
      });
      await page.waitForFunction(() => document.querySelector('input[aria-label="Focus time in minutes"]')?.value === '40');
      assert.equal(await autoBreak.isChecked(), false, 'the queued auto-start switch remains selected after the stale draft is rejected');
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '40', 'the observed peer focus winner remains durable after the queued switch');
      assert.equal(await dialog.getByLabel('Start breaks automatically after focus sessions', { exact: true }).isChecked(), false, 'the queued auto-start choice remains durable after reload');
    } finally {
      await peer.close();
    }
  });
});

test('A focused valid Pomodoro successor commits after an earlier pending valid value', async () => {
  await withPage(async (page) => {
    let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
    await withHeldPlannerLock(page, async () => {
      await focus.fill('30');
      await focus.blur();
      await focus.focus();
      await focus.fill('37');
    });
    assert.equal(await focus.inputValue(), '37', 'the later valid draft remains focused after the earlier 30-minute write settles');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 30;
    });
    await focus.blur();
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 37;
    });
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '37', 'the later valid 37-minute value remains durable after reload');
  });
});

test('A manual Pomodoro focus edit follows queued Quick timings without replacing their other values', async () => {
  await withPage(async (page) => {
    let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const defaults = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    await defaults.selectOption('quick');
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await withHeldPlannerLock(page, async () => {
      await dialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      await focus.fill('20');
      await focus.blur();
    });
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      if (raw === null) return false;
      const pomodoro = JSON.parse(raw).pomodoro;
      return pomodoro.workDurationMin === 20 && pomodoro.shortBreakMin === 3 && pomodoro.longBreakMin === 10 && pomodoro.cycles === 3;
    });
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    for (const [label, expected] of [
      ['Focus time in minutes', '20'],
      ['Short break duration in minutes', '3'],
      ['Long break duration in minutes', '10'],
      ['Number of focus sessions', '3'],
    ]) assert.equal(await dialog.getByLabel(label, { exact: true }).inputValue(), expected, `${label} remains durable after Quick then manual focus ordering`);
  });
});

test('Queued Quick timings replace earlier pending Pomodoro drafts', async () => {
  await withPage(async (page) => {
    let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
    await withHeldPlannerLock(page, async () => {
      await focus.fill('30');
      await focus.blur();
      await focus.focus();
      await focus.fill('37');
      await focus.blur();
      await dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true }).selectOption('quick');
      await dialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
    });
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      if (raw === null) return false;
      const pomodoro = JSON.parse(raw).pomodoro;
      return pomodoro.workDurationMin === 15 && pomodoro.shortBreakMin === 3 && pomodoro.longBreakMin === 10 && pomodoro.cycles === 3;
    });
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '15', 'Quick replaces both earlier pending focus drafts');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '3', 'Quick short-break timing remains durable after queued drafts');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '10', 'Quick long-break timing remains durable after queued drafts');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '3', 'Quick session count remains durable after queued drafts');
  });
});

test('A newer optimistic Pomodoro draft cannot outlive a later reversion queued behind two lock gates', async () => {
  await withPage(async (page) => {
    let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
    const firstGate = '__timetagPomodoroFirstGate';
    const secondGate = '__timetagPomodoroSecondGate';
    await queuePlannerLockGate(page, firstGate);
    await waitForPlannerLockGate(page, firstGate);
    await focus.fill('30');
    await focus.blur();
    await queuePlannerLockGate(page, secondGate);
    await focus.focus();
    await focus.fill('37');
    await focus.blur();
    await focus.focus();
    await focus.fill('30');
    await releasePlannerLockGate(page, firstGate);
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 30;
    });
    await waitForPlannerLockGate(page, secondGate);
    assert.equal(await focus.inputValue(), '30', 'the optimistic reversion remains focused while the queued 37-minute write is gated');
    await focus.blur();
    await releasePlannerLockGate(page, secondGate);
    await drainPlannerLock(page);
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-mode-preferences');
      return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 30;
    });
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '30', 'the later queued 30-minute reversion wins over the earlier 37-minute draft after reload');
  });
});

test('A focused Pomodoro draft loses to peer Quick then Extended applies observed through sibling fields', async () => {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      const shortBreak = dialog.getByLabel('Short break duration in minutes', { exact: true });
      await focus.fill('35');

      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const defaults = peerDialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
      await defaults.selectOption('quick');
      await peerDialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
      await page.waitForFunction((element) => element?.value === '3', await shortBreak.elementHandle());
      assert.equal(await focus.inputValue(), '35', 'the focused local draft remains visible while the peer Quick apply is observed');
      await defaults.selectOption('extended');
      await peerDialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
      await page.waitForFunction((element) => element?.value === '5', await shortBreak.elementHandle());
      assert.equal(await focus.inputValue(), '35', 'the focused local draft remains visible while the peer Extended apply is observed');

      await focus.blur();
      await drainPlannerLock(page);
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 25;
      });
      assert.equal(await focus.inputValue(), '25', 'the stale 35-minute draft restores the peer Extended focus baseline');
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '25', 'the peer Extended focus baseline remains durable after reload');
    } finally {
      await peer.close();
    }
  });
});

async function assertStalePomodoroDraftIsDiscardedAfterPeerRevision({ commit, trigger, replace = false }) {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      const originalGeneration = await page.evaluate(() => localStorage.getItem('timetag-planner-active-generation'));
      const originalRevision = await page.evaluate(() => Number(localStorage.getItem('timetag-planner-preference-revision') ?? '0'));
      await focus.fill('35');
      let replacementGeneration = null;
      if (!replace) {
        const peerSettings = (await openSettings(peer)).dialog;
        const peerData = await dataSettings(peerSettings);
        await peerData.revealDangerActions();
        await peerData.reset.click();
        const confirmation = peer.getByRole('dialog', { name: 'Restore default settings?', exact: true });
        await confirmation.getByRole('button', { name: 'Reset settings', exact: true }).click();
        await assert.doesNotReject(confirmation.waitFor({ state: 'hidden' }));
        await page.waitForFunction((initialRevision) => Number(localStorage.getItem('timetag-planner-preference-revision') ?? '0') > initialRevision, originalRevision);
        assert.equal(await page.evaluate(() => localStorage.getItem('timetag-planner-active-generation')), originalGeneration, 'the reset-revision control does not publish a replacement generation');
      } else {
        const data = await dataSettings((await openSettings(peer)).dialog);
        const download = peer.waitForEvent('download');
        await data.download.click();
        const backup = await readDownloadedJson(await download);
        await data.restoreFile.setInputFiles({ name: 'disposable.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
        await data.review.click();
        await data.replace.click();
        await peer.waitForFunction(() => localStorage.getItem('timetag-planner-active-generation') !== null);
        replacementGeneration = await peer.evaluate(() => localStorage.getItem('timetag-planner-active-generation'));
        await page.waitForFunction((generation) => localStorage.getItem('timetag-planner-active-generation') === generation, replacementGeneration);
        assert.equal(await focus.inputValue(), '35', 'the focused changed field retains its draft until Enter resolves it');
        assert.equal(await focus.evaluate((element) => document.activeElement === element), true, 'the focused changed field retains focus until Enter resolves it');
      }

      await commit(focus);
      assert.equal(await focus.inputValue(), '25', `${trigger} immediately discards the changed stale draft after the peer revision`);
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '25', `${trigger} cannot let a changed stale draft overwrite the peer-restored same-minute baseline`);

      const freshFocus = dialog.getByLabel('Focus time in minutes', { exact: true });
      await freshFocus.fill('36');
      await commit(freshFocus);
      await page.waitForFunction(({ generation, expected }) => {
        const key = generation === null
          ? 'timetag-timer-mode-preferences'
          : `timetag-planner:${generation}:timetag-timer-mode-preferences`;
        const raw = localStorage.getItem(key);
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === expected;
      }, { generation: replacementGeneration, expected: 36 });
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '36', `the next valid ${trigger} edit after a restored generation persists normally`);
    } finally {
      await peer.close();
    }
  });
}

test('A changed Pomodoro draft cannot overwrite a peer reset revision on blur', async () => {
  await assertStalePomodoroDraftIsDiscardedAfterPeerRevision({
    trigger: 'blur',
    commit: (field) => field.blur(),
  });
});

test('A changed Pomodoro draft cannot overwrite a peer replacement generation on Enter', async () => {
  await assertStalePomodoroDraftIsDiscardedAfterPeerRevision({
    trigger: 'Enter',
    commit: (field) => field.press('Enter'),
    replace: true,
  });
});

test('A reset-style revision injected during Pomodoro blur cannot persist the stale draft', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
    const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
    await focus.fill('35');
    await page.evaluate(() => window.__timetagRevisionGapFixture.arm());
    await focus.blur();
    await page.evaluate(() => navigator.locks.request('timetag-tasks', () => undefined));
    await page.waitForFunction(() => document.querySelector('input[aria-label="Focus time in minutes"]')?.value === '25');
    assert.equal(await focus.inputValue(), '25', 'a reset revision observed in the blur-time conflict check restores the valid baseline instead of saving 35');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-timer-mode-preferences')), null, 'the reset-style replacement leaves no stale Pomodoro preference record');
    assert.ok(await page.evaluate(() => Number(localStorage.getItem('timetag-planner-preference-revision') ?? '0')) > 0, 'the fixture advances the stored preference revision after returning the old value to the initiating blur read');
    await page.reload({ waitUntil: 'networkidle' });
    const restored = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await restored.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '25', 'the reset baseline remains durable after the injected commit-gap conflict');
    await page.evaluate(() => window.__timetagRevisionGapFixture.restore());
  }, {
    initScript: () => {
      const nativeGet = Storage.prototype.getItem;
      const nativeRemove = Storage.prototype.removeItem;
      const nativeSet = Storage.prototype.setItem;
      let armed = false;
      let injected = false;
      Storage.prototype.getItem = function getItem(key) {
        if (armed && !injected && key === 'timetag-planner-preference-revision') {
          injected = true;
          armed = false;
          const previousRevision = nativeGet.call(this, key);
          nativeRemove.call(this, 'timetag-timer-mode-preferences');
          nativeSet.call(this, key, String(Number(previousRevision ?? '0') + 1));
          return previousRevision;
        }
        return nativeGet.call(this, key);
      };
      window.__timetagRevisionGapFixture = {
        arm() { armed = true; },
        restore() { Storage.prototype.getItem = nativeGet; },
      };
    },
  });
});

test('A focused changed Pomodoro draft persists through an unrelated peer theme change', async () => {
  await withPage(async (page) => {
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      const focus = dialog.getByLabel('Focus time in minutes', { exact: true });
      await focus.fill('35');
      await peer.getByRole('button', { name: /^Change theme\. Current theme:/ }).click();
      await peer.getByRole('menu', { name: 'Choose planner style', exact: true }).getByRole('menuitemradio', { name: 'Night Shift', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'night-shift');
      assert.equal(await focus.inputValue(), '35', 'an unrelated peer theme write leaves the focused valid Pomodoro draft intact');
      await focus.blur();
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro.workDurationMin === 35;
      });
      await page.reload({ waitUntil: 'networkidle' });
      dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
      assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '35', 'the valid Pomodoro draft persists after the unrelated peer theme change');
    } finally {
      await peer.close();
    }
  });
});

test('Notifications keeps the full delivery matrix and its Sounds panel keyboard reachable', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Notifications' });
    const tabs = dialog.getByRole('tablist', { name: 'Notifications', exact: true });
    assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Notification channels', 'Sounds']);
    const delivery = dialog.getByRole('tabpanel', { name: 'Notification channels', exact: true });
    const matrix = delivery.getByRole('table', { name: 'Alert options', exact: true });
    for (const eventName of ['Timer ends', 'Pomodoro break ends', 'Reminder due']) {
      const row = matrix.getByRole('row', { name: new RegExp(`^${eventName}`) });
      assert.equal(await row.getByRole('checkbox').count(), 3, `${eventName} retains message, sound, and system delivery choices`);
      for (const deliveryName of ['In-app message', 'In-app sound', 'System notification']) {
        await assert.doesNotReject(row.getByRole('checkbox', { name: `${eventName}: ${deliveryName}`, exact: true }).waitFor());
      }
    }
    await assert.doesNotReject(delivery.getByRole('button', { name: 'Enable system notifications', exact: true }).waitFor());
    await tabs.getByRole('tab', { name: 'Sounds', exact: true }).click();
    await assert.doesNotReject(dialog.getByRole('tabpanel', { name: 'Sounds', exact: true }).waitFor());
    await tabs.getByRole('tab', { name: 'Sounds', exact: true }).press('Home');
    assert.equal(await tabs.getByRole('tab', { name: 'Notification channels', exact: true }).getAttribute('aria-selected'), 'true');
  });
});

test('Notifications explains every browser permission state without requesting it implicitly', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Notifications' });
    const delivery = dialog.getByRole('tabpanel', { name: 'Notification channels', exact: true });
    const status = delivery.getByRole('status');
    const enable = delivery.getByRole('button', { name: 'Enable system notifications', exact: true });
    const visual = delivery.getByRole('checkbox', { name: 'Timer ends: In-app message', exact: true });

    await assert.doesNotReject(enable.waitFor({ state: 'visible' }));
    assert.match(await status.innerText(), /not decided/i);
    assert.equal(await page.evaluate(() => window.__timetagNotificationPermissionFixture.requestCount()), 0, 'opening notification settings never requests browser permission');

    await visual.click();
    assert.equal(await page.evaluate(() => window.__timetagNotificationPermissionFixture.requestCount()), 0, 'changing an in-app channel never requests browser permission');

    await enable.click();
    await page.waitForFunction(() => window.__timetagNotificationPermissionFixture.requestCount() === 1);
    await page.waitForFunction(() => /allowed/i.test(document.querySelector('#timetag-settings-panel [role="status"]')?.textContent ?? ''));
    assert.equal(await enable.count(), 0, 'the explicit request action disappears after permission is granted');

    await page.evaluate(() => {
      window.__timetagNotificationPermissionFixture.set('denied');
      window.dispatchEvent(new FocusEvent('focus'));
    });
    await page.waitForFunction(() => /browser settings/i.test(document.querySelector('#timetag-settings-panel [role="status"]')?.textContent ?? ''));
    assert.match(await status.innerText(), /site/i, 'a denied browser permission names the site-level recovery path');
    for (const eventName of ['Timer ends', 'Pomodoro break ends', 'Reminder due']) {
      const row = delivery.getByRole('row', { name: new RegExp(`^${eventName}`) });
      assert.equal(await row.getByRole('checkbox', { name: `${eventName}: System notification`, exact: true }).isDisabled(), true, `${eventName} system delivery is unavailable while denied`);
      assert.equal(await row.getByRole('checkbox', { name: `${eventName}: In-app message`, exact: true }).isDisabled(), false, `${eventName} visual delivery stays configurable while denied`);
      assert.equal(await row.getByRole('checkbox', { name: `${eventName}: In-app sound`, exact: true }).isDisabled(), false, `${eventName} sound delivery stays configurable while denied`);
    }
  }, {
    initScript: installNotificationPermissionFixture,
    initScriptArg: { permission: 'default', requestResult: 'granted' },
  });

  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Уведомления' });
    const delivery = dialog.getByRole('tabpanel', { name: 'Способы уведомления', exact: true });
    const status = delivery.getByRole('status');
    assert.match(await status.innerText(), /настройк.*браузер|браузер.*настройк/i);
    assert.match(await status.innerText(), /сайт/i);
    assert.equal(await delivery.getByRole('button', { name: 'Включить системные уведомления', exact: true }).count(), 0, 'Russian denied state has no unusable permission request');
  }, {
    initScript: installNotificationPermissionFixture,
    initScriptArg: { permission: 'denied', language: 'ru' },
  });

  await withPage(async (page) => {
    await page.setViewportSize({ width: 390, height: 740 });
    const { dialog } = await openSettings(page, { section: 'Notifications' });
    const delivery = dialog.getByRole('tabpanel', { name: 'Notification channels', exact: true });
    assert.match(await delivery.getByRole('status').innerText(), /not supported/i);
    assert.equal(await delivery.getByRole('button', { name: 'Enable system notifications', exact: true }).count(), 0, 'unsupported browsers do not expose a permission request');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the narrow permission status keeps the settings shell within the viewport');
  }, {
    initScript: installNotificationPermissionFixture,
    initScriptArg: { unsupported: true },
  });
});

test('Data states that sync is local-only and rejects a non-backup before restore is offered', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Data & backup' });
    const views = dialog.getByRole('tablist', { name: 'Data views', exact: true });
    assert.deepEqual(await views.getByRole('tab').allTextContents(), ['Backup', 'Sync']);
    await views.getByRole('tab', { name: 'Sync', exact: true }).click();
    const sync = dialog.getByRole('tabpanel', { name: 'Sync', exact: true });
    await assert.doesNotReject(sync.getByText('On this device only', { exact: true }).waitFor());

    await views.getByRole('tab', { name: 'Backup', exact: true }).click();
    const backup = dialog.getByRole('tabpanel', { name: 'Backup', exact: true });
    assert.match(await backup.innerText(), /stored in this browser/i);
    await assert.doesNotReject(backup.getByRole('button', { name: 'Download TimeTag backup (.json)', exact: true }).waitFor());
    await backup.getByRole('button', { name: 'Choose file', exact: true }).click();
    const input = backup.locator('input[type="file"]');
    await input.setInputFiles({ name: 'not-a-timetag-backup.json', mimeType: 'application/json', buffer: Buffer.from('{"tasks":[]}') });
    await assert.doesNotReject(backup.getByRole('alert').waitFor());
    assert.equal(await backup.getByRole('button', { name: 'Restore from this backup', exact: true }).count(), 0, 'an unreviewed or invalid file cannot expose the destructive restore action');
  });
});

test('Data keeps backup and restore available while reset and deletion stay safely disclosed on narrow screens', async () => {
  await withPage(async (page) => {
    const taskTitle = 'Data disclosure keeps local state';
    await createDataActiveTask(page, taskTitle);
    await page.setViewportSize({ width: 390, height: 740 });
    await assert.doesNotReject(page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ state: 'hidden' }));

    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    const storedBefore = await page.evaluate(() => Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, index) => {
        const key = localStorage.key(index);
        return [key, key === null ? null : localStorage.getItem(key)];
      }),
    ));
    await assert.doesNotReject(data.download.waitFor({ state: 'visible' }));
    await assert.doesNotReject(data.restore.waitFor({ state: 'visible' }));
    assert.equal(await data.dangerZone.evaluate((element) => element.open), false, 'reset and deletion start collapsed');
    assert.equal(await data.reset.isVisible(), false, 'reset is not exposed before the disclosure is opened');
    assert.equal(await data.deleteLocal.isVisible(), false, 'deletion is not exposed before the disclosure is opened');

    await data.dangerSummary.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((element) => element.open, await data.dangerZone.elementHandle());
    await assert.doesNotReject(data.reset.waitFor({ state: 'visible' }));
    await assert.doesNotReject(data.deleteLocal.waitFor({ state: 'visible' }));

    await data.reset.click();
    const confirmation = page.getByRole('dialog', { name: 'Restore default settings?', exact: true });
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
    await assert.doesNotReject(confirmation.waitFor({ state: 'hidden' }));
    assert.equal(await data.reset.evaluate((element) => document.activeElement === element), true, 'Cancel restores focus to the disclosed reset action');
    assert.deepEqual(await page.evaluate(() => Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, index) => {
        const key = localStorage.key(index);
        return [key, key === null ? null : localStorage.getItem(key)];
      }),
    )), storedBefore, 'opening and cancelling reset performs no destructive storage write');

    await data.reset.click();
    await assert.doesNotReject(confirmation.waitFor({ state: 'visible' }));
    await page.keyboard.press('Escape');
    await assert.doesNotReject(confirmation.waitFor({ state: 'hidden' }));
    assert.equal(await data.reset.evaluate((element) => document.activeElement === element), true, 'Escape also restores focus to the disclosed reset action');
    assert.deepEqual(await page.evaluate(() => Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, index) => {
        const key = localStorage.key(index);
        return [key, key === null ? null : localStorage.getItem(key)];
      }),
    )), storedBefore, 'dismissing the confirmation with Escape preserves all durable data');

    await data.dangerSummary.focus();
    await page.keyboard.press('Space');
    await page.waitForFunction((element) => !element.open, await data.dangerZone.elementHandle());
    await assert.doesNotReject(data.download.waitFor({ state: 'visible' }));
    await assert.doesNotReject(data.restore.waitFor({ state: 'visible' }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the narrow backup and disclosure layout does not overflow horizontally');
    await closeSettingsByBack(dialog);
    await assert.doesNotReject(visibleTaskRow(page, taskTitle).waitFor());
  });
});

test('Timer Presets protects defaults, keeps mode visibility independent, and shares timer default storage', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    const durationGroup = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    const duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true });
    const currentDefault = durationGroup.getByLabel('30 min visible', { exact: true });
    assert.equal(await duration.inputValue(), '30', 'a clean profile uses the approved 30-minute Duration default');
    assert.equal(await currentDefault.isChecked(), true);
    assert.equal(await currentDefault.isDisabled(), true);
    assert.equal(await currentDefault.getAttribute('tabindex'), '-1');

    await duration.selectOption('10');
    assert.equal(await duration.inputValue(), '10');
    const formerDefault = durationGroup.getByLabel('30 min visible', { exact: true });
    const selectedDefault = durationGroup.getByLabel('10 min visible', { exact: true });
    await formerDefault.uncheck();
    assert.equal(await formerDefault.isChecked(), false);
    assert.equal(await selectedDefault.isChecked(), true);
    assert.equal(await selectedDefault.isDisabled(), true);

    await selectTimerSettingsTab(dialog, 'Pomodoro');
    const pomodoroGroup = dialog.getByRole('group', { name: 'Presets shown in the Pomodoro menu', exact: true });
    for (const label of ['Classic (1×25) visible', 'Focus (2×25) visible', 'Quick (3×15) visible']) {
      assert.equal(await pomodoroGroup.getByLabel(label, { exact: true }).isChecked(), true);
    }
    assert.equal(await pomodoroGroup.getByLabel('Extended (4×25) visible', { exact: true }).isDisabled(), true);
    await selectTimerSettingsTab(dialog, 'Deadline');
    const deadlineGroup = dialog.getByRole('group', { name: 'Quick deadline options', exact: true });
    for (const label of ['1 day visible', '2 days visible', '5 days visible', '10 days visible']) {
      assert.equal(await deadlineGroup.getByLabel(label, { exact: true }).isChecked(), true);
    }

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Timer' })).dialog;
    const restoredDurationGroup = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    assert.equal(await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).inputValue(), '10');
    const restoredFormerDefault = restoredDurationGroup.getByLabel('30 min visible', { exact: true });
    assert.equal(await restoredFormerDefault.isChecked(), false);
    await restoredFormerDefault.check();
    assert.equal(await restoredFormerDefault.isChecked(), true);
  });
});

test('historic implicit 25-minute preferences retain their default when un-hiding 30, reloading, and exporting', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    let duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true });
    let visibility = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    assert.equal(await duration.inputValue(), '25', 'the historical hidden-30 signature hydrates with its former 25-minute default');
    const thirty = visibility.getByLabel('30 min visible', { exact: true });
    assert.equal(await thirty.isChecked(), false, 'the saved historical visibility choice initially hides 30 minutes');
    await thirty.check();
    await page.waitForFunction(() => {
      const raw = window.localStorage.getItem('timetag-timer-preset-settings');
      return window.localStorage.getItem('timetag-default-duration-minutes') === '25' &&
        raw !== null && !JSON.parse(raw).hiddenDurationMinutes.includes(30);
    });
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('timetag-default-duration-minutes')),
      '25',
      'a settings write materializes the historical default instead of silently changing it to 30',
    );

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Timer' })).dialog;
    duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true });
    visibility = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    assert.equal(await duration.inputValue(), '25', 'reload retains the materialized historical default');
    assert.equal(await visibility.getByLabel('30 min visible', { exact: true }).isChecked(), true, 'the requested visibility edit also survives reload');

    const download = page.waitForEvent('download', { timeout: 5000 });
    await (await dataSettings(dialog)).download.click();
    const exported = await readDownloadedJson(await download);
    assert.equal(exported.planner.preferences['timetag-default-duration-minutes'], '25', 'the public backup preserves the retained historical default');
  }, {
    initScript: () => {
      if (localStorage.getItem('timetag-timer-preset-settings') !== null) return;
      localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
        hiddenDurationMinutes: [30],
        pomodoro: { defaultId: 'extended', hiddenIds: [] },
        deadline: { defaultId: '1d', hiddenIds: [] },
      }));
    },
  });

  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    assert.equal(
      await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).inputValue(),
      '30',
      'a fresh profile without the historical hidden-30 signature stays on the current 30-minute default',
    );
    assert.equal(await page.evaluate(() => window.localStorage.getItem('timetag-default-duration-minutes')), null);
  });
});

test('custom duration labels localize only generated labels and retranslate a duplicate validation error', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    const custom = dialog.getByRole('group', { name: 'Custom durations', exact: true });
    assert.equal(await custom.getByText('Imported Focus Block', { exact: true }).count(), 1, 'an imported user title is preserved verbatim');
    const minutes = custom.getByLabel('Minutes', { exact: true });
    await minutes.fill('90');
    await custom.getByRole('button', { name: 'Add duration', exact: true }).click();
    await assert.doesNotReject(custom.getByText('90 min', { exact: true }).waitFor());

    await minutes.fill('90');
    await custom.getByRole('button', { name: 'Add duration', exact: true }).click();
    const error = custom.getByRole('alert');
    assert.equal(await error.innerText(), 'This duration is already in the list.');

    await selectSettingsSection(dialog, 'General');
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    const localized = page.locator('#timetag-settings-panel');
    await localized.getByRole('navigation', { name: 'Разделы настроек', exact: true }).getByRole('button', { name: 'Таймеры', exact: true }).click();
    await localized.getByRole('tablist', { name: 'Настройки таймера', exact: true }).getByRole('tab', { name: 'Таймер', exact: true }).click();
    const localizedCustom = localized.getByRole('group', { name: 'Свои варианты времени', exact: true });
    await assert.doesNotReject(localizedCustom.getByText('90 мин', { exact: true }).waitFor());
    assert.equal(await localizedCustom.getByText('Imported Focus Block', { exact: true }).count(), 1, 'locale changes never overwrite imported user titles');
    assert.equal(await localizedCustom.getByRole('alert').innerText(), 'Такое время уже есть в списке.', 'the existing duplicate error is derived from the active locale');
  }, {
    initScript: () => localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
      hiddenDurationMinutes: [10, 25, 45],
      customDurationPresets: [{ id: 'imported-title', label: 'Imported Focus Block', minutes: 12.5 }],
      hiddenCustomDurationIds: [],
      pomodoro: { defaultId: 'extended', hiddenIds: [] },
      deadline: { defaultId: '1d', hiddenIds: [] },
    })),
  });
});

test('a Settings-created fractional custom duration remains selected and creates a whole-second 4:06 task', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    const custom = dialog.getByRole('group', { name: 'Custom durations', exact: true });
    await custom.getByLabel('Minutes', { exact: true }).fill('4.1');
    await custom.getByRole('button', { name: 'Add duration', exact: true }).click();
    await assert.doesNotReject(custom.getByText('4.1 min', { exact: true }).waitFor());
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    const durationTrigger = page.getByRole('button', { name: /^Change timer duration \(/ });
    await durationTrigger.click();
    const fractionalPreset = page.getByRole('button', { name: '4.1 min', exact: true });
    assert.equal(await fractionalPreset.getAttribute('aria-pressed'), 'false', 'the unselected custom duration is not marked active');
    await fractionalPreset.click();

    await durationTrigger.click();
    assert.equal(await fractionalPreset.getAttribute('aria-pressed'), 'true', 'the picker compares the selected custom duration by its rounded whole seconds');
    await page.keyboard.press('Escape');

    const title = 'Rounded 4.1-minute custom task';
    await composerTaskTitleControl(page).fill(title);
    await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = visibleTaskRow(page, title);
    await assert.doesNotReject(row.waitFor());
    assert.match(await row.innerText(), /\b4:06\b/, 'the visible task clock is 246 seconds, not the truncated 4:05');

    await page.waitForFunction((taskTitle) => {
      const snapshot = JSON.parse(localStorage.getItem('timetag-tasks') ?? '{"tasks":[]}');
      return snapshot.tasks.some((task) => task.title === taskTitle && task.originalDurationSec === 246 && task.remainingSec === 246);
    }, title);
    const stored = await page.evaluate((taskTitle) => {
      const snapshot = JSON.parse(localStorage.getItem('timetag-tasks') ?? '{"tasks":[]}');
      return snapshot.tasks.find((task) => task.title === taskTitle) ?? null;
    }, title);
    assert.ok(stored, 'the created task is persisted through the public task form');
    assert.equal(stored.originalDurationSec, 246);
    assert.equal(stored.remainingSec, 246);
  }, { fixedTime: new Date('2035-01-01T00:00:00.000Z') });
});

test('a queued historical preset edit cannot overwrite an explicit 30-minute default after the shared writer lock releases', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => new Promise((acquired) => {
      let release;
      window.__timetagPresetWriterRace = {
        releaseLock() { release(); },
      };
      void navigator.locks.request('timetag-tasks', async () => {
        acquired();
        await new Promise((resolve) => { release = resolve; });
      });
    }));

    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    const duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true });
    const visibility = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    await duration.selectOption('30');
    await visibility.getByLabel('5 min visible', { exact: true }).uncheck();

    await page.evaluate(() => window.__timetagPresetWriterRace.releaseLock());
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-preset-settings');
      return raw !== null && JSON.parse(raw).hiddenDurationMinutes.includes(5);
    });
    assert.equal(
      await page.evaluate(() => localStorage.getItem('timetag-default-duration-minutes')),
      '30',
      'the later visibility write retains the explicit 30-minute choice instead of re-inferring historical 25',
    );
  }, {
    initScript: () => {
      localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
        hiddenDurationMinutes: [30],
        pomodoro: { defaultId: 'extended', hiddenIds: [] },
        deadline: { defaultId: '1d', hiddenIds: [] },
      }));

      let held = false;
      const queue = [];
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
          request(_name, callback) {
            return new Promise((resolve, reject) => {
              const run = async () => {
                try {
                  resolve(await callback());
                } catch (error) {
                  reject(error);
                } finally {
                  held = false;
                  queue.shift()?.();
                }
              };
              if (held) queue.push(run);
              else {
                held = true;
                void run();
              }
            });
          },
        },
      });
    },
  });
});

test('a queued peer default remains durable when a historical Settings page edits visibility behind it', async () => {
  await withPage(async (page) => {
    let held = false;
    let acquireCalls = 0;
    let resolvePeerQueued;
    let resolveLocalQueued;
    const peerQueued = new Promise((resolve) => { resolvePeerQueued = resolve; });
    const localQueued = new Promise((resolve) => { resolveLocalQueued = resolve; });
    const bounded = (promise, label) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} did not queue within 5 seconds`)), 5000)),
    ]);
    const waiters = [];
    const context = page.context();
    await context.exposeFunction('__timetagSharedPresetLockAcquire', () => new Promise((resolve) => {
      acquireCalls += 1;
      if (acquireCalls === 2) resolvePeerQueued();
      if (acquireCalls === 3) resolveLocalQueued();
      const acquire = () => {
        held = true;
        resolve();
      };
      if (held) waiters.push(acquire);
      else acquire();
    }));
    await context.exposeFunction('__timetagSharedPresetLockRelease', () => {
      held = false;
      waiters.shift()?.();
    });
    const installSharedPlannerLock = () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
          async request(_name, callback) {
            await window.__timetagSharedPresetLockAcquire();
            try {
              return await callback();
            } finally {
              await window.__timetagSharedPresetLockRelease();
            }
          },
        },
      });
    };
    const peer = await context.newPage();
    try {
      await peer.route('**/api/account/current', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ account: null }),
      }));
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Timer' })).dialog;
      const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
      // Both recovered Settings views are now ready; only the tested writes
      // below may be queued behind this shared writer blocker.
      await page.evaluate(installSharedPlannerLock);
      await peer.evaluate(installSharedPlannerLock);
      await page.evaluate(() => new Promise((acquired) => {
        let release;
        window.__timetagPresetPeerRace = { releaseLock() { release(); } };
        void navigator.locks.request('timetag-tasks', async () => {
          acquired();
          await new Promise((resolve) => { release = resolve; });
        });
      }));
      await peerDialog.getByRole('tabpanel', { name: 'Timer', exact: true })
        .getByLabel('Default timer duration', { exact: true }).selectOption('60');
      await bounded(peerQueued, 'peer default write');

      assert.equal(
        await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).inputValue(),
        '25',
        'the historical tab has not yet observed the queued peer default',
      );
      await dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true })
        .getByLabel('5 min visible', { exact: true }).uncheck();
      await bounded(localQueued, 'historical visibility write');

      await page.evaluate(() => window.__timetagPresetPeerRace.releaseLock());
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-preset-settings');
        return raw !== null && JSON.parse(raw).hiddenDurationMinutes.includes(5) &&
          !JSON.parse(raw).hiddenDurationMinutes.includes(60);
      });
      assert.equal(
        await page.evaluate(() => localStorage.getItem('timetag-default-duration-minutes')),
        '60',
        'the queued historical writer cannot overwrite the peer\'s explicit 60-minute partner value',
      );
    } finally {
      await page.evaluate(() => window.__timetagPresetPeerRace?.releaseLock?.()).catch(() => undefined);
      await peer.close();
    }
  }, {
    initScript: () => localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
      hiddenDurationMinutes: [30],
      pomodoro: { defaultId: 'extended', hiddenIds: [] },
      deadline: { defaultId: '1d', hiddenIds: [] },
    })),
  });
});

test('a peer 4.1-minute addition followed by hiding 5 minutes retains both preferences after a historical writer releases', async () => {
  await withPage(async (page) => {
    const context = page.context();
    const peer = await context.newPage();
    let held = false;
    const waiters = [];
    let acquireCalls = 0;
    let resolveLocalQueued;
    let resolvePeerQueued;
    const localQueued = new Promise((resolve) => { resolveLocalQueued = resolve; });
    const peerQueued = new Promise((resolve) => { resolvePeerQueued = resolve; });
    const bounded = (promise, label) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} did not queue within 5 seconds`)), 5000)),
    ]);
    try {
      await peer.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
      const peerDialog = (await openSettings(peer, { section: 'Timers', timerTab: 'Timer' })).dialog;
      assert.equal(await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).inputValue(), '25', 'the fixture begins with the historical implicit 25-minute default');

      await context.exposeFunction('__timetagPresetQueueAcquire', () => new Promise((resolve) => {
        acquireCalls += 1;
        if (acquireCalls === 2) resolvePeerQueued();
        if (acquireCalls === 3) resolveLocalQueued();
        const grant = () => { held = true; resolve(); };
        if (held) waiters.push(grant);
        else grant();
      }));
      await context.exposeFunction('__timetagPresetQueueRelease', () => { held = false; waiters.shift()?.(); });
      const installLock = () => {
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          value: {
            async request(_name, callback) {
              await window.__timetagPresetQueueAcquire();
              try { return await callback(); } finally { await window.__timetagPresetQueueRelease(); }
            },
          },
        });
      };
      await page.evaluate(installLock);
      await peer.evaluate(installLock);
      await page.evaluate(() => new Promise((acquired) => {
        window.__timetagPresetQueueReleaseHeld = () => window.__timetagPresetQueueRelease();
        void navigator.locks.request('timetag-tasks', async () => {
          acquired();
          await new Promise((resolve) => { window.__timetagPresetQueueReleaseHeld = resolve; });
        });
      }));

      const peerCustom = peerDialog.getByRole('group', { name: 'Custom durations', exact: true });
      await peerCustom.getByLabel('Minutes', { exact: true }).fill('4.1');
      await peerCustom.getByRole('button', { name: 'Add duration', exact: true }).click();
      await assert.doesNotReject(peerCustom.getByText('4.1 min', { exact: true }).waitFor());
      await bounded(peerQueued, 'peer custom duration write');
      await dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true }).getByLabel('5 min visible', { exact: true }).uncheck();
      await bounded(localQueued, 'historical visibility write');

      await page.evaluate(() => window.__timetagPresetQueueReleaseHeld());
      await page.waitForFunction(() => {
        const raw = localStorage.getItem('timetag-timer-preset-settings');
        if (!raw) return false;
        const settings = JSON.parse(raw);
        return localStorage.getItem('timetag-default-duration-minutes') === '25' &&
          settings.hiddenDurationMinutes.includes(5) &&
          settings.customDurationPresets?.some((preset) => preset.minutes === 4.1);
      }, undefined, { timeout: 5000 });
    } finally {
      await page.evaluate(() => window.__timetagPresetQueueReleaseHeld?.()).catch(() => undefined);
      await peer.close();
    }
  }, {
    initScript: () => localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
      hiddenDurationMinutes: [30],
      pomodoro: { defaultId: 'extended', hiddenIds: [] },
      deadline: { defaultId: '1d', hiddenIds: [] },
    })),
  });
});

test('a historical visibility write restores 25 minutes after a failed 60-minute choice and makes a complete backup downloadable', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    const duration = dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true });
    const visibility = dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true });
    assert.equal(await duration.inputValue(), '25', 'the fixture starts with its historical implicit duration');
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function rejectOnlySixtyMinutes(key, value) {
        if (key === 'timetag-default-duration-minutes' && value === '60') {
          window.__timetagDurationPreferenceFailure.attempted = true;
          throw new Error('forced 60-minute duration preference failure');
        }
        return original.call(this, key, value);
      };
      window.__timetagDurationPreferenceFailure = { attempted: false, restore() { Storage.prototype.setItem = original; } };
    });
    await duration.selectOption('60');
    await page.waitForFunction(() => window.__timetagDurationPreferenceFailure.attempted === true);
    await page.evaluate(() => window.__timetagDurationPreferenceFailure.restore());

    await visibility.getByLabel('5 min visible', { exact: true }).uncheck();
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-timer-preset-settings');
      return localStorage.getItem('timetag-default-duration-minutes') === '25' && raw !== null && JSON.parse(raw).hiddenDurationMinutes.includes(5);
    }, undefined, { timeout: 5000 });

    const data = await dataSettings(dialog);
    const download = page.waitForEvent('download', { timeout: 5000 });
    await data.download.click();
    const backup = await readDownloadedJson(await download);
    assert.equal(backup.planner.preferences['timetag-default-duration-minutes'], '25', 'the completed historical recovery clears the failed-duration export guard only after durable 25-minute recovery');
  }, {
    initScript: () => localStorage.setItem('timetag-timer-preset-settings', JSON.stringify({
      hiddenDurationMinutes: [30],
      pomodoro: { defaultId: 'extended', hiddenIds: [] },
      deadline: { defaultId: '1d', hiddenIds: [] },
    })),
  });
});

test('Timer Presets snapshots a titled composer until submission, then seeds the next draft', async () => {
  const fixedTime = new Date('2031-04-05T09:30:00.000Z');
  const focusPresetName = 'Focus 25 focus time 5 short break duration 15 long break duration 2 focus sessions';
  await withPage(async (page) => {
    const title = composerTaskTitleControl(page);
    const selectMode = async (mode) => {
      await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
      await page.getByRole('menuitem', { name: mode, exact: true }).click();
    };
    const durationTrigger = () => page.getByRole('button', { name: /^Change timer duration \(/ });
    const pomodoroTrigger = () => page.getByRole('button', { name: /Pomodoro:/ });
    const deadlineTrigger = () => page.getByRole('button', { name: /^Deadline:/ });
    const expectDurationMenu = async (showFiveMinutes) => {
      await durationTrigger().click();
      const picker = page.getByRole('dialog', { name: 'Set timer duration', exact: true });
      assert.equal(await picker.getByRole('button', { name: '5 min', exact: true }).count(), showFiveMinutes ? 1 : 0);
      await picker.getByRole('button', { name: 'Close duration picker', exact: true }).click();
    };
    const expectPreset = async (trigger, dialogName, label, shouldExist) => {
      await trigger.click();
      const popup = page.getByRole('dialog', { name: dialogName, exact: true });
      assert.equal(await popup.getByRole('button', { name: label, exact: true }).count(), shouldExist ? 1 : 0);
      await page.keyboard.press('Escape');
    };
    const expectSelectedPreset = async (trigger, dialogName, label) => {
      await trigger.click();
      const popup = page.getByRole('dialog', { name: dialogName, exact: true });
      assert.equal(await popup.getByRole('button', { name: label, exact: true }).getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('Escape');
    };

    // A title, not a manual timer choice, establishes the per-draft snapshot.
    await title.fill('Preset snapshot survives Settings');
    assert.match(await durationTrigger().innerText(), /30 min/);
    await expectDurationMenu(true);

    await selectMode('Pomodoro');
    assert.match(await pomodoroTrigger().innerText(), /Extended.*25 min/);
    await expectPreset(pomodoroTrigger(), 'Pomodoro', focusPresetName, true);

    await selectMode('Deadline');
    await expectSelectedPreset(deadlineTrigger(), 'Deadline', '1 day');
    await expectPreset(deadlineTrigger(), 'Deadline', '2 days', true);

    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Timer' });
    await dialog.getByRole('tabpanel', { name: 'Timer', exact: true }).getByLabel('Default timer duration', { exact: true }).selectOption('45');
    await dialog.getByRole('group', { name: 'Durations shown in the timer menu', exact: true }).getByLabel('5 min visible', { exact: true }).uncheck();
    await selectTimerSettingsTab(dialog, 'Pomodoro');
    await dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true }).selectOption('quick');
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '25', 'selecting Quick changes only the next default until Apply preset is clicked');
    await dialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
    await dialog.getByRole('group', { name: 'Presets shown in the Pomodoro menu', exact: true }).getByLabel('Focus (2×25) visible', { exact: true }).uncheck();
    await selectTimerSettingsTab(dialog, 'Deadline');
    await dialog.getByRole('combobox', { name: 'Default deadline', exact: true }).selectOption('10d');
    await dialog.getByRole('group', { name: 'Quick deadline options', exact: true }).getByLabel('2 days visible', { exact: true }).uncheck();
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();

    // Switching modes inside the begun draft must keep the original defaults and menus.
    await selectMode('Timer');
    assert.match(await durationTrigger().innerText(), /30 min/);
    await expectDurationMenu(true);
    await selectMode('Pomodoro');
    assert.match(await pomodoroTrigger().innerText(), /Extended.*25 min/);
    await expectPreset(pomodoroTrigger(), 'Pomodoro', focusPresetName, true);
    await selectMode('Deadline');
    await expectSelectedPreset(deadlineTrigger(), 'Deadline', '1 day');
    await expectPreset(deadlineTrigger(), 'Deadline', '2 days', true);

    await selectMode('Timer');
    await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();

    // A successful submit ends the snapshot: the next untouched draft adopts Settings.
    assert.match(await durationTrigger().innerText(), /45 min/);
    await expectDurationMenu(false);
    await selectMode('Pomodoro');
    assert.match(await pomodoroTrigger().innerText(), /Quick.*15 min/);
    await expectPreset(pomodoroTrigger(), 'Pomodoro', focusPresetName, false);
    await selectMode('Deadline');
    await expectSelectedPreset(deadlineTrigger(), 'Deadline', '10 days');
    await expectPreset(deadlineTrigger(), 'Deadline', '2 days', false);
  }, { fixedTime });
});

test('Timer Presets retains a divergent custom Pomodoro schedule while previewing the selected default', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
    const focusDuration = dialog.getByLabel('Focus time in minutes', { exact: true });
    const autoBreaks = dialog.getByLabel('Start breaks automatically after focus sessions', { exact: true });
    const autoFocus = dialog.getByLabel('Start focus sessions automatically after breaks', { exact: true });
    await autoBreaks.uncheck();
    await autoFocus.check();
    const preservedSwitches = {
      autoBreaks: await autoBreaks.isChecked(),
      autoFocus: await autoFocus.isChecked(),
    };
    await focusDuration.fill('30');
    await focusDuration.blur();
    let pomodoroDefault = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    assert.equal(await pomodoroDefault.inputValue(), 'extended', 'the selected default remains visible while the current Mode configuration is custom');
    await assert.doesNotReject(dialog.getByText(/Custom:/, { exact: true }).waitFor());
    const extendedVisible = dialog.getByRole('group', { name: 'Presets shown in the Pomodoro menu', exact: true }).getByLabel('Extended (4×25) visible', { exact: true });
    assert.equal(await extendedVisible.isChecked(), true, 'the last explicitly named Pomodoro default stays visible while Custom is selected');
    assert.equal(await extendedVisible.isDisabled(), true, 'the last explicitly named Pomodoro default stays protected while Custom is selected');

    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pomodoro', exact: true }).click();
    const pomodoro = page.getByRole('button', { name: /Custom Pomodoro/ });
    assert.match(await pomodoro.innerText(), /30/, 'a fresh Pomodoro composer adopts the custom Mode default');
    await pomodoro.click();
    const pomodoroPicker = page.getByRole('dialog', { name: 'Pomodoro', exact: true });
    await pomodoroPicker.getByRole('button', { name: 'Custom', exact: true }).click();
    assert.equal(await pomodoroPicker.getByRole('spinbutton', { name: 'Focus time', exact: true }).inputValue(), '30', 'the compact Custom editor starts from the custom Mode default');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    pomodoroDefault = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    await pomodoroDefault.selectOption('quick');
    assert.equal(await pomodoroDefault.inputValue(), 'quick', 'a different named scheme becomes the selected default without applying its timings');
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '30', 'selecting a different default does not overwrite divergent custom focus time');
    await pomodoroDefault.selectOption('extended');
    assert.equal(await pomodoroDefault.inputValue(), 'extended', 'returning to the previous named scheme leaves the custom schedule intact');
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '30', 'returning to a named default does not overwrite divergent custom focus time');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '5');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '15');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '4');
    await assert.doesNotReject(dialog.getByText('Default: Extended (4×25)', { exact: true }).waitFor());
    await assert.doesNotReject(dialog.getByText('4 × 25 = 1 h 40 min of work', { exact: true }).waitFor());
    await assert.doesNotReject(dialog.getByText(/Custom:/, { exact: true }).waitFor());
    const extendedVisibleAfterRestore = dialog.getByRole('group', { name: 'Presets shown in the Pomodoro menu', exact: true }).getByLabel('Extended (4×25) visible', { exact: true });
    assert.equal(await extendedVisibleAfterRestore.isChecked(), true, 'the selected Pomodoro default remains visible');
    assert.equal(await extendedVisibleAfterRestore.isDisabled(), true, 'the selected Pomodoro default cannot be hidden');

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const restoredDefault = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    assert.equal(await restoredDefault.inputValue(), 'extended', 'the named default selected around a custom schedule survives reload');
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '30', 'the divergent custom focus value survives selecting named schemes and reload');

    await restoredDefault.selectOption('quick');
    const applyPreset = dialog.getByRole('button', { name: 'Apply preset', exact: true });
    await assert.doesNotReject(applyPreset.waitFor({ state: 'visible' }));
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '30', 'selecting Quick only changes the preview/default until Apply preset is clicked');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '5', 'Quick selection leaves the divergent custom short break intact before Apply preset');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '15', 'Quick selection leaves the divergent custom long break intact before Apply preset');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '4', 'Quick selection leaves the divergent custom cycle count intact before Apply preset');
    await applyPreset.click();
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '15', 'Apply preset replaces the divergent focus duration with Quick timings');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '3', 'Apply preset replaces the divergent short-break duration with Quick timings');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '10', 'Apply preset replaces the divergent long-break duration with Quick timings');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '3', 'Apply preset replaces the divergent cycle count with Quick timings');
    assert.equal(await dialog.getByLabel('Start breaks automatically after focus sessions', { exact: true }).isChecked(), preservedSwitches.autoBreaks, 'Apply preset preserves the existing break auto-start switch');
    assert.equal(await dialog.getByLabel('Start focus sessions automatically after breaks', { exact: true }).isChecked(), preservedSwitches.autoFocus, 'Apply preset preserves the existing focus auto-start switch');

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    assert.equal(await dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true }).inputValue(), 'quick', 'the applied named scheme survives reload');
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '15', 'the applied Quick focus timing survives reload');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '3', 'the applied Quick short-break timing survives reload');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '10', 'the applied Quick long-break timing survives reload');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '3', 'the applied Quick cycle count survives reload');
    assert.equal(await dialog.getByLabel('Start breaks automatically after focus sessions', { exact: true }).isChecked(), preservedSwitches.autoBreaks, 'the preserved break auto-start switch survives reload');
    assert.equal(await dialog.getByLabel('Start focus sessions automatically after breaks', { exact: true }).isChecked(), preservedSwitches.autoFocus, 'the preserved focus auto-start switch survives reload');
    await dialog.getByLabel('Focus time in minutes', { exact: true }).fill('30');
    await dialog.getByLabel('Focus time in minutes', { exact: true }).blur();
    await selectSettingsSection(dialog, 'General');
    await dialog.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    const localized = page.locator('#timetag-settings-panel');
    await localized.getByRole('navigation', { name: 'Разделы настроек', exact: true }).getByRole('button', { name: 'Таймеры', exact: true }).click();
    await localized.getByRole('tablist', { name: 'Настройки таймера', exact: true }).getByRole('tab', { name: 'Помодоро', exact: true }).click();
    await assert.doesNotReject(localized.getByRole('button', { name: 'Применить схему', exact: true }).waitFor({ state: 'visible' }));
  });
});

test('Selecting Pomodoro defaults only persists the choice until Apply replaces a matching manual schedule', async () => {
  await withPage(async (page) => {
    let dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const cycles = dialog.getByLabel('Number of focus sessions', { exact: true });
    await cycles.fill('2');
    await cycles.blur();
    const selectedDefault = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    assert.equal(await selectedDefault.inputValue(), 'extended', 'the manual two-session schedule begins from the Extended default');
    await selectedDefault.selectOption('focus');
    await page.reload({ waitUntil: 'networkidle' });

    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    const reloadedDefault = dialog.getByRole('combobox', { name: 'Default Pomodoro preset', exact: true });
    assert.equal(await reloadedDefault.inputValue(), 'focus', 'selecting Focus is durable without applying any timings');
    await reloadedDefault.selectOption('quick');
    for (const [label, expected] of [
      ['Focus time in minutes', '25'],
      ['Short break duration in minutes', '5'],
      ['Long break duration in minutes', '15'],
      ['Number of focus sessions', '2'],
    ]) assert.equal(await dialog.getByLabel(label, { exact: true }).inputValue(), expected, `selecting Quick does not replace ${label} before Apply preset`);
    await dialog.getByRole('button', { name: 'Apply preset', exact: true }).click();
    assert.equal(await dialog.getByLabel('Focus time in minutes', { exact: true }).inputValue(), '15', 'Apply preset replaces the manual focus time with Quick');
    assert.equal(await dialog.getByLabel('Short break duration in minutes', { exact: true }).inputValue(), '3', 'Apply preset replaces the manual short break with Quick');
    assert.equal(await dialog.getByLabel('Long break duration in minutes', { exact: true }).inputValue(), '10', 'Apply preset replaces the manual long break with Quick');
    assert.equal(await dialog.getByLabel('Number of focus sessions', { exact: true }).inputValue(), '3', 'Apply preset replaces the manual session count with Quick');
  });
});

test('Timer Presets restores an untouched Deadline default after submission', async () => {
  await withPage(async (page) => {
    const title = composerTaskTitleControl(page);
    const selectDeadline = async () => {
      await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
    };

    await selectDeadline();
    const preset = page.getByRole('button', { name: /^Deadline:/ });
    await preset.click();
    const initialPicker = page.getByRole('dialog', { name: 'Deadline', exact: true });
    assert.equal(await initialPicker.getByRole('button', { name: '1 day', exact: true }).getAttribute('aria-pressed'), 'true', 'the initial Deadline default is selected');
    await page.keyboard.press('Escape');

    await title.fill('Deadline default survives submission');
    await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    await assert.doesNotReject(page.getByText('Deadline default survives submission', { exact: true }).waitFor());
    assert.equal(await title.inputValue(), '', 'successful submission resets the composer draft');

    await preset.click();
    const restoredPicker = page.getByRole('dialog', { name: 'Deadline', exact: true });
    assert.equal(await restoredPicker.getByRole('button', { name: '1 day', exact: true }).getAttribute('aria-pressed'), 'true', 'submission does not change the selected Deadline preset');
  });
});

test('Settings is a view, so pointer activity outside its content cannot dismiss it', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const spacing = taskSpacingControl(dialog, 'Comfortable');
    await chooseSettingsRadio(spacing);
    assert.equal(await dialog.isVisible(), true);

    await page.locator('.timetag-header').click({ position: { x: 4, y: 4 } });
    assert.equal(await dialog.isVisible(), true);
  });
});

test('Timer Behavior Auto Start persists immediately through reload and every Settings dismissal', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Behavior' });
    await assert.doesNotReject(dialog.locator('#timetag-settings-page-title').waitFor());
    const setting = generalAutoStartControl(dialog);
    assert.equal(await setting.isChecked(), true, 'a clean profile defaults Timer Behavior Auto Start to On');

    await setting.uncheck();
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    assert.equal(await generalAutoStartControl(dialog).isChecked(), false, 'Off is saved before Settings closes');

    await generalAutoStartControl(dialog).check();
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    assert.equal(await generalAutoStartControl(dialog).isChecked(), true, 'On is saved before Settings closes');

    await generalAutoStartControl(dialog).uncheck();
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    await openComposerTimerControls(page);
    assert.equal(await composerAutoStartControl(page).isChecked(), false, 'X dismissal retains Off for the current new-task form');

    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    await generalAutoStartControl(dialog).check();
    await closeSettingsByBack(dialog);
    assert.equal(await composerAutoStartControl(page).isChecked(), true, 'Back retains On for the current new-task form');

    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    await generalAutoStartControl(dialog).uncheck();
    await closeSettingsByBack(dialog);
    assert.equal(await composerAutoStartControl(page).isChecked(), false, 'Back retains Off for the current new-task form');

    await page.evaluate(() => localStorage.setItem('timetag-auto-start-new-tasks', 'malformed'));
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    assert.equal(await generalAutoStartControl(dialog).isChecked(), true, 'an unknown persisted Auto Start value falls back to the approved On default');
  });
});

test('Timer Behavior Auto Start is a per-task default and changing it does not stop an existing timer', async () => {
  await withPage(async (page) => {
    const autoStart = page.getByLabel('Start immediately', { exact: true });
    const showOptions = page.getByRole('button', { name: 'Show options', exact: true });
    await showOptions.click();
    await assert.doesNotReject(autoStart.waitFor());
    assert.equal(await autoStart.isChecked(), true, 'the first form receives the default On setting');
    await autoStart.uncheck();
    await composerTaskTitleControl(page).fill('One-time Auto Start override');
      await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const overriddenTask = taskRow(page, 'One-time Auto Start override');
    await assert.doesNotReject(overriddenTask.getByRole('button', { name: 'Start timer' }).waitFor());

    assert.equal(await autoStart.isChecked(), true, 'the next form restores General rather than reusing the one-task override');
    await composerTaskTitleControl(page).fill('Default Auto Start task');
    await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const runningTask = taskRow(page, 'Default Auto Start task');
    await assert.doesNotReject(runningTask.getByRole('button', { name: 'Pause timer' }).waitFor());

    const timer = runningTask.getByText(/^\d+:\d\d$/);
    const before = await timer.innerText();
    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Behavior' });
    await generalAutoStartControl(dialog).uncheck();
    await page.keyboard.press('Escape');
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));
    await waitForTextChange(timer, before);
    assert.notEqual(await timer.innerText(), before, 'changing the default leaves the already-running timer progressing');
    await assert.doesNotReject(runningTask.getByRole('button', { name: 'Pause timer' }).waitFor());
  });
});

test('Pomodoro Mode number fields retain invalid drafts without replacing the saved integer', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' });
    const cases = [
      { label: 'Focus time in minutes', key: 'workDurationMin', valid: 18, outOfRange: 61 },
      { label: 'Short break duration in minutes', key: 'shortBreakMin', valid: 7, outOfRange: 31 },
      { label: 'Long break duration in minutes', key: 'longBreakMin', valid: 22, outOfRange: 61 },
      { label: 'Number of focus sessions', key: 'cycles', valid: 3, outOfRange: 11 },
    ];
    const savedPomodoro = async () => {
      const raw = await page.evaluate(() => window.localStorage.getItem('timetag-timer-mode-preferences'));
      assert.ok(raw, 'a valid Pomodoro change must create persisted preferences');
      return JSON.parse(raw).pomodoro;
    };

    for (const setting of cases) {
      const field = dialog.getByLabel(setting.label, { exact: true });

      await field.fill(String(setting.valid));
      assert.equal(await field.inputValue(), String(setting.valid), `${setting.label} keeps a valid draft until the edit completes`);
      await field.blur();
      await page.waitForFunction(({ key, value }) => {
        const raw = window.localStorage.getItem('timetag-timer-mode-preferences');
        return raw !== null && JSON.parse(raw).pomodoro[key] === value;
      }, { key: setting.key, value: setting.valid });
      assert.equal((await savedPomodoro())[setting.key], setting.valid, `${setting.label} saves a completed valid integer`);

      await field.focus();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      assert.equal(await field.inputValue(), '', `${setting.label} remains blank while the user replaces its value`);
      assert.equal((await savedPomodoro())[setting.key], setting.valid, `${setting.label} keeps its saved value while blank`);

      for (const raw of ['1.5', String(setting.outOfRange)]) {
        await field.fill(raw);
        assert.equal(await field.inputValue(), raw, `${setting.label} retains the invalid draft ${raw}`);
        assert.equal((await savedPomodoro())[setting.key], setting.valid, `${setting.label} does not persist invalid ${raw}`);
      }

      await dialog.getByRole('button', { name: 'Close settings', exact: true }).focus();
      assert.equal(await field.inputValue(), String(setting.valid), `${setting.label} restores its last valid value on blur`);
    }

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Pomodoro' })).dialog;
    for (const setting of cases) {
      assert.equal(
        await dialog.getByLabel(setting.label, { exact: true }).inputValue(),
        String(setting.valid),
        `${setting.label} restores the latest valid value after reload`,
      );
    }
  });
});

test('Timer Runtime defaults to Multiple timers and persists an explicit One timer choice', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Behavior' });
    let runtime = runtimeControls(dialog);
    assert.equal(await runtime.multiple.isChecked(), true, 'an empty profile defaults to Multiple timers');
    assert.equal(await runtime.one.isChecked(), false);

    await runtime.one.check();
    assert.equal(await runtime.one.isChecked(), true);
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Timers', timerTab: 'Behavior' })).dialog;
    runtime = runtimeControls(dialog);
    assert.equal(await runtime.one.isChecked(), true, 'Runtime is one preference across a reload');
    assert.equal(await runtime.multiple.isChecked(), false);
  });
});

test('One timer blocks mixed selected Start accessibly until only one working task remains', async () => {
  await withPage(async (page) => {
    const autoStart = page.getByLabel('Start immediately', { exact: true });
    await page.getByRole('button', { name: 'Show options', exact: true }).click();
    await assert.doesNotReject(autoStart.waitFor());
    await autoStart.uncheck();
    await composerTaskTitleControl(page).fill('One timer working candidate');
    await composerTaskTitleControl(page).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const working = visibleTaskRow(page, 'One timer working candidate');
    await assert.doesNotReject(working.waitFor());
    await createDeadlineTask(page, 'One timer absolute deadline');

    const { dialog } = await openSettings(page, { section: 'Timers', timerTab: 'Behavior' });
    await runtimeControls(dialog).one.check();
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByLabel('Select One timer working candidate', { exact: true }).check();
    await page.getByLabel('Select One timer absolute deadline', { exact: true }).check();

    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const start = selection.getByRole('button', { name: 'Start', exact: true });
    const hint = 'To start a timer, leave only one task selected';
    assert.equal(await start.getAttribute('aria-disabled'), 'true');
    const tooltip = selection.locator('[role="tooltip"]');
    assert.equal(await tooltip.textContent(), hint, 'hint is exposed before pointer-only presentation');
    await start.hover();
    assert.equal(await tooltip.isVisible(), true, 'hint is visible on the guarded Start hover target');
    await start.focus();
    assert.equal(await start.evaluate((element) => document.activeElement === element), true, 'blocked Start remains keyboard reachable');
    await start.press('Enter');
    assert.equal(await working.getByRole('button', { name: 'Start timer', exact: true }).count(), 1, 'guarded Enter cannot start from mixed selection');

    await page.getByLabel('Select One timer absolute deadline', { exact: true }).uncheck();
    assert.equal(await start.getAttribute('aria-disabled'), null);
    assert.equal(await start.isDisabled(), false, 'one selected working task re-enables shared Start');
    await start.click();
    await assert.doesNotReject(working.getByRole('button', { name: 'Pause timer', exact: true }).waitFor());
  });
});

test('Deadline has wall-clock-only controls and persists only an explicit valid row edit', async () => {
  await withPage(async (page) => {
    const row = await createDeadlineTask(page, 'Editable absolute deadline');
    assert.equal(await row.getByRole('button', { name: /Start timer|Pause timer|Reset timer/ }).count(), 0, 'Deadline row has no direct timer control');

    await row.getByRole('button', { name: 'Pin Editable absolute deadline', exact: true }).click();
    const pinnedToggle = page.getByRole('button', { name: /^Pinned · 1$/ });
    if (await pinnedToggle.getAttribute('aria-expanded') === 'false') await pinnedToggle.click();
    const pinned = page.locator('#timetag-pinned-panel');
    await assert.doesNotReject(pinned.waitFor({ state: 'visible' }));
    await assert.doesNotReject(pinned.getByRole('heading', { name: 'Editable absolute deadline', exact: true }).waitFor());
    await assert.doesNotReject(pinned.getByRole('button', { name: 'Mark as done', exact: true }).waitFor());
    await assert.doesNotReject(pinned.getByRole('button', { name: /^Details/ }).waitFor());
    assert.equal(await pinned.getByRole('button', { name: /Start|Pause|Restart|Reset/ }).count(), 0, 'Deadline pinned card has no direct timer control');

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    const deadline = editor.getByLabel('Deadline date and time', { exact: true });
    const original = await deadline.inputValue();
    await deadline.fill('');
    await afterAnimationFrames(page);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    const invalidAlert = editor.getByRole('alert');
    await assert.doesNotReject(invalidAlert.waitFor());
    assert.equal(await invalidAlert.innerText(), 'Enter a valid deadline date and time.');
    assert.equal(await deadline.inputValue(), '', 'invalid draft stays visible and is not silently saved');
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    const reopened = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    assert.equal(await reopened.getByLabel('Deadline date and time', { exact: true }).inputValue(), original, 'Cancel preserves the stored target');
    const future = '2035-06-07T08:09';
    await reopened.getByLabel('Deadline date and time', { exact: true }).fill(future);
    await reopened.getByRole('button', { name: 'Save', exact: true }).click();
    await assert.doesNotReject(reopened.waitFor({ state: 'hidden' }));
    await page.reload({ waitUntil: 'networkidle' });
    const restored = visibleTaskRow(page, 'Editable absolute deadline');
    await restored.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Edit deadline', exact: true }).getByLabel('Deadline date and time', { exact: true }).inputValue(), `${future}:00`, 'explicit valid edit survives reload');
  });
});

test('Deadline editor Escape closes its native dialog without clearing an existing task search', async () => {
  await withPage(async (page) => {
    const title = 'Deadline editor keeps search on Escape';
    const row = await createDeadlineTask(page, title);
    const search = page.getByLabel('Search tasks', { exact: true });
    await search.fill(title);
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor());

    const options = row.getByRole('button', { name: 'Task options', exact: true });
    await options.click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    const deadline = editor.getByLabel('Deadline date and time', { exact: true });
    await deadline.focus();
    await page.keyboard.press('Escape');

    await assert.doesNotReject(editor.waitFor({ state: 'hidden' }));
    assert.equal(await search.inputValue(), title, 'Escape in the editor must not clear an existing task search');
    assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'editor dismissal restores the opening task-options trigger');
  });
});

test('Deadline editor keeps a future draft while Running timers filters an expired target, then saves it', async () => {
  const baseTime = Date.parse('2035-06-07T08:00:00');
  const expiringTarget = localDateTimeValue(baseTime + (2 * 60 * 1000));
  const replacementTarget = localDateTimeValue(baseTime + (2 * 60 * 60 * 1000));

  await withPage(async (page) => {
    const title = 'Deadline editor survives running filter expiry';
    let row = await createDeadlineTask(page, title);
    let options = row.getByRole('button', { name: 'Task options', exact: true });
    await options.click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    let editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    await editor.getByLabel('Deadline date and time', { exact: true }).fill(expiringTarget);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await assert.doesNotReject(editor.waitFor({ state: 'hidden' }));

    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Running timers', exact: true }).check();
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor());

    row = visibleTaskRow(page, title);
    options = row.getByRole('button', { name: 'Task options', exact: true });
    await options.click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    const deadline = editor.getByLabel('Deadline date and time', { exact: true });
    await deadline.fill(replacementTarget);
    assert.equal(await deadline.inputValue(), replacementTarget, 'the replacement deadline draft is present before the old target expires');

    await page.clock.setFixedTime(new Date(baseTime + (3 * 60 * 1000)));
    await assert.doesNotReject(row.waitFor({ state: 'hidden', timeout: 5000 }));
    await assert.doesNotReject(editor.waitFor({ state: 'visible' }));
    assert.equal(await deadline.inputValue(), replacementTarget, 'filtering the expired old target retains the entered replacement draft');

    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await assert.doesNotReject(editor.waitFor({ state: 'hidden' }));
    const restored = visibleTaskRow(page, title);
    await assert.doesNotReject(restored.waitFor());
    const restoredOptions = restored.getByRole('button', { name: 'Task options', exact: true });
    const taskList = page.getByLabel('Matching tasks', { exact: true });
    await page.waitForFunction(
      ([trigger, list]) => document.activeElement === trigger || document.activeElement === list,
      [await restoredOptions.elementHandle(), await taskList.elementHandle()],
    );
    const focusRestored = await restoredOptions.evaluate((element) => document.activeElement === element)
      || await taskList.evaluate((element) => document.activeElement === element);
    assert.equal(
      focusRestored,
      true,
      'Save restores focus to the available task-options trigger or the task-list fallback',
    );
    await restoredOptions.click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Edit deadline', exact: true }).getByLabel('Deadline date and time', { exact: true }).inputValue(), `${replacementTarget}:00`, 'Save commits the replacement target after the old target was filtered out');
  }, { fixedTime: baseTime });
});

test('Appearance owns one immediate Animations preference with valid-or-On restoration', async () => {
  await withPage(async (page) => {
    let { dialog } = await openSettings(page, { section: 'Appearance' });
    const animations = animationsControl(dialog);
    assert.equal(await page.getByRole('checkbox', { name: /Subtle animations/ }).count(), 1, 'Animations has one control in the product');
    assert.equal(await animations.isChecked(), true, 'a clean profile defaults Animations to On');
    assert.equal(await dialog.getByRole('heading', { name: 'List view', exact: true }).count(), 1);

    await animations.uncheck();
    assert.equal(await animations.isChecked(), false, 'Off applies without dismissing Settings');
    await page.waitForFunction(() => localStorage.getItem('timetag-animations') === 'off');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-animations')), 'off');

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Appearance' })).dialog;
    assert.equal(await animationsControl(dialog).isChecked(), false, 'valid Off restores after reload');

    await animationsControl(dialog).check();
    assert.equal(await animationsControl(dialog).isChecked(), true, 'On applies without dismissing Settings');
    await page.waitForFunction(() => localStorage.getItem('timetag-animations') === 'on');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await animationsControl(dialog).isChecked(), true, 'system reduced motion does not overwrite the stored On choice');

    await page.evaluate(() => {
      localStorage.setItem('timetag-animations', 'malformed');
    });
    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Appearance' })).dialog;
    assert.equal(await animationsControl(dialog).isChecked(), true, 'malformed storage falls back to On');

    await page.evaluate(() => {
      localStorage.setItem('timetag-animations', 'off');
      localStorage.removeItem('timetag-animations');
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'timetag-animations',
        newValue: null,
        storageArea: localStorage,
      }));
    });
    assert.equal(await animationsControl(dialog).isChecked(), true, 'a cross-tab clear resolves to On');
  });
});

test('Animations remains usable when its local storage read or write is denied', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Appearance' });
    const animations = animationsControl(dialog);
    assert.equal(await animations.isChecked(), true, 'a denied read uses deterministic On');
    await animations.uncheck();
    assert.equal(await animations.isChecked(), false, 'a denied write retains the current in-memory Off choice');
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', {
      key: 'timetag-animations',
      newValue: 'on',
      storageArea: localStorage,
    })));
    await page.waitForFunction(() => [...document.querySelectorAll('input[type="checkbox"]')]
      .some((input) => input.closest('label')?.textContent?.includes('Subtle animations') && input.checked));
    assert.equal(await animations.isChecked(), true, 'a peer event whose animation-key read is denied returns the effective preference to deterministic On');
  }, {
    initScript: () => {
      const nativeGet = Storage.prototype.getItem;
      const nativeSet = Storage.prototype.setItem;
      Storage.prototype.getItem = function getItem(key) {
        if (key === 'timetag-animations') throw new Error('blocked animation preference read');
        return nativeGet.call(this, key);
      };
      Storage.prototype.setItem = function setItem(key, value) {
        if (key === 'timetag-animations') throw new Error('blocked animation preference write');
        return nativeSet.call(this, key, value);
      };
    },
  });
});

test('Done tooltip keeps delayed hover intent and immediate keyboard focus', async () => {
  await withPage(async (page) => {
    const row = await createActiveTask(page, 'Motion tooltip evidence');
    const done = row.getByRole('button', { name: 'Mark as done', exact: true });
    const tooltipId = await done.getAttribute('aria-describedby');
    assert.ok(tooltipId, 'the Done action identifies its live tooltip through aria-describedby');
    const tooltip = page.locator(`[id="${tooltipId}"]`).filter({ hasText: 'Mark as done' });
    await assert.doesNotReject(tooltip.waitFor({ state: 'attached' }));
    const anchorBox = await done.boundingBox();
    assert.ok(anchorBox, 'the described Done action has a measurable anchor box');
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));

    await page.mouse.move(0, 0);
    await done.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.equal(await done.evaluate((element) => document.activeElement === element), true, 'keyboard traversal returns focus to the Done action');
    await assert.doesNotReject(tooltip.waitFor({ state: 'visible', timeout: 1000 }), 'keyboard focus makes the portalled tooltip visible without pointer-intent delay');
    assert.equal(await done.evaluate((element) => element.matches(':focus-visible')), true, 'keyboard focus retains the visible focus modality that opens the tooltip immediately');
    const tooltipBox = await tooltip.boundingBox();
    assert.ok(tooltipBox, 'the visible portalled tooltip has a measurable box');
    assert.ok(tooltipBox.x >= anchorBox.x + anchorBox.width && tooltipBox.x - (anchorBox.x + anchorBox.width) <= 12, 'the portalled tooltip stays beside its described Done anchor');
    assert.ok(Math.abs((tooltipBox.y + tooltipBox.height / 2) - (anchorBox.y + anchorBox.height / 2)) <= 2, 'the portalled tooltip remains vertically aligned to its described Done anchor');

    await page.keyboard.press('Escape');
    await assert.doesNotReject(tooltip.waitFor({ state: 'hidden', timeout: 1000 }), 'Escape dismisses the visible tooltip');
    assert.equal(await done.evaluate((element) => document.activeElement === element), true, 'Escape leaves focus on the described Done action');

    await done.evaluate((element) => element.blur());
    await page.mouse.move(0, 0);
    await page.mouse.move(anchorBox.x + anchorBox.width / 2, anchorBox.y + anchorBox.height / 2);
    await page.clock.runFor(1499);
    assert.equal(await tooltip.isVisible(), false, 'pointer hover keeps the tooltip hidden for the first 1499 ms of the 1500 ms intent delay');
    await page.clock.runFor(1);
    await assert.doesNotReject(tooltip.waitFor({ state: 'visible', timeout: 1000 }), 'pointer hover reveals the tooltip at the canonical 1500 ms intent threshold');
  }, { clock: true });
});

test('Animations chooses the approved completion receipt interval without delaying Done', async () => {
  const matrix = [
    { name: 'normal OS plus On', reducedMotion: 'no-preference', stored: 'on', delay: 1000 },
    { name: 'normal OS plus Off', reducedMotion: 'no-preference', stored: 'off', delay: 150 },
    { name: 'reduced OS plus stored On', reducedMotion: 'reduce', stored: 'on', delay: 150 },
    { name: 'reduced OS plus stored Off', reducedMotion: 'reduce', stored: 'off', delay: 150 },
  ];

  for (const scenario of matrix) {
    await withPage(async (page) => {
      await page.emulateMedia({ reducedMotion: scenario.reducedMotion });
      const title = `Motion matrix ${scenario.name}`;
      const row = await createActiveTask(page, title);
      // Browser work between the page-time read and pause request can advance
      // a fake clock under CPU load. Freeze at a bounded future instant while
      // retaining the exact receipt-duration assertions below.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
      await row.getByRole('button', { name: 'Mark as done', exact: true }).evaluate((button) => button.click());

      assert.match(await doneStatusControl(page).innerText(), /1/, `${scenario.name}: task is completed immediately`);
      const receipt = completionReceipt(page, title);
      assert.equal(await receipt.count(), 0, `${scenario.name}: first receipt is not immediate`);
      await page.clock.runFor(scenario.delay - 1);
      assert.equal(await receipt.count(), 0, `${scenario.name}: receipt waits for the complete interval`);
      await page.clock.runFor(1);
      await assert.doesNotReject(receipt.waitFor());
      await assert.doesNotReject(row.waitFor({ state: 'hidden' }));

      if (scenario.name === 'normal OS plus On') {
        const undo = receipt.getByRole('button', { name: 'Undo', exact: true });
        assert.equal(await undo.isVisible(), true, 'Undo is live from receipt appearance');
        await page.clock.runFor(4999);
        assert.equal(await undo.isVisible(), true, 'Undo stays live for roughly five seconds after the receipt');
        await page.clock.runFor(2);
        await assert.doesNotReject(undo.waitFor({ state: 'hidden' }));
      }
    }, {
      clock: true,
      initScript: (stored) => localStorage.setItem('timetag-animations', stored),
      initScriptArg: scenario.stored,
    });
  }
});

test('a pending completion captures its delay while a subsequent completion uses the new motion choice', async () => {
  await withPage(async (page) => {
    const firstTitle = 'Captured normal motion completion';
    const secondTitle = 'New reduced motion completion';
    const first = await createActiveTask(page, firstTitle);
    const second = await createActiveTask(page, secondTitle);
    // Navigation and hydration may advance an installed fake clock by a few
    // milliseconds. Pause at a bounded future instant instead of sampling an
    // already-past value between the two protocol calls.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
    await first.getByRole('button', { name: 'Mark as done', exact: true }).evaluate((button) => button.click());

    const { dialog } = await openSettings(page, { section: 'Appearance' });
    await animationsControl(dialog).evaluate((input) => input.click());
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click();
    await assert.doesNotReject(dialog.waitFor({ state: 'hidden' }));

    const firstReceipt = completionReceipt(page, firstTitle);
    await page.clock.runFor(150);
    assert.equal(await firstReceipt.count(), 0, 'changing preference and OS does not reschedule the pending normal-motion receipt');

    await second.getByRole('button', { name: 'Mark as done', exact: true }).evaluate((button) => button.click());
    const secondReceipt = completionReceipt(page, secondTitle);
    await page.clock.runFor(150);
    await assert.doesNotReject(secondReceipt.waitFor());
    assert.equal(await firstReceipt.count(), 0, 'the first receipt still waits for its captured interval');
    await page.clock.runFor(850);
    const announcement = page.locator('.timetag-toast-rail > .sr-only');
    assert.match(await announcement.innerText(), new RegExp(firstTitle), 'the first receipt reaches the independent live receipt queue on its captured schedule');
    await page.getByRole('button', { name: 'Next notification', exact: true }).click();
    await assert.doesNotReject(firstReceipt.waitFor());

    await page.getByRole('button', { name: 'Previous notification', exact: true }).click();
    const undo = secondReceipt.getByRole('button', { name: 'Undo', exact: true });
    await undo.click();
    await assert.doesNotReject(visibleTaskRow(page, secondTitle).waitFor());
  }, { clock: true });
});

test('a same-tab saved Done keeps its receipt Undo usable after persistence settles', async () => {
  await withPage(async (page) => {
    const title = 'Saved same-tab Done can Undo';
    const row = await createActiveTask(page, title);
    await row.getByRole('button', { name: 'Mark as done', exact: true }).click();

    await page.waitForFunction((taskTitle) => [...Object.keys(localStorage)].some((key) => {
      const raw = localStorage.getItem(key);
      if (!raw) return false;
      try {
        const snapshot = JSON.parse(raw);
        return Array.isArray(snapshot.tasks)
          && snapshot.tasks.some((task) => task.title === taskTitle && task.status === 'done');
      } catch {
        return false;
      }
    }), title);

    const receipt = completionReceipt(page, title);
    await assert.doesNotReject(receipt.waitFor());
    await receipt.getByRole('button', { name: 'Undo', exact: true }).click();
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor());
    await page.waitForFunction((taskTitle) => [...Object.keys(localStorage)].some((key) => {
      const raw = localStorage.getItem(key);
      if (!raw) return false;
      try {
        const snapshot = JSON.parse(raw);
        return Array.isArray(snapshot.tasks)
          && snapshot.tasks.some((task) => task.title === taskTitle && task.status === 'active');
      } catch {
        return false;
      }
    }), title);
  });
});

test('pointerless ordinary Audio preferences persist without Web Locks', async () => {
  await withPage(async (page) => {
    assert.equal(await page.evaluate(() => navigator.locks), undefined, 'the legacy profile has no Web Locks');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-planner-active-generation')), null, 'ordinary preferences start without a replacement generation');

    let { dialog } = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    const mute = dialog.getByLabel('Mute all TimeTag sounds', { exact: true });
    const volume = dialog.getByLabel('TimeTag sound volume', { exact: true });
    const timerEndedSound = dialog.getByLabel('Timer ends sound', { exact: true });
    await assert.doesNotReject(mute.waitFor({ state: 'visible' }));
    assert.equal(await mute.isDisabled(), false, 'ordinary Audio preferences remain editable without Web Locks');

    await mute.check();
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      if (!raw) return false;
      try { return JSON.parse(raw).muted === true; } catch { return false; }
    });
    await volume.fill('31');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      if (!raw) return false;
      try { return JSON.parse(raw).volume === 31; } catch { return false; }
    });
    await timerEndedSound.selectOption('builtin:tap');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      if (!raw) return false;
      try {
        const selection = JSON.parse(raw).selections?.['timer-ended'];
        return selection?.kind === 'builtin' && selection.id === 'tap';
      } catch { return false; }
    });

    await page.reload({ waitUntil: 'networkidle' });
    dialog = (await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' })).dialog;
    assert.equal(await dialog.getByLabel('Mute all TimeTag sounds', { exact: true }).isChecked(), true, 'mute restores from the legacy pointerless store');
    assert.equal(await dialog.getByLabel('TimeTag sound volume', { exact: true }).inputValue(), '31', 'volume restores from the legacy pointerless store');
    assert.equal(await dialog.getByLabel('Timer ends sound', { exact: true }).inputValue(), 'builtin:tap', 'selection restores from the legacy pointerless store');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-planner-active-generation')), null, 'ordinary Audio writes do not publish a restore generation');
  }, {
    initScript: () => Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }),
  });
});

test('a pointerless concurrent volume edit survives a held local MP3 import', async () => {
  await withPage(async (page) => {
    const { dialog } = await openSettings(page, { section: 'Notifications', notificationTab: 'Sounds' });
    const importInput = dialog.getByLabel('Add an MP3 sound for Timer ends', { exact: true });
    await importInput.setInputFiles({
      name: 'race-proof.mp3',
      mimeType: 'audio/mpeg',
      buffer: AUDIO_RACE_MP3,
    });
    const useSound = dialog.getByRole('button', { name: 'Use this sound', exact: true });
    await assert.doesNotReject(useSound.waitFor({ state: 'visible' }));
    await useSound.click();
    await page.waitForFunction(() => window.__timetagAudioImportHold?.completed === true);

    const volume = dialog.getByLabel('TimeTag sound volume', { exact: true });
    await volume.fill('29');
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      if (!raw) return false;
      try { return JSON.parse(raw).volume === 29; } catch { return false; }
    });

    await page.evaluate(() => window.__timetagAudioImportHold.release());
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      if (!raw) return false;
      try {
        const preferences = JSON.parse(raw);
        const selected = preferences.selections?.['timer-ended'];
        return preferences.volume === 29
          && selected?.kind === 'local'
          && preferences.localSounds?.some((sound) => sound.id === selected.id && sound.name === 'race-proof.mp3');
      } catch { return false; }
    });
    assert.match(
      await dialog.getByLabel('Timer ends sound', { exact: true }).inputValue(),
      /^local:/,
      'the completed import remains selected after the concurrent preference edit',
    );
  }, {
    initScript: () => {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
      const nativeTransaction = IDBDatabase.prototype.transaction;
      let intercepted = false;
      window.__timetagAudioImportHold = { completed: false, release: () => {} };
      IDBDatabase.prototype.transaction = function transactionWithHeldCompletion(storeNames, mode, ...rest) {
        const transaction = nativeTransaction.call(this, storeNames, mode, ...rest);
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        if (intercepted || mode !== 'readwrite' || !names.includes('sounds')) return transaction;
        intercepted = true;
        let completeHandler = null;
        let released = false;
        Object.defineProperty(transaction, 'oncomplete', {
          configurable: true,
          get: () => completeHandler,
          set: (handler) => { completeHandler = handler; },
        });
        transaction.addEventListener('complete', (event) => {
          window.__timetagAudioImportHold.completed = true;
          window.__timetagAudioImportHold.release = () => {
            if (released) return;
            released = true;
            completeHandler?.call(transaction, event);
          };
        });
        return transaction;
      };
    },
  });
});

function hiddenTimerSeedScript(title) {
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => visibility !== 'visible' });
  window.__setTimeTagTestVisibility = (next) => {
    visibility = next;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const now = new Date().toISOString();
  localStorage.setItem('timetag-tasks', JSON.stringify({
    formatVersion: 1,
    tasks: [{
      id: 'hidden-timer-regression-task',
      title,
      workspace: 'work',
      status: 'active',
      timerMode: 'duration',
      remainingSec: 3,
      originalDurationSec: 3,
      // The real timer begins only after the app has hydrated and the test
      // deliberately backgrounds the page. Seeding it as running lets a
      // slow browser consume the three seconds during bootstrap instead.
      timerStatus: 'idle',
      timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
      reminders: [],
      createdAt: now,
      updatedAt: now,
      lastTimerUpdateAt: undefined,
    }],
    reminders: [],
  }));
}

async function waitForHiddenTimerExpiry(page, title) {
  const row = visibleTaskRow(page, title);
  await assert.doesNotReject(row.waitFor());
  await row.getByRole('button', { name: 'Start timer', exact: true }).click();
  await page.evaluate(() => window.__setTimeTagTestVisibility('hidden'));
  await assert.doesNotReject(row.getByText('Time is up', { exact: true }).waitFor({ timeout: 10_000 }));
  // The browser-visible expiry establishes the queued event's source state;
  // alert receipt work is asynchronous and needs one turn before restoration.
  await page.waitForTimeout(300);
}

test('a hidden tab flushes a reached timer completion when it becomes visible', async () => {
  const title = 'Hidden completion control';
  await withPage(async (page) => {
    await waitForHiddenTimerExpiry(page, title);
    await page.evaluate(() => window.__setTimeTagTestVisibility('visible'));
    await assert.doesNotReject(page.locator('.timetag-toast-card').filter({ hasText: `Time is up · ${title}` }).waitFor());
  }, {
    initScript: hiddenTimerSeedScript,
    initScriptArg: title,
  });
});

test('restore activation discards a hidden timer completion from the replaced snapshot', async () => {
  const oldTitle = 'Pre-restore hidden completion';
  const restoredTitle = 'Restored task is current';
  await withPage(async (page) => {
    await waitForHiddenTimerExpiry(page, oldTitle);

    const replacement = await page.evaluate((nextTitle) => {
      const snapshot = JSON.parse(localStorage.getItem('timetag-tasks'));
      const source = snapshot.tasks[0];
      const now = new Date().toISOString();
      return {
        formatVersion: 1,
        tasks: [{
          ...source,
          id: 'restored-timer-notification-task',
          title: nextTitle,
          remainingSec: 300,
          originalDurationSec: 300,
          timerStatus: 'idle',
          lastTimerUpdateAt: undefined,
          pausedTimerRemainderMs: undefined,
          createdAt: now,
          updatedAt: now,
        }],
        reminders: [],
      };
    }, restoredTitle);
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      await peer.evaluate((snapshot) => {
        const generation = 'restore-hidden-timer-regression';
        localStorage.setItem(`timetag-planner:${generation}:timetag-tasks`, JSON.stringify(snapshot));
        localStorage.setItem('timetag-planner-active-generation', generation);
      }, replacement);
      await assert.doesNotReject(visibleTaskRow(page, restoredTitle).waitFor());
      assert.equal(await visibleTaskRow(page, oldTitle).count(), 0, 'the activated generation replaces the old task before foreground delivery');
      await page.evaluate(() => window.__setTimeTagTestVisibility('visible'));
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.timetag-toast-card').filter({ hasText: `Time is up · ${oldTitle}` }).count(), 0, 'a completion queued before restore must not leak from the replaced snapshot');
    } finally {
      await peer.close();
    }
  }, {
    initScript: hiddenTimerSeedScript,
    initScriptArg: oldTitle,
  });
});

test('a durable restore pointer suppresses a pending foreground visual receipt before its storage listener runs', async () => {
  const oldTitle = 'Foreground receipt before restore';
  const restoredTitle = 'Foreground receipt after restore';
  await withPage(async (page) => {
    const row = visibleTaskRow(page, oldTitle);
    await assert.doesNotReject(row.waitFor());
    await assert.doesNotReject(row.getByText('Time is up', { exact: true }).waitFor({ timeout: 10_000 }));
    await page.waitForFunction(() => window.__timetagRestoreReceiptRace?.receiptCompletionHeld === true);

    const replacement = await page.evaluate((nextTitle) => {
      const snapshot = JSON.parse(localStorage.getItem('timetag-tasks'));
      const source = snapshot.tasks[0];
      const now = new Date().toISOString();
      return {
        formatVersion: 1,
        tasks: [{
          ...source,
          id: 'foreground-restored-timer-task',
          title: nextTitle,
          remainingSec: 300,
          originalDurationSec: 300,
          timerStatus: 'idle',
          lastTimerUpdateAt: undefined,
          pausedTimerRemainderMs: undefined,
          createdAt: now,
          updatedAt: now,
        }],
        reminders: [],
      };
    }, restoredTitle);
    const peer = await page.context().newPage();
    try {
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      await peer.evaluate((snapshot) => {
        const generation = 'restore-foreground-receipt-race';
        localStorage.setItem(`timetag-planner:${generation}:timetag-tasks`, JSON.stringify(snapshot));
        localStorage.setItem('timetag-planner-active-generation', generation);
      }, replacement);
      await page.waitForFunction(() => localStorage.getItem('timetag-planner-active-generation') === 'restore-foreground-receipt-race');
      await page.waitForFunction(() => window.__timetagRestoreReceiptRace?.deferredStorageCallbacks > 0);
      await page.evaluate(() => window.__timetagRestoreReceiptRace.releaseReceipt());
      await page.waitForTimeout(500);
      assert.equal(
        await page.locator('.timetag-toast-card').filter({ hasText: `Time is up · ${oldTitle}` }).count(),
        0,
        'a visual receipt must recheck the durable restore pointer even before the foreground storage listener is released',
      );
      await page.evaluate(() => window.__timetagRestoreReceiptRace.releaseStorageCallbacks());
      await assert.doesNotReject(visibleTaskRow(page, restoredTitle).waitFor());
    } finally {
      await peer.close();
    }
  }, {
    initScript: (title) => {
      const state = {
        deferredStorageCallbacks: 0,
        receiptCompletionHeld: false,
        releaseReceipt: () => {},
        releaseStorageCallbacks: () => {},
      };
      window.__timetagRestoreReceiptRace = state;

      const nativeAddEventListener = window.addEventListener.bind(window);
      const deferred = [];
      let holdStorageCallbacks = true;
      window.addEventListener = function addDeferredStorageListener(type, listener, options) {
        if (type !== 'storage') return nativeAddEventListener(type, listener, options);
        return nativeAddEventListener(type, function deferStorageListener(event) {
          if (!holdStorageCallbacks) return listener.call(this, event);
          state.deferredStorageCallbacks += 1;
          deferred.push(() => listener.call(this, event));
        }, options);
      };
      state.releaseStorageCallbacks = () => {
        holdStorageCallbacks = false;
        deferred.splice(0).forEach((callback) => callback());
      };

      const nativeTransaction = IDBDatabase.prototype.transaction;
      let intercepted = false;
      IDBDatabase.prototype.transaction = function holdVisualReceiptCompletion(storeNames, mode, ...rest) {
        const transaction = nativeTransaction.call(this, storeNames, mode, ...rest);
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        if (intercepted || mode !== 'readwrite' || !names.includes('visual-receipts')) return transaction;
        intercepted = true;
        let completionHandler = null;
        let released = false;
        Object.defineProperty(transaction, 'oncomplete', {
          configurable: true,
          get: () => completionHandler,
          set: (handler) => { completionHandler = handler; },
        });
        transaction.addEventListener('complete', (event) => {
          state.receiptCompletionHeld = true;
          state.releaseReceipt = () => {
            if (released) return;
            released = true;
            completionHandler?.call(transaction, event);
          };
        });
        return transaction;
      };
      const now = new Date().toISOString();
      localStorage.setItem('timetag-tasks', JSON.stringify({
        formatVersion: 1,
        tasks: [{
          id: 'foreground-timer-regression-task',
          title,
          workspace: 'work',
          status: 'active',
          timerMode: 'duration',
          remainingSec: 3,
          originalDurationSec: 3,
          timerStatus: 'running',
          timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
          reminders: [],
          createdAt: now,
          updatedAt: now,
          lastTimerUpdateAt: now,
        }],
        reminders: [],
      }));
    },
    initScriptArg: oldTitle,
  });
});

async function readDownloadedJson(download) {
  const stream = await download.createReadStream();
  assert.ok(stream, 'the browser download must provide a readable stream');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function dataSettings(dialog) {
  await selectSettingsSection(dialog, 'Data & backup');
  const download = dialog.getByRole('button', { name: 'Download TimeTag backup (.json)', exact: true });
  // Settings is now a dedicated view. Data no longer has the retired outer
  // region role. Its controls have unique accessible names within Settings.
  const section = dialog;
  const dangerZone = section.locator('details').first();
  const dangerSummary = dangerZone.locator('summary');
  return {
    section,
    download,
    restore: section.getByRole('button', { name: 'Choose file', exact: true }),
    restoreFile: section.locator('input[type="file"][accept="application/json,.json"]'),
    dangerZone,
    dangerSummary,
    async revealDangerActions() {
      if (!await dangerZone.evaluate((element) => element.open)) await dangerSummary.click();
    },
    reset: section.getByRole('button', { name: 'Reset settings', exact: true }),
    deleteLocal: section.getByRole('button', { name: 'Delete TimeTag data from this device', exact: true }),
    review: section.getByRole('button', { name: 'Review backup', exact: true }),
    replace: section.getByRole('button', { name: 'Restore from this backup', exact: true }),
    cancel: section.getByRole('button', { name: 'Cancel', exact: true }),
  };
}

async function createDataActiveTask(page, title) {
  await composerTaskTitleControl(page).fill(title);
  await composerTaskTitleControl(page).press('Enter');
  const row = visibleTaskRow(page, title);
  await assert.doesNotReject(row.waitFor());
  return row;
}

async function createDataWorkspace(page, name) {
  await page.getByRole('button', { name: 'Add list', exact: true }).click();
  const row = page.getByRole('group', { name: 'List name', exact: true });
  await row.getByRole('textbox', { name: 'List name', exact: true }).fill(name);
  await row.getByRole('button', { name: 'Create', exact: true }).click();
  await assert.doesNotReject(page.getByRole('tab', { name, exact: true }).waitFor());
}

async function selectDataRuntimeSettings(dialog) {
  await selectSettingsSection(dialog, 'Timers');
  await dialog.getByRole('tablist', { name: 'Timer settings', exact: true })
    .getByRole('tab', { name: 'Behavior', exact: true }).click();
}

function localDataDeletionDialog(page) {
  const dialog = page.getByRole('dialog', { name: 'Delete TimeTag data from this device?', exact: true });
  const counts = dialog.locator('dl[aria-label="What will be deleted from this device"]');
  const count = (label) => counts.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd[1]');
  return {
    dialog,
    taskCount: count('Tasks on this device, including completed and archived tasks'),
    workspaceCount: count('Lists'),
    download: dialog.getByRole('button', { name: 'Download backup', exact: true }),
    cancel: dialog.getByRole('button', { name: 'Cancel', exact: true }),
    confirm: dialog.getByRole('button', { name: 'Delete data', exact: true }),
  };
}

test('Data local deletion dialog counts the full current set and Escape preserves it', async () => {
  await withPage(async (page) => {
    await createDataActiveTask(page, 'Delete dialog active task');
    await createDataActiveTask(page, 'Delete dialog second task');
    await createDataWorkspace(page, 'Delete dialog workspace');

    const { dialog: settings } = await openSettings(page);
    const data = await dataSettings(settings);
    await data.revealDangerActions();
    const trigger = data.deleteLocal;
    await trigger.click();
    const deletion = localDataDeletionDialog(page);
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'visible' }));
    await afterAnimationFrames(page);
    assert.equal(await deletion.cancel.evaluate((element) => document.activeElement === element), true, 'the destructive confirmation initially focuses Cancel');
    assert.equal(await deletion.taskCount.innerText(), '2', 'the dialog reports every current task rather than an example count');
    assert.equal(await deletion.workspaceCount.innerText(), '3', 'the dialog counts real workspaces and excludes the virtual All filter');
    assert.match(await deletion.dialog.innerText(), /standalone and linked reminders/i, 'the deletion scope names standalone and linked local reminders');
    assert.match(await deletion.dialog.innerText(), /sounds uploaded.*assignments/i, 'the deletion scope names uploaded sounds and assignments');
    assert.match(await deletion.dialog.innerText(), /Deletion cannot be undone\. You can restore data from a backup downloaded earlier\./, 'the irreversible warning is exact');

    await page.keyboard.press('Escape');
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'hidden' }));
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }), 'Escape leaves the parent Settings dialog open');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape restores the delete trigger inside Settings');
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.getByRole('tab', { name: 'All', exact: true }).click();
    await assert.doesNotReject(visibleTaskRow(page, 'Delete dialog active task').waitFor());
    await assert.doesNotReject(visibleTaskRow(page, 'Delete dialog second task').waitFor());
    assert.equal(await page.getByRole('tab', { name: 'Delete dialog workspace', exact: true }).count(), 1, 'Escape performs no deletion');
  });
});

test('Data local deletion requires its final confirmation and leaves an intentionally empty workspace registry', async () => {
  const accountStorageKey = 'timetag-sync-v1:account-copy-retained-by-local-deletion';
  const accountCopyWithPendingEdit = {
    version: 1,
    uid: 'account-copy-retained-by-local-deletion',
    deviceId: 'device-retained-by-local-deletion',
    generation: 3,
    cursor: 'account-copy-cursor',
    snapshot: {
      formatVersion: 2,
      tasks: [{
        id: 'account-copy',
        title: 'Pending unsent account edit must survive local deletion',
        workspace: 'work',
        status: 'active',
        timerMode: 'duration',
        remainingSec: 1_800,
        originalDurationSec: 1_800,
        timerStatus: 'idle',
        reminders: [],
        createdAt: '2035-01-01T00:00:00.000Z',
        updatedAt: '2035-01-01T00:00:00.000Z',
      }],
      todos: [],
      reminders: [],
      workspaceEntries: [],
    },
    revisions: { 'task:account-copy': 7 },
    pending: [{
      operationId: 'pending-unsent-edit',
      entity: 'task',
      kind: 'upsert',
      entityId: 'account-copy',
      baseRevision: 7,
      occurredAt: '2035-01-01T00:00:00.000Z',
      payload: {
        id: 'account-copy',
        title: 'Pending unsent account edit must survive local deletion',
        workspace: 'work',
        status: 'active',
        timerMode: 'duration',
        remainingSec: 1_800,
        originalDurationSec: 1_800,
        timerStatus: 'idle',
        createdAt: '2035-01-01T00:00:00.000Z',
        updatedAt: '2035-01-01T00:00:00.000Z',
      },
    }],
    conflicts: [],
  };
  const savedWindow = globalThis.window;
  const storageCells = new Map([[accountStorageKey, JSON.stringify(accountCopyWithPendingEdit)]]);
  globalThis.window = { localStorage: {
    getItem(key) { return storageCells.has(key) ? storageCells.get(key) : null; },
    setItem(key, value) { storageCells.set(key, String(value)); },
    removeItem(key) { storageCells.delete(key); },
  } };
  try {
    assert.deepEqual(await readSyncState(accountCopyWithPendingEdit.uid), accountCopyWithPendingEdit,
      'the real sync storage reader accepts the serialized retained account envelope before deletion');
  } finally {
    if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
  }
  await withPage(async (page) => {
    const title = 'Delete final confirmation source';
    await createDataActiveTask(page, title);
    await createDataWorkspace(page, 'Delete final confirmation workspace');
    await page.evaluate(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), {
      key: accountStorageKey,
      value: accountCopyWithPendingEdit,
    });
    assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), accountStorageKey), accountCopyWithPendingEdit,
      'the fixture establishes an account copy and an unsent account edit before local deletion is confirmed');

    const { dialog: settings } = await openSettings(page);
    const data = await dataSettings(settings);
    await data.revealDangerActions();
    const trigger = data.deleteLocal;
    await trigger.click();
    const deletion = localDataDeletionDialog(page);
    await deletion.cancel.click();
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }), 'Cancel leaves the parent Settings dialog open');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Cancel returns focus to the delete trigger');
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.getByRole('tab', { name: 'All', exact: true }).click();
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor(), 'Cancel does not become confirmation');

    const reopenedSettings = (await openSettings(page)).dialog;
    const reopenedData = await dataSettings(reopenedSettings);
    await reopenedData.revealDangerActions();
    await reopenedData.deleteLocal.click();
    assert.match(await deletion.dialog.innerText(), /Deletion cannot be undone\. You can restore data from a backup downloaded earlier\./,
      'the irreversible warning remains explicit before the final local-only confirmation');
    await deletion.confirm.click();
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'hidden' }));
    await assert.doesNotReject(page.getByText('Local guest TimeTag data was deleted from this device. A saved account copy, if present, and unsent changes remain in this browser.', { exact: true }).waitFor(),
      'success explicitly scopes deletion to guest data and retains the account copy with unsent changes');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await visibleTaskRow(page, title).count(), 0, 'only the explicit final confirmation deletes local tasks');
    assert.equal(await page.getByRole('tab', { name: 'Delete final confirmation workspace', exact: true }).count(), 0, 'the confirmed deletion removes real workspace records');
    assert.equal(await page.getByRole('tab', { name: 'All', exact: true }).count(), 1, 'the virtual All filter remains available without recreating a workspace');
    assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), accountStorageKey), accountCopyWithPendingEdit,
      'local deletion preserves the account copy and its pending unsent edit across reload');
    const reloadedSettings = (await openSettings(page)).dialog;
    const reloadedData = await dataSettings(reloadedSettings);
    await reloadedData.revealDangerActions();
    await reloadedData.deleteLocal.click();
    assert.equal(await localDataDeletionDialog(page).taskCount.innerText(), '0', 'the next confirmation reads the durable empty task registry');
    assert.equal(await localDataDeletionDialog(page).workspaceCount.innerText(), '0', 'the next confirmation reads the durable empty workspace registry');
  });
});

test('Data local deletion keeps the predecessor active when publishing the empty generation is denied', async () => {
  await withPage(async (page) => {
    const title = 'Active pointer denial predecessor';
    await createDataActiveTask(page, title);
    let { dialog: settings } = await openSettings(page);
    let data = await dataSettings(settings);

    const download = page.waitForEvent('download');
    await data.download.click();
    const backup = await readDownloadedJson(await download);
    await data.restoreFile.setInputFiles({ name: 'active-pointer-predecessor.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
    await data.review.click();
    await data.replace.click();
    await closeSettingsByBack(settings);
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor(), 'the committed predecessor generation is rendered only after the restore completes');

    settings = (await openSettings(page)).dialog;
    data = await dataSettings(settings);

    const predecessor = await page.evaluate(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = generation === null
        ? localStorage.getItem('timetag-tasks')
        : localStorage.getItem(`timetag-planner:${generation}:timetag-tasks`);
      return { generation, raw };
    });
    assert.ok(predecessor.generation, 'the fixture has an actual active planner generation to protect');
    assert.match(predecessor.raw ?? '', new RegExp(title), 'the predecessor generation contains the task before deletion');

    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let deniedWrites = 0;
      Storage.prototype.setItem = function denyPlannerActivation(key, value) {
        if (key === 'timetag-planner-active-generation') {
          deniedWrites += 1;
          throw new Error('injected active planner generation write denial');
        }
        return original.call(this, key, value);
      };
      window.__timetagActivePointerDenial = {
        deniedWrites: () => deniedWrites,
        restore: () => { Storage.prototype.setItem = original; },
      };
    });

    await data.revealDangerActions();
    await data.deleteLocal.click();
    const deletion = localDataDeletionDialog(page);
    await deletion.confirm.click();
    await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] [role="alert"]')]
      .some((alert) => (alert.textContent ?? '').trim().length > 0));
    assert.ok(await page.evaluate(() => window.__timetagActivePointerDenial.deniedWrites() > 0), 'the fixture denied the actual active-pointer write');
    assert.match(await deletion.dialog.getByRole('alert').innerText(), /not recorded|could not delete|not been reported as deleted/i, 'the user receives a pre-commit failure rather than a success claim');
    assert.doesNotMatch(await deletion.dialog.innerText(), /Deletion was recorded/i, 'a rejected pointer write is never presented as committed deletion');
    assert.equal(await page.getByRole('button', { name: 'Retry cleanup', exact: true }).count(), 0, 'pre-commit failure does not offer post-commit cleanup retry');
    const rejected = await page.evaluate(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = generation === null
        ? localStorage.getItem('timetag-tasks')
        : localStorage.getItem(`timetag-planner:${generation}:timetag-tasks`);
      return { generation, raw };
    });
    assert.deepEqual(rejected, predecessor, 'the rejected activation leaves the predecessor pointer and records selected');
    await page.evaluate(() => window.__timetagActivePointerDenial.restore());

    await afterAnimationFrames(page);
    assert.match(await page.evaluate(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      return localStorage.getItem(`timetag-planner:${generation}:timetag-tasks`) ?? '';
    }), new RegExp(title), 'lifting the injected denial alone cannot delete the predecessor');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-planner-active-generation')), predecessor.generation, 'no recovery action replaces the predecessor before another explicit click');
    assert.equal(await deletion.confirm.count(), 1, 'a fresh explicit confirmation remains available after the rejected activation');
    await deletion.confirm.click();
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'hidden' }));
    assert.doesNotMatch(await page.evaluate(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      return localStorage.getItem(`timetag-planner:${generation}:timetag-tasks`) ?? '';
    }), new RegExp(title), 'the separate fresh confirmation may commit deletion after the denial is lifted');
  });
});

test('Data local deletion download delegates once to the portable backup and never confirms deletion', async () => {
  await withPage(async (page) => {
    const title = 'Delete dialog download source';
    await createDataActiveTask(page, title);
    const { dialog: settings } = await openSettings(page);
    const data = await dataSettings(settings);
    await data.revealDangerActions();
    const trigger = data.deleteLocal;
    await trigger.click();
    const deletion = localDataDeletionDialog(page);
    const download = page.waitForEvent('download');
    await deletion.download.click();
    const exported = await readDownloadedJson(await download);
    assert.equal(exported.schemaVersion, 2, 'the destructive dialog uses the shared complete portable-backup provider');
    assert.ok(Array.isArray(exported.planner.tasks.todos), 'the destructive-dialog export includes the TODO collection in the v2 task snapshot');
    assert.ok(exported.planner.tasks.tasks.some((task) => task.title === title), 'the shared download includes the current task');
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'visible' }), 'a successful download leaves the final confirmation pending');
    assert.equal(await deletion.confirm.isVisible(), true, 'download does not substitute for explicit Delete data confirmation');
    await deletion.cancel.click();
    await assert.doesNotReject(deletion.dialog.waitFor({ state: 'hidden' }), 'the pending destructive action can be dismissed without deleting data');
    await closeSettingsByBack(settings);
    await assert.doesNotReject(visibleTaskRow(page, title).waitFor());
    const reopenedData = await dataSettings((await openSettings(page)).dialog);
    assert.equal(await reopenedData.section.getByText(/^Last download requested\b/).count(), 1, 'only the successful browser handoff updates the shared export metadata');
  });
});

test('Data local deletion backup restores assigned and unassigned MP3 bytes into a clean browser context', async () => {
  let exported;
  await withPage(async (page) => {
    const sourceTitle = 'Delete dialog portable audio source';
    await createDataActiveTask(page, sourceTitle);
    const { dialog: settings } = await openSettings(page);
    await selectNotificationSettingsTab(settings, 'Sounds');
    const assignedInput = settings.getByLabel('Add an MP3 sound for Timer ends', { exact: true });
    await assignedInput.setInputFiles({ name: 'assigned-delete-proof.mp3', mimeType: 'audio/mpeg', buffer: AUDIO_RACE_MP3 });
    await settings.getByRole('button', { name: 'Use this sound', exact: true }).click();
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      try { return JSON.parse(raw).localSounds?.some((sound) => sound.name === 'assigned-delete-proof.mp3'); } catch { return false; }
    });

    const unassignedInput = settings.getByLabel('Add an MP3 sound for Pomodoro break ends', { exact: true });
    await unassignedInput.setInputFiles({ name: 'unassigned-delete-proof.mp3', mimeType: 'audio/mpeg', buffer: AUDIO_RACE_MP3 });
    await settings.getByRole('button', { name: 'Use this sound', exact: true }).click();
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('timetag-audio-preferences');
      try { return JSON.parse(raw).localSounds?.some((sound) => sound.name === 'unassigned-delete-proof.mp3'); } catch { return false; }
    });
    await settings.getByLabel('Pomodoro break ends sound', { exact: true }).selectOption('builtin:tap');

    const data = await dataSettings(settings);
    await data.revealDangerActions();
    const trigger = data.deleteLocal;
    await trigger.click();
    const deletion = localDataDeletionDialog(page);
    const download = page.waitForEvent('download');
    await deletion.download.click();
    exported = await readDownloadedJson(await download);
    const assets = exported.audio.assets;
    assert.equal(assets.length, 2, 'the destructive-dialog export contains both registered custom sounds');
    assert.deepEqual(assets.map((asset) => asset.name).sort(), ['assigned-delete-proof.mp3', 'unassigned-delete-proof.mp3']);
    assert.ok(assets.every((asset) => asset.bytesBase64 === AUDIO_RACE_MP3.toString('base64')), 'the destructive-dialog export keeps exact MP3 bytes');
    const assigned = exported.audio.preferences.selections['timer-ended'];
    const unassigned = exported.audio.preferences.localSounds.find((sound) => sound.name === 'unassigned-delete-proof.mp3');
    assert.equal(assigned.kind, 'local', 'the first custom MP3 remains assigned');
    assert.ok(unassigned && !Object.values(exported.audio.preferences.selections).some((selection) => selection.kind === 'local' && selection.id === unassigned.id), 'the second registered MP3 remains intentionally unassigned');
  });

  await withPage(async (page) => {
    assert.equal(await visibleTaskRow(page, 'Delete dialog portable audio source').count(), 0, 'a fresh browser context starts without the source task');
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    await data.restoreFile.setInputFiles({ name: 'delete-dialog-portable.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
    await data.review.click();
    await data.replace.click();
    await closeSettingsByBack(dialog);
    await assert.doesNotReject(visibleTaskRow(page, 'Delete dialog portable audio source').waitFor());
    const restored = await page.evaluate(async () => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      if (!generation) throw new Error('restore did not publish an active planner generation');
      const preferences = JSON.parse(localStorage.getItem(`timetag-planner:${generation}:timetag-audio-preferences`));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('timetag-audio');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      const sounds = await new Promise((resolve, reject) => {
        const transaction = db.transaction('backup-sounds', 'readonly');
        const request = transaction.objectStore('backup-sounds').getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      db.close();
      return {
        preferences,
        sounds: await Promise.all(sounds
          .filter((sound) => sound.generation === generation)
          .map(async (sound) => ({ id: sound.soundId, name: sound.name, bytesBase64: btoa(String.fromCharCode(...new Uint8Array(await sound.blob.arrayBuffer()))) }))),
      };
    });
    assert.deepEqual(restored.preferences, exported.audio.preferences, 'clean-context restoration keeps sound IDs, names, and assignments');
    assert.deepEqual(restored.sounds.sort((a, b) => a.id.localeCompare(b.id)), exported.audio.assets.map(({ id, name, bytesBase64 }) => ({ id, name, bytesBase64 })).sort((a, b) => a.id.localeCompare(b.id)), 'clean-context restoration keeps every registered MP3 byte-for-byte');
  });
});

test('Data reset confirmation keeps keyboard focus in its dialog and restores the Settings trigger on Escape', async () => {
  await withPage(async (page) => {
    const { dialog: settings } = await openSettings(page);
    const data = await dataSettings(settings);
    await data.revealDangerActions();
    const reset = data.reset;
    await reset.click();

    const confirmation = page.getByRole('dialog', { name: 'Restore default settings?', exact: true });
    const cancel = confirmation.getByRole('button', { name: 'Cancel', exact: true });
    const confirm = confirmation.getByRole('button', { name: 'Reset settings', exact: true });
    await assert.doesNotReject(confirmation.waitFor({ state: 'visible' }));
    await afterAnimationFrames(page);
    assert.equal(await cancel.evaluate((element) => document.activeElement === element), true, 'the confirmation initially focuses Cancel');

    await page.keyboard.press('Shift+Tab');
    assert.equal(await confirm.evaluate((element) => document.activeElement === element), true, 'Shift+Tab from Cancel wraps to the reset confirmation');
    await page.keyboard.press('Tab');
    assert.equal(await cancel.evaluate((element) => document.activeElement === element), true, 'Tab from reset confirmation wraps back to Cancel');

    await page.keyboard.press('Escape');
    await assert.doesNotReject(confirmation.waitFor({ state: 'hidden' }));
    await assert.doesNotReject(settings.waitFor({ state: 'visible' }));
    assert.equal(await reset.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to the reset trigger in the still-open Settings dialog');
  });
});

test('Data downloads a portable JSON and replaces a populated planner only after an explicit review', async () => {
  let exported;
  const sourceTitle = 'Portable source task';
  await withPage(async (page) => {
    await createDataActiveTask(page, sourceTitle);
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    await assert.doesNotReject(data.section.waitFor({ state: 'visible' }));
    const download = page.waitForEvent('download');
    await data.download.click();
    const exportedDownload = await download;
    assert.match(exportedDownload.suggestedFilename(), /^timetag-backup-.*\.json$/, 'download uses a portable JSON filename');
    exported = await readDownloadedJson(exportedDownload);
    assert.equal(exported.schemaVersion, 2, 'the Data action exports the supported portable format');
    assert.ok(Array.isArray(exported.planner.tasks.todos), 'the Data export includes the TODO collection in the v2 task snapshot');
    assert.ok(
      exported.planner.tasks.tasks.some((task) => task.title === sourceTitle),
      'the downloaded backup contains the current planner task',
    );
    await assert.doesNotReject(dialog.getByText(/^Last download requested\b/).waitFor(), 'last-export status appears only after download handoff');
    await page.reload({ waitUntil: 'networkidle' });
    const reloadedDialog = (await openSettings(page)).dialog;
    const reloadedData = await dataSettings(reloadedDialog);
    await assert.doesNotReject(reloadedData.section.getByText(/^Last download requested\b/).waitFor(), 'the last-export date is locally retained after reload');
  });

  await withPage(async (page) => {
    const destinationTitle = 'Destination task to replace';
    await createDataActiveTask(page, destinationTitle);
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    assert.equal(await data.restore.count(), 1, 'Data exposes one accessible Choose file action');
    const fileChooser = page.waitForEvent('filechooser');
    await data.restore.click();
    await (await fileChooser).setFiles({
      name: 'timetag-portable.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(exported)),
    });
    await assert.doesNotReject(data.review.waitFor({ state: 'visible' }));
    await data.review.click();
    await assert.doesNotReject(data.replace.waitFor({ state: 'visible' }));

    const manualDownload = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download current backup', exact: true }).click();
    const currentCopy = await readDownloadedJson(await manualDownload);
    assert.ok(
      currentCopy.planner.tasks.tasks.some((task) => task.title === destinationTitle),
      'the manual current backup is made before any replacement',
    );
    await assert.doesNotReject(data.replace.waitFor({ state: 'visible' }), 'manual download keeps the reviewed candidate available');

    await data.cancel.click();
    await closeSettingsByBack(dialog);
    await assert.doesNotReject(visibleTaskRow(page, destinationTitle).waitFor());
    assert.equal(await visibleTaskRow(page, sourceTitle).count(), 0, 'cancelling review leaves planner data untouched');

    const resumedDialog = (await openSettings(page)).dialog;
    const resumedData = await dataSettings(resumedDialog);
    await resumedData.restoreFile.setInputFiles({
      name: 'timetag-portable.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(exported)),
    });
    await resumedData.review.click();
    await resumedData.replace.click();
    await closeSettingsByBack(resumedDialog);
    await assert.doesNotReject(visibleTaskRow(page, sourceTitle).waitFor());
    assert.equal(await visibleTaskRow(page, destinationTitle).count(), 0, 'confirmed restore replaces, rather than merges, populated planner data');
    await page.reload({ waitUntil: 'networkidle' });
    await assert.doesNotReject(visibleTaskRow(page, sourceTitle).waitFor());
    assert.equal(await visibleTaskRow(page, destinationTitle).count(), 0, 'committed replacement remains selected after reload');
  });
});

test('Data rejects a narrow JSON before it can replace planner data', async () => {
  const destinationTitle = 'Narrow-format destination task';
  await withPage(async (page) => {
    await createDataActiveTask(page, destinationTitle);
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    await data.restoreFile.setInputFiles({
      name: 'legacy-narrow.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, tasks: [] })),
    });
    const announcement = data.section.getByRole('alert');
    await assert.doesNotReject(announcement.waitFor({ state: 'visible' }));
    assert.match(await announcement.textContent(), /complete TimeTag backup/i, 'the rejected narrow file explains what is required through an assertive announcement');
    assert.equal(await data.review.count(), 0, 'an incomplete portable file never enters review');
    assert.equal(await data.replace.count(), 0, 'an incomplete portable file has no replace action');
    await closeSettingsByBack(dialog);
    await assert.doesNotReject(visibleTaskRow(page, destinationTitle).waitFor());
  });
});

test('Data reports a changed current planner instead of applying a stale reviewed backup', async () => {
  let exported;
  await withPage(async (page) => {
    await createDataActiveTask(page, 'Conflict source task');
    const { dialog } = await openSettings(page);
    const download = page.waitForEvent('download');
    await (await dataSettings(dialog)).download.click();
    exported = await readDownloadedJson(await download);
  });

  await withPage(async (page) => {
    const destinationTitle = 'Conflict destination task';
    await createDataActiveTask(page, destinationTitle);
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    await data.restoreFile.setInputFiles({
      name: 'timetag-portable.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(exported)),
    });
    await data.review.click();
    await page.evaluate(() => {
      const snapshot = JSON.parse(localStorage.getItem('timetag-tasks'));
      snapshot.tasks[0].title = 'Concurrent planner edit';
      localStorage.setItem('timetag-tasks', JSON.stringify(snapshot));
    });
    await data.replace.click();
    const announcement = data.section.getByRole('alert');
    await assert.doesNotReject(announcement.waitFor({ state: 'visible' }));
    assert.match(await announcement.textContent(), /changed while this backup was open/i, 'the stale review is rejected as a conflict');
    await closeSettingsByBack(dialog);
    assert.equal(await visibleTaskRow(page, 'Conflict source task').count(), 0, 'a conflict prevents replacement');
    await assert.doesNotReject(visibleTaskRow(page, destinationTitle).waitFor());
  });
});

test('Data refuses both backup downloads while a visible task change is not durably saved', async () => {
  const storedTitle = 'Stored before backup refusal';
  const unsavedTitle = 'Visible but unsaved task';
  await withPage(async (page) => {
    await createDataActiveTask(page, storedTitle);
    let { dialog } = await openSettings(page);
    let data = await dataSettings(dialog);
    const sourceDownload = page.waitForEvent('download');
    await data.download.click();
    const candidate = await readDownloadedJson(await sourceDownload);
    const lastExportBeforeFailure = await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at'));

    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let denyTaskWrites = true;
      Storage.prototype.setItem = function setItemWithTaskWriteFailure(key, value) {
        if (denyTaskWrites && key === 'timetag-tasks') throw new Error('forced task persistence failure');
        return original.call(this, key, value);
      };
      window.__timetagDataBackupPersistenceProbe = {
        allowTaskWrites() { denyTaskWrites = false; },
        restore() { Storage.prototype.setItem = original; },
      };
    });
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await createDataActiveTask(page, unsavedTitle);
    await assert.doesNotReject(visibleTaskRow(page, unsavedTitle).waitFor(), 'the edited task is visible before persistence reports failure');
    const persistence = page.locator('.timetag-persistence[role="status"]');
    await assert.doesNotReject(persistence.waitFor({ state: 'visible' }));
    assert.match(await persistence.textContent(), /could not be saved|save/i, 'the existing persistence status makes the unsaved change actionable');
    const storedTasks = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-tasks')).tasks.map((task) => task.title));
    assert.ok(storedTasks.includes(storedTitle), 'the preceding durable task remains stored');
    assert.ok(!storedTasks.includes(unsavedTitle), 'the visible unsaved task is absent from durable storage');

    ({ dialog } = await openSettings(page));
    data = await dataSettings(dialog);

    const failure = data.section.getByRole('alert');
    let refusedDownloads = 0;
    page.on('download', () => { refusedDownloads += 1; });
    await data.download.click();
    await assert.doesNotReject(failure.waitFor({ state: 'visible', timeout: 5_000 }));
    assert.match(await failure.textContent(), /visible task changes are saved|planner storage message/i, 'the main download refuses a partial current backup');
    assert.equal(refusedDownloads, 0, 'the refused main download does not leak a partial file');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at')), lastExportBeforeFailure, 'a refused main download keeps the last export date');

    const picker = page.waitForEvent('filechooser');
    await data.restore.click();
    await (await picker).setFiles({
      name: 'candidate-before-save-failure.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(candidate)),
    });
    await data.review.click();
    await data.section.getByRole('button', { name: 'Download current backup', exact: true }).click();
    await assert.doesNotReject(failure.waitFor({ state: 'visible', timeout: 5_000 }));
    assert.match(await failure.textContent(), /visible task changes are saved|planner storage message/i, 'the manual safety copy also refuses a partial current backup');
    assert.equal(refusedDownloads, 0, 'the refused manual safety copy does not leak a partial file');
    assert.equal(await data.replace.count(), 1, 'the reviewed candidate remains available after the refused safety copy');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at')), lastExportBeforeFailure, 'a refused safety copy keeps the last export date');

    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.evaluate(() => window.__timetagDataBackupPersistenceProbe.allowTaskWrites());
    await persistence.getByRole('button', { name: 'Retry save', exact: true }).click();
    await assert.doesNotReject(persistence.waitFor({ state: 'hidden' }));
    ({ dialog } = await openSettings(page));
    data = await dataSettings(dialog);
    const recoveredDownload = page.waitForEvent('download');
    await data.download.click();
    const recovered = await readDownloadedJson(await recoveredDownload);
    assert.ok(recovered.planner.tasks.tasks.some((task) => task.title === unsavedTitle), 'a backup after recovery includes the previously unsaved visible task');
    await page.evaluate(() => window.__timetagDataBackupPersistenceProbe.restore());
  });
});

test('Data refuses an export while a task write is queued before the storage failure becomes visible', async () => {
  const queuedTitle = 'Task queued before backup export';
  await withPage(async (page) => {
    await createDataActiveTask(page, 'Durable task before queued export');
    const { dialog } = await openSettings(page);
    const data = await dataSettings(dialog);
    const initialDownload = page.waitForEvent('download');
    await data.download.click();
    await readDownloadedJson(await initialDownload);
    const lastExportBeforePendingWrite = await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at'));
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let denyTaskWrites = false;
      Storage.prototype.setItem = function setItemAfterQueuedFailure(key, value) {
        if (denyTaskWrites && key === 'timetag-tasks') throw new Error('forced delayed task persistence failure');
        return original.call(this, key, value);
      };
      window.__timetagDataBackupPendingProbe = {
        failWrites() { denyTaskWrites = true; },
        restore() { Storage.prototype.setItem = original; },
      };
    });
    await page.evaluate(() => new Promise((acquired) => {
      let release;
      window.__timetagDataBackupPendingProbe.releaseTaskLock = () => release();
      void navigator.locks.request('timetag-tasks', async () => {
        acquired();
        await new Promise((resolve) => { release = resolve; });
      });
    }));
    await createDataActiveTask(page, queuedTitle);
    assert.equal(await page.locator('.timetag-persistence[role="status"]').count(), 0, 'the queued write has not reported its later failure yet');

    const pendingDialog = (await openSettings(page)).dialog;
    const pendingData = await dataSettings(pendingDialog);
    const alert = pendingData.section.getByRole('alert');
    let downloads = 0;
    page.on('download', () => { downloads += 1; });
    await pendingData.download.click();

    await page.evaluate(() => {
      window.__timetagDataBackupPendingProbe.failWrites();
      window.__timetagDataBackupPendingProbe.releaseTaskLock();
    });
    const persistence = page.locator('.timetag-persistence[role="status"]');
    await assert.doesNotReject(alert.waitFor({ state: 'visible', timeout: 5_000 }));
    assert.match(await alert.textContent(), /save|stored|storage/i, 'the export action refuses after the pending task write has failed');
    await closeSettingsByBack(pendingDialog);
    await assert.doesNotReject(persistence.waitFor({ state: 'visible' }));
    assert.equal(downloads, 0, 'the queued write cannot produce a stale download before its failure is known');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at')), lastExportBeforePendingWrite, 'a pending write refusal keeps the last export date');
    const storedTitles = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-tasks')).tasks.map((task) => task.title));
    assert.ok(!storedTitles.includes(queuedTitle), 'the later failed write confirms the refused export would have omitted the visible task');
    await page.evaluate(() => window.__timetagDataBackupPendingProbe.restore());
  });
});

test('Data backs up only durable lists and refuses a shown timer-runtime change until it saves', async () => {
  const storedWorkspace = 'Stored workspace before refusal';
  const visibleWorkspace = 'Visible unsaved workspace';
  const recoveredWorkspace = 'Workspace reapplied after refusal';
  await withPage(async (page) => {
    async function assertCurrentDownloadRefused(data, lastExportedAt, label) {
      const failure = data.section.getByRole('alert');
      let downloads = 0;
      const countDownload = () => { downloads += 1; };
      page.on('download', countDownload);
      try {
        await data.download.click();
        await assert.doesNotReject(failure.waitFor({ state: 'visible', timeout: 5_000 }));
        assert.match(await failure.textContent(), /save|stored|storage/i, `${label} explains that a current planner value is not durably saved`);
        assert.equal(downloads, 0, `${label} cannot download a stale planner snapshot`);
        assert.equal(await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at')), lastExportedAt, `${label} does not change the last-export date`);
      } finally {
        page.off('download', countDownload);
      }
    }

    await createDataWorkspace(page, storedWorkspace);
    await page.waitForFunction((name) => {
      const raw = localStorage.getItem('timetag-workspaces');
      return raw !== null && JSON.parse(raw).some((workspace) => workspace.label === name);
    }, storedWorkspace);

    let { dialog } = await openSettings(page);
    let data = await dataSettings(dialog);
    await selectDataRuntimeSettings(dialog);
    const runtime = runtimeControls(dialog);
    await runtime.one.click();
    await page.waitForFunction(() => localStorage.getItem('timetag-timer-runtime') === 'one');
    await runtime.multiple.click();
    await page.waitForFunction(() => localStorage.getItem('timetag-timer-runtime') === 'multiple');
    data = await dataSettings(dialog);
    await page.getByRole('button', { name: 'Close settings', exact: true }).click();

    await page.evaluate(() => {
      const originalSetItem = Storage.prototype.setItem;
      const originalConsoleError = console.error;
      const rejectedKeys = new Set(['timetag-workspaces']);
      const reportedKeys = [];
      let rejectWrites = true;
      Storage.prototype.setItem = function setItemWithPlannerPreferenceFailure(key, value) {
        if (rejectWrites && rejectedKeys.has(key)) throw new Error(`TIM69 injected persistence denial for ${key}`);
        return originalSetItem.call(this, key, value);
      };
      console.error = (...args) => {
        const [message, error] = args;
        const match = typeof message === 'string'
          && message === 'Error setting localStorage key "timetag-timer-runtime":'
          && error instanceof Error
          && error.message === 'TIM69 injected persistence denial for timetag-timer-runtime';
        if (match) {
          reportedKeys.push(message.match(/"(timetag-[^"]+)"/)[1]);
          return;
        }
        originalConsoleError(...args);
      };
      window.__timetagOptimisticBackupProbe = {
        denyOnly(keys) {
          rejectedKeys.clear();
          keys.forEach((key) => rejectedKeys.add(key));
        },
        reportedKeys() { return [...reportedKeys]; },
        restore() {
          Storage.prototype.setItem = originalSetItem;
          console.error = originalConsoleError;
        },
      };
    });

    await page.getByRole('button', { name: 'Add list', exact: true }).click();
    const failedListForm = page.getByRole('group', { name: 'List name', exact: true });
    await failedListForm.getByRole('textbox', { name: 'List name', exact: true }).fill(visibleWorkspace);
    await failedListForm.getByRole('button', { name: 'Create', exact: true }).click();
    const workspaceFailure = page.locator('#timetag-workspace-name-error[role="alert"]');
    await assert.doesNotReject(workspaceFailure.waitFor({ state: 'visible', timeout: 5_000 }));
    const afterWorkspaceFailure = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-workspaces')));
    assert.ok(afterWorkspaceFailure.some((workspace) => workspace.label === storedWorkspace), 'the previous workspace remains in durable storage');
    assert.ok(!afterWorkspaceFailure.some((workspace) => workspace.label === visibleWorkspace), 'the failed workspace is absent from durable storage');
    assert.match(await workspaceFailure.innerText(), /couldn.t save this list/i, 'the failed list creation reports a local save failure');
    const retryWorkspace = workspaceFailure.getByRole('button', { name: 'Retry', exact: true });
    await assert.doesNotReject(retryWorkspace.waitFor({ state: 'visible' }));
    assert.equal(await page.getByRole('tab', { name: visibleWorkspace, exact: true }).count(), 0, 'a failed list creation does not leave a phantom visible tab');

    ({ dialog } = await openSettings(page));
    data = await dataSettings(dialog);
    const durableDownload = page.waitForEvent('download');
    await data.download.click();
    const durableBackup = await readDownloadedJson(await durableDownload);
    const lastExportBeforeRuntimeRefusal = await page.evaluate(() => localStorage.getItem('timetag-data-last-exported-at'));
    assert.equal(durableBackup.schemaVersion, 2, 'the allowed export remains a complete TimeTag backup');
    assert.ok(Array.isArray(durableBackup.planner.tasks.todos), 'the allowed export includes the TODO collection in the v2 task snapshot');
    assert.ok(durableBackup.planner.workspaces.some((workspace) => workspace.label === storedWorkspace), 'the allowed export includes the durable predecessor list');
    assert.ok(!durableBackup.planner.workspaces.some((workspace) => workspace.label === visibleWorkspace), 'the allowed export omits the failed list rather than exporting a phantom');

    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.evaluate(() => window.__timetagOptimisticBackupProbe.denyOnly(['timetag-timer-runtime']));
    await retryWorkspace.click();
    await assert.doesNotReject(page.getByRole('tab', { name: visibleWorkspace, exact: true }).waitFor());
    await page.waitForFunction((name) => JSON.parse(localStorage.getItem('timetag-workspaces')).some((workspace) => workspace.label === name), visibleWorkspace);
    await createDataWorkspace(page, recoveredWorkspace);
    await page.waitForFunction((names) => {
      const workspaces = JSON.parse(localStorage.getItem('timetag-workspaces'));
      return names.every((name) => workspaces.some((workspace) => workspace.label === name));
    }, [visibleWorkspace, recoveredWorkspace]);
    ({ dialog } = await openSettings(page));
    data = await dataSettings(dialog);
    await selectDataRuntimeSettings(dialog);
    const recoveredRuntime = runtimeControls(dialog);
    await recoveredRuntime.one.click();
    await assert.doesNotReject(page.waitForFunction(() => window.__timetagOptimisticBackupProbe.reportedKeys().length === 1), 'the runtime denial reaches its bounded expected error handler');
    assert.deepEqual(
      await page.evaluate(() => window.__timetagOptimisticBackupProbe.reportedKeys().sort()),
      ['timetag-timer-runtime'],
      'only the injected runtime denial is suppressed from strict console diagnostics',
    );
    assert.equal(await recoveredRuntime.one.isChecked(), true, 'the failed runtime choice remains visible');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-timer-runtime')), 'multiple', 'the visible runtime change has not replaced its durable predecessor');
    data = await dataSettings(dialog);
    await assertCurrentDownloadRefused(data, lastExportBeforeRuntimeRefusal, 'the runtime-only refusal');

    await page.getByRole('button', { name: 'Close settings', exact: true }).click();
    await page.evaluate(() => window.__timetagOptimisticBackupProbe.denyOnly([]));
    ({ dialog } = await openSettings(page));
    data = await dataSettings(dialog);
    await selectDataRuntimeSettings(dialog);
    const reappliedRuntime = runtimeControls(dialog);
    await reappliedRuntime.multiple.click();
    await reappliedRuntime.one.click();
    await page.waitForFunction(() => localStorage.getItem('timetag-timer-runtime') === 'one');
    await page.evaluate(() => window.__timetagOptimisticBackupProbe.restore());
    data = await dataSettings(dialog);

    const recoveredDownload = page.waitForEvent('download');
    await data.download.click();
    const recovered = await readDownloadedJson(await recoveredDownload);
    assert.ok(recovered.planner.workspaces.some((workspace) => workspace.label === visibleWorkspace), 'a recovered backup includes the previously visible workspace once it is durably reapplied');
    assert.ok(recovered.planner.workspaces.some((workspace) => workspace.label === recoveredWorkspace), 'a recovered backup includes the later durable workspace');
    assert.equal(recovered.planner.timerRuntime, 'one', 'a recovered backup contains the durably reapplied runtime value');
  });
});
