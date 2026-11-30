const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const catalog = {version: 1, tasks: [
  {id: "saved-a", title: "Saved A", description: "First inert task.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["a"], expected: "a"}]},
  {id: "saved-b", title: "Saved B", description: "Second inert task.", entryPoint: "echo", starterCode: "function echo(value) { return `${value}!`; }", solution: "function echo(value) { return `${value}!`; }", tests: [{args: ["b"], expected: "b!"}]},
]};

function attachDiagnostics(page) {
  const diagnostics = {console: [], page: [], requests: [], responses: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.requests.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) diagnostics.responses.push(`${response.status()} ${response.url()}`); });
  return diagnostics;
}

async function prepare(page) {
  const diagnostics = attachDiagnostics(page);
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)}));
  await page.route("**/language/typescript/tsWorker.js", route => route.fulfill({contentType: "application/javascript", body: "self.onmessage = () => {};"}));
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the isolated CatTasks route responds successfully");
  await page.getByLabel("User JavaScript code").waitFor();
  await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
  return diagnostics;
}

async function replaceDraft(page, current, replacement) {
  const actual = await page.evaluate(({current, replacement}) => {
    const model = (window.monaco?.editor.getModels() ?? []).find(candidate => candidate.getValue() === current);
    if (!model) throw new Error("expected active inert Monaco model is unavailable");
    model.setValue(replacement);
    return model.getValue();
  }, {current, replacement});
  assert.equal(actual, replacement, "the independently controlled inert draft is updated through Monaco");
}

async function editorHas(page, expected) {
  await page.waitForFunction(expected => (window.monaco?.editor.getModels() ?? []).some(model => model.getValue() === expected), expected);
}

function mySolutionButton(page) {
  return page.getByRole("button", {name: /^My solution/});
}

async function openSavedSolution(page) {
  await mySolutionButton(page).click();
  await page.getByRole("heading", {name: "Saved solution", exact: true}).waitFor();
}

async function savedCodeVisible(page, code) {
  await page.waitForFunction(code => [...document.querySelectorAll("pre")].some(node => node.textContent === code), code);
}

async function assertSavedStatus(page) {
  const status = page.getByRole("status").filter({hasText: "Solution saved."});
  await status.waitFor({timeout: 5_000});
  assert.equal(await status.count(), 1, "Save exposes one persistent success status");
  assert.equal(await status.getAttribute("aria-live"), "polite", "Save success is announced politely");
  return status;
}

async function headerEvidence(page) {
  return page.evaluate(() => {
    const controls = [...document.querySelectorAll("button")].filter(button => /^(Task|Hint|My solution|Hide task)/.test(button.textContent?.trim() ?? ""));
    return controls.map(button => {
      const rect = button.getBoundingClientRect();
      const before = getComputedStyle(button, "::before");
      const style = getComputedStyle(button);
      const label = [...button.querySelectorAll("span")].find(node => node.textContent?.trim() === button.textContent?.trim()) ?? button;
      const collapseGlyph = button.querySelector(":scope > span[aria-hidden=\"true\"]");
      const collapseGlyphRect = collapseGlyph?.getBoundingClientRect();
      const collapseGlyphStyle = collapseGlyph ? getComputedStyle(collapseGlyph) : null;
      const labelRange = document.createRange();
      labelRange.selectNodeContents(label);
      const labelRect = labelRange.getBoundingClientRect();
      const labelLineCount = new Set([...labelRange.getClientRects()].map(fragment => fragment.top)).size;
      return {
        text: button.textContent?.trim(),
        width: rect.width,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        decorativeSvgCount: button.querySelectorAll("svg").length,
        collapseGlyph: collapseGlyph && collapseGlyphRect && collapseGlyphStyle ? {
          width: collapseGlyphRect.width,
          height: collapseGlyphRect.height,
          display: collapseGlyphStyle.display,
          visibility: collapseGlyphStyle.visibility,
          opacity: Number.parseFloat(collapseGlyphStyle.opacity),
        } : null,
        fontFamily: style.fontFamily,
        fontSize: Number.parseFloat(style.fontSize),
        fontWeight: style.fontWeight,
        lineHeight: Number.parseFloat(style.lineHeight),
        whiteSpace: style.whiteSpace,
        labelLeft: labelRect.left,
        labelRight: labelRect.right,
        labelLineCount,
        material: button.getAttribute("data-material"),
        texture: before.backgroundImage,
      };
    });
  });
}

async function assertFourEqualHeaderControls(page, width) {
  await page.setViewportSize({width, height: 900});
  const controls = await headerEvidence(page);
  assert.deepEqual(controls.map(control => control.text), ["Task", "Hints (0)", "My solution", "Hide task"], `header exposes the approved four controls in order at ${width}px`);
  assert.ok(controls.every(control => Math.abs(control.width - controls[0].width) <= .5), `all four task controls have equal outer widths at ${width}px`);
  assert.ok(controls.every(control => control.left >= 0 && control.right <= width), `all four task controls fit at ${width}px`);
  assert.ok(controls.every(control => control.top === controls[0].top && control.bottom === controls[0].bottom), `all four task controls share one row at ${width}px`);
  assert.ok(controls[3].collapseGlyph && controls[3].collapseGlyph.width > 0 && controls[3].collapseGlyph.height > 0 && controls[3].collapseGlyph.display !== "none" && controls[3].collapseGlyph.visibility !== "hidden" && controls[3].collapseGlyph.opacity > 0, "Hide task keeps a visible positive-size decorative collapse glyph without prescribing its markup");

  const expectedFontSize = width <= 420 ? 11 : 16;
  const expectedLineHeight = expectedFontSize * 1.15;
  assert.ok(controls.every(control => control.fontFamily === controls[0].fontFamily), `all four task controls share one font family at ${width}px`);
  assert.ok(controls.every(control => /^system-ui(?:,|$)/.test(control.fontFamily)), `task controls use the approved system-ui font family at ${width}px`);
  assert.ok(controls.every(control => control.fontWeight === "600"), `all four task controls use the approved 600 weight at ${width}px`);
  assert.ok(controls.every(control => Math.abs(control.fontSize - expectedFontSize) <= .1), `all four task controls use ${expectedFontSize}px type at ${width}px`);
  assert.ok(controls.every(control => Math.abs(control.lineHeight - expectedLineHeight) <= .1), `all four task controls use the approved 1.15 line height at ${width}px`);
  assert.ok(controls.every(control => control.whiteSpace === "nowrap"), `all four task labels stay on one line at ${width}px`);
  assert.ok(controls.every(control => control.labelLineCount === 1 && control.labelLeft >= control.left - .5 && control.labelRight <= control.right + .5), `all four task labels fit inside one line at ${width}px`);
}

test("CatTasks keeps one saved solution per task, restores only after confirmation, and exposes the approved header controls", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    await assertFourEqualHeaderControls(page, 1440);
    await assertFourEqualHeaderControls(page, 600);
    await assertFourEqualHeaderControls(page, 320);

    await openSavedSolution(page);
    const save = page.getByRole("button", {name: "Save current code", exact: true});
    const restore = page.getByRole("button", {name: "Restore to editor", exact: true});
    assert.equal(await restore.isDisabled(), true, "Restore is unavailable when this task has no snapshot");
    const materials = await page.evaluate(() => [...document.querySelectorAll("button")].filter(button => /^(Save current code|Restore to editor)$/.test(button.textContent?.trim() ?? "")).map(button => ({material: button.getAttribute("data-material"), texture: getComputedStyle(button, "::before").backgroundImage})));
    assert.deepEqual(materials.map(item => item.material), ["wood", "wood"], "Save and Restore reuse the painted-wood material");
    assert.ok(materials.every(item => /painted-wood-grain\.png/.test(item.texture)), "Save and Restore each render the approved wood texture");

    const firstSaved = "function echo(value) { return `saved:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, catalog.tasks[0].starterCode, firstSaved);
    await openSavedSolution(page);
    await save.click();
    await savedCodeVisible(page, firstSaved);
    const savedStatus = await assertSavedStatus(page);
    await savedStatus.evaluate(node => {
      window.__savedSolutionStatusNode = node;
      window.__savedSolutionStatusUpdated = false;
      new MutationObserver(() => { window.__savedSolutionStatusUpdated = true; }).observe(node, {childList: true});
    });
    await save.click();
    await page.waitForFunction(() => window.__savedSolutionStatusUpdated === true);
    const repeatedSaveStatus = await assertSavedStatus(page);
    assert.equal(await repeatedSaveStatus.evaluate(node => node === window.__savedSolutionStatusNode), true, "repeating Save updates the existing public status region rather than replacing it");

    const replacementSaved = "function echo(value) { return `replacement:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, firstSaved, replacementSaved);
    await openSavedSolution(page);
    await save.click();
    await savedCodeVisible(page, replacementSaved);
    assert.equal(await page.locator("pre").filter({hasText: firstSaved}).count(), 0, "a later Save replaces this task's sole earlier snapshot");

    const currentDraft = "function echo(value) { return `current:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, replacementSaved, currentDraft);
    await page.reload({waitUntil: "domcontentloaded"});
    await page.getByLabel("User JavaScript code").waitFor();
    await editorHas(page, currentDraft);
    await openSavedSolution(page);
    await savedCodeVisible(page, replacementSaved);

    await selectTaskFromCatalogue(page, "Saved B");
    await openSavedSolution(page);
    assert.equal(await restore.isDisabled(), true, "a different task cannot restore the first task's snapshot");

    await selectTaskFromCatalogue(page, "Saved A");
    const divergent = "function echo(value) { return `draft:${value}`; }";
    await replaceDraft(page, currentDraft, divergent);
    await openSavedSolution(page);
    let dialogs = 0;
    const dialogDecisions = ["dismiss", "accept"];
    page.on("dialog", async dialog => {
      dialogs += 1;
      const decision = dialogDecisions.shift();
      assert.ok(decision, "equal saved and editor code must not open a third confirmation dialog");
      await dialog[decision]();
    });
    await restore.click();
    await editorHas(page, divergent);
    assert.equal(dialogs, 1, "cancelling the restore confirmation preserves the current editor draft");

    await restore.click();
    await editorHas(page, replacementSaved);
    assert.equal(dialogs, 2, "confirming restore replaces the current editor draft with the saved snapshot");

    await restore.click();
    assert.equal(dialogs, 2, "restore does not ask again when saved and editor code already match");

    const hide = page.getByRole("button", {name: /Hide task/});
    await hide.focus();
    await page.keyboard.press("Space");
    const show = page.getByRole("button", {name: /Show task/});
    assert.equal(await show.evaluate(node => document.activeElement === node), true, "collapsing the panel transfers keyboard focus to Show task");
    await page.keyboard.press("Enter");
    assert.equal(await hide.getAttribute("aria-expanded"), "true", "existing collapsed task control restores the Hide task state");
    assert.equal(await hide.evaluate(node => document.activeElement === node), true, "expanding the collapsed panel restores keyboard focus to Hide task");
    assert.deepEqual(diagnostics, {console: [], page: [], requests: [], responses: []}, "the inert saved-solution flow finishes without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps starter Restore separate from per-task saved-copy Restore", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 430, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const starterRestore = page.getByRole("button", {name: "Restore", exact: true});
    const toolbarSave = page.getByRole("button", {name: "Save", exact: true});
    const divergent = "function echo(value) { return `draft:${value}`; }";
    const firstSaved = "function echo(value) { return `first-saved:${value}`; }";
    const secondSaved = "function echo(value) { return `second-saved:${value}`; }";

    await starterRestore.waitFor({state: "visible", timeout: 5_000});
    assert.equal(await starterRestore.getAttribute("title"), "Restore starter code", "toolbar Restore exposes its approved starter-code title without changing its accessible name");
    assert.equal(await toolbarSave.getAttribute("title"), "Save current code", "toolbar Save exposes its approved current-code title without changing its accessible name");
    assert.equal(await starterRestore.isDisabled(), true, "starter Restore is disabled while the selected draft already equals its starter");
    await openSavedSolution(page);
    const savedRestore = page.getByRole("button", {name: "Restore to editor", exact: true});
    assert.equal(await savedRestore.isDisabled(), true, "saved-copy Restore remains unavailable without a snapshot");
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, catalog.tasks[0].starterCode, divergent);
    assert.equal(await starterRestore.isDisabled(), false, "an edited selected-task draft enables starter Restore without a manual snapshot");
    await openSavedSolution(page);
    assert.equal(await savedRestore.isDisabled(), true, "editing alone does not create a saved-copy Restore target");
    await page.getByLabel(/Task:/).click();
    const decisions = ["dismiss", "accept", "accept"];
    let dialogs = 0;
    page.on("dialog", async dialog => {
      dialogs += 1;
      await dialog[decisions.shift()]();
    });
    await starterRestore.click();
    await editorHas(page, divergent);
    assert.equal(dialogs, 1, "cancelling starter Restore preserves the current selected-task draft");
    await starterRestore.click();
    await editorHas(page, catalog.tasks[0].starterCode);
    assert.equal(dialogs, 2, "confirming starter Restore returns the exact selected-task starter code");

    await replaceDraft(page, catalog.tasks[0].starterCode, firstSaved);
    await toolbarSave.click();
    await openSavedSolution(page);
    assert.equal(await savedRestore.isDisabled(), false, "a manual snapshot independently enables saved-copy Restore");
    await savedCodeVisible(page, firstSaved);
    await selectTaskFromCatalogue(page, "Saved B");
    const secondStarterRestore = page.getByRole("button", {name: "Restore", exact: true});
    assert.equal(await secondStarterRestore.getAttribute("title"), "Restore starter code", "the selected task retains the toolbar Restore title");
    await replaceDraft(page, catalog.tasks[1].starterCode, secondSaved);
    assert.equal(await secondStarterRestore.isDisabled(), false, "the second task enables its own starter Restore only after its draft changes");
    await toolbarSave.click();
    await openSavedSolution(page);
    await savedCodeVisible(page, secondSaved);
    assert.equal(await savedRestore.isDisabled(), false, "the second task has its own saved-copy Restore target");
    await page.getByLabel(/Task:/).click();
    await secondStarterRestore.click();
    await editorHas(page, catalog.tasks[1].starterCode);
    assert.equal(dialogs, 3, "the second edited task receives its own Restore confirmation response");
    await selectTaskFromCatalogue(page, "Saved A");
    await openSavedSolution(page);
    await savedCodeVisible(page, firstSaved);
    assert.deepEqual(diagnostics, {console: [], page: [], requests: [], responses: []}, "starter and saved-copy Restore use only the isolated inert catalogue route");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks toolbar Save announces its outcome without duplicating saved-solution feedback", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 430, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  await page.addInitScript(() => {
    const storage = Storage.prototype;
    const originalSet = storage.setItem;
    storage.setItem = function(key, value) {
      if (window.__toolbarSaveFailWrite && key === window.__toolbarSaveTargetKey) throw new DOMException("write unavailable", "QuotaExceededError");
      return originalSet.call(this, key, value);
    };
  });
  try {
    const diagnostics = await prepare(page);
    const toolbarSave = page.getByRole("button", {name: "Save", exact: true});
    const firstDraft = "function echo(value) { return `toolbar:${value}`; }";

    await replaceDraft(page, catalog.tasks[0].starterCode, firstDraft);
    await toolbarSave.click();
    const detailsSuccess = await assertSavedStatus(page);
    assert.equal(await detailsSuccess.count(), 1, "toolbar Save exposes exactly one polite success status from Task details");
    await page.evaluate(firstDraft => {
      window.__toolbarSaveTargetKey = Object.keys(localStorage).find(key => localStorage.getItem(key) === firstDraft);
    }, firstDraft);
    assert.equal(await page.evaluate(() => typeof window.__toolbarSaveTargetKey), "string", "toolbar Save writes the actual selected-task snapshot key");

    await openSavedSolution(page);
    const panelSave = page.getByRole("button", {name: "Save current code", exact: true});
    const panelVisibleDraft = "function echo(value) { return `panel-visible:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, firstDraft, panelVisibleDraft);
    await openSavedSolution(page);
    await toolbarSave.click();
    await savedCodeVisible(page, panelVisibleDraft);
    const visiblePanelSuccess = await assertSavedStatus(page);
    assert.equal(await visiblePanelSuccess.count(), 1, "toolbar Save keeps one success announcement while the panel Save control is available");
    assert.equal(await panelSave.count(), 1, "the panel's own Save control remains available without creating a second status region");
    await visiblePanelSuccess.evaluate(node => {
      window.__toolbarSaveLiveNode = node;
      window.__toolbarSaveLiveNodeUpdated = false;
      new MutationObserver(() => { window.__toolbarSaveLiveNodeUpdated = true; }).observe(node, {childList: true, characterData: true, subtree: true});
    });
    await toolbarSave.click();
    await page.waitForFunction(() => window.__toolbarSaveLiveNodeUpdated === true);
    const repeatedToolbarSuccess = await assertSavedStatus(page);
    assert.equal(await repeatedToolbarSuccess.evaluate(node => node === window.__toolbarSaveLiveNode), true, "repeated toolbar Save updates the same public live region while My solution is open");
    await savedCodeVisible(page, panelVisibleDraft);

    await page.evaluate(() => { window.__toolbarSaveFailWrite = true; });
    const rejectedDraft = "function echo(value) { return `rejected:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, panelVisibleDraft, rejectedDraft);
    await toolbarSave.click();
    const saveError = page.getByRole("alert").filter({hasText: /^This solution could not be saved\.$/});
    await saveError.waitFor();
    assert.equal(await saveError.count(), 1, "a denied toolbar Save exposes exactly one accessible save error");
    assert.equal(await page.getByRole("status").filter({hasText: "Solution saved."}).count(), 0, "a denied toolbar Save clears the prior success status");
    assert.deepEqual(diagnostics, {console: [], page: [], requests: [], responses: []}, "toolbar Save feedback completes without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks reports saved-solution storage errors and keeps the previous snapshot", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1268, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  await page.addInitScript(() => {
    const storage = Storage.prototype;
    const originalGet = storage.getItem;
    const originalSet = storage.setItem;
    storage.getItem = function(key) {
      if (window.__savedSolutionFailRead && key === window.__savedSolutionTargetKey) throw new DOMException("read unavailable", "SecurityError");
      return originalGet.call(this, key);
    };
    storage.setItem = function(key, value) {
      if (window.__savedSolutionFailWrite && key === window.__savedSolutionTargetKey) throw new DOMException("write unavailable", "QuotaExceededError");
      return originalSet.call(this, key, value);
    };
  });
  try {
    const diagnostics = await prepare(page);
    await openSavedSolution(page);
    const save = page.getByRole("button", {name: "Save current code", exact: true});
    const baseline = "function echo(value) { return `baseline:${value}`; }";
    await page.getByLabel(/Task:/).click();
    await replaceDraft(page, catalog.tasks[0].starterCode, baseline);
    await openSavedSolution(page);
    await save.click();
    await savedCodeVisible(page, baseline);
    await assertSavedStatus(page);
    await page.evaluate(baseline => {
      window.__savedSolutionTargetKey = Object.keys(localStorage).find(key => localStorage.getItem(key) === baseline);
    }, baseline);
    assert.equal(await page.evaluate(() => typeof window.__savedSolutionTargetKey), "string", "the controlled storage boundary targets the actual saved task key");

    await page.evaluate(() => { window.__savedSolutionFailWrite = true; });
    const attempted = "function echo(value) { return `not-stored:${value}`; }";
    await replaceDraft(page, baseline, attempted);
    await save.click();
    const writeError = page.getByRole("alert").filter({hasText: /^This solution could not be saved\.$/});
    await writeError.waitFor();
    assert.equal(await writeError.count(), 1, "a failed write reports the exact save error as an alert");
    assert.equal(await page.getByRole("status").filter({hasText: "Solution saved."}).count(), 0, "a failed Save clears any prior success status");
    assert.equal(await page.locator("pre").filter({hasText: baseline}).count(), 1, "a failed Save retains the previous task snapshot");
    assert.equal(await page.locator("pre").filter({hasText: attempted}).count(), 0, "a failed Save never reports the attempted draft as saved");

    await page.evaluate(() => { window.__savedSolutionFailWrite = false; window.__savedSolutionFailRead = true; });
    await page.getByLabel(/Task:/).click();
    await openSavedSolution(page);
    await page.locator("[role='alert'], [role='status']").filter({hasText: /storage|read|unavailable|error/i}).waitFor();
    assert.deepEqual(diagnostics, {console: [], page: [], requests: [], responses: []}, "controlled storage failures are visible without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});
