const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');

const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.port === '3003' || origin.pathname !== '/') {
  throw new Error('TIMETAG_E2E_URL must name an isolated loopback origin and cannot target :3003.');
}

async function withPage(run, viewport, { language = 'en', locale = 'en-US' } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport, locale });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));
  await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
  await page.addInitScript((selectedLanguage) => localStorage.setItem('timetag-language', selectedLanguage), language);

  try {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `unexpected failed requests: ${failedRequests.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function composer(page) {
  const title = page.locator('#task-title');
  await title.waitFor();
  return { title, form: title.locator('xpath=ancestor::form[1]') };
}

async function submitButton(form) {
  const button = form.locator('button[type="submit"]');
  await button.waitFor();
  return button;
}

async function optionPanel(page) {
  const toggle = page.locator('[aria-controls="task-composer-details"]');
  await toggle.click();
  const panel = page.locator('#task-composer-details');
  await panel.waitFor({ state: 'visible' });
  return panel;
}

async function chooseMode(page, label) {
  await page.locator('#task-mode-btn').click();
  const labels = {
    Timer: /^(Timer|Таймер)$/,
    Pomodoro: /^(Pomodoro|Помодоро)$/,
    Deadline: /^(Deadline|Дедлайн)$/,
  };
  await page.getByRole('menuitem', { name: labels[label] ?? label, exact: typeof labels[label] === 'undefined' }).click();
}

async function describedText(page, control) {
  const ids = ((await control.getAttribute('aria-describedby')) || '').trim().split(/\s+/).filter(Boolean);
  return Promise.all(ids.map((id) => page.locator(`#${id}`).textContent()));
}

async function assertSubmitPresentation(page, { mode, autoStart, expected, deadlineCountdown }) {
  const { title, form } = await composer(page);
  const submit = await submitButton(form);
  await chooseMode(page, mode);
  if (mode !== 'Deadline') {
    const panel = await optionPanel(page);
    const startImmediately = panel.getByRole('checkbox', { name: /^(Start immediately|Запускать сразу)$/ });
    await startImmediately.setChecked(autoStart);
    await page.locator('[aria-controls="task-composer-details"]').click();
  }

  assert.equal((await submit.innerText()).trim(), expected, `${mode} exposes one exact visible submit line`);
  assert.equal(await page.getByRole('button', { name: expected, exact: true }).count(), 1, `${mode} exposes one submit with its exact accessible name`);
  assert.equal(await submit.locator('svg').count(), 0, `${mode} submit has no decorative icon`);
  assert.equal(await submit.locator('[class*="addBehavior"], [class*="addCopy"] > span:not([class*="addLabel"])').count(), 0, `${mode} submit has no visible subtext`);
  const description = (await describedText(page, submit)).join(' ');
  assert.equal(Boolean(description.trim()), true, `${mode} retains a distinct accessible action description`);
  if (deadlineCountdown) assert.match(description, /(countdown|отсч)/i, 'Deadline describes that its countdown begins even without Auto Start');
  return { title, submit, description };
}

function assertFits(box, viewport, label) {
  assert.ok(box, `${label} is measurable`);
  assert.ok(box.x >= -0.5 && box.y >= -0.5, `${label} remains reachable from the viewport origin`);
  assert.ok(box.x + box.width <= viewport.width + 0.5, `${label} does not clip at the right edge`);
  assert.ok(box.y + box.height <= viewport.height + 0.5, `${label} does not clip at the bottom edge`);
  assert.ok(box.width >= 24 && box.height >= 24, `${label} retains a usable target`);
}

async function assertTitleHasUsefulWidthOrOwnRow(title, mode, submit, viewport) {
  const titleGeometry = await title.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      bottom: box.bottom,
      usefulWidth: box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    };
  });
  const [modeBox, submitBox] = await Promise.all([mode.boundingBox(), submit.boundingBox()]);
  const controlsMovedOffTitleRow = [modeBox, submitBox].every((box) => box && box.y >= titleGeometry.bottom - 0.5);

  assert.ok(
    titleGeometry.usefulWidth >= 200 || controlsMovedOffTitleRow,
    `${viewport.width}px title keeps 200px of usable width or owns its row before the mode and submit controls`,
  );
}

test('a long task draft leaves the composer controls usable at every approved width', async () => {
  for (const language of [
    { language: 'en', locale: 'en-US' },
    { language: 'ru', locale: 'ru-RU' },
  ]) {
    for (const viewport of [
      { width: 320, height: 780 }, { width: 390, height: 780 }, { width: 650, height: 820 },
      { width: 657, height: 820 }, { width: 700, height: 820 }, { width: 768, height: 820 }, { width: 820, height: 820 },
      { width: 840, height: 820 }, { width: 892, height: 820 }, { width: 1078, height: 820 },
    ]) {
      await withPage(async (page) => {
        const { title, form } = await composer(page);
        const submit = await submitButton(form);
        const mode = page.locator('#task-mode-btn');
        await title.fill(`An intentionally long composer task name ${'that remains editable '.repeat(12)}`);

        const [titleBox, modeBox, submitBox] = await Promise.all([title.boundingBox(), mode.boundingBox(), submit.boundingBox()]);
        assertFits(titleBox, viewport, `${viewport.width}px title`);
        assertFits(modeBox, viewport, `${viewport.width}px mode`);
        assertFits(submitBox, viewport, `${viewport.width}px submit`);
        await assertTitleHasUsefulWidthOrOwnRow(title, mode, submit, viewport);
        assert.equal(await title.inputValue().then((value) => value.length >= 200), true, `${viewport.width}px retains a 200+ character draft`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `${viewport.width}px has no horizontal page overflow`);
      }, viewport, language);
    }
  }
});

test('localized Deadline ignores both Auto Start choices and creates a countdown rather than a work timer', async () => {
  for (const copy of [
    { language: 'en', locale: 'en-US', add: 'Add', countdown: 'Until due' },
    { language: 'ru', locale: 'ru-RU', add: 'Добавить', countdown: 'До срока' },
  ]) {
    for (const autoStart of [false, true]) {
      await withPage(async (page) => {
        const { title, form } = await composer(page);
        const submit = await submitButton(form);
        const panel = await optionPanel(page);
        await panel.getByRole('checkbox', { name: /^(Start immediately|Запускать сразу)$/ }).setChecked(autoStart);
        await page.locator('button[aria-controls="task-composer-details"]').click();
        await chooseMode(page, 'Deadline');

        assert.equal((await submit.innerText()).trim(), copy.add, `Deadline has the localized Add action after Auto Start is ${autoStart ? 'on' : 'off'}`);
        assert.equal(await page.getByRole('button', { name: copy.add, exact: true }).count(), 1, 'Deadline keeps one exact accessible Add action');
        assert.match((await describedText(page, submit)).join(' '), /(countdown|отсч)/i, 'Deadline always describes its countdown action');

        const taskTitle = `Deadline ${copy.language} ${autoStart ? 'on' : 'off'}`;
        await title.fill(taskTitle);
        await submit.click();
        const task = page.getByText(taskTitle, { exact: true });
        await task.waitFor();
        const row = task.locator('xpath=ancestor-or-self::*[@data-timer-mode][1]');
        await expectText(row, copy.countdown, 'a created Deadline visibly counts down to its due date');
        assert.equal(await row.getByRole('button', { name: /^(Start timer|Pause timer|Запустить таймер|Приостановить таймер)$/ }).count(), 0, 'a created Deadline has no work-timer control');
      }, { width: 390, height: 780 }, copy);
    }
  }
});

async function expectText(locator, text, message) {
  assert.ok(await locator.getByText(text, { exact: true }).count() >= 1, message);
}

test('Enter and click each add one task for Timer, Pomodoro, and Deadline in both locales', async () => {
  for (const copy of [
    { language: 'en', locale: 'en-US' },
    { language: 'ru', locale: 'ru-RU' },
  ]) {
    await withPage(async (page) => {
      const { title, form } = await composer(page);
      const submit = await submitButton(form);
      for (const [mode, expectedMode] of [['Timer', 'duration'], ['Pomodoro', 'pomodoro'], ['Deadline', 'deadline']]) {
        for (const action of ['Enter', 'click']) {
          await chooseMode(page, mode);
          const taskTitle = `${copy.language} ${mode} from ${action}`;
          await title.fill(taskTitle);
          if (action === 'Enter') await title.press('Enter');
          else await submit.click();
          const task = page.getByText(taskTitle, { exact: true });
          await task.waitFor();
          assert.equal(await task.count(), 1, `${mode} ${action} creates exactly one task`);
          assert.equal(await task.locator('xpath=ancestor-or-self::*[@data-timer-mode][1]').getAttribute('data-timer-mode'), expectedMode, `${mode} ${action} preserves its selected mode`);
        }
      }
    }, { width: 390, height: 780 }, copy);
  }
});

test('localized submit labels are a single accessible action for every timer state', async () => {
  for (const copy of [
    { language: 'en', locale: 'en-US', start: 'Add & start', add: 'Add' },
    { language: 'ru', locale: 'ru-RU', start: 'Добавить и запустить', add: 'Добавить' },
  ]) {
    await withPage(async (page) => {
      const timerOff = await assertSubmitPresentation(page, { mode: 'Timer', autoStart: false, expected: copy.add });
      const timerOffDescription = timerOff.description;
      const timerOn = await assertSubmitPresentation(page, { mode: 'Timer', autoStart: true, expected: copy.start });
      assert.notEqual(timerOn.description, timerOffDescription, 'Timer On and Off retain different accessible descriptions');
      const pomodoroOn = await assertSubmitPresentation(page, { mode: 'Pomodoro', autoStart: true, expected: copy.start });
      assert.notEqual(pomodoroOn.description, timerOffDescription, 'Pomodoro On remains distinguishable from Timer Off');
      const pomodoroOff = await assertSubmitPresentation(page, { mode: 'Pomodoro', autoStart: false, expected: copy.add });
      assert.notEqual(pomodoroOff.description, pomodoroOn.description, 'Pomodoro On and Off retain different accessible descriptions');
      const deadline = await assertSubmitPresentation(page, { mode: 'Deadline', expected: copy.add, deadlineCountdown: true });
      assert.notEqual(deadline.description, timerOffDescription, 'Deadline remains distinct from Timer Off');
    }, { width: 390, height: 780 }, copy);
  }
});

test('420px composer keeps the full 30-minute Timer controls in one ordered accessible row', async () => {
  for (const copy of [
    { language: 'en', locale: 'en-US', options: 'Show options', duration: '30 min', start: 'Add & start', add: 'Add' },
    { language: 'ru', locale: 'ru-RU', options: 'Показать параметры', duration: '30 мин', start: 'Добавить и запустить', add: 'Добавить' },
  ]) {
    await withPage(async (page) => {
      const { title, form } = await composer(page);
      const submit = await submitButton(form);
      await chooseMode(page, 'Timer');
      const duration = page.getByRole('button', { name: /^(Change timer duration|Изменить время таймера)/ });
      await duration.click();
      await page.getByRole('button', { name: /^(30 min|30 мин)$/ }).click();
      const durationText = (await duration.innerText()).trim();
      assert.ok(durationText.endsWith(copy.duration), 'the visible 30-minute duration is complete, without an ellipsis');
      assert.equal(durationText.includes('…'), false, 'the duration control has no inner ellipsis');
      const options = page.getByRole('button', { name: copy.options, exact: true });
      const optionsToggle = page.locator('button[aria-controls="task-composer-details"]');
      const boxes = await Promise.all([title.boundingBox(), page.locator('#task-mode-btn').boundingBox(), duration.boundingBox(), options.boundingBox(), submit.boundingBox()]);
      const [titleBox, modeBox, durationBox, optionsBox, submitBox] = boxes;
      assert.ok([modeBox, durationBox, optionsBox, submitBox].every((box) => box.y > titleBox.y), 'mode, duration, Options, and submit are below the title');
      const centers = [modeBox, durationBox, optionsBox, submitBox].map((box) => box.y + box.height / 2);
      assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, 'Timer controls share one row by their visual centers');
      assert.ok(modeBox.x < durationBox.x && durationBox.x < optionsBox.x && optionsBox.x < submitBox.x, 'Timer controls retain their reading order');
      assert.ok(optionsBox.width >= 44 && optionsBox.height >= 44, 'icon-only Options remains a 44px target');
      await title.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.getByRole('tooltip').filter({ hasText: copy.options }).waitFor({ state: 'visible' });
      await page.keyboard.press('Enter');
      assert.equal(await optionsToggle.getAttribute('aria-expanded'), 'true', 'focused Options opens with Enter');
      await page.getByRole('checkbox', { name: /^(Start immediately|Запускать сразу)$/ }).check();
      await optionsToggle.click();
      assert.equal((await submit.innerText()).trim(), copy.start, 'On keeps the full localized Add & start action visible');
      await title.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await page.getByRole('checkbox', { name: /^(Start immediately|Запускать сразу)$/ }).uncheck();
      await optionsToggle.click();
      assert.equal((await submit.innerText()).trim(), copy.add, 'Off keeps the full localized Add action visible');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, '420px composer has no horizontal overflow');
    }, { width: 420, height: 1107 }, copy);
  }
});

test('responsive Timer control group keeps its shared surface, separators, Options copy, and submit spacing', async () => {
  async function timerControls(page) {
    const { title, form } = await composer(page);
    const submit = await submitButton(form);
    await chooseMode(page, 'Timer');
    const duration = page.getByRole('button', { name: /^(Change timer duration|Изменить время таймера)/ });
    const options = page.locator('button[aria-controls="task-composer-details"]');
    const mode = page.locator('#task-mode-btn');
    return { title, form, submit, mode, duration, options };
  }

  async function assertGroupGeometry(page, viewportWidth, labelVisible) {
    const observed = await page.evaluate(() => {
      const mode = document.querySelector('#task-mode-btn');
      const duration = document.querySelector('[aria-describedby="task-duration-tooltip"]');
      const options = document.querySelector('button[aria-controls="task-composer-details"]');
      const box = (element) => element.getBoundingClientRect();
      const controls = [mode, duration, options];
      const surface = options.closest('[class*="_compactActions__"]');
      const submit = surface.parentElement.querySelector('button.timetag-composer-add');
      const wrappers = [...surface.querySelectorAll('[class*="_modeControl__"], [class*="_modeValue__"], [class*="_options__"]')];
      const label = options?.querySelector('span');
      const labelStyle = label && getComputedStyle(label);
      const labelBox = label && box(label);
      const dividers = wrappers.flatMap((wrapper) => ['::before', '::after'].flatMap((pseudo) => {
        const style = getComputedStyle(wrapper, pseudo);
        const painted = style.content !== 'none' && style.display !== 'none' && Number(style.opacity) > 0 && Number.parseFloat(style.width) > 0 && Number.parseFloat(style.height) > 0 && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
        if (!painted) return [];
        const wrapperBox = box(wrapper);
        const transform = style.transform === 'none' ? { m41: 0, m42: 0 } : new DOMMatrixReadOnly(style.transform);
        return [{
          color: style.backgroundColor,
          height: Number.parseFloat(style.height),
          width: Number.parseFloat(style.width),
          x: wrapperBox.left + Number.parseFloat(style.left) + transform.m41,
          centerY: wrapperBox.top + Number.parseFloat(style.top) + transform.m42 + Number.parseFloat(style.height) / 2,
        }];
      }));
      return {
        controls: controls.map(box),
        dividers,
        labelVisible: Boolean(label?.textContent?.trim()) && labelStyle.visibility !== 'hidden' && labelStyle.opacity !== '0' && labelBox.width > 1 && labelBox.height > 1 && labelStyle.clip === 'auto' && labelStyle.clipPath === 'none',
        labelUncut: label.scrollWidth <= label.clientWidth + 1 || (labelBox.left >= box(options).left - 1 && labelBox.right <= box(options).right + 1),
        overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        submit: box(submit),
        surface: { box: box(surface), color: getComputedStyle(surface).backgroundColor },
      };
    });
    assert.ok(observed.controls.every((box) => box.width >= 44 && box.height >= 44), `${viewportWidth}px grouped controls retain 44px targets`);
    assert.ok(observed.surface.color !== 'rgba(0, 0, 0, 0)' && observed.surface.box.left <= observed.controls[0].left && observed.surface.box.right >= observed.controls[2].right, `${viewportWidth}px soft shared panel is painted behind the control group`);
    assert.equal(observed.dividers.length, 2, `${viewportWidth}px has exactly two separators`);
    for (const [index, divider] of observed.dividers.entries()) {
      const previous = observed.controls[index];
      const current = observed.controls[index + 1];
      assert.ok(Math.abs(divider.width - 1) <= 1 && Math.abs(divider.height - 20) <= 1 && divider.color !== 'rgba(0, 0, 0, 0)', `${viewportWidth}px separator is visibly 1×20`);
      assert.ok(Math.abs(divider.x - previous.right) <= 1 && Math.abs(divider.x - current.left) <= 1 && Math.abs(divider.centerY - (current.top + current.height / 2)) <= 1, `${viewportWidth}px separator is centered on adjoining trigger boundaries`);
    }
    assert.ok(Math.abs(observed.submit.left - (observed.surface.box.right + 8)) <= 1, `${viewportWidth}px leaves an 8px group-to-submit gap`);
    assert.ok(observed.submit.width >= 44 && observed.submit.height >= 44, `${viewportWidth}px submit retains a 44px target`);
    assert.equal(observed.labelVisible, labelVisible, `${viewportWidth}px Options label visibility matches its responsive contract`);
    if (labelVisible) assert.equal(observed.labelUncut, true, `${viewportWidth}px visible Options label is not clipped`);
    assert.equal(observed.overflow, true, `${viewportWidth}px has no horizontal overflow`);
  }

  for (const copy of [
    { language: 'en', locale: 'en-US', options: 'Show options', duration: '30 min' },
    { language: 'ru', locale: 'ru-RU', options: 'Показать параметры', duration: '30 мин' },
  ]) {
    await withPage(async (page) => {
      const controls = await timerControls(page);
      await controls.duration.click();
      await page.getByRole('button', { name: copy.language === 'en' ? /^30 min/ : /^30 мин/ }).click();

      assert.equal(await controls.options.getByRole('img').count(), 0, 'Options icon stays decorative');
      assert.equal(await controls.options.locator('svg').isVisible(), true, '420px Options keeps its painted icon');
      assert.equal(await page.getByRole('button', { name: copy.options, exact: true }).count(), 1, '420px icon-only Options retains its localized accessible name');
      assert.equal(await controls.form.locator('button[type="submit"]').count(), 1, '420px composer has exactly one submit action');
      await assertGroupGeometry(page, 420, false);
      await assertTitleHasUsefulWidthOrOwnRow(controls.title, controls.mode, controls.submit, { width: 420 });
    }, { width: 420, height: 1107 }, copy);
  }

  await withPage(async (page) => {
    const controls = await timerControls(page);
    assert.match((await controls.options.innerText()).trim(), /Options/, '547px English Options exposes its full visible label');
    assert.equal(await controls.options.locator('svg').isVisible(), true, '547px English Options keeps its visible icon with the label');
    assert.equal(await page.getByRole('button', { name: 'Show options', exact: true }).count(), 1, '547px Options retains its accessible name');
    assert.equal(await controls.form.locator('button[type="submit"]').count(), 1, '547px composer has exactly one submit action');
    await assertGroupGeometry(page, 547, true);
    await assertTitleHasUsefulWidthOrOwnRow(controls.title, controls.mode, controls.submit, { width: 547 });
  }, { width: 547, height: 1107 });

  await withPage(async (page) => {
    const controls = await timerControls(page);
    const boxes = await Promise.all([controls.title, controls.mode, controls.duration, controls.options, controls.submit].map((control) => control.boundingBox()));
    const centers = boxes.map((box) => box.y + box.height / 2);
    assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, '983px default Timer stays on one visual row');
    assert.equal(await controls.form.locator('button[type="submit"]').count(), 1, '983px composer has exactly one submit action');
    await assertGroupGeometry(page, 983, true);
    await assertTitleHasUsefulWidthOrOwnRow(controls.title, controls.mode, controls.submit, { width: 983 });
  }, { width: 983, height: 900 });
});

test('fine-pointer Timer controls keep separate hover, open, and keyboard states', async () => {
  const viewports = [{ width: 420, height: 1107 }, { width: 1356, height: 1107 }];

  for (const viewport of viewports) {
    await withPage(async (page) => {
      assert.equal(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches), true, `${viewport.width}px run uses a fine-pointer environment`);
      const { title } = await composer(page);
      const mode = page.locator('#task-mode-btn');
      const duration = page.getByRole('button', { name: /^Change timer duration/ });
      const options = page.locator('button[aria-controls="task-composer-details"]');
      const durationDialog = page.locator('[role="dialog"], dialog[open]').filter({ has: page.getByRole('heading', { name: 'Set timer duration', exact: true }) });
      const controls = [
        { name: 'Timer mode', trigger: mode, close: async () => { await page.keyboard.press('Escape'); } },
        { name: 'timer duration', trigger: duration, close: async () => { await page.keyboard.press('Escape'); } },
        { name: 'Options', trigger: options, close: async () => { await options.click(); } },
      ];

      const background = async (trigger) => trigger.evaluate((element) => getComputedStyle(element).backgroundColor);
      const neighborBackgrounds = async (trigger) => Promise.all(controls.filter((control) => control.trigger !== trigger).map(({ trigger: neighbor }) => background(neighbor)));
      const visibleFocus = async (trigger) => trigger.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none';
      });

      for (const { name, trigger, close } of controls) {
        const rest = await background(trigger);
        const neighbors = await neighborBackgrounds(trigger);
        await trigger.hover();
        const hover = await background(trigger);
        assert.notEqual(hover, rest, `${viewport.width}px ${name} hover changes its own computed background`);
        assert.deepEqual(await neighborBackgrounds(trigger), neighbors, `${viewport.width}px ${name} hover leaves neighboring triggers unchanged`);
        await page.mouse.move(0, 0);
        assert.equal(await background(trigger), rest, `${viewport.width}px ${name} returns to its rest background on pointer leave`);

        await trigger.click();
        assert.equal(await trigger.getAttribute('aria-expanded'), 'true', `${viewport.width}px ${name} reports its open state`);
        await page.mouse.move(0, 0);
        const expanded = await background(trigger);
        assert.notEqual(expanded, rest, `${viewport.width}px ${name} open background is distinct from idle`);
        assert.notEqual(expanded, hover, `${viewport.width}px ${name} open background is distinct from its hover background`);
        await close();
        await page.mouse.move(0, 0);
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false', `${viewport.width}px ${name} reports its closed state`);
        assert.equal(await background(trigger), rest, `${viewport.width}px ${name} close restores its rest background`);
      }

      await title.focus();
      for (const [index, trigger] of [mode, duration, options].entries()) {
        await page.keyboard.press('Tab');
        assert.equal(await trigger.evaluate((element) => document.activeElement === element), true, `${viewport.width}px Tab reaches trigger ${index + 1}`);
        assert.equal(await visibleFocus(trigger), true, `${viewport.width}px trigger ${index + 1} has visible keyboard focus`);
      }

      await title.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: 'Timer', exact: true }).click();
      await title.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Space');
      await durationDialog.waitFor();
      await page.keyboard.press('Escape');
      await durationDialog.waitFor({ state: 'hidden' });

      await mode.click();
      const pomodoro = page.getByRole('menuitem', { name: 'Pomodoro', exact: true });
      assert.equal(await pomodoro.evaluate((element) => !element.closest('form')), true, `${viewport.width}px mode menu item is rendered outside the composer form`);
      const itemRest = await background(pomodoro);
      await pomodoro.hover();
      assert.notEqual(await background(pomodoro), itemRest, `${viewport.width}px portal mode item has its own hover background`);
      await page.mouse.move(0, 0);
      assert.equal(await background(pomodoro), itemRest, `${viewport.width}px portal mode item restores on pointer leave`);
      await pomodoro.click();
      await chooseMode(page, 'Timer');

      await duration.click();
      const fifteen = durationDialog.getByRole('button', { name: '15 min', exact: true });
      const presetRest = await background(fifteen);
      await fifteen.hover();
      assert.notEqual(await background(fifteen), presetRest, `${viewport.width}px portal 15 min preset has its own hover background`);
      await page.mouse.move(0, 0);
      assert.equal(await background(fifteen), presetRest, `${viewport.width}px portal 15 min preset restores on pointer leave`);
      await fifteen.click();
      await durationDialog.waitFor({ state: 'hidden' });
      const visibleDuration = (await duration.innerText()).trim();
      assert.equal(visibleDuration.endsWith('15 min'), true, `${viewport.width}px selecting 15 min updates the visible duration value`);
      await duration.click();
      await durationDialog.waitFor();
      assert.equal(await durationDialog.getByRole('button', { name: '15 min', exact: true }).getAttribute('aria-pressed'), 'true', `${viewport.width}px 15 min remains selected after reopening`);
      await page.keyboard.press('Escape');

      await options.focus();
      await page.keyboard.press('Enter');
      await page.locator('#task-composer-details').waitFor({ state: 'visible' });
      await page.keyboard.press('Enter');
      await page.locator('#task-composer-details').waitFor({ state: 'hidden' });
    }, viewport);
  }
});
