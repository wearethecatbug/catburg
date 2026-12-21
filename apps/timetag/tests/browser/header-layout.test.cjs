const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.pathname !== '/' || origin.port === '3003') {
  throw new Error('TIMETAG_E2E_URL must use an isolated loopback origin at /.');
}

const widths = [320, 360, 390, 650, 651, 700, 768, 920, 921, 1024, 1280];

async function withPage(run, { language = 'en-US', width = 1280 } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width, height: 800 }, locale: language });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error));
  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `browser errors: ${pageErrors.map(String).join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function strings(language) {
  return language === 'ru'
    ? { language: 'Язык интерфейса', tasks: 'Задачи', reminders: 'Напоминания', todo: 'TODO', navigation: 'Разделы планировщика' }
    : { language: 'Interface language', tasks: 'Tasks', reminders: 'Reminders', todo: 'TODO', navigation: 'Planner sections' };
}

async function visibleBox(locator) {
  await locator.waitFor();
  assert.equal(await locator.isVisible(), true, 'expected a visible header target');
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, 'expected a non-empty header target');
  return box;
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

async function headerTargets(page, copy) {
  const navigation = page.getByRole('navigation', { name: copy.navigation, exact: true });
  const targets = [
    ['tasks', navigation.getByRole('button', { name: copy.tasks, exact: true })],
    ['reminders', navigation.getByRole('button', { name: copy.reminders, exact: true })],
    ['todo', navigation.getByRole('button', { name: copy.todo, exact: true })],
  ];
  for (const [name, locator] of targets) {
    const box = await visibleBox(locator);
    assert.ok(box.x >= 0 && box.x + box.width <= (await page.viewportSize()).width, `${name} stays within the viewport`);
  }
  return targets;
}

async function clickLanguageCenter(page, copy) {
  const control = page.getByRole('combobox', { name: copy.language, exact: true });
  const box = await visibleBox(control);
  await control.click({ position: { x: box.width / 2, y: box.height / 2 } });
  return control;
}

async function focusWithTab(page, target) {
  await page.evaluate(() => document.activeElement?.blur());
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((element) => document.activeElement === element)) return;
  }
  assert.fail('the target was not reachable with Tab');
}

async function focusAppearance(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    // A positive offset paints outside the control. At compact widths the
    // navigation paints that area; at desktop widths its transparent surface
    // exposes the header pseudo-element behind it. A non-positive offset is
    // painted over the control itself.
    const navigation = element.closest('.timetag-navigation-shell') || element.parentElement;
    const header = element.closest('header');
    const parse = (color) => color.match(/\d+(?:\.\d+)?/g)?.map(Number) || [];
    const paintedColor = (candidate) => {
      const color = parse(candidate);
      return color.length >= 3 && (color.length < 4 || color[3] > 0) ? color.slice(0, 3) : null;
    };
    const offset = Number.parseFloat(style.outlineOffset);
    const surroundingSurface = paintedColor(getComputedStyle(navigation).backgroundColor)
      || (header && paintedColor(getComputedStyle(header, '::before').backgroundColor))
      || (header && paintedColor(getComputedStyle(header).backgroundColor));
    const surface = offset <= 0
      ? paintedColor(style.backgroundColor) || surroundingSurface
      : surroundingSurface || paintedColor(style.backgroundColor);
    const luminance = (rgb) => rgb.map((value) => {
      const channel = value / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    const outline = parse(style.outlineColor).slice(0, 3);
    return {
      focused: document.activeElement === element,
      visible: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
      contrast: outline.length === 3 && surface?.length === 3
        ? (Math.max(luminance(outline), luminance(surface)) + 0.05) / (Math.min(luminance(outline), luminance(surface)) + 0.05)
        : 0,
    };
  });
}

test('header keeps localized sections and the language hit target separate at every target width', async (t) => {
  for (const language of ['en', 'ru']) {
    await t.test(language, async () => {
      await withPage(async (page) => {
        const copy = strings(language);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 });
          const targets = await headerTargets(page, copy);
          const boxes = await Promise.all(targets.map(async ([name, locator]) => [name, await visibleBox(locator)]));
          const languageControl = page.getByRole('combobox', { name: copy.language, exact: true });
          if (await languageControl.isVisible()) boxes.push(['language', await visibleBox(languageControl)]);
          for (let index = 0; index < boxes.length; index += 1) {
            for (let other = index + 1; other < boxes.length; other += 1) {
              assert.equal(overlaps(boxes[index][1], boxes[other][1]), false, `${width}px: ${boxes[index][0]} and ${boxes[other][0]} do not overlap`);
            }
          }
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}px has no document horizontal overflow`);
          if (await languageControl.isVisible()) {
            const previous = await page.locator('html').getAttribute('lang');
            const control = await clickLanguageCenter(page, copy);
            if (await control.evaluate((element) => element instanceof HTMLSelectElement)) {
              const nextValue = await control.evaluate((element) => [...element.options].find((option) => option.value !== element.value)?.value);
              assert.ok(nextValue, 'language select has an alternative option');
              await control.selectOption(nextValue);
            } else {
              await page.getByRole('option', { name: language === 'ru' ? /^(English|Английский)$/ : /^(Russian|Русский)$/ }).click();
            }
            await page.waitForFunction((before) => document.documentElement.lang !== before, previous);
            const switchedCopy = strings(language === 'ru' ? 'en' : 'ru');
            const returnControl = page.getByRole('combobox', { name: switchedCopy.language, exact: true });
            if (await returnControl.evaluate((element) => element instanceof HTMLSelectElement)) {
              await returnControl.selectOption({ index: 0 });
            } else {
              await clickLanguageCenter(page, switchedCopy);
              await page.getByRole('option', { name: language === 'ru' ? /^(Russian|Русский)$/ : /^(English|Английский)$/ }).click();
            }
            await page.waitForFunction((before) => document.documentElement.lang === before, previous);
          }
        }
      }, { language: language === 'ru' ? 'ru-RU' : 'en-US' });
    });
  }
});

test('section buttons retain aria-current, keyboard focus, and 3:1 outline contrast in every theme', async () => {
  await withPage(async (page) => {
    const copy = strings('en');
    const navigation = page.getByRole('navigation', { name: copy.navigation, exact: true });
    const tasks = navigation.getByRole('button', { name: copy.tasks, exact: true });
    const reminders = navigation.getByRole('button', { name: copy.reminders, exact: true });
    const todo = navigation.getByRole('button', { name: copy.todo, exact: true });
    for (const theme of ['Classic Light', 'Classic Dark', 'Airy Pink', 'Night Shift']) {
      await page.getByRole('button', { name: /^Change theme/ }).click();
      await page.getByRole('menuitemradio', { name: theme, exact: true }).click();
      if (theme === 'Night Shift') {
        const lamp = page.getByRole('button', { name: /Night Shift lamp on/i });
        assert.equal(await lamp.isVisible(), true, 'Night Shift retains an enabled lamp control');
        await lamp.click();
        assert.equal(await page.getByRole('button', { name: /Night Shift lamp off/i }).isVisible(), true, 'Night Shift lamp remains switchable');
        await page.getByRole('button', { name: /Night Shift lamp off/i }).click();
      }
      await focusWithTab(page, tasks);
      assert.equal(await tasks.getAttribute('aria-current'), 'page', `${theme}: active section identifies the current page`);
      assert.equal(await reminders.getAttribute('aria-current'), null, `${theme}: inactive section has no current-page claim`);
      assert.equal(await todo.getAttribute('aria-current'), null, `${theme}: TODO has no current-page claim while Tasks is selected`);
      const focus = await focusAppearance(tasks);
      assert.equal(focus.focused, true, `${theme}: keyboard focus reaches the active section`);
      assert.equal(focus.visible, true, `${theme}: active section exposes a visible outline`);
      assert.ok(focus.contrast >= 3, `${theme}: outline contrast is at least 3:1 (observed ${focus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Tab');
      const inactiveFocus = await focusAppearance(reminders);
      assert.equal(inactiveFocus.focused, true, `${theme}: Tab reaches the inactive section immediately after the active section`);
      assert.equal(inactiveFocus.visible, true, `${theme}: inactive section exposes a visible outline`);
      assert.ok(inactiveFocus.contrast >= 3, `${theme}: inactive outline contrast is at least 3:1 (observed ${inactiveFocus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Tab');
      const todoFocus = await focusAppearance(todo);
      assert.equal(todoFocus.focused, true, `${theme}: Tab reaches TODO after Reminders`);
      assert.equal(todoFocus.visible, true, `${theme}: TODO exposes a visible outline`);
      assert.ok(todoFocus.contrast >= 3, `${theme}: TODO outline contrast is at least 3:1 (observed ${todoFocus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await reminders.evaluate((element) => document.activeElement === element), true, `${theme}: Shift+Tab returns from TODO to Reminders`);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await tasks.evaluate((element) => document.activeElement === element), true, `${theme}: Shift+Tab returns to the active section`);
    }
  });
});
