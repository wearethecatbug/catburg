const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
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
  await page.route('**/api/account/current', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ account: null }),
  }));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openSettings(page, language = 'en') {
  await page.getByRole('button', { name: language === 'ru' ? 'Настройки' : 'Settings', exact: true }).click();
  const region = page.getByRole('region', { name: language === 'ru' ? 'Настройки' : 'Settings', exact: true });
  await region.waitFor({ state: 'visible' });
  return region;
}

async function selectSection(region, language, name) {
  const navigation = region.getByRole('navigation', { name: language === 'ru' ? 'Разделы настроек' : 'Settings sections', exact: true });
  await navigation.getByRole('button', { name, exact: true }).click();
}

async function switchToRussian(page) {
  const settings = await openSettings(page);
  await selectSection(settings, 'en', 'General');
  await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
  await page.getByRole('option', { name: 'Russian', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.lang === 'ru');
  return page.getByRole('region', { name: 'Настройки', exact: true });
}

test('approved mode, quick-choice, list, and account language is rendered in English and Russian', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    assert.deepEqual(
      (await page.getByRole('menuitem').allTextContents()).map((label) => label.trim()),
      ['Timer', 'Pomodoro', 'Deadline', 'Reminder'],
      'English mode menu includes the localized standalone Reminder choice',
    );
    await page.getByRole('menuitem', { name: 'Timer', exact: true }).click();

    const durationLauncher = page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /min/ }).first();
    await durationLauncher.click();
    const durationDialog = page.getByRole('dialog', { name: 'Set timer duration', exact: true });
    await durationDialog.waitFor();
    await assert.doesNotReject(durationDialog.getByRole('region', { name: 'Quick picks', exact: true }).waitFor());
    await assert.doesNotReject(durationDialog.getByRole('button', { name: 'Enter a duration…', exact: true }).waitFor());
    await assert.doesNotReject(durationDialog.getByRole('button', { name: 'Manage quick durations', exact: true }).waitFor());
    await page.keyboard.press('Escape');

    const settings = await openSettings(page);
    await selectSection(settings, 'en', 'Timers');
    const timerTabs = settings.getByRole('tablist', { name: 'Timer settings', exact: true });
    assert.deepEqual(await timerTabs.getByRole('tab').allTextContents(), ['Behavior', 'Timer', 'Pomodoro', 'Deadline']);
    await selectSection(settings, 'en', 'Lists');
    await assert.doesNotReject(settings.getByRole('heading', { name: 'Lists', exact: true }).waitFor());
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();

    const accountLauncher = page.getByRole('button', { name: 'Open profile', exact: true });
    await page.waitForFunction((element) => element.getAttribute('aria-busy') !== 'true', await accountLauncher.elementHandle());
    await accountLauncher.click();
    await page.getByRole('menuitem', { name: 'Sign in', exact: true }).click();
    const account = page.getByRole('dialog', { name: 'TimeTag account', exact: true });
    await account.waitFor();
    await assert.doesNotReject(account.getByRole('tab', { name: 'Sign in', exact: true }).waitFor());
    await account.getByRole('tab', { name: 'Sign up', exact: true }).click();
    await assert.doesNotReject(account.getByRole('button', { name: 'Create account', exact: true }).waitFor());
    await account.getByRole('button', { name: 'Close account dialog', exact: true }).click();

    const russianSettings = await switchToRussian(page);
    await russianSettings.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Режим таймера', exact: true }).click();
    assert.deepEqual(
      (await page.getByRole('menuitem').allTextContents()).map((label) => label.trim()),
      ['Таймер', 'Помодоро', 'Дедлайн', 'Напоминание'],
      'Russian mode menu includes the localized standalone reminder choice',
    );
    await page.getByRole('menuitem', { name: 'Дедлайн', exact: true }).click();
    const deadlineLauncher = page.getByRole('button', { name: /^Срок:/ });
    await deadlineLauncher.click();
    const deadlineDialog = page.getByRole('dialog', { name: 'Срок', exact: true });
    await deadlineDialog.waitFor();
    await assert.doesNotReject(deadlineDialog.getByRole('button', { name: 'Указать дату и время…', exact: true }).waitFor());
    await page.keyboard.press('Escape');

    const russianAccountLauncher = page.getByRole('button', { name: 'Открыть профиль', exact: true });
    await russianAccountLauncher.click();
    await page.getByRole('menuitem', { name: 'Войти', exact: true }).click();
    const russianAccount = page.getByRole('dialog', { name: 'Аккаунт TimeTag', exact: true });
    await russianAccount.waitFor();
    await assert.doesNotReject(russianAccount.getByRole('tab', { name: 'Вход', exact: true }).waitFor());
    await russianAccount.getByRole('tab', { name: 'Регистрация', exact: true }).click();
    await assert.doesNotReject(russianAccount.getByRole('button', { name: 'Создать аккаунт', exact: true }).waitFor());
    await assert.doesNotReject(russianAccount.getByRole('button', { name: 'Закрыть окно аккаунта', exact: true }).waitFor());
  });
});

test('completion receipts preserve user titles and expose contextual Completed, undo, and reopen wording', async () => {
  await withPage(async (page) => {
    const englishTitle = 'Keep this exact English title';
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(englishTitle);
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const englishRow = page.getByText(englishTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await englishRow.getByRole('button', { name: 'Mark as done', exact: true }).click();
    const englishReceipt = page.locator('.timetag-toast-card').filter({ hasText: `“${englishTitle}” moved to Completed` });
    await englishReceipt.waitFor();
    await assert.doesNotReject(englishReceipt.getByRole('button', { name: 'View completed tasks', exact: true }).waitFor());
    await assert.doesNotReject(englishReceipt.getByRole('button', { name: 'Undo', exact: true }).waitFor());
    const englishActive = page.getByRole('button', { name: 'Active 0', exact: true });
    const englishCompleted = page.getByRole('button', { name: 'Completed 1', exact: true });
    await assert.doesNotReject(englishActive.waitFor());
    await englishCompleted.click();
    const completedRow = page.getByText(englishTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await completedRow.waitFor();
    await assert.doesNotReject(completedRow.getByRole('button', { name: 'Reopen task', exact: true }).waitFor());
    await englishReceipt.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByRole('button', { name: 'Active 1', exact: true }).click();
    await assert.doesNotReject(page.getByText(englishTitle, { exact: true }).waitFor());

    const russianSettings = await switchToRussian(page);
    await russianSettings.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
    const russianTitle = 'Моё название не переводится';
    await page.getByRole('textbox', { name: 'Добавить задачу', exact: true }).fill(russianTitle);
    await page.getByRole('textbox', { name: 'Добавить задачу', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const russianRow = page.getByText(russianTitle, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await russianRow.getByRole('button', { name: 'Отметить выполненной', exact: true }).click();
    const russianReceipt = page.locator('.timetag-toast-card').filter({ hasText: `В разделе «Выполненные» — задача «${russianTitle}»` });
    await russianReceipt.waitFor();
    await assert.doesNotReject(russianReceipt.getByRole('button', { name: 'К выполненным', exact: true }).waitFor());
    const russianActive = page.getByRole('button', { name: 'Активные 1', exact: true });
    const russianCompleted = page.getByRole('button', { name: 'Выполненные 1', exact: true });
    await assert.doesNotReject(russianActive.waitFor());
    await russianCompleted.click();
    await russianReceipt.getByRole('button', { name: 'Отменить действие', exact: true }).click();
    await page.getByRole('button', { name: 'Активные 2', exact: true }).click();
    await assert.doesNotReject(page.getByText(russianTitle, { exact: true }).waitFor());
  });
});
