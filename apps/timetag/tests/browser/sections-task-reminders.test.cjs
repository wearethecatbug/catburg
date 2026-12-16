const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

const NOW = '2035-01-01T09:30:00.000Z';

function fixture(language) {
  const createdAt = '2034-12-31T00:00:00.000Z';
  const task = (id, title, workspace, status = 'active') => ({
    id, title, workspace, status, timerMode: 'duration', remainingSec: 900, originalDurationSec: 900,
    timerStatus: 'idle', timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt, updatedAt: createdAt,
  });
  const schedule = (nextOccurrenceAt, cadence = 'once') => ({
    cadence, localDate: nextOccurrenceAt.slice(0, 10), localTime: nextOccurrenceAt.slice(11, 16), timeZone: 'UTC', nextOccurrenceAt,
  });
  const reminder = (id, title, overrides = {}) => ({
    id, title, taskId: 'scheduled-task', enabled: true, kind: 'scheduled',
    schedule: schedule('2035-01-01T09:45:00.000Z'),
    remote: { state: 'active', scheduleId: `schedule-${id}`, version: 1, occurrenceId: `occurrence-${id}` },
    ...overrides,
  });
  localStorage.setItem('timetag-language', language);
  localStorage.setItem('timetag-tasks', JSON.stringify({
    formatVersion: 1,
    tasks: [
      task('scheduled-task', 'Schedule evidence task', 'home'),
      task('empty-task', 'No reminder task', 'home'),
      task('disabled-task', 'Disabled-only reminder task', 'home'),
      task('work-task', 'Work task', 'work'),
      task('completed-home', 'Completed home task', 'home', 'done'),
    ],
    reminders: [
      // The valid snooze must win over the later persisted recurring instant.
      reminder('snoozed', 'Snoozed first', {
        schedule: schedule('2035-01-01T09:45:00.000Z', 'daily'),
        snoozedUntil: '2035-01-01T09:35:00.000Z', lastFiredOccurrenceId: 'observed', snoozedForOccurrenceId: 'observed',
      }),
      reminder('once', 'One-off before recurrence', { schedule: schedule('2035-01-01T09:36:00.000Z') }),
      reminder('later', 'Later recurring', { schedule: schedule('2035-01-01T09:40:00.000Z', 'daily') }),
      { ...reminder('disabled', 'Disabled', { enabled: false }), taskId: 'disabled-task' },
      reminder('deleted', 'Deleted', { deleted: true }),
      reminder('cancelled', 'Cancelled', { remote: { state: 'cancelled', scheduleId: 'cancelled', version: 1 } }),
      reminder('failed', 'Failed', { remote: { state: 'failed', scheduleId: 'failed', version: 1 } }),
      reminder('pending-cancel', 'Cancellation pending', { remote: { state: 'pending', pendingOperation: 'cancel', scheduleId: 'pending', version: 1, idempotencyKey: 'pending-cancel-key', intentSequence: 1, issuedAt: '2035-01-01T09:00:00.000Z' } }),
      reminder('delivered-once', 'Delivered once', { remote: { state: 'already-delivered', scheduleId: 'delivered', version: 1, occurrenceId: 'delivered-occurrence' } }),
      reminder('past-once', 'Past once', { schedule: schedule('2035-01-01T09:00:00.000Z') }),
      { ...reminder('unrelated', 'Unrelated'), taskId: 'work-task' },
    ],
  }));
}

async function withPage(run, { language = 'en', viewport = { width: 1280, height: 800 } } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: language === 'ru' ? 'ru-RU' : 'en-US', timezoneId: 'Asia/Tashkent' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('favicon.ico')) consoleErrors.push(message.text()); });
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  try {
    await page.addInitScript(fixture, language);
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.clock.install({ time: new Date(NOW) });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function copy(language) {
  return language === 'ru'
    ? { nav: 'Разделы планировщика', tasks: 'Задачи', reminders: 'Напоминания', controls: 'Управление задачами', lists: 'Списки', home: 'Дом', completed: /^Выполненные/, inspect: 'Проверить напоминания для «Schedule evidence task»', panel: 'Напоминания для «Schedule evidence task»', next: 'Ближайшее:', noFuture: 'Нет предстоящих напоминаний', newReminder: 'Новое напоминание', edit: 'Изменить напоминание: Snoozed first', add: 'Добавить ещё напоминание', editDialog: 'Изменить напоминание' }
    : { nav: 'Planner sections', tasks: 'Tasks', reminders: 'Reminders', controls: 'Task controls', lists: 'Lists', home: 'Home', completed: /^Completed/, inspect: 'Inspect reminders for Schedule evidence task', panel: 'Reminders for Schedule evidence task', next: 'Next:', noFuture: 'No upcoming reminders', newReminder: 'New reminder', edit: 'Edit reminder: Snoozed first', add: 'Add another reminder', editDialog: 'Edit reminder' };
}

function row(page, title) {
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

function inlineEditorAfter(taskRow, name) {
  return taskRow.locator('xpath=following-sibling::*[1]').getByRole('form', { name, exact: true });
}

async function reminderDescription(button) {
  return button.evaluate((element) => {
    const id = element.getAttribute('aria-describedby');
    return id ? document.getElementById(id)?.textContent ?? '' : '';
  });
}

test('localized peer sections preserve the selected list and status while task-only controls disappear on Reminders', async () => {
  for (const [language, viewport] of [['en', { width: 1280, height: 800 }], ['ru', { width: 320, height: 740 }]]) {
    await withPage(async (page) => {
      const text = copy(language);
      const navigation = page.getByRole('navigation', { name: text.nav, exact: true });
      const tasks = navigation.getByRole('button', { name: text.tasks, exact: true });
      const reminders = navigation.getByRole('button', { name: text.reminders, exact: true });
      await navigation.waitFor();
      assert.equal(await tasks.getAttribute('aria-current'), 'page', 'Tasks begins as the current peer section');
      assert.equal(await reminders.getAttribute('aria-current'), null, 'the inactive peer has no false current-page claim');

      const tablist = page.getByRole('tablist', { name: text.lists, exact: true });
      await tablist.getByRole('tab', { name: text.home, exact: true }).click();
      await page.getByRole('button', { name: text.completed }).click();
      assert.equal(await tablist.getByRole('tab', { name: text.home, exact: true }).getAttribute('aria-selected'), 'true');

      await reminders.focus();
      await reminders.press('Enter');
      await page.getByRole('main', { name: text.reminders, exact: true }).waitFor();
      assert.equal(await reminders.getAttribute('aria-current'), 'page', 'keyboard navigation identifies Reminders as current');
      assert.equal(await tasks.getAttribute('aria-current'), null);
      assert.equal(await page.getByLabel(text.controls, { exact: true }).count(), 0, 'Reminders omits task-only list and status controls');
      assert.equal(await page.getByRole('tablist', { name: text.lists, exact: true }).count(), 0, 'workspace controls do not leak into Reminders');

      await tasks.click();
      await page.getByRole('main').getByLabel(language === 'ru' ? 'Найденные задачи' : 'Matching tasks', { exact: true }).waitFor();
      assert.equal(await tablist.getByRole('tab', { name: text.home, exact: true }).getAttribute('aria-selected'), 'true', 'returning retains the selected workspace');
      assert.equal(await page.getByRole('button', { name: text.completed }).getAttribute('aria-pressed'), 'true', 'returning retains the selected status');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'peer navigation does not create horizontal overflow');
    }, { language, viewport });
  }
});

test('task reminder bell distinguishes no record from linked schedules and selects only the earliest real delivery', async () => {
  for (const [language, viewport] of [['en', { width: 1280, height: 800 }], ['ru', { width: 611, height: 740 }]]) {
    await withPage(async (page) => {
      const text = copy(language);
      const scheduledRow = row(page, 'Schedule evidence task');
      const emptyRow = row(page, 'No reminder task');
      const inspect = scheduledRow.getByRole('button', { name: text.inspect, exact: true });
      const emptyBell = emptyRow.getByRole('button', { name: text.newReminder, exact: true });
      await inspect.waitFor();
      await emptyBell.waitFor();

      const expectedTime = await page.evaluate(() => new Intl.DateTimeFormat(document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date('2035-01-01T09:35:00.000Z')));
      await page.waitForFunction(({ name, expected }) => {
        const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
        const description = button?.getAttribute('aria-describedby');
        return description !== null && description !== undefined && document.getElementById(description)?.textContent?.includes(expected);
      }, { name: text.inspect, expected: expectedTime });
      assert.match(await reminderDescription(inspect), new RegExp(expectedTime.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the valid snooze, not the later recurring schedule, is the visible nearest delivery');
      assert.match(await reminderDescription(inspect), /UTC/, 'the row keeps the source record time zone visible without hover');
      assert.equal(await scheduledRow.getByText(text.noFuture, { exact: true }).count(), 0, 'terminal and disabled records cannot overwrite the real future summary');

      // Leave the task list open and cross the actual snoozed occurrence. The
      // received snooze cannot remain upcoming: a real once schedule at 09:36
      // takes over, then expires, leaving the recurring schedule at 09:40.
      await page.clock.fastForward(5 * 60_000);
      const onceSuccessor = await page.evaluate(() => new Intl.DateTimeFormat(document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date('2035-01-01T09:36:00.000Z')));
      await page.waitForFunction(({ name, expected }) => {
        const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
        const description = button?.getAttribute('aria-describedby');
        return Boolean(description && document.getElementById(description)?.textContent?.includes(expected));
      }, { name: text.inspect, expected: onceSuccessor });
      await page.clock.fastForward(60_000);
      const dailyToday = await page.evaluate(() => new Intl.DateTimeFormat(document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date('2035-01-01T09:40:00.000Z')));
      await page.waitForFunction(({ name, expected }) => {
        const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
        const description = button?.getAttribute('aria-describedby');
        return Boolean(description && document.getElementById(description)?.textContent?.includes(expected));
      }, { name: text.inspect, expected: dailyToday });
      await page.clock.fastForward((4 * 60_000) + 1_000);
      const snoozeDailyToday = await page.evaluate(() => new Intl.DateTimeFormat(document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date('2035-01-01T09:45:00.000Z')));
      await page.waitForFunction(({ name, expected }) => {
        const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
        const description = button?.getAttribute('aria-describedby');
        return Boolean(description && document.getElementById(description)?.textContent?.includes(expected));
      }, { name: text.inspect, expected: snoozeDailyToday });
      await page.clock.fastForward((5 * 60_000) - 1_000);
      const dailyTomorrow = await page.evaluate(() => new Intl.DateTimeFormat(document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date('2035-01-02T09:40:00.000Z')));
      await page.waitForFunction(({ name, expected }) => {
        const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
        const description = button?.getAttribute('aria-describedby');
        return Boolean(description && document.getElementById(description)?.textContent?.includes(expected));
      }, { name: text.inspect, expected: dailyTomorrow });
      assert.equal(await page.getByRole('dialog').count(), 0, 'delivery advancement does not require opening a reminder editor');

      await inspect.focus();
      await inspect.press('Enter');
      const panel = scheduledRow.getByRole('group', { name: text.panel, exact: true });
      await panel.waitFor();
      assert.equal(await inspect.getAttribute('aria-expanded'), 'true');
      assert.equal(await panel.getByRole('listitem').count(), 8, 'the inspector names every retained linked record, including records without a future delivery');
      assert.equal(await panel.getByText('Deleted', { exact: true }).count(), 0, 'a deleted tombstone is not shown as a linked reminder');
      assert.match(await panel.textContent(), new RegExp(text.noFuture.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'ineligible records are explicitly not described as upcoming');
      await panel.getByRole('button', { name: text.edit, exact: true }).click();
      const editor = inlineEditorAfter(scheduledRow, text.editDialog);
      await editor.waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction((element) => document.activeElement === element, await inspect.elementHandle());
      assert.equal(await inspect.evaluate((element) => document.activeElement === element), true, 'closing edit restores focus to the originating existing-reminder bell');

      await inspect.click();
      const lastEdit = panel.getByRole('button', { name: language === 'ru' ? 'Изменить напоминание: Later recurring' : 'Edit reminder: Later recurring', exact: true });
      await lastEdit.scrollIntoViewIfNeeded();
      assert.equal(await lastEdit.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const target = document.elementFromPoint(box.left + (box.width / 2), box.top + (box.height / 2));
        return target === element || element.contains(target);
      }), true, 'the last eligible record edit remains visible and hit-testable in the inline inspector');
      await lastEdit.click();
      await editor.waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction((element) => document.activeElement === element, await inspect.elementHandle());
      await inspect.click();
      await panel.getByRole('button', { name: text.add, exact: true }).click();
      await inlineEditorAfter(scheduledRow, language === 'ru' ? 'Новое напоминание' : 'New reminder').waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction((element) => document.activeElement === element, await inspect.elementHandle());
      assert.equal(await inspect.evaluate((element) => document.activeElement === element), true, 'closing add restores focus to the existing-reminder bell');

      await emptyBell.focus();
      await emptyBell.press('Enter');
      await inlineEditorAfter(emptyRow, language === 'ru' ? 'Новое напоминание' : 'New reminder').waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction((element) => document.activeElement === element, await emptyBell.elementHandle());
      assert.equal(await emptyBell.evaluate((element) => document.activeElement === element), true, 'the no-record bell remains keyboard-operable and owns create focus restoration');
      const disabledRow = row(page, 'Disabled-only reminder task');
      await disabledRow.getByRole('button', { name: language === 'ru' ? 'Проверить напоминания для «Disabled-only reminder task»' : 'Inspect reminders for Disabled-only reminder task', exact: true }).click();
      const disabledPanel = disabledRow.getByRole('group', { name: language === 'ru' ? 'Напоминания для «Disabled-only reminder task»' : 'Reminders for Disabled-only reminder task', exact: true });
      await disabledPanel.waitFor();
      assert.match(await disabledRow.textContent(), new RegExp(text.noFuture.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'a disabled-only linked record has visible state but never claims a future delivery');
      const disabledEdit = disabledPanel.getByRole('button', { name: language === 'ru' ? 'Изменить напоминание: Disabled' : 'Edit reminder: Disabled', exact: true });
      await disabledEdit.click();
      await inlineEditorAfter(disabledRow, text.editDialog).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'task-row reminder controls preserve compact reflow');
    }, { language, viewport });
  }
});

test('the 320px task-actions sheet preserves each reminder entry point and returns focus to its ellipsis', async () => {
  await withPage(async (page) => {
    const text = copy('ru');
    const scheduledRow = row(page, 'Schedule evidence task');
    const emptyRow = row(page, 'No reminder task');
    const scheduledOptions = scheduledRow.getByRole('button', { name: 'Действия с задачей', exact: true });
    await scheduledOptions.click();
    const sheet = page.getByRole('dialog', { name: 'Действия с задачей', exact: true });
    await sheet.waitFor();
    const inspect = sheet.getByRole('button', { name: text.inspect, exact: true });
    assert.match(await reminderDescription(inspect), /UTC/, 'the sheet keeps the linked-reminder summary available to assistive technology');
    await inspect.click();
    const panel = scheduledRow.getByRole('group', { name: text.panel, exact: true });
    await panel.waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction((element) => document.activeElement === element, await scheduledOptions.elementHandle());
    assert.equal(await scheduledOptions.evaluate((element) => document.activeElement === element), true, 'closing a linked reminder panel restores the visible ellipsis');

    const emptyOptions = emptyRow.getByRole('button', { name: 'Действия с задачей', exact: true });
    await emptyOptions.click();
    const emptySheet = page.getByRole('dialog', { name: 'Действия с задачей', exact: true });
    await emptySheet.getByRole('button', { name: text.newReminder, exact: true }).click();
    await inlineEditorAfter(emptyRow, 'Новое напоминание').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction((element) => document.activeElement === element, await emptyOptions.elementHandle());
    assert.equal(await emptyOptions.evaluate((element) => document.activeElement === element), true, 'closing the mobile reminder editor restores the visible ellipsis');
  }, { language: 'ru', viewport: { width: 320, height: 740 } });
});
