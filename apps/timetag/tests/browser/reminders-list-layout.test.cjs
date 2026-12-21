const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/')
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');

const INITIAL_CLOCK = '2035-01-01T09:30:00.000Z';
const JUST_BEFORE_RECORD_ZONE_MIDNIGHT = '2035-01-01T09:59:59.000Z';

function seedRemindersFixture(language) {
  // This runs before every document script.  The product therefore only ever
  // observes the disposable fixture, never a user's existing local planner.
  const createdAt = '2034-12-31T00:00:00.000Z';
  localStorage.setItem('timetag-language', language);
  localStorage.setItem('timetag-tasks', JSON.stringify({
    formatVersion: 1,
    tasks: [{
      id: 'linked-task',
      title: language === 'ru' ? 'Связанная задача с намеренно длинным названием для узкого экрана' : 'Linked task with an intentionally long title for narrow screens',
      workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 900, originalDurationSec: 900,
      timerStatus: 'idle', timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
      reminders: [], createdAt, updatedAt: createdAt,
    }],
    reminders: [
      {
        id: 'standalone-reminder', title: language === 'ru' ? 'Продлить паспорт' : 'Renew passport', enabled: true, kind: 'scheduled',
        schedule: { cadence: 'daily', localDate: '2035-01-02', localTime: '00:30', timeZone: 'Pacific/Kiritimati', nextOccurrenceAt: '2035-01-01T10:30:00.000Z' },
        remote: { state: 'active', scheduleId: 'standalone-schedule', version: 1, occurrenceId: 'standalone-occurrence' },
      },
      {
        id: 'linked-reminder', title: language === 'ru' ? 'Позвонить по связанной задаче' : 'Call about linked task', taskId: 'linked-task', enabled: false, kind: 'scheduled',
        schedule: { cadence: 'weekly', localDate: '2035-01-02', localTime: '00:30', timeZone: 'Pacific/Kiritimati', nextOccurrenceAt: '2035-01-01T10:30:00.000Z' },
        remote: { state: 'failed', scheduleId: 'linked-schedule', version: 1, occurrenceId: 'linked-occurrence' },
      },
    ],
  }));
}

async function withFixture(run, { language = 'en', viewport = { width: 1280, height: 800 }, clockTime = INITIAL_CLOCK } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  // This browser calendar deliberately differs from Pacific/Kiritimati while
  // matching the isolated server's zone, so its SSR shell can hydrate cleanly.
  const context = await browser.newContext({ viewport, locale: language === 'ru' ? 'ru-RU' : 'en-US', timezoneId: 'Asia/Tashkent' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon.ico')) consoleErrors.push(message.text());
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  try {
    await page.addInitScript(seedRemindersFixture, language);
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    // Freeze the target instant before loading React.  Otherwise the mocked
    // clock continues through navigation and a pre-midnight assertion can
    // accidentally run after the record-zone boundary.
    await page.clock.install({ time: new Date(Date.parse(clockTime) - (5 * 60_000)) });
    await page.clock.pauseAt(new Date(clockTime));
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

function names(language) {
  return language === 'ru'
    ? { reminders: 'Напоминания', back: 'К задачам', newReminder: 'Новое напоминание', saveReminder: 'Сохранить напоминание', standalone: 'Продлить паспорт', linked: 'Позвонить по связанной задаче', on: 'Вкл.', off: 'Выкл.', daily: 'Каждый день', weekly: 'Каждую неделю', deliveryHint: /Напоминания доставляются, пока эта вкладка открыта\./i }
    : { reminders: 'Reminders', back: 'Back to tasks', newReminder: 'New reminder', saveReminder: 'Save reminder', standalone: 'Renew passport', linked: 'Call about linked task', on: 'On', off: 'Off', daily: 'Daily', weekly: 'Weekly', taskResults: 'Matching tasks', deliveryHint: /tab is open/i };
}

async function openFromPlannerKeyboard(page, copy) {
  const opener = page.getByRole('button', { name: copy.reminders, exact: true });
  await opener.focus();
  await opener.press('Enter');
  const heading = page.getByRole('heading', { name: copy.reminders, exact: true });
  await heading.waitFor();
  assert.equal(await page.getByRole('button', { name: copy.back, exact: true }).count(), 0, 'header navigation does not duplicate a Back to tasks action on Reminders');
  return opener;
}

async function assertRecordZoneLabel(page, title, expectedDayOffset) {
  const row = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const expected = await page.evaluate((offset) => {
    const locale = document.documentElement.lang === 'ru' ? 'ru-RU' : 'en-US';
    const now = new Date();
    return {
      label: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(offset, 'day'),
      instant: now.toISOString(),
      browserZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      browserDate: new Intl.DateTimeFormat('en-CA', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(now),
      recordDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati', dateStyle: 'short', timeStyle: 'medium' }).format(now),
    };
  }, expectedDayOffset);
  assert.match((await row.textContent()).toLocaleLowerCase(), new RegExp(expected.label.toLocaleLowerCase()), `relative day comes from the reminder IANA zone, not the browser calendar (instant=${expected.instant}; browser=${expected.browserZone} ${expected.browserDate}; record=${expected.recordDate})`);
  assert.match(await row.textContent(), /Pacific\/Kiritimati/, 'the stored IANA zone remains visible beside the reminder time');
  return row;
}

function visibleBorder(width, color) {
  if (Number.parseFloat(width) === 0 || color === 'transparent') return false;
  const alpha = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(color)?.[1];
  return alpha === undefined || Number(alpha) > 0;
}

async function assertCompactReminderRail(page, copy) {
  const screen = page.getByRole('main', { name: copy.reminders });
  const hint = screen.getByText(copy.deliveryHint);
  await hint.waitFor();
  const layout = await screen.evaluate((main) => {
    const opaqueBackground = (start) => {
      for (let element = start; element instanceof HTMLElement; element = element.parentElement) {
        const color = getComputedStyle(element).backgroundColor;
        if (color !== 'transparent' && !/^rgba\([^,]+,[^,]+,[^,]+,\s*0\)$/.test(color)) return color;
      }
      return getComputedStyle(document.documentElement).backgroundColor;
    };
    let scroller = main.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if (/(auto|scroll)/.test(style.overflowY)) break;
      scroller = scroller.parentElement;
    }
    const root = scroller ?? document.scrollingElement;
    if (!(root instanceof HTMLElement)) throw new Error('No visible reminder scrolling ancestor.');
    const rootBox = root.getBoundingClientRect();
    const rows = [...main.querySelectorAll('li')].map((row) => {
      const box = row.getBoundingClientRect();
      return { left: box.left, right: window.innerWidth - box.right };
    });
    return {
      rootBottomGap: window.innerHeight - rootBox.bottom,
      rows,
      surface: opaqueBackground(main),
      outerCanvas: opaqueBackground(root),
    };
  });
  assert.ok(Math.abs(layout.rootBottomGap) <= 4, 'without a toast, the reminder scroll area reaches the viewport instead of reserving a permanent bottom rail');
  assert.equal(layout.surface, layout.outerCanvas, 'the normal-theme reminder surface and outer canvas stay continuous');
  assert.ok(layout.rows.every((row) => row.left >= 16 && row.right >= 16), 'compact rows retain at least 16px symmetric side clearance');

  await screen.evaluate((main) => {
    let scroller = main.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if (/(auto|scroll)/.test(style.overflowY)) break;
      scroller = scroller.parentElement;
    }
    (scroller ?? document.scrollingElement)?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: 'auto' });
  });
  await hint.scrollIntoViewIfNeeded();
  const bottomSpace = await hint.evaluate((hintElement) => {
    let scroller = hintElement.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight) break;
      scroller = scroller.parentElement;
    }
    const root = scroller ?? document.scrollingElement;
    if (!(root instanceof HTMLElement)) throw new Error('No visible reminder scrolling ancestor.');
    const rootBox = root.getBoundingClientRect();
    const hintBox = hintElement.getBoundingClientRect();
    return {
      visible: hintBox.top >= rootBox.top && hintBox.bottom <= rootBox.bottom,
      padding: root.scrollHeight - (root.scrollTop + hintBox.bottom - rootBox.top),
    };
  });
  assert.equal(bottomSpace.visible, true, 'scrolling to the end leaves the delivery hint visible');
  assert.ok(bottomSpace.padding >= 20, `the delivery hint retains at least 20px true bottom breathing room after scrolling to the end (observed ${bottomSpace.padding}px)`);
}

test('planner keyboard entry renders the focused, flat reminder screen with real standalone and linked records', async () => {
  await withFixture(async (page) => {
    const copy = names('en');
    const opener = await openFromPlannerKeyboard(page, copy);
    const heading = page.getByRole('heading', { name: copy.reminders, exact: true });
    const create = page.getByRole('button', { name: copy.newReminder, exact: true });
    await heading.waitFor();
    const sectionNavigation = page.getByRole('navigation', { name: 'Planner sections', exact: true });
    await sectionNavigation.waitFor();
    assert.equal(await sectionNavigation.getByRole('button', { name: 'Tasks', exact: true }).count(), 1, 'the peer Tasks section remains available on Reminders');
    assert.equal(await sectionNavigation.getByRole('button', { name: 'Reminders', exact: true }).getAttribute('aria-current'), 'page', 'Reminders identifies the current peer section');
    assert.equal(await page.getByRole('tablist', { name: 'Lists', exact: true }).count(), 0, 'task-only workspace controls are absent on Reminders');
    assert.equal(await create.count(), 1, 'the compact new-reminder action remains beside the heading');
    const [openerBox, headingBox, createBox] = await Promise.all([opener.boundingBox(), heading.boundingBox(), create.boundingBox()]);
    assert.ok(openerBox && headingBox && createBox && openerBox.y < headingBox.y && createBox.x > headingBox.x, 'peer section navigation remains above the heading and New reminder stays beside it on desktop');

    await create.click();
    const standaloneEditor = page.getByRole('form', { name: copy.newReminder, exact: true });
    await standaloneEditor.waitFor();
    assert.equal(await page.getByRole('button', { name: copy.newReminder, exact: true }).count(), 0, 'an open reminder editor owns creation, so the screen does not expose a duplicate New reminder action');
    await standaloneEditor.getByRole('button', { name: /Cancel|Отмена/, exact: true }).click();
    await standaloneEditor.waitFor({ state: 'hidden' });

    const standalone = await assertRecordZoneLabel(page, copy.standalone, 1);
    const linked = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: copy.linked, exact: true }) });
    await linked.waitFor();
    assert.match(await linked.textContent(), /Linked task with an intentionally long title/, 'a linked reminder identifies its real task while the standalone record does not');
    assert.match(await standalone.textContent(), new RegExp(copy.daily), 'the standalone row keeps its approved cadence label');
    assert.match(await linked.textContent(), new RegExp(copy.weekly), 'the linked row keeps its approved cadence label');
    assert.ok((await linked.textContent()).split('·').length >= 4, 'the linked row separates date, zone, cadence, and linked task metadata');
    assert.match(await standalone.textContent(), /Confirmed/, 'the row shows its actual delivery status');
    assert.match(await linked.textContent(), /Failed/, 'a failed linked reminder does not get rewritten as a successful state');
    assert.equal(await standalone.getByRole('switch').count(), 1, 'each row exposes the semantic toggle control');
    assert.match(await standalone.getByRole('switch').getAttribute('aria-label'), /Disable reminder: Renew passport/, 'the enabled switch has a truthful accessible action');
    assert.equal(await standalone.getByText(copy.on, { exact: true }).count(), 1, 'enabled state has a short visible localized label');
    assert.equal(await linked.getByText(copy.off, { exact: true }).count(), 1, 'disabled state has a short visible localized label');
    assert.equal(await standalone.getByRole('button', { name: /Edit reminder: Renew passport/ }).count(), 1, 'edit stays accessible by name');
    assert.equal(await standalone.getByRole('button', { name: /Delete reminder: Renew passport/ }).count(), 1, 'delete stays accessible by name');
    const actionChrome = await Promise.all([
      standalone.getByRole('button', { name: /Edit reminder: Renew passport/ }),
      standalone.getByRole('button', { name: /Delete reminder: Renew passport/ }),
    ].map(async (action) => action.evaluate((button) => {
      const style = getComputedStyle(button);
      const box = button.getBoundingClientRect();
      return { width: box.width, height: box.height, leftWidth: style.borderLeftWidth, leftColor: style.borderLeftColor, rightWidth: style.borderRightWidth, rightColor: style.borderRightColor };
    })));
    assert.ok(actionChrome.every((action) => action.width >= 44 && action.height >= 44 && !visibleBorder(action.leftWidth, action.leftColor) && !visibleBorder(action.rightWidth, action.rightColor)), 'edit and delete remain 44px icon targets without visible side borders');
    assert.match(await page.getByRole('main', { name: copy.reminders }).textContent(), /tab is open/i, 'the disclosure truthfully limits local delivery to an open tab');

    const rowGeometry = await page.getByRole('listitem').evaluateAll((rows) => rows.map((row) => {
      const style = getComputedStyle(row);
      return { radius: Number.parseFloat(style.borderRadius), left: Number.parseFloat(style.borderLeftWidth), right: Number.parseFloat(style.borderRightWidth), bottom: Number.parseFloat(style.borderBottomWidth) };
    }));
    assert.ok(rowGeometry.every((row) => row.radius === 0 && row.left === 0 && row.right === 0 && row.bottom > 0), 'records are flat divider-separated rows rather than rounded cards');

    const tasks = sectionNavigation.getByRole('button', { name: 'Tasks', exact: true });
    await tasks.press('Enter');
    const taskResults = page.getByRole('main').getByLabel(copy.taskResults, { exact: true });
    await taskResults.waitFor();
    await page.clock.fastForward(16);
    await page.waitForFunction((element) => document.activeElement === element, await taskResults.elementHandle());
    assert.equal(await taskResults.evaluate((element) => document.activeElement === element), true, 'peer section return settles focus on Task-list results');
  });
});

for (const width of [390, 320]) {
  test(`Russian reminder rows preserve labels and avoid horizontal overflow at ${width}px`, async () => {
    await withFixture(async (page) => {
      const copy = names('ru');
      await openFromPlannerKeyboard(page, copy);
      await assertRecordZoneLabel(page, copy.standalone, 1);
      const linked = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: copy.linked, exact: true }) });
      await linked.waitFor();
      assert.equal(await page.getByText(copy.on, { exact: true }).count(), 1, 'Russian enabled state remains visibly short');
      assert.equal(await linked.getByText(copy.off, { exact: true }).count(), 1, 'Russian disabled state remains visibly short');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'long localized content does not create horizontal page scrolling');
      await assertCompactReminderRail(page, copy);

      await page.getByRole('button', { name: copy.newReminder, exact: true }).click();
      const editor = page.getByRole('form', { name: copy.newReminder, exact: true });
      const save = editor.getByRole('button', { name: copy.saveReminder, exact: true });
      await save.waitFor();
      const saveBox = await save.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(saveBox && viewport && saveBox.y + saveBox.height <= viewport.height && saveBox.y >= 0, `${width}px editor keeps Save visible above the mobile viewport edge`);
      assert.equal(await page.getByRole('button', { name: copy.newReminder, exact: true }).count(), 0, `${width}px editor suppresses the duplicate New reminder action`);
      await editor.getByRole('button', { name: /Cancel|Отмена/, exact: true }).click();

      // Advance through Kiritimati midnight while the browser remains in
      // America/Adak. Running the clock fires the product's scheduled refresh.
      await page.clock.fastForward(1_000);
      await page.waitForFunction(() => {
        const row = [...document.querySelectorAll('li')].find((element) => element.textContent?.includes('Продлить паспорт'));
        if (!row) return false;
        const expected = new Intl.RelativeTimeFormat('ru-RU', { numeric: 'auto' }).format(0, 'day').toLocaleLowerCase();
        return row.textContent?.toLocaleLowerCase().includes(expected) ?? false;
      });
      await assertRecordZoneLabel(page, copy.standalone, 0);
    }, { language: 'ru', viewport: { width, height: 740 }, clockTime: JUST_BEFORE_RECORD_ZONE_MIDNIGHT });
  });
}
