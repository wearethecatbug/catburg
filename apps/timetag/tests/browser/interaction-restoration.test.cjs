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
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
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

async function settlePaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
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
    await expectInteractivePaint(page, row.getByRole('button', { name: 'Mark as done', exact: true }), 'row completion');
    await expectInteractivePaint(page, row.getByRole('button', { name: 'Pause timer', exact: true }), 'row timer');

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
        };
      });
      assert.equal(scroll.count, 1, 'the inline editor has one primary vertical scrolling surface');
      assert.ok(scroll.primary.bottom >= scroll.viewportBottom - 4, 'the primary scroll surface reaches the viewport instead of reserving an empty feedback rail');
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
