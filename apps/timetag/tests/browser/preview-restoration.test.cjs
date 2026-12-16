const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, viewport, { clockTime } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon.ico')) consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => failedRequests.push([request.method(), request.url()].join(' ')));
  await page.route('**/api/account/current', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }),
  }));
  await page.addInitScript(() => localStorage.setItem('timetag-language', 'en'));
  if (clockTime) await page.clock.install({ time: new Date(clockTime) });

  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(document.querySelector('time.timetag-header-date')?.getAttribute('datetime')));
    await run(page);
    assert.deepEqual(pageErrors, [], 'unexpected page errors: ' + pageErrors.join('\\n'));
    assert.deepEqual(consoleErrors, [], 'unexpected console errors: ' + consoleErrors.join('\\n'));
    assert.deepEqual(failedRequests, [], 'unexpected failed requests: ' + failedRequests.join('\\n'));
  } finally {
    await context.close();
    await browser.close();
  }
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

async function addDeadlineTask(page, title) {
  await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

async function pinTask(page, title) {
  const row = await addTask(page, title);
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
  await page.getByRole('button', { name: /^Pinned · 1$/ }).click();
  const panel = page.locator('#timetag-pinned-panel');
  await panel.waitFor({ state: 'visible' });
  return { panel, row };
}

function isPainted(color) {
  const rgba = color.match(/^rgba?\(([^)]+)\)$/);
  if (!rgba) return color !== 'transparent';
  const channels = rgba[1].split(',').map((channel) => Number(channel.trim()));
  return channels.length < 4 || channels[3] > 0;
}

async function visibleSheet(page) {
  const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
  await sheet.waitFor({ state: 'visible' });
  return sheet;
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

async function settleViewport(page, width, height = 820) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function box(locator) {
  const result = await locator.boundingBox();
  assert.ok(result, 'expected a measurable visible element');
  return result;
}

async function assertCircularTimerAction(locator, name) {
  const metrics = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height, radius: Number.parseFloat(getComputedStyle(element).borderRadius) };
  });
  assert.ok(Math.abs(metrics.width - metrics.height) <= 2, `${name} has a square hit area`);
  assert.ok(metrics.radius >= (Math.min(metrics.width, metrics.height) / 2) - 1, `${name} is visually circular above the very-narrow breakpoint`);
}

async function expectHoverPaint(page, locator, name) {
  const getPaint = () => locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.borderColor, style.color, style.boxShadow].join('|');
  });
  await page.mouse.move(0, 0);
  const rest = await getPaint();
  await locator.hover();
  await page.waitForTimeout(120);
  assert.notEqual(await getPaint(), rest, `${name} has visible hover feedback`);
}

test('desktop header and workspace strip share the composer column, while section navigation remains keyboard-operable and centered when compact', async () => {
  await withPage(async (page) => {
    const composer = page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]');
    const lists = page.getByRole('tablist', { name: 'Lists', exact: true });
    const status = page.locator('button').filter({ hasText: /Archived|Архив/ }).first();
    const [composerBox, listsBox, statusBox] = await Promise.all([composer.boundingBox(), lists.boundingBox(), status.boundingBox()]);
    assert.ok(composerBox && listsBox && statusBox, 'header, workspace strip, and composer are measurable');
    assert.ok(Math.abs(listsBox.x - composerBox.x) <= 12, 'workspace strip begins at the composer column edge on wide desktop');
    assert.ok(Math.abs((statusBox.x + statusBox.width) - (composerBox.x + composerBox.width)) <= 12, 'status strip ends at the composer column edge on wide desktop');

    const all = lists.getByRole('tab', { name: 'All', exact: true });
    assert.equal(await all.getAttribute('aria-selected'), 'true');
    assert.equal(isPainted(await all.evaluate((element) => getComputedStyle(element).backgroundColor)), true, 'selected workspace has a themed filled surface, not only an underline');
  }, { width: 2560, height: 900 });

  await withPage(async (page) => {
    const navigation = page.getByRole('navigation', { name: 'Planner sections', exact: true });
    const tasks = navigation.getByRole('button', { name: 'Tasks', exact: true });
    const reminders = navigation.getByRole('button', { name: 'Reminders', exact: true });
    const navBox = await navigation.boundingBox();
    assert.ok(navBox, 'compact header exposes the section navigation');
    assert.ok(Math.abs((navBox.x + (navBox.width / 2)) - 346) <= 42, 'compact second-row navigation is centered rather than left-pinned');

    await reminders.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('main', { name: 'Reminders', exact: true }).waitFor();
    assert.equal(await reminders.getAttribute('aria-current'), 'page', 'keyboard section switching activates Reminders');
    await tasks.click();
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    assert.equal(await tasks.getAttribute('aria-current'), 'page', 'returning to Tasks restores its current-page state');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'compact header does not cause horizontal overflow');
  }, { width: 692, height: 820 });
});

test('pinned timer keeps its compact circular control composition, reset is an icon action, and pin/unpin remains a distinct action', async () => {
  await withPage(async (page) => {
    const { panel, row } = await pinTask(page, 'Pinned compact timer');
    const ring = panel.getByRole('progressbar');
    const reset = panel.getByRole('button', { name: 'Reset', exact: true });
    const complete = panel.getByRole('button', { name: /^(Complete|Mark as done)$/ });
    await Promise.all([ring.waitFor(), reset.waitFor(), complete.waitFor()]);
    const [ringBox, completeBox, resetBox] = await Promise.all([ring.boundingBox(), complete.boundingBox(), reset.boundingBox()]);
    assert.ok(ringBox && completeBox && resetBox, 'pinned ring and compact actions are measurable');
    assert.ok(Math.abs(ringBox.width - ringBox.height) <= 4 && ringBox.width >= 72, 'pinned countdown is a square SVG ring');
    assert.ok(await ring.locator('circle').count() > 0, 'pinned countdown ring paints its circular progress geometry');
    assert.ok(completeBox.x >= ringBox.x + ringBox.width - 4 && resetBox.x >= ringBox.x + ringBox.width - 4, 'Complete and Reset form a compact column beside the pinned ring at tablet width');
    assert.equal(await reset.locator('svg').count() > 0, true, 'Reset uses an arrow icon rather than text-only decoration');
    assert.equal(await complete.isVisible(), true, 'Complete remains visible beside the compact pinned controls');

    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    assert.equal(await menu.getByRole('menuitem', { name: 'Unpin task', exact: true }).count(), 1, 'the pinned task exposes a distinct unpin action');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the 908px pinned layout remains readable without horizontal overflow');
  }, { width: 908, height: 900 });
});

test('the 970px Pinned header keeps disclosure, navigation and unpin integrated after collapse', async () => {
  await withPage(async (page) => {
    await pinTask(page, 'First integrated pin');
    const second = await addTask(page, 'Second integrated pin');
    await second.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();

    const disclosure = page.getByRole('button', { name: /^Pinned · 2$/ });
    await disclosure.waitFor();
    if (await disclosure.getAttribute('aria-expanded') === 'true') await disclosure.click();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false', 'the Pinned disclosure is explicitly collapsed before checking its integrated header');
    const previous = page.getByRole('button', { name: 'Previous pinned task', exact: true });
    const next = page.getByRole('button', { name: 'Next pinned task', exact: true });
    const unpin = page.getByRole('region', { name: 'Pinned', exact: true }).getByRole('button', { name: /^Unpin / });
    await Promise.all([previous.waitFor(), next.waitFor(), unpin.waitFor()]);
    const contentId = await disclosure.getAttribute('aria-controls');
    assert.ok(contentId, 'Pinned disclosure identifies the card body it controls');
    const pinnedContent = page.locator(`#${contentId}`);
    assert.equal(await pinnedContent.isVisible(), false, 'collapsing Pinned hides only its card body, not the matching task-list row');

    const [disclosureBox, previousBox, nextBox, unpinBox] = await Promise.all([box(disclosure), box(previous), box(next), box(unpin)]);
    for (const controlBox of [previousBox, nextBox, unpinBox]) {
      assert.ok(Math.abs(controlBox.y - disclosureBox.y) <= Math.max(disclosureBox.height, controlBox.height), 'collapsed Pinned controls remain in its header row');
    }
    assert.ok(disclosureBox.x < previousBox.x && previousBox.x < nextBox.x && nextBox.x < unpinBox.x, 'Pinned disclosure stays at the integrated left while arrows and unpin remain on the right');
    await expectHoverPaint(page, disclosure, 'Pinned disclosure');
    await expectHoverPaint(page, next, 'Pinned next arrow');
    await expectHoverPaint(page, unpin, 'Pinned unpin action');
  }, { width: 970, height: 840 });
});

test('narrow task actions use a focus-safe bottom sheet and its pin action mutates the actual task', async () => {
  for (const width of [360, 399, 430, 480]) {
    await withPage(async (page) => {
      const row = await addTask(page, 'Sheet action task ' + width);
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      await options.click();
      let sheet = await visibleSheet(page);
      for (const name of ['Mark as done', 'New reminder', 'Pin task', 'Reset timer']) {
        assert.equal(await sheet.getByRole('button', { name, exact: true }).count(), 1, 'sheet presents ' + name + ' at ' + width + 'px');
      }
      await sheet.getByRole('button', { name: 'Close', exact: true }).click();
      await sheet.waitFor({ state: 'hidden' });
      assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'closing the sheet restores focus to the ' + width + 'px originating ellipsis');

      await options.click();
      sheet = await visibleSheet(page);
      await sheet.getByRole('button', { name: 'Pin task', exact: true }).click();
      await sheet.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: /^Pinned · 1$/ }).waitFor({ state: 'visible' });
      assert.ok(await page.locator('#timetag-pinned-panel').getByText('Sheet action task ' + width, { exact: true }).count() >= 1, 'the bottom-sheet pin command changes the live pinned panel at ' + width + 'px');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the sheet has no narrow-screen horizontal overflow at ' + width + 'px');
    }, { width, height: 820 });
  }
});

test('Escape closes narrow task actions without losing its originating ellipsis or matching search', async () => {
  for (const width of [320, 360]) {
    await withPage(async (page) => {
      const title = 'Escape task ' + width;
      const row = await addTask(page, title);
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      await search.fill(title);
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      await options.click();
      const sheet = await visibleSheet(page);
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'Escape restores focus to the ' + width + 'px task ellipsis');
      assert.equal(await search.inputValue(), title, 'Escape keeps the ' + width + 'px matching search draft');
    }, { width, height: 820 });
  }
});

test('active task rows keep timer, title metadata, ellipsis and primary control in separate compact geometry', async () => {
  for (const width of [320, 360, 399, 430, 480]) {
    await withPage(async (page) => {
      const title = 'Active geometry ' + width;
      const row = await addTask(page, title);
      const timer = row.getByText(/^\d{1,2}:\d{2}(?::\d{2})?$/, { exact: true }).first();
      const titleNode = row.getByText(title, { exact: true });
      const metadata = row.getByText('Work', { exact: true }).first();
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const primary = row.getByRole('button', { name: /^(Start|Pause)( timer)?$/ });
      const [timerBox, titleBox, metadataBox, optionsBox, primaryBox] = await Promise.all([
        timer.boundingBox(), titleNode.boundingBox(), metadata.boundingBox(), options.boundingBox(), primary.boundingBox(),
      ]);
      assert.ok(timerBox && titleBox && metadataBox && optionsBox && primaryBox, 'all compact row controls are visible at ' + width + 'px');
      assert.equal(overlaps(timerBox, titleBox), false, 'timer and title do not overlap at ' + width + 'px');
      assert.equal(overlaps(timerBox, metadataBox), false, 'timer and metadata do not overlap at ' + width + 'px');
      assert.equal(overlaps(titleBox, optionsBox), false, 'title and ellipsis do not overlap at ' + width + 'px');
      assert.equal(overlaps(metadataBox, primaryBox), false, 'metadata and primary action do not overlap at ' + width + 'px');
      assert.equal(overlaps(primaryBox, optionsBox), false, 'primary action and ellipsis do not overlap at ' + width + 'px');
      assert.equal(overlaps(primaryBox, titleBox), false, 'primary action and title do not overlap at ' + width + 'px');
      assert.ok(timerBox.x + timerBox.width <= titleBox.x, 'timer remains left of the title at ' + width + 'px');
      assert.ok(titleBox.x + titleBox.width <= optionsBox.x || titleBox.x + titleBox.width <= primaryBox.x, 'title retains a separate center column at ' + width + 'px');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'active row has no horizontal document overflow at ' + width + 'px');
    }, { width, height: 820 });
  }
});

test('compact Deadline rows retain distinct time, title and ellipsis columns through 480px', async () => {
  for (const width of [399, 430, 480]) {
    await withPage(async (page) => {
      const title = 'Deadline geometry ' + width;
      const row = await addDeadlineTask(page, title);
      const titleNode = row.getByText(title, { exact: true });
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const deadlineTime = row.locator('div[title]').filter({ hasText: /Until due|Overdue/ }).first();
      const [titleBox, optionsBox, deadlineBox] = await Promise.all([titleNode.boundingBox(), options.boundingBox(), deadlineTime.boundingBox()]);
      assert.ok(titleBox && optionsBox && deadlineBox, 'Deadline row exposes its time, title and ellipsis at ' + width + 'px');
      assert.equal(overlaps(deadlineBox, titleBox), false, 'Deadline time does not overlap its title at ' + width + 'px');
      assert.equal(overlaps(titleBox, optionsBox), false, 'Deadline title does not overlap its ellipsis at ' + width + 'px');
      assert.ok(deadlineBox.x + deadlineBox.width <= titleBox.x, 'Deadline time remains in the leading compact column at ' + width + 'px');
      await options.click();
      const sheet = await visibleSheet(page);
      assert.equal(await sheet.getByRole('button', { name: 'Mark as done', exact: true }).count(), 1, 'Deadline ellipsis opens the compact action sheet at ' + width + 'px');
      await page.keyboard.press('Escape');
    }, { width, height: 820 });
  }
});

test('desktop Sort choices fill their whole popup row and accept a click on its trailing edge', async () => {
  await withPage(async (page) => {
    const sort = page.getByRole('button', { name: /^Sort:/ });
    await sort.click();
    const menu = page.getByRole('menu');
    const choices = menu.getByRole('menuitemradio');
    assert.ok(await choices.count() >= 2, 'Sort exposes multiple radio choices');
    const target = menu.getByRole('menuitemradio', { checked: false }).first();
    const expectedLabel = await target.textContent();
    const [menuBox, targetBox] = await Promise.all([menu.boundingBox(), target.boundingBox()]);
    assert.ok(menuBox && targetBox, 'Sort popup and an option are measurable');
    assert.ok(targetBox.width >= menuBox.width - 10, 'each Sort option fills the complete popup content row inside its inset');
    await page.mouse.click(targetBox.x + targetBox.width - 4, targetBox.y + (targetBox.height / 2));
    await menu.waitFor({ state: 'hidden' });
    await sort.click();
    const selected = menu.getByRole('menuitemradio', { checked: true });
    assert.equal(await selected.count(), 1, 'trailing-edge pointer click selects exactly one Sort option');
    assert.equal(await selected.textContent(), expectedLabel, 'trailing-edge pointer click selects its own row rather than the prior order');
  }, { width: 1136, height: 820 });
});

test('mobile task-sheet destructive and completion actions restore task-list results focus, while New reminder keeps editor focus', async () => {
  for (const action of ['Delete', 'Archive', 'Mark as done']) {
    await withPage(async (page) => {
      const title = action + ' fallback task';
      const row = await addTask(page, title);
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      await search.fill(title);
      await row.getByRole('button', { name: 'Task options', exact: true }).click();
      const sheet = await visibleSheet(page);
      await sheet.getByRole('button', { name: action, exact: true }).click();
      await row.waitFor({ state: 'detached' });
      const results = page.getByLabel('Matching tasks', { exact: true });
      await results.waitFor();
      await page.waitForFunction((element) => element === document.activeElement || element.contains(document.activeElement), await results.elementHandle());
      assert.equal(await results.evaluate((element) => element === document.activeElement || element.contains(document.activeElement)), true, action + ' restores focus to task-list results after its trigger unmounts');
    }, { width: 320, height: 820 });
  }

  await withPage(async (page) => {
    const title = 'New reminder mobile focus';
    const row = await addTask(page, title);
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    const sheet = await visibleSheet(page);
    await sheet.getByRole('button', { name: 'New reminder', exact: true }).click();
    const editor = page.getByRole('form', { name: 'New reminder', exact: true });
    const field = editor.getByLabel('What would you like to remember?', { exact: true });
    await field.waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction((element) => document.activeElement === element, await field.elementHandle());
    assert.equal(await field.evaluate((element) => document.activeElement === element), true, 'New reminder retains focus in its editor title rather than returning it to the hidden ellipsis');
  }, { width: 320, height: 820 });
});

test('selected mobile deadline rows keep their countdown, title, metadata, and ellipsis in separate tracks', async () => {
  for (const width of [320, 360]) {
    await withPage(async (page) => {
      const title = 'Selected deadline ' + width;
      await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
      const row = await addTask(page, title);
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      await row.getByRole('checkbox', { name: 'Select ' + title, exact: true }).check();
      const timer = row.locator(':scope > div[title]').locator('span').first();
      const titleNode = row.getByText(title, { exact: true });
      const metadata = row.getByText('Until due', { exact: true }).first();
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const [timerBox, titleBox, metadataBox, optionsBox] = await Promise.all([
        timer.boundingBox(), titleNode.boundingBox(), metadata.boundingBox(), options.boundingBox(),
      ]);
      assert.ok(timerBox && titleBox && metadataBox && optionsBox, 'selected deadline geometry is measurable at ' + width + 'px');
      assert.equal(overlaps(timerBox, titleBox), false, 'selected deadline timer and title do not overlap at ' + width + 'px');
      assert.equal(overlaps(timerBox, metadataBox), false, 'selected deadline timer and metadata do not overlap at ' + width + 'px');
      assert.equal(overlaps(titleBox, optionsBox), false, 'selected deadline title and ellipsis do not overlap at ' + width + 'px');
      assert.ok(timerBox.x + timerBox.width <= titleBox.x, 'selected deadline countdown remains left of title at ' + width + 'px');
    }, { width, height: 820 });
  }
});

test('Sort has an explicit compact trigger, selected choice paint and checkmark, and composer controls retain Options at compact widths', async () => {
  await withPage(async (page) => {
    const sort = page.getByRole('button', { name: /^Sort:/ });
    await sort.click();
    const menu = page.getByRole('menu');
    const selected = menu.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: 'Newest first' }).first();
    await selected.waitFor();
    assert.equal(isPainted(await selected.evaluate((element) => getComputedStyle(element).backgroundColor)), true, 'selected sort choice receives a visible filled state');
    assert.equal(await selected.locator('svg').count() > 0, true, 'selected sort choice carries a visible checkmark');
  }, { width: 1136, height: 820 });

  for (const width of [453, 454, 626]) {
    await withPage(async (page) => {
      const options = page.getByRole('button', { name: 'Show options', exact: true });
      assert.match((await options.innerText()).trim(), /Options/, 'Options keeps its label at the label threshold');
      const [timerBox, durationBox, optionsBox] = await Promise.all([
        page.getByRole('button', { name: 'Timer mode', exact: true }).boundingBox(),
        page.getByRole('button', { name: /Change timer duration/ }).boundingBox(),
        options.boundingBox(),
      ]);
      assert.ok(timerBox && durationBox && optionsBox, 'composer control group is measurable');
      assert.ok(Math.abs(timerBox.y - durationBox.y) <= 8 && Math.abs(durationBox.y - optionsBox.y) <= 8, 'Timer, duration, and Options stay together on the compact control row');
      assert.ok(optionsBox.x - (durationBox.x + durationBox.width) <= 24, 'Options follows duration without a stranded spacer');
    }, { width, height: 820 });
  }

  await withPage(async (page) => {
    const sort = page.getByRole('button', { name: /^Sort:/ });
    await sort.click();
    await page.getByRole('menu').locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: 'Newest first' }).first().waitFor();
  }, { width: 373, height: 820 });
});

test('in-page resizing preserves the compact composer grouping', async () => {
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const add = page.getByRole('button', { name: 'Add task', exact: true });
    const timer = page.locator('#task-mode-btn');
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    const options = page.getByRole('button', { name: 'Show options', exact: true });

    const assertCompactComposer = async (width) => {
      await settleViewport(page, width);
      const [titleBox, addBox, timerBox, durationBox, optionsBox, optionsIconBox] = await Promise.all([
        box(title), box(add), box(timer), box(duration), box(options), box(options.locator('svg[aria-hidden="true"]').first()),
      ]);
      assert.ok(Math.abs(titleBox.y - addBox.y) <= 8 && titleBox.x < addBox.x, `title and Add remain horizontally aligned at ${width}px`);
      assert.ok(Math.max(timerBox.y, durationBox.y, optionsBox.y) - Math.min(timerBox.y, durationBox.y, optionsBox.y) <= 8, `Timer, duration, and Options remain on one compact row at ${width}px`);
      assert.ok(durationBox.x - (timerBox.x + timerBox.width) >= 0 && durationBox.x - (timerBox.x + timerBox.width) <= 16, `Timer and duration keep a modest gap at ${width}px`);
      assert.ok(optionsBox.x - (durationBox.x + durationBox.width) >= 0 && optionsBox.x - (durationBox.x + durationBox.width) <= 16, `duration and Options keep a modest gap at ${width}px`);
      assert.ok(optionsIconBox.width >= 12 && optionsIconBox.height >= 12, `Options retains a visible icon at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `composer has no horizontal overflow at ${width}px`);
    };

    await assertCompactComposer(672);
    await assertCompactComposer(480);
    await settleViewport(page, 1136);
    const [desktopTitle, desktopAdd] = await Promise.all([box(title), box(add)]);
    assert.ok(Math.abs(desktopTitle.y - desktopAdd.y) <= 8 && desktopTitle.x < desktopAdd.x, 'resizing back to desktop restores the title and Add row');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'resizing back to desktop has no horizontal overflow');
  }, { width: 1136, height: 820 });
});

test('row timer actions are circular above the narrow breakpoint and retain 44px rounded-square targets below it', async () => {
  for (const width of [672, 1136]) {
    await withPage(async (page) => {
      const duration = page.getByRole('button', { name: /^Change timer duration/ });
      await duration.click();
      const picker = page.locator('[role="dialog"], dialog[open]').filter({
        has: page.getByRole('heading', { name: 'Set timer duration', exact: true }),
      });
      await picker.getByRole('button', { name: '5 min', exact: true }).click();
      const row = await addTask(page, `Circular row ${width}`);

      const pause = row.getByRole('button', { name: 'Pause timer', exact: true });
      await assertCircularTimerAction(pause, `Pause at ${width}px`);
      const pauseIcon = pause.locator('svg[aria-hidden="true"]:visible');
      assert.equal(await pauseIcon.getAttribute('fill'), 'currentColor', `Pause uses the approved filled glyph at ${width}px`);
      assert.equal(await pauseIcon.locator('rect[stroke="none"]').count(), 2, `Pause keeps two filled bars at ${width}px`);
      await pause.click();
      const start = row.getByRole('button', { name: 'Start timer', exact: true });
      await assertCircularTimerAction(start, `Start at ${width}px`);
      const startIcon = start.locator('svg[aria-hidden="true"]:visible');
      assert.equal(await startIcon.getAttribute('fill'), 'currentColor', `Start uses the approved filled glyph at ${width}px`);
      assert.equal(await startIcon.locator('path').getAttribute('d'), 'M8 5.8a.9.9 0 0 1 1.39-.75l9.2 6.2a.9.9 0 0 1 0 1.5l-9.2 6.2A.9.9 0 0 1 8 18.2Z', `Start retains its compact filled triangle at ${width}px`);
      await start.click();
      await page.clock.fastForward(6 * 60 * 1000);
      const restart = row.getByRole('button', { name: 'Restart timer', exact: true });
      await restart.waitFor();
      await assertCircularTimerAction(restart, `Restart at ${width}px`);
      const restartIcon = restart.locator('svg[aria-hidden="true"]:visible');
      assert.equal(await restartIcon.getAttribute('fill'), 'none', `Restart retains its outlined glyph at ${width}px`);
      assert.equal(await restartIcon.locator('path').getAttribute('d'), 'M20 8.5a8 8 0 1 0 .25 6M20 4.5v4h-4', `Restart retains its rounded contour at ${width}px`);
    }, { width, height: 820 }, { clockTime: '2026-12-16T12:00:00.000Z' });
  }

  for (const width of [360, 320]) {
    await withPage(async (page) => {
      const row = await addTask(page, `Narrow rounded-square timer ${width}`);
      const pause = row.getByRole('button', { name: 'Pause timer', exact: true });
      const metrics = await pause.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, radius: Number.parseFloat(getComputedStyle(element).borderRadius) };
      });
      assert.ok(metrics.width >= 44 && metrics.height >= 44, `very-narrow ${width}px timer action retains the 44px hit target`);
      assert.ok(Math.abs(metrics.width - metrics.height) <= 2, `very-narrow ${width}px timer action keeps a square hit area`);
      assert.ok(metrics.radius < (Math.min(metrics.width, metrics.height) / 2) - 1, `the ${width}px rounded-square remains distinct from tablet and desktop circles`);
      assert.equal(await pause.locator('svg[aria-hidden="true"]:visible').getAttribute('fill'), 'none', `very-narrow ${width}px Pause retains the approved outline glyph`);
    }, { width, height: 820 });
  }
});
