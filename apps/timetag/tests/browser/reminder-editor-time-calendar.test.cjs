const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated loopback TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name a disposable loopback server and cannot target :3003.');
}

// Keep the browser zone aligned with the SSR process zone.  The instant below is
// 23:53 in Asia/Tashkent, so the intended default crosses local midnight.
const NOW = '2035-01-01T18:53:00.000Z';

async function withPage(run, { viewport = { width: 1280, height: 800 }, clockTime = NOW, initScript, initScriptArg, language = 'en' } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: language === 'ru' ? 'ru-RU' : 'en-US', timezoneId: 'Asia/Tashkent' });
  const page = await context.newPage();
  const pageErrors = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  try {
    if (language === 'ru') await page.addInitScript(() => localStorage.setItem('timetag-language', 'ru'));
    if (initScript) await page.addInitScript(initScript, initScriptArg);
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.clock.install({ time: new Date(clockTime) });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openNewReminder(page) {
  await page.getByRole('button', { name: 'Reminders', exact: true }).click();
  await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reminder', exact: true }).click();
  const editor = page.getByRole('form', { name: 'New reminder', exact: true });
  await editor.waitFor();
  return editor;
}

test('a new reminder starts at the nearest useful future five-minute time and accepts compact typing', async () => {
  await withPage(async (page) => {
    const editor = await openNewReminder(page);
    const date = editor.getByLabel('Date', { exact: true });
    const time = editor.getByLabel('Time', { exact: true });

    assert.equal(await date.inputValue(), '2035-01-02', 'a default that crosses midnight advances the local calendar date');
    assert.equal(await time.inputValue(), '00:10', 'a new reminder defaults to at least fifteen minutes ahead, rounded to five minutes');

    await time.fill('930');
    await time.blur();
    assert.equal(await time.inputValue(), '09:30', 'three compact digits normalize as H:MM after leaving the field');
    await time.fill('0930');
    await time.blur();
    assert.equal(await time.inputValue(), '09:30', 'four compact digits normalize as HH:MM after leaving the field');
  });
});

test('an invalid compact reminder time is rejected without silently changing the draft', async () => {
  await withPage(async (page) => {
    const editor = await openNewReminder(page);
    const time = editor.getByLabel('Time', { exact: true });
    await editor.getByLabel('What would you like to remember?', { exact: true }).fill('Check invalid time');
    await time.fill('2460');
    await editor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    const error = editor.getByRole('alert');
    await error.waitFor();
    assert.equal(await time.inputValue(), '2460', 'an invalid value remains visible so it can be corrected instead of being silently coerced');
    assert.equal(await time.getAttribute('aria-invalid'), 'true', 'invalid time is announced on its own field');
    const describedBy = await time.getAttribute('aria-describedby');
    assert.ok(describedBy, 'the invalid Time field describes its visible error');
    const describedError = await page.evaluate((id) => {
      const element = document.getElementById(id);
      return element ? { role: element.getAttribute('role'), text: element.textContent?.trim() } : null;
    }, describedBy);
    assert.deepEqual(describedError, { role: 'alert', text: await error.textContent() }, 'Time aria-describedby resolves to the displayed invalid-time error');
  });
});

function seedLaterFoldReminder() {
  localStorage.setItem('timetag-tasks', JSON.stringify({
    formatVersion: 1,
    tasks: [],
    reminders: [{
      id: 'later-fold', title: 'Later fold reminder', enabled: true, kind: 'scheduled',
      schedule: { cadence: 'weekly', localDate: '2027-11-07', localTime: '01:30', timeZone: 'America/New_York', nextOccurrenceAt: '2027-11-07T06:30:00.000Z' },
      remote: { state: 'active', scheduleId: 'later-fold-server', version: 2, occurrenceId: 'later-fold-occurrence' },
    }],
  }));
}

test('editing a saved later fall-back reminder preserves its exact local date and time', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    const item = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Later fold reminder', exact: true }) });
    await item.getByRole('button', { name: 'Edit reminder: Later fold reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await editor.waitFor();
    assert.equal(await editor.getByLabel('Date', { exact: true }).inputValue(), '2027-11-07');
    assert.equal(await editor.getByLabel('Time', { exact: true }).inputValue(), '01:30');
    assert.match(await editor.getByRole('combobox', { name: 'Time zone', exact: true }).textContent(), /America\/New_York/, 'opening an editor never replaces the record’s selected IANA zone');
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Reminders', exact: true }).click();
    await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
    const reloadedItem = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Later fold reminder', exact: true }) });
    await reloadedItem.getByRole('button', { name: 'Edit reminder: Later fold reminder', exact: true }).click();
    const reloadedEditor = page.getByRole('form', { name: 'Edit reminder', exact: true });
    await reloadedEditor.waitFor();
    assert.equal(await reloadedEditor.getByLabel('Date', { exact: true }).inputValue(), '2027-11-07', 'a reload preserves an exact persisted date');
    assert.equal(await reloadedEditor.getByLabel('Time', { exact: true }).inputValue(), '01:30', 'a reload preserves the later fall-back wall time rather than recalculating defaults');
  }, { clockTime: '2027-11-07T06:00:00.000Z', initScript: seedLaterFoldReminder });
});

test('the reminder calendar changes only the date and keeps the time editor authoritative', async () => {
  await withPage(async (page) => {
    const editor = await openNewReminder(page);
    const date = editor.getByLabel('Date', { exact: true });
    const time = editor.getByLabel('Time', { exact: true });
    await time.fill('09:30');
    await time.blur();

    const trigger = editor.getByRole('button', { name: 'Choose date', exact: true });
    await trigger.click();
    const picker = page.getByRole('dialog', { name: 'Choose date', exact: true });
    await picker.waitFor();
    assert.equal(await picker.getByRole('grid').count(), 1, 'the date picker exposes one compact calendar grid');
    assert.equal(await picker.getByLabel('Hour', { exact: true }).count(), 0, 'the reminder calendar does not duplicate the Time field with an hour input');
    assert.equal(await picker.getByLabel('Minute', { exact: true }).count(), 0, 'the reminder calendar does not duplicate the Time field with a minute input');
    assert.equal(await picker.getByRole('textbox', { name: /date and time/i }).count(), 0, 'the reminder calendar has no raw ISO date-time field');

    await picker.getByRole('gridcell', { name: '3', exact: true }).click();
    await picker.getByRole('button', { name: 'Apply', exact: true }).click();
    assert.equal(await date.inputValue(), '2035-01-03', 'applying a calendar selection writes only the selected calendar day');
    assert.equal(await time.inputValue(), '09:30', 'the direct Time field is retained after choosing a new date');

    await trigger.click();
    await picker.waitFor();
    await picker.getByRole('gridcell', { name: '4', exact: true }).click();
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await date.inputValue(), '2035-01-03', 'cancelling a calendar draft leaves the form date unchanged');
    assert.equal(await time.inputValue(), '09:30', 'cancelling a calendar draft also leaves its independent time intact');
  });
});

test('Russian reminder dates accept DD.MM.YYYY, keep that format through the calendar, and reject impossible dates', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Напоминания', exact: true }).click();
    await page.getByRole('main', { name: 'Напоминания', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Новое напоминание', exact: true }).click();
    const editor = page.getByRole('form', { name: 'Новое напоминание', exact: true });
    const date = editor.getByLabel('Дата', { exact: true });
    const time = editor.getByLabel('Время', { exact: true });
    await editor.getByLabel('О чём напомнить?', { exact: true }).fill('Проверить формат даты');
    await time.fill('09:30');

    await date.fill('31.11.2026');
    await editor.getByRole('button', { name: 'Сохранить напоминание', exact: true }).click();
    const error = editor.getByRole('alert');
    await error.waitFor();
    assert.equal(await date.inputValue(), '31.11.2026', 'an impossible Russian calendar date remains available for correction');
    assert.equal(await date.getAttribute('aria-invalid'), 'true', 'the Date field owns the visible invalid-date error');

    await date.fill('31.12.2026');
    await editor.getByRole('button', { name: 'Выберите дату', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Выберите дату', exact: true });
    await picker.getByRole('gridcell', { name: '30', exact: true }).click();
    await picker.getByRole('button', { name: 'Применить', exact: true }).click();
    assert.equal(await date.inputValue(), '30.12.2026', 'calendar Apply keeps the Russian date-field format');
    assert.equal(await time.inputValue(), '09:30', 'calendar Apply does not change the direct time entry');

    await date.fill('31.12.2026');
    await editor.getByRole('button', { name: 'Сохранить напоминание', exact: true }).click();
    await page.getByRole('heading', { name: 'Проверить формат даты', exact: true }).waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Напоминания', exact: true }).click();
    const item = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Проверить формат даты', exact: true }) });
    await item.getByRole('button', { name: 'Изменить напоминание: Проверить формат даты', exact: true }).click();
    const reopened = page.getByRole('form', { name: 'Изменить напоминание', exact: true });
    assert.equal(await reopened.getByLabel('Дата', { exact: true }).inputValue(), '31.12.2026', 'saved records reopen in the manual Russian date format');
  }, { language: 'ru', clockTime: '2026-12-11T07:00:00.000Z' });
});

test('a peer language change converts an unfinished Russian date while preserving the reminder draft', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ru-RU', timezoneId: 'Asia/Tashkent' });
  const first = await context.newPage();
  const second = await context.newPage();
  const errors = [];
  const responses = [];
  for (const page of [first, second]) {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (response.status() >= 400 && url.pathname !== '/favicon.ico') responses.push(response.status() + ' ' + url.pathname);
    });
  }
  try {
    await context.addInitScript(() => localStorage.setItem('timetag-language', 'ru'));
    await context.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await first.clock.install({ time: new Date('2026-12-11T07:00:00.000Z') });
    await second.clock.install({ time: new Date('2026-12-11T07:00:00.000Z') });
    await first.goto(baseUrl, { waitUntil: 'networkidle' });
    await second.goto(baseUrl, { waitUntil: 'networkidle' });

    await first.getByRole('button', { name: 'Напоминания', exact: true }).click();
    await first.getByRole('button', { name: 'Новое напоминание', exact: true }).click();
    const russianEditor = first.getByRole('form', { name: 'Новое напоминание', exact: true });
    const russianDate = russianEditor.getByLabel('Дата', { exact: true });
    await russianEditor.getByLabel('О чём напомнить?', { exact: true }).fill('Сменить язык без потери даты');
    await russianEditor.getByLabel('Время', { exact: true }).fill('09:30');
    const recurrence = russianEditor.getByRole('combobox', { name: 'Повтор', exact: true });
    await recurrence.click();
    await first.getByRole('option', { name: 'Каждый день', exact: true }).click();
    await first.waitForFunction((element) => document.activeElement === element, await recurrence.elementHandle());
    await russianDate.fill('31.12.2026');
    assert.equal(await russianDate.evaluate((element) => document.activeElement === element), true, 'the unfinished Russian date remains focused before the peer language change');

    const peerLanguage = second.getByRole('combobox', { name: 'Язык интерфейса', exact: true });
    await peerLanguage.click();
    await second.getByRole('option', { name: 'Английский', exact: true }).click();
    await first.waitForFunction(() => document.documentElement.lang === 'en');

    const englishEditor = first.getByRole('form', { name: 'New reminder', exact: true });
    const englishDate = englishEditor.getByLabel('Date', { exact: true });
    assert.equal(await englishDate.inputValue(), '2026-12-31', 'an unfinished valid Russian date converts to the English ISO presentation');
    assert.equal(await englishDate.evaluate((element) => document.activeElement === element), true, 'the date field stays focused across the peer language update');
    assert.equal(await englishEditor.getByLabel('What would you like to remember?', { exact: true }).inputValue(), 'Сменить язык без потери даты');
    assert.equal(await englishEditor.getByLabel('Time', { exact: true }).inputValue(), '09:30');
    assert.equal(await englishEditor.locator('ol li').count(), 3, 'the recurrence preview survives the presentation-only locale change');

    await englishEditor.getByRole('button', { name: 'Save reminder', exact: true }).click();
    await first.getByRole('heading', { name: 'Сменить язык без потери даты', exact: true }).waitFor();
    assert.deepEqual(errors, [], 'unexpected page errors: ' + errors.join('\\n'));
    assert.deepEqual(responses, [], 'unexpected HTTP responses: ' + responses.join('\\n'));
  } finally {
    await context.close();
    await browser.close();
  }
});

test('the compact calendar remains fully reachable on a narrow, short reminder editor', async () => {
  await withPage(async (page) => {
    const editor = await openNewReminder(page);
    await editor.getByRole('button', { name: 'Choose date', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose date', exact: true });
    await picker.waitFor();
    await picker.getByRole('button', { name: 'Apply', exact: true }).scrollIntoViewIfNeeded();
    const geometry = await picker.evaluate((element) => {
      const apply = [...element.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Apply');
      const panel = element.getBoundingClientRect();
      const grid = element.querySelector('[role="grid"]')?.getBoundingClientRect();
      const month = element.querySelector('header h2')?.getBoundingClientRect();
      const applyBox = apply?.getBoundingClientRect();
      const cells = [...element.querySelectorAll('[role="gridcell"]')]
        .filter((cell) => cell.getAttribute('aria-disabled') !== 'true')
        .map((cell) => ({ label: cell.textContent?.trim(), ...cell.getBoundingClientRect().toJSON() }));
      const scrollParent = (() => {
        for (let node = element.parentElement; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (/(auto|scroll)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) return node;
        }
        return document.scrollingElement;
      })();
      return {
        panel: panel.toJSON(), grid: grid?.toJSON(), month: month?.toJSON(), apply: applyBox?.toJSON(), cells,
        scroll: scrollParent ? scrollParent.getBoundingClientRect().toJSON() : null,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.equal(geometry.overflow, false, 'the narrow editor and calendar do not cause horizontal page scrolling');
    assert.ok(geometry.grid && geometry.month && geometry.apply && geometry.scroll, 'month, calendar, footer, and their scroll container all render');
    assert.ok(geometry.apply.width >= 44 && geometry.apply.height >= 44, 'the Apply control remains a reachable touch target');
    assert.ok(geometry.month.top >= geometry.panel.top && geometry.month.bottom <= geometry.panel.bottom, 'the month heading remains inside the compact picker');
    assert.ok(geometry.apply.top >= geometry.panel.top && geometry.apply.bottom <= geometry.panel.bottom, 'the footer remains inside the compact picker');
    assert.ok(geometry.cells.length >= 28, 'the current month exposes its real day targets');
    for (const cell of geometry.cells) {
      assert.ok(cell.width >= 28 && cell.height >= 28, `day ${cell.label} remains a usable target`);
      assert.ok(cell.left >= geometry.grid.left && cell.right <= geometry.grid.right && cell.top >= geometry.grid.top && cell.bottom <= geometry.grid.bottom, `day ${cell.label} stays inside the calendar grid`);
      assert.ok(cell.left >= geometry.panel.left && cell.right <= geometry.panel.right && cell.top >= geometry.panel.top && cell.bottom <= geometry.panel.bottom, `day ${cell.label} stays inside the picker`);
      assert.ok(cell.left >= geometry.scroll.left && cell.right <= geometry.scroll.right && cell.top >= geometry.scroll.top && cell.bottom <= geometry.scroll.bottom, `day ${cell.label} stays inside its scroll container`);
    }
    for (let index = 0; index < geometry.cells.length; index += 1) {
      for (let other = index + 1; other < geometry.cells.length; other += 1) {
        const left = geometry.cells[index];
        const right = geometry.cells[other];
        const overlaps = left.left < right.right && right.left < left.right && left.top < right.bottom && right.top < left.bottom;
        assert.equal(overlaps, false, `calendar day targets ${left.label} and ${right.label} do not overlap`);
      }
    }
  }, { viewport: { width: 320, height: 520 } });
});
