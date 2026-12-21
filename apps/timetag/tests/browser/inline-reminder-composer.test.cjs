const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 } } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  // Match the server's deterministic local zone. A deliberate UTC browser
  // context would create an unrelated Settings hydration mismatch before the
  // inline-reminder contract is exercised.
  const context = await browser.newContext({ viewport, locale: 'en-US', timezoneId: 'Asia/Tashkent' });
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
    await page.clock.install({ time: new Date('2035-01-01T09:30:00.000Z') });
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

async function waitForReminder(page, title) {
  await page.waitForFunction((expectedTitle) => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    if (!raw) return false;
    return JSON.parse(raw).reminders?.some((record) => record.title === expectedTitle) ?? false;
  }, title);
}

async function chooseReminderMode(page) {
  await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Reminder', exact: true }).click();
  return page.getByRole('form', { name: 'New reminder', exact: true });
}

async function completeInlineReminder(editor, title) {
  await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill(title);
  await editor.getByRole('textbox', { name: 'Date', exact: true }).fill('2035-01-02');
  await editor.getByRole('textbox', { name: 'Time', exact: true }).fill('09:30');
  // The composer intentionally keeps non-core schedule choices collapsed;
  // list and task-row editors expose the same fields already expanded.
  if (await editor.getByRole('combobox', { name: 'Time zone', exact: true }).count() === 0) {
    await editor.getByText('Options', { exact: true }).click();
  }
  await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
  await editor.getByRole('option', { name: 'UTC', exact: true }).click();
  await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
}

test('composer Reminder is an inline creation view, saves one standalone record, and never creates a task', async () => {
  await withPage(async (page) => {
    const before = await plannerSnapshot(page);
    const editor = await chooseReminderMode(page);
    await editor.waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0, 'a composer reminder is inline rather than a modal dialog');
    assert.equal(await page.evaluate(() => document.querySelectorAll('form form').length), 0, 'the inline editor never nests a form inside the task composer form');
    assert.equal(await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).count(), 1, 'the inline editor presents one unambiguous reminder title field');

    await completeInlineReminder(editor, 'Renew passport inline');
    await waitForReminder(page, 'Renew passport inline');
    const after = await plannerSnapshot(page);
    assert.equal(after.tasks.length, before.tasks.length, 'saving a standalone reminder never creates a task, timer, list item, or workspace entry');
    const saved = after.reminders.filter((record) => record.title === 'Renew passport inline');
    assert.equal(saved.length, 1, 'one submit creates exactly one reminder');
    assert.equal(saved[0].taskId, undefined, 'standalone composer creation remains unlinked');
    assert.equal(saved[0].schedule.localTime, '09:30', 'the schedule is persisted from the inline fields');
    assert.equal(await page.getByRole('form', { name: 'New reminder', exact: true }).count(), 0, 'a successful save closes only the reminder editor');
  });
});

test('changing into and out of Reminder preserves the ordinary task draft, and Cancel creates nothing', async () => {
  await withPage(async (page) => {
    const taskTitle = page.getByRole('textbox', { name: 'Add task', exact: true });
    await taskTitle.fill('Keep task draft');
    const editor = await chooseReminderMode(page);
    await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill('Discarded reminder');
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await plannerSnapshot(page).then((snapshot) => snapshot.reminders.some((record) => record.title === 'Discarded reminder')), false, 'Cancel does not write an unsaved reminder');

    await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Timer', exact: true }).click();
    assert.equal(await taskTitle.inputValue(), 'Keep task draft', 'returning to a task mode restores the existing task title rather than losing it');
    await taskTitle.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    await page.getByText('Keep task draft', { exact: true }).waitFor();
  });
});

test('closing or saving a composer reminder restores the focused task control with its original draft and mode', async () => {
  await withPage(async (page) => {
    const taskTitle = page.getByRole('textbox', { name: 'Add task', exact: true });
    const modeButton = page.getByRole('button', { name: 'Timer mode', exact: true });
    await modeButton.click();
    await page.getByRole('menuitem', { name: 'Pomodoro', exact: true }).click();
    await taskTitle.fill('Return this task draft');
    const modeBeforeReminder = await modeButton.textContent();

    const cancelledEditor = await chooseReminderMode(page);
    await cancelledEditor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill('Discard by Escape');
    await page.keyboard.press('Escape');
    await page.waitForFunction((element) => document.activeElement === element, await taskTitle.elementHandle());
    assert.equal(await taskTitle.inputValue(), 'Return this task draft', 'Escape restores the task draft after leaving Reminder');
    assert.equal(await modeButton.textContent(), modeBeforeReminder, 'Escape restores the original task mode');
    assert.equal(await taskTitle.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to the restored task title control');

    const savedEditor = await chooseReminderMode(page);
    await completeInlineReminder(savedEditor, 'Save and return');
    await page.waitForFunction((element) => document.activeElement === element, await taskTitle.elementHandle());
    assert.equal(await taskTitle.inputValue(), 'Return this task draft', 'saving a reminder keeps the task draft intact');
    assert.equal(await modeButton.textContent(), modeBeforeReminder, 'saving a reminder keeps the prior task mode intact');
    assert.equal(await taskTitle.evaluate((element) => document.activeElement === element), true, 'saving returns focus to the restored task title control');
  });
});

test('global reminder and task bell both expose the same inline editor and retain their distinct linkage', async () => {
  for (const scenario of [
    { viewport: { width: 1280, height: 800 }, compactSheet: false },
    { viewport: { width: 320, height: 740 }, compactSheet: true },
  ]) {
    await withPage(async (page) => {
      const taskTitle = page.getByRole('textbox', { name: 'Add task', exact: true });
      await taskTitle.fill('Linked reminder task');
      await taskTitle.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText('Linked reminder task', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      const bell = row.getByRole('button', { name: 'New reminder', exact: true });
      let opener = bell;
      if (scenario.compactSheet) {
        assert.equal(await bell.count(), 0, 'the compact row does not retain a hidden duplicate reminder bell');
        opener = row.getByRole('button', { name: 'Task options', exact: true });
        await opener.click();
        const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
        await sheet.getByRole('button', { name: 'New reminder', exact: true }).click();
      } else {
        await bell.click();
      }
      // The persistent list owns the editor as a sibling row so that a dirty
      // draft survives filtering its task out. It remains one visible inline
      // form, never a global modal.
      const linkedEditor = page.getByRole('form', { name: 'New reminder', exact: true });
      await linkedEditor.waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0, 'a bell editor remains inline rather than becoming a modal');
      await completeInlineReminder(linkedEditor, 'Linked inline reminder');
      await waitForReminder(page, 'Linked inline reminder');
      const linked = (await plannerSnapshot(page)).reminders.filter((record) => record.title === 'Linked inline reminder');
      assert.equal(linked.length, 1);
      assert.equal(linked[0].taskId, (await plannerSnapshot(page)).tasks.find((task) => task.title === 'Linked reminder task').id, 'bell creation fixes the reminder to its source task');

      await page.getByRole('button', { name: 'Reminders', exact: true }).click();
      await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
      const remindersMain = page.getByRole('main', { name: 'Reminders', exact: true });
      const linkedCard = remindersMain.getByRole('listitem').filter({ hasText: 'Linked inline reminder' });
      const edit = linkedCard.getByRole('button', { name: 'Edit reminder: Linked inline reminder', exact: true });
      await edit.click();
      const editing = remindersMain.getByRole('form', { name: 'Edit reminder', exact: true });
      await editing.waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction((element) => document.activeElement === element, await edit.elementHandle());
      assert.equal(await edit.evaluate((element) => document.activeElement === element), true, 'Escape from global inline editing returns focus to the originating Edit reminder action');
      const create = page.getByRole('button', { name: 'New reminder', exact: true });
      await create.click();
      const standaloneEditor = remindersMain.getByRole('form', { name: 'New reminder', exact: true });
      await standaloneEditor.waitFor();
      await standaloneEditor.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.waitForFunction((element) => document.activeElement === element, await create.elementHandle());
      assert.equal(await create.evaluate((element) => document.activeElement === element), true, 'cancel from the global inline editor restores focus to New reminder');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'inline reminder controls do not create horizontal overflow');
    }, { viewport: scenario.viewport });
  }
});

test('an active inline edit never saves or replaces an unsaved draft when another record is chosen', async () => {
  await withPage(async (page) => {
    for (const title of ['Original reminder A', 'Original reminder B']) {
      const editor = await chooseReminderMode(page);
      await completeInlineReminder(editor, title);
    }

    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const main = page.getByRole('main', { name: 'Reminders', exact: true });
    await main.waitFor();
    const cardA = main.getByRole('listitem').filter({ hasText: 'Original reminder A' });
    const cardB = main.getByRole('listitem').filter({ hasText: 'Original reminder B' });
    const editA = cardA.getByRole('button', { name: 'Edit reminder: Original reminder A', exact: true });
    const editB = cardB.getByRole('button', { name: 'Edit reminder: Original reminder B', exact: true });
    await editA.click();
    const editor = main.getByRole('form', { name: 'Edit reminder', exact: true });
    const titleField = editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true });
    await titleField.fill('Unsaved draft for A');

    await editB.click();
    assert.equal(await titleField.inputValue(), 'Unsaved draft for A', 'choosing record B cannot silently discard or substitute the active draft for A');
    const duringEdit = await plannerSnapshot(page);
    assert.equal(duringEdit.reminders.filter((record) => record.title === 'Unsaved draft for A').length, 0, 'switching record actions never silently persists A');
    assert.equal(duringEdit.reminders.filter((record) => record.title === 'Original reminder B').length, 1, 'switching record actions never overwrites B');

    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await editB.click();
    const editorB = main.getByRole('form', { name: 'Edit reminder', exact: true });
    assert.equal(await editorB.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).inputValue(), 'Original reminder B', 'after cancelling A, B opens with its own persisted text intact');
  });
});
