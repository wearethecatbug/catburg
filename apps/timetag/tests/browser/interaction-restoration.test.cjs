const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, viewport, beforeLoad) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US', timezoneId: 'Asia/Tashkent' });
  const page = await context.newPage();
  const pageErrors = [];
  const failedRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  await page.route('**/api/account/current', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }),
  }));
  await page.addInitScript(() => localStorage.setItem('timetag-language', 'en'));
  if (beforeLoad) await beforeLoad(page);

  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

function visualState(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.borderColor, style.color, style.boxShadow, style.outlineStyle, style.outlineWidth, style.transform].join('|');
  });
}

async function settlePaint(page, control) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (control) {
    await control.evaluate(async (element) => {
      await Promise.allSettled(
        element.getAnimations()
          .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
          .map((animation) => animation.finished),
      );
    });
  }
}

async function resolvedThemeColor(locator, token) {
  return locator.evaluate((element, property) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${property})`;
    probe.hidden = true;
    element.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);
}

async function resolvedThemeMix(locator, expression) {
  return locator.evaluate((element, value) => {
    const probe = document.createElement('span');
    probe.style.color = value;
    probe.hidden = true;
    element.append(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  }, expression);
}

async function expectInteractivePaint(page, control, name) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(0, 0);
  await settlePaint(page);
  const rest = await visualState(control);
  await control.hover();
  await settlePaint(page);
  const hover = await visualState(control);
  assert.notEqual(hover, rest, `${name} has an observable hover state`);

  await page.mouse.move(0, 0);
  await settlePaint(page);
  await control.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await settlePaint(page);
  assert.equal(await control.evaluate((element) => element.matches(':focus-visible')), true, `${name} reaches actual keyboard :focus-visible state`);
  const focus = await visualState(control);
  const focusPaint = await control.evaluate((element) => {
    const style = getComputedStyle(element);
    return style.outlineStyle !== 'none' || style.outlineWidth !== '0px' || style.boxShadow !== 'none';
  });
  assert.equal(focusPaint, true, `${name} has a visible keyboard-focus outline or focus paint`);
  assert.notEqual(focus, hover, `${name} focus paint remains distinct from hover after the pointer leaves`);

  const controlBox = await control.boundingBox();
  assert.ok(controlBox, `${name} has a measurable press target`);
  await page.mouse.move(controlBox.x + (controlBox.width / 2), controlBox.y + (controlBox.height / 2));
  await page.mouse.down();
  const pressed = await visualState(control);
  assert.notEqual(pressed, hover, `${name} has an observable pressed state distinct from hover`);
  await page.mouse.move(1, 1);
  await page.mouse.up();
}

test('desktop row actions and planner controls expose distinct interaction and selected states', async () => {
  await withPage(async (page) => {
    const row = await addTask(page, 'Interaction restoration task');
    const completion = row.getByRole('button', { name: 'Mark as done', exact: true });
    const completionPaint = await completion.evaluate((element) => {
      const style = getComputedStyle(element);
      return { border: style.borderTopColor, color: style.color, background: style.backgroundColor };
    });
    assert.deepEqual({ border: completionPaint.border, color: completionPaint.color }, { border: 'rgb(116, 133, 127)', color: 'rgb(32, 104, 78)' }, 'Classic Light unchecked completion circle keeps the approved visible border and glyph');
    assert.match(completionPaint.background, /^rgba\(0,\s*0,\s*0,\s*0\)$/, 'Classic Light unchecked completion circle is transparent so the running-row surface shows through');
    await expectInteractivePaint(page, completion, 'row completion');
    await expectInteractivePaint(page, row.getByRole('button', { name: 'Pause timer', exact: true }), 'row timer');

    const statusFilters = page.locator('.timetag-status-filters');
    await statusFilters.waitFor();
    const statusFrame = await statusFilters.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        borderTopWidth: style.borderTopWidth,
        borderRightWidth: style.borderRightWidth,
        borderBottomWidth: style.borderBottomWidth,
        borderLeftWidth: style.borderLeftWidth,
        borderTopColor: style.borderTopColor,
        borderRightColor: style.borderRightColor,
        borderBottomColor: style.borderBottomColor,
        borderLeftColor: style.borderLeftColor,
      };
    });
    assert.deepEqual(statusFrame, {
      borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px',
      borderTopColor: 'rgb(225, 233, 228)', borderRightColor: 'rgb(225, 233, 228)', borderBottomColor: 'rgb(225, 233, 228)', borderLeftColor: 'rgb(225, 233, 228)',
    }, 'Classic Light uses the approved #e1e9e4 status-pill frame instead of the generic theme line');
    assert.equal(await statusFilters.locator(':scope > button.timetag-status-filter').count(), 3, 'the shared status frame encloses every task-status pill');

    const pause = row.getByRole('button', { name: 'Pause timer', exact: true });
    await pause.hover();
    await settlePaint(page, pause);
    assert.deepEqual(await pause.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    }), { background: 'rgb(24, 88, 63)', color: 'rgb(255, 255, 255)' }, 'Classic Light direct Pause hover uses #18583f with a white glyph');
    await page.mouse.down();
    await settlePaint(page, pause);
    assert.deepEqual(await pause.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    }), { background: 'rgb(16, 71, 48)', color: 'rgb(255, 255, 255)' }, 'Classic Light pressed Pause uses #104730 with a white glyph');
    await page.mouse.up();
    await row.getByRole('button', { name: 'Start timer', exact: true }).waitFor();
    const reminder = row.getByRole('button', { name: 'New reminder', exact: true });
    await reminder.waitFor();
    const reminderTint = await resolvedThemeMix(row, 'color-mix(in srgb, var(--tt-accent) 16%, var(--tt-surface))');
    const reminderAccent = await resolvedThemeColor(row, '--tt-accent');
    const reminderPaint = () => reminder.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    });

    await page.mouse.move(0, 0);
    await settlePaint(page, reminder);
    const reminderRest = await reminderPaint();
    await row.getByText('Interaction restoration task', { exact: true }).hover();
    await settlePaint(page, reminder);
    assert.equal(await reminder.evaluate((element) => element.matches(':hover')), false, 'the row-only probe stays off the reminder bell');
    const reminderRowHover = await reminderPaint();
    const rowBackground = await row.evaluate((element) => getComputedStyle(element).backgroundColor);

    await reminder.hover();
    await settlePaint(page, reminder);
    const reminderDirectHover = await reminderPaint();
    assert.equal(reminderDirectHover.background, reminderTint, 'direct reminder-bell hover uses the dedicated accent tint instead of the paused row gray');
    assert.equal(reminderDirectHover.color, reminderAccent, 'direct reminder-bell hover keeps the accent glyph');
    assert.notEqual(reminderDirectHover.background, rowBackground, 'direct reminder-bell hover remains visible over the paused task-row background');
    assert.notDeepEqual(reminderDirectHover, reminderRowHover, 'direct reminder-bell hover remains distinct from row-only hover');
    assert.notDeepEqual(reminderDirectHover, reminderRest, 'direct reminder-bell hover changes the bell paint from rest');

    const sort = page.getByRole('button', { name: /^Sort:/ });
    await sort.click();
    const sortMenu = page.getByRole('menu');
    await sortMenu.waitFor({ state: 'visible' });
    assert.equal(await sort.getAttribute('aria-expanded'), 'true', 'Sort reports its expanded state while its choices are visible');
    await page.keyboard.press('Escape');

    const filter = page.getByRole('button', { name: 'Filter', exact: true });
    await filter.click();
    const filters = page.getByRole('region', { name: 'Task filters', exact: true });
    await filters.waitFor();
    assert.equal(await filter.getAttribute('aria-expanded'), 'true', 'Filter reports its expanded state while its panel is visible');

    const modes = filters.getByRole('button', { name: /^Modes:/ });
    await modes.click();
    const modeMenu = page.getByRole('menu');
    const timer = modeMenu.getByRole('menuitemcheckbox', { name: 'Timer', exact: true });
    const timerRest = await visualState(timer);
    await timer.hover();
    await page.waitForTimeout(120);
    assert.notEqual(await visualState(timer), timerRest, 'an unselected Modes choice receives a distinct hover treatment');
    await timer.click();
    assert.equal(await timer.getAttribute('aria-checked'), 'true', 'selecting a Mode gives the chosen option an explicit semantic state');

    const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
    await timeLeft.click();
    const timeChoices = page.getByRole('listbox', { name: 'Time left', exact: true });
    const expired = timeChoices.getByRole('option', { name: 'Time is up', exact: true });
    const expiredRest = await visualState(expired);
    await expired.hover();
    await page.waitForTimeout(120);
    assert.notEqual(await visualState(expired), expiredRest, 'an unselected Time-left choice receives a distinct hover treatment');
    await expired.click();
    await timeLeft.click();
    assert.equal(await timeChoices.getByRole('option', { name: 'Time is up', selected: true }).count(), 1, 'the selected Time-left choice remains distinct from mere hover');
    await page.keyboard.press('Escape');

    const select = page.getByRole('button', { name: 'Select', exact: true });
    await select.click();
    const selectedActions = page.getByRole('group', { name: 'Selected task actions', exact: true });
    await selectedActions.waitFor();
    assert.equal(await select.getAttribute('aria-pressed'), 'true', 'Select reports that multi-select mode is active');
  }, { width: 1280, height: 800 }, (page) => page.addInitScript(() => localStorage.setItem('timetag-theme', 'classic-light')));
});

test('a non-running timer keeps neutral, row-hover, and direct-hover circle states distinct', async () => {
  await withPage(async (page) => {
    const title = 'Timer circle hover restoration task';
    const row = await addTask(page, title);
    const pause = row.getByRole('button', { name: 'Pause timer', exact: true });
    assert.deepEqual(await pause.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    }), { background: 'rgb(205, 235, 220)', color: 'rgb(20, 93, 67)' }, 'Classic Light running Pause uses #145d43 on #cdebdc');
    await pause.click();
    const start = row.getByRole('button', { name: 'Start timer', exact: true });
    await start.waitFor();

    const surface = await resolvedThemeColor(row, '--tt-surface');
    const accent = await resolvedThemeColor(row, '--tt-accent');
    const paint = () => start.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, border: style.borderTopColor };
    });

    await page.mouse.move(0, 0);
    await settlePaint(page, start);
    const rest = await paint();
    assert.equal(rest.background, 'rgb(237, 244, 239)', 'Classic Light paused Start uses #edf4ef at rest');

    await row.getByText(title, { exact: true }).hover();
    await settlePaint(page, start);
    assert.equal(await row.evaluate((element) => element.matches(':hover')), true, 'the task label establishes row hover');
    assert.equal(await start.evaluate((element) => element.matches(':hover')), false, 'the row-hover probe stays off the timer circle');
    const rowHover = await paint();
    assert.equal(rowHover.background, surface, 'row hover gives a non-running timer the light card surface instead of blending into the row');
    assert.equal(rowHover.border, accent, 'row hover gives a non-running timer the accent border');
    assert.notEqual(rowHover.background, rest.background, 'row-hover feedback remains distinct from the neutral timer circle');

    await start.hover();
    await settlePaint(page, start);
    const directHover = await paint();
    assert.equal(directHover.background, 'rgb(213, 237, 223)', 'Classic Light direct Start hover uses #d5eddf');
    assert.equal(directHover.border, 'rgb(89, 148, 123)', 'Classic Light direct Start hover uses its #59947b border');
    assert.equal(await start.evaluate((element) => getComputedStyle(element).color), 'rgb(18, 78, 55)', 'Classic Light direct Start hover uses #124e37');
    assert.notEqual(directHover.background, rowHover.background, 'direct Start hover remains distinct from row-hover feedback');
    assert.notEqual(directHover.background, rest.background, 'direct Start hover remains distinct from the neutral timer circle');

    await page.mouse.move(0, 0);
    await settlePaint(page, start);
    assert.deepEqual(await paint(), rest, 'leaving the row restores the original neutral non-running timer circle');
  }, { width: 1280, height: 800 }, (page) => page.addInitScript(() => localStorage.setItem('timetag-theme', 'classic-light')));
});

test('Airy Pink completion help remains readable over its gradient without changing other theme tooltip surfaces', async () => {
  await withPage(async (page) => {
    const row = await addTask(page, 'Airy Pink completion help');
    const completion = row.getByRole('button', { name: 'Mark as done', exact: true });
    const tooltipId = await completion.getAttribute('aria-describedby');
    assert.ok(tooltipId, 'the completion control describes its shared help text');
    const tooltip = page.locator(`#${tooltipId}`);

    const chooseTheme = async (name) => {
      await page.getByRole('button', { name: /^Change theme/ }).click();
      await page.getByRole('menuitemradio', { name, exact: true }).click();
    };
    const paint = () => tooltip.evaluate((element) => {
      const style = getComputedStyle(element);
      const channels = (value) => value.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number);
      const luminance = (value) => channels(value).map((channel) => {
        const normalized = channel / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
      }).reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const [first, second] = [luminance(style.backgroundColor), luminance(style.color)].sort((a, b) => b - a);
      return { background: style.backgroundColor, color: style.color, contrast: (first + 0.05) / (second + 0.05) };
    });
    const focusCompletion = async () => {
      await page.evaluate(() => document.activeElement?.blur());
      for (let attempt = 0; attempt < 24; attempt += 1) {
        await page.keyboard.press('Tab');
        if (await completion.evaluate((element) => document.activeElement === element)) return;
      }
      assert.fail('the completion control is keyboard reachable');
    };

    await chooseTheme('Airy Pink');
    const shell = page.locator('.timetag-shell[data-theme="airy-pink"]');
    assert.equal(await shell.evaluate((element) => getComputedStyle(element).backgroundImage.includes('gradient')), true, 'Airy Pink retains its header gradient behind completion help');

    await focusCompletion();
    await tooltip.waitFor({ state: 'visible' });
    const keyboardPaint = await paint();
    assert.match(keyboardPaint.background, /^rgb\(/, 'keyboard completion help has an opaque Airy Pink surface');
    assert.ok(keyboardPaint.contrast >= 4.5, `keyboard completion help text has at least 4.5:1 contrast (observed ${keyboardPaint.contrast.toFixed(2)}:1)`);
    await completion.blur();
    await tooltip.waitFor({ state: 'hidden' });
    await completion.hover();
    await tooltip.waitFor({ state: 'visible', timeout: 2_000 });
    assert.deepEqual(await paint(), keyboardPaint, 'pointer completion help keeps the same readable opaque Airy Pink surface');

    for (const theme of ['Classic Light', 'Classic Dark', 'Night Shift']) {
      await page.mouse.move(0, 0);
      await tooltip.waitFor({ state: 'hidden' });
      await chooseTheme(theme);
      await focusCompletion();
      await tooltip.waitFor({ state: 'visible' });
      const expected = {
        background: await resolvedThemeColor(completion, '--tt-header-background'),
        color: await resolvedThemeColor(completion, '--tt-header-text'),
      };
      const observed = await paint();
      assert.deepEqual({ background: observed.background, color: observed.color }, expected, `${theme} keeps the established shared tooltip surface`);
      await completion.blur();
    }
  }, { width: 1280, height: 800 });
});

test('task reminder creation uses the compact action sheet only when its direct bell is unavailable, and leaves one live scroll surface', async () => {
  for (const scenario of [
    { viewport: { width: 611, height: 945 }, directBell: true },
    { viewport: { width: 390, height: 844 }, directBell: false },
  ]) {
    await withPage(async (page) => {
      const title = `Inline reminder ${scenario.viewport.width}`;
      const row = await addTask(page, title);
      const directBell = row.getByRole('button', { name: 'New reminder', exact: true });
      if (scenario.directBell) {
        assert.equal(await directBell.isVisible(), true, 'the wider compact row keeps its direct reminder bell');
        await directBell.click();
      } else {
        assert.equal(await directBell.count(), 0, 'the very compact row does not retain a hidden duplicate reminder bell');
        await row.getByRole('button', { name: 'Task options', exact: true }).click();
        const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
        await sheet.getByRole('button', { name: 'New reminder', exact: true }).click();
      }

      const editor = page.getByRole('form', { name: 'New reminder', exact: true });
      await editor.waitFor();
      assert.match(await editor.getAttribute('id'), /^reminder-editor-/, 'the task action opens the real inline reminder editor');
      const scroll = await editor.evaluate((element) => {
        const scrollable = [];
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor);
          if (/(auto|scroll)/.test(style.overflowY) && ancestor.scrollHeight > ancestor.clientHeight) {
            const box = ancestor.getBoundingClientRect();
            scrollable.push({ bottom: box.bottom, scrollHeight: ancestor.scrollHeight, clientHeight: ancestor.clientHeight });
          }
        }
        return {
          count: scrollable.length,
          primary: scrollable[0],
          viewportBottom: window.innerHeight,
          documentHeight: document.documentElement.scrollHeight,
          documentClientHeight: document.documentElement.clientHeight,
          dock: [...document.querySelectorAll('nav[aria-label="Task tools"]')].map((dock) => {
            const box = dock.parentElement.getBoundingClientRect();
            return { top: box.top, bottom: box.bottom, height: box.height };
          }),
        };
      });
      assert.equal(scroll.count, 1, 'the inline editor has one primary vertical scrolling surface');
      assert.equal(scroll.dock.length, 1, 'a visible mobile task dock is present while the inline editor is open');
      assert.ok(Math.abs(scroll.dock[0].height - 56) <= 2, 'the mobile task dock consumes its 56px bottom track');
      assert.ok(Math.abs(scroll.dock[0].bottom - scroll.viewportBottom) <= 2, 'the mobile task dock stays anchored to the viewport bottom');
      assert.ok(Math.abs(scroll.primary.bottom - scroll.dock[0].top) <= 4, 'the sole scrolling surface reaches the visible top of the dock without a blank rail');
      assert.ok(scroll.documentHeight <= scroll.documentClientHeight, 'a visually empty feedback rail does not create a second document scrollbar');

      await editor.getByRole('textbox', { name: 'What would you like to remember?', exact: true }).fill(`Saved ${title}`);
      const save = editor.getByRole('button', { name: 'Save reminder', exact: true });
      await save.scrollIntoViewIfNeeded();
      await save.click();
      await editor.waitFor({ state: 'hidden' });

      if (scenario.directBell) {
        await row.getByRole('button', { name: 'Mark as done', exact: true }).click();
      } else {
        await row.getByRole('button', { name: 'Task options', exact: true }).click();
        await page.getByRole('dialog', { name: 'Task actions', exact: true }).getByRole('button', { name: 'Mark as done', exact: true }).click();
      }
      const receipt = page.locator('.timetag-toast-card').filter({ hasText: title });
      await receipt.waitFor();
      const undo = receipt.getByRole('button', { name: 'Undo', exact: true });
      assert.equal(await undo.isVisible(), true, 'completion exposes a live Undo action after the inline reminder is saved');
      await undo.click();
      await row.waitFor();
    }, scenario.viewport);
  }
});
