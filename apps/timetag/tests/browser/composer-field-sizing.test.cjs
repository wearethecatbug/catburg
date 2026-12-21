const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, viewport) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  await page.addInitScript(() => localStorage.setItem('timetag-language', 'en'));

  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openOptions(page) {
  const trigger = page.getByRole('button', { name: 'Show options', exact: true });
  await trigger.click();
  const panel = page.locator('#task-composer-details');
  await panel.waitFor({ state: 'visible' });
  return panel;
}

async function metrics(locator) {
  const box = await locator.boundingBox();
  assert.ok(box, 'control is measurable');
  const computed = await locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return { fontSize: Number.parseFloat(style.fontSize), height: Number.parseFloat(style.height) };
  });
  return { ...box, ...computed };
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

function fitsViewport(box, viewport, label) {
  assert.ok(box.x >= -0.5, `${label} does not protrude beyond the left viewport edge`);
  assert.ok(box.x + box.width <= viewport.width + 0.5, `${label} does not protrude beyond the right viewport edge`);
}

test('desktop composer keeps the task entry primary while Search expands only for active search', async () => {
  const viewport = { width: 1248, height: 900 };
  await withPage(async (page) => {
    const title = page.getByRole('textbox', { name: 'Add task', exact: true });
    const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    const searchShell = search.locator('xpath=ancestor::div[contains(@class, "timetag-task-search")][1]');
    const options = await openOptions(page);
    const due = options.locator('#task-composer-date-time');
    const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
    const [titleBox, searchBox, searchShellBox, dueBox, workspaceBox] = await Promise.all([metrics(title), metrics(search), metrics(searchShell), metrics(due), metrics(workspace)]);

    assert.deepEqual([titleBox.fontSize, titleBox.height], [16, 44], 'task title is 16px in a 44px desktop field');
    assert.deepEqual([dueBox.fontSize, dueBox.height], [14, 42], 'Due date is 14px in a 42px desktop field');
    assert.deepEqual([workspaceBox.fontSize, workspaceBox.height], [14, 44], 'Workspace is 14px in a 44px desktop field');
    assert.equal(searchBox.fontSize, 14, 'Search text is 14px on desktop');
    assert.equal(searchShellBox.height, 44, 'Search shell is 44px high on desktop');
    assert.ok(dueBox.width <= 260.5 && workspaceBox.width <= 260.5, 'desktop Options fields never expand beyond their approved 260px columns');
    assert.ok(Math.abs(dueBox.width - workspaceBox.width) <= 1, 'the paired Options columns remain balanced');
    assert.ok(searchShellBox.width >= 280 && searchShellBox.width <= 360, 'idle desktop Search stays within the approved 280–360px range so task entry remains primary');
    await search.focus();
    await page.waitForTimeout(220);
    const focusedSearchBox = await metrics(searchShell);
    assert.ok(focusedSearchBox.width > searchShellBox.width, 'desktop Search expands only after it receives focus');
    await title.focus();
    await page.waitForTimeout(220);
    const blurredSearchBox = await metrics(searchShell);
    assert.ok(Math.abs(blurredSearchBox.width - searchShellBox.width) <= 1, 'desktop Search returns to its compact idle width after blur');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'desktop composer has no horizontal page overflow');
  }, viewport);
});

test('compact composer keeps readable touch fields, stacks Options, and keeps the date popup on-screen', async () => {
  for (const viewport of [{ width: 637, height: 820 }, { width: 320, height: 740 }]) {
    await withPage(async (page) => {
      const title = page.getByRole('textbox', { name: 'Add task', exact: true });
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      const searchShell = search.locator('xpath=ancestor::div[contains(@class, "timetag-task-search")][1]');
      const options = await openOptions(page);
      const due = options.locator('#task-composer-date-time');
      const workspace = options.getByRole('combobox', { name: 'Workspace', exact: true });
      const [titleBox, dueBox, workspaceBox] = await Promise.all([metrics(title), metrics(due), metrics(workspace)]);

      assert.deepEqual([titleBox.fontSize, titleBox.height], [16, 44], `task title remains a readable touch input at ${viewport.width}px`);
      assert.deepEqual([dueBox.fontSize, dueBox.height], [14, 44], `Due date keeps its compact trigger scale at ${viewport.width}px`);
      assert.deepEqual([workspaceBox.fontSize, workspaceBox.height], [14, 44], `Workspace keeps its compact trigger scale at ${viewport.width}px`);
      fitsViewport(dueBox, viewport, `Due date at ${viewport.width}px`);
      fitsViewport(workspaceBox, viewport, `Workspace at ${viewport.width}px`);
      if (viewport.width === 320) {
        assert.ok(workspaceBox.y >= dueBox.y + dueBox.height, '320px Options fields stack vertically instead of squeezing into overlapping columns');
      }

      await due.click();
      const calendar = page.getByRole('dialog', { name: 'Due date and time', exact: true });
      await calendar.waitFor({ state: 'visible' });
      const calendarBox = await calendar.boundingBox();
      assert.ok(calendarBox, `Due-date calendar is measurable at ${viewport.width}px`);
      fitsViewport(calendarBox, viewport, `Due-date calendar at ${viewport.width}px`);
      await page.keyboard.press('Escape');
      await calendar.waitFor({ state: 'hidden' });
      await page.waitForFunction((element) => document.activeElement === element, await due.elementHandle());
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await search.waitFor();
      const [searchBox, searchShellBox] = await Promise.all([metrics(search), metrics(searchShell)]);
      assert.equal(searchBox.fontSize, 16, `Search text remains readable at ${viewport.width}px`);
      assert.equal(searchShellBox.height, 44, `Search shell remains 44px high at ${viewport.width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `compact composer has no horizontal page overflow at ${viewport.width}px`);
    }, viewport);
  }
});

test('Search focus keeps its complete outer frame while accenting only the magnifier', async () => {
  await withPage(async (page) => {
    const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    const shell = search.locator('xpath=ancestor::div[contains(@class, "timetag-task-search")][1]');
    const glyph = shell.locator('svg').first();

    const rest = await Promise.all([
      shell.evaluate((element) => getComputedStyle(element).borderColor),
      glyph.evaluate((element) => getComputedStyle(element).color),
      search.evaluate((element) => getComputedStyle(element).color),
    ]);
    const accent = await resolvedThemeColor(shell, '--tt-accent');
    const focus = await resolvedThemeColor(shell, '--tt-focus');

    await search.focus();
    const focused = await Promise.all([
      shell.evaluate((element) => {
        const style = getComputedStyle(element);
        return { borderColor: style.borderColor, outlineWidth: style.outlineWidth };
      }),
      glyph.evaluate((element) => getComputedStyle(element).color),
      search.evaluate((element) => getComputedStyle(element).color),
    ]);

    assert.equal(focused[0].outlineWidth, '2px', 'Search focus preserves the 2px outer focus outline');
    assert.equal(focused[0].borderColor, focus, 'Search focus accents the complete outer frame');
    assert.equal(focused[1], accent, 'Search focus accents the magnifier with the resolved theme accent');
    assert.equal(focused[2], rest[2], 'Search focus does not recolor the typed text');

    await page.getByRole('textbox', { name: 'Add task', exact: true }).focus();
    assert.equal(await glyph.evaluate((element) => getComputedStyle(element).color), rest[1], 'blurring Search restores the neutral magnifier');
    assert.equal(await shell.evaluate((element) => getComputedStyle(element).borderColor), rest[0], 'blurring Search restores the neutral frame');
  }, { width: 1248, height: 900 });
});
