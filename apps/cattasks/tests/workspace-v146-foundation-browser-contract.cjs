const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const publishedCatalog = require("../public/task-catalog.v1.json");

// This is deliberately a browser contract: it only intercepts the catalogue and
// never invokes the task runner.  The product must expose a real measured
// workspace (`data-cattasks-workspace`) and its computed header baseline
// (`data-header-baseline`).  The latter is diagnostic evidence, not the oracle:
// assertions below also measure the painted DOM boxes.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43852";
const widths = [320, 360, 430, 622, 623, 700, 834, 933, 1040, 1160, 1280, 1440, 1600];
const metricFitTitle = "Actual measured title must fit by reducing to a readable size before truncation";
const catalog = {version: 1, tasks: [
  {id: "short", title: "Short", description: "Inert fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "cyrillic", title: "Съешь ещё этих мягких французских булок", description: "Inert Cyrillic fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "two-line", title: "A two line fixture title preserves the common content start", description: "Inert two-line fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "metric-fit", title: metricFitTitle, description: "Inert metric-fitting fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
  {id: "long", title: "A deliberately long fixture title that must not move the shared workspace content start or cover its live controls", description: "Inert long fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["fixture"], expected: "fixture"}]},
]};
// The public parser rejects a blank title.  This deliberately invalid response
// covers the genuine unavailable-catalogue state instead of pretending that a
// blank title is a selectable task.
const invalidCatalog = {...catalog, tasks: [{...catalog.tasks[0], title: ""}]};

const near = (actual, expected, message, epsilon = 1.5) => assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, received ${actual}`);
const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

async function prepare(page, {payload = catalog, waitForEditor = true} = {}) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`); });
  await page.route("**/task-catalog.v1.json", route => {
    diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(payload)});
  });
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated loopback app loads");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  if (waitForEditor) {
    await page.locator(".monaco-editor").first().waitFor({state: "visible"});
    await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  }
  await settle(page);
  return diagnostics;
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function chooseTheme(page, name) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  await trigger.click();
  const choices = page.getByRole("group", {name: "Themes", exact: true});
  await choices.getByRole("button", {name, exact: true}).click();
  await page.locator(`[data-cattasks-theme='${name.toLowerCase()}']`).waitFor();
  await settle(page);
}

// A split pane constrains the measured workspace's owner, never the measured
// element or its diagnostic/CSS values.  The unique marker dies with the
// disposable browser context.
async function setOwningContainerWidth(page, width) {
  let requestedWidth = width;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.evaluate(nextWidth => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace?.parentElement) throw new Error("v146 workspace owner is unavailable");
      const owner = workspace.parentElement;
      owner.setAttribute("data-v146-test-split-owner", "");
      Object.assign(owner.style, {
        inlineSize: `${nextWidth}px`, maxInlineSize: `${nextWidth}px`,
        minInlineSize: "0px", marginInline: "0px",
      });
    }, requestedWidth);
    await settle(page);
    const actualWidth = await page.locator("[data-cattasks-workspace]").evaluate(node => node.getBoundingClientRect().width);
    if (Math.abs(actualWidth - width) <= 1.5) return actualWidth;
    requestedWidth += width - actualWidth;
  }
  const actualWidth = await page.locator("[data-cattasks-workspace]").evaluate(node => node.getBoundingClientRect().width);
  throw new Error(`v146 owning-container calibration could not reach ${width}px (measured ${actualWidth}px)`);
}

async function geometry(page) {
  return page.evaluate(() => {
    const workspace = document.querySelector("[data-cattasks-workspace]");
    const visible = element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    };
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(visible);
    const content = [...document.querySelectorAll("[data-cattasks-workspace-content]")].find(visible);
    if (!workspace || !header || !content) throw new Error("v146 workspace geometry contract is incomplete");
    const rect = element => {
      const box = element.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
    };
    return {
      workspace: rect(workspace), header: rect(header), content: rect(content),
      measuredWidth: Number(workspace.getAttribute("data-cattasks-workspace")),
      baseline: Number(workspace.getAttribute("data-header-baseline")),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function assertFrame(page, width, pageName) {
  const frame = await geometry(page);
  assert.ok(Number.isFinite(frame.measuredWidth), `${pageName} exposes numeric measured workspace width`);
  assert.ok(Number.isFinite(frame.baseline), `${pageName} exposes numeric header baseline`);
  near(frame.workspace.width, width, `${pageName} paints the calibrated owning-container width`, 2);
  near(frame.measuredWidth, Math.floor(frame.workspace.width), `${pageName} diagnostic matches the actual workspace width`, 1);
  near(frame.header.left, frame.workspace.left, `${pageName} header starts at the real workspace left`);
  near(frame.header.right, frame.workspace.right, `${pageName} header ends at the real workspace right`);
  near(frame.content.left, frame.workspace.left, `${pageName} content shares workspace left`);
  near(frame.content.right, frame.workspace.right, `${pageName} content shares workspace right`);
  near(frame.header.bottom, frame.workspace.top + frame.baseline, `${pageName} real header occupies the reserved baseline slot`, 3);
  assert.ok(frame.content.top >= frame.header.bottom - 2, `${pageName} content starts after the real header boundary`);
  assert.equal(frame.overflow, 0, `${pageName} has no horizontal document overflow at ${width}px`);
  return frame;
}

async function assertViewportFrame(page, width, pageName) {
  const frame = await geometry(page);
  assert.ok(Number.isFinite(frame.measuredWidth), `${pageName} exposes numeric measured workspace width`);
  assert.ok(Number.isFinite(frame.baseline), `${pageName} exposes numeric header baseline`);
  assert.ok(frame.workspace.width > 0 && frame.workspace.width <= width, `${pageName} keeps its real workspace within the ${width}px viewport`);
  near(frame.header.left, frame.workspace.left, `${pageName} header starts at the real workspace left`);
  near(frame.header.right, frame.workspace.right, `${pageName} header ends at the real workspace right`);
  near(frame.content.left, frame.workspace.left, `${pageName} content shares workspace left`);
  near(frame.content.right, frame.workspace.right, `${pageName} content shares workspace right`);
  near(frame.header.bottom, frame.workspace.top + frame.baseline, `${pageName} real header occupies the reserved baseline slot`, 3);
  assert.ok(frame.content.top >= frame.header.bottom - 2, `${pageName} content starts after the real header boundary`);
  assert.equal(frame.overflow, 0, `${pageName} has no horizontal document overflow at ${width}px`);
  return frame;
}

async function clickWithKeyboard(page, locator, key, {theme, width, target, activate = true}) {
  const anchorId = `v146-keyboard-anchor-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const context = `${theme} ${width}px ${target}`;
  await page.evaluate(({anchorId}) => {
    const visible = element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    };
    const header = [...document.querySelectorAll("[data-cattasks-header]")].find(visible);
    if (!header?.parentElement) throw new Error("v146 keyboard anchor cannot find the live header");
    const anchor = document.createElement("button");
    anchor.id = anchorId;
    anchor.type = "button";
    anchor.textContent = "v146 keyboard test anchor";
    anchor.setAttribute("data-v146-keyboard-anchor", "");
    Object.assign(anchor.style, {
      position: "absolute", inlineSize: "1px", blockSize: "1px", margin: "-1px",
      padding: "0", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap",
    });
    header.before(anchor);
    anchor.focus();
  }, {anchorId});
  try {
    assert.equal(await page.evaluate(id => document.activeElement?.id === id, anchorId), true, `${context} starts real Tab navigation from its localized header anchor`);
    for (let tabCount = 0; tabCount < 24; tabCount += 1) {
      await page.keyboard.press("Tab");
      if (await locator.evaluate(node => node === document.activeElement)) {
        assert.equal(await locator.evaluate(node => node.matches(":focus-visible")), true, `${context} receives visible focus through real Tab navigation`);
        if (activate) await page.keyboard.press(key);
        return;
      }
    }
    throw new Error(`${context} was not reachable through Tab navigation from the live-header anchor`);
  } finally {
    await page.evaluate(id => document.getElementById(id)?.remove(), anchorId);
  }
}

async function assertStackedTaskGrid(page, width, theme) {
  const layout = await page.evaluate(() => {
    const content = [...document.querySelectorAll("[data-cattasks-workspace-content]")].find(element => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && !element.closest("[hidden]") && box.width > 0 && box.height > 0;
    });
    if (!content || content.children.length !== 2) throw new Error("v146 task grid does not expose its reader/editor pair");
    const rect = element => {
      const box = element.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth};
    };
    return {content: rect(content), reader: rect(content.children[0]), editor: rect(content.children[1])};
  });
  const context = `${theme} ${width}px Task grid`;
  assert.ok(layout.reader.height > 0 && layout.editor.height > 0, `${context} keeps both reader and editor usable (reader ${layout.reader.height}px, editor ${layout.editor.height}px)`);
  assert.ok(layout.editor.top >= layout.reader.bottom - 1, `${context} stacks editor below reader (reader bottom ${layout.reader.bottom}px, editor top ${layout.editor.top}px)`);
  near(layout.reader.left, layout.content.left, `${context} reader shares the actual content left`);
  near(layout.reader.right, layout.content.right, `${context} reader shares the actual content right`);
  near(layout.editor.left, layout.content.left, `${context} editor shares the actual content left`);
  near(layout.editor.right, layout.content.right, `${context} editor shares the actual content right`);
  assert.ok(layout.content.scrollWidth <= layout.content.clientWidth + 1, `${context} content has no inner horizontal overflow (${layout.content.scrollWidth}/${layout.content.clientWidth})`);
  assert.ok(layout.reader.scrollWidth <= layout.reader.clientWidth + 1, `${context} reader has no inner horizontal overflow (${layout.reader.scrollWidth}/${layout.reader.clientWidth})`);
  assert.ok(layout.editor.scrollWidth <= layout.editor.clientWidth + 1, `${context} editor has no inner horizontal overflow (${layout.editor.scrollWidth}/${layout.editor.clientWidth})`);
}

async function assertDiagnostics(diagnostics) {
  assert.deepEqual(diagnostics.console, []);
  assert.deepEqual(diagnostics.page, []);
  assert.deepEqual(diagnostics.failed, []);
  assert.deepEqual(diagnostics.responses, []);
  assert.deepEqual(diagnostics.catalogRequests, [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]);
}

// This observes the public native controls first, then their deliberately
// decorative aria-hidden sibling by the two supplied pose resources. It does
// not depend on module-scoped CSS names or infer behavior from layout code.
async function capybaraArrowState(page, name) {
  return page.getByRole("button", {name, exact: true}).evaluate(button => {
    const rect = node => {
      const box = node.getBoundingClientRect();
      return {x: box.x, y: box.y, width: box.width, height: box.height};
    };
    const style = getComputedStyle(button);
    const buttonRect = rect(button);
    const point = {x: buttonRect.x + buttonRect.width / 2, y: buttonRect.y + buttonRect.height / 2};
    const centerHit = document.elementFromPoint(point.x, point.y);
    const paint = [style.backgroundColor, style.backgroundImage, style.borderColor, style.boxShadow, style.color, style.filter];
    const sibling = [...button.parentElement.children].find(node => node !== button && node.getAttribute("aria-hidden") === "true");
    if (!sibling) return {
      disabled: button.disabled, button: buttonRect, mascot: {x: 0, y: 0, width: 0, height: 0},
      mascotAriaHidden: null, normalOpacity: 0, revealOpacity: 0, poseTransitions: [], paint,
      centerOwnedByButton: Boolean(centerHit && (centerHit === button || button.contains(centerHit))),
      mascotPoint: {x: 0, y: 0}, mascotCenterOwned: false, mascotHasFocusableDescendant: false,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
    const poses = [...sibling.children].filter(node => {
      const image = getComputedStyle(node).backgroundImage;
      return image.includes("capybara-navigation-normal.png") || image.includes("capybara-navigation-reveal.png");
    });
    const normal = poses.find(node => getComputedStyle(node).backgroundImage.includes("capybara-navigation-normal.png"));
    const reveal = poses.find(node => getComputedStyle(node).backgroundImage.includes("capybara-navigation-reveal.png"));
    if (!normal || !reveal) throw new Error(`${button.getAttribute("aria-label")} decorative sibling does not expose both supplied capybara poses`);
    const mascotRect = rect(sibling);
    const mascotPoint = {x: mascotRect.x + mascotRect.width / 2, y: Math.min(mascotRect.y + mascotRect.height / 2, buttonRect.y - 2)};
    const mascotHit = document.elementFromPoint(mascotPoint.x, mascotPoint.y);
    return {
      disabled: button.disabled,
      button: buttonRect,
      mascot: mascotRect,
      mascotAriaHidden: sibling.getAttribute("aria-hidden"),
      normalOpacity: Number.parseFloat(getComputedStyle(normal).opacity),
      revealOpacity: Number.parseFloat(getComputedStyle(reveal).opacity),
      poseTransitions: [getComputedStyle(normal).transitionDuration, getComputedStyle(reveal).transitionDuration],
      paint,
      centerOwnedByButton: Boolean(centerHit && (centerHit === button || button.contains(centerHit))),
      mascotPoint,
      mascotCenterOwned: Boolean(mascotHit && (mascotHit === sibling || sibling.contains(mascotHit))),
      mascotHasFocusableDescendant: Boolean(sibling.querySelector("a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])")),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

function assertCapybaraIdle(state, label) {
  assert.ok(state.normalOpacity >= .99, `${label} paints its normal pose while idle`);
  assert.ok(state.revealOpacity <= .01, `${label} hides its reveal pose while idle`);
}

async function neutralizePointer(page) {
  await page.mouse.move(1, 1);
  await settle(page);
}

async function revealCapybaraHeader(page) {
  const header = page.locator("[data-cattasks-header='capybara']");
  await header.evaluate(node => node.scrollIntoView({block: "start", inline: "nearest", behavior: "instant"}));
  await settle(page);
  const box = await header.boundingBox();
  assert.ok(box && box.y >= -1, "the live Capybara header starts in the viewport before sampling a mascot hover point");
}

async function assertMascotHoverPair(page, name, other, label) {
  await revealCapybaraHeader(page);
  const idle = await capybaraArrowState(page, name);
  assert.ok(idle.mascot.width > 0 && idle.mascot.height > 0, `${label} renders ${name} mascot`);
  assert.equal(idle.mascotCenterOwned, true, `${label} mascot has its own hover hit point above the native button`);
  await page.mouse.move(idle.button.x + idle.button.width / 2, idle.button.y + idle.button.height / 2);
  await settle(page);
  const buttonHover = await capybaraArrowState(page, name);
  assert.ok(buttonHover.normalOpacity <= .01 && buttonHover.revealOpacity >= .99, `${label} native arrow hover reveals its capybara`);
  assert.notDeepEqual(buttonHover.paint, idle.paint, `${label} native arrow hover changes actual arrow paint`);
  await neutralizePointer(page);
  await page.mouse.move(idle.mascotPoint.x, idle.mascotPoint.y);
  await settle(page);
  const mascotHover = await capybaraArrowState(page, name);
  assert.ok(mascotHover.normalOpacity <= .01 && mascotHover.revealOpacity >= .99, `${label} mascot hover reveals its matching pose`);
  assert.deepEqual(mascotHover.paint, buttonHover.paint, `${label} mascot hover applies its native arrow hover paint`);
  const otherState = await capybaraArrowState(page, other);
  if (!otherState.disabled && otherState.mascot.width > 0 && otherState.mascot.height > 0) assertCapybaraIdle(otherState, `${label} other arrow remains idle`);
  await neutralizePointer(page);
  assertCapybaraIdle(await capybaraArrowState(page, name), `${label} mascot returns to idle after pointer leave`);
  return buttonHover.paint;
}

async function assertCapybaraMascotWidths(page, theme) {
  for (const width of [320, 622, 623]) {
    await setOwningContainerWidth(page, width);
    await revealCapybaraHeader(page);
    for (const name of ["Select previous task", "Select next task"]) {
      const state = await capybaraArrowState(page, name);
      if (state.disabled || state.mascot.width <= 0 || state.mascot.height <= 0) continue;
      assert.equal(state.mascotAriaHidden, "true", `${theme} ${width}px ${name} mascot remains decorative`);
      assert.equal(state.mascotHasFocusableDescendant, false, `${theme} ${width}px ${name} mascot adds no focus stop`);
      assert.equal(state.centerOwnedByButton, true, `${theme} ${width}px ${name} native hit area remains above all decoration`);
      assert.equal(state.overflow, 0, `${theme} ${width}px rendered ${name} mascot creates no horizontal overflow`);
      await assertMascotHoverPair(page, name, name === "Select previous task" ? "Select next task" : "Select previous task", `${theme} ${width}px`);
    }
  }
}

async function waitForFocus(page, locator, message) {
  const element = await locator.elementHandle();
  assert.ok(element, `${message}: focus target exists`);
  await page.waitForFunction(node => document.activeElement === node, element, {timeout: 5_000});
  assert.equal(await locator.evaluate(node => node === document.activeElement), true, message);
}

test("v146 foundation measures Task and All tasks from the owning container at every published width", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      for (const width of widths) {
        await setOwningContainerWidth(page, width);
        const taskFrame = await assertFrame(page, width, `${theme} Task`);
        const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
        const allBox = await allTasks.boundingBox();
        assert.ok(allBox && allBox.width >= 44 && allBox.height >= 44, `${theme} ${width}px All tasks is a real 44px target`);
        assert.ok(allBox.x < taskFrame.workspace.left + taskFrame.workspace.width / 2, `${theme} ${width}px All tasks remains on the left`);
        await clickWithKeyboard(page, allTasks, "Enter", {theme, width, target: "All tasks"});
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
        const catalogueFrame = await assertFrame(page, width, `${theme} All tasks`);
        near(catalogueFrame.content.top, taskFrame.content.top, `${theme} ${width}px Task and All tasks preserve content start`, 2);
        near(catalogueFrame.header.bottom, taskFrame.header.bottom, `${theme} ${width}px Task and All tasks preserve header baseline`, 2);
        const back = page.getByRole("button", {name: "Back to task", exact: true});
        const backBox = await back.boundingBox();
        assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44, `${theme} ${width}px Back to task is a real 44px target`);
        assert.ok(backBox.x < catalogueFrame.workspace.left + catalogueFrame.workspace.width / 2, `${theme} ${width}px Back to task remains on the left`);
        await clickWithKeyboard(page, back, "Space", {theme, width, target: "Back to task"});
        await page.getByRole("heading", {name: "Short", exact: true}).waitFor();
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 Capybara arrow mascots reveal only with their native Light and Dark arrows", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Light", "Dark"]) {
      const previous = page.getByRole("button", {name: "Select previous task", exact: true});
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      for (let step = 0; step < catalog.tasks.length && !(await previous.isDisabled()); step += 1) await previous.click();
      await chooseTheme(page, theme);
      await setOwningContainerWidth(page, 1440);
      await revealCapybaraHeader(page);
      const disabledEndpoint = await capybaraArrowState(page, "Select previous task");
      assert.equal(disabledEndpoint.disabled, true, `${theme} first-task Previous endpoint remains disabled`);
      await page.mouse.move(disabledEndpoint.mascotPoint.x, disabledEndpoint.mascotPoint.y);
      await settle(page);
      const disabledHover = await capybaraArrowState(page, "Select previous task");
      assertCapybaraIdle(disabledHover, `${theme} disabled Previous endpoint remains inert on mascot hover`);
      assert.deepEqual(disabledHover.paint, disabledEndpoint.paint, `${theme} disabled Previous mascot does not apply button hover paint`);
      await neutralizePointer(page);
      await next.click();
      await page.getByRole("heading", {name: catalog.tasks[1].title, exact: true}).waitFor();
      await neutralizePointer(page);
      assert.equal(await previous.isDisabled(), false, `${theme} exposes an enabled Previous arrow away from the endpoint`);
      assert.equal(await next.isDisabled(), false, `${theme} exposes an enabled Next arrow away from the endpoint`);

      const idle = {previous: await capybaraArrowState(page, "Select previous task"), next: await capybaraArrowState(page, "Select next task")};
      for (const [name, state] of Object.entries(idle)) {
        assert.equal(state.mascotAriaHidden, "true", `${theme} ${name} mascot is hidden from the accessibility tree`);
        assert.equal(state.mascotHasFocusableDescendant, false, `${theme} ${name} mascot adds no focus stop`);
        assertCapybaraIdle(state, `${theme} ${name}`);
        assert.ok(state.poseTransitions.every(value => Number.parseFloat(value) === 0), `${theme} reduced motion removes ${name} pose transitions`);
      }

      const hoverPaint = new Map();
      hoverPaint.set("Select previous task", await assertMascotHoverPair(page, "Select previous task", "Select next task", `${theme} 1440px`));
      hoverPaint.set("Select next task", await assertMascotHoverPair(page, "Select next task", "Select previous task", `${theme} 1440px`));
      assert.deepEqual(hoverPaint.get("Select previous task"), hoverPaint.get("Select next task"), `${theme} enabled native arrows share the same hover paint treatment`);

      const mascot = await capybaraArrowState(page, "Select previous task");
      const mascotPoint = mascot.mascotPoint;
      assert.ok(mascotPoint.y < mascot.button.y - 1, `${theme} samples the visible mascot above its native button, not the button itself`);
      const titleBeforeMascotClick = await page.getByRole("heading").first().innerText();
      await page.mouse.click(mascotPoint.x, mascotPoint.y);
      await settle(page);
      assert.equal(await page.getByRole("heading").first().innerText(), titleBeforeMascotClick, `${theme} clicking above the native arrow mascot does not navigate`);
      assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Select previous task", `${theme} clicking the mascot does not focus the native Previous arrow`);
      await neutralizePointer(page);

      const titleBeforeNativeClick = await page.getByRole("heading").first().innerText();
      await next.click();
      await page.waitForFunction(previousTitle => document.querySelector("h1")?.textContent !== previousTitle, titleBeforeNativeClick);
      await previous.click();
      await page.getByRole("heading", {name: titleBeforeNativeClick, exact: true}).waitFor();
      await clickWithKeyboard(page, next, "Enter", {theme, width: 1440, target: "Select next task"});
      await page.getByRole("heading", {name: catalog.tasks[2].title, exact: true}).waitFor();
      await previous.focus();
      await settle(page);
      assert.equal(await previous.evaluate(node => node.matches(":focus-visible")), true, `${theme} native Previous arrow retains visible focus`);
      const focused = await capybaraArrowState(page, "Select previous task");
      assert.ok(focused.normalOpacity <= .01 && focused.revealOpacity >= .99, `${theme} native keyboard focus reveals its matching capybara pose`);
      await page.keyboard.press("Space");
      await page.getByRole("heading", {name: catalog.tasks[1].title, exact: true}).waitFor();
      await page.keyboard.press("Tab");
      const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
      await allTasks.focus();
      await settle(page);
      assert.equal(await allTasks.evaluate(node => node === document.activeElement), true, `${theme} pointer-only checks move focus to the visible non-arrow All tasks control`);
      assert.equal(await previous.evaluate(node => node === document.activeElement), false, `${theme} pointer-only checks do not retain Previous arrow focus`);
      assert.equal(await next.evaluate(node => node === document.activeElement), false, `${theme} pointer-only checks do not retain Next arrow focus`);
      await neutralizePointer(page);
      assertCapybaraIdle(await capybaraArrowState(page, "Select previous task"), `${theme} pointer-only checkpoint leaves Previous idle`);
      assertCapybaraIdle(await capybaraArrowState(page, "Select next task"), `${theme} pointer-only checkpoint leaves Next idle`);
      await assertCapybaraMascotWidths(page, theme);

      for (let step = 0; step < catalog.tasks.length && !(await next.isDisabled()); step += 1) await next.click();
      const disabledLast = await capybaraArrowState(page, "Select next task");
      assert.equal(disabledLast.disabled, true, `${theme} last-task Next endpoint remains disabled`);
      await page.mouse.move(disabledLast.mascotPoint.x, disabledLast.mascotPoint.y);
      await settle(page);
      const disabledLastHover = await capybaraArrowState(page, "Select next task");
      assertCapybaraIdle(disabledLastHover, `${theme} disabled Next endpoint remains inert on mascot hover`);
      assert.deepEqual(disabledLastHover.paint, disabledLast.paint, `${theme} disabled Next mascot does not apply button hover paint`);
      await neutralizePointer(page);

      await page.emulateMedia({forcedColors: "active"});
      await settle(page);
      await neutralizePointer(page);
      await revealCapybaraHeader(page);
      await clickWithKeyboard(page, previous, "Space", {theme, width: 623, target: "Select previous task forced colors", activate: false});
      assert.equal(await previous.evaluate(node => node === document.activeElement && node.matches(":focus-visible")), true, `${theme} forced-colors sample keeps native Previous focused`);
      const forced = await previous.evaluate(node => {
        const reference = document.createElement("button");
        reference.style.background = "ButtonFace";
        document.body.append(reference);
        try {
          const style = getComputedStyle(node);
          return {background: style.backgroundColor, buttonFace: getComputedStyle(reference).backgroundColor, outline: style.outlineStyle};
        } finally { reference.remove(); }
      });
      assert.equal(forced.background, forced.buttonFace, `${theme} forced colors restores the native arrow ButtonFace paint`);
      assert.notEqual(forced.outline, "none", `${theme} forced-colors focus-visible native arrow keeps an outline`);
      await page.emulateMedia({forcedColors: "none"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation turns sub-820px Task work into one usable reader/editor column", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      for (const width of widths.filter(candidate => candidate <= 820)) {
        await setOwningContainerWidth(page, width);
        await assertStackedTaskGrid(page, width, theme);
      }
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation fits measured titles before shortening and preserves pathological-title metadata", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Nurgle"]) {
      await chooseTheme(page, theme);
      await setOwningContainerWidth(page, 834);
      const previous = page.getByRole("button", {name: "Select previous task", exact: true});
      while (!(await previous.isDisabled())) await previous.click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor({state: "visible"});
      const shortFrame = await geometry(page);
      const next = page.getByRole("button", {name: "Select next task", exact: true});
      for (let step = 0; step < 3; step += 1) await next.click();
      const metricTitle = page.getByRole("heading", {name: metricFitTitle, exact: true});
      await metricTitle.waitFor({state: "visible"});
      const metric = await metricTitle.evaluate(node => {
        const box = node.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        return {
          text: node.textContent,
          nativeTitle: node.getAttribute("title"),
          fontSize: Number.parseFloat(getComputedStyle(node).fontSize),
          lineClamp: getComputedStyle(node).webkitLineClamp,
          titleTruncated: node.getAttribute("data-title-truncated"),
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight,
          box: {top: box.top, bottom: box.bottom, left: box.left, right: box.right},
          lines: [...range.getClientRects()].map(rect => ({top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right})),
        };
      });
      const metricLines = metric.lines.filter((line, index, lines) => lines.findIndex(candidate => Math.abs(candidate.top - line.top) <= 1 && Math.abs(candidate.bottom - line.bottom) <= 1) === index);
      assert.equal(metric.text, metricFitTitle, `${theme} retains the unabridged metric-fitting title text`);
      assert.equal(metric.nativeTitle, metricFitTitle, `${theme} exposes the unabridged metric-fitting title natively`);
      assert.ok(metric.fontSize >= 18, `${theme} metric-fitting title remains legible at ${metric.fontSize}px`);
      assert.ok(metric.lineClamp === "" || metric.lineClamp === "none", `${theme} metric-fitting title has no active line-clamp fallback (${JSON.stringify(metric.lineClamp)})`);
      assert.notEqual(metric.titleTruncated, "true", `${theme} metric-fitting title is not marked as truncated`);
      assert.ok(metric.scrollHeight <= metric.clientHeight + 1, `${theme} metric-fitting title is not clipped by a fixed line clamp`);
      assert.ok(metricLines.length >= 1 && metricLines.length <= 2, `${theme} metric-fitting title renders one or two actual lines, not ${metricLines.length}`);
      assert.ok(metricLines.every(line => line.top >= metric.box.top - 1 && line.bottom <= metric.box.bottom + 1 && line.left >= metric.box.left - 1 && line.right <= metric.box.right + 1), `${theme} every rendered metric-fitting title line stays inside its reserved rectangle`);
      const metricFrame = await geometry(page);
      near(metricFrame.header.bottom, shortFrame.header.bottom, `${theme} metric-fitting title preserves the short-title header boundary`, 1);
      near(metricFrame.content.top, shortFrame.content.top, `${theme} metric-fitting title preserves the short-title content start`, 1);
      await next.click();
      const pathologicalTitle = page.getByRole("heading", {name: /deliberately long fixture/i});
      await pathologicalTitle.waitFor({state: "visible"});
      assert.equal(await pathologicalTitle.getAttribute("title"), catalog.tasks.at(-1).title, `${theme} pathological title retains its native unabridged title`);
      const [pathologicalBox, previousBox, nextBox] = await Promise.all([pathologicalTitle.boundingBox(), page.getByRole("button", {name: "Select previous task", exact: true}).boundingBox(), next.boundingBox()]);
      assert.ok(pathologicalBox && previousBox && nextBox && !intersects(pathologicalBox, previousBox) && !intersects(pathologicalBox, nextBox), `${theme} pathological title keeps both header controls clear`);
      const pathologicalFrame = await geometry(page);
      near(pathologicalFrame.header.bottom, metricFrame.header.bottom, `${theme} pathological title remains in the fixed header slot`, 1);
      near(pathologicalFrame.header.bottom, shortFrame.header.bottom, `${theme} pathological title preserves the short-title header boundary`, 1);
      near(pathologicalFrame.content.top, shortFrame.content.top, `${theme} pathological title preserves the short-title content start`, 1);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation restores the real catalogue opener before a second keyboard reopen", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1200, height: 920}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    for (const theme of ["Khorne", "Light"]) {
      await chooseTheme(page, theme);
      const opener = page.getByRole("button", {name: "All tasks", exact: true});
      await opener.focus();
      await waitForFocus(page, opener, `${theme} starts from the real All tasks opener`);
      await page.keyboard.press("Enter");
      const firstSearch = page.getByRole("searchbox", {name: "Search tasks", exact: true});
      await firstSearch.waitFor({state: "visible"});
      await waitForFocus(page, firstSearch, `${theme} first keyboard catalogue open focuses its searchbox`);
      await firstSearch.fill("short");
      const firstNotStarted = page.getByRole("radio", {name: "Not started", exact: true});
      await firstNotStarted.check();
      const back = page.getByRole("button", {name: "Back to task", exact: true});
      await back.focus();
      await waitForFocus(page, back, `${theme} Back to task is the real keyboard return control`);
      await page.keyboard.press("Enter");
      const restoredOpener = page.getByRole("button", {name: "All tasks", exact: true});
      await restoredOpener.waitFor({state: "visible"});
      await waitForFocus(page, restoredOpener, `${theme} Back to task restores focus to its All tasks opener`);
      await page.keyboard.press("Enter");
      const secondSearch = page.getByRole("searchbox", {name: "Search tasks", exact: true});
      await secondSearch.waitFor({state: "visible"});
      await waitForFocus(page, secondSearch, `${theme} second keyboard catalogue open focuses its current searchbox`);
      assert.equal(await secondSearch.inputValue(), "short", `${theme} second catalogue owner retains the first query`);
      assert.equal(await page.getByRole("radio", {name: "Not started", exact: true}).isChecked(), true, `${theme} second catalogue owner retains the selected filter`);
      const secondBack = page.getByRole("button", {name: "Back to task", exact: true});
      await secondBack.focus();
      await page.keyboard.press("Enter");
      await restoredOpener.waitFor({state: "visible"});
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation keeps live controls, title cases, boundaries and editor state independent of decoration", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Khorne");
    await setOwningContainerWidth(page, 834);
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    const themeToggle = page.getByRole("button", {name: /Choose theme.*current:/i});
    assert.equal(await previous.isDisabled(), true, "first task disables previous instead of wrapping");
    assert.equal(await next.isDisabled(), false, "first task exposes its real last header navigation control");
    await next.focus();
    assert.equal(await next.evaluate(node => node === document.activeElement), true, "keyboard order starts from the actual enabled Next header control");
    await page.keyboard.press("Tab");
    assert.equal(await themeToggle.evaluate(node => node === document.activeElement), true, "one real Tab from header Next reaches the labelled ThemeToggle before the workspace");
    assert.equal(await themeToggle.evaluate(node => node.matches(":focus-visible")), true, "ThemeToggle receives visible focus through the natural header Tab order");
    assert.equal(await page.getByRole("heading", {name: "Short", exact: true}).count(), 1, "first boundary keeps the selected task visible");
    for (const title of ["Съешь ещё этих мягких французских булок", "A two line fixture title preserves the common content start", metricFitTitle, "A deliberately long fixture title that must not move the shared workspace content start or cover its live controls"]) {
      await clickWithKeyboard(page, next, "Enter", {theme: "Khorne", width: 834, target: "Select next task"});
      const heading = page.getByRole("heading", {name: title, exact: true});
      await heading.waitFor();
      const [titleBox, previousBox, nextBox] = await Promise.all([heading.boundingBox(), previous.boundingBox(), next.boundingBox()]);
      assert.ok(titleBox && previousBox && nextBox && !intersects(titleBox, previousBox) && !intersects(titleBox, nextBox), `title ${JSON.stringify(title)} does not cover live arrows`);
    }
    assert.equal(await next.isDisabled(), true, "last task disables next instead of wrapping");
    assert.equal(await page.getByRole("heading", {name: /deliberately long fixture/i}).count(), 1, "disabled last boundary keeps current task");
    const editor = page.locator(".monaco-editor").first();
    const stateBefore = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {
        models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()),
        model: model?.uri.toString(),
        value: model?.getValue(),
        selection: editor?.getSelection()?.toString(),
      };
    });
    await editor.click({position: {x: 20, y: 20}});
    const retainedDraft = "// inert draft retained";
    await page.keyboard.type(retainedDraft);
    await page.keyboard.press("Shift+ArrowLeft");
    const edited = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {value: model?.getValue(), selection: editor?.getSelection()?.toString()};
    });
    assert.notEqual(edited.value, stateBefore.value, "typing changes the active Monaco draft before the view transition");
    assert.ok(edited.value?.includes(retainedDraft), "the active Monaco draft contains the inserted inert content before the view transition");
    const typed = edited.value;
    const editedSelection = edited.selection;
    assert.ok(editedSelection, "the edited draft has a representable Monaco selection before the view transition");
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await clickWithKeyboard(page, allTasks, "Enter", {theme: "Khorne", width: 834, target: "All tasks"});
    const search = page.getByRole("searchbox", {name: "Search tasks"});
    await search.fill("short");
    const notStarted = page.getByRole("radio", {name: "Not started", exact: true});
    await notStarted.check();
    const taskList = page.locator("section[aria-labelledby='taskListTitle']");
    const shortRow = taskList.getByRole("heading", {name: "Short", exact: true});
    await shortRow.waitFor({state: "visible"});
    assert.equal(await shortRow.count(), 1, "the real search/filter pair reaches exactly the untouched Short task");
    assert.equal(await taskList.getByRole("heading", {name: /deliberately long fixture/i}).count(), 0, "the active query excludes the edited long task from the untouched-task filter control");
    await clickWithKeyboard(page, page.getByRole("button", {name: "Back to task", exact: true}), "Space", {theme: "Khorne", width: 834, target: "Back to task"});
    await chooseTheme(page, "Nurgle");
    const stateAfter = await page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find(candidate => candidate.hasTextFocus()) ?? window.monaco.editor.getEditors()[0];
      const model = editor?.getModel();
      return {
        models: window.monaco.editor.getModels().map(candidate => candidate.uri.toString()),
        model: model?.uri.toString(),
        value: model?.getValue(),
        selection: editor?.getSelection()?.toString(),
      };
    });
    assert.deepEqual(stateAfter.models, stateBefore.models, "theme/view changes do not remount Monaco models");
    assert.equal(stateAfter.model, stateBefore.model, "theme/view changes retain the active Monaco model");
    assert.equal(stateAfter.value, typed, "theme/view changes retain the draft");
    assert.equal(stateAfter.selection, editedSelection, "theme/view changes retain the edited Monaco selection");
    assert.equal(await page.getByRole("heading", {name: /deliberately long fixture/i}).count(), 1, "the selected task survives the view/theme transition");
    await clickWithKeyboard(page, page.getByRole("button", {name: "All tasks", exact: true}), "Enter", {theme: "Nurgle", width: 834, target: "All tasks"});
    assert.equal(await search.inputValue(), "short", "the public Search tasks control retains its query after re-opening");
    assert.equal(await notStarted.isChecked(), true, "the public status filter retains its selection after re-opening");
    assert.equal(await shortRow.count(), 1, "the retained search/filter pair still reaches exactly the untouched Short task");
    assert.equal(await taskList.getByRole("heading", {name: /deliberately long fixture/i}).count(), 0, "the retained query continues to exclude the edited long task");
    const decoration = await page.evaluate(() => [...document.querySelectorAll("[data-cattasks-decoration]")].filter(node => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return box.width > 0 && box.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }).map(node => ({pointerEvents: getComputedStyle(node).pointerEvents})));
    assert.ok(decoration.length > 0, "the pointer-safety assertion observes at least one visible decorative layer");
    assert.ok(decoration.every(layer => layer.pointerEvents === "none"), "visible decorative layers cannot capture pointers");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 foundation presents the genuine unavailable-catalogue fallback for an invalid public response", {timeout: 90_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, {payload: invalidCatalog, waitForEditor: false});
    await chooseTheme(page, "Khorne");
    await setOwningContainerWidth(page, 834);
    await page.getByRole("heading", {name: "Tasks unavailable.", exact: true}).waitFor();
    await assertFrame(page, 834, "Khorne unavailable catalogue");
    await clickWithKeyboard(page, page.getByRole("button", {name: "All tasks", exact: true}), "Enter", {theme: "Khorne", width: 834, target: "All tasks"});
    await page.getByRole("alert").getByText("Tasks could not be loaded.", {exact: true}).waitFor();
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("v146 reader projects finite task facts, counted hints, and a long first example without inventing metadata", {timeout: 90_000}, async () => {
  const publishedTwoSum = publishedCatalog.tasks.find(task => task.id === "ct-js-07");
  assert.ok(publishedTwoSum, "the checked-in public catalogue contains the published Two Sum task");
  const readerFixture = {
    version: 1,
    tasks: [...publishedCatalog.tasks, {
      id: "reader-facts",
      title: "Reader facts fixture",
      description: "An inert reader fixture with one finite JSON example.",
      entryPoint: "collect",
      starterCode: "function collect(values, options) { return values; }",
      solution: "function collect(values, options) { return values; }",
      hints: ["Inspect the array first.", "Keep the result finite."],
      tests: [{args: [[2, 7, 11, 15], {label: "a deliberately long finite JSON value that must wrap without disappearing", flags: [true, false, null]}], expected: [0, 1]}],
    }],
  };
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page, {payload: readerFixture});
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    const search = page.getByRole("searchbox", {name: "Search tasks", exact: true});
    await search.fill("Two Sum");
    await page.getByRole("button", {name: "Open Two Sum", exact: true}).click();
    await page.getByRole("heading", {name: "Two Sum", exact: true}).waitFor({state: "visible"});
    const metadataValue = label => page.locator("dt", {hasText: label}).filter({hasText: label}).locator("xpath=following-sibling::dd");
    assert.equal(await metadataValue("Difficulty").getByText("Easy", {exact: true}).count(), 1, "published Two Sum keeps its real Easy difficulty");
    assert.equal(await metadataValue("Topic").getByText("Arrays", {exact: true}).count(), 1, "published Two Sum keeps the matching Arrays catalogue projection");
    const twoSumExample = page.getByRole("region", {name: "Examples", exact: true});
    await twoSumExample.waitFor({state: "visible"});
    const twoSumCards = twoSumExample.locator("dl");
    assert.equal(await twoSumCards.count(), 2, "published Two Sum renders both separately declared example cards");
    assert.equal(await twoSumExample.getByText(/twoSum\(\[2,\s*7,\s*11,\s*15\],\s*9\)/).count(), 1, "published Two Sum formats its first real finite JSON input");
    assert.equal(await twoSumCards.nth(0).getByText("Output", {exact: true}).count(), 1, "published Two Sum labels its first expected value as Output inside its first example card");
    assert.equal(await twoSumCards.nth(0).getByText(/^\[0,\s*1\]$/, {exact: true}).count(), 1, "published Two Sum retains its real [0,1] first expected value");
    assert.equal(await twoSumCards.nth(1).getByText(/twoSum\(\[1,\s*2\],\s*9\)/).count(), 1, "published Two Sum formats its second declared finite JSON input");
    assert.equal(await twoSumCards.nth(1).getByText("Output", {exact: true}).count(), 1, "published Two Sum labels its second expected value as Output inside its second example card");
    assert.equal(await twoSumCards.nth(1).getByText(/^\[\]$/, {exact: true}).count(), 1, "published Two Sum retains its real empty-array second expected value");
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    await search.fill("Reader facts fixture");
    await page.getByRole("button", {name: "Open Reader facts fixture", exact: true}).click();
    await page.getByRole("heading", {name: "Reader facts fixture", exact: true}).waitFor({state: "visible"});
    const genericHint = page.getByRole("button", {name: "Hints (2): Показать подсказки", exact: true});
    await genericHint.waitFor({state: "visible"});
    assert.equal(await genericHint.getAttribute("aria-label"), "Hints (2): Показать подсказки", "generic reader names the real two-hint count before activation");
    assert.equal(await metadataValue("Topic").getByText("Uncategorized", {exact: true}).count(), 1, "reader keeps the explicit Uncategorized projection for a fixture without a taxonomy row");
    assert.equal(await metadataValue("Difficulty").count(), 0, "reader does not fabricate a Difficulty value when the selected task has none");
    const longExample = page.getByRole("region", {name: "Examples", exact: true});
    assert.equal(await longExample.count(), 1, "reader exposes the real first finite case under Examples");
    assert.equal(await longExample.getByText(/collect\(\[2,\s*7,\s*11,\s*15\],/).count(), 1, "reader formats the real entry point and first finite JSON arguments");
    assert.equal(await longExample.getByText("Output", {exact: true}).count(), 1, "reader labels the first expected value as Output inside Examples");
    assert.equal(await longExample.getByText(/^\[0,\s*1\]$/, {exact: true}).count(), 1, "reader renders the real expected finite JSON value without a sample substitute");
    await genericHint.click();
    assert.equal(await page.getByRole("button", {name: "Hints (2): Показаны подсказки", exact: true}).count(), 1, "generic reader retains its current-state marker while keeping the actual hint count");

    await chooseTheme(page, "Tzeentch");
    const nativeHint = page.getByRole("tab", {name: "Hints (2)", exact: true});
    await nativeHint.click();
    assert.equal(await nativeHint.getAttribute("aria-selected"), "true", "Warhammer reader keeps the native selected tab semantics with the counted name");
    await page.getByRole("tab", {name: "Task", exact: true}).click();
    await longExample.waitFor({state: "visible"});
    await settle(page);

    for (const width of [320, 430, 622, 623, 834, 1440]) {
      await page.setViewportSize({width, height: 1000});
      const measures = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        reader: document.querySelector("[data-cattasks-workspace-content]")?.firstElementChild?.getBoundingClientRect().width ?? 0,
        examples: [...document.querySelectorAll("h1,h2,h3,h4,p,pre,code")].some(node => node.textContent?.includes("deliberately long finite JSON value")),
      }));
      assert.equal(measures.overflow, 0, `Tzeentch ${width}px wraps the long finite example without page overflow`);
      assert.ok(measures.reader > 0 && measures.examples, `Tzeentch ${width}px retains a measurable reader and complete long example text`);
    }
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

test("Tzeentch Industrial integrates Appearance into each live header rail without narrowing navigation", {timeout: 180_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1800, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await chooseTheme(page, "Tzeentch");
    const appearance = page.getByRole("button", {name: /Choose theme.*current: Tzeentch/i});
    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    const previous = page.getByRole("button", {name: "Select previous task", exact: true});
    const next = page.getByRole("button", {name: "Select next task", exact: true});

    for (const width of [320, 360, 430, 622, 700, 834, 1600]) {
      await page.setViewportSize({width, height: 1100});
      const taskFrame = await assertViewportFrame(page, width, `Tzeentch Industrial Task`);
      const taskHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
      await taskHeader.waitFor({state: "visible"});
      const taskAppearance = await appearance.boundingBox();
      const previousBox = await previous.boundingBox();
      const nextBox = await next.boundingBox();
      assert.ok(taskAppearance && taskAppearance.width >= 44 && taskAppearance.height >= 44, `Tzeentch Industrial Task ${width}px keeps Appearance as a 44px target`);
      assert.ok(await taskHeader.evaluate((header, button) => header.contains(button), await appearance.elementHandle()), `Tzeentch Industrial Task ${width}px places Appearance in the live header rail`);
      assert.equal(await taskHeader.locator("[data-v146-appearance] button").count(), 1, `Tzeentch Industrial Task ${width}px exposes one integrated Appearance button`);
      const minimumArrowHeight = width <= 430 ? 104 : width >= 834 ? 100 : 44;
      assert.ok(previousBox && previousBox.width >= 64 && previousBox.height >= minimumArrowHeight, `Tzeentch Industrial Task ${width}px retains Previous hit geometry`);
      assert.ok(nextBox && nextBox.width >= 64 && nextBox.height >= minimumArrowHeight, `Tzeentch Industrial Task ${width}px retains Next hit geometry`);
      assert.equal(taskFrame.overflow, 0, `Tzeentch Industrial Task ${width}px has no horizontal overflow`);

      await clickWithKeyboard(page, appearance, "Enter", {theme: "Tzeentch Industrial", width, target: "Appearance"});
      const chooser = page.getByRole("group", {name: "Appearance", exact: true});
      await chooser.waitFor({state: "visible"});
      await page.keyboard.press("Escape");
      await chooser.waitFor({state: "hidden"});
      await waitForFocus(page, appearance, `Tzeentch Industrial Task ${width}px Escape restores Appearance focus`);

      await allTasks.click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      const catalogueFrame = await assertViewportFrame(page, width, `Tzeentch Industrial All tasks`);
      const catalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='catalogue']");
      const back = page.getByRole("button", {name: "Back to task", exact: true});
      const catalogueAppearance = await appearance.boundingBox();
      const backBox = await back.boundingBox();
      assert.ok(catalogueAppearance && catalogueAppearance.width >= 44 && catalogueAppearance.height >= 44, `Tzeentch Industrial All tasks ${width}px keeps Appearance as a 44px target`);
      assert.ok(await catalogueHeader.evaluate((header, button) => header.contains(button), await appearance.elementHandle()), `Tzeentch Industrial All tasks ${width}px places Appearance beside Back in the live header rail`);
      assert.equal(await catalogueHeader.locator("[data-v146-appearance] button").count(), 1, `Tzeentch Industrial All tasks ${width}px exposes one integrated Appearance button`);
      assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44, `Tzeentch Industrial All tasks ${width}px retains Back target geometry`);
      assert.ok(catalogueAppearance && backBox && (catalogueAppearance.x >= backBox.x + backBox.width || backBox.x >= catalogueAppearance.x + catalogueAppearance.width), `Tzeentch Industrial All tasks ${width}px keeps Appearance adjacent to, not overlapping, Back`);
      assert.equal(catalogueFrame.overflow, 0, `Tzeentch Industrial All tasks ${width}px has no horizontal overflow`);

      await appearance.hover();
      assert.equal(await appearance.evaluate(node => node.matches(":hover")), true, `Tzeentch Industrial All tasks ${width}px gives the whole Appearance target pointer hover`);
      await back.click();
      await page.getByRole("heading", {name: "Short", exact: true}).waitFor();
    }

    await chooseTheme(page, "Nurgle");
    const nurgleAppearance = page.getByRole("button", {name: /Choose theme.*current: Nurgle/i});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Nurgle fallback keeps one live Appearance control");
    await waitForFocus(page, nurgleAppearance, "Nurgle fallback restores focus to its Appearance control");

    await chooseTheme(page, "Tzeentch");
    const restoredAppearance = page.getByRole("button", {name: /Choose theme.*current: Tzeentch/i});
    const restoredHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
    await restoredHeader.waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Tzeentch return mounts one live Appearance control");
    assert.equal(await restoredHeader.locator("[data-v146-appearance] button").count(), 1, "Tzeentch return mounts Appearance in its live header rail");
    await waitForFocus(page, restoredAppearance, "Nurgle to Tzeentch restores focus to the newly mounted header Appearance control");

    await clickWithKeyboard(page, appearance, "Enter", {theme: "Tzeentch Industrial", width: 1600, target: "Appearance construction choices"});
    const chooser = page.getByRole("group", {name: "Appearance", exact: true});
    const constructionChoices = chooser.getByRole("group", {name: "Header construction", exact: true});
    await waitForFocus(page, chooser.getByRole("button", {name: "Light", exact: true}), "Tzeentch Appearance opening focuses its native first theme choice");
    for (const nextConstruction of ["Gothic", "Industrial", "Armor"]) {
      const choice = chooser.getByRole("button", {name: nextConstruction, exact: true});
      await choice.focus();
      await waitForFocus(page, choice, `Tzeentch moves keyboard focus to ${nextConstruction} before activation`);
      await page.keyboard.press("Enter");
      const header = page.locator(`[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='${nextConstruction.toLowerCase()}'][data-v146-mode='task']`);
      await header.waitFor({state: "visible"});
      await chooser.waitFor({state: "visible"});
      await page.waitForFunction(expected => {
        const active = document.activeElement;
        return active instanceof HTMLButtonElement
          && active.textContent?.trim() === expected
          && active.getAttribute("aria-pressed") === "true"
          && active.closest('[role="group"][aria-label="Header construction"]') !== null;
      }, nextConstruction, {timeout: 5_000});
      assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, `Tzeentch ${nextConstruction} Task keeps one accessible Appearance control after rehosting`);
      assert.equal(await header.getByRole("button", {name: /Choose theme.*current:/i}).count(), nextConstruction === "Industrial" ? 1 : 0, `Tzeentch ${nextConstruction} Task uses the documented ${nextConstruction === "Industrial" ? "integrated" : "standalone"} Appearance placement`);
      assert.equal(await constructionChoices.getByRole("button", {name: nextConstruction, exact: true}).getAttribute("aria-pressed"), "true", `Tzeentch ${nextConstruction} exposes its live selected construction`);
    }
    const armorHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor'][data-v146-mode='task']");
    await allTasks.click();
    await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
    const armorCatalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor'][data-v146-mode='catalogue']");
    await armorCatalogueHeader.waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: /Choose theme.*current:/i}).count(), 1, "Tzeentch Armor All tasks retains one accessible standalone Appearance control after construction rehosting");
    assert.equal(await armorCatalogueHeader.getByRole("button", {name: /Choose theme.*current:/i}).count(), 0, "Tzeentch Armor All tasks retains its standalone Appearance placement after construction rehosting");
    await page.getByRole("button", {name: "Back to task", exact: true}).click();
    await armorHeader.waitFor({state: "visible"});
    const motion = chooser.getByRole("button", {name: "Motion", exact: true});
    const beforeMotion = await motion.getAttribute("aria-pressed");
    await motion.click();
    assert.notEqual(await motion.getAttribute("aria-pressed"), beforeMotion, "Appearance keeps a live Motion choice while integrated in the header");
    await page.keyboard.press("Escape");
    await waitForFocus(page, appearance, "Tzeentch Industrial restores Appearance focus after Motion selection closes with Escape");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});

function declaredExamplesFromDescription(task) {
  const marker = "Examples: ";
  const examplesText = task.description.slice(task.description.indexOf(marker) + marker.length);
  assert.notEqual(task.description.indexOf(marker), -1, `${task.id} declares presentation examples in its public description`);
  const examples = examplesText.split("; ").map((example, index) => {
    const separator = " returns ";
    const separatorIndex = example.indexOf(separator);
    assert.notEqual(separatorIndex, -1, `${task.id} declared example ${index + 1} has an input/output separator`);
    return {
      input: example.slice(0, separatorIndex),
      output: example.slice(separatorIndex + separator.length).replace(/\.$/, ""),
    };
  });
  assert.equal(examples.length, 2, `${task.id} declares exactly two presentation examples`);
  return examples;
}

async function preparePublishedCatalog(page) {
  const diagnostics = {console: [], page: [], failed: [], responses: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.failed.push(request.url()));
  page.on("response", response => {
    if (response.url().endsWith("/task-catalog.v1.json")) diagnostics.catalogRequests.push(`${response.request().method()} ${response.url()}`);
    if (response.status() >= 400) diagnostics.responses.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"}))?.status(), 200, "the isolated loopback app loads its served public catalogue");
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  await page.locator(".monaco-editor").first().waitFor({state: "visible"});
  await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  await settle(page);
  return diagnostics;
}

async function compactExampleGeometry(page, card, expectedOutput) {
  return card.evaluate((element, expected) => {
    const rect = node => {
      const box = node.getBoundingClientRect();
      return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
    };
    const rangeRects = node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].map(box => ({left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}));
    };
    const labels = [...element.querySelectorAll("dt")];
    const values = [...element.querySelectorAll("dd code")];
    const outputLabel = labels.find(label => label.textContent?.trim() === "Output");
    const output = values.find(value => value.textContent?.trim() === expected);
    const input = values[0];
    if (!outputLabel || !output || !input) throw new Error("declared example card semantic fields are unavailable");
    return {
      card: rect(element),
      cardOverflow: element.scrollWidth - element.clientWidth,
      inputRects: rangeRects(input),
      outputRects: rangeRects(output),
      outputLabelRects: rangeRects(outputLabel),
    };
  }, expectedOutput);
}

function assertRectsInsideCard(rects, card, message) {
  assert.ok(rects.length > 0, `${message} paints at least one text fragment`);
  for (const [index, rect] of rects.entries()) {
    assert.ok(rect.width > 0 && rect.height > 0, `${message} fragment ${index + 1} has measurable painted text`);
    assert.ok(rect.left >= card.left - 1 && rect.right <= card.right + 1 && rect.top >= card.top - 1 && rect.bottom <= card.bottom + 1, `${message} fragment ${index + 1} remains wholly inside its own card`);
  }
}

test("Tzeentch reader renders both ordered public declared examples for every built-in task", {timeout: 180_000}, async () => {
  const expectedById = new Map(publishedCatalog.tasks.map(task => [task.id, declaredExamplesFromDescription(task)]));
  assert.equal(expectedById.size, 50, "the checked-in public catalogue supplies all fifty built-in example declarations");
  assert.deepEqual(expectedById.get("ct-js-01"), [
    {input: "reverseString('hello')", output: "'olleh'"},
    {input: "reverseString('')", output: "''"},
  ], "ct-js-01 keeps its two declared reverse-string examples rather than its UTF-16 grader case");
  assert.equal(expectedById.get("ct-js-22")?.length, 2, "ct-js-22 retains both declared stack transcript examples despite its one grader case");
  assert.equal(expectedById.get("ct-js-23")?.length, 2, "ct-js-23 retains both declared queue transcript examples despite its one grader case");
  assert.deepEqual(expectedById.get("ct-js-32"), [
    {input: "productExceptSelf([1,2,3,4])", output: "[24,12,8,6]"},
    {input: "productExceptSelf([5])", output: "[1]"},
  ], "ct-js-32 keeps only its two declared examples rather than additional grader cases");
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 834, height: 1100}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await preparePublishedCatalog(page);
    await chooseTheme(page, "Tzeentch");
    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await page.getByRole("heading", {name: "Reverse a String", exact: true}).waitFor({state: "visible"});
    const reverseExamples = page.getByRole("region", {name: "Examples", exact: true});
    const reverseCards = reverseExamples.locator("dl");
    assert.equal(await reverseCards.count(), 2, "Reverse a String exposes its two public example cards before compact-width measurement");
    for (const width of [320, 360, 430, 834]) {
      await page.setViewportSize({width, height: 1100});
      await settle(page);
      const firstGeometry = await compactExampleGeometry(page, reverseCards.nth(0), "'olleh'");
      const secondGeometry = await compactExampleGeometry(page, reverseCards.nth(1), "''");
      assertRectsInsideCard(firstGeometry.inputRects, firstGeometry.card, `Reverse a String ${width}px first input`);
      assert.equal(firstGeometry.outputRects.length, 1, `Reverse a String ${width}px short exact output 'olleh' paints as one uncut text fragment`);
      assertRectsInsideCard(firstGeometry.outputRects, firstGeometry.card, `Reverse a String ${width}px short exact output 'olleh'`);
      assertRectsInsideCard(firstGeometry.outputLabelRects, firstGeometry.card, `Reverse a String ${width}px Output label`);
      assertRectsInsideCard(secondGeometry.inputRects, secondGeometry.card, `Reverse a String ${width}px second input`);
      assertRectsInsideCard(secondGeometry.outputLabelRects, secondGeometry.card, `Reverse a String ${width}px second Output label`);
      assertRectsInsideCard(secondGeometry.outputRects, secondGeometry.card, `Reverse a String ${width}px second output`);
      assert.ok(firstGeometry.cardOverflow <= 1, `Reverse a String ${width}px first example card has no horizontal content overflow`);
      assert.ok(secondGeometry.cardOverflow <= 1, `Reverse a String ${width}px second example card has no horizontal content overflow`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `Reverse a String ${width}px has no page horizontal overflow`);
    }
    await page.setViewportSize({width: 834, height: 1100});
    await settle(page);
    for (let index = 0; index < publishedCatalog.tasks.length; index += 1) {
      const task = publishedCatalog.tasks[index];
      const expected = expectedById.get(task.id);
      assert.ok(expected, `${task.id} remains independently observable from public description source`);
      await page.getByRole("heading", {name: task.title, exact: true}).waitFor({state: "visible"});
      const examples = page.getByRole("region", {name: "Examples", exact: true});
      await examples.waitFor({state: "visible"});
      const cards = examples.locator("dl");
      assert.equal(await cards.count(), 2, `${task.id} renders two separate declared-example cards, not grader cases`);
      for (let cardIndex = 0; cardIndex < expected.length; cardIndex += 1) {
        const card = cards.nth(cardIndex);
        assert.equal(await card.getByText("Input", {exact: true}).count(), 1, `${task.id} card ${cardIndex + 1} labels its declared input`);
        assert.equal(await card.getByText("Output", {exact: true}).count(), 1, `${task.id} card ${cardIndex + 1} labels its declared output`);
        assert.equal(await card.locator("code").nth(0).innerText(), expected[cardIndex].input, `${task.id} card ${cardIndex + 1} preserves declared input order`);
        assert.equal(await card.locator("code").nth(1).innerText(), expected[cardIndex].output, `${task.id} card ${cardIndex + 1} preserves declared output order`);
      }
      if (index < publishedCatalog.tasks.length - 1) await next.click();
    }
    assert.equal(diagnostics.catalogRequests.length, 1, "the oracle reached the actual served public catalogue once without a fixture route");
    assertDiagnostics(diagnostics);
  } finally { await context.close(); await browser.close(); }
});
