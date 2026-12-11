const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003') throw new Error('Use an isolated loopback TimeTag server.');

async function withPage(run, viewport = { width: 1280, height: 800 }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('favicon.ico')) errors.push(message.text()); });
  await page.route('**/api/account/current', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally { await context.close(); await browser.close(); }
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  await page.getByText(title, { exact: true }).waitFor();
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

test('full-row workspace creation selects the new workspace and composer Options retains it for the created task', async () => {
  await withPage(async page => {
    const tablist = page.getByRole('tablist', { name: 'Lists', exact: true });
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home']);
    const addWorkspace = page.getByRole('button', { name: 'Add list', exact: true });
    await addWorkspace.click();
    const name = page.getByRole('textbox', { name: 'List name', exact: true });
    await name.press('Enter');
    assert.equal(await name.evaluate((element) => document.activeElement === element), true, 'an empty workspace name keeps focus in its editable row');
    await page.keyboard.press('Escape');
    assert.equal(await addWorkspace.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to the add-workspace trigger');

    await addWorkspace.click();
    await name.fill('Studio');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const tab = page.getByRole('tab', { name: 'Studio', exact: true });
    assert.equal(await tab.getAttribute('aria-selected'), 'true', 'new workspace is selected through its complete row');
    assert.equal(await tab.evaluate((element) => document.activeElement === element), true, 'Create moves focus to the new workspace tab');
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home', 'Studio'], 'creating a workspace retains the default workspace tabs');

    await page.getByRole('button', { name: 'Show options', exact: true }).click();
    const options = page.locator('#task-composer-details');
    const workspace = options.getByRole('combobox', { name: 'List', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Studio', exact: true }).click();
    assert.match(await workspace.textContent(), /Studio/, 'the Options panel retains the selected workspace');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill('Studio task');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await page.getByText('Studio task', { exact: true }).waitFor();
  });
});

test('filter applies immediately, exposes count and close separately, while search and Pinned remain usable on a narrow viewport', async () => {
  await withPage(async page => {
    await addTask(page, 'Duration list task');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filters = page.getByRole('region', { name: 'Task filters', exact: true });
    await filters.waitFor();
    const mode = filters.getByRole('combobox', { name: 'Mode', exact: true });
    await mode.click();
    await page.getByRole('option', { name: 'Timer', exact: true }).click();
    await assert.doesNotReject(filters.getByText('Matching tasks: 1', { exact: true }).waitFor(), 'filter count reflects the single matching task');
    await filters.getByRole('button', { name: 'Close filters', exact: true }).click();
    await filters.waitFor({ state: 'hidden' });
    await page.getByRole('textbox', { name: 'Search tasks', exact: true }).fill('Duration list');
    await page.getByText('Duration list task', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();

    const row = page.getByText('Duration list task', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
    await page.getByRole('button', { name: /^Pinned · 1$/ }).click();
    const pinned = page.locator('#timetag-pinned-panel');
    await pinned.waitFor();
    assert.match(await pinned.textContent(), /Duration list task/);
  }, { width: 390, height: 740 });
});
