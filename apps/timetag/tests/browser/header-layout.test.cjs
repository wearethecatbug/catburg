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

async function withPage(run, { language = 'en-US', width = 1280, height = 800, beforeLoad } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width, height }, locale: language });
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
  await page.route('**/api/account/current', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) });
  });
  try {
    if (beforeLoad) await beforeLoad(page);
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `browser errors: ${pageErrors.map(String).join('\n')}`);
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `failed requests: ${failedRequests.join('\n')}`);
    assert.deepEqual(responseErrors, [], `HTTP errors: ${responseErrors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function strings(language) {
  return language === 'ru'
    ? { language: 'Язык интерфейса', tasks: 'Задачи', reminders: 'Напоминания', todo: 'Дела', navigation: 'Разделы планировщика' }
    : { language: 'Interface language', tasks: 'Tasks', reminders: 'Reminders', todo: 'To-do', navigation: 'Planner sections' };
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

async function focusAppearance(locator, conservativeSurface) {
  return locator.evaluate((element, fallbackSurface) => {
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
    const observedSurface = (offset <= 0
      ? paintedColor(style.backgroundColor) || surroundingSurface
      : surroundingSurface || paintedColor(style.backgroundColor));
    // A gradient is not exposed as a single computed backgroundColor. Where a
    // contract supplies its darkest painted stop, use that conservative backing
    // rather than the transparent ancestor's white fallback.
    const surface = fallbackSurface || observedSurface;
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
  }, conservativeSurface);
}

async function selectedAppearance(locator) {
  return locator.evaluate((element) => {
    const appearances = [element, '::before', '::after'].map((target) => {
      const style = getComputedStyle(element, target === element ? null : target);
      return {
        borderWidths: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].map(Number.parseFloat),
        insets: [style.top, style.right, style.bottom, style.left].map(Number.parseFloat),
        borderRadius: Number.parseFloat(style.borderRadius),
        backgroundColor: style.backgroundColor,
        fontSize: Number.parseFloat(style.fontSize),
        fontWeight: Number.parseFloat(style.fontWeight),
      };
    });
    return {
      hasOnePixelContour: appearances.some(({ borderWidths, borderRadius }) => borderWidths.every((width) => width === 1) && borderRadius > 0),
      hasRequiredInset: appearances.some(({ borderWidths, borderRadius, insets }) => borderWidths.every((width) => width === 1) && borderRadius > 0 && insets[0] === 4 && insets[1] === 2 && insets[2] === 4 && insets[3] === 2),
      label: appearances[0],
    };
  });
}

async function interactionAppearance(locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.color, style.backgroundColor, style.borderColor, style.boxShadow, style.opacity, style.transform];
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

test('Classic Light exposes a viewport-wide mint band and open selected tab at every supported header width', async (t) => {
  for (const language of ['en', 'ru']) {
    await t.test(language, async () => {
      await withPage(async (page) => {
        const copy = strings(language);
        const navigation = page.getByRole('navigation', { name: copy.navigation, exact: true });
        const controls = navigation.locator('[class*="sectionControls"]');
        const header = page.locator('.timetag-header-inner');
        const tasks = navigation.getByRole('button', { name: copy.tasks, exact: true });
        const reminders = navigation.getByRole('button', { name: copy.reminders, exact: true });
        const todo = navigation.getByRole('button', { name: copy.todo, exact: true });

        for (const width of [320, 390, 1036, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          const band = await controls.evaluate((element) => {
            const style = getComputedStyle(element);
            const before = getComputedStyle(element, '::before');
            return { width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, image: `${style.backgroundImage} ${before.backgroundImage}` };
          });
          assert.ok(Math.abs(band.width - width) <= 1, `${language}/${width}: the Classic Light mint band spans the viewport`);
          assert.equal(band.height, 50, `${language}/${width}: the mint band is exactly 50px high`);
          assert.equal(await header.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(255, 255, 255)', `${language}/${width}: the brand and action row remains white above the band`);
          assert.match(band.image, /linear-gradient\(100deg/, `${language}/${width}: the header uses the approved 100deg gradient`);
          for (const color of ['rgb(197, 230, 213)', 'rgb(209, 235, 223)', 'rgb(196, 228, 223)']) {
            assert.ok(band.image.includes(color), `${language}/${width}: the mint band includes ${color}`);
          }
          for (const [name, control] of [[copy.tasks, tasks], [copy.reminders, reminders], [copy.todo, todo]]) {
            const box = await visibleBox(control);
            assert.ok(box.height >= 44, `${language}/${width}: ${name} retains a 44px target`);
            assert.ok(box.x >= 0 && box.x + box.width <= width, `${language}/${width}: ${name} is not clipped`);
          }
          const navigationBox = await visibleBox(navigation);
          assert.ok(Math.abs((navigationBox.x + (navigationBox.width / 2)) - (width / 2)) <= 1, `${language}/${width}: section navigation remains centered`);
          assert.equal(await tasks.evaluate((element) => getComputedStyle(element, '::before').backgroundColor), 'rgb(245, 247, 245)', `${language}/${width}: selected Tasks paints #f5f7f5 through its open-tab pseudo-element`);
          assert.equal(await tasks.evaluate((element) => getComputedStyle(element).fontSize), width <= 640 ? '13px' : '14px', `${language}/${width}: Classic Light uses its approved responsive label size`);
          assert.deepEqual(await tasks.evaluate((element) => {
            const style = getComputedStyle(element);
            return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
          }), ['0px', '0px', '0px', '0px'], `${language}/${width}: Classic Light selected tab has no legacy contour`);
        }
      }, {
        language: language === 'ru' ? 'ru-RU' : 'en-US',
        width: 1280,
        height: 800,
        beforeLoad: (page) => page.addInitScript(() => localStorage.setItem('timetag-theme', 'classic-light')),
      });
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
        assert.equal(await page.locator('.timetag-header-inner').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(9, 11, 12)', 'Night Shift gives the rendered header its neutral near-black background');
        assert.equal(await page.getByLabel(/Night Shift lamp/i).count(), 0, 'Night Shift does not expose a lamp control in the header');
      }
      if (theme === 'Airy Pink') {
        const paintedGradient = await page.locator('.timetag-shell[data-theme="airy-pink"]').evaluate((element) => getComputedStyle(element).backgroundImage.includes('gradient'));
        assert.equal(paintedGradient, true, 'Airy Pink paints its shell gradient before assessing focus contrast');
      }
      await focusWithTab(page, tasks);
      assert.equal(await tasks.getAttribute('aria-current'), 'page', `${theme}: active section identifies the current page`);
      assert.equal(await reminders.getAttribute('aria-current'), null, `${theme}: inactive section has no current-page claim`);
      assert.equal(await todo.getAttribute('aria-current'), null, `${theme}: To-do has no current-page claim while Tasks is selected`);
      const selected = await selectedAppearance(tasks);
      if (theme === 'Classic Light') {
        assert.equal(selected.hasOnePixelContour, false, 'Classic Light replaces the legacy 1px selected-section contour with the open-tab treatment');
        assert.equal(await tasks.evaluate((element) => getComputedStyle(element, '::before').backgroundColor), 'rgb(245, 247, 245)', 'Classic Light selected section flows into its open-tab pseudo-element');
      } else {
        assert.equal(selected.hasOnePixelContour, true, `${theme}: active section retains its rounded 1px contour`);
        assert.equal(selected.hasRequiredInset, true, `${theme}: active section contour has 4px vertical and 2px horizontal insets`);
        assert.match(selected.label.backgroundColor, /^(transparent|rgba\(0,\s*0,\s*0,\s*0\))$/, `${theme}: active section surface is transparent`);
      }
      assert.equal(selected.label.fontSize, theme === 'Classic Light' || theme === 'Airy Pink' ? 14 : 13, `${theme}: active section label uses the approved theme size`);
      assert.equal(selected.label.fontWeight, 600, `${theme}: active section label weight is 600`);
      await page.mouse.move(0, 0);
      const inactiveBeforeHover = await interactionAppearance(reminders);
      await reminders.hover();
      assert.notDeepEqual(await interactionAppearance(reminders), inactiveBeforeHover, `${theme}: inactive section exposes a distinct hover treatment`);
      const focus = await focusAppearance(tasks, theme === 'Classic Light' ? [196, 228, 223] : theme === 'Airy Pink' ? [235, 223, 234] : undefined);
      assert.equal(focus.focused, true, `${theme}: keyboard focus reaches the active section`);
      assert.equal(focus.visible, true, `${theme}: active section exposes a visible outline`);
      assert.ok(focus.contrast >= 3, `${theme}: outline contrast is at least 3:1 (observed ${focus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Tab');
      const inactiveFocus = await focusAppearance(reminders, theme === 'Classic Light' ? [196, 228, 223] : theme === 'Airy Pink' ? [235, 223, 234] : undefined);
      assert.equal(inactiveFocus.focused, true, `${theme}: Tab reaches the inactive section immediately after the active section`);
      assert.equal(inactiveFocus.visible, true, `${theme}: inactive section exposes a visible outline`);
      assert.ok(inactiveFocus.contrast >= 3, `${theme}: inactive outline contrast is at least 3:1 (observed ${inactiveFocus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Tab');
      const todoFocus = await focusAppearance(todo, theme === 'Classic Light' ? [196, 228, 223] : theme === 'Airy Pink' ? [235, 223, 234] : undefined);
      assert.equal(todoFocus.focused, true, `${theme}: Tab reaches To-do after Reminders`);
      assert.equal(todoFocus.visible, true, `${theme}: To-do exposes a visible outline`);
      assert.ok(todoFocus.contrast >= 3, `${theme}: To-do outline contrast is at least 3:1 (observed ${todoFocus.contrast.toFixed(2)}:1)`);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await reminders.evaluate((element) => document.activeElement === element), true, `${theme}: Shift+Tab returns from To-do to Reminders`);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await tasks.evaluate((element) => document.activeElement === element), true, `${theme}: Shift+Tab returns to the active section`);
    }
  });
});

test('compact language picker previews with the keyboard and commits only on Enter', async (t) => {
  for (const language of ['en', 'ru']) {
    await t.test(language, async () => {
      await withPage(async (page) => {
        const copy = strings(language);
        const control = page.getByRole('combobox', { name: copy.language, exact: true });
        const initialLanguage = await page.locator('html').getAttribute('lang');
        const trigger = await visibleBox(control);
        assert.ok(Math.abs(trigger.width - 56) <= 1, `${language}: compact trigger is 56px wide`);
        assert.ok(Math.abs(trigger.height - 36) <= 1, `${language}: compact trigger is 36px high`);
        assert.ok(Math.abs(await control.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)) - 13) <= 1, `${language}: compact language code is 13px`);

        const chevron = control.locator('svg');
        assert.equal(await chevron.count(), 1, `${language}: trigger has one SVG chevron`);
        const closedTransform = await chevron.evaluate((element) => getComputedStyle(element).transform);
        await clickLanguageCenter(page, copy);
        const listbox = page.getByRole('listbox');
        assert.equal(await listbox.isVisible(), true, `${language}: pointer opens the language menu`);
        const openedTransform = await chevron.evaluate((element) => getComputedStyle(element).transform);
        assert.notEqual(openedTransform, closedTransform, `${language}: chevron rotates when the menu opens`);

        const menu = await visibleBox(listbox);
        assert.ok(Math.abs(menu.width - 152) <= 1, `${language}: menu is 152px wide`);
        assert.ok(Math.abs((menu.x + menu.width) - (trigger.x + trigger.width)) <= 1, `${language}: menu right-aligns to trigger`);
        assert.ok(Math.abs(menu.y - (trigger.y + trigger.height) - 8) <= 1, `${language}: menu has an 8px trigger gap`);
        const options = listbox.getByRole('option');
        assert.equal(await options.count(), 2, `${language}: menu contains both languages`);
        for (let index = 0; index < 2; index += 1) {
          const option = options.nth(index);
          assert.ok(Math.abs((await visibleBox(option)).height - 40) <= 1, `${language}: option ${index + 1} is 40px tall`);
          assert.ok(Math.abs(await option.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)) - 14) <= 1, `${language}: option ${index + 1} text is 14px`);
        }

        const committed = listbox.getByRole('option', { selected: true });
        assert.equal(await committed.count(), 1, `${language}: one neutral committed option is selected`);
        assert.equal(await committed.locator('svg').count(), 1, `${language}: committed option has its unique SVG check`);
        assert.equal(await committed.evaluate((element) => !getComputedStyle(element).boxShadow.includes('inset')), true, `${language}: pointer opening does not paint an inset active ring`);
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.locator('html').getAttribute('lang'), initialLanguage, `${language}: ArrowDown only previews a language`);
        const previewId = await control.getAttribute('aria-activedescendant');
        const previewIndex = await options.evaluateAll((elements, activeId) => elements.findIndex((element) => element.id === activeId), previewId);
        assert.notEqual(previewIndex, -1, `${language}: keyboard navigation identifies the preview option`);
        const preview = options.nth(previewIndex);
        assert.equal(await preview.evaluate((element) => getComputedStyle(element).boxShadow.includes('inset') && getComputedStyle(element).boxShadow.includes('2px')), true, `${language}: preview has a 2px keyboard-active ring`);
        assert.equal(await committed.getAttribute('aria-selected'), 'true', `${language}: committed selection remains separate from preview`);
        await page.keyboard.press('Escape');
        assert.equal(await listbox.isVisible(), false, `${language}: Escape closes without committing`);
        assert.equal(await page.locator('html').getAttribute('lang'), initialLanguage, `${language}: Escape restores the committed language`);

        await clickLanguageCenter(page, copy);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForFunction((before) => document.documentElement.lang !== before, initialLanguage);
        assert.equal(await listbox.isVisible(), false, `${language}: Enter commits and closes the menu`);
        const changedLanguage = await page.locator('html').getAttribute('lang');
        const changedCopy = strings(changedLanguage === 'ru' ? 'ru' : 'en');
        await clickLanguageCenter(page, changedCopy);
        assert.equal(await page.getByRole('listbox').getByRole('option', { selected: true }).count(), 1, `${language}: committed selection is retained after reopening`);
      }, { language: language === 'ru' ? 'ru-RU' : 'en-US', width: 650 });
    });
  }
});

test('Night Shift keeps the rendered TimeTag identity clear of the compact language target at 481px', async () => {
  await withPage(async (page) => {
    const copy = strings('en');
    await page.getByRole('button', { name: /^Change theme/ }).click();
    await page.getByRole('menuitemradio', { name: 'Night Shift', exact: true }).click();
    assert.equal(await page.getByLabel(/Night Shift lamp/i).count(), 0, '481px: Night Shift has no lamp control to crowd the compact header');
    const languageControl = page.getByRole('combobox', { name: copy.language, exact: true });
    const target = await visibleBox(languageControl);
    assert.ok(target.width >= 44, '481px: language target remains at least 44px wide');
    assert.ok(target.height >= 36, '481px: language target retains its 36px compact height');
    const identityBounds = await page.locator('.timetag-header-identity').evaluate((identity) => {
      const range = document.createRange();
      range.selectNodeContents(identity);
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
      return { count: rects.length, right: Math.max(...rects.map((rect) => rect.right)) };
    });
    assert.ok(identityBounds.count > 0, '481px: TimeTag identity renders text bounds');
    assert.ok(identityBounds.right <= target.x + 1, `481px: rendered TimeTag text clears language target (right ${identityBounds.right}, target left ${target.x})`);
  }, { width: 481 });
});

function seedDawnRussianFixture(theme = 'airy-pink') {
  const now = Date.now();
  const titles = [
    'Собрать референсы для съёмки',
    'Подтвердить локацию',
    'Подготовить реквизит',
    'Сверить тайминг',
    'Отправить бриф',
    'Проверить свет',
    'Заказать воду',
    'Собрать команду',
    'Утвердить план',
    'Проверить звук',
    'Закрыть смету',
  ];
  localStorage.setItem('timetag-language', 'ru');
  localStorage.setItem('timetag-theme', theme);
  localStorage.setItem('timetag-tasks', JSON.stringify({
    formatVersion: 1,
    tasks: titles.map((title, index) => ({
      id: `dawn-row-${index + 1}`,
      title,
      workspace: 'work',
      status: 'active',
      timerMode: 'duration',
      remainingSec: index === 0 ? 1800 : 1500,
      originalDurationSec: index === 0 ? 1800 : 1500,
      timerStatus: index === 0 ? 'running' : 'idle',
      timerControls: { autoStart: true, autoPlay: false, autoReset: false, allowOverdue: false },
      reminders: [],
      createdAt: new Date(now - index - 1).toISOString(),
      updatedAt: new Date(now - index - 1).toISOString(),
      ...(index === 0 ? { lastTimerUpdateAt: new Date(now).toISOString() } : {}),
    })),
    reminders: [],
  }));
}

test('Airy Pink keeps the approved Russian dawn fixture readable and comfortably spaced', async (t) => {
  const cases = [
    { width: 390, height: 844, expectedFirstRowY: 353, expectedRowHeight: 96, expectedVisibleRows: 4, heading: false },
    { width: 900, height: 805, expectedFirstRowY: 371, expectedRowHeight: 75, expectedVisibleRows: 5, heading: true },
    { width: 1280, height: 720, expectedFirstRowY: 327, expectedRowHeight: 75, expectedVisibleRows: 5, heading: true },
    { width: 1280, height: 864, expectedFirstRowY: 335, expectedRowHeight: 75, expectedVisibleRows: 7, heading: true },
    { width: 1280, height: 1024, expectedFirstRowY: 347, expectedRowHeight: 75, expectedVisibleRows: 9, heading: true },
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.width}x${scenario.height}px`, async () => {
      await withPage(async (page) => {
        const shell = page.locator('.timetag-shell[data-theme="airy-pink"]');
        await shell.waitFor();
        assert.equal(await shell.getAttribute('data-theme'), 'airy-pink', `${scenario.width}px: fixture theme hydrates as Airy Pink`);
        const firstRow = page.locator('div[data-timer-mode]').filter({ hasText: 'Собрать референсы для съёмки' }).first();
        await firstRow.waitFor();
        const allRows = page.locator('div[data-timer-mode]');
        const activeStatusFilter = page.locator('.timetag-status-filter[aria-pressed="true"]');
        await activeStatusFilter.waitFor();
        await activeStatusFilter.evaluate(async (element) => {
          await Promise.all(element.getAnimations()
            .filter((animation) => animation.constructor.name === 'CSSTransition'
              && Number.isFinite(animation.effect?.getComputedTiming().activeDuration))
            .map((animation) => animation.finished));
        });
        assert.match(await activeStatusFilter.innerText(), /\b11\b/, `${scenario.width}x${scenario.height}px: the active-status count reports all eleven seeded tasks`);
        assert.ok(await allRows.count() >= scenario.expectedVisibleRows + 1, `${scenario.width}x${scenario.height}px: the first rendered page includes every expected visible row and one clipped row`);
        const firstBox = await firstRow.boundingBox();
        assert.ok(firstBox, `${scenario.width}px: the first row has bounds`);
        assert.ok(firstBox.y >= scenario.expectedFirstRowY - 2 && firstBox.y <= scenario.expectedFirstRowY + 3, `${scenario.width}px: first row starts at the approved position (observed ${firstBox.y})`);
        assert.ok(Math.abs(firstBox.height - scenario.expectedRowHeight) <= 4, `${scenario.width}px: row height follows the approved breakpoint target (observed ${firstBox.height})`);
        const mobileDock = page.locator('[class*="MobileTaskDock_dock"]');
        let visibleBottom = scenario.height;
        if (scenario.width === 390) {
          await mobileDock.waitFor();
          const dockBox = await mobileDock.boundingBox();
          assert.ok(dockBox, '390x844px: mobile dock has bounds');
          visibleBottom = dockBox.y;
        }
        const visibleRows = await allRows.evaluateAll((rows, bottom) => rows.filter((row) => {
          const box = row.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= bottom;
        }).length, visibleBottom);
        assert.equal(visibleRows, scenario.expectedVisibleRows, `${scenario.width}x${scenario.height}px: exactly the approved number of task rows is fully visible above the dock`);
        const taskHeading = page.getByRole('heading', { name: 'Ваши задачи', exact: true });
        assert.equal(await taskHeading.count(), 1, `${scenario.width}px: the task heading remains a unique semantic heading`);
        const headingContainer = taskHeading.locator('xpath=..');
        if (scenario.heading) {
          const headingBox = await taskHeading.boundingBox();
          assert.ok(headingBox && headingBox.width > 1 && headingBox.height > 1, `${scenario.width}px: task heading has a visible layout box`);
        } else {
          assert.equal(await headingContainer.evaluate((element) => {
            const style = getComputedStyle(element);
            return style.clip !== 'auto' || style.clipPath !== 'none' || element.getBoundingClientRect().width <= 1;
          }), true, `${scenario.width}px: task-heading container uses compact clipping rather than removing semantics`);
        }

        const title = firstRow.locator('[class*="TaskRow_title"]').first();
        const runningStatus = firstRow.locator('[class*="TaskRow_status"]').filter({ hasText: 'Запущен' });
        const clock = firstRow.locator('[class*="TaskRow_clock"]').first();
        const pause = firstRow.locator('button[data-timer-action]');
        const selectedWorkspace = page.locator('.timetag-workspace-tab--selected');
        const pressedStatus = page.locator('.timetag-status-filter[aria-pressed="true"]');
        const statusFilters = page.locator('.timetag-status-filter');
        const workspaceAdd = page.locator('.timetag-workspace-add-trigger');
        const serviceIcon = page.locator('.timetag-header-actions button.timetag-service-action svg').first();
        const cta = page.locator('.timetag-composer-add');
        const normalSeparatorRow = allRows.nth(2);
        for (const locator of [title, runningStatus, clock, pause, selectedWorkspace, pressedStatus, serviceIcon, cta, normalSeparatorRow]) await locator.waitFor();
        assert.equal(await firstRow.getAttribute('data-running'), 'true', 'the fresh auto-start fixture presents the first task as running');
        assert.equal(await title.evaluate((element) => getComputedStyle(element).color), 'rgb(53, 44, 53)', 'Airy Pink primary row title uses #352C35');
        assert.equal(await runningStatus.evaluate((element) => getComputedStyle(element).color), 'rgb(120, 107, 118)', 'Airy Pink “Запущен” status uses muted #786B76');
        assert.equal(await serviceIcon.evaluate((element) => getComputedStyle(element).color), 'rgb(103, 89, 101)', 'Airy Pink header service icon uses #675965');
        assert.equal(await normalSeparatorRow.evaluate((element) => getComputedStyle(element).borderTopColor), 'rgb(238, 231, 236)', 'normal task rows use #EEE7EC dividers');
        assert.equal(await selectedWorkspace.evaluate((element) => getComputedStyle(element).color), 'rgb(132, 78, 101)', 'selected workspace uses dusty #844E65');
        assert.equal(await selectedWorkspace.evaluate((element) => getComputedStyle(element, '::after').backgroundColor), 'rgb(168, 100, 123)', 'selected workspace underline uses #A8647B');
        assert.equal(await selectedWorkspace.evaluate((element) => getComputedStyle(element, '::after').height), '2px', 'selected workspace underline is 2px');
        assert.equal(await pressedStatus.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(255, 255, 255)', 'active status filter remains white');
        if (scenario.width === 390) {
          const taskContext = page.locator('[class*="TaskListWidget_taskContext"]');
          const composerForm = page.locator('.timetag-composer-slot form');
          for (const locator of [mobileDock, taskContext, composerForm, workspaceAdd]) await locator.waitFor();
          assert.ok(await statusFilters.evaluateAll((filters) => filters.every((filter) => {
            const box = filter.getBoundingClientRect();
            return box.width >= 44 && box.height >= 44;
          })), '390x844px: every status filter keeps a 44px minimum target');
          assert.ok(await workspaceAdd.evaluate((trigger) => {
            const box = trigger.getBoundingClientRect();
            return box.width >= 44 && box.height >= 44;
          }), '390x844px: workspace add keeps a 44px minimum target');
          const [contextBox, formBox] = await Promise.all([taskContext.boundingBox(), composerForm.boundingBox()]);
          assert.ok(contextBox && formBox && Math.abs(formBox.y - contextBox.y - contextBox.height - 16) <= 1, `390x844px: task context has a 16px gap before the composer form (observed ${formBox.y - contextBox.y - contextBox.height}px)`);
        }
        assert.equal(await firstRow.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(255, 243, 247)', 'running row uses #FFF3F7');
        assert.equal(await firstRow.evaluate((element) => getComputedStyle(element, '::before').backgroundColor), 'rgb(201, 51, 106)', 'running-row strip uses #C9336A');
        assert.equal(await clock.evaluate((element) => getComputedStyle(element).color), 'rgb(166, 41, 90)', 'running timer uses #A6295A');
        assert.equal(await pause.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(184, 40, 95)', 'running pause button uses #B8285F');
        assert.match(await cta.evaluate((element) => getComputedStyle(element).backgroundImage), /gradient/, 'composer CTA keeps its painted gradient');
        if (scenario.width > 640) {
          const search = page.locator('.timetag-task-search');
          await search.waitFor();
          assert.equal(await search.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(248, 244, 247)', 'desktop search wrapper uses #F8F4F7');
        }
      }, { language: 'ru-RU', width: scenario.width, height: scenario.height, beforeLoad: async (page) => page.addInitScript(seedDawnRussianFixture) });
    });
  }
});

test('Night Shift gives Russian timer digits and desktop search their approved interaction colors', async (t) => {
  for (const width of [1036, 390]) {
    await t.test(`${width}px`, async () => {
      await withPage(async (page) => {
        await page.locator('.timetag-shell[data-theme="night-shift"]').waitFor();

        const firstRow = page.locator('div[data-timer-mode]').filter({ hasText: 'Собрать референсы для съёмки' }).first();
        const clock = firstRow.locator('[class*="TaskRow_clock"]').first();
        const timerAction = firstRow.locator('button[data-timer-action]');
        await Promise.all([firstRow.waitFor(), clock.waitFor(), timerAction.waitFor()]);
        assert.equal(await firstRow.getAttribute('data-running'), 'true', `${width}px: seeded first task starts running`);
        assert.equal(await clock.evaluate((element) => getComputedStyle(element).color), 'rgb(220, 176, 112)', `${width}px: running digits use #DCB070`);

        await timerAction.click();
        const firstRowHandle = await firstRow.elementHandle();
        await page.waitForFunction((row) => row.getAttribute('data-time-status') === 'paused', firstRowHandle);
        assert.equal(await clock.evaluate((element) => getComputedStyle(element).color), 'rgb(232, 229, 214)', `${width}px: paused digits use #E8E5D6`);

        if (width > 640) {
          const search = page.locator('.timetag-task-search');
          const input = search.locator('input');
          await Promise.all([search.waitFor(), input.waitFor()]);
          assert.equal(await search.evaluate((element) => getComputedStyle(element).borderTopColor), 'rgb(108, 120, 124)', 'desktop: resting search border uses #6C787C');
          await search.hover();
          await page.waitForFunction(() => getComputedStyle(document.querySelector('.timetag-task-search')).borderTopColor === 'rgb(141, 152, 146)');
          assert.equal(await search.evaluate((element) => getComputedStyle(element).borderTopColor), 'rgb(141, 152, 146)', 'desktop: hovered search border uses #8D9892');
          await input.focus();
          await page.waitForFunction(() => getComputedStyle(document.querySelector('.timetag-task-search')).borderTopColor === 'rgb(237, 202, 137)');
          assert.equal(await search.evaluate((element) => getComputedStyle(element).borderTopColor), 'rgb(237, 202, 137)', 'desktop: focused search border uses #EDCA89');
          await input.blur();
          await page.mouse.move(0, 0);
          await page.waitForFunction(() => getComputedStyle(document.querySelector('.timetag-task-search')).borderTopColor === 'rgb(108, 120, 124)');
          assert.equal(await search.evaluate((element) => getComputedStyle(element).borderTopColor), 'rgb(108, 120, 124)', 'desktop: blurred search border returns to #6C787C');
        }
      }, { language: 'ru-RU', width, height: 844, beforeLoad: async (page) => page.addInitScript(seedDawnRussianFixture, 'night-shift') });
    });
  }
});
