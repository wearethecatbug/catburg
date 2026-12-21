const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, viewport, { clockTime, language = 'en', initScript, initScriptArg } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale: language === 'ru' ? 'ru-RU' : 'en-US' });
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
  await page.addInitScript((value) => localStorage.setItem('timetag-language', value), language);
  if (initScript) await page.addInitScript(initScript, initScriptArg);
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
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

async function addDeadlineTask(page, title) {
  await page.getByRole('button', { name: 'Timer mode', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Deadline', exact: true }).click();
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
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

async function settleControlPaint(locator) {
  await locator.evaluate(async (element) => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const transitions = element.getAnimations({ subtree: false }).filter((animation) => {
      const timing = animation.effect?.getTiming();
      return Number.isFinite(Number(timing?.duration)) && Number(timing.duration) > 0 && timing?.iterations !== Infinity;
    });
    await Promise.all(transitions.map((animation) => animation.finished.catch(() => undefined)));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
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

const selectionCopy = {
  en: {
    group: 'Selected task actions',
    select: 'Select visible tasks',
    clear: 'Clear selection',
    exit: 'Exit selection',
    start: 'Start',
    pause: 'Pause',
    reset: 'Reset',
    complete: 'Mark as complete',
    archive: 'Archive',
    remove: 'Delete',
    toolbarSelect: 'Select',
    more: 'More',
    selectTasks: 'Select tasks',
    add: 'Add task',
  },
  ru: {
    group: 'Действия с выбранными задачами',
    select: 'Выбрать видимые задачи',
    clear: 'Снять выделение',
    exit: 'Завершить выбор',
    start: 'Запустить',
    pause: 'Пауза',
    reset: 'Сбросить',
    complete: 'Выполнить выбранные задачи',
    archive: 'В архив',
    remove: 'Удалить',
    toolbarSelect: 'Выбрать',
    more: 'Ещё',
    selectTasks: 'Выбрать задачи',
    add: 'Добавить задачу',
  },
};

async function addLocalizedTask(page, language, title) {
  const copy = selectionCopy[language];
  await page.getByRole('textbox', { name: copy.add, exact: true }).fill(title);
  await page.getByRole('textbox', { name: copy.add, exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
  await row.waitFor();
  return row;
}

async function enterSelection(page, copy) {
  const compact = page.viewportSize().width <= 640;
  const launcher = page.getByRole('button', { name: compact ? copy.more : copy.toolbarSelect, exact: true });
  await launcher.click();
  if (compact) {
    const more = page.getByRole('dialog', { name: copy.more, exact: true });
    await more.getByRole('button', { name: copy.selectTasks, exact: true }).click();
    await more.waitFor({ state: 'hidden' });
  }
  return launcher;
}

async function openSelection(page, language, title = 'Selection layout task') {
  const copy = selectionCopy[language];
  await addLocalizedTask(page, language, title);
  await addLocalizedTask(page, language, title + ' second');
  const launcher = await enterSelection(page, copy);
  const selection = page.getByRole('group', { name: copy.group, exact: true });
  const controls = {
    visible: selection.getByRole('button', { name: copy.select, exact: true }),
    clear: selection.getByRole('button', { name: copy.clear, exact: true }),
    exit: selection.getByRole('button', { name: copy.exit, exact: true }),
    start: selection.getByRole('button', { name: copy.start, exact: true }),
    pause: selection.getByRole('button', { name: copy.pause, exact: true }),
    reset: selection.getByRole('button', { name: copy.reset, exact: true }),
    complete: selection.getByRole('button', { name: copy.complete, exact: true }),
    archive: selection.getByRole('button', { name: copy.archive, exact: true }),
    remove: selection.getByRole('button', { name: copy.remove, exact: true }),
  };
  await Promise.all([selection.waitFor(), ...Object.values(controls).map((control) => control.waitFor())]);
  return { selection, controls, copy, launcher };
}

test('a running Duration allowed into overtime keeps neutral expiry text while retaining a real Pause action', async () => {
  const title = 'Allowed overtime stays pausable';
  await withPage(async (page) => {
    const row = page.locator('div[data-timer-mode]').filter({ hasText: title }).first();
    await row.waitFor();
    await row.getByText('Time is up', { exact: true }).waitFor();
    assert.equal(await row.getByText('Overdue', { exact: true }).count(), 0, 'allowing overtime does not replace neutral expiry text with an overdue label');

    const pause = row.getByRole('button', { name: 'Pause timer', exact: true });
    await pause.waitFor();
    await pause.click();
    await row.getByRole('button', { name: 'Start timer', exact: true }).waitFor();
  }, { width: 480, height: 820 }, {
    clockTime: '2035-01-01T09:30:00.000Z',
    initScript: ({ taskTitle, now, lastTimerUpdateAt }) => {
      localStorage.setItem('timetag-tasks', JSON.stringify({
        formatVersion: 1,
        tasks: [{
          id: 'allowed-overtime-stays-pausable', title: taskTitle, workspace: 'work', status: 'active', timerMode: 'duration',
          remainingSec: 1, originalDurationSec: 1, timerStatus: 'running',
          timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: true }, reminders: [],
          createdAt: now, updatedAt: now, lastTimerUpdateAt,
        }],
        reminders: [],
      }));
    },
    initScriptArg: { taskTitle: title, now: '2035-01-01T09:29:00.000Z', lastTimerUpdateAt: '2035-01-01T09:29:55.000Z' },
  });
});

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

test('header theme selection stays above two Pinned tasks and restores its launcher focus', async () => {
  await withPage(async (page) => {
    await pinTask(page, 'Theme menu first pin');
    const second = await addTask(page, 'Theme menu second pin');
    await second.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Pinned', exact: true });
    const trigger = page.getByRole('button', { name: /^Change theme\. Current theme:/ });
    await page.getByRole('button', { name: /^Pinned · 2$/ }).waitFor();

    for (const edge of ['center', 'left rim', 'right rim']) {
      await trigger.click();
      const menu = page.getByRole('menu', { name: 'Choose planner style', exact: true });
      const classicLight = menu.getByRole('menuitemradio', { name: 'Classic Light', exact: true });
      await classicLight.click();
      await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'classic-light');
      await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());

      await trigger.click();
      const nightShift = menu.getByRole('menuitemradio', { name: 'Night Shift', exact: true });
      await nightShift.waitFor();
      const target = await nightShift.boundingBox();
      assert.ok(target, `Night Shift has a clickable ${edge} target`);
      const ratio = edge === 'left rim' ? 0.04 : edge === 'right rim' ? 0.96 : 0.5;
      await page.mouse.click(target.x + target.width * ratio, target.y + target.height / 2);
      await page.waitForFunction(() => document.querySelector('.timetag-shell')?.getAttribute('data-theme') === 'night-shift');
      assert.equal(await panel.getByRole('button', { name: /^Unpin / }).count(), 1, `choosing Night Shift by ${edge} does not invoke a Pinned action`);
      assert.equal(await page.getByRole('button', { name: /^Pinned · 2$/ }).count(), 1, `choosing Night Shift by ${edge} leaves both pinned tasks intact`);
      assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, `choosing Night Shift by ${edge} restores the theme launcher focus`);
    }

    await trigger.click();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, 'Escape closes the menu over Pinned and restores its launcher focus');
  }, { width: 1440, height: 900 });
});

test('Pinned keeps the approved linear through 650px and tablet card compositions above it', async () => {
  await withPage(async (page) => {
    const longLocalizedTitle = 'Подготовить развёрнутый черновик отчёта для проектной встречи и сверить материалы';
    const { panel } = await pinTask(page, longLocalizedTitle);
    const title = panel.getByRole('heading', { name: longLocalizedTitle, exact: true });
    const progress = panel.getByRole('progressbar');
    const timerAction = panel.getByRole('button', { name: /^(Start|Pause|Restart)$/ });
    const complete = panel.getByRole('button', { name: /^(Complete|Mark as done)$/ });
    const reset = panel.getByRole('button', { name: 'Reset', exact: true });
    const details = panel.getByRole('button', { name: 'Details', exact: true });
    await Promise.all([title.waitFor(), progress.waitFor(), timerAction.waitFor(), complete.waitFor(), reset.waitFor(), details.waitFor()]);

    for (const width of [320, 480]) {
      await settleViewport(page, width);
      const liveTimeValue = await progress.getAttribute('aria-valuetext');
      assert.ok(liveTimeValue, `at ${width}px the Pinned progressbar names the live timer value`);
      const liveTime = panel.getByText(liveTimeValue, { exact: true });
      const liveStatus = panel.getByText(/^(Ready|Running|Paused|Time is up|Overdue|Counting down|Set deadline)$/, { exact: true });
      await Promise.all([liveTime.waitFor(), liveStatus.waitFor()]);
      assert.equal(await panel.getByRole('progressbar').count(), 1, `at ${width}px exactly one Pinned progressbar is exposed`);
      const [narrowPanel, narrowTitle, narrowTime, narrowStatus, narrowProgress, narrowTimer, narrowComplete, narrowReset, narrowDetails] = await Promise.all([
        box(panel), box(title), box(liveTime), box(liveStatus), box(progress), box(timerAction), box(complete), box(reset), box(details),
      ]);
      assert.ok(narrowTitle.y < narrowTime.y && narrowTitle.y < narrowStatus.y, `at ${width}px title and metadata precede the timer row`);
      assert.ok(narrowTime.x < narrowTimer.x && narrowStatus.x < narrowTimer.x, `at ${width}px the live time and status remain left of the timer action`);
      assert.ok(narrowTimer.y <= narrowTime.y + 2 && narrowTimer.y + narrowTimer.height >= narrowStatus.y + narrowStatus.height - 2, `at ${width}px the timer action shares the live time/status row`);
      assert.ok(narrowProgress.y >= Math.max(narrowStatus.y + narrowStatus.height, narrowTimer.y + narrowTimer.height) - 1, `at ${width}px progress follows the timer row`);
      assert.ok(narrowProgress.height >= 4 && narrowProgress.height <= 6, `at ${width}px progress is a 4–5px linear track`);
      assert.ok(narrowProgress.width >= narrowPanel.width - 40 && narrowProgress.width >= narrowProgress.height * 20, `at ${width}px progress is a continuous near-full-width bar`);
      const ratio = Number(await progress.getAttribute('aria-valuenow'));
      assert.ok(Number.isFinite(ratio) && ratio >= 0 && ratio <= 100, `at ${width}px the linear bar exposes a bounded live remaining ratio`);
      assert.match(await progress.getAttribute('aria-valuetext') ?? '', /^\d+(?::\d{2}){1,2}$/, `at ${width}px the linear bar exposes the full timer value`);
      assert.ok(narrowComplete.y > narrowProgress.y && narrowReset.y > narrowProgress.y && narrowDetails.y > narrowProgress.y, `at ${width}px Complete, Reset, and Details remain reachable below progress`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `at ${width}px Pinned does not create horizontal overflow`);
    }

    await timerAction.focus();
    for (const width of [481, 525, 650]) {
      await settleViewport(page, width);
      assert.equal(await timerAction.evaluate((element) => document.activeElement === element), true, `the timer action retains focus through the ${width}px compact boundary`);
      const liveTime = panel.getByText(/^\d+(?::\d{2}){1,2}$/, { exact: true });
      const liveStatus = panel.getByText(/^(Ready|Running|Paused|Time is up|Overdue|Counting down|Set deadline)$/, { exact: true });
      const [middlePanel, middleTime, middleStatus, middleProgress, middleTimer, middleComplete, middleReset, middleDetails] = await Promise.all([
        box(panel), box(liveTime), box(liveStatus), box(progress), box(timerAction), box(complete), box(reset), box(details),
      ]);
      assert.ok(middleTime.x < middleTimer.x && middleStatus.x < middleTimer.x, `at ${width}px live time and status remain left of the timer action`);
      assert.ok(middleProgress.height >= 4 && middleProgress.height <= 6, `at ${width}px progress remains a linear 4–5px track`);
      assert.ok(middleProgress.width >= middlePanel.width - 40 && middleProgress.width >= middleProgress.height * 20, `at ${width}px progress remains near-full-width`);
      assert.ok(middleComplete.y > middleProgress.y && middleReset.y > middleProgress.y && middleDetails.y > middleProgress.y, `at ${width}px secondary actions remain below progress`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `at ${width}px Pinned does not create horizontal overflow`);
    }

    await settleViewport(page, 651);
    const [tabletTitle, tabletRing, tabletTimer, tabletComplete, tabletReset] = await Promise.all([
      box(title), box(progress), box(timerAction), box(complete), box(reset),
    ]);
    assert.ok(tabletTitle.width >= 154, 'at 651px the long localized title keeps the protected 156px track');
    assert.ok(tabletTitle.x + tabletTitle.width <= tabletRing.x + 2 && tabletRing.x + tabletRing.width <= tabletTimer.x + 2, 'at 651px copy, ring, and actions return to three columns');
    assert.ok(Math.abs(tabletRing.width - tabletRing.height) <= 2 && tabletRing.width >= 166, 'at 651px the tablet ring returns only after the approved compact boundary');
    assert.ok(tabletComplete.y > tabletTimer.y && tabletReset.y > tabletComplete.y, 'at 651px primary controls are vertical with Reset below them');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'at 651px the three-column card has no horizontal overflow');
  }, { width: 650, height: 900 });

  await withPage(async (page) => {
    const title = 'Deadline Pinned action composition';
    const row = await addDeadlineTask(page, title);
    await row.getByRole('button', { name: 'Task options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
    await page.getByRole('button', { name: /^Pinned · 1$/ }).click();
    const panel = page.getByRole('region', { name: 'Pinned', exact: true });
    const complete = panel.getByRole('button', { name: /^(Complete|Mark as done)$/ });
    await Promise.all([panel.waitFor(), complete.waitFor()]);
    for (const width of [480, 525]) {
      await settleViewport(page, width);
      assert.equal(await panel.getByRole('button', { name: /^(Start|Pause|Restart)$/ }).count(), 0, `a Deadline keeps its single Complete primary action at ${width}px`);
      assert.equal(await panel.getByRole('button', { name: 'Reset', exact: true }).count(), 0, `a Deadline does not gain a timer Reset action at ${width}px`);
      assert.equal(await panel.getByRole('progressbar').count(), 1, `a Deadline has one accessible progress indicator at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `the Deadline Pinned card has no horizontal overflow at ${width}px`);
    }
  }, { width: 525, height: 900 });
});

test('the 970px Pinned header integrates navigation and unpin only while expanded', async () => {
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
    const contentId = await disclosure.getAttribute('aria-controls');
    assert.ok(contentId, 'Pinned disclosure identifies the card body it controls');
    const pinnedContent = page.locator(`#${contentId}`);
    await Promise.all([pinnedContent, previous, next, unpin].map((control) => control.waitFor({ state: 'hidden' })));
    assert.equal(await second.isVisible(), true, 'collapsing Pinned keeps the matching task-list row');
    await expectHoverPaint(page, disclosure, 'collapsed Pinned disclosure');
    await disclosure.click();
    await Promise.all([pinnedContent.waitFor(), previous.waitFor(), next.waitFor(), unpin.waitFor()]);

    const [disclosureBox, previousBox, nextBox, unpinBox] = await Promise.all([box(disclosure), box(previous), box(next), box(unpin)]);
    for (const controlBox of [previousBox, nextBox, unpinBox]) {
      assert.ok(Math.abs(controlBox.y - disclosureBox.y) <= Math.max(disclosureBox.height, controlBox.height), 'expanded Pinned controls share the header row');
    }
    assert.ok(disclosureBox.x < previousBox.x && previousBox.x < nextBox.x && nextBox.x < unpinBox.x, 'Pinned disclosure stays at the integrated left while arrows and unpin remain on the right');
    await expectHoverPaint(page, disclosure, 'Pinned disclosure');
    await expectHoverPaint(page, next, 'Pinned next arrow');
    await expectHoverPaint(page, unpin, 'Pinned unpin action');
  }, { width: 970, height: 840 });
});

test('Pinned returns list width on collapse and hides all empty Pinned chrome', async () => {
  await withPage(async (page) => {
    await pinTask(page, 'Responsive Pinned rail');
    const results = page.getByLabel('Matching tasks', { exact: true });
    const disclosure = page.getByRole('button', { name: /^Pinned · 1$/ });
    const panel = page.getByRole('region', { name: 'Pinned', exact: true });
    await Promise.all([results.waitFor(), disclosure.waitFor(), panel.waitFor()]);

    const contentId = await disclosure.getAttribute('aria-controls');
    assert.ok(contentId, 'Pinned disclosure identifies the body that changes between stacked and rail layouts');
    const pinnedContent = page.locator(`#${contentId}`);

    await settleViewport(page, 920);
    const [narrowResults, narrowPanel] = await Promise.all([box(results), box(panel)]);
    assert.ok(Math.abs(narrowResults.x - narrowPanel.x) <= 2, 'at 920px Pinned remains in the same stacked column as task results');
    assert.ok(Math.abs(narrowResults.width - narrowPanel.width) <= 2, 'at 920px Pinned does not reserve a separate right rail');

    await settleViewport(page, 921);
    const [railResults, railPanel, expandedContent] = await Promise.all([box(results), box(panel), box(pinnedContent)]);
    assert.ok(railResults.x + railResults.width <= railPanel.x, 'at 921px task results are left of the Pinned rail');
    assert.ok(railPanel.x - (railResults.x + railResults.width) >= 18 && railPanel.x - (railResults.x + railResults.width) <= 22, 'the 921px rail uses a 20px gap');
    assert.ok(railPanel.width >= 310 && railPanel.width <= 314, 'the 921px Pinned rail is 312px wide');
    assert.ok(Math.abs(railResults.y - expandedContent.y) <= 2, 'expanded task and Pinned cards align at their top edge in the desktop rail');

    await disclosure.click();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false', 'Pinned can collapse without leaving the desktop rail');
    assert.equal(await pinnedContent.isVisible(), false, 'collapse hides the Pinned body');
    const [collapsedResults, collapsedPanel] = await Promise.all([box(results), box(panel)]);
    assert.ok(collapsedResults.width > railResults.width + 100, 'collapsing Pinned returns the desktop rail width to task results');
    assert.ok(Math.abs(collapsedPanel.x - collapsedResults.x) <= 2, 'the remaining collapsed Pinned control returns to the task-list flow instead of reserving a right rail');

    await disclosure.click();
    await pinnedContent.waitFor({ state: 'visible' });
    const [reopenedResults, reopenedContent] = await Promise.all([box(results), box(pinnedContent)]);
    assert.ok(Math.abs(reopenedResults.y - reopenedContent.y) <= 2, 're-expanding restores aligned card tops');

    await settleViewport(page, 1101);
    const [wideResults, widePanel] = await Promise.all([box(results), box(panel)]);
    assert.ok(widePanel.width >= 334 && widePanel.width <= 338, 'above 1100px the Pinned rail is 336px wide');
    assert.ok(widePanel.x - (wideResults.x + wideResults.width) >= 22 && widePanel.x - (wideResults.x + wideResults.width) <= 26, 'above 1100px the rail uses a 24px gap');

    await settleViewport(page, 920);
    const [returnedResults, returnedPanel] = await Promise.all([box(results), box(panel)]);
    assert.ok(Math.abs(returnedResults.x - returnedPanel.x) <= 2 && Math.abs(returnedResults.width - returnedPanel.width) <= 2, 'resizing back below 921px restores the stacked flow');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the threshold transition has no horizontal overflow');
  }, { width: 920, height: 900 });

  await withPage(async (page) => {
    const { row } = await pinTask(page, 'Final unpin hides Pinned');
    const options = row.getByRole('button', { name: 'Task options', exact: true });
    const results = page.getByLabel('Matching tasks', { exact: true });
    const panel = page.getByRole('region', { name: 'Pinned', exact: true });
    const unpin = panel.getByRole('button', { name: /^Unpin / });
    await unpin.focus();
    assert.equal(await unpin.evaluate((element) => document.activeElement === element), true, 'the final Unpin action has real focus before invoking it');
    await unpin.click();
    await panel.waitFor({ state: 'hidden' });
    await page.waitForFunction((element) => document.activeElement === element, await results.elementHandle());
    assert.equal(await page.getByRole('button', { name: /^Pinned · 0$/ }).count(), 0, 'the empty Pinned disclosure is hidden with the empty panel');
    assert.equal(await page.getByRole('region', { name: 'Pinned', exact: true }).count(), 0, 'the empty Pinned region leaves no decorative chrome');
    assert.equal(await options.count(), 1, 'the unpinned task remains available in results');
    assert.equal(await results.evaluate((element) => document.activeElement === element && element.contains(document.querySelector('[data-timer-mode]'))), true, 'unpinning the final item asynchronously returns focus to the visible results list containing it');
  }, { width: 921, height: 900 });
});

test('a collapsed two-item Pinned panel leaves three complete task rows at 390 by 844', async () => {
  await withPage(async (page) => {
    await settleViewport(page, 921, 844);
    const pinnedTitles = ['Compact list row 1', 'Compact list row 2'];
    for (const title of pinnedTitles) await addTask(page, title);
    const results = page.getByLabel('Matching tasks', { exact: true });
    for (const title of pinnedTitles) {
      const row = results.locator('div[data-timer-mode]').filter({ hasText: title }).first();
      await row.getByRole('button', { name: 'Task options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Pin task', exact: true }).click();
    }
    for (let index = 3; index <= 12; index += 1) await addTask(page, `Compact list row ${index}`);

    await settleViewport(page, 390, 844);
    const disclosure = page.getByRole('button', { name: /^Pinned · 2$/ });
    if (await disclosure.getAttribute('aria-expanded') === 'true') await disclosure.click();
    assert.equal(await disclosure.getAttribute('aria-expanded'), 'false', 'the Pinned panel is collapsed before measuring the task list');
    await page.waitForFunction(() => {
      const shell = document.querySelector('.timetag-shell');
      return shell instanceof HTMLElement && !shell.hasAttribute('data-feedback-active');
    });

    const content = page.locator('.timetag-content');
    await content.waitFor({ state: 'visible' });
    assert.equal(await content.count(), 1, 'the compact task list has its actual content container before the first-screen measurement');
    assert.equal(await page.evaluate(() => window.scrollY), 0, 'the compact first-screen measurement starts without page scrolling');
    assert.equal(await content.evaluate((element) => element.scrollTop), 0, 'the compact first-screen measurement starts without content scrolling');

    const rows = page.locator('[data-timer-mode]').filter({ has: page.getByRole('button', { name: 'Task options', exact: true }) });
    await rows.nth(2).waitFor();
    const completeRows = await rows.evaluateAll((elements) => {
      const content = document.querySelector('.timetag-content');
      if (!(content instanceof HTMLElement)) throw new Error('Missing .timetag-content during compact first-screen measurement');
      const contentRect = content.getBoundingClientRect();
      const viewportTop = Math.max(0, contentRect.top);
      const viewportBottom = Math.min(window.innerHeight, contentRect.bottom);
      return elements.filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.height > 0 && rect.top >= viewportTop && rect.bottom <= viewportBottom;
      }).length;
    });
    assert.ok(completeRows >= 3, '390×844 with two pins and a collapsed panel leaves at least three full task rows visible');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the compact list does not introduce horizontal overflow');
  }, { width: 390, height: 844 });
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
      await page.getByRole('button', { name: /^Pinned · 1$/ }).click();
      await page.locator('#timetag-pinned-panel').getByRole('heading', { name: 'Sheet action task ' + width, exact: true }).waitFor();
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
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      await search.fill(title);
      await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
      const options = row.getByRole('button', { name: 'Task options', exact: true });
      await options.click();
      const sheet = await visibleSheet(page);
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      assert.equal(await options.evaluate((element) => document.activeElement === element), true, 'Escape restores focus to the ' + width + 'px task ellipsis');
      await page.getByRole('button', { name: `Search: ${title}`, exact: true }).click();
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
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
      await search.fill(title);
      await page.getByRole('button', { name: 'Collapse search', exact: true }).click();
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
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page.getByRole('dialog', { name: 'More', exact: true }).getByRole('button', { name: 'Select tasks', exact: true }).click();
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
    const add = title.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add');
    const timer = page.locator('#task-mode-btn');
    const duration = page.getByRole('button', { name: /^Change timer duration/ });
    const options = page.getByRole('button', { name: 'Show options', exact: true });

    const assertCompactComposer = async (width) => {
      await settleViewport(page, width);
      const [titleBox, addBox, timerBox, durationBox, optionsBox, optionsIconBox] = await Promise.all([
        box(title), box(add), box(timer), box(duration), box(options), box(options.locator('svg[aria-hidden="true"]').first()),
      ]);
      const compactControls = [timerBox, durationBox, optionsBox, addBox];
      const compactCenters = compactControls.map(({ y, height }) => y + height / 2);
      assert.ok(titleBox.y + titleBox.height <= Math.min(...compactControls.map(({ y }) => y)) + 8, `title owns the separate row above the compact controls at ${width}px`);
      assert.ok(Math.max(...compactCenters) - Math.min(...compactCenters) <= 8, `Timer, duration, Options, and Add & start share one compact row at ${width}px`);
      assert.ok(durationBox.x - (timerBox.x + timerBox.width) >= 0 && durationBox.x - (timerBox.x + timerBox.width) <= 16, `Timer and duration keep a modest gap at ${width}px`);
      assert.ok(optionsBox.x - (durationBox.x + durationBox.width) >= 0 && optionsBox.x - (durationBox.x + durationBox.width) <= 16, `duration and Options keep a modest gap at ${width}px`);
      assert.ok(addBox.x >= optionsBox.x + optionsBox.width, `Add & start follows Options on the compact row at ${width}px`);
      assert.ok(compactControls.every((control, index) => index === 0 || control.x >= compactControls[index - 1].x + compactControls[index - 1].width), `compact controls do not overlap at ${width}px`);
      assert.equal((await add.textContent()).trim(), 'Add & start', `the compact action keeps its complete label at ${width}px`);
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

test('selection actions preserve the compact neutral toolbar, explicit visible-selection states, and themed action feedback', async () => {
  const readToken = async (page, token) => page.locator('.timetag-shell').evaluate((shell, variableName) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${variableName})`;
    shell.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);

  await withPage(async (page) => {
    const first = await addTask(page, 'Selection first');
    await addTask(page, 'Selection second');
    await page.getByRole('button', { name: 'Select', exact: true }).click();

    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const visible = selection.locator('button').filter({ hasText: /^Select visible$/ }).first();
    const clear = selection.getByRole('button', { name: 'Clear selection', exact: true });
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    const complete = selection.getByRole('button', { name: /^(Mark as complete|Complete)$/ });
    const remove = selection.getByRole('button', { name: 'Delete', exact: true });
    await Promise.all([selection.waitFor(), visible.waitFor(), clear.waitFor(), exit.waitFor(), complete.waitFor(), remove.waitFor()]);
    assert.equal(await visible.getAttribute('aria-label'), 'Select visible tasks', 'the compact Select visible label retains its descriptive accessible name');

    const [surface, selectedSurface] = await Promise.all([readToken(page, '--tt-surface'), readToken(page, '--tt-selection-bg')]);
    const barPaint = await selection.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, borderTopWidth: style.borderTopWidth, borderTopColor: style.borderTopColor };
    });
    assert.equal(barPaint.background, surface, 'selection actions use the themed neutral surface rather than the selection fill');
    assert.notEqual(barPaint.background, selectedSurface, 'selection actions are not rendered as a solid selected-state block');
    assert.equal(barPaint.borderTopWidth, '1px', 'selection actions retain their subtle one-pixel boundary');

    const visibleRest = await visible.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, borderTopWidth: style.borderTopWidth };
    });
    assert.equal(visibleRest.borderTopWidth, '0px', 'Select visible is a flat checkbox control, not an enclosed button');
    assert.equal(await visible.locator('[data-state="empty"]').count(), 1, 'Select visible begins with an empty marker');
    await visible.hover();
    assert.notEqual(await visible.locator('[data-state="empty"]').evaluate((element) => getComputedStyle(element, '::after').content), 'none', 'hovering an empty Select visible marker paints the compact inner fill');

    assert.equal(await visible.getAttribute('aria-pressed'), 'false', 'empty visible selection exposes the false pressed state');
    await first.getByRole('checkbox', { name: 'Select Selection first', exact: true }).check();
    assert.match((await selection.locator('[aria-live="polite"]').textContent()) ?? '', /^1\s*\/\s*2\s+selected$/i, 'the compact count reports selected and visible tasks');
    assert.equal(await visible.locator('[data-state="mixed"]').count(), 1, 'one selected task produces the partial marker');
    assert.equal(await visible.getAttribute('aria-pressed'), 'mixed', 'partial visible selection exposes the mixed pressed state');
    await visible.click();
    assert.match((await selection.locator('[aria-live="polite"]').textContent()) ?? '', /^2\s*\/\s*2\s+selected$/i, 'Select visible reports the fully selected visible set');
    assert.equal(await visible.locator('[data-state="checked"]').count(), 1, 'Select visible exposes its checked marker once all visible tasks are selected');
    assert.equal(await visible.getAttribute('aria-pressed'), 'true', 'all visible tasks selected exposes the true pressed state');
    await visible.click();
    assert.match((await selection.locator('[aria-live="polite"]').textContent()) ?? '', /^0\s*\/\s*2\s+selected$/i, 'clearing Select visible returns to the empty count');
    assert.equal(await visible.locator('[data-state="empty"]').count(), 1, 'clearing Select visible returns the marker to empty');
    assert.equal(await clear.isDisabled(), true, 'Clear selection is unavailable when nothing is selected');

    await first.getByRole('checkbox', { name: 'Select Selection first', exact: true }).check();
    const controls = selection.getByRole('button');
    const controlCount = await controls.count();
    for (let index = 0; index < controlCount; index += 1) {
      const rect = await box(controls.nth(index));
      assert.ok(rect.height >= 44, `selection control ${index + 1} keeps a 44px minimum hit target at 745px`);
    }
    const [countBox, visibleBox, clearBox, exitBox, completeBox] = await Promise.all([
      box(selection.locator('[aria-live="polite"]')), box(visible), box(clear), box(exit), box(complete),
    ]);
    for (const upperControl of [visibleBox, clearBox, exitBox]) {
      assert.ok(Math.abs(upperControl.y - countBox.y) <= 12, 'count, visible selection, Clear and Exit remain in the upper row at 745px');
    }
    assert.ok(completeBox.y >= countBox.y + 40, 'bulk commands begin on their own row below the selection status');

    await Promise.all([settleControlPaint(remove), settleControlPaint(complete)]);
    const deletePaint = await remove.evaluate((element) => getComputedStyle(element).borderTopColor);
    assert.equal(deletePaint, await readToken(page, '--tt-danger'), 'Delete retains the themed danger outline');
    const readPaint = (locator) => locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return `${style.backgroundColor}|${style.borderTopColor}|${style.color}`;
    });
    const completeRest = await readPaint(complete);
    await complete.hover();
    await settleControlPaint(complete);
    const completeHover = await readPaint(complete);
    assert.notEqual(completeHover, completeRest, 'enabled Complete gains a themed green hover state from its neutral rest state');
    const completePressBox = await box(complete);
    await page.mouse.move(completePressBox.x + (completePressBox.width / 2), completePressBox.y + (completePressBox.height / 2));
    await page.mouse.down();
    await settleControlPaint(complete);
    assert.notEqual(await readPaint(complete), completeHover, 'enabled Complete gains a distinct themed press state beyond hover');
    await page.mouse.move(0, 0);
    await page.mouse.up();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the 745px selection toolbar has no horizontal overflow');
  }, { width: 745, height: 820 });

  await withPage(async (page) => {
    await addTask(page, 'Narrow selection first');
    await addTask(page, 'Narrow selection second');
    await enterSelection(page, selectionCopy.en);
    const selection = page.getByRole('group', { name: 'Selected task actions', exact: true });
    const clear = selection.getByRole('button', { name: 'Clear selection', exact: true });
    const exit = selection.getByRole('button', { name: 'Exit selection', exact: true });
    const visible = selection.locator('button').filter({ hasText: /^Select visible$/ }).first();
    await Promise.all([selection.waitFor(), clear.waitFor(), exit.waitFor(), visible.waitFor()]);
    const [clearBox, exitBox, visibleBox] = await Promise.all([box(clear), box(exit), box(visible)]);
    assert.ok(Math.abs(clearBox.y - exitBox.y) <= 12, 'Clear and Exit remain grouped together after narrow reflow');
    assert.ok(clearBox.y >= visibleBox.y, 'narrow reflow keeps quiet controls below or alongside the visible-selection status without overlap');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the narrow selection toolbar has no horizontal overflow');
  }, { width: 390, height: 820 });
});

test('selection toolbar reflows commands without losing the quiet pair, Exit feedback, or keyboard order', async () => {
  const sameLine = (first, second) => Math.abs(first.y - second.y) <= 12;
  const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

  for (const [language, width] of [['en', 1248], ['ru', 1248], ['en', 875]]) {
    await withPage(async (page) => {
      const { selection, controls } = await openSelection(page, language, 'Wide ' + language + ' ' + width);
      const [bar, count, visible, clear, exit, start, remove] = await Promise.all([
        box(selection),
        box(selection.locator('[aria-live="polite"]')),
        box(controls.visible),
        box(controls.clear),
        box(controls.exit),
        box(controls.start),
        box(controls.remove),
      ]);
      assert.ok(bar.height <= 76, language + ' ' + width + 'px selection panel is a single compact row');
      for (const control of [visible, clear, exit, start, remove]) assert.ok(control.height >= 44, language + ' ' + width + 'px controls keep 44px targets');
      for (const control of [visible, clear, exit, start, remove]) assert.ok(sameLine(count, control), language + ' ' + width + 'px keeps status, commands, and quiet actions on one line');
      assert.ok(count.x < start.x && start.x < clear.x && clear.x < exit.x, language + ' ' + width + 'px keeps commands visually between selection state and the quiet pair');
      assert.equal(await noOverflow(page), true, language + ' ' + width + 'px selection toolbar has no horizontal overflow');
    }, { width, height: 820 }, { language });
  }

  for (const [language, width] of [['en', 745], ['en', 521], ['ru', 521]]) {
    await withPage(async (page) => {
      const { selection, controls } = await openSelection(page, language, 'Medium selection ' + language + ' ' + width);
    const [bar, count, visible, clear, exit, start, pause, reset, complete, archive, remove] = await Promise.all([
      box(selection),
      box(selection.locator('[aria-live="polite"]')),
      box(controls.visible),
      box(controls.clear),
      box(controls.exit),
      box(controls.start),
      box(controls.pause),
      box(controls.reset),
      box(controls.complete),
      box(controls.archive),
      box(controls.remove),
    ]);
    for (const control of [visible, clear, exit]) assert.ok(sameLine(count, control), language + ' ' + width + 'px keeps Select visible and the quiet pair in the header row');
    const commands = [start, pause, reset, complete, archive, remove];
    for (const command of commands) assert.ok(sameLine(start, command), language + ' ' + width + 'px keeps every active command in one dedicated second row');
    for (const compactCommand of [pause, reset, remove]) {
      assert.ok(Math.abs(compactCommand.width - start.width) <= 2, language + ' ' + width + 'px gives Start, Pause, Reset, and Delete the same compact width');
    }
    assert.ok(Math.abs(complete.width - archive.width) <= 2, language + ' ' + width + 'px gives Complete and Archive equal widths');
    assert.ok(complete.width >= start.width + 8, language + ' ' + width + 'px makes Complete and Archive modestly wider than compact commands');
    const gaps = [pause.x - (start.x + start.width), reset.x - (pause.x + pause.width), complete.x - (reset.x + reset.width), archive.x - (complete.x + complete.width), remove.x - (archive.x + archive.width)];
    for (const gap of gaps) assert.ok(Math.abs(gap - gaps[0]) <= 2, language + ' ' + width + 'px keeps matching gaps across the full-width command row');
    assert.ok(Math.abs(start.x - bar.x) <= 20, language + ' ' + width + 'px command row starts at the selection content edge');
    assert.ok(Math.abs((bar.x + bar.width) - (remove.x + remove.width)) <= 20, language + ' ' + width + 'px command row reaches the selection content edge');
    assert.ok(start.y >= count.y + 40, language + ' ' + width + 'px starts contextual commands together below the header row');
    assert.equal(await noOverflow(page), true, language + ' ' + width + 'px selection toolbar has no horizontal overflow');
    }, { width, height: 820 }, { language });
  }

  for (const [language, width] of [['en', 390], ['ru', 390], ['en', 320], ['ru', 320]]) {
    await withPage(async (page) => {
      const { controls } = await openSelection(page, language, 'Narrow ' + language + ' ' + width);
      const commands = await Promise.all([
        box(controls.start),
        box(controls.pause),
        box(controls.reset),
        box(controls.complete),
        box(controls.archive),
        box(controls.remove),
      ]);
      const [clear, exit] = await Promise.all([box(controls.clear), box(controls.exit)]);
      assert.ok(sameLine(clear, exit), language + ' ' + width + 'px keeps Clear and Exit together');
      assert.ok(sameLine(commands[0], commands[1]) && sameLine(commands[1], commands[2]), language + ' ' + width + 'px keeps Start, Pause, and Reset together');
      assert.ok(sameLine(commands[3], commands[4]) && sameLine(commands[4], commands[5]), language + ' ' + width + 'px keeps Complete, Archive, and Delete together');
      assert.ok(commands[3].y >= commands[0].y + 40, language + ' ' + width + 'px moves the second active command group to its own row');
      for (const row of [commands.slice(0, 3), commands.slice(3)]) {
        assert.ok(Math.abs(row[0].width - row[1].width) <= 2 && Math.abs(row[1].width - row[2].width) <= 2, language + ' ' + width + 'px makes each three-command mobile row equal-width');
        assert.ok(Math.abs(row[0].x - commands[0].x) <= 2, language + ' ' + width + 'px aligns both three-command mobile rows to the same left edge');
        assert.ok(Math.abs((row[2].x + row[2].width) - (commands[2].x + commands[2].width)) <= 2, language + ' ' + width + 'px aligns both three-command mobile rows to the same right edge');
      }
      for (const control of [...commands, clear, exit]) assert.ok(control.height >= 44, language + ' ' + width + 'px keeps every selection control tappable');
      assert.equal(await noOverflow(page), true, language + ' ' + width + 'px selection toolbar has no horizontal overflow');
    }, { width, height: 820 }, { language });
  }

  for (const theme of ['classic-light', 'classic-dark']) {
    await withPage(async (page) => {
      const { controls } = await openSelection(page, 'en', 'Exit ' + theme);
      await page.locator('.timetag-shell').evaluate((shell, selectedTheme) => shell.setAttribute('data-theme', selectedTheme), theme);
      const paint = () => controls.exit.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.backgroundColor, style.borderColor, style.color].join('|');
      });
      const exitRest = await controls.exit.evaluate((element) => {
        const style = getComputedStyle(element);
        return { borderTopWidth: style.borderTopWidth, outlineStyle: style.outlineStyle, boxShadow: style.boxShadow };
      });
      assert.equal(exitRest.borderTopWidth, '0px', theme + ' Exit selection remains borderless at rest');
      const exitIcon = controls.exit.locator('svg[aria-hidden="true"]:visible');
      assert.equal(await exitIcon.count(), 1, theme + ' Exit selection exposes one decorative close icon');
      const iconMetrics = await exitIcon.evaluate((icon) => {
        const rect = icon.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      });
      assert.ok(iconMetrics.width <= 16 && iconMetrics.height <= 16, theme + ' Exit selection uses a small close icon');
      const rest = await paint();
      await controls.exit.hover();
      await page.waitForTimeout(180);
      const hover = await paint();
      assert.notEqual(hover, rest, theme + ' Exit selection has visible hover feedback');
      const exitBox = await box(controls.exit);
      await page.mouse.move(exitBox.x + (exitBox.width / 2), exitBox.y + (exitBox.height / 2));
      await page.mouse.down();
      await page.waitForTimeout(180);
      const press = await paint();
      await page.mouse.move(exitBox.x + exitBox.width + 10, exitBox.y + exitBox.height + 10);
      await page.mouse.up();
      assert.notEqual(press, hover, theme + ' Exit selection has a distinct pressed state');
      assert.equal(await controls.clear.isDisabled(), true, theme + ' Clear remains disabled until a task is selected');
    }, { width: 745, height: 820 });
  }

  for (const width of [1248, 320]) {
    await withPage(async (page) => {
      const { selection, controls, copy, launcher } = await openSelection(page, 'en', 'Keyboard ' + width);
      await controls.visible.click();
      await controls.visible.focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), copy.clear, width + 'px Tab reaches Clear after Select visible');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), copy.exit, width + 'px Tab reaches Exit after Clear');
      assert.equal(await controls.exit.evaluate((element) => element === document.activeElement), true, width + 'px Exit selection receives keyboard focus after Tab');
      const focusPaint = await controls.exit.evaluate((element) => {
        const style = getComputedStyle(element);
        return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, boxShadow: style.boxShadow };
      });
      assert.ok((focusPaint.outlineStyle !== 'none' && focusPaint.outlineWidth !== '0px') || focusPaint.boxShadow !== 'none', width + 'px Exit selection has a visible keyboard focus treatment');
      await page.keyboard.press('Tab');
      const contextualCommands = [controls.start, controls.pause, controls.reset, controls.complete, controls.archive, controls.remove];
      const firstEnabled = (await Promise.all(contextualCommands.map(async (command) => ({
        command,
        disabled: await command.isDisabled(),
        ariaDisabled: await command.getAttribute('aria-disabled'),
      })))).find(({ disabled, ariaDisabled }) => !disabled && ariaDisabled !== 'true')?.command;
      assert.ok(firstEnabled, width + 'px has an enabled contextual command after selecting a task');
      assert.equal(await firstEnabled.evaluate((element) => document.activeElement === element), true, width + 'px Tab reaches the first enabled task command after Exit');
      await controls.exit.focus();
      await page.keyboard.press('Enter');
      await selection.waitFor({ state: 'hidden' });
      await page.waitForFunction((element) => document.activeElement === element, await launcher.elementHandle());
      assert.equal(await launcher.evaluate((element) => document.activeElement === element), true, width + 'px Exit restores focus to the selection launcher');
    }, { width, height: 820 });
  }
});
