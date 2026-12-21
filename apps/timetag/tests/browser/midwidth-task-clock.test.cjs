const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, { language = 'en', viewport = { width: 524, height: 820 } } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({
    viewport,
    locale: language === 'ru' ? 'ru-RU' : 'en-US',
    timezoneId: 'Asia/Tashkent',
  });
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
  await page.addInitScript((selectedLanguage) => localStorage.setItem('timetag-language', selectedLanguage), language);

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

async function settleViewport(page, width, height = 820) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function addFiveDayDuration(page, title) {
  const duration = page.getByRole('button', { name: /timer duration|время таймера/i });
  await duration.click();
  const picker = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(5 days|5 дн\.)$/ }) });
  await picker.getByRole('button', { name: /^(5 days|5 дн\.)$/ }).click();
  const titleInput = page.getByRole('textbox', { name: /Add task|Добавить задачу/ });
  await titleInput.fill(title);
  await titleInput.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

async function box(locator) {
  const result = await locator.boundingBox();
  assert.ok(result, 'expected a measurable visible element');
  return result;
}

async function assertNoOverflow(page, label) {
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    true,
    `${label} does not create horizontal document overflow`,
  );
}

test('mid-width task clock activates only from 525 through 640, clears an open tooltip on exit, and keeps the long title separate', async () => {
  await withPage(async (page) => {
    const title = 'A deliberately long task title that wraps without colliding with its compact time column';
    const row = await addFiveDayDuration(page, title);
    const clock = row.locator('[aria-describedby^="task-time-tooltip-"]');

    assert.equal(await row.getAttribute('data-midwidth-time'), null, '524px keeps the legacy clock outside the inclusive mid-width range');
    assert.equal(await clock.count(), 0, 'outside mid-width the visual clock is not added to keyboard tab order');

    for (const width of [525, 640]) {
      await settleViewport(page, width);
      await page.waitForFunction((element) => element.getAttribute('data-midwidth-time') === 'true', await row.elementHandle());
      const compactClock = row.locator('[aria-describedby^="task-time-tooltip-"]');
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      const titleNode = row.getByText(title, { exact: true });
      const [clockBox, titleBox, optionsBox] = await Promise.all([box(compactClock), box(titleNode), box(options)]);
      assert.match((await compactClock.textContent()).trim(), /^\d+d \d+h$/, `${width}px displays a scan-friendly day/hour clock`);
      assert.equal(overlaps(clockBox, titleBox), false, `${width}px time and long title do not overlap`);
      assert.equal(overlaps(clockBox, optionsBox), false, `${width}px time and row actions do not overlap`);
      await assertNoOverflow(page, `${width}px mid-width row`);
    }

    const doneAction = row.getByRole('button', { name: 'Mark as done', exact: true });
    await doneAction.focus();
    await page.keyboard.press('Tab');
    assert.equal(await clock.evaluate((element) => document.activeElement === element), true, 'keyboard Tab reaches the compact time anchor');
    const clockHandle = await clock.elementHandle();
    assert.ok(clockHandle, 'the compact clock anchor remains available for the resize-exit assertion');
    const tooltipId = await clock.getAttribute('aria-describedby');
    const tooltip = page.locator(`#${tooltipId}`);
    await tooltip.waitFor({ state: 'visible' });
    assert.match((await tooltip.textContent()).trim(), /\b\d+ seconds?$/, 'keyboard focus exposes the precise shared Tooltip through seconds');

    await settleViewport(page, 641);
    await page.waitForFunction((element) => element.getAttribute('data-midwidth-time') === null, await row.elementHandle());
    await tooltip.waitFor({ state: 'hidden' });
    assert.equal(await clockHandle.getAttribute('aria-describedby'), null, 'leaving the range removes the compact Tooltip relationship');
    assert.equal(await clockHandle.getAttribute('tabindex'), null, 'leaving the range removes the compact clock from Tab order');
    await page.keyboard.press('Tab');
    assert.equal(await clockHandle.evaluate((element) => document.activeElement === element), false, 'Tab continues away from the deactivated compact clock');
    await assertNoOverflow(page, '641px boundary');

    await settleViewport(page, 640);
    await page.waitForFunction((element) => element.getAttribute('data-midwidth-time') === 'true', await row.elementHandle());
    await settleViewport(page, 524);
    await page.waitForFunction((element) => element.getAttribute('data-midwidth-time') === null, await row.elementHandle());
    await assertNoOverflow(page, 'reverse live resize to 524px');
  });
});

test('mid-width clock localizes compact units in Russian and survives selection and manual-order controls without overflow', async () => {
  await withPage(async (page) => {
    const title = 'Длинная задача для проверки отдельной колонки времени';
    const row = await addFiveDayDuration(page, title);
    await addFiveDayDuration(page, 'Вторая задача для ручного порядка');
    await settleViewport(page, 600);
    await page.waitForFunction((element) => element.getAttribute('data-midwidth-time') === 'true', await row.elementHandle());
    const clock = row.locator('[aria-describedby^="task-time-tooltip-"]');
    assert.match((await clock.textContent()).trim(), /^\d+д \d+ч$/, 'Russian mid-width clock uses localized day/hour abbreviations');

    const more = page.getByRole('button', { name: 'Ещё', exact: true });
    await more.click();
    const moreSheet = page.getByRole('dialog', { name: 'Ещё', exact: true });
    await moreSheet.getByRole('button', { name: 'Выбрать задачи', exact: true }).click();
    await moreSheet.waitFor({ state: 'hidden' });
    await row.getByRole('checkbox').check();
    await assertNoOverflow(page, 'selection mode at 600px');

    await page.getByRole('button', { name: /^(Exit selection|Завершить выбор)$/ }).click();
    await more.and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: /^(Sort|Сортировка)/ }).click();
    await page.getByRole('menuitem', { name: /^(Edit order…|Изменить порядок…)$/ }).click();
    await row.getByRole('button', { name: /^(Move task:|Переместить задачу:)/ }).waitFor();
    await assertNoOverflow(page, 'manual-order mode at 600px');
  }, { language: 'ru', viewport: { width: 600, height: 820 } });
});
