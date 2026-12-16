const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003') throw new Error('Use an isolated loopback TimeTag server.');

async function withPage(run, viewport = { width: 1280, height: 800 }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('favicon.ico')) errors.push(message.text()); });
  await page.route('**/api/account/current', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally { await context.close(); await browser.close(); }
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  await page.getByText(title, { exact: true }).waitFor();
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

async function pinTask(page, title) {
  const row = await addTask(page, title);
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
  await page.getByRole('button', { name: /^Pinned · 1$/ }).click();
  const pinned = page.locator('#timetag-pinned-panel');
  await pinned.waitFor();
  return pinned;
}

function paintedStyle(element) {
  const style = getComputedStyle(element);
  return [style.backgroundColor, style.borderColor, style.color, style.boxShadow, style.opacity].join('|');
}

async function waitForPaint(page, locator, expected, changed) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const current = await locator.evaluate(paintedStyle);
    if ((changed && current !== expected) || (!changed && current === expected)) return current;
    await page.waitForTimeout(25);
  }
  assert.fail(changed ? 'hover paint did not differ from neutral paint' : 'pointer leave did not restore neutral paint');
}

async function assertVisibleSvg(locator, message) {
  const svg = locator.locator('svg[aria-hidden="true"]').first();
  assert.ok(await svg.count() > 0, `${message} exposes an SVG`);
  const metrics = await svg.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const painted = element.getBBox();
    return { width: rect.width, height: rect.height, opacity: Number(style.opacity), display: style.display, paintedWidth: painted.width, paintedHeight: painted.height };
  });
  assert.ok(metrics.width > 0 && metrics.height > 0 && metrics.opacity > 0 && metrics.display !== 'none', `${message} is visibly rendered`);
  assert.ok(metrics.paintedWidth > 0 && metrics.paintedHeight > 0, `${message} contains painted SVG geometry`);
}

test('full-row workspace creation selects the new workspace and composer Options retains it for the created task', async () => {
  await withPage(async page => {
    const tablist = page.getByRole('tablist', { name: 'Lists', exact: true });
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home']);
    const addWorkspace = page.getByRole('button', { name: 'Add list', exact: true });
    await addWorkspace.click();
    const name = page.getByRole('textbox', { name: 'List name', exact: true });
    await name.press('Enter');
    assert.equal(await name.evaluate((element) => document.activeElement === element), true, 'an empty workspace name keeps focus in its editable row');
    await page.keyboard.press('Escape');
    assert.equal(await addWorkspace.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to the add-workspace trigger');

    await addWorkspace.click();
    await name.fill('Studio');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const tab = page.getByRole('tab', { name: 'Studio', exact: true });
    assert.equal(await tab.getAttribute('aria-selected'), 'true', 'new workspace is selected through its complete row');
    assert.equal(await tab.evaluate((element) => document.activeElement === element), true, 'Create moves focus to the new workspace tab');
    assert.deepEqual(await tablist.getByRole('tab').allTextContents(), ['All', 'Work', 'Home', 'Studio'], 'creating a workspace retains the default workspace tabs');

    await page.getByRole('button', { name: 'Show options', exact: true }).click();
    const options = page.locator('#task-composer-details');
    const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Studio', exact: true }).click();
    assert.match(await workspace.textContent(), /Studio/, 'the Options panel retains the selected workspace');
    await page.getByRole('textbox', { name: 'Add task', exact: true }).fill('Studio task');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await page.getByText('Studio task', { exact: true }).waitFor();
  });
});

test('filter applies immediately, exposes count and close separately, while search and Pinned remain usable on a narrow viewport', async () => {
  await withPage(async page => {
    await addTask(page, 'Duration list task');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filters = page.getByRole('region', { name: 'Task filters', exact: true });
    await filters.waitFor();
    const mode = filters.getByRole('button', { name: /^Modes:/ });
    await mode.click();
    const modeMenu = page.getByRole('menu');
    const timerMode = modeMenu.getByRole('menuitemcheckbox', { name: 'Timer', exact: true });
    await timerMode.click();
    await assert.doesNotReject(filters.getByText('Matching: 1 of 1 tasks', { exact: true }).waitFor(), 'filter count reflects the single matching task');
    await timerMode.focus();
    await page.keyboard.press('Tab');
    await modeMenu.waitFor({ state: 'hidden' });
    const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
    await page.waitForFunction((element) => document.activeElement === element, await timeLeft.elementHandle());
    assert.equal(await timeLeft.evaluate((element) => document.activeElement === element), true, 'forward Tab from a Modes menu item closes the portal menu and reaches Time left');

    await mode.click();
    await modeMenu.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await modeMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await mode.elementHandle());
    assert.equal(await mode.evaluate((element) => document.activeElement === element), true, 'Escape closes the Mode menu and restores its trigger focus');
    await filters.getByRole('button', { name: 'Close filters', exact: true }).click();
    await filters.waitFor({ state: 'hidden' });
    await page.getByRole('textbox', { name: 'Search tasks', exact: true }).fill('Duration list');
    await page.getByText('Duration list task', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();

    const row = page.getByText('Duration list task', { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await sheet.getByRole('button', { name: 'Pin task', exact: true }).click();
    const pinnedToggle = page.getByRole('button', { name: /^Pinned · 1$/ });
    if (await pinnedToggle.getAttribute('aria-expanded') === 'false') await pinnedToggle.click();
    const pinned = page.locator('#timetag-pinned-panel');
    await pinned.waitFor();
    assert.match(await pinned.textContent(), /Duration list task/);
  }, { width: 390, height: 740 });
});

test('filtering away an inline reminder retains its dirty draft until explicit Cancel permits another task', async () => {
  await withPage(async page => {
    const visibleRow = await addTask(page, 'Reminder next task');
    const hiddenRow = await addTask(page, 'Reminder draft task');
    await hiddenRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    const title = editor.getByLabel('What would you like to remember?', { exact: true });
    const editorRow = editor.locator('xpath=ancestor::div[contains(@class, "reminderEditorRow")]');
    await assert.doesNotReject(editorRow.waitFor(), 'the inline editor has its own persistent list row');
    assert.equal(await Promise.all([hiddenRow.elementHandle(), editorRow.elementHandle(), visibleRow.elementHandle()]).then(async ([rowA, draftRow, rowB]) => page.evaluate(([a, editorHost, b]) => a.parentElement === editorHost.parentElement && b.parentElement === editorHost.parentElement && a.nextElementSibling === editorHost && editorHost.nextElementSibling === b, [rowA, draftRow, rowB])), true, 'the native list DOM order is task A, its editor, then task B');
    const editorClose = editorRow.getByRole('button').first();
    await editorClose.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await hiddenRow.evaluate((row) => row.contains(document.activeElement)), true, 'reverse Tab from the editor reaches task A, not task B');
    await page.keyboard.press('Tab');
    assert.equal(await editorClose.evaluate((button) => document.activeElement === button), true, 'forward Tab returns from task A to its editor before task B');
    await title.fill('Draft that becomes filtered');

    const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    await search.fill('Reminder next task');
    await hiddenRow.waitFor({ state: 'detached' });
    await assert.doesNotReject(editor.waitFor(), 'the hidden task keeps its editor mounted rather than discarding an unsaved draft');
    assert.equal(await title.inputValue(), 'Draft that becomes filtered', 'filtering preserves all dirty reminder fields');
    assert.equal(await search.evaluate((element) => document.activeElement === element), true, 'preserving a hidden draft keeps keyboard focus in the search field');

    await visibleRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    await page.waitForFunction((element) => document.activeElement === element, await title.elementHandle());
    assert.equal(await title.inputValue(), 'Draft that becomes filtered', 'another task action resumes the retained draft instead of silently replacing it');

    await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    await visibleRow.getByRole('button', { name: 'New reminder', exact: true }).click();
    const visibleEditor = page.getByRole('form', { name: 'New reminder', exact: true });
    await assert.doesNotReject(visibleEditor.waitFor(), 'after an explicit discard, a different visible task can open its editor');
    assert.equal(await visibleEditor.getByLabel('What would you like to remember?', { exact: true }).inputValue(), 'Reminder next task', 'a different task starts from its own task-derived reminder title, without leaking A’s draft');
  });
});

test('Task options uses a horizontal ellipsis and retains keyboard access through its compact sheet and desktop menu', async () => {
  for (const width of [373, 1136]) {
    await withPage(async page => {
      const title = `Ellipsis ${width}`;
      const row = await addTask(page, title);
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const glyph = options.locator('svg');
      const bounds = await glyph.evaluate((element) => {
        const { width: paintedWidth, height: paintedHeight } = element.getBBox();
        return { paintedWidth, paintedHeight };
      });
      assert.ok(bounds.paintedWidth > 0 && bounds.paintedHeight > 0, 'Task options exposes a painted SVG glyph');
      assert.ok(bounds.paintedWidth > bounds.paintedHeight, 'Task options uses a horizontal rather than vertical ellipsis glyph');

      await options.focus();
      await page.keyboard.press('Enter');
      const overlay = width <= 480
        ? page.getByRole('dialog', { name: 'Task actions', exact: true })
        : page.getByRole('menu');
      await overlay.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'hidden' });
      await page.waitForFunction((element) => document.activeElement === element, await options.elementHandle());
      assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'Escape returns focus to Task options from its ' + (width <= 480 ? 'compact action sheet' : 'desktop menu'));
    }, { width, height: 800 });
  }
});

test('pinned Start gives visible hover feedback without mutating the timer and restores its neutral state', async () => {
  await withPage(async page => {
    const pinned = await pinTask(page, 'Pinned hover task');
    const primary = pinned.getByRole('button', { name: /^(Start|Pause)$/ });
    await primary.waitFor();
    if (await primary.getByText('Pause', { exact: true }).count()) {
      await primary.click();
    }
    const start = pinned.getByRole('button', { name: 'Start', exact: true });
    await start.waitFor();
    assert.equal(await start.isEnabled(), true, 'the pinned primary Start control is enabled');
    await page.mouse.move(0, 0);
    await page.waitForFunction((element) => !element.matches(':hover'), await start.elementHandle());
    const neutral = await start.evaluate(paintedStyle);
    await start.hover();
    await page.waitForFunction((element) => element.matches(':hover'), await start.elementHandle());
    const hovered = await waitForPaint(page, start, neutral, true);
    assert.notEqual(hovered, neutral, 'hover supplies visible theme-aware feedback rather than silently retaining the neutral paint');
    assert.equal(await start.getByText('Start', { exact: true }).count(), 1, 'hover does not change the primary action to Pause');

    await page.mouse.move(0, 0);
    await page.waitForFunction((element) => !element.matches(':hover'), await start.elementHandle());
    assert.equal(await waitForPaint(page, start, neutral, false), neutral, 'pointer leave restores the neutral Start paint');
    assert.equal(await start.isEnabled(), true, 'hover does not disable the primary Start control');
  }, { width: 1136, height: 800 });
});

test('Modes keeps its labelled full-width menu, glyphs, and forward Tab path across desktop and compact widths', async () => {
  for (const width of [1136, 672, 390, 320]) {
    await withPage(async page => {
      await page.getByRole('button', { name: 'Filter', exact: true }).click();
      const filters = page.getByRole('region', { name: 'Task filters', exact: true });
      const mode = filters.getByRole('button', { name: /^Modes:/ });
      await assertVisibleSvg(mode, `Modes chevron at ${width}px`);
      await mode.click();
      const menu = page.getByRole('menu');
      await menu.waitFor({ state: 'visible' });
      const [triggerBox, menuBox] = await Promise.all([mode.boundingBox(), menu.boundingBox()]);
      assert.ok(triggerBox && menuBox, `Modes trigger and popup are measurable at ${width}px`);
      assert.ok(Math.abs(menuBox.width - triggerBox.width) <= 2, `Modes popup matches its trigger width at ${width}px`);
      const allModes = menu.getByRole('menuitem', { name: 'All modes', exact: true });
      const allModesTextBox = await allModes.getByText('All modes', { exact: true }).boundingBox();
      assert.ok(allModesTextBox && allModesTextBox.x - menuBox.x >= 8, `All modes keeps an 8px-or-greater inline inset at ${width}px`);
      const timer = menu.getByRole('menuitemcheckbox', { name: 'Timer', exact: true });
      assert.equal(await timer.getAttribute('aria-checked'), 'false', `Timer begins unchecked at ${width}px`);
      const timerCheckbox = timer.locator('span').first();
      const timerCheckboxMetrics = await timerCheckbox.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return { width: rect.width, height: rect.height, borderWidth: Number.parseFloat(style.borderTopWidth) };
      });
      assert.ok(timerCheckboxMetrics.width >= 12 && timerCheckboxMetrics.height >= 12 && timerCheckboxMetrics.borderWidth >= 1, `Timer has a visible unchecked square at ${width}px`);
      await assertVisibleSvg(allModes, `All modes selected check at ${width}px`);

      if (width === 390) {
        await timer.focus();
        await page.keyboard.press('Tab');
        await menu.waitFor({ state: 'hidden' });
        const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
        assert.equal(await timeLeft.evaluate((element) => document.activeElement === element), true, 'forward Tab retains the established Mode-menu to Time-left focus path');
        await mode.click();
        await menu.waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await mode.evaluate((element) => document.activeElement === element), true, 'Escape retains the established Mode-menu focus restoration');
      }

      if (width === 672) {
        await timer.click();
        assert.equal(await timer.getAttribute('aria-checked'), 'true', 'selecting Timer updates its checkbox state');
        await assertVisibleSvg(timer, 'Selected Timer check');
      }
    }, { width, height: 800 });
  }
});

test('time and reminder filters expose grouped, icon-backed choices without a separate urgency row and Reset clears real selections', async () => {
  await withPage(async page => {
    await addTask(page, 'Filter restoration task');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const filters = page.getByRole('region', { name: 'Task filters', exact: true });
    const timeLeft = filters.getByRole('combobox', { name: 'Time left', exact: true });
    await assertVisibleSvg(timeLeft, 'Time-left clock trigger');
    await timeLeft.click();
    const timeChoices = page.getByRole('listbox', { name: 'Time left', exact: true });
    await timeChoices.waitFor({ state: 'visible' });
    await timeChoices.getByText('Minutes left', { exact: true }).waitFor();
    await timeChoices.getByText('Percent remaining', { exact: true }).waitFor();
    await timeChoices.getByRole('option', { name: 'Time is up', exact: true }).click();
    await timeLeft.click();
    await timeChoices.waitFor({ state: 'visible' });
    const selectedTime = timeChoices.getByRole('option', { name: 'Time is up', selected: true });
    await selectedTime.waitFor();
    await assertVisibleSvg(selectedTime, 'Selected time-left check');
    await page.keyboard.press('Escape');

    await filters.getByRole('button', { name: 'Show extra filters', exact: true }).click();
    const reminders = filters.getByRole('combobox', { name: 'Reminders', exact: true });
    await assertVisibleSvg(reminders, 'Reminders bell trigger');
    assert.equal(await filters.getByText('Urgency levels', { exact: true }).count(), 0, 'extra filters no longer render a duplicate standalone Urgency levels row');
    await reminders.click();
    const reminderChoices = page.getByRole('listbox', { name: 'Reminders', exact: true });
    await reminderChoices.getByRole('option', { name: 'No reminders', exact: true }).click();
    assert.equal(await filters.getByRole('button', { name: 'Reset filters', exact: true }).isEnabled(), true, 'selecting real time and reminder filters enables Reset');
    await filters.getByRole('button', { name: 'Reset filters', exact: true }).click();
    await assert.doesNotReject(filters.getByText('Matching: 1 of 1 tasks', { exact: true }).waitFor(), 'Reset restores the unfiltered matching count');
    assert.match(await timeLeft.innerText(), /Any time left/, 'Reset restores the Time-left choice');
    assert.match(await reminders.innerText(), /Any reminders/, 'Reset restores the Reminder choice');
  }, { width: 1136, height: 820 });
});
