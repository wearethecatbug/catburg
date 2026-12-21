const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1248, height: 900 }, locale: 'en-US', timezoneId: 'Asia/Tashkent' });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon.ico')) consoleErrors.push(message.text());
  });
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
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function row(page, title) {
  return page.getByText(title, { exact: true }).locator('xpath=ancestor::div[@data-timer-mode][1]');
}

async function addTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const task = row(page, title);
  await task.waitFor();
  return task;
}

async function openSort(page) {
  const trigger = page.getByRole('button', { name: /^Sort(?: tasks)?:/ });
  await trigger.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  return { trigger, menu };
}

async function expectFocused(page, locator, message) {
  await locator.waitFor();
  await page.waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
  assert.equal(await locator.evaluate((element) => document.activeElement === element), true, message);
}

test('My order restores saved order without handles; Edit order begins editing only after selection exits', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Manual first');
    await addTask(page, 'Manual second');

    await page.getByRole('button', { name: 'Select', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    await selection.waitFor();
    const whileSelecting = await openSort(page);
    const blockedEdit = whileSelecting.menu.getByRole('menuitem', { name: 'Edit order…', exact: true });
    assert.equal(await blockedEdit.isDisabled(), true, 'Edit order is unavailable while task selection is active');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Exit selection', exact: true }).click();
    await selection.waitFor({ state: 'hidden' });

    const manual = await openSort(page);
    await manual.menu.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    assert.match(await manual.trigger.textContent(), /My order/, 'My order becomes the selected sort');
    assert.equal(await page.locator('[data-order-grip]').count(), 0, 'selecting My order alone does not enter edit mode');

    const edit = await openSort(page);
    await edit.menu.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();
    const firstGrip = page.locator('[data-order-grip]').first();
    await expectFocused(page, firstGrip, 'Edit order focuses the first visible move grip');
    const reselectMyOrder = await openSort(page);
    await reselectMyOrder.menu.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    assert.equal(await page.locator('[data-order-grip]').count(), 2, 'reselecting My order while editing leaves the move grips available');
  });
});

test('Edit order retains the My order page and Finish or Done return focus to Sort', async () => {
  await withPage(async (page) => {
    for (let number = 1; number <= 12; number += 1) await addTask(page, `Paged manual task ${number}`);

    const selectMyOrder = await openSort(page);
    await selectMyOrder.menu.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    const next = page.getByRole('button', { name: 'Next page', exact: true });
    await next.click();
    await page.getByRole('status').filter({ hasText: 'Page 2 of 2' }).waitFor();

    const edit = await openSort(page);
    await edit.menu.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Page 2 of 2' }).waitFor();
    await expectFocused(page, page.locator('[data-order-grip]').first(), 'entering Edit order preserves page 2 and focuses its first grip');

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.getByText('Editing order', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-order-grip]').count(), 0, 'Done leaves edit mode');
    const afterDone = page.getByRole('button', { name: /^Sort(?: tasks)?: My order$/ });
    await expectFocused(page, afterDone, 'Done restores keyboard focus to Sort while retaining My order');

    const reenter = await openSort(page);
    await reenter.menu.getByRole('menuitem', { name: 'Edit order…', exact: true }).click();
    const finish = await openSort(page);
    await finish.menu.getByRole('menuitem', { name: 'Finish editing order', exact: true }).click();
    await page.getByText('Editing order', { exact: true }).waitFor({ state: 'hidden' });
    await expectFocused(page, finish.trigger, 'Finish editing order restores keyboard focus to Sort');
  });
});

test('Edit order rejects an ordinary singleton but remains available from a singleton View completed scope', async () => {
  await withPage(async (page) => {
    const first = await addTask(page, 'Transient first');
    await addTask(page, 'Transient second');
    await addTask(page, 'Transient third');

    const editWithMany = await openSort(page);
    await editWithMany.menu.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    const singletonFilter = page.getByRole('textbox', { name: 'Search tasks', exact: true });
    await singletonFilter.fill('Transient first');
    const singletonMenu = await openSort(page);
    assert.equal(
      await singletonMenu.menu.getByRole('menuitem', { name: 'Edit order…', exact: true }).isDisabled(),
      true,
      'Edit order is disabled when only one displayed task is orderable',
    );
    await page.keyboard.press('Escape');
    await singletonFilter.fill('');

    const preexistingCompleted = row(page, 'Transient second');
    await preexistingCompleted.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await page.locator('.timetag-toast-card').filter({ hasText: '“Transient second” moved to Completed' }).waitFor();
    await first.getByRole('button', { name: 'Mark as done', exact: true }).click();
    const receipt = page.locator('.timetag-toast-card').filter({ hasText: '“Transient first” moved to Completed' });
    await receipt.getByRole('button', { name: 'View completed tasks', exact: true }).click();
    await first.waitFor();
    await row(page, 'Transient second').waitFor({ state: 'hidden' });

    const scopedMenu = await openSort(page);
    const availableEdit = scopedMenu.menu.getByRole('menuitem', { name: 'Edit order…', exact: true });
    assert.equal(await availableEdit.isDisabled(), false, 'a singleton View completed scope does not disable entry to its underlying eligible Completed page');
    await availableEdit.click();
    await preexistingCompleted.waitFor();
    assert.equal(await page.locator('[data-order-grip]').count(), 2, 'entering from View completed clears the singleton scope and exposes both eligible Completed tasks');
  });
});
