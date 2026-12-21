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
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', timezoneId: 'UTC' });
  const page = await context.newPage();
  const pageErrors = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.clock.install({ time: new Date('2035-01-01T09:00:00.000Z') });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function plannerSnapshot(page) {
  return page.evaluate(() => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    return raw ? JSON.parse(raw) : { tasks: [], reminders: [] };
  });
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
  await row.waitFor();
  return row;
}

async function openReminderEditor(page) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  const main = page.getByRole('main', { name: 'Reminders', exact: true });
  await main.waitFor();
  await main.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = main.getByRole('form', { name: 'New reminder', exact: true });
  await editor.waitFor();
  return editor;
}

async function fillDraft(editor, { title, taskTitle }) {
  await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
  await editor.getByRole('combobox', { name: 'Link to a task (optional)', exact: true }).click();
  await editor.getByRole('option', { name: taskTitle, exact: true }).click();
  await editor.getByLabel('Date', { exact: true }).fill('2035-01-02');
  await editor.getByLabel('Time', { exact: true }).fill('09:30');
  await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
  await editor.getByRole('option', { name: 'Daily', exact: true }).click();
}

async function selectedComboboxValue(control) {
  return (await control.textContent()).replace('⌄', '').trim();
}

async function leaveAndReturnToReminders(page) {
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
}

async function deleteTask(page, row) {
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
  if (await sheet.count()) await sheet.getByRole('button', { name: 'Delete', exact: true }).click();
  else await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await row.waitFor({ state: 'detached' });
}

test('AC1: a linked, recurring reminder draft retains every public field across Reminders → Tasks → Reminders', async () => {
  await withPage(async (page) => {
    const taskTitle = 'Draft link source';
    await addTask(page, taskTitle);
    const editor = await openReminderEditor(page);
    await fillDraft(editor, { title: 'Keep this draft', taskTitle });

    await leaveAndReturnToReminders(page);
    const restored = page.getByRole('main', { name: 'Reminders', exact: true }).getByRole('form', { name: 'New reminder', exact: true });
    await restored.waitFor();
    assert.equal(await restored.getByLabel('What would you like to remember?', { exact: true }).inputValue(), 'Keep this draft');
    assert.equal(await restored.getByLabel('Date', { exact: true }).inputValue(), '2035-01-02');
    assert.equal(await restored.getByLabel('Time', { exact: true }).inputValue(), '09:30');
    assert.equal(await selectedComboboxValue(restored.getByRole('combobox', { name: 'Repeat', exact: true })), 'Daily');
    assert.equal(await selectedComboboxValue(restored.getByRole('combobox', { name: 'Link to a task (optional)', exact: true })), taskTitle);
  });
});

test('AC2: explicit Cancel and a successful save each clear their reminder draft', async () => {
  await withPage(async (page) => {
    const taskTitle = 'Draft cleanup source';
    await addTask(page, taskTitle);
    let editor = await openReminderEditor(page);
    await fillDraft(editor, { title: 'Cancel clears this', taskTitle });
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    editor = await openReminderEditor(page);
    assert.equal(await editor.getByLabel('What would you like to remember?', { exact: true }).inputValue(), '', 'Cancel reopens a clean draft');

    await fillDraft(editor, { title: 'Save clears this', taskTitle });
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Save clears this', exact: true }) }).waitFor();
    editor = await openReminderEditor(page);
    assert.equal(await editor.getByLabel('What would you like to remember?', { exact: true }).inputValue(), '', 'a successful save reopens a clean draft');
  });
});

test('AC3: deleting a task linked to an edited draft cannot save an invalid reminder', async () => {
  await withPage(async (page) => {
    const taskTitle = 'Soon unavailable task';
    const row = await addTask(page, taskTitle);
    let editor = await openReminderEditor(page);
    await fillDraft(editor, { title: 'Existing linked reminder', taskTitle });
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Existing linked reminder', exact: true }) }).waitFor();
    const original = (await plannerSnapshot(page)).reminders.find((record) => record.title === 'Existing linked reminder');
    assert.ok(original, 'the saved reminder has a canonical record before it is edited');

    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Existing linked reminder', exact: true }) });
    await card.getByRole('button', { name: 'Edit reminder: Existing linked reminder', exact: true }).click();
    editor = page.getByRole('main', { name: 'Reminders', exact: true }).getByRole('form', { name: 'Edit reminder', exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill('Invalid after task deletion');
    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await deleteTask(page, row);
    const afterDeletion = await plannerSnapshot(page);
    const cancelled = afterDeletion.reminders.find((record) => record.id === original.id);
    assert.ok(cancelled, 'task deletion retains the linked reminder cancellation record');
    assert.equal(cancelled.title, original.title, 'task deletion preserves the original reminder title');
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const returnedEditor = page.getByRole('main', { name: 'Reminders', exact: true }).getByRole('form', { name: 'Edit reminder', exact: true });
    await returnedEditor.waitFor();
    await returnedEditor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const after = await plannerSnapshot(page);
    assert.deepEqual(after.reminders, afterDeletion.reminders, 'an edited reminder whose linked task disappeared is never saved with stale linkage or replacement text');
    const preserved = after.reminders.find((record) => record.id === original.id);
    assert.ok(preserved, 'the invalid save preserves the canonical reminder identity');
    assert.equal(preserved.title, original.title, 'the invalid save cannot replace the original reminder title');
  });
});

test('AC4: reloading an unsaved draft creates no reminder and leaves existing reminders unchanged', async () => {
  await withPage(async (page) => {
    const taskTitle = 'Reload isolation source';
    await addTask(page, taskTitle);
    const saved = await openReminderEditor(page);
    await fillDraft(saved, { title: 'Existing reminder', taskTitle });
    await saved.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Existing reminder', exact: true }) }).waitFor();
    const before = await plannerSnapshot(page);

    const draft = await openReminderEditor(page);
    await fillDraft(draft, { title: 'Must not survive reload', taskTitle });
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
    const after = await plannerSnapshot(page);
    assert.deepEqual(after.reminders, before.reminders, 'reload neither persists an unsaved draft nor mutates an existing reminder');
    assert.equal(await page.getByRole('form', { name: 'New reminder', exact: true }).count(), 0, 'reload does not reopen an unsaved editor as a saved reminder');
  });
});

test('deleting an edited reminder clears its hidden session so a fresh editor can open after navigation', async () => {
  await withPage(async (page) => {
    const editor = await openReminderEditor(page);
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill('Disposable reminder');
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-02');
    await editor.getByLabel('Time', { exact: true }).fill('09:30');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Disposable reminder', exact: true }) });
    await card.waitFor();
    await card.getByRole('button', { name: 'Edit reminder: Disposable reminder', exact: true }).click();
    await page.getByRole('form', { name: 'Edit reminder', exact: true }).waitFor();
    await leaveAndReturnToReminders(page);
    await card.getByRole('button', { name: 'Delete reminder: Disposable reminder', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    const create = page.getByRole('button', { name: 'New reminder', exact: true });
    await create.click();
    const freshEditor = page.getByRole('form', { name: 'New reminder', exact: true });
    await freshEditor.waitFor();
    const title = freshEditor.getByLabel('What would you like to remember?', { exact: true });
    assert.equal(await title.inputValue(), '', 'a deleted edit cannot leave an invisible stale session that blocks a clean new editor');
    assert.equal(await title.evaluate((element) => document.activeElement === element), true, 'navigation retains the approved new-editor focus target after deletion');
  });
});
