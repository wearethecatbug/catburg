const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, { viewport = { width: 1280, height: 800 } } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US' });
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
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click();
    await expectFocused(page, duration);
    assert.equal(await title.inputValue(), 'Keep this duration draft');
    }, { viewport });
  }
});

test('Deadline custom editor preserves seconds and closes inner then outer popup in keyboard order without duplicating it in Options', async () => {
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
    await picker.getByRole('button', { name: 'Set deadline', exact: true }).click();
    await expectFocused(page, custom);
    await custom.click();
    assert.equal(await picker.getByRole('textbox', { name: 'Date and time', exact: true }).inputValue(), '2030-11-09T08:07:06', 'the selected seconds remain part of the deadline value');
    // `task-deadline-date-time` is the documented picker launcher id.  The
    // editable panel is its sibling, so it intentionally is not queried from
    // the panel's dialog subtree.
    const innerTrigger = page.locator('#task-deadline-date-time');
    await innerTrigger.focus();
    await page.keyboard.press('Escape');
    assert.equal(await outer.isVisible(), true, 'first Escape from the nested trigger leaves deadline presets open');
    await expectFocused(page, custom);
    await page.keyboard.press('Escape');
    await expectFocused(page, deadline);

    await page.getByLabel('Show options', { exact: true }).click();
    const options = page.locator('#task-composer-details');
    await options.waitFor({ state: 'visible' });
    assert.equal(await options.getByRole('dialog', { name: 'Deadline date and time', exact: true }).count(), 0, 'exact date/time belongs only to the deadline picker');
    assert.equal(await options.getByRole('button', { name: 'Timer mode', exact: true }).count(), 0, 'mode belongs only to the composer control');
  });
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
    const workspace = options.getByRole('combobox', { name: 'List', exact: true });
    await workspace.click();
    await page.getByRole('option', { name: 'Home', exact: true }).click();

    await title.fill('   ');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    const error = page.locator('[role="alert"]').filter({ hasText: /\S/ });
    await error.waitFor();
    assert.equal(await title.getAttribute('aria-invalid'), 'true');
    assert.equal(await title.getAttribute('aria-describedby'), await error.getAttribute('id'));
    await expectFocused(page, title);
    assert.equal(await options.isVisible(), true, 'task Options remain open after title validation');
    assert.match(await workspace.textContent(), /Home/, 'the chosen workspace remains selected');
    assert.match(await duration.textContent(), /15 min/, 'the chosen duration remains selected');

    await title.fill('Retained composer task');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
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
    await page.getByRole('button', { name: 'Добавить задачу', exact: true }).click();
    await page.getByText('Введите название задачи.', { exact: true }).waitFor();
    await expectFocused(page, russianTitle);
  });
});

async function expectFocused(page, locator) {
  await page.waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
}
