const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 }, clockTime, timezoneId } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US', ...(timezoneId === undefined ? {} : { timezoneId }) });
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
    if (clockTime !== undefined) await page.clock.install({ time: new Date(clockTime) });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function persistedReminder(page, title) {
  return page.evaluate((needle) => {
    const generation = localStorage.getItem('timetag-planner-active-generation');
    const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
    const snapshot = raw ? JSON.parse(raw) : null;
    return snapshot?.reminders?.find((record) => record.title === needle) ?? null;
  }, title);
}

async function openStandaloneEditor(page) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('heading', { name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = page.getByRole('main', { name: 'Reminders', exact: true }).getByRole('form', { name: 'New reminder', exact: true });
  await editor.waitFor();
  return editor;
}

async function completeEditor(editor, title, { taskTitle, timeZone = 'UTC' } = {}) {
  await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
  if (taskTitle !== undefined) {
    await editor.getByRole('combobox', { name: 'Link to a task (optional)', exact: true }).click();
    await editor.getByRole('option', { name: taskTitle, exact: true }).click();
  }
  await editor.getByLabel('Date', { exact: true }).fill('2035-01-02');
  await editor.getByLabel('Time', { exact: true }).fill('09:30');
  if (timeZone !== 'UTC') {
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'Custom time zone', exact: true }).click();
    await editor.getByRole('textbox', { name: 'Custom time zone', exact: true }).fill(timeZone);
  }
  await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
}

test('global reminder requires text, accepts an arbitrary valid IANA zone, and exposes durable card controls', async () => {
  await withPage(async (page) => {
    const editor = await openStandaloneEditor(page);
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const title = editor.getByLabel('What would you like to remember?', { exact: true });
    assert.equal(await title.getAttribute('aria-invalid'), 'true', 'the global editor rejects an untitled reminder before persisting it');

    await completeEditor(editor, 'Passport renewal', { timeZone: 'Pacific/Kiritimati' });
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Passport renewal', exact: true }) });
    await card.waitFor();
    assert.match(await card.textContent(), /Pacific\/Kiritimati/, 'the selected arbitrary IANA zone is rendered rather than replaced by the browser zone');
    await card.getByRole('switch', { name: 'Disable reminder: Passport renewal', exact: true }).click();
    await card.getByRole('switch', { name: 'Enable reminder: Passport renewal', exact: true }).waitFor();
    await card.getByRole('button', { name: 'Delete reminder: Passport renewal', exact: true }).click();
    await assert.doesNotReject(page.getByText('No reminders yet.', { exact: true }).waitFor(), 'explicit deletion removes the local card after cancellation');
  });
});

test('a task-originated reminder keeps its optional task link and mobile controls remain actionable', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    await title.fill('Prepare travel documents');
    await title.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const taskRow = page.getByText('Prepare travel documents', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    const launcher = taskRow.getByRole('button', { name: 'New reminder', exact: true });
    if (await launcher.count()) {
      await launcher.click();
    } else {
      await taskRow.getByRole('button', { name: 'Task options', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
      await sheet.getByRole('button', { name: 'New reminder', exact: true }).click();
      await sheet.waitFor({ state: 'hidden' });
    }
    const editor = taskRow.locator('xpath=following-sibling::*[1]').getByRole('form', { name: 'New reminder', exact: true });
    await editor.waitFor();
    await completeEditor(editor, 'Book embassy appointment');
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Book embassy appointment', exact: true }) });
    await card.waitFor();
    const rowText = await card.textContent();
    assert.match(rowText, /Book embassy appointment/, 'task flow keeps the reminder’s own title');
    assert.match(rowText, /·\s*Prepare travel documents/, 'the linked task follows the reminder metadata separator');
  }, { viewport: { width: 390, height: 740 } });
});

test('recurrence summary and expanded occurrences share one monthly short-month rule and time zone', async () => {
  await withPage(async (page) => {
    const editor = await openStandaloneEditor(page);
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill('Monthly short-month parity');
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-31');
    await editor.getByLabel('Time', { exact: true }).fill('09:30');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Monthly', exact: true }).click();

    const preview = editor.getByRole('region', { name: 'Upcoming reminders', exact: true });
    const summary = preview.locator('p');
    await summary.waitFor();
    await preview.getByText('Upcoming reminders', { exact: true }).click();
    const first = preview.locator('ol > li').first();
    await first.waitFor();
    const firstText = await first.textContent();
    assert.ok(firstText, 'the monthly recurrence exposes a first future occurrence');
    assert.match(firstText, /Mar/, 'the default skip policy omits February for a monthly 31st');
    assert.match(await summary.textContent(), /Monthly · UTC · Next:/, 'the compact summary states the same cadence and selected zone');
    assert.match(await summary.textContent(), /If this date is missing this month\s*[:—]\s*Skip this month/, 'the compact summary states the conditional monthly skip resolution');
    assert.equal((await summary.textContent()).includes(firstText), true, 'the compact summary repeats the first expanded occurrence instead of calculating another date');

    await editor.getByRole('combobox', { name: 'If this date is missing this month', exact: true }).click();
    await editor.getByRole('option', { name: 'Remind me on the last day of the month', exact: true }).click();
    await page.waitForFunction(() => /If this date is missing this month\s*[:—]\s*Remind me on the last day of the month/.test(document.querySelector('[aria-label="Upcoming reminders"] p')?.textContent ?? ''));
    assert.match(await summary.textContent(), /If this date is missing this month\s*[:—]\s*Remind me on the last day of the month/, 'the compact summary updates to the selected monthly fallback resolution');

    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'Custom time zone', exact: true }).click();
    await editor.getByRole('textbox', { name: 'Custom time zone', exact: true }).fill('Asia/Tashkent');
    await page.getByRole('heading', { name: 'New reminder', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Upcoming reminders"] p')?.textContent?.includes('Asia/Tashkent'));
    const zonedFirst = await preview.locator('ol > li').first().textContent();
    assert.equal((await summary.textContent()).includes(zonedFirst), true, 'changing the time zone updates the summary and expanded first occurrence together');
  }, { clockTime: '2035-02-01T12:00:00.000Z', timezoneId: 'UTC' });
});

test('yearly leap-day summaries state the selected missing-date resolution and omit it for last-day monthly recurrence', async () => {
  await withPage(async (page) => {
    const editor = await openStandaloneEditor(page);
    await editor.getByLabel('Date', { exact: true }).fill('2036-02-29');
    await editor.getByLabel('Time', { exact: true }).fill('10:15');
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Yearly', exact: true }).click();
    const summary = editor.getByRole('region', { name: 'Upcoming reminders', exact: true }).locator('p');
    await summary.waitFor();
    assert.match(await summary.textContent(), /Yearly · UTC · Next: Feb 29, 2036, 10:15 AM · If this date is missing this year — Skip this year/, 'the yearly leap-day summary states its UTC next occurrence and skip resolution');

    await editor.getByRole('combobox', { name: 'If this date is missing this year', exact: true }).click();
    await editor.getByRole('option', { name: 'Remind me on February 28', exact: true }).click();
    await page.waitForFunction(() => /If this date is missing this year — Remind me on February 28/.test(document.querySelector('[aria-label="Upcoming reminders"] p')?.textContent ?? ''));
    assert.match(await summary.textContent(), /Yearly · UTC · Next: Feb 29, 2036, 10:15 AM · If this date is missing this year — Remind me on February 28/, 'the fallback changes only the selected yearly resolution while the next leap-day occurrence remains stable');

    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'On the last day of every month', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="Upcoming reminders"] p')?.textContent?.includes('If this date is missing'));
    assert.doesNotMatch(await summary.textContent(), /If this date is missing/, 'last-day monthly recurrence has no inapplicable missing-date condition');
  }, { clockTime: '2035-02-01T12:00:00.000Z', timezoneId: 'UTC' });
});

test('a recurring reminder visibly fires once, snoozes one observed occurrence, then resumes its regular anchor', async () => {
  await withPage(async (page) => {
    const reminderTitle = 'Morning recurrence';
    const editor = await openStandaloneEditor(page);
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(reminderTitle);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:21');
    await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click();
    await editor.getByRole('option', { name: 'UTC', exact: true }).click();
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();

    const toast = page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${reminderTitle}` });
    await page.clock.fastForward(60_000);
    await toast.waitFor({ state: 'visible' });
    assert.equal(await toast.count(), 1, 'the scheduled occurrence presents exactly one local visual alert at its due instant');

    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: reminderTitle, exact: true }) });
    const snooze = card.getByRole('button', { name: `Snooze for 10 minutes: ${reminderTitle}`, exact: true });
    const snoozeClickedAt = await page.evaluate(() => Date.now());
    await snooze.click();
    const snoozed = await persistedReminder(page, reminderTitle);
    const snoozeDelay = Date.parse(snoozed.snoozedUntil) - snoozeClickedAt;
    assert.ok(snoozeDelay >= (10 * 60_000) && snoozeDelay <= (10 * 60_000) + 5_000, 'Snooze stores a ten-minute local deferral from the user action');
    assert.equal(snoozed.schedule.cadence, 'daily');
    assert.equal(snoozed.schedule.localDate, '2035-01-01', 'Snooze never moves the recurring wall-clock anchor');

    await page.clock.fastForward(snoozeDelay - 1_000);
    assert.equal(await toast.count(), 0, 'there is no early second alert before the deferred instant');
    await page.clock.fastForward(1_000);
    await toast.waitFor({ state: 'visible' });
    assert.equal(await toast.count(), 1, 'the snoozed occurrence produces exactly one second local alert at its deferred instant');
    await page.clock.fastForward(2_000);
    assert.equal(await toast.count(), 1, 'the same observed snooze occurrence cannot duplicate immediately after delivery');

    await page.clock.setSystemTime(new Date('2035-01-02T09:20:00.000Z'));
    await page.reload({ waitUntil: 'networkidle' });
    assert.match(await page.evaluate(() => new Date().toISOString()), /^2035-01-02T09:20:/, 'the isolated clock remains active across the recurrence reload');
    await page.clock.fastForward(60_000);
    assert.ok(await page.evaluate(() => Date.now()) >= Date.parse('2035-01-02T09:21:00.000Z'), 'the deterministic clock reaches the next regular occurrence boundary');
    await toast.waitFor({ state: 'visible' });
    assert.equal(await toast.count(), 1, 'the following regular daily occurrence remains eligible after a consumed snooze');
    const resumed = await persistedReminder(page, reminderTitle);
    assert.equal(resumed.schedule.localDate, '2035-01-01', 'regular recurrence retains its original persisted anchor after reload');
  }, { clockTime: '2035-01-01T09:20:00.000Z' });
});

test('a timely snooze at 09:02 wins over the cached stale 09:00 regular occurrence', async () => {
  await withPage(async (page) => {
    const title = 'Timely snooze over stale regular';
    const editor = await openStandaloneEditor(page);
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill(title);
    await editor.getByLabel('Date', { exact: true }).fill('2035-01-01');
    await editor.getByLabel('Time', { exact: true }).fill('09:00');
    await editor.getByRole('combobox', { name: 'Repeat', exact: true }).click();
    await editor.getByRole('option', { name: 'Daily', exact: true }).click();
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await assert.doesNotReject(page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).waitFor());

    await page.evaluate((reminderTitle) => {
      const raw = localStorage.getItem('timetag-tasks');
      const snapshot = JSON.parse(raw);
      const reminder = snapshot.reminders.find((record) => record.title === reminderTitle);
      reminder.snoozedUntil = '2035-01-01T09:02:00.000Z';
      reminder.snoozedForOccurrenceId = 'observed-09:00';
      reminder.lastFiredOccurrenceId = `reminder:${reminder.id}:2034-12-31T09:00:00.000Z`;
      reminder.lastFiredAt = '2034-12-31T09:00:00.000Z';
      localStorage.setItem('timetag-tasks', JSON.stringify(snapshot));
    }, title);
    await page.clock.setSystemTime(new Date('2035-01-01T08:59:00.000Z'));
    await page.reload({ waitUntil: 'networkidle' });
    const seeded = await persistedReminder(page, title);
    assert.equal(seeded.schedule.timeZone, 'UTC');
    assert.equal(seeded.schedule.nextOccurrenceAt, '2035-01-01T09:00:00.000Z', 'the cached regular occurrence is exactly the stale 09:00 UTC schedule');
    assert.match(seeded.lastFiredOccurrenceId, /^reminder:.*:2034-12-31T09:00:00\.000Z$/, 'the fixture carries a prior real receipt rather than an invented empty cursor');

    const toast = page.locator('.timetag-toast-card').filter({ hasText: `Reminder: ${title}` });
    // Keep the 09:00 regular occurrence cached from the 08:59 observation,
    // then cross it without replaying each intermediate delivery tick.
    await page.clock.setSystemTime(new Date('2035-01-01T09:02:00.000Z'));
    await page.clock.fastForward(1_000);
    await toast.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await toast.count(), 1, 'the 09:02 snooze delivers once at 09:02:01 instead of dropping behind the stale 09:00 cache');
    const previous = page.getByRole('button', { name: 'Previous notification', exact: true });
    const next = page.getByRole('button', { name: 'Next notification', exact: true });
    await assert.doesNotReject(previous.waitFor({ state: 'visible', timeout: 5_000 }));
    assert.equal(await previous.isDisabled(), false, 'the fresh snooze is the visible latest receipt, with the stale regular still retained behind it');
    assert.equal(await next.isDisabled(), true, 'no receipt is newer than the timely snooze');
    await previous.click();
    await assert.doesNotReject(page.locator('.timetag-toast-card').filter({ hasText: 'Missed 1 reminder' }).waitFor({ state: 'visible', timeout: 5_000 }));
    await next.click();
    await assert.doesNotReject(toast.waitFor({ state: 'visible', timeout: 5_000 }));
    assert.equal(await toast.count(), 1, 'paging back restores the fresh snooze receipt without removing it');
    const delivered = await persistedReminder(page, title);
    assert.equal(delivered.snoozeConsumedOccurrenceId, `reminder:${delivered.id}:2035-01-01T09:02:00.000Z`, 'delivery records the snooze occurrence rather than a stale regular receipt');
  }, { clockTime: '2035-01-01T08:00:00.000Z', timezoneId: 'UTC' });
});
