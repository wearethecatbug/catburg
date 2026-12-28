const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.pathname !== '/' || origin.port === '3003')
  throw new Error('TIMETAG_E2E_URL must use an isolated loopback origin at /.');

const MAX_STRING = 10_000;
const MAX_WORKSPACE_LABEL = 256;

async function withPage(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('favicon.ico')) errors.push(message.text()); });
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function storedSnapshot(page) {
  return page.evaluate(() => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    const snapshot = raw ? JSON.parse(raw) : {};
    return { ...snapshot, tasks: snapshot.tasks ?? [], todos: snapshot.todos ?? [] };
  });
}

async function openTodo(page) {
  await page.getByRole('navigation', { name: 'Planner sections', exact: true })
    .getByRole('button', { name: 'To-do', exact: true }).click();
  await page.getByRole('main', { name: 'To-do', exact: true }).waitFor();
}

async function openListsSettings(page) {
  const directTrigger = page.getByRole('button', { name: 'Settings', exact: true });
  if (await directTrigger.isVisible()) await directTrigger.click();
  else {
    const accountMenu = page.getByRole('button', { name: 'Account menu', exact: true });
    await accountMenu.click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  }
  const dialog = page.locator('section#timetag-settings-panel[aria-label="Settings"]');
  await dialog.waitFor({ state: 'visible' });
  const navigation = dialog.getByRole('navigation', { name: 'Settings sections', exact: true });
  if (await navigation.isVisible()) await navigation.getByRole('button', { name: 'Lists', exact: true }).click();
  else {
    const allSections = dialog.getByRole('button', { name: 'All sections', exact: true });
    if (await allSections.isVisible()) await allSections.click();
    await dialog.getByRole('button', { name: 'Lists', exact: true }).click();
  }
  return dialog;
}

async function assertRejectedInput({ input, submit, value, alertScope, stored, collection, expectedError, message }) {
  const before = await stored();
  await input.fill(value);
  await submit();
  const alert = alertScope.getByRole('alert');
  await alert.waitFor({ state: 'visible' });
  assert.equal((await alert.textContent()).trim(), expectedError, `${message}: localized limit feedback is visible`);
  assert.equal(await input.inputValue(), value, `${message}: invalid draft is retained for correction`);
  assert.equal(await input.getAttribute('aria-invalid'), 'true', `${message}: invalid input is exposed to assistive technology`);
  assert.deepEqual((await stored())[collection], before[collection], `${message}: invalid submission leaves persisted data unchanged`);
}

test('sync field limits retain overlong task and To-do drafts, then accept a corrected value', async () => {
  await withPage(async (page) => {
    const taskInput = page.getByRole('textbox', { name: 'Add task', exact: true });
    const taskForm = taskInput.locator('xpath=ancestor::form[1]');
    const taskOverlong = 't'.repeat(MAX_STRING + 1);
    await assertRejectedInput({
      input: taskInput,
      submit: () => taskForm.locator('.timetag-composer-add').click(),
      value: taskOverlong,
      alertScope: taskForm,
      stored: () => storedSnapshot(page),
      collection: 'tasks',
      expectedError: '!A task title can contain at most 10000 characters.',
      message: 'task title',
    });
    await taskInput.fill('Corrected task');
    await taskForm.locator('.timetag-composer-add').click();
    await page.getByText('Corrected task', { exact: true }).waitFor();

    await openTodo(page);
    const todoInput = page.getByRole('textbox', { name: 'Add to-do', exact: true });
    const todoForm = todoInput.locator('xpath=ancestor::form[1]');
    await assertRejectedInput({
      input: todoInput,
      submit: () => todoInput.press('Enter'),
      value: 'd'.repeat(MAX_STRING + 1),
      alertScope: todoForm,
      stored: () => storedSnapshot(page),
      collection: 'todos',
      expectedError: 'A to-do can contain at most 10000 characters.',
      message: 'To-do creation',
    });
    await todoInput.fill('Editable to-do');
    await todoInput.press('Enter');
    await page.getByRole('checkbox', { name: 'Mark Editable to-do as done', exact: true }).waitFor();

    await page.getByRole('button', { name: 'Actions for Editable to-do', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const renameInput = page.getByRole('textbox', { name: 'Rename Editable to-do', exact: true });
    const renameForm = renameInput.locator('xpath=ancestor::form[1]');
    await assertRejectedInput({
      input: renameInput,
      submit: () => renameForm.getByRole('button', { name: 'Save', exact: true }).click(),
      value: 'r'.repeat(MAX_STRING + 1),
      alertScope: renameForm,
      stored: () => storedSnapshot(page),
      collection: 'todos',
      expectedError: 'A to-do can contain at most 10000 characters.',
      message: 'To-do rename',
    });
    await renameInput.fill('Corrected to-do');
    await renameForm.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Mark Corrected to-do as done', exact: true }).waitFor();
  });
});

test('workspace limits keep drafts, reject 257 characters, and keep a 256-character ASCII label usable', async () => {
  await withPage(async (page) => {
    const lists = await openListsSettings(page);
    const createInput = lists.getByRole('textbox', { name: 'List name', exact: true });
    const createButton = lists.getByRole('button', { name: 'Create list', exact: true });
    const overlong = 'x'.repeat(MAX_WORKSPACE_LABEL + 1);
    await assertRejectedInput({
      input: createInput,
      submit: () => createButton.click(),
      value: overlong,
      alertScope: lists,
      stored: () => page.evaluate(() => ({ workspaces: JSON.parse(localStorage.getItem('timetag-workspaces') || '[]') })),
      collection: 'workspaces',
      expectedError: 'A list name can contain at most 256 characters.',
      message: 'list creation',
    });

    const validLabel = 'a'.repeat(MAX_WORKSPACE_LABEL);
    await createInput.fill(validLabel);
    await createButton.click();
    const row = lists.locator('.timetag-workspace-settings-row').filter({ hasText: validLabel });
    await row.waitFor();
    const created = await page.evaluate((label) => JSON.parse(localStorage.getItem('timetag-workspaces') || '[]').find((entry) => entry.label === label), validLabel);
    assert.equal(created.label, validLabel, 'a corrected 256-character ASCII label is accepted without truncation');
    assert.ok(created.id.length <= 160, 'a long accepted list label receives a sync-safe identifier');

    await row.getByRole('button', { name: 'Rename list', exact: true }).click();
    const renameInput = lists.getByRole('textbox', { name: `Rename the “${validLabel}” list`, exact: true });
    const saveName = lists.getByRole('button', { name: 'Save name', exact: true });
    await assertRejectedInput({
      input: renameInput,
      submit: () => saveName.click(),
      value: 'z'.repeat(MAX_WORKSPACE_LABEL + 1),
      alertScope: lists,
      stored: () => page.evaluate(() => ({ workspaces: JSON.parse(localStorage.getItem('timetag-workspaces') || '[]') })),
      collection: 'workspaces',
      expectedError: 'A list name can contain at most 256 characters.',
      message: 'list rename',
    });
    const correctedLabel = 'b'.repeat(161);
    await renameInput.fill(correctedLabel);
    await saveName.click();
    await lists.locator('.timetag-workspace-settings-row').filter({ hasText: correctedLabel }).waitFor();
  });
});

test('a task title exactly at the sync limit is accepted', async () => {
  await withPage(async (page) => {
    const title = 'q'.repeat(MAX_STRING);
    const input = page.getByRole('textbox', { name: 'Add task', exact: true });
    await input.fill(title);
    await input.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    await page.waitForFunction((expected) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      return raw && JSON.parse(raw).tasks.some((task) => task.title === expected);
    }, title);
    assert.equal((await storedSnapshot(page)).tasks.filter((task) => task.title === title).length, 1, 'the exact task title boundary submits once');
  });
});
