const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 }, language = 'en', clockTime, preferences = {} } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: language === 'ru' ? 'ru-RU' : 'en-US' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const responseErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.pathname !== '/favicon.ico') responseErrors.push(`${response.status()} ${url.pathname}`);
  });
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    if (language === 'ru') await page.addInitScript(() => localStorage.setItem('timetag-language', 'ru'));
    if (Object.keys(preferences).length > 0) await page.addInitScript((values) => {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    }, preferences);
    if (clockTime) await page.clock.install({ time: new Date(clockTime) });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(responseErrors, [], `unexpected HTTP responses: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function chooseMode(page, label) {
  await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

async function firstSvgPathData(locator) {
  return locator.locator('svg[aria-hidden="true"]').first().locator('path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')));
}

async function readDownloadedJson(download) {
  const stream = await download.createReadStream();
  assert.ok(stream, 'the browser download exposes a readable portable-backup stream');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('composer mode glyphs stay visible on the selected trigger and preset actions keep their distinct arrows', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const titleLabel = page.locator(`label[for="${await title.getAttribute('id')}"]`);
    assert.equal(await titleLabel.count(), 1, 'the decorative title plus remains associated with the task-title input');
    assert.deepEqual(await firstSvgPathData(titleLabel), ['M12 4v16m8-8H4'], 'the associated title label exposes the preserved plus SVG');

    const options = page.getByLabel('Show options', { exact: true });
    const optionsIcon = options.locator('svg[aria-hidden="true"]');
    assert.equal(await optionsIcon.getAttribute('viewBox'), '0 0 16 16', 'Options keeps its compact sliders viewBox');
    assert.deepEqual(await firstSvgPathData(options), ['M2 3.5h2m3 0h7M2 8h6m3 0h3M2 12.5h3m3 0h6'], 'Options uses the clean three-rail sliders path');
    assert.equal(await optionsIcon.locator('circle').count(), 3, 'Options retains one slider thumb per rail');

    const modeTrigger = page.locator('#task-mode-btn');
    const modes = [
      ['Timer', 'M6 3.5h12M6 20.5h12M7 3.5v3.3c0 1.9 1.7 3.2 5 5.2-3.3 2-5 3.3-5 5.2v3.3M17 3.5v3.3c0 1.9-1.7 3.2-5 5.2 3.3 2 5 3.3 5 5.2v3.3'],
      ['Pomodoro', 'M8.2 6.4C5 7 3 9.6 3 13c0 4.5 3.8 8 9 8s9-3.5 9-8c0-3.4-2-6-5.2-6.6M12 2.5v4M7.8 4.5 12 6.7l4.2-2.2M8.3 9.3 12 6.7l3.7 2.6'],
      ['Deadline', 'M7.5 3v4M16.5 3v4M3.5 10h17M8 14h2M14 14h2M8 17.5h2'],
      ['Reminder', 'M5 17c1.1-1.4 1.5-3.2 1.5-5.2V10a5.5 5.5 0 0 1 11 0v1.8c0 2 .4 3.8 1.5 5.2ZM9.5 20a2.8 2.8 0 0 0 5 0M12 2.5v2'],
    ];

    for (const [label, glyphPath] of modes) {
      await modeTrigger.click();
      const item = page.getByRole('menuitem', { name: label, exact: true });
      assert.ok((await firstSvgPathData(item)).includes(glyphPath), `${label} keeps its restored glyph in the mode menu`);
      await item.click();
      assert.ok((await firstSvgPathData(modeTrigger)).includes(glyphPath), `${label} keeps the same leading glyph after selection`);
    }

    await modeTrigger.click();
    await page.getByRole('menuitem', { name: 'Timer', exact: true }).click();
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    await duration.click();
    const popup = page.locator('[role="dialog"], dialog[open]').filter({
      has: page.getByRole('heading', { name: 'Set timer duration', exact: true }),
    });
    await popup.waitFor();
    const customDuration = popup.getByRole('button', { name: 'Enter a duration…', exact: true });
    const managePresets = popup.getByRole('button', { name: 'Manage quick durations', exact: true });
    assert.deepEqual(await firstSvgPathData(customDuration), ['m9 18 6-6-6-6'], 'Enter a duration uses a right chevron SVG, not a text glyph');
    assert.deepEqual(await firstSvgPathData(managePresets), ['M5 19 19 5m-7 0h7v7'], 'Manage quick durations uses the diagonal up-right SVG');
  });
});

test('Russian compact duration keeps 30 мин readable without horizontal overflow', async () => {
  await withPage(async (page) => {
    const duration = page.getByRole('button', { name: /^Изменить время таймера/ });
    const visibleLabels = await duration.locator('span[aria-hidden="true"]').evaluateAll((spans) => spans
      .map((span) => {
        const rect = span.getBoundingClientRect();
        const style = getComputedStyle(span);
        return {
          text: span.textContent?.trim(),
          clientWidth: span.clientWidth,
          scrollWidth: span.scrollWidth,
          width: rect.width,
          display: style.display,
          visibility: style.visibility,
        };
      })
      .filter((label) => label.text === '30 мин' && label.width > 0 && label.display !== 'none' && label.visibility !== 'hidden'));
    assert.equal(visibleLabels.length, 1, 'exactly one non-screen-reader duration label is visibly rendered at 320 px');
    assert.ok(visibleLabels[0].clientWidth >= visibleLabels[0].scrollWidth, 'the visible 30 мин label is not ellipsized');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'the compact Russian composer does not create horizontal page overflow');
  }, { viewport: { width: 320, height: 740 }, language: 'ru' });
});

test('the 637px composer uses one perimeter focus outline for its title and retains a visible action focus indicator', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const composer = title.locator('xpath=ancestor::form[1]');
    const focusPaint = async (locator) => locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        outline: `${style.outlineStyle}|${style.outlineWidth}|${style.outlineColor}|${style.outlineOffset}`,
        shadow: style.boxShadow,
      };
    });
    const isVisiblePaint = (paint) => !paint.outline.startsWith('none|') || paint.shadow !== 'none';

    await title.click();
    assert.equal(await title.evaluate((element) => document.activeElement === element), true, 'clicking the title gives the real title control focus');
    const [composerFocus, titleFocus] = await Promise.all([focusPaint(composer), focusPaint(title)]);
    assert.equal(isVisiblePaint(composerFocus), true, 'title focus draws one visible outline on the composer perimeter');
    assert.equal(isVisiblePaint(titleFocus), false, 'the title textbox does not add a second nested outline');

    await page.keyboard.press('Tab');
    const nextAction = page.locator(':focus');
    assert.equal(await nextAction.count(), 1, 'Tab leaves the title for one concrete next composer action');
    assert.equal(await nextAction.evaluate((element) => element === document.activeElement), true, 'the next composer action receives real keyboard focus');
    assert.equal(isVisiblePaint(await focusPaint(nextAction)), true, 'the next composer action retains its own visible keyboard-focus indicator');
  }, { viewport: { width: 637, height: 820 } });
});

test('Timer starts compact, a custom duration is explicit, and Manage quick durations returns to the real launcher with the draft retained', async () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 740 }]) {
    await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    await title.fill('Keep this duration draft');
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    await duration.click();
    // Desktop Duration uses an ARIA dialog popover. Compact Duration uses the
    // platform dialog element, whose accessible name is supplied by its
    // heading. Cover both rendered surfaces through that shared heading.
    const popup = page.locator('[role="dialog"], dialog[open]').filter({
      has: page.getByRole('heading', { name: 'Set timer duration', exact: true }),
    });
    await popup.waitFor();
    assert.deepEqual(
      await popup.getByRole('region', { name: 'Quick picks', exact: true }).getByRole('button').allTextContents(),
      ['5 min', '15 min', '30 min', '1 hour', '1 day', '5 days'],
      'a clean English composer exposes the approved six quick durations with plural day labels',
    );
    assert.equal(await popup.getByRole('spinbutton').count(), 0, 'custom number fields are hidden until explicitly requested');
    await popup.getByRole('button', { name: 'Enter a duration…', exact: true }).click();
    const customEditor = page.locator('[role="dialog"], dialog[open]').filter({
      has: page.getByRole('heading', { name: 'Custom duration', exact: true }),
    });
    await customEditor.getByRole('spinbutton', { name: 'Days', exact: true }).waitFor();
    assert.equal(await customEditor.getByRole('spinbutton').count(), 3, 'custom editor has days, hours, and minutes only after the action');
    await customEditor.getByRole('button', { name: 'Back to quick durations', exact: true }).click();
    await popup.getByRole('button', { name: 'Manage quick durations', exact: true }).click();
    const settings = page.getByRole('region', { name: 'Settings', exact: true });
    await settings.waitFor({ state: 'visible' });
    const timerTabs = settings.getByRole('tablist', { name: 'Timer settings', exact: true });
    assert.equal(await timerTabs.getByRole('tab', { name: 'Timer', exact: true }).getAttribute('aria-selected'), 'true');
    if (viewport.width <= 640) {
      await settings.getByRole('button', { name: 'All sections', exact: true }).click();
      await settings.getByRole('button', { name: 'Back to tasks', exact: true }).click();
    } else {
      await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    }
    await page.waitForFunction((element) => document.activeElement === element, await duration.elementHandle());
    await expectFocused(page, duration);
    assert.equal(await title.inputValue(), 'Keep this duration draft');
    }, { viewport });
  }
});

test('Deadline custom editor preserves seconds and closes inner then outer popup in keyboard order while Options keeps its separate task-context date entry', async () => {
  await withPage(async (page) => {
    await chooseMode(page, 'Deadline');
    const deadline = page.getByRole('button', { name: /^Deadline:/ });
    await deadline.click();
    const outer = page.getByRole('dialog', { name: 'Deadline', exact: true });
    await outer.waitFor();
    const custom = outer.getByRole('button', { name: 'Choose a date and time…', exact: true });
    await custom.click();
    const picker = page.getByRole('dialog', { name: 'Deadline date and time', exact: true });
    await picker.waitFor();
    const manual = picker.getByRole('textbox', { name: 'Date and time', exact: true });
    await manual.fill('2030-11-09T08:07:06');
    await manual.press('Enter');
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await outer.isVisible(), true, 'Enter applies only the nested date editor without submitting the outer deadline picker');
    await expectFocused(page, custom);
    await custom.click();
    assert.equal(await picker.getByRole('textbox', { name: 'Date and time', exact: true }).inputValue(), '2030-11-09T08:07:06', 'the selected seconds remain part of the deadline value');
    await custom.focus();
    await expectFocused(page, custom);
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await outer.isVisible(), true, 'first Escape from the nested trigger leaves deadline presets open');
    await expectFocused(page, custom);
    await page.keyboard.press('Escape');
    await expectFocused(page, deadline);

    const optionsTrigger = page.getByLabel('Show options', { exact: true });
    await optionsTrigger.click();
    const options = page.locator('#task-composer-details');
    await options.waitFor({ state: 'visible' });
    assert.equal(await options.locator('#task-composer-date-time').count(), 1, 'Options retains its approved task-context date/time launcher, distinct from the deadline preset picker');
    assert.equal(await options.getByRole('button', { name: 'Timer mode', exact: true }).count(), 0, 'mode belongs only to the composer control');
    await options.getByText('Hide options', { exact: true }).click();
    await expectFocused(page, optionsTrigger);
  });
});

test('the saved first weekday shifts calendar headers, leading cells, and Home/End without changing a deadline’s explicit clock', async () => {
  for (const [weekStart, expectedWeekdays, expectedLeadingCells, expectedHome, expectedEnd] of [
    ['monday', ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], 3, '2026-01-05', '2026-01-11'],
    ['sunday', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], 4, '2026-01-04', '2026-01-10'],
  ]) {
    await withPage(async (page) => {
      await chooseMode(page, 'Deadline');
      await page.getByRole('button', { name: /^Deadline:/ }).click();
      const outer = page.getByRole('dialog', { name: 'Deadline', exact: true });
      await outer.getByRole('button', { name: 'Choose a date and time…', exact: true }).click();
      const picker = page.getByRole('dialog', { name: 'Deadline date and time', exact: true });
      const manual = picker.getByRole('textbox', { name: 'Date and time', exact: true });
      await manual.fill('2026-01-08T08:07:06');
      const calendar = picker.getByRole('grid');
      await page.waitForFunction((element) => /january.*2026/i.test(element.getAttribute('aria-label') ?? ''), await calendar.elementHandle());

      const weekDays = calendar.locator('xpath=preceding-sibling::*[1]').locator('span');
      assert.deepEqual(await weekDays.allTextContents(), expectedWeekdays, `${weekStart} makes the visible header match the selected first weekday`);
      const firstRow = calendar.getByRole('row').first();
      assert.equal(await firstRow.locator('[role="gridcell"][aria-disabled="true"]').count(), expectedLeadingCells, `${weekStart} aligns January 1 with the matching weekday column`);

      const selected = calendar.getByRole('gridcell', { name: '8', exact: true });
      await selected.focus();
      await selected.press('Home');
      await page.waitForFunction((date) => document.activeElement?.getAttribute('data-date') === date, expectedHome);
      assert.equal(await page.locator(':focus').getAttribute('data-date'), expectedHome, `Home reaches the configured week start for ${weekStart}`);
      await page.locator(':focus').press('End');
      await page.waitForFunction((date) => document.activeElement?.getAttribute('data-date') === date, expectedEnd);
      assert.equal(await page.locator(':focus').getAttribute('data-date'), expectedEnd, `End reaches the configured week end for ${weekStart}`);
      assert.match(await manual.inputValue(), /08:07:06$/, 'weekday navigation changes only the calendar day and retains the explicit deadline clock');
    }, { preferences: { 'timetag-week-start': weekStart }, clockTime: '2025-12-15T10:00:00.000Z' });
  }
});

test('English existing-deadline editor applies the saved first weekday without changing an explicit wall-clock time', async () => {
  for (const [weekStart, expectedWeekdays, expectedHome, expectedEnd] of [
    ['monday', ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], '2026-01-05', '2026-01-11'],
    ['sunday', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], '2026-01-04', '2026-01-10'],
  ]) {
    await withPage(async (page) => {
      const title = `Existing ${weekStart} deadline`;
      await chooseMode(page, 'Deadline');
      await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
      await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
      const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
      await row.waitFor();
      await row.getByRole('button', { name: 'Task options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();

      const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
      const outerManual = editor.getByRole('textbox').first();
      await outerManual.fill('2026-01-08T08:07:06');
      await editor.getByRole('button', { name: 'Choose date and time', exact: true }).click();
      const picker = page.getByRole('dialog', { name: 'Choose date and time', exact: true });
      const calendar = picker.getByRole('grid');
      await page.waitForFunction((element) => /january.*2026/i.test(element.getAttribute('aria-label') ?? ''), await calendar.elementHandle());

      assert.deepEqual(await calendar.locator('xpath=preceding-sibling::*[1]').locator('span').allTextContents(), expectedWeekdays, `${weekStart} preference reaches the English existing-deadline calendar`);
      const selected = calendar.getByRole('gridcell', { name: '8', exact: true });
      await selected.focus();
      await selected.press('Home');
      await page.waitForFunction((date) => document.activeElement?.getAttribute('data-date') === date, expectedHome);
      assert.equal(await page.locator(':focus').getAttribute('data-date'), expectedHome, `Home honors ${weekStart} for an existing deadline`);
      await page.locator(':focus').press('End');
      await page.waitForFunction((date) => document.activeElement?.getAttribute('data-date') === date, expectedEnd);
      assert.equal(await page.locator(':focus').getAttribute('data-date'), expectedEnd, `End honors ${weekStart} for an existing deadline`);
      await picker.getByRole('button', { name: 'Apply', exact: true }).click();

      assert.equal(await outerManual.inputValue(), `${expectedEnd}T08:07:06`, 'calendar selection retains the manually entered local clock and seconds');
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
    }, { preferences: { 'timetag-week-start': weekStart }, clockTime: '2025-12-15T10:00:00.000Z' });
  }
});

test('English existing-deadline editor opens its calendar from an ISO fractional-second draft and leaves an unchanged canonical deadline intact', async () => {
  await withPage(async (page) => {
    const title = 'Fractional second deadline';
    await chooseMode(page, 'Deadline');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();

    const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    const outerManual = editor.getByRole('textbox').first();
    const canonicalValue = await outerManual.inputValue();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    await outerManual.fill('2026-01-08T08:07:06.789');
    await editor.getByRole('button', { name: 'Choose date and time', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose date and time', exact: true });
    const calendar = picker.getByRole('grid');
    await page.waitForFunction((element) => /january.*2026/i.test(element.getAttribute('aria-label') ?? ''), await calendar.elementHandle());
    assert.equal(await calendar.getByRole('gridcell', { name: '8', exact: true }).getAttribute('aria-selected'), 'true', 'opening the calendar keeps the fractional-second draft on its entered day instead of falling back to now');
    assert.equal(await picker.getByRole('spinbutton', { name: 'Hour', exact: true }).inputValue(), '08');
    assert.equal(await picker.getByRole('spinbutton', { name: 'Minute', exact: true }).inputValue(), '07');
    assert.equal(await picker.getByRole('spinbutton', { name: 'Second', exact: true }).inputValue(), '06', 'the shared picker retains the entered clock while normalizing its display precision');
    await picker.getByRole('button', { name: 'Apply', exact: true }).click();
    assert.equal(await outerManual.inputValue(), '2026-01-08T08:07:06.789', 'applying an unchanged second does not truncate the accepted fractional draft');
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    assert.equal(await outerManual.inputValue(), canonicalValue, 'opening and cancelling the fractional draft does not rewrite the unchanged canonical task deadline');
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  }, { clockTime: '2025-12-15T10:00:00.000Z' });
});

test('Enter from a nested deadline-calendar spinner waits for explicit Apply and outer Save', async () => {
  await withPage(async (page) => {
    const title = 'Nested picker Enter deadline';
    await chooseMode(page, 'Deadline');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();

    const editor = page.getByRole('dialog', { name: 'Edit deadline', exact: true });
    const outerManual = editor.getByRole('textbox').first();
    await outerManual.fill('2026-01-08T08:07:06');
    await editor.getByRole('button', { name: 'Choose date and time', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose date and time', exact: true });
    const hour = picker.getByRole('spinbutton', { name: 'Hour', exact: true });
    await hour.fill('09');
    await hour.press('Enter');
    assert.equal(await picker.isVisible(), true, 'Enter in a nested spinner does not dismiss the calendar without applying it');
    assert.equal(await editor.isVisible(), true, 'Enter in a nested spinner does not submit the outer deadline editor');
    assert.equal(await outerManual.inputValue(), '2026-01-08T08:07:06', 'the outer editor retains its uncommitted value until explicit Apply');

    await picker.getByRole('button', { name: 'Apply', exact: true }).click();
    assert.equal(await outerManual.inputValue(), '2026-01-08T09:07:06', 'explicit Apply transfers the nested picker time to the outer editor');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit deadline', exact: true }).click();
    assert.equal(await outerManual.inputValue(), '2026-01-08T09:07:06', 'the explicit outer Save persists the intended picker time');
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  }, { clockTime: '2025-12-15T10:00:00.000Z' });
});

test('a rejected first-weekday change restores its durable value, leaves its error visible through another preference save, and permits a backup without reload', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('section#timetag-settings-panel[aria-label="Settings"]');
    await settings.waitFor({ state: 'visible' });
    const navigation = settings.getByRole('navigation', { name: 'Settings sections', exact: true });
    if (await navigation.isVisible()) await navigation.getByRole('button', { name: 'General', exact: true }).click();

    const weekStart = settings.getByRole('combobox', { name: 'Start week on', exact: true });
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItemWithWeekStartFailure(key, value) {
        if (key === 'timetag-week-start' || key.endsWith(':timetag-week-start')) throw new Error('forced first-weekday storage failure');
        return original.call(this, key, value);
      };
      window.__timetagRegionalPreferenceProbe = { restore() { Storage.prototype.setItem = original; } };
    });
    await weekStart.selectOption('sunday');
    const saveError = settings.getByRole('status').filter({ hasText: 'Your preference could not be saved.' });
    await saveError.waitFor({ state: 'visible' });
    assert.equal(await weekStart.inputValue(), 'monday', 'the failed visible weekday selection reverts to the durable Monday value');
    assert.equal(await page.evaluate(() => localStorage.getItem('timetag-week-start')), 'monday', 'the failed raw weekday write leaves the durable value intact');

    const peer = await page.context().newPage();
    try {
      await peer.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
      await peer.goto(baseUrl, { waitUntil: 'networkidle' });
      await peer.getByRole('button', { name: 'Settings', exact: true }).click();
      const peerSettings = peer.locator('section#timetag-settings-panel[aria-label="Settings"]');
      await peerSettings.waitFor({ state: 'visible' });
      const peerNavigation = peerSettings.getByRole('navigation', { name: 'Settings sections', exact: true });
      if (await peerNavigation.isVisible()) await peerNavigation.getByRole('button', { name: 'Timers', exact: true }).click();
      await peerSettings.getByRole('tab', { name: 'Behavior', exact: true }).click();
      await peerSettings.getByRole('tabpanel', { name: 'Behavior', exact: true }).waitFor({ state: 'visible' });
      await peerSettings.getByRole('combobox', { name: 'New task mode', exact: true }).selectOption('deadline');
      await peer.waitForFunction(() => {
        const generation = localStorage.getItem('timetag-planner-active-generation');
        const key = generation ? `timetag-planner:${generation}:timetag-new-task-default-mode` : 'timetag-new-task-default-mode';
        return localStorage.getItem(key) === 'deadline';
      });
      await saveError.waitFor({ state: 'visible' });
      assert.equal(await saveError.isVisible(), true, 'a durable preference change from another live instance does not dismiss the failed weekday warning');
    } finally {
      await peer.close();
    }

    if (await navigation.isVisible()) await navigation.getByRole('button', { name: 'Data & backup', exact: true }).click();
    const download = page.waitForEvent('download');
    await settings.getByRole('button', { name: 'Download TimeTag backup (.json)', exact: true }).click();
    const backup = await readDownloadedJson(await download);
    assert.equal(backup.planner.preferences['timetag-week-start'], 'monday', 'the portable backup uses the durable restored weekday value');
    assert.equal(backup.planner.preferences['timetag-new-task-default-mode'], 'deadline', 'the portable backup also includes the later durable preference without a reload');
    await page.evaluate(() => window.__timetagRegionalPreferenceProbe.restore());
  }, { preferences: { 'timetag-week-start': 'monday' } });
});

test('Pomodoro is compact until Custom, Cancel does not alter the task, Apply commits phases, and Manage returns to the preset launcher', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    await title.fill('Keep this Pomodoro draft');
    await chooseMode(page, 'Pomodoro');
    assert.equal(await page.getByRole('spinbutton').count(), 0, 'mode choice does not expand Pomodoro phase fields');
    // There is one dialog launcher in the Pomodoro composer state. Its
    // selected visible preset is product content such as “Extended (4×25)”.
    const composer = page.locator('form').filter({ has: page.getByRole('textbox', { name: 'Add task', exact: true }) });
    const preset = composer.locator('button[aria-haspopup="dialog"]');
    assert.match(await preset.textContent(), /Extended.*25 min/, 'the compact trigger exposes the chosen preset summary');
    await preset.click();
    const popup = page.getByRole('dialog', { name: 'Pomodoro', exact: true });
    await popup.waitFor();
    await popup.getByRole('button', { name: 'Custom', exact: true }).click();
    assert.equal(await popup.getByRole('spinbutton').count(), 4, 'Custom exposes work, both breaks, and sessions');
    const workDuration = popup.getByRole('spinbutton', { name: 'Focus time', exact: true });
    await workDuration.fill('61');
    await popup.getByRole('button', { name: 'Save', exact: true }).click();
    const validation = popup.getByRole('alert');
    await validation.waitFor();
    assert.equal(await workDuration.getAttribute('aria-invalid'), 'true', 'invalid custom value remains in the editor for correction');
    assert.equal(await workDuration.getAttribute('aria-describedby'), await validation.getAttribute('id'), 'the invalid field is bound to its error message');
    await workDuration.fill('31');
    await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.getByText('Keep this Pomodoro draft', { exact: true }).count(), 0, 'Cancel never creates a task');
    await popup.getByRole('button', { name: 'Custom', exact: true }).click();
    await popup.getByRole('spinbutton', { name: 'Focus time', exact: true }).fill('31');
    await popup.getByRole('button', { name: 'Save', exact: true }).click();
    assert.match(await preset.textContent(), /31/, 'Apply is the only action that commits the custom phase');

    await page.getByLabel('Show options', { exact: true }).click();
    const options = page.locator('#task-composer-details');
    assert.equal(await options.getByRole('spinbutton').count(), 0, 'Options keeps task context and does not duplicate Pomodoro phases');
    await options.getByRole('button', { name: 'Hide options', exact: true }).filter({ hasText: 'Hide options' }).click();

    await preset.click();
    await popup.getByRole('button', { name: 'Manage Pomodoro presets', exact: true }).click();
    const settings = page.getByRole('region', { name: 'Settings', exact: true });
    await settings.waitFor({ state: 'visible' });
    assert.equal(await settings.getByRole('tab', { name: 'Pomodoro', exact: true }).getAttribute('aria-selected'), 'true');
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await expectFocused(page, preset);
    assert.equal(await title.inputValue(), 'Keep this Pomodoro draft');
  });
});

test('an empty task title reports an accessible error without losing the selected composer draft, then permits valid creation', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    await duration.click();
    const picker = page.locator('[role="dialog"], dialog[open]').filter({
      has: page.getByRole('heading', { name: 'Set timer duration', exact: true }),
    });
    await picker.getByRole('button', { name: '15 min', exact: true }).click();

    await page.getByRole('button', { name: 'Show options', exact: true }).click();
    const options = page.getByRole('region', { name: 'Task options', exact: true });
    const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Home', exact: true }).click();

    await title.fill('   ');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const error = page.locator('[role="alert"]').filter({ hasText: /\S/ });
    await error.waitFor();
    assert.equal(await title.getAttribute('aria-invalid'), 'true');
    const describedBy = (await title.getAttribute('aria-describedby'))?.split(/\s+/) ?? [];
    const errorId = await error.getAttribute('id');
    assert.ok(describedBy.includes(errorId), 'the error remains part of the title description');
    const destinationDescription = describedBy.find((id) => id !== errorId);
    assert.ok(destinationDescription, 'the visible destination also remains available to assistive technology');
    assert.match(await page.locator(`#${destinationDescription}`).textContent(), /To: Home/, 'the title retains its selected destination while reporting the error');
    await expectFocused(page, title);
    assert.equal(await options.isVisible(), true, 'task Options remain open after title validation');
    assert.match(await workspace.textContent(), /Home/, 'the chosen workspace remains selected');
    assert.match(await duration.textContent(), /15 min/, 'the chosen duration remains selected');

    await title.fill('Retained composer task');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText('Retained composer task', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.waitFor();
    assert.equal(await row.getAttribute('data-timer-mode'), 'duration');
    assert.match(await row.textContent(), /Home/);
    assert.equal(await title.inputValue(), '');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('region', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'General', exact: true }).click();
    await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ru');
    await page.getByRole('region', { name: 'Настройки', exact: true }).getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
    const russianTitle = page.getByRole('textbox', { name: 'Добавить задачу', exact: true });
    await russianTitle.fill('  ');
    await page.getByRole('textbox', { name: 'Добавить задачу', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    await page.getByRole('alert').filter({ hasText: 'Введите название задачи.' }).waitFor();
    await expectFocused(page, russianTitle);
  });
});

test('Russian deadline entry accepts a bare DD.MM.YYYY date and preserves the explicit time and seconds through task editing', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Добавить задачу', exact: true });
    await title.fill('Проверить срок в русском формате');
    await page.getByRole('button', { name: 'Режим таймера', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Дедлайн', exact: true }).click();

    const deadline = page.getByRole('button', { name: /^Срок:/ });
    await deadline.click();
    const deadlineMenu = page.getByRole('dialog', { name: 'Срок', exact: true });
    const custom = deadlineMenu.getByRole('button', { name: 'Указать дату и время…', exact: true });
    await custom.click();
    const picker = page.getByRole('dialog', { name: 'Дата и время', exact: true });

    await picker.getByRole('spinbutton', { name: 'Час', exact: true }).fill('08');
    await picker.getByRole('spinbutton', { name: 'Минута', exact: true }).fill('07');
    await picker.getByRole('spinbutton', { name: 'Секунда', exact: true }).fill('06');
    const dateTime = picker.getByLabel(/^Дата(?: и время.*)?$/, { exact: true });
    await dateTime.fill('31.12.2026');
    assert.match(await picker.getByRole('grid').getAttribute('aria-label'), /декабрь.*2026/i, 'a valid manual Russian date moves the compact calendar to that month');
    await picker.getByRole('button', { name: 'Установить срок', exact: true }).click();

    await picker.waitFor({ state: 'hidden' });
    await deadlineMenu.waitFor({ state: 'visible' });
    await page.getByRole('textbox', { name: 'Добавить задачу', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();

    const row = page.getByText('Проверить срок в русском формате', { exact: true }).locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
    await row.waitFor();
    await row.getByRole('button', { name: 'Действия с задачей', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Изменить срок', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Изменить срок', exact: true });
    const editorDateTime = editor.getByLabel(/^Дата(?: и время.*)?$/, { exact: true });
    assert.equal(await editorDateTime.inputValue(), '31.12.2026 08:07:06', 'the stored deadline reopens with a Russian date plus its explicit time and seconds');

    await editor.getByRole('button', { name: 'Выберите дату и время', exact: true }).click();
    const rowCalendar = editor.getByRole('dialog', { name: 'Выберите дату и время', exact: true });
    await rowCalendar.getByRole('gridcell', { name: '29', exact: true }).click();
    await rowCalendar.getByRole('button', { name: 'Применить', exact: true }).click();
    await rowCalendar.waitFor({ state: 'hidden' });
    assert.equal(await editorDateTime.inputValue(), '29.12.2026 08:07:06', 'pointer calendar selection updates only the deadline day and retains the explicit time and seconds');

    await editorDateTime.fill('31.11.2026');
    await editor.getByRole('button', { name: 'Сохранить', exact: true }).click();
    const invalid = editor.getByRole('alert');
    await invalid.waitFor();
    assert.equal(await editorDateTime.inputValue(), '31.11.2026', 'an impossible calendar date remains available for correction');

    await editorDateTime.fill('30122026');
    await editor.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    await page.reload({ waitUntil: 'networkidle' });

    const reloadedRow = page.getByText('Проверить срок в русском формате', { exact: true }).locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
    await reloadedRow.waitFor();
    await reloadedRow.getByRole('button', { name: 'Действия с задачей', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Изменить срок', exact: true }).click();
    const reopened = page.getByRole('dialog', { name: 'Изменить срок', exact: true });
    assert.equal(await reopened.getByLabel(/^Дата(?: и время.*)?$/, { exact: true }).inputValue(), '30.12.2026 08:07:06');
  }, { language: 'ru', clockTime: '2026-11-01T10:00:00.000Z' });
});

test('Russian typed December date retains its valid parts when the hour spinner corrects an invalid time', async () => {
  await withPage(async (page) => {
    await page.getByRole('button', { name: 'Режим таймера', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Дедлайн', exact: true }).click();
    await page.getByRole('button', { name: /^Срок:/ }).click();
    const outer = page.getByRole('dialog', { name: 'Срок', exact: true });
    await outer.getByRole('button', { name: 'Указать дату и время…', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Дата и время', exact: true });
    const manual = picker.getByRole('textbox', { name: 'Дата и время', exact: true });
    await manual.fill('25.12.2026 25:30:17');
    await manual.press('Enter');
    await assert.doesNotReject(picker.getByRole('alert').waitFor());
    const hour = picker.getByRole('spinbutton', { name: 'Час', exact: true });
    await hour.fill('09');
    await page.waitForFunction((element) => element.value === '25.12.2026 09:30:17', await manual.elementHandle(), { timeout: 5000 });
    const calendar = picker.getByRole('grid');
    assert.match(await calendar.getAttribute('aria-label'), /декабрь.*2026/i, 'correcting the invalid hour advances the visible calendar to the retained Russian December date');
    assert.equal(await calendar.getByRole('gridcell', { name: '25', exact: true }).getAttribute('aria-selected'), 'true', 'correcting the invalid hour selects the retained December day');
    assert.equal(await picker.getByRole('spinbutton', { name: 'Минута', exact: true }).inputValue(), '30');
    assert.equal(await picker.getByRole('spinbutton', { name: 'Секунда', exact: true }).inputValue(), '17');
  }, { language: 'ru', clockTime: '2026-11-01T10:00:00.000Z' });
});

test('a persisted new-task mode initializes only a fresh composer and remains selected after submit', async () => {
  for (const [savedMode, expectedLabel, expectedTaskMode] of [
    [undefined, 'Timer', 'duration'],
    ['pomodoro', 'Pomodoro', 'pomodoro'],
    ['deadline', 'Deadline', 'deadline'],
  ]) {
    await withPage(async (page) => {
      const mode = page.getByRole('button', { name: 'Timer mode', exact: true });
      await mode.waitFor();
      assert.match(await mode.textContent(), new RegExp(`\\b${expectedLabel}\\b`), `${savedMode ?? 'no stored value'} initializes a new composer as ${expectedLabel}`);

      const title = `Fresh ${expectedLabel} task`;
      await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
      await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();

      const row = page.getByText(title, { exact: true }).locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
      await row.waitFor();
      assert.equal(await row.getAttribute('data-timer-mode'), expectedTaskMode, `the submitted fresh task retains the ${expectedLabel} mode`);
      assert.match(await mode.textContent(), new RegExp(`\\b${expectedLabel}\\b`), 'submitting clears the title but does not reapply a different default to the mounted composer');
    }, {
      preferences: savedMode === undefined ? {} : { 'timetag-new-task-default-mode': savedMode },
      clockTime: '2035-01-01T09:30:00.000Z',
    });
  }
});

test('changing New task mode preserves a live manual composer draft and only applies after reload', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const mode = page.getByRole('button', { name: 'Timer mode', exact: true });
    await chooseMode(page, 'Pomodoro');
    await title.fill('Keep this manual Pomodoro draft');
    await page.getByLabel('Show options', { exact: true }).click();
    const options = page.locator('#task-composer-details');
    await options.waitFor({ state: 'visible' });

    const settings = await openTimerBehaviorSettings(page);
    const newTaskMode = settings.getByRole('combobox', { name: 'New task mode', exact: true });
    await newTaskMode.selectOption('deadline');
    await page.waitForFunction(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const key = generation ? `timetag-planner:${generation}:timetag-new-task-default-mode` : 'timetag-new-task-default-mode';
      return localStorage.getItem(key) === 'deadline';
    });
    assert.equal(await newTaskMode.inputValue(), 'deadline', 'Behavior exposes the selected persisted mode through its accessible selector');
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();

    assert.equal(await title.inputValue(), 'Keep this manual Pomodoro draft', 'a settings update never replaces a live title draft');
    assert.match(await mode.textContent(), /\bPomodoro\b/, 'a settings update never replaces an explicit live composer mode');
    assert.equal(await options.isVisible(), true, 'a settings update does not collapse live task options');

    await mode.click();
    await page.getByRole('menuitem', { name: 'Reminder', exact: true }).click();
    const reminder = page.getByRole('form', { name: 'New reminder', exact: true });
    await reminder.waitFor();
    await reminder.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction((element) => document.activeElement === element, await title.elementHandle());
    assert.equal(await title.inputValue(), 'Keep this manual Pomodoro draft', 'returning from Reminder keeps the protected task draft');
    assert.match(await mode.textContent(), /\bPomodoro\b/, 'returning from Reminder keeps the protected manual mode');

    await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const row = page.getByText('Keep this manual Pomodoro draft', { exact: true }).locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
    await row.waitFor();
    assert.equal(await row.getAttribute('data-timer-mode'), 'pomodoro', 'the live manual mode, rather than the changed default, creates the current task');
    assert.match(await mode.textContent(), /\bPomodoro\b/, 'submit preserves the current mounted composer mode');

    await page.reload({ waitUntil: 'networkidle' });
    assert.match(await page.getByRole('button', { name: 'Timer mode', exact: true }).textContent(), /\bDeadline\b/, 'the stored choice is applied to the next fresh composer mount');
  }, { clockTime: '2035-01-01T09:30:00.000Z' });
});

test('compact composer exposes its destination and start behavior without covering the destination', async () => {
  for (const copy of [
    { language: 'en', add: 'Add task', start: 'Add & start', work: 'Work', home: 'Home', to: 'To: ', starts: 'The new task starts immediately.', pause: 'Pause timer' },
    { language: 'ru', add: 'Добавить задачу', start: 'Добавить и запустить', work: 'Работа', home: 'Дом', to: 'В: ', starts: 'Новая задача начнётся сразу.', pause: 'Приостановить таймер' },
  ]) {
    await withPage(async (page) => {
      const title = page.getByRole('textbox', { name: copy.add, exact: true });
      const add = title.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      const destination = page.locator('[class*="workspaceDestination"]');

      await assert.doesNotReject(destination.waitFor());
      assert.equal(await destination.textContent(), `${copy.to}${copy.work}`, 'All exposes its effective destination before a task is created');
      assert.equal(await destination.getAttribute('title'), `${copy.to}${copy.work}`, 'the complete destination remains available when compact');
      const destinationId = await destination.getAttribute('id');
      assert.ok((await title.getAttribute('aria-describedby'))?.split(/\s+/).includes(destinationId), 'the title names the destination for assistive technology');

      const mode = page.locator('#task-mode-btn');
      const options = page.getByLabel(copy.language === 'ru' ? 'Показать параметры' : 'Show options', { exact: true });
      const [titleBox, destinationBox, modeBox, optionsBox, addBox] = await Promise.all([title.boundingBox(), destination.boundingBox(), mode.boundingBox(), options.boundingBox(), add.boundingBox()]);
      assert.ok(titleBox && destinationBox && modeBox && optionsBox && addBox, 'compact title, destination, controls, and submit are all rendered');
      assert.ok(destinationBox.y >= titleBox.y && destinationBox.y + destinationBox.height <= titleBox.y + titleBox.height, 'the destination shares the title row');
      assert.ok(titleBox.y + titleBox.height <= modeBox.y - 4 && titleBox.y + titleBox.height <= optionsBox.y - 4, 'the title row is separate from the compact mode actions');
      assert.ok(destinationBox.y + destinationBox.height <= modeBox.y - 4 && destinationBox.y + destinationBox.height <= optionsBox.y - 4, 'the destination cannot overlap the compact mode actions');
      assert.ok(titleBox.y + titleBox.height <= addBox.y - 4, 'the submit sits below the title row');
      assert.ok(destinationBox.y + destinationBox.height <= addBox.y - 4, 'the submit cannot cover the destination');
      assert.equal((await add.innerText()).trim(), copy.start, 'the enabled Timer exposes the full localized Add & start label');
      assert.equal(await add.locator('svg').count(), 0, 'the text submit contains no glyph');
      const behaviorIds = (await add.getAttribute('aria-describedby'))?.split(/\s+/) ?? [];
      assert.ok((await Promise.all(behaviorIds.map(async (id) => page.locator(`#${id}`).textContent()))).includes(copy.starts), 'the Add control describes that the new task will start immediately');

      await title.fill(`${copy.language} Enter workspace`);
      await title.press('Enter');
      const enterTask = page.getByText(`${copy.language} Enter workspace`, { exact: true });
      await enterTask.waitFor();
      assert.equal(await enterTask.count(), 1, 'Enter creates exactly one task');
      const enterRow = enterTask.locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
      assert.match(await enterRow.textContent(), new RegExp(copy.work), 'Enter creates into the displayed destination');
      await assert.doesNotReject(enterRow.getByRole('button', { name: copy.pause, exact: true }).waitFor());

      await page.getByRole('tab', { name: copy.home, exact: true }).click();
      const homeTab = page.getByRole('tab', { name: copy.home, exact: true });
      assert.equal(await homeTab.getAttribute('aria-selected'), 'true', 'the concrete list is visibly selected before submission');
      assert.equal(await destination.count(), 0, 'the compact All-only destination is removed when the selected list itself supplies the destination');

      await title.fill(`${copy.language} Click workspace`);
      await add.click();
      const clickTask = page.getByText(`${copy.language} Click workspace`, { exact: true });
      await clickTask.waitFor();
      assert.equal(await clickTask.count(), 1, 'pointer Add creates exactly one task');
      const clickRow = clickTask.locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
      assert.match(await clickRow.textContent(), new RegExp(copy.home), 'pointer Add creates into the displayed concrete list');
      await assert.doesNotReject(clickRow.getByRole('button', { name: copy.pause, exact: true }).waitFor());
    }, { viewport: { width: 390, height: 844 }, language: copy.language, clockTime: '2035-01-01T09:30:00.000Z' });
  }
});

test('an enabled duration start uses localized submit labels and behavior descriptions without glyphs', async () => {
  for (const copy of [
    { language: 'en', add: 'Add task', start: 'Add & start', plain: 'Add', options: 'Show options', closeOptions: 'Hide options', autoStart: 'Start immediately', timerMode: 'Timer mode', pomodoro: 'Pomodoro', deadline: 'Deadline', starts: 'The new task starts immediately.', withoutStarting: 'The new task is added without starting.', deadlineStarts: 'The deadline countdown starts.' },
    { language: 'ru', add: 'Добавить задачу', start: 'Добавить и запустить', plain: 'Добавить', options: 'Показать параметры', closeOptions: 'Свернуть параметры', autoStart: 'Запускать сразу', timerMode: 'Режим таймера', pomodoro: 'Помодоро', deadline: 'Дедлайн', starts: 'Новая задача начнётся сразу.', withoutStarting: 'Новая задача добавится без запуска.', deadlineStarts: 'Начнётся отсчёт до срока.' },
  ]) {
    await withPage(async (page) => {
      const add = page.getByRole('textbox', { name: copy.add, exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
      const description = async () => Promise.all(((await add.getAttribute('aria-describedby'))?.split(/\s+/) ?? []).map(async (id) => page.locator(`#${id}`).textContent()));
      const setAutoStart = async (enabled) => {
        await page.getByLabel(copy.options, { exact: true }).click();
        const autoStart = page.getByLabel(copy.autoStart, { exact: true });
        if (enabled) await autoStart.check();
        else await autoStart.uncheck();
        await page.locator('#task-composer-details').getByText(copy.closeOptions, { exact: true }).click();
      };
      const chooseLocalizedMode = async (label) => {
        await page.getByRole('button', { name: copy.timerMode, exact: true }).click();
        await page.getByRole('menuitem', { name: label, exact: true }).click();
      };

      assert.equal((await add.innerText()).trim(), copy.start, 'Timer with autostart on exposes the full localized Add & start label');
      assert.ok((await description()).includes(copy.starts), 'Timer with autostart on describes immediate start');
      assert.equal(await add.locator('svg').count(), 0, 'Timer submit has no glyph');

      await setAutoStart(false);
      assert.equal((await add.innerText()).trim(), copy.plain, 'Timer with autostart off exposes the full localized Add label');
      assert.ok((await description()).includes(copy.withoutStarting), 'Timer with autostart off describes no immediate start');

      await chooseLocalizedMode(copy.pomodoro);
      await setAutoStart(true);
      assert.equal((await add.innerText()).trim(), copy.start, 'Pomodoro with autostart on exposes the full localized Add & start label');
      assert.ok((await description()).includes(copy.starts), 'Pomodoro with autostart on describes immediate start');
      assert.equal(await add.locator('svg').count(), 0, 'Pomodoro submit has no glyph');

      await chooseLocalizedMode(copy.deadline);
      assert.equal((await add.innerText()).trim(), copy.plain, 'Deadline exposes the full localized Add label');
      assert.ok((await description()).includes(copy.deadlineStarts), 'Deadline retains its countdown behavior description');
      assert.equal((await description()).includes(copy.starts), false, 'Deadline never announces the immediate-start behavior');
      assert.equal(await add.locator('svg').count(), 0, 'Deadline submit has no glyph');
    }, { viewport: { width: 390, height: 844 }, language: copy.language, clockTime: '2035-01-01T09:30:00.000Z' });
  }
});

test('an explicit Home draft destination remains truthful when Work is the selected list', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const add = title.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
    await page.getByRole('tab', { name: 'Work', exact: true }).click();
    const workTab = page.getByRole('tab', { name: 'Work', exact: true });
    assert.equal(await workTab.getAttribute('aria-selected'), 'true', 'Work is the concrete selected list before the draft override');

    await page.getByLabel('Show options', { exact: true }).click();
    const options = page.getByRole('region', { name: 'Task options', exact: true });
    const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Home', exact: true }).click();
    await options.getByText('Hide options', { exact: true }).click();

    const descriptionIds = (await title.getAttribute('aria-describedby'))?.split(/\s+/) ?? [];
    const destinationId = (await Promise.all(descriptionIds.map(async (id) => ({ id, text: await page.locator(`#${id}`).textContent() }))))
      .find(({ text }) => text === 'To: Home')?.id;
    assert.ok(destinationId, 'the explicit Home draft keeps a dedicated accessible destination description');
    const destination = page.locator(`#${destinationId}`);
    await destination.waitFor({ state: 'visible' });
    assert.equal(await destination.textContent(), 'To: Home', 'the rendered composer destination names the explicit Home draft rather than selected Work');

    await title.fill('Explicit Home from Work');
    await add.click();
    const submittedTitle = 'Explicit Home from Work';
    const results = page.getByLabel('Matching tasks', { exact: true });
    assert.equal(await results.getByText(submittedTitle, { exact: true }).count(), 0, 'the explicit Home task is absent from the selected Work list');

    const homeTab = page.getByRole('tab', { name: 'Home', exact: true });
    await homeTab.click();
    assert.equal(await homeTab.getAttribute('aria-selected'), 'true', 'Home becomes the selected list for the explicit destination');
    const homeTask = results.getByText(submittedTitle, { exact: true });
    await homeTask.waitFor();
    assert.equal(await homeTask.count(), 1, 'exactly one explicit Home task is present after switching to Home');
    const row = homeTask.locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
    assert.match(await row.textContent(), /Home/, 'submission preserves the explicit Home destination despite the selected Work list');
  }, { viewport: { width: 390, height: 844 }, clockTime: '2035-01-01T09:30:00.000Z' });
});

async function openTimerBehaviorSettings(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('region', { name: 'Settings', exact: true });
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('button', { name: 'Timers', exact: true }).click();
  await settings.getByRole('tab', { name: 'Behavior', exact: true }).click();
  await settings.getByRole('tabpanel', { name: 'Behavior', exact: true }).waitFor({ state: 'visible' });
  return settings;
}

async function expectFocused(page, locator) {
  await page.waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
}
