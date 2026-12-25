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

async function withPage(run, { width = 390, height = 844, clock = false, account = 'guest', storedTasks = [], language = 'en', theme = 'classic-light' } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
      const context = await browser.newContext({ viewport: { width, height }, locale: language === 'ru' ? 'ru-RU' : 'en-US', hasTouch: true, serviceWorkers: 'block' });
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
      await page.addInitScript(({ tasks, language: initialLanguage, theme: initialTheme }) => {
        localStorage.setItem('timetag-language', initialLanguage);
        localStorage.setItem('timetag-theme', initialTheme);
        if (tasks.length) localStorage.setItem('timetag-tasks', JSON.stringify({ formatVersion: 1, tasks, reminders: [] }));
      }, { tasks: storedTasks, language, theme });
      if (clock) {
        await page.clock.install({ time: new Date('2035-01-01T00:00:00Z') });
        await page.clock.pauseAt(new Date('2035-01-01T00:00:01Z'));
      }
      try {
        await page.goto(baseUrl.href, { waitUntil: 'domcontentloaded' });
        await page.getByRole('textbox', { name: language === 'ru' ? 'Добавить задачу' : 'Add task', exact: true }).waitFor();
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
const dock = (page) => page.getByRole('navigation', { name: 'Task tools', exact: true });
const searchField = (page) => page.getByRole('textbox', { name: 'Search tasks', exact: true });
const searchLauncher = (page) => page.getByRole('button', { name: /^Search(?::|$)/ });
const filterLauncher = (page) => page.getByRole('button', { name: /^Filter(?:\b|$)/ });
const moreLauncher = (page) => dock(page).getByRole('button', { name: 'More', exact: true });
const disclosure = (page, count) => page.getByRole('button', { name: `Pinned · ${count}`, exact: true });
const pinned = (page) => page.getByRole('region', { name: 'Pinned', exact: true });
const accountLauncher = (page) => page.getByRole('button', { name: /^(Open profile|Profile)$/ });

async function leaveCompactSettings(settings) {
  const allSections = settings.getByRole('button', { name: /^(All sections|Все разделы)$/ });
  if (await allSections.isVisible()) await allSections.click();
  await settings.getByRole('button', { name: /^(Back to tasks|К задачам)$/ }).click();
}

async function assertFocused(locator) {
  await locator.and(locator.page().locator(':focus')).waitFor();
}

async function addTask(page, title, { startImmediately } = {}) {
  await taskTitle(page).fill(title);
  if (startImmediately !== undefined) {
    const options = page.locator('button[aria-controls="task-composer-details"]');
    await options.click();
    await page.getByRole('checkbox', { name: 'Start immediately', exact: true }).setChecked(startImmediately);
    await options.click();
  }
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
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

async function assertDock(page) {
  await dock(page).waitFor();
  const ordered = [searchLauncher(page), filterLauncher(page), dock(page).getByRole('button', { name: /^Sort:/ }), moreLauncher(page)];
  const boxes = await Promise.all(ordered.map((control) => control.boundingBox()));
  assert.equal(await dock(page).getByRole('button').count(), 4, 'the normal dock has four commands');
  assert.equal(await page.getByRole('button', { name: /^Sort:/ }).count(), 1, 'no duplicate sort command above the dock');
  assert.ok(boxes.every(Boolean) && boxes.every((box, index) => index === 0 || boxes[index - 1].x + boxes[index - 1].width <= box.x + 1), 'the four visible controls follow the approved left-to-right order');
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

test('AC3 and AC4: the compact dock keeps search, live filter count, sort and focus independent', async () => {
  for (const width of [320, 360]) {
    await withPage(async (page) => {
      const query = 'Full task search query that stays available at compact widths';
      await addTask(page, `A ${query}`);
      await addTask(page, `B ${query}`);
      await addTask(page, 'Unrelated task');
      await assertDock(page);
      assert.equal(await searchField(page).isVisible(), false, 'a clean visit shows the Search launcher without an input');
      await searchLauncher(page).tap();
      const field = searchField(page);
      await assertFocused(field);
      await field.fill(query);
      const collapse = page.getByRole('button', { name: 'Collapse search', exact: true });
      await collapse.click();
      const retained = page.getByRole('button', { name: `Search: ${query}`, exact: true });
      await assertFocused(retained);
      const truncated = await retained.evaluate((button) => [...button.querySelectorAll('*')].some((node) => {
        const css = getComputedStyle(node);
        return node.textContent.includes('Full task search query') && css.textOverflow === 'ellipsis' && node.scrollWidth > node.clientWidth;
      }));
      assert.equal(truncated, true, 'only the long visual query is elided while the accessible name stays complete');
      const resultCount = page.getByRole('status').filter({ hasText: /^Found 2 of 3$/ });
      await resultCount.waitFor();
      assert.equal(await resultCount.count(), 1, 'there is one overall match summary');

      const sort = dock(page).getByRole('button', { name: /^Sort:/ });
      await sort.click();
      await page.getByRole('menuitemradio', { name: 'Title (A–Z)', exact: true }).click();
      const sorted = dock(page).getByRole('button', { name: /^Sort: Title \(A–Z\).*A → Z$/ });
      await sorted.waitFor();
      assert.match(await rows(page).first().innerText(), /^.*A Full task search query/m);
      const filter = filterLauncher(page);
      await filter.click();
      const sheet = page.getByRole('dialog', { name: 'Filter', exact: true });
      const modes = sheet.getByRole('button', { name: /^Modes:/ });
      const showTwo = sheet.getByRole('button', { name: 'Show 2 tasks', exact: true });
      await showTwo.waitFor();
      await modes.click();
      await page.getByRole('menuitemcheckbox', { name: 'Deadline', exact: true }).click();
      await page.keyboard.press('Escape');
      await assertFocused(modes);
      const showZero = sheet.getByRole('button', { name: 'Show 0 tasks', exact: true });
      await showZero.waitFor();
      await showZero.click();
      await sheet.waitFor({ state: 'hidden' });
      await assertFocused(results(page));
      await page.getByRole('status').filter({ hasText: /^Found 0 of 3$/ }).waitFor();
      await page.getByText('No tasks match your search and filters.', { exact: true }).waitFor();
      assert.equal(await page.getByText('No active tasks yet.', { exact: true }).isVisible(), false, 'zero matches is distinct from a genuinely empty list');
      await dock(page).getByRole('button', { name: 'Filter 1', exact: true }).waitFor();

      const clearRestrictions = page.getByRole('button', { name: 'Clear search and filters', exact: true });
      await clearRestrictions.waitFor();

      await filter.click();
      await sheet.getByRole('button', { name: 'Close filters', exact: true }).click();
      await assertFocused(filter);
      await filter.click();
      await showZero.waitFor();
      await sheet.getByRole('button', { name: 'Reset filters', exact: true }).click();
      await showTwo.waitFor();
      await page.keyboard.press('Escape');
      await assertFocused(filter);
      await dock(page).getByRole('button', { name: 'Filter', exact: true }).waitFor();
      await sorted.waitFor();
      await retained.click();
      assert.equal(await field.inputValue(), query, 'sorting and resetting filters preserve the search text');
      await page.getByRole('button', { name: 'Clear search', exact: true }).click();
      assert.equal(await field.inputValue(), '');
      await field.fill(query);
      await page.keyboard.press('Escape');
      await assertFocused(field);
      assert.equal(await field.inputValue(), '', 'first Escape clears the query');
      await page.keyboard.press('Escape');
      await field.waitFor({ state: 'hidden' });
      await assertFocused(searchLauncher(page));
      await sorted.waitFor();
      assert.equal(await rows(page).count(), 3, 'all underlying tasks survive both clear operations');
      await searchLauncher(page).click();
      await field.fill('No matching title');
      await collapse.click();
      await clearRestrictions.click();
      await searchLauncher(page).waitFor();
      await sorted.waitFor();
      assert.equal(await rows(page).count(), 3, 'the combined clear restores matches within the same list, status and sort');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the long query never creates document overflow');
    }, { width });
  }
});

test('AC3 and AC4: moving from Sort to Filter by keyboard dismisses Sort and restores Filter focus', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Alpha filter task');
    await addTask(page, 'Zulu filter task');
    const toolbar = dock(page);
    const options = page.getByRole('menu').filter({ has: page.getByRole('menuitemradio', { name: 'Title (A–Z)', exact: true }) });
    await toolbar.getByRole('button', { name: /^Sort:/ }).click();
    await options.getByRole('menuitemradio', { name: 'Title (A–Z)', exact: true }).click();
    const sort = toolbar.getByRole('button', { name: /^Sort: Title \(A–Z\).*A → Z$/ });
    const filter = toolbar.getByRole('button', { name: 'Filter', exact: true });
    const selectedOrder = options.getByRole('menuitemradio', { name: 'Title (A–Z)', exact: true, checked: true });
    await rows(page).first().getByText('Alpha filter task', { exact: true }).waitFor();
    await sort.focus();
    await page.keyboard.press('Enter');
    await selectedOrder.waitFor();
    assert.equal(await sort.getAttribute('aria-expanded'), 'true', 'keyboard activation opens the actual Sort menu');

    // The open menu can move focus to its first item before reverse Tab reaches the dock.
    const focusedFilter = filter.and(page.locator(':focus'));
    for (let tab = 0; tab < 3 && !await focusedFilter.isVisible(); tab += 1) await page.keyboard.press('Shift+Tab');
    await assertFocused(filter);
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'Filter', exact: true });
    await sheet.getByRole('button', { name: 'Show 2 tasks', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await assertFocused(filter);
    assert.equal(await sort.getAttribute('aria-expanded'), 'false', 'closing Filter leaves Sort dismissed');
    await options.waitFor({ state: 'hidden' });
    await rows(page).first().getByText('Alpha filter task', { exact: true }).waitFor();
    await rows(page).last().getByText('Zulu filter task', { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 2, 'opening and closing Filter keeps both tasks in the chosen order');
    await sort.focus();
    await page.keyboard.press('Enter');
    await selectedOrder.waitFor();
    await page.keyboard.press('Escape');
    await options.waitFor({ state: 'hidden' });
  });
});

test('AC3: a newer Filter focus choice survives the frames after keyboard opening Sort', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Focus regression task');
    const toolbar = dock(page);
    const sort = toolbar.getByRole('button', { name: /^Sort:/ });
    const filter = toolbar.getByRole('button', { name: 'Filter', exact: true });
    await sort.focus();
    await assertFocused(sort);

    const filterHandle = await filter.elementHandle();
    assert.ok(filterHandle, 'the Filter control exists before the keyboard action');
    await sort.evaluate((sortButton, filterButton) => {
      window.__sortFocusObservation = new Promise((resolve) => {
        const observe = (event) => {
          if (event.key !== 'Enter' || !event.isTrusted) return;
          document.removeEventListener('keyup', observe, true);
          const opened = sortButton.getAttribute('aria-expanded');
          filterButton.focus();
          const focused = [document.activeElement === filterButton];
          requestAnimationFrame(() => {
            focused.push(document.activeElement === filterButton);
            requestAnimationFrame(() => {
              focused.push(document.activeElement === filterButton);
              resolve({ opened, focused });
            });
          });
        };
        document.addEventListener('keyup', observe, true);
      });
    }, filterHandle);
    await page.keyboard.press('Enter');
    const observation = await page.evaluate(() => window.__sortFocusObservation);
    assert.equal(observation.opened, 'true', 'the real Enter opened Sort before the newer focus choice');
    assert.deepEqual(observation.focused, [true, true, true], 'Filter keeps the newer focus immediately and through two layout frames');
    await page.keyboard.press('Enter');
    await page.getByRole('dialog', { name: 'Filter', exact: true })
      .getByRole('button', { name: 'Show 1 task', exact: true }).waitFor();
  });
});

test('AC4: a completion receipt uses the completed task scope after switching lists during a search', async () => {
  await withPage(async (page) => {
    const title = 'Work receipt task';
    const lists = page.getByRole('tablist', { name: 'Lists', exact: true });
    await lists.getByRole('tab', { name: 'All', exact: true, selected: true }).waitFor();
    const composerOptions = page.locator('button[aria-controls="task-composer-details"]');
    await composerOptions.click();
    await page.getByRole('combobox', { name: 'Workspace', exact: true }).click();
    await page.getByRole('option', { name: 'Work', exact: true }).click();
    await composerOptions.click();
    const workRow = await addTask(page, title);

    const query = 'Work receipt';
    await searchLauncher(page).click();
    await searchField(page).fill(query);
    await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
    const retainedSearch = page.getByRole('button', { name: `Search: ${query}`, exact: true });
    await retainedSearch.waitFor();
    await workRow.getByRole('button', { name: 'Task options', exact: true }).click();
    const taskActions = page.getByRole('dialog', { name: 'Task actions', exact: true });
    await taskActions.getByRole('button', { name: 'Mark as done', exact: true }).click();
    const home = lists.getByRole('tab', { name: 'Home', exact: true });
    await home.click();
    assert.equal(await home.getAttribute('aria-selected'), 'true', 'the completion receipt is opened from Home');
    const receipt = page.locator('.timetag-toast-card').filter({ hasText: `“${title}” moved to Completed` });
    await receipt.getByRole('button', { name: 'View completed tasks', exact: true }).click();

    await workRow.waitFor();
    assert.equal(await rows(page).count(), 1, 'the completed Work task is the sole matching row');
    await retainedSearch.waitFor();
    const summary = page.getByRole('status').filter({ hasText: /^Found \d+ of \d+$/ });
    await summary.waitFor();
    const receiptCount = await summary.innerText();
    await filterLauncher(page).click();
    const filter = page.getByRole('dialog', { name: 'Filter', exact: true });
    await filter.getByRole('button', { name: 'Show 1 task', exact: true }).waitFor();
    assert.equal(receiptCount, 'Found 1 of 1', 'the receipt and Filter count the same Work task in the completed scope');
  });
});

test('AC3: a focused search accepts the next key in both directions across 640 and 641px', async (t) => {
  for (const [from, to] of [[640, 641], [641, 640]]) {
    await t.test(`${from}px to ${to}px`, async () => {
      await withPage(async (page) => {
        await addTask(page, 'Resize task');
        if (from === 640) await searchLauncher(page).click();
        const field = searchField(page);
        await field.fill('Resize tas');
        await assertFocused(field);

        await page.setViewportSize({ width: to, height: 844 });
        const collapse = page.getByRole('button', { name: 'Collapse search', exact: true });
        await collapse.waitFor({ state: to === 640 ? 'visible' : 'hidden' });
        await field.waitFor();
        assert.equal(await field.inputValue(), 'Resize tas', 'resizing keeps the query in the editor');
        await assertFocused(field);
        await page.keyboard.press('k');
        assert.equal(await field.inputValue(), 'Resize task', 'the next key updates the query without refocusing the field');
      }, { width: from });
    });
  }
});

test('AC4: resizing an open compact Filter to 641px closes it and focuses the desktop Filter', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Filter resize task');
    const filter = filterLauncher(page);
    await filter.click();
    const sheet = page.getByRole('dialog', { name: 'Filter', exact: true });
    const close = sheet.getByRole('button', { name: 'Close filters', exact: true });
    await close.focus();
    await assertFocused(close);

    await page.setViewportSize({ width: 641, height: 844 });
    await dock(page).waitFor({ state: 'hidden' });
    await sheet.waitFor({ state: 'hidden' });
    await filter.waitFor();
    await assertFocused(filter);
  }, { width: 640 });
});

test('AC5: three full rows fit at 390 × 844 and the compact panel keeps selection, drafts and Undo reachable', async () => {
  await withPage(async (page) => {
    const first = await addTask(page, 'Mobile task 01');
    const second = await addTask(page, 'Mobile task 02');
    await pinTask(page, first);
    await pinTask(page, second);
    for (let index = 3; index <= 12; index += 1) await addTask(page, `Mobile task ${String(index).padStart(2, '0')}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await assertDock(page);
    assert.equal(await disclosure(page, 2).getAttribute('aria-expanded'), 'false');
    const pages = page.getByRole('navigation', { name: 'Task pages', exact: true });
    await pages.getByText('Tasks 1–10 of 12', { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 10);
    const dockBox = await dock(page).boundingBox();
    assert.ok(dockBox && dockBox.y + dockBox.height <= 844.5 && dockBox.y >= 720, 'the dock hugs the bottom of the compact viewport');
    const completeRows = await rows(page).evaluateAll((items, dockY) => items.filter((item) => {
      const box = item.getBoundingClientRect();
      return box.height > 0 && box.top >= 0 && box.bottom <= dockY + 0.5;
    }).length, dockBox.y);
    assert.ok(completeRows >= 3, `at least three whole task rows above the dock; observed ${completeRows}`);

    const draft = taskTitle(page);
    await draft.fill('Unsaved mobile draft');
    await disclosure(page, 2).click();
    await pinned(page).getByRole('button', { name: 'Next pinned task', exact: true }).click();
    const selectedPin = await pinned(page).getByRole('heading').last().innerText();
    await searchLauncher(page).click();
    await searchField(page).fill('Mobile task');
    await page.setViewportSize({ width: 390, height: 520 });
    const searchBox = await searchField(page).boundingBox();
    assert.ok(searchBox && searchBox.y + searchBox.height <= 520, 'search remains inside the reduced viewport during keyboard emulation');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
    assert.equal(await draft.inputValue(), 'Unsaved mobile draft');
    assert.equal(await disclosure(page, 2).getAttribute('aria-expanded'), 'true');
    await pinned(page).getByRole('heading', { name: selectedPin, exact: true }).waitFor();
    await disclosure(page, 2).click();

    await pages.getByRole('button', { name: 'Next page', exact: true }).click();
    await pages.getByText('Tasks 11–12 of 12', { exact: true }).waitFor();
    const last = rows(page).last();
    await last.getByRole('button', { name: 'Task options', exact: true }).scrollIntoViewIfNeeded();
    await moreLauncher(page).click();
    const more = page.getByRole('dialog', { name: 'More', exact: true });
    await more.getByRole('button', { name: 'Select tasks', exact: true }).click();
    await more.waitFor({ state: 'hidden' });
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const complete = selection.getByRole('button', { name: /^(Mark as complete|Complete)$/ });
    const archive = selection.getByRole('button', { name: 'Archive', exact: true });
    await selection.getByText('0 / 2 selected', { exact: true }).waitFor();
    assert.equal(await complete.isEnabled(), false);
    assert.equal(await archive.isEnabled(), false);
    const checkbox = last.getByRole('checkbox', { name: /^Select / });
    await checkbox.check();
    await selection.getByText('1 / 2 selected', { exact: true }).waitFor();
    assert.equal(await complete.isEnabled(), true);
    assert.equal(await archive.isEnabled(), true);
    await last.getByRole('button', { name: /^(Start|Pause) timer$/ }).waitFor();
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    const beforeExit = await last.boundingBox();
    await exit.click();
    await selection.waitFor({ state: 'hidden' });
    const afterExit = await last.boundingBox();
    assert.ok(beforeExit && afterExit && Math.abs(beforeExit.y - afterExit.y) <= 2, 'selection exit keeps the last row in the same scroll position');
    await dock(page).getByRole('button', { name: 'Search: Mobile task', exact: true }).waitFor();
    await last.getByRole('button', { name: 'Task options', exact: true }).click();
    const rowSheet = page.getByRole('dialog', { name: 'Task actions', exact: true });
    assert.equal(await page.getByRole('dialog').count(), 1, 'one bottom sheet owns the screen');
    await rowSheet.getByRole('button', { name: 'Mark as done', exact: true }).click();
    await rowSheet.waitFor({ state: 'hidden' });
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor();
    const undoBox = await undo.boundingBox();
    const restoredDock = await dock(page).boundingBox();
    assert.ok(undoBox && restoredDock && undoBox.y + undoBox.height <= restoredDock.y + 0.5, 'Undo remains visible above the dock');
    await undo.click();
    await pages.getByText(/^Tasks \d+–\d+ of 12$/).waitFor();

    await page.setViewportSize({ width: 640, height: 844 });
    await dock(page).waitFor();
    await page.setViewportSize({ width: 641, height: 844 });
    await dock(page).waitFor({ state: 'hidden' });
    const desktopSearch = searchField(page);
    await desktopSearch.waitFor();
    assert.equal(await desktopSearch.inputValue(), 'Mobile task', 'desktop search receives the retained compact query');
  });
});

test('AC3: compact sort captions stay contained and retain full names in English and Russian', async () => {
  await withPage(async (page) => {
    const sortDock = page.getByRole('navigation', { name: /^(Task tools|Инструменты задач)$/ });
    async function check(name, caption) {
      const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const accessibleName = new RegExp(`^${escape(name)}${name.includes(caption) ? '' : `.*${escape(caption)}`}$`);
      const button = sortDock.getByRole('button', { name: accessibleName });
      await button.waitFor();
      const label = button.getByText(caption, { exact: true });
      await label.waitFor({ state: 'visible' });
      const [outer, inner] = await Promise.all([button.boundingBox(), label.boundingBox()]);
      assert.ok(outer && inner && inner.x >= outer.x && inner.x + inner.width <= outer.x + outer.width, `${caption} stays inside its sort control`);
      assert.equal(await label.evaluate((node) => node.scrollWidth <= node.clientWidth), true, `${caption} is not clipped`);
    }
    async function select(current, option) {
      await sortDock.getByRole('button', { name: new RegExp(`^${current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click();
      await page.getByRole('menuitemradio', { name: option, exact: true }).click();
    }
    const initial = sortDock.getByRole('button', { name: /^Sort:/ });
    await initial.click();
    await page.getByRole('menuitemradio', { name: 'My order', exact: true }).click();
    await check('Sort: My order', 'Manual');
    await select('Sort: My order', 'Title (A–Z)');
    await check('Sort: Title (A–Z)', 'A → Z');

    await accountLauncher(page).click();
    await page.getByRole('menu', { name: 'Account', exact: true }).getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.locator('#timetag-settings-panel');
    await settings.getByRole('button', { name: 'All sections', exact: true }).click();
    await settings.getByRole('button', { name: 'General', exact: true }).click();
    await settings.getByRole('combobox', { name: 'Interface language', exact: true }).click();
    await page.getByRole('option', { name: 'Russian', exact: true }).click();
    await leaveCompactSettings(settings);
    await check('Сортировка: По названию (А–Я)', 'А → Я');
    await select('Сортировка: По названию (А–Я)', 'Вручную');
    await check('Сортировка: Вручную', 'Вручную');
    await select('Сортировка: Вручную', 'По названию (А–Я)');
    await check('Сортировка: По названию (А–Я)', 'А → Я');
  }, { width: 320 });
});

test('AC3: Escape from Clear search clears only the query before collapsing search', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Zulu search task');
    await addTask(page, 'Alpha search task');
    await dock(page).getByRole('button', { name: /^Sort:/ }).click();
    await page.getByRole('menuitemradio', { name: 'Title (A–Z)', exact: true }).click();
    const sorted = dock(page).getByRole('button', { name: /^Sort: Title \(A–Z\).*A → Z$/ });
    await sorted.waitFor();
    await filterLauncher(page).click();
    const sheet = page.getByRole('dialog', { name: 'Filter', exact: true });
    await sheet.getByRole('button', { name: /^Modes:/ }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Timer', exact: true }).click();
    await page.keyboard.press('Escape');
    await sheet.getByRole('button', { name: 'Show 2 tasks', exact: true }).click();
    const activeFilter = dock(page).getByRole('button', { name: 'Filter 1', exact: true });
    await activeFilter.waitFor();
    await searchLauncher(page).click();
    const field = searchField(page);
    await field.fill('Zulu');
    await page.getByRole('status').filter({ hasText: /^Found 1 of 2$/ }).waitFor();
    await assertFocused(field);
    await page.keyboard.press('Tab');
    const clear = page.getByRole('button', { name: 'Clear search', exact: true });
    await assertFocused(clear);
    await page.keyboard.press('Escape');
    await assertFocused(field);
    assert.equal(await field.inputValue(), '', 'Escape on Clear search empties the query');
    await page.getByRole('status').filter({ hasText: /^Found 2 of 2$/ }).waitFor();
    await page.keyboard.press('Escape');
    await field.waitFor({ state: 'hidden' });
    await assertFocused(searchLauncher(page));
    await activeFilter.waitFor();
    await sorted.waitFor();
    await rows(page).first().getByText('Alpha search task', { exact: true }).waitFor();
    await rows(page).last().getByText('Zulu search task', { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 2, 'clearing search retains both filtered tasks and their sort order');
  });
});

test('AC4: resizing desktop Filter with a focused Modes option closes the popup and focuses Filter', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Desktop filter task');
    const filter = filterLauncher(page);
    await filter.click();
    const sheet = page.getByRole('region', { name: 'Task filters', exact: true });
    await sheet.getByRole('button', { name: /^Modes:/ }).click();
    const option = page.getByRole('menuitemcheckbox', { name: 'Deadline', exact: true });
    await option.waitFor();
    await option.focus();
    await assertFocused(option);
    await page.setViewportSize({ width: 640, height: 844 });
    await option.waitFor({ state: 'hidden' });
    await sheet.waitFor({ state: 'hidden' });
    await assertFocused(filterLauncher(page));
  }, { width: 641 });
});

test('AC5: focused visible-selection control survives both breakpoint transitions', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Selection resize task');
    await moreLauncher(page).click();
    await page.getByRole('dialog', { name: 'More', exact: true }).getByRole('button', { name: 'Select tasks', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const selectVisible = selection.getByRole('button', { name: 'Select visible tasks', exact: true });
    await selectVisible.waitFor();
    assert.equal(await selectVisible.isEnabled(), true);
    await selectVisible.focus();
    await assertFocused(selectVisible);
    for (const width of [641, 640]) {
      await page.setViewportSize({ width, height: 844 });
      await selectVisible.waitFor();
      assert.equal(await selectVisible.isEnabled(), true);
      await assertFocused(selectVisible);
    }
  }, { width: 640 });
});

test('AC5: keyboard exit after resizing selection restores focus to expanded search', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Resize task');
    const tools = page.getByRole('group', { name: 'Task tools', exact: true });
    await tools.getByRole('button', { name: 'Select', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    await selection.waitFor();
    const field = searchField(page);
    await field.fill('Resize tas');
    await assertFocused(field);

    await page.setViewportSize({ width: 640, height: 844 });
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    await exit.waitFor();
    await assertFocused(exit);
    await page.keyboard.press('Enter');
    await selection.waitFor({ state: 'hidden' });
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Resize tas', 'exiting selection retains the query');
    await assertFocused(field);
    await page.keyboard.press('k');
    assert.equal(await field.inputValue(), 'Resize task', 'the next key reaches search without refocusing');
  }, { width: 900 });
});

test('AC5: keyboard Clear selection retains selection mode and focuses Exit selection', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Clear selection task');
    await moreLauncher(page).click();
    await page.getByRole('dialog', { name: 'More', exact: true }).getByRole('button', { name: 'Select tasks', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    await selection.getByRole('button', { name: 'Select visible tasks', exact: true }).click();
    await selection.getByText('1 / 1 selected', { exact: true }).waitFor();
    const clear = selection.getByRole('button', { name: 'Clear selection', exact: true });
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    assert.equal(await clear.isEnabled(), true);
    await clear.focus();
    await assertFocused(clear);
    await page.keyboard.press('Enter');
    await selection.getByText('0 / 1 selected', { exact: true }).waitFor();
    assert.equal(await clear.isEnabled(), false);
    await assertFocused(exit);
  });
});

test('AC5: keyboard Clear after resizing keeps Exit focused and restores expanded search on exit', async () => {
  await withPage(async (page) => {
    await addTask(page, 'Clear resize task');
    const tools = page.getByRole('group', { name: 'Task tools', exact: true });
    await tools.getByRole('button', { name: 'Select', exact: true }).click();
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const field = searchField(page);
    await field.fill('Clear resize');
    await assertFocused(field);
    await page.setViewportSize({ width: 640, height: 844 });
    await selection.getByRole('button', { name: 'Select visible tasks', exact: true }).click();
    await selection.getByText('1 / 1 selected', { exact: true }).waitFor();
    const clear = selection.getByRole('button', { name: 'Clear selection', exact: true });
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    assert.equal(await clear.isEnabled(), true);
    await clear.focus();
    await assertFocused(clear);
    await page.keyboard.press('Enter');
    await selection.getByText('0 / 1 selected', { exact: true }).waitFor();
    assert.equal(await clear.isEnabled(), false);
    await assertFocused(exit);
    await page.keyboard.press('Enter');
    await selection.waitFor({ state: 'hidden' });
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Clear resize');
    await assertFocused(field);
  }, { width: 641 });
});

test('AC6: account launcher is a single centered 44px profile icon with keyboard-visible state', async () => {
  await withPage(async (page) => {
    const avatar = accountLauncher(page);
    const launcher = await avatar.evaluate((button) => {
      const buttonBox = button.getBoundingClientRect();
      const icons = [...button.querySelectorAll('svg[aria-hidden="true"]')];
      const iconBox = icons[0]?.getBoundingClientRect();
      const style = getComputedStyle(button);
      return {
        width: buttonBox.width,
        height: buttonBox.height,
        icons: icons.length,
        hasChevron: Boolean(button.querySelector('.triggerChevron')),
        nestedFocusable: [...button.querySelectorAll('a, button, input, select, textarea, [tabindex]:not([tabindex="-1"])')].length,
        centered: iconBox ? Math.abs((iconBox.x + (iconBox.width / 2)) - (buttonBox.x + (buttonBox.width / 2))) <= 1
          && Math.abs((iconBox.y + (iconBox.height / 2)) - (buttonBox.y + (buttonBox.height / 2))) <= 1 : false,
        focusVisible: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1,
      };
    });
    assert.equal(launcher.width, 44, 'the profile launcher has a stable 44px hit target');
    assert.equal(launcher.height, 44, 'the profile launcher has a stable 44px hit target');
    assert.equal(launcher.icons, 1, 'the launcher contains only the profile icon, not a chevron');
    assert.equal(launcher.hasChevron, false, 'the old trigger chevron is absent');
    assert.equal(launcher.nestedFocusable, 0, 'the launcher has no nested keyboard stop');
    assert.equal(launcher.centered, true, 'the sole profile icon is centered in its circular target');
    await avatar.focus();
    assert.equal(await avatar.evaluate((button) => {
      const style = getComputedStyle(button);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1;
    }), true, 'keyboard focus has a visible outline');
    assert.equal(await avatar.getAttribute('aria-expanded'), 'false');
    await avatar.press('Enter');
    await page.getByRole('menu', { name: 'Account', exact: true }).waitFor();
    assert.equal(await avatar.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await assertFocused(avatar);
    assert.equal(await avatar.getAttribute('aria-expanded'), 'false');
  }, { width: 320 });
});

test('AC6: compact Settings preserves search, draft, chosen pin and running timer', async () => {
  await withPage(async (page) => {
    const row = await addTask(page, 'Kept across settings', { startImmediately: true });
    await taskTitle(page).fill('Keep my settings draft');
    await pinTask(page, row);
    await disclosure(page, 1).click();
    await row.getByRole('button', { name: 'Pause timer', exact: true }).waitFor();
    const progress = pinned(page).getByRole('progressbar');
    const before = await progress.getAttribute('aria-valuetext');
    assert.ok(before, 'the selected live pin exposes its countdown');
    await page.getByRole('button', { name: /^Change theme/ }).click();
    await page.getByRole('menuitemradio', { name: 'Night Shift', exact: true }).click();
    await page.locator('.timetag-shell[data-theme="night-shift"]').waitFor();
    assert.equal(await progress.getAttribute('aria-valuetext'), before, 'switching theme preserves the open pinned countdown');
    await searchLauncher(page).click();
    await searchField(page).fill('Kept across');
    await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
    const avatar = accountLauncher(page);
    await avatar.click();
    await page.getByRole('menu', { name: 'Account', exact: true }).getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.locator('#timetag-settings-panel');
    await settings.waitFor();
    await page.clock.fastForward(30_000);
    await leaveCompactSettings(settings);
    await page.clock.runFor(40);
    await assertFocused(avatar);
    await page.getByRole('button', { name: 'Search: Kept across', exact: true }).waitFor();
    assert.equal(await taskTitle(page).inputValue(), 'Keep my settings draft');
    assert.equal(await disclosure(page, 1).getAttribute('aria-expanded'), 'true');
    await pinned(page).getByRole('heading', { name: 'Kept across settings', exact: true }).waitFor();
    const after = await progress.getAttribute('aria-valuetext');
    const seconds = (value) => value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    assert.ok(after && seconds(before) - seconds(after) === 30, 'time continues while Settings has focus');
  }, { clock: true });
});

test('AC6: returning from compact Settings preserves the bottom of a filtered task list', async () => {
  const now = new Date().toISOString();
  const storedTasks = Array.from({ length: 10 }, (_, index) => ({
    id: `rt${index}`,
    title: `Running task ${index}`,
    workspace: 'work',
    status: 'active',
    timerMode: 'duration',
    timerStatus: 'running',
    remainingSec: 900,
    originalDurationSec: 1800,
    createdAt: now,
    updatedAt: now,
    lastTimerUpdateAt: now,
    pinned: index < 2,
    reminders: [],
  }));

  await withPage(async (page) => {
    const pinnedToggle = disclosure(page, 2);
    const pinnedTask = pinned(page).getByRole('heading').last();
    await pinnedToggle.click();
    const firstPin = await pinnedTask.innerText();
    await pinned(page).getByRole('button', { name: 'Next pinned task', exact: true }).click();
    const chosenPin = await pinnedTask.innerText();
    assert.notEqual(chosenPin, firstPin, 'the fixture has a different pin selected before opening Settings');

    const draft = taskTitle(page);
    await draft.fill('Unsubmitted');
    await searchLauncher(page).click();
    await searchField(page).fill('Running');
    await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
    const retainedQuery = page.getByRole('button', { name: 'Search: Running', exact: true });
    await retainedQuery.waitFor();
    await filterLauncher(page).click();
    const filter = page.getByRole('dialog', { name: 'Filter', exact: true });
    await filter.getByRole('checkbox', { name: 'Running timers', exact: true }).check();
    await filter.getByRole('button', { name: 'Show 10 tasks', exact: true }).click();
    await filter.waitFor({ state: 'hidden' });
    const activeFilter = dock(page).getByRole('button', { name: 'Filter 1', exact: true });
    const summary = page.getByRole('status').filter({ hasText: /^Found 10 of 10$/ });
    await activeFilter.waitFor();
    await summary.waitFor();
    assert.equal(await rows(page).count(), 10);

    const content = page.locator('.timetag-content');
    const lastRow = rows(page).last();
    await lastRow.scrollIntoViewIfNeeded();
    const before = await content.evaluate((element) => ({
      top: element.scrollTop,
      max: element.scrollHeight - element.clientHeight,
    }));
    const [lastBefore, dockBefore] = await Promise.all([lastRow.boundingBox(), dock(page).boundingBox()]);
    assert.ok(before.top > 0 && Math.abs(before.top - before.max) <= 2, 'the list is scrolled to its bottom before opening Settings');
    assert.ok(lastBefore && dockBefore && lastBefore.y + lastBefore.height <= dockBefore.y + 1, 'the final row starts fully above the dock');

    const avatar = accountLauncher(page);
    await avatar.click();
    await page.getByRole('menu', { name: 'Account', exact: true }).getByRole('menuitem', { name: 'Settings', exact: true }).click();
    const settings = page.locator('#timetag-settings-panel');
    await leaveCompactSettings(settings);
    await settings.waitFor({ state: 'hidden' });
    await assertFocused(avatar);
    await retainedQuery.waitFor();
    await activeFilter.waitFor();
    await summary.waitFor();
    assert.equal(await rows(page).count(), 10);
    assert.equal(await draft.inputValue(), 'Unsubmitted');
    assert.equal(await pinnedToggle.getAttribute('aria-expanded'), 'true');
    await pinned(page).getByRole('heading', { name: chosenPin, exact: true }).waitFor();

    const after = await content.evaluate((element) => element.scrollTop);
    assert.ok(Math.abs(after - before.top) <= 2, `returning from Settings preserves the bottom scroll offset (before ${before.top}, after ${after})`);
    const [lastAfter, dockAfter] = await Promise.all([lastRow.boundingBox(), dock(page).boundingBox()]);
    assert.ok(lastAfter && dockAfter && Math.abs(lastAfter.y - lastBefore.y) <= 2
      && lastAfter.y + lastAfter.height <= dockAfter.y + 1, 'the final row returns to the same position above the dock');
  }, { storedTasks });
});

test('AC6: compact profile opens Settings in two actions for guest, ready, loading and unavailable accounts', async (t) => {
  for (const account of ['guest', 'ready', 'loading', 'unavailable']) {
    await t.test(account, async () => {
      await withPage(async (page, fixture) => {
        const avatar = accountLauncher(page);
        await avatar.waitFor();
        const settings = page.locator('#timetag-settings-panel');
        assert.equal(await page.getByRole('banner').getByRole('button', { name: 'Settings', exact: true }).count(), 0, 'the compact header has one profile launcher and no separate gear');
        assert.equal(await avatar.count(), 1);
        assert.equal(await avatar.getAttribute('aria-expanded'), 'false');
        await avatar.focus();
        const avatarPaint = await avatar.evaluate((button) => {
          const outline = getComputedStyle(button);
          const icons = [...button.querySelectorAll('svg[aria-hidden="true"]')];
          return { visibleFocus: outline.outlineStyle !== 'none' && parseFloat(outline.outlineWidth) >= 1, icons: icons.length };
        });
        assert.ok(avatarPaint.visibleFocus && avatarPaint.icons === 1, 'one focused button contains only the decorative profile icon');
        await page.keyboard.press('Tab');
        assert.equal(await avatar.evaluate((button) => !button.contains(document.activeElement)), true, 'no nested focus stop on the avatar or its chevron');
        await avatar.focus();
        await avatar.press('Enter');
        const menu = page.getByRole('menu', { name: 'Account', exact: true });
        await menu.waitFor();
        assert.equal(await avatar.getAttribute('aria-expanded'), 'true');
        if (account === 'guest') {
          await menu.getByRole('menuitem', { name: /^(Sign in|Sign up|Log in)/ }).first().waitFor();
        } else if (account === 'ready') {
          await menu.getByText(readyAccount.email, { exact: true }).waitFor();
          await menu.getByRole('menuitem', { name: /^(My profile|Edit profile)\b/ }).waitFor();
        } else if (account === 'loading') {
          fixture.assertLoading();
        } else if (account === 'unavailable') {
          await menu.getByText('Account service unavailable', { exact: true }).waitFor();
        }
        assert.equal(await settings.isVisible(), false, 'opening the account menu alone stays in the workspace');
        await menu.getByRole('menuitem', { name: 'Settings', exact: true }).click();
        await settings.waitFor();
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await avatar.getAttribute('aria-expanded'), 'false');
        fixture.releaseLoading();
        await leaveCompactSettings(settings);
        await settings.waitFor({ state: 'hidden' });
        await assertFocused(avatar);
      }, { width: account === 'guest' ? 320 : 390, account });
    });
  }
});

test('AC5: 390px Add list and status filters stay tappable without overflow in every palette and language', async (t) => {
  for (const language of ['en', 'ru']) {
    for (const theme of ['classic-light', 'classic-dark', 'airy-pink', 'night-shift']) {
      await t.test(`${language} ${theme}`, async () => {
        await withPage(async (page) => {
          const add = page.locator('.timetag-workspace-add-trigger');
          const statuses = page.locator('.timetag-status-filter');
          await Promise.all([add.waitFor(), statuses.first().waitFor()]);
          assert.equal(await page.locator(`.timetag-shell[data-theme="${theme}"]`).count(), 1, `${language} ${theme} hydrates the requested palette before interaction`);
          assert.equal(await statuses.count(), 3, `${language} ${theme} exposes the three compact status filters`);
          for (let index = 0; index < await statuses.count(); index += 1) {
            const status = statuses.nth(index);
            const target = await status.boundingBox();
            assert.ok(target && target.width >= 44 && target.height >= 44, `${language} ${theme} status ${index + 1} has a 44px by 44px touch target`);
            await status.tap();
            assert.equal(await status.getAttribute('aria-pressed'), 'true', `${language} ${theme} status ${index + 1} accepts its own tap`);
          }
          const addBox = await add.boundingBox();
          assert.ok(addBox && addBox.width >= 44 && addBox.height >= 44, `${language} ${theme} Add list has a 44px by 44px touch target`);
          await page.touchscreen.tap(addBox.x + addBox.width * 0.94, addBox.y + addBox.height / 2);
          await page.waitForFunction(() => document.activeElement?.classList.contains('timetag-workspace-name-input'));
          await page.keyboard.press('Escape');
          assert.equal(await add.evaluate((element) => document.activeElement === element), true, `${language} ${theme} edge tap opens Add list and Escape restores its focus`);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `${language} ${theme} keeps the compact list and status controls inside the viewport`);
        }, { width: 390, height: 844, language, theme });
      });
    }
  }
});

test('Russian 320px status filters contain three-digit counts without shrinking touch targets', async () => {
  await withPage(async (page) => {
    const statuses = page.locator('.timetag-status-filter');
    await statuses.first().waitFor();
    await page.locator('.timetag-status-count').evaluateAll((counts) => counts.forEach((count) => { count.textContent = '123'; }));
    assert.equal(await statuses.count(), 3, 'Russian compact layout retains all three status filters under populated-count stress');
    for (let index = 0; index < await statuses.count(); index += 1) {
      const status = statuses.nth(index);
      const target = await status.boundingBox();
      assert.ok(target && target.width >= 44 && target.height >= 44, `Russian 320px status ${index + 1} retains a 44px touch target with a three-digit count`);
      const contentBounds = await status.evaluate((button) => {
        const parent = button.getBoundingClientRect();
        return [...button.children].map((child) => {
          const box = child.getBoundingClientRect();
          return { text: child.textContent, within: box.left >= parent.left && box.right <= parent.right && box.top >= parent.top && box.bottom <= parent.bottom };
        });
      });
      assert.deepEqual(contentBounds.map(({ text }) => text), [index === 0 ? 'Активные' : index === 1 ? 'Выполненные' : 'Архив', '123'], `Russian 320px status ${index + 1} renders its label and stressed count`);
      assert.equal(contentBounds.every(({ within }) => within), true, `Russian 320px status ${index + 1} keeps both label and three-digit count inside its own target`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'Russian 320px populated filters do not create horizontal overflow');
  }, { width: 320, height: 844, language: 'ru' });
});
