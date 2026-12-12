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
  const context = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const pageErrors = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  try {
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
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

async function persistedReminder(page, id) {
  return page.evaluate((reminderId) => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    return JSON.parse(raw)?.reminders?.find((record) => record.id === reminderId) ?? null;
  }, id);
}

async function persistedReminderByTitle(page, title) {
  return page.evaluate((needle) => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    return JSON.parse(raw)?.reminders?.find((record) => record.title === needle) ?? null;
  }, title);
}

async function createDailyReminder(page, title) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = page.getByRole('form', { name: 'New reminder', exact: true });
  await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
  await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
  await editor.getByLabel('Time', { exact: true }).fill('09:01');
  await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
  await editor.getByRole('option', { name: 'Daily', exact: true }).click();
  await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  await card.waitFor();
  return persistedReminderByTitle(page, title);
}

test('a fired reminder receipt survives one failed write and retry leaves Snooze actionable', async () => {
  await withPage(async (page) => {
    const title = 'Receipt through retry';
    const initial = await createDailyReminder(page, title);
    assert.ok(initial?.id, 'the valid future reminder is persisted before the induced write failure');

    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      let denyTaskWrites = true;
      Storage.prototype.setItem = function denyReminderReceipt(key, value) {
        if (denyTaskWrites && (key === 'timetag-tasks' || key.endsWith(':timetag-tasks'))) throw new Error('forced reminder receipt persistence failure');
        return original.call(this, key, value);
      };
      window.__timetagReminderReceiptRetryProbe = {
        allowTaskWrites() { denyTaskWrites = false; },
        restore() { Storage.prototype.setItem = original; },
      };
    });

    const persistence = page.locator('.timetag-persistence[role="status"]');
    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    const unsavedTask = page.getByRole('textbox', { name: 'Add task', exact: true });
    await unsavedTask.fill('Failure before reminder firing');
    await unsavedTask.press('Enter');
    await persistence.waitFor({ state: 'visible' });
    assert.match(await persistence.textContent(), /could not be saved|save/i, 'persistence is already unsaved before the reminder reaches its due time');
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.clock.fastForward(61_000);
    const toast = page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${title}` });
    await toast.waitFor({ state: 'visible' });
    assert.equal((await persistedReminder(page, initial.id)).lastFiredOccurrenceId, undefined, 'the denied write has not fabricated a durable receipt');

    await page.evaluate(() => window.__timetagReminderReceiptRetryProbe.allowTaskWrites());
    await persistence.getByRole('button', { name: 'Retry save', exact: true }).click();
    await persistence.waitFor({ state: 'hidden' });
    await page.waitForFunction(({ reminderId, expectedOccurrence }) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      const reminder = JSON.parse(raw)?.reminders?.find((record) => record.id === reminderId);
      return reminder?.lastFiredOccurrenceId === expectedOccurrence;
    }, { reminderId: initial.id, expectedOccurrence: `reminder:${initial.id}:2035-01-01T09:01:00.000Z` });
    const recovered = await persistedReminder(page, initial.id);
    assert.equal(recovered.lastFiredOccurrenceId, `reminder:${initial.id}:2035-01-01T09:01:00.000Z`, 'retry persists the receipt for the firing occurrence on the same reminder identity');
    await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
      .getByRole('button', { name: `Snooze for 10 minutes: ${title}`, exact: true }).waitFor({ state: 'visible' });
    await page.evaluate(() => window.__timetagReminderReceiptRetryProbe.restore());
  });
});

test('the actual title-only edit rebases over a delivered receipt without reviving its old cursor', async () => {
  await withPage(async (page) => {
    const originalTitle = 'Title rebase source';
    const editedTitle = 'Title rebase saved';
    const initial = await createDailyReminder(page, originalTitle);
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: originalTitle, exact: true }) });
    await card.getByRole('button', { name: `Edit reminder: ${originalTitle}`, exact: true }).click();
    const editor = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await editor.waitFor();

    await page.clock.fastForward(61_000);
    await page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${originalTitle}` }).waitFor({ state: 'visible' });
    await page.waitForFunction(({ reminderId, expectedOccurrence }) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      return JSON.parse(raw)?.reminders?.find((record) => record.id === reminderId)?.lastFiredOccurrenceId === expectedOccurrence;
    }, { reminderId: initial.id, expectedOccurrence: `reminder:${initial.id}:2035-01-01T09:01:00.000Z` });

    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(editedTitle);
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const saved = await persistedReminder(page, initial.id);
    assert.equal(saved.title, editedTitle, 'the real editor saves the user title change');
    assert.equal(saved.lastFiredOccurrenceId, `reminder:${initial.id}:2035-01-01T09:01:00.000Z`, 'the real editor rebase preserves the concurrently delivered receipt');
    assert.equal(saved.schedule.nextOccurrenceAt, '2035-01-02T09:01:00.000Z', 'the delivery-owned next occurrence remains advanced after the title-only save');
  });
});
