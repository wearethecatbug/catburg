const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = new URL(process.env.TIMETAG_E2E_URL ?? 'about:blank');
if (baseUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname)
    || !baseUrl.port || baseUrl.port === '3003' || baseUrl.pathname !== '/'
    || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
  throw new Error('TIMETAG_E2E_URL must be a disposable HTTP loopback origin with an explicit port other than 3003.');
}

async function withPage(run, viewport) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US', hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  const diagnostics = [];
  page.setDefaultTimeout(8_000);
  page.on('pageerror', (error) => diagnostics.push(`Page error: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(`Console error: ${message.text()}`);
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseUrl.origin && request.method() === 'GET' && url.pathname === '/api/account/current') {
      await route.fulfill({ status: 200, json: { account: null } });
    } else if (url.origin === baseUrl.origin && request.method() === 'GET' && !url.pathname.startsWith('/api/')) {
      await route.fallback();
    } else {
      diagnostics.push(`Blocked unexpected route: ${request.method()} ${url.origin}${url.pathname}`);
      await route.abort();
    }
  });
  await page.addInitScript(() => localStorage.setItem('timetag-language', 'en'));
  try {
    await page.goto(baseUrl.href, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    await run(page);
    assert.deepEqual(diagnostics, [], 'the isolated fixture has no unexpected console, page, or network errors');
  } finally {
    await context.close();
    await browser.close();
  }
}

const results = (page) => page.getByLabel('Matching tasks', { exact: true });
const rows = (page) => results(page).locator('div[data-timer-mode]');

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const taskRow = rows(page).filter({ has: page.getByText(title, { exact: true }) }).first();
  await taskRow.waitFor();
  return taskRow;
}

async function expectFocus(locator, message) {
  await locator.page().waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
  assert.equal(await locator.evaluate((element) => document.activeElement === element), true, message);
}

test('AC1: completing a task never selects it, and selection never completes it', async () => {
  await withPage(async (page) => {
    const first = await addTask(page, 'Completion is not selection');
    const second = await addTask(page, 'Selection is not completion');

    const firstOptions = first.getByRole('button', { name: 'Task options', exact: true });
    await firstOptions.click();
    const firstActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await firstActions.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await firstActions.waitFor({ state: 'hidden' });
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor();
    assert.equal(await page.getByRole('group', { name: 'Selected task actions', exact: true }).count(), 0, 'completion does not enter bulk-selection mode');
    await undo.click();
    await firstOptions.waitFor();
    assert.equal(await page.getByRole('group', { name: 'Selected task actions', exact: true }).count(), 0, 'Undo restores the task without entering bulk-selection mode');

    const more = page.getByRole('navigation', { name: 'Task tools', exact: true }).getByRole('button', { name: 'More', exact: true });
    await more.click();
    await page.getByRole('dialog', { name: 'More', exact: true }).getByRole('button', { name: 'Select tasks', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const checkbox = second.getByRole('checkbox');
    await checkbox.check();
    await selection.getByText('1 / 2 selected', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Undo', exact: true }).count(), 0, 'bulk-selection alone does not complete a task');
    await selection.getByRole('button', { name: 'Exit selection', exact: true }).click();
    await selection.waitFor({ state: 'hidden' });
    await second.getByRole('button', { name: 'Task options', exact: true }).click();
    const secondActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await secondActions.getByRole('button', { name: 'Mark as done', exact: true }).waitFor();
    assert.equal(await secondActions.getByRole('button', { name: 'Mark as done', exact: true }).count(), 1, 'selection changes only checkbox state and leaves the task completable');
  }, { width: 390, height: 844 });
});

for (const width of [320, 390]) {
  test(`AC3: ${width}px task-actions sheet receives focus, closes with Escape, and restores its ellipsis`, async () => {
    await withPage(async (page) => {
      const taskRow = await addTask(page, `Menu focus ${width}`);
      const options = taskRow.getByRole('button', { name: 'Task options', exact: true });
      await options.click();
      const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
      await sheet.waitFor();
      const sheetElement = await sheet.elementHandle();
      assert.ok(sheetElement, 'the visible task-actions sheet has a DOM element');
      assert.equal(await page.getByRole('dialog').count(), 1, 'the compact interaction exposes only one task-actions sheet');
      await expectFocus(sheet.getByRole('button', { name: 'Mark as done', exact: true }), 'the first task action, not Close, receives focus');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await expectFocus(options, 'Escape returns focus to the ellipsis that opened the sheet');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate((element) => element.contains(document.activeElement), sheetElement), false, 'the hidden sheet and every descendant are outside the tab sequence');
    }, { width, height: 844 });
  });
}
