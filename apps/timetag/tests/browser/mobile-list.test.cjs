const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = new URL(process.env.TIMETAG_E2E_URL ?? 'about:blank');
if (baseUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname)
    || !baseUrl.port || baseUrl.port === '3003' || baseUrl.pathname !== '/'
    || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
  throw new Error('TIMETAG_E2E_URL must be a disposable HTTP loopback origin with an explicit port other than 3003.');
}

const readyAccount = { id: 'mobile-browser-fixture', name: 'Mobile Fixture', email: 'mobile@example.test', emailVerified: true };
const unavailableKey = 'GET /api/account/current 503';

async function withPage(run, { width = 390, height = 844, clock = false, account = 'guest', storedTasks = [] } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'en-US', hasTouch: true, serviceWorkers: 'block' });
    try {
      const diagnostics = [];
      let loadingRequested = false;
      let unavailableResponses = 0;
      let unavailableConsoleErrors = 0;
      let releaseLoading;
      const loadingGate = new Promise((resolve) => { releaseLoading = resolve; });
      const label = (request) => {
        const url = new URL(request.url());
        return `${request.method()} ${url.pathname}${url.search}`;
      };
      context.on('requestfailed', (request) => diagnostics.push(`Request failed: ${label(request)} (${request.failure()?.errorText})`));
      context.on('response', (response) => {
        if (response.status() < 400) return;
        const key = `${label(response.request())} ${response.status()}`;
        if (account === 'unavailable' && new URL(response.url()).origin === baseUrl.origin && key === unavailableKey) {
          unavailableResponses += 1;
        } else {
          diagnostics.push(`HTTP ${key}`);
        }
      });
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === baseUrl.origin && label(request) === 'GET /api/account/current') {
          if (account === 'loading') {
            loadingRequested = true;
            await loadingGate;
          }
          if (account === 'unavailable') {
            await route.fulfill({ status: 503, json: { error: 'unavailable' } });
          } else {
            await route.fulfill({ status: 200, json: { account: account === 'ready' ? readyAccount : null } });
          }
        } else if (url.origin === baseUrl.origin && request.method() === 'GET' && !url.pathname.startsWith('/api/')) {
          await route.fallback();
        } else {
          diagnostics.push(`Blocked unexpected route: ${url.origin} ${label(request)}`);
          await route.abort();
        }
      });
      await context.routeWebSocket('**/*', (socket) => {
        diagnostics.push(`Blocked unexpected WebSocket: ${new URL(socket.url()).origin}`);
        void socket.close();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => diagnostics.push(`Page error: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        if (account === 'unavailable' && message.location().url === new URL('/api/account/current', baseUrl).href
            && /^Failed to load resource: the server responded with a status of 503\b/.test(message.text())) {
          unavailableConsoleErrors += 1;
        } else {
          diagnostics.push(`Console error: ${message.text()}`);
        }
      });
      await page.addInitScript((tasks) => {
        localStorage.setItem('timetag-language', 'en');
        if (tasks.length) localStorage.setItem('timetag-tasks', JSON.stringify({ formatVersion: 1, tasks, reminders: [] }));
      }, storedTasks);
      if (clock) {
        await page.clock.install({ time: new Date('2035-01-01T00:00:00Z') });
        await page.clock.pauseAt(new Date('2035-01-01T00:00:01Z'));
      }
      try {
        await page.goto(baseUrl.href, { waitUntil: 'domcontentloaded' });
        await page.getByRole('textbox', { name: 'Add task', exact: true }).waitFor();
        await run(page, {
          assertLoading: () => assert.equal(loadingRequested, true, 'the account request is intercepted and still pending'),
          releaseLoading,
        });
        assert.deepEqual(diagnostics, [], 'no unexpected page, console, failed-request, or HTTP diagnostics');
        const expectedFailures = account === 'unavailable' ? 2 : 0;
        assert.equal(unavailableResponses, expectedFailures, 'only initial account load and menu refresh may return the fixture failure');
        assert.equal(unavailableConsoleErrors, expectedFailures, 'console agrees with the exact account responses');
      } finally {
        releaseLoading();
      }
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

const taskTitle = (page) => page.getByRole('textbox', { name: 'Add task', exact: true });
const results = (page) => page.getByLabel('Matching tasks', { exact: true });
const rows = (page) => results(page).locator('div[data-timer-mode]');
const disclosure = (page, count) => page.getByRole('button', { name: `Pinned · ${count}`, exact: true });
const pinned = (page) => page.getByRole('region', { name: 'Pinned', exact: true });

async function addTask(page, title, { startImmediately } = {}) {
  await taskTitle(page).fill(title);
  if (startImmediately !== undefined) {
    const options = page.locator('button[aria-controls="task-composer-details"]');
    await options.click();
    await page.getByRole('checkbox', { name: 'Start immediately', exact: true }).setChecked(startImmediately);
    await options.click();
  }
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  const row = rows(page).filter({ has: page.getByText(title, { exact: true }) });
  await row.waitFor();
  return row;
}

async function pinTask(page, row) {
  await row.getByRole('button', { name: 'Task options', exact: true }).click();
  const sheetAction = page.getByRole('dialog', { name: 'Task actions', exact: true }).getByRole('button', { name: 'Pin task', exact: true });
  const menuAction = page.getByRole('menuitem', { name: 'Pin task', exact: true });
  await sheetAction.or(menuAction).click();
}

test('AC1 and AC2: a pinned 30-minute timer fills from the left, pauses in place, and keeps its cursor and Undo', async () => {
  await withPage(async (page) => {
    const title = taskTitle(page);
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    const active = await addTask(page, 'Other pin', { startImmediately: false });
    assert.equal(await pinned(page).count(), 0, 'zero pins removes the entire Pinned section');
    await title.focus();
    await page.getByRole('button', { name: 'Show options', exact: true }).waitFor();
    await duration.click();
    await page.getByRole('button', { name: '30 min', exact: true }).click();
    const timerRow = await addTask(page, 'Thirty-minute pin', { startImmediately: false });
    await pinTask(page, timerRow);
    assert.equal(await disclosure(page, 1).getAttribute('aria-expanded'), 'false');
    assert.equal(await pinned(page).getByRole('progressbar').count(), 0, 'first visit shows only the collapsed disclosure');
    await pinTask(page, active);
    const toggle = disclosure(page, 2);
    await toggle.click();
    const panel = pinned(page);
    const next = panel.getByRole('button', { name: 'Next pinned task', exact: true });
    const previous = panel.getByRole('button', { name: 'Previous pinned task', exact: true });
    const heading = panel.getByRole('heading', { name: 'Thirty-minute pin', exact: true });
    if (!await heading.isVisible()) await next.click();
    await heading.waitFor();
    await panel.getByText(/^[12] of 2$/).waitFor();
    await panel.getByRole('button', { name: 'Start', exact: true }).click();
    const progress = panel.getByRole('progressbar');
    async function remaining(value, ratio) {
      await panel.getByText(value, { exact: true }).waitFor();
      await timerRow.getByText(value, { exact: true }).waitFor();
      assert.equal(await progress.getAttribute('aria-valuetext'), value, 'the line and both visible clocks share their remaining time');
      const percent = await progress.getAttribute('aria-valuenow');
      assert.ok(percent !== null && Math.abs(Number(percent) - ratio * 100) <= 1, `exposed remaining percent for ${value}`);
      const bar = await progress.evaluate((indicator) => {
        const [track, remainingRect] = indicator.querySelectorAll('rect');
        if (!track || !remainingRect) return null;
        const runway = track.getBoundingClientRect();
        const bright = remainingRect.getBoundingClientRect();
        const paint = getComputedStyle(remainingRect);
        return { width: runway.width, height: runway.height, fill: bright.width, left: bright.left - runway.left, color: paint.fill, visible: paint.visibility === 'visible' };
      });
      assert.ok(bar && bar.height > 0 && bar.height <= 6 && bar.width > bar.height * 20, 'the indicator is a thin horizontal track');
      assert.ok(Math.abs(bar.left) <= 1 && Math.abs(bar.fill / bar.width - ratio) <= 0.015, `painted portion for ${value} starts at the left and encodes remaining time`);
      assert.equal(bar.visible, ratio > 0, `the remaining fill is painted only above zero at ${value}`);
      return bar.color;
    }
    await remaining('30:00', 1);
    await page.clock.fastForward(618_000);
    const runningColor = await remaining('19:42', 1182 / 1800);
    assert.ok(runningColor && runningColor !== 'rgba(0, 0, 0, 0)', 'the running fill has visible paint');
    await panel.getByRole('button', { name: 'Pause', exact: true }).click();
    await panel.getByText('Paused', { exact: true }).waitFor();
    await next.click();
    await panel.getByRole('heading', { name: 'Other pin', exact: true }).waitFor();
    await previous.click();
    await heading.waitFor();
    await toggle.click();
    await next.waitFor({ state: 'hidden' });
    await toggle.click();
    await heading.waitFor();
    await page.clock.fastForward(60_000);
    const pausedColor = await remaining('19:42', 1182 / 1800);
    assert.notEqual(pausedColor, runningColor, 'paused paint changes while the visible boundary stays put');
    await panel.getByText('Paused', { exact: true }).waitFor();
    const resume = panel.getByRole('button', { name: /^(Start|Resume)$/ });
    for (const width of [320, 480, 481]) {
      await page.setViewportSize({ width, height: 844 });
      await remaining('19:42', 1182 / 1800);
      const pausedStatus = panel.getByText('Paused', { exact: true });
      const [statusBox, resumeBox] = await Promise.all([pausedStatus.boundingBox(), resume.boundingBox()]);
      assert.ok([statusBox, resumeBox].every((box) => box && box.x >= 0 && box.x + box.width <= width + 0.5), `paused status and Resume stay inside the viewport at ${width}px`);
    }
    await resume.click();
    await page.clock.fastForward(282_000);
    await remaining('15:00', 0.5);
    await page.setViewportSize({ width: 650, height: 844 });
    await remaining('15:00', 0.5);
    await page.setViewportSize({ width: 651, height: 844 });
    const ring = await progress.boundingBox();
    assert.ok(ring && Math.abs(ring.width - ring.height) <= 2 && ring.height > 6, '651px renders the retained ring');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.fastForward(900_000);
    await remaining('00:00', 0);
    await panel.getByRole('button', { name: /^Unpin / }).click();
    await disclosure(page, 1).waitFor();
    await next.waitFor({ state: 'hidden' });
    await panel.getByRole('button', { name: /^Unpin / }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await disclosure(page, 1).waitFor();
  }, { clock: true });
});

test('AC2: a stored deadline without interval length shows a live clock and no invented progress', async () => {
  const title = 'Deadline saved without a duration';
  await withPage(async (page) => {
    const row = rows(page).filter({ hasText: title });
    await row.waitFor();
    await pinTask(page, row);
    await disclosure(page, 1).click();
    const progress = pinned(page).getByRole('progressbar');
    for (const [width, elapsed, expected] of [[390, 0, '25:00'], [650, 60_000, '24:00'], [651, 60_000, '23:00']]) {
      await page.setViewportSize({ width, height: 844 });
      if (elapsed) await page.clock.fastForward(elapsed);
      await pinned(page).getByText(expected, { exact: true }).waitFor();
      await row.getByText(expected, { exact: true }).waitFor();
      assert.equal(await progress.getAttribute('aria-valuetext'), expected);
      assert.equal(await progress.getAttribute('aria-valuenow'), null, `stored deadline has no numeric fraction at ${width}px`);
      assert.equal(await progress.locator('rect').filter({ visible: true }).count(), width <= 650 ? 1 : 0, 'the mobile empty track has no painted remaining segment');
    }
  }, {
    clock: true,
    storedTasks: [{
      id: 'fixture-no-deadline-duration', title, workspace: 'work', status: 'active', timerMode: 'deadline', timerStatus: 'idle',
      remainingSec: 1500, originalDurationSec: 0, targetAt: '2035-01-01T00:25:01.000Z', createdAt: '2035-01-01T00:00:01.000Z',
      updatedAt: '2035-01-01T00:00:01.000Z', reminders: [],
    }],
  });
});
