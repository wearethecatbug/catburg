const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = new URL(process.env.TIMETAG_E2E_URL ?? 'about:blank');
if (baseUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname)
    || !baseUrl.port || baseUrl.port === '3003' || baseUrl.pathname !== '/'
    || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
  throw new Error('TIMETAG_E2E_URL must be a disposable HTTP loopback origin with an explicit port other than 3003.');
}

async function withPage(run, viewport) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: 'en-US', hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  const diagnostics = [];
  page.setDefaultTimeout(8_000);
  page.on('pageerror', (error) => diagnostics.push(`Page error: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(`Console error: ${message.text()}`);
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseUrl.origin && request.method() === 'GET' && url.pathname === '/api/account/current') {
      await route.fulfill({ status: 200, json: { account: null } });
    } else if (url.origin === baseUrl.origin && request.method() === 'GET' && !url.pathname.startsWith('/api/')) {
      await route.fallback();
    } else {
      diagnostics.push(`Blocked unexpected route: ${request.method()} ${url.origin}${url.pathname}`);
      await route.abort();
    }
  });
  await page.addInitScript(() => localStorage.setItem('timetag-language', 'en'));
  try {
    await page.goto(baseUrl.href, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
    await run(page);
    assert.deepEqual(diagnostics, [], 'the isolated fixture has no unexpected console, page, or network errors');
  } finally {
    await context.close();
    await browser.close();
  }
}

const results = (page) => page.getByLabel('Matching tasks', { exact: true });
const rows = (page) => results(page).locator('div[data-timer-mode]');

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function contrastAgainstWhite(rgb, alpha) {
  const luminance = (channels) => channels.map((channel) => channel / 255).map((channel) => (
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  )).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const composited = rgb.map((channel) => channel * alpha + 255 * (1 - alpha));
  return (1.05) / (luminance(composited) + 0.05);
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const taskRow = rows(page).filter({ has: page.getByText(title, { exact: true }) }).first();
  await taskRow.waitFor();
  return taskRow;
}

async function expectFocus(locator, message) {
  await locator.page().waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
  assert.equal(await locator.evaluate((element) => document.activeElement === element), true, message);
}

test('AC1: completing a task never selects it, and selection never completes it', async () => {
  await withPage(async (page) => {
    const first = await addTask(page, 'Completion is not selection');
    const second = await addTask(page, 'Selection is not completion');

    const firstOptions = first.getByRole('button', { name: 'Task options', exact: true });
    await firstOptions.click();
    const firstActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await firstActions.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await firstActions.waitFor({ state: 'hidden' });
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor();
    assert.equal(await page.getByRole('group', { name: 'Selected task actions', exact: true }).count(), 0, 'completion does not enter bulk-selection mode');
    await undo.click();
    await firstOptions.waitFor();
    assert.equal(await page.getByRole('group', { name: 'Selected task actions', exact: true }).count(), 0, 'Undo restores the task without entering bulk-selection mode');

    const more = page.getByRole('navigation', { name: 'Task tools', exact: true }).getByRole('button', { name: 'More', exact: true });
    await more.click();
    await page.getByRole('dialog', { name: 'More', exact: true }).getByRole('button', { name: 'Select tasks', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const checkbox = second.getByRole('checkbox');
    await checkbox.check();
    await selection.getByText('1 / 2 selected', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Undo', exact: true }).count(), 0, 'bulk-selection alone does not complete a task');
    await selection.getByRole('button', { name: 'Exit selection', exact: true }).click();
    await selection.waitFor({ state: 'hidden' });
    await second.getByRole('button', { name: 'Task options', exact: true }).click();
    const secondActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await secondActions.getByRole('button', { name: 'Mark as done', exact: true }).waitFor();
    assert.equal(await secondActions.getByRole('button', { name: 'Mark as done', exact: true }).count(), 1, 'selection changes only checkbox state and leaves the task completable');
  }, { width: 390, height: 844 });
});

for (const width of [320, 390]) {
  test(`AC3: ${width}px task-actions sheet receives focus, closes with Escape, and restores its ellipsis`, async () => {
    await withPage(async (page) => {
      const taskRow = await addTask(page, `Menu focus ${width}`);
      const options = taskRow.getByRole('button', { name: 'Task options', exact: true });
      await options.click();
      const sheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
      await sheet.waitFor();
      const sheetElement = await sheet.elementHandle();
      assert.ok(sheetElement, 'the visible task-actions sheet has a DOM element');
      assert.equal(await page.getByRole('dialog').count(), 1, 'the compact interaction exposes only one task-actions sheet');
      await expectFocus(sheet.getByRole('button', { name: 'Mark as done', exact: true }), 'the first task action, not Close, receives focus');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await expectFocus(options, 'Escape returns focus to the ellipsis that opened the sheet');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate((element) => element.contains(document.activeElement), sheetElement), false, 'the hidden sheet and every descendant are outside the tab sequence');
    }, { width, height: 844 });
  });
}

test('AC2: the wide-row completion circle keeps a 20px visual, 44px hit target, and row action order', async (t) => {
  for (const [width, edge] of [[900, 0.06], [1280, 0.94]]) {
    await t.test(`${width}px`, async () => {
      await withPage(async (page) => {
        if (width === 1280) {
          await page.getByRole('button', { name: /^Change theme/ }).click();
          await page.getByRole('menuitemradio', { name: 'Airy Pink', exact: true }).click();
          await page.locator('.timetag-shell[data-theme="airy-pink"]').waitFor();
        }
        const title = `Direct completion ${width}`;
        const row = await addTask(page, title);
        const completion = row.getByRole('button', { name: 'Mark as done', exact: true });
        const start = row.locator('button[data-timer-action]');
        const options = row.getByRole('button', { name: 'Task options', exact: true });
        const titleNode = row.getByText(title, { exact: true });
        await Promise.all([completion.waitFor(), start.waitFor(), options.waitFor(), titleNode.waitFor()]);

        const [rowBox, completionBox, titleBox, startBox, optionsBox] = await Promise.all([
          row.boundingBox(), completion.boundingBox(), titleNode.boundingBox(), start.boundingBox(), options.boundingBox(),
        ]);
        assert.ok(rowBox && completionBox && titleBox && startBox && optionsBox, 'the complete row is measurable');
        assert.ok(rowBox.height >= 64 && rowBox.height <= 80, 'the desktop row retains its dense single-row height');
        assert.ok(completionBox.width >= 44 && completionBox.height >= 44, 'the completion action has a 44px by 44px hit target');
        assert.equal(overlaps(completionBox, titleBox), false, 'the completion action does not cover the task title');
        assert.equal(overlaps(completionBox, startBox), false, 'the completion action does not cover Start');
        assert.equal(overlaps(completionBox, optionsBox), false, 'the completion action does not cover task options');
        assert.ok(titleBox.width > 0 && titleBox.x + titleBox.width <= startBox.x, 'the title remains visibly reachable before the row actions');

        const marker = await completion.evaluate((element) => {
          const read = (node, pseudo) => {
            const style = getComputedStyle(node, pseudo);
            const rect = node.getBoundingClientRect();
            const width = pseudo ? Number.parseFloat(style.width) : rect.width;
            const height = pseudo ? Number.parseFloat(style.height) : rect.height;
            const painted = Number.parseFloat(style.borderTopWidth) > 0 ? style.borderTopColor : style.stroke;
            const color = painted.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
            const alpha = color.length >= 4 ? color[3] : 1;
            return {
              width,
              height,
              circular: node instanceof SVGCircleElement || Number.parseFloat(style.borderRadius) >= (Math.min(width, height) / 2) - 1,
              painted,
              color,
              alpha,
            };
          };
          return [element, ...element.querySelectorAll('*')].flatMap((node) => [read(node), read(node, '::before'), read(node, '::after')])
            .find(({ width, height, circular, painted, color, alpha }) => circular && Math.abs(width - height) <= 1 && width >= 19 && width <= 21
              && painted !== 'none' && painted !== 'transparent' && color.length >= 3 && alpha > 0);
        });
        assert.ok(marker, 'the visible completion marker is a painted 20px circle rather than an enlarged glyph');

        await completion.focus();
        let sawStart = false;
        for (let index = 0; index < 8; index += 1) {
          await page.keyboard.press('Tab');
          if (await start.evaluate((element) => document.activeElement === element)) sawStart = true;
          if (await options.evaluate((element) => document.activeElement === element)) break;
        }
        assert.equal(sawStart, true, 'Tab reaches Start after completion within the active row');
        assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'Tab eventually reaches task options without leaving the row');

        if (width === 1280) {
          const contrast = contrastAgainstWhite(marker.color.slice(0, 3), marker.alpha);
          assert.ok(contrast >= 3, `Airy Pink resting #958494 completion ring contrasts with white at least 3:1 after alpha compositing (observed ${contrast.toFixed(2)}:1)`);
        }

        await page.mouse.click(completionBox.x + completionBox.width * edge, completionBox.y + completionBox.height / 2);
        await page.getByRole('button', { name: 'Undo', exact: true }).waitFor();
        await row.waitFor({ state: 'detached' });
        assert.equal(await page.getByRole('dialog', { name: 'Task actions', exact: true }).count(), 0, 'an edge click completes only its own task and never opens the ellipsis menu');
      }, { width, height: 844 });
    });
  }
});

test('525px constrained manual order keeps the final move grip above the completion control', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Constrained manual first');
    await addTask(page, 'Constrained manual last');

    const list = results(page);
    const constrained = await list.evaluate((element) => {
      element.style.width = '476px';
      return { width: element.getBoundingClientRect().width, containerName: getComputedStyle(element).containerName };
    });
    assert.equal(constrained.width, 476, 'the 525px viewport reaches the approved under-480px task-list container width');
    assert.equal(constrained.containerName, 'timetag-task-list', 'the constrained width is applied to the named task-list query container');

    const sort = page.getByRole('button', { name: /^Sort(?: tasks)?:/ });
    await sort.click();
    await page.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    await sort.click();
    await page.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();

    const finalRow = rows(page).filter({ has: page.locator('[data-order-grip]') }).last();
    await finalRow.waitFor();
    const finalGrip = finalRow.locator('[data-order-grip]');
    const [gripBox, completionBox] = await Promise.all([
      finalGrip.boundingBox(),
      finalRow.getByRole('button', { name: 'Mark as done', exact: true }).boundingBox(),
    ]);
    assert.ok(gripBox && completionBox, 'the constrained final move grip and completion control are measurable');
    assert.equal(overlaps(gripBox, completionBox), false, 'the constrained manual-order grip does not overlap completion');
    const hitTarget = await finalGrip.evaluate((element, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return Boolean(hit && element.contains(hit));
    }, { x: gripBox.x + gripBox.width - 1, y: gripBox.y + gripBox.height / 2 });
    assert.equal(hitTarget, true, 'the final grip owns its right-edge pixel before the real pointer interaction');
    await page.mouse.click(gripBox.x + gripBox.width - 1, gripBox.y + gripBox.height / 2);
    await page.getByRole('dialog', { name: 'Move task', exact: true }).waitFor();
  }, { width: 525, height: 844 });
});

test('921px large-text pinned rail keeps manual-order grip hit testing separate from completion', async () => {
  await withPage(async (page) => {
    const pinnedTask = await addTask(page, 'Pinned large-text task');
    await addTask(page, 'Large-text manual middle');
    await addTask(page, 'Large-text manual final');

    await pinnedTask.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
    const pinnedToggle = page.getByRole('button', { name: /^Pinned · 1$/, exact: true });
    if (await pinnedToggle.getAttribute('aria-expanded') === 'false') await pinnedToggle.click();
    await page.locator('#timetag-pinned-panel').waitFor();
    await page.evaluate(() => { document.documentElement.style.fontSize = '20px'; });

    const list = results(page);
    const constrained = await list.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      containerName: getComputedStyle(element).containerName,
      viewportWidth: window.innerWidth,
    }));
    assert.ok(constrained.viewportWidth > 640, 'the pinned-rail regression runs above the compact viewport breakpoint');
    assert.ok(constrained.width <= 480, 'the expanded pinned rail and standard large text constrain the named task list to its narrow container branch');
    assert.equal(constrained.containerName, 'timetag-task-list', 'the measured constrained list is the task-list query container');

    const sort = page.getByRole('button', { name: /^Sort(?: tasks)?:/ });
    await sort.click();
    await page.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();

    const finalRow = rows(page).filter({ has: page.locator('[data-order-grip]') }).last();
    const finalGrip = finalRow.locator('[data-order-grip]');
    await finalGrip.scrollIntoViewIfNeeded();
    const [gripBox, completionBox] = await Promise.all([
      finalGrip.boundingBox(),
      finalRow.getByRole('button', { name: 'Mark as done', exact: true }).boundingBox(),
    ]);
    assert.ok(gripBox && completionBox, 'the scrolled final order grip and its row completion control are measurable');
    assert.equal(overlaps(gripBox, completionBox), false, 'the large-text pinned-rail grip does not overlap completion in its own row');
    const hitTarget = await finalGrip.evaluate((element, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return Boolean(hit && element.contains(hit));
    }, { x: gripBox.x + gripBox.width - 1, y: gripBox.y + gripBox.height / 2 });
    assert.equal(hitTarget, true, 'the scrolled final grip owns its right-edge pixel before the real pointer interaction');
    await page.mouse.click(gripBox.x + gripBox.width - 1, gripBox.y + gripBox.height / 2);
    await page.getByRole('dialog', { name: 'Move task', exact: true }).waitFor();
  }, { width: 921, height: 900 });
});
