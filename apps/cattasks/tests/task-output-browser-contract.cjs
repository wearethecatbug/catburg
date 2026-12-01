const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Module = require("node:module");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const React = require("react");
const ReactDOMServer = require("react-dom/server");
const typescript = require("../node_modules/typescript");
const {selectTaskFromCatalogue} = require("./helpers/catalogue-selection.cjs");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:3002";
const catalog = {version: 1, tasks: [
  {id: "output-a", title: "Output A", description: "Trusted output fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["first"], expected: "first"}, {args: ["second"], expected: "second"}]},
  {id: "output-b", title: "Output B", description: "Independent output fixture.", entryPoint: "echo", starterCode: "function echo(value) { return value; }", solution: "function echo(value) { return value; }", tests: [{args: ["other"], expected: "other"}]},
]};

async function replaceActiveDraft(page, expectedModelValue, value) {
  await page.getByLabel("User JavaScript code").waitFor({state: "visible"});
  await page.waitForFunction(expectedModelValue => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => {
      const node = candidate.getDomNode();
      return Boolean(input && node && node.contains(input));
    });
    const model = editor?.getModel();
    const rect = editor?.getDomNode()?.getBoundingClientRect();
    return Boolean(model && rect && rect.width > 0 && rect.height > 0 && model.getValue() === expectedModelValue);
  }, expectedModelValue, {timeout: 10_000});
  const actual = await page.evaluate(({expectedModelValue, value}) => {
    const input = document.querySelector('textarea[aria-label="User JavaScript code"]');
    const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => {
      const node = candidate.getDomNode();
      return Boolean(input && node && node.contains(input));
    });
    const model = editor?.getModel();
    const rect = editor?.getDomNode()?.getBoundingClientRect();
    if (!input || !editor || !model || !rect || rect.width <= 0 || rect.height <= 0) throw new Error("the visible user Monaco DOM, editor instance, and model are not ready");
    if (model.getValue() !== expectedModelValue) throw new Error("the visible user Monaco model has an unexpected value");
    model.setValue(value);
    return model.getValue();
  }, {expectedModelValue, value});
  assert.equal(actual, value, "the exact ready Monaco model receives the trusted fixture only");
}


async function textOccurrences(locator, text) {
  return locator.evaluate((node, text) => node.textContent.split(text).length - 1, text);
}

async function firstTextLineFitsScrollViewport(locator) {
  return locator.evaluate(node => {
    const viewport = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const line = [...range.getClientRects()].find(rect => rect.width > 0 && rect.height > 0);
    return line ? {
      lineTop: line.top,
      lineBottom: line.bottom,
      viewportTop: viewport.top,
      viewportBottom: viewport.bottom,
    } : null;
  });
}

async function readRunDetail(panel, label) {
  return panel.locator("dt").evaluateAll((terms, expectedLabel) => {
    const term = terms.find(node => node.textContent?.trim() === expectedLabel);
    const definition = term?.nextElementSibling;
    if (!term || definition?.tagName !== "DD") throw new Error(`missing ${expectedLabel} detail row`);
    return definition.textContent?.trim() ?? "";
  }, label);
}

async function runDetailCount(panel, label) {
  return panel.locator("dt").evaluateAll((terms, expectedLabel) => terms.filter(node => node.textContent?.trim() === expectedLabel).length, label);
}

async function assertNamedRunResult(page, {input, actual, expected, knowsFixture}) {
  const testsPanel = page.getByRole("tabpanel", {name: "Tests", exact: true});
  await testsPanel.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
  assert.equal(await readRunDetail(testsPanel, "Input"), JSON.stringify(input), "Results serialize the supplied positional input in its Input detail row");
  assert.equal(await readRunDetail(testsPanel, "Actual"), JSON.stringify(actual), "Results serialize the entry-point result in its Actual detail row");
  assert.equal(await runDetailCount(testsPanel, "Actual"), 1, "Results render one Actual detail row rather than duplicating it in Console");
  if (knowsFixture) {
    assert.equal(await readRunDetail(testsPanel, "Expected"), JSON.stringify(expected), "a recognized fixture serializes its expected value in the Expected detail row");
    assert.equal(await runDetailCount(testsPanel, "Fixture"), 1, "a recognized fixture exposes one fixture identity detail row");
  } else {
    assert.equal(await runDetailCount(testsPanel, "Expected"), 0, "a custom Run input does not invent fixture-only expected data");
    assert.equal(await runDetailCount(testsPanel, "Fixture"), 0, "a custom Run input does not invent a fixture identity");
  }
  assert.equal(await runDetailCount(testsPanel, "Duration"), 1, "Results disclose one completed Run duration detail row");
  return testsPanel;
}

async function exerciseRunDisclosure(page, panel) {
  const output = page.getByRole("region", {name: "Output"});
  const disclosure = output.getByRole("button", {name: /Output/});
  await disclosure.waitFor({state: "visible"});
  const contentId = await disclosure.getAttribute("aria-controls");
  assert.ok(contentId, "Output control identifies the panel it reveals");
  const content = page.locator(`#${contentId}`);
  await content.waitFor({state: "attached"});
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "a completed Run reveals Output");
  assert.equal(await content.getAttribute("hidden"), null, "the expanded Output control exposes its controlled panel");
  await disclosure.focus();
  await page.keyboard.press("Enter");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false", "keyboard Output control collapses its panel");
  assert.notEqual(await content.getAttribute("hidden"), null, "the collapsed Output control hides its controlled panel");
  assert.equal(await disclosure.evaluate(node => node === document.activeElement), true, "keyboard Output toggle retains focus on its activating control");
  await page.keyboard.press("Space");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "keyboard Output control reopens its panel");
  assert.equal(await content.getAttribute("hidden"), null, "the reopened Output control exposes its controlled panel");
  for (const width of [320, 430, 1280]) {
    await page.setViewportSize({width, height: 900});
    const geometry = await disclosure.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return {left: rect.left, right: rect.right, width: rect.width, viewport: window.innerWidth, spill: document.documentElement.scrollWidth - document.documentElement.clientWidth};
    });
    assert.ok(geometry.width > 0 && geometry.left >= 0 && geometry.right <= geometry.viewport, `Output control remains reachable at ${width}px`);
    assert.equal(geometry.spill, 0, `Output control adds no horizontal spill at ${width}px`);
  }
}

async function assertLongRunDetailsRemainReachable(page, longValue) {
  const panel = page.getByRole("tabpanel", {name: "Tests", exact: true});
  const duration = panel.getByText(/ms$/, {exact: false});
  await duration.waitFor({state: "attached"});
  const scrollTarget = await panel.locator("dl").evaluate(node => {
    const output = node.closest('[aria-label="Output details"]');
    for (let current = node.parentElement; current && output?.contains(current); current = current.parentElement) {
      const style = getComputedStyle(current);
      if (current.scrollHeight > current.clientHeight && ["auto", "scroll"].includes(style.overflowY)) {
        const rect = current.getBoundingClientRect();
        return {id: current.id, left: rect.left, top: rect.top, width: rect.width, height: rect.height, scrollHeight: current.scrollHeight, clientHeight: current.clientHeight};
      }
    }
    return null;
  });
  assert.ok(scrollTarget, "long Run details have an on-screen user-scrollable Results container");
  assert.ok(scrollTarget.id, "the user-scrollable Results container has a stable controlled element");
  assert.ok(scrollTarget.width > 0 && scrollTarget.height > 0 && scrollTarget.left >= 0 && scrollTarget.top >= 0, "the long Run Results container is on screen");
  const scrollable = page.locator(`#${scrollTarget.id}`);
  await scrollable.focus();
  await page.keyboard.press("End");
  await page.waitForFunction(({contentId, value}) => {
    const content = document.getElementById(contentId);
    const panel = [...document.querySelectorAll('[role="tabpanel"]')].find(node => !node.hidden && node.getAttribute("aria-labelledby")?.includes("tests-tab"));
    const duration = [...(panel?.querySelectorAll("dd") ?? [])].find(node => /ms$/.test(node.textContent?.trim() ?? ""));
    if (!content || !panel || !duration) return false;
    const contentRect = content.getBoundingClientRect(), durationRect = duration.getBoundingClientRect();
    return content.scrollTop > 0 && panel.textContent?.includes(value) && durationRect.top >= contentRect.top && durationRect.bottom <= contentRect.bottom;
  }, {contentId: scrollTarget.id, value: longValue}, {timeout: 5_000});
}

function renderTaskOutputRecord(record) {
  const sourcePath = path.join(__dirname, "..", "src", "app", "_components", "tasks", "Browser TSX Components", "main", "TaskOutput.tsx");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cattasks-task-output-contract-"));
  const compiledPath = path.join(tempRoot, "TaskOutput.cjs");
  const cssLoader = Module._extensions[".css"];
  try {
    const compiled = typescript.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
      compilerOptions: {jsx: typescript.JsxEmit.ReactJSX, module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022},
      fileName: sourcePath,
    }).outputText;
    fs.writeFileSync(compiledPath, compiled);
    Module._extensions[".css"] = module => { module.exports = {__esModule: true, default: {}}; };
    const compiledModule = {exports: {}};
    new Function("exports", "require", "module", "__filename", "__dirname", compiled)(compiledModule.exports, Module.createRequire(sourcePath), compiledModule, compiledPath, path.dirname(sourcePath));
    const TaskOutput = compiledModule.exports.default;
    return ReactDOMServer.renderToStaticMarkup(React.createElement(TaskOutput, {taskId: "render-record", record}));
  } finally {
    if (cssLoader) Module._extensions[".css"] = cssLoader;
    else delete Module._extensions[".css"];
    fs.rmSync(tempRoot, {recursive: true, force: true});
  }
}

test("TaskOutput rejects invalid test counts while retaining actual terminal messages", {concurrency: false}, () => {
  const valid = renderTaskOutputRecord({mode: "test", result: {requestId: "valid", status: "test-failed", message: "first failure", logs: [], passedCount: 1, totalTests: 2}});
  assert.match(valid, /Passed: 1\/2/, "valid finite first-failure counts render as passed/declared only");

  for (const [label, passedCount, totalTests] of [["NaN", Number.NaN, 2], ["fraction", 1.5, 2], ["zero total", 0, 0], ["negative", -1, 2], ["passed exceeds total", 3, 2]]) {
    const message = `fallback-${label}`;
    const rendered = renderTaskOutputRecord({mode: "test", result: {requestId: label, status: "runtime-error", message, logs: [], passedCount, totalTests}});
    assert.doesNotMatch(rendered, /Passed:/, `${label} counts cannot be rendered as a plausible test summary`);
    assert.match(rendered, new RegExp(message), `${label} retains the real terminal message as the fallback`);
  }

  const timeout = renderTaskOutputRecord({mode: "test", result: {requestId: "timeout", status: "timeout", message: "Execution timed out.", logs: []}});
  const cancelled = renderTaskOutputRecord({mode: "run", result: {requestId: "cancelled", status: "cancelled", message: "Run cancelled.", logs: []}});
  assert.match(timeout, /Execution timed out\./, "timeout is distinguishable from pass without executing uncontrolled code");
  assert.match(cancelled, /Run cancelled\./, "cancelled is distinguishable from pass without executing uncontrolled code");
});

test("TaskOutput presents only the selected latest runner record through accessible Tests and Console views", {timeout: 20_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 768, height: 900}});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], request: [], response: [], catalogRequests: []};
  try {
    page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
    page.on("pageerror", error => diagnostics.page.push(error.message));
    page.on("requestfailed", request => diagnostics.request.push(`${request.method()} ${request.url()}`));
    page.on("response", response => { if (response.status() >= 400) diagnostics.response.push(`${response.request().method()} ${response.status()} ${response.url()}`); });
    await context.route("**/task-catalog.v1.json", route => {
      diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
    });
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"})).status(), 200);
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});

    const testsTab = page.getByRole("tab", {name: "Tests", exact: true});
    const consoleTab = page.getByRole("tab", {name: "Console", exact: true});
    const output = page.getByRole("region", {name: "Output"});
    const testButton = page.getByRole("button", {name: "Test solution", exact: true});
    const runButton = page.getByRole("button", {name: "Run Code", exact: true});
    const argumentsField = page.getByLabel("Arguments JSON array", {exact: true});
    const consolePanel = page.getByRole("tabpanel", {name: "Console", exact: true});
    await Promise.all([testsTab.waitFor(), consoleTab.waitFor(), output.waitFor()]);
    assert.equal(await testsTab.getAttribute("aria-selected"), "true", "Tests is the deterministic initial Output view");
    const tabWiring = await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map(tab => {
      const panelId = tab.getAttribute("aria-controls");
      const panel = panelId ? document.getElementById(panelId) : null;
      return {panelId, panelExists: Boolean(panel), tabIndex: tab.getAttribute("tabindex")};
    }));
    assert.deepEqual(tabWiring, [
      {panelId: tabWiring[0].panelId, panelExists: true, tabIndex: "0"},
      {panelId: tabWiring[1].panelId, panelExists: true, tabIndex: "-1"},
    ], "each tab controls a persistent panel and only the active tab is in the tab sequence");
    await testsTab.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await consoleTab.evaluate(node => node === document.activeElement), true, "right arrow moves tab focus to Console");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await testsTab.evaluate(node => node === document.activeElement), true, "left arrow returns tab focus to Tests");

    await argumentsField.waitFor({state: "visible"});
    assert.equal(await argumentsField.inputValue(), '["first"]', "Arguments JSON initializes from the selected task's first canonical fixture");
    await replaceActiveDraft(page, "function echo(value) { return value; }", "function echo(value) { return value; }");
    await runButton.click();
    const knownResult = await assertNamedRunResult(page, {input: ["first"], actual: "first", expected: "first", knowsFixture: true});
    await exerciseRunDisclosure(page, knownResult);
    await consoleTab.click();
    await consolePanel.waitFor();
    assert.match(await consolePanel.innerText(), /Run completed\./, "Console retains the Run terminal status independently of Results");
    assert.doesNotMatch(await consolePanel.innerText(), /\bActual\b|\bFixture\b/, "Console does not duplicate Result-only actual or fixture fields");

    await argumentsField.fill('["custom"]');
    const outputDisclosure = output.getByRole("button", {name: /Output/});
    await outputDisclosure.click();
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "false", "the Output control can be collapsed before a new Run");
    await page.getByLabel("User JavaScript code").focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    const customResult = await assertNamedRunResult(page, {input: ["custom"], actual: "custom", knowsFixture: false});
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "true", "the next Run reopens Output after a prior collapse");
    assert.equal(await testsTab.getAttribute("aria-selected"), "true", "valid dashboard Run returns browsing focus to Results rather than Console");
    assert.match(await customResult.innerText(), /custom/, "Ctrl/Cmd+Enter shares the named Run route and applies the edited positional JSON array");

    await replaceActiveDraft(page, "function echo(value) { return value; }", "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }");
    await runButton.click();
    await page.waitForFunction(() => document.querySelector("button[aria-label='Run Code']")?.getAttribute("aria-busy") === "true", null, {timeout: 5_000});
    await output.getByRole("button", {name: /^Output Running/}).waitFor({state: "visible"});
    const outputContentId = await outputDisclosure.getAttribute("aria-controls");
    assert.ok(outputContentId, "Output disclosure retains its controlled content while Run is pending");
    await outputDisclosure.focus();
    await page.keyboard.press("Enter");
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "false", "keyboard Output control can collapse a pending safe Run");
    assert.equal(await outputDisclosure.evaluate(node => node === document.activeElement), true, "collapsing Output during a Run retains focus on its activating control");
    await page.waitForFunction(contentId => {
      const content = document.getElementById(contentId);
      return Boolean(content && [...document.querySelectorAll("[role='status'][aria-live='polite']")].some(status => !content.contains(status) && status.textContent?.trim() === "Run completed"));
    }, outputContentId, {timeout: 5_000});
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "false", "the persistent completion status does not force a keyboard-collapsed Output open");
    assert.equal(await outputDisclosure.evaluate(node => node === document.activeElement), true, "the persistent completion status leaves keyboard focus on the collapsed Output control");
    await replaceActiveDraft(page, "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }", "function echo(value) { return value; }");

    const longArgument = "x".repeat(1_800);
    await argumentsField.fill(JSON.stringify([longArgument]));
    await runButton.click();
    await assertNamedRunResult(page, {input: [longArgument], actual: longArgument, knowsFixture: false});
    await assertLongRunDetailsRemainReachable(page, longArgument);

    await argumentsField.fill("not json");
    await testButton.click();
    await page.getByText(/^Passed:\s*2\/2$/).waitFor();
    assert.equal(await argumentsField.inputValue(), "not json", "Test leaves editable Run arguments untouched and still uses the full canonical suite");
    assert.equal(await argumentsField.getAttribute("aria-describedby"), null, "Test does not validate or associate a Run-only arguments error");
    assert.equal(await page.locator("#task-run-arguments-error").count(), 0, "Test does not surface the editable Run-only arguments error");

    await runButton.click();
    const argumentError = page.locator("#task-run-arguments-error");
    await argumentError.waitFor({state: "visible"});
    assert.match(await argumentError.innerText(), /JSON|array/i, "invalid Run arguments expose an associated accessible inline error");
    assert.equal(await argumentsField.evaluate(node => node === document.activeElement), true, "invalid Run restores focus to Arguments JSON");
    assert.equal(await page.locator("iframe[sandbox]").count(), 0, "invalid Run creates no sandbox frame");
    await consoleTab.click();
    assert.doesNotMatch(await consolePanel.innerText(), /JSON|array/i, "invalid Run validation does not overwrite the prior truthful Console output");
    await testsTab.click();
    assert.match(await output.innerText(), /Passed:\s*2\/2/, "invalid Run cannot replace the prior truthful Test output");

    await argumentsField.fill('["first"]');
    await replaceActiveDraft(page, "function echo(value) { return value; }", "function echo(value) { console.log(value); return value; }");
    await testButton.click();
    await page.getByText(/^Passed:\s*2\/2$/).waitFor();
    assert.match((await output.innerText()), /2\s*\/\s*2/, "a completed test shows the validated passed and declared count");
    assert.doesNotMatch(await output.innerText(), /failed:\s*0/i, "a completed test does not invent a derived failure count");
    await page.setViewportSize({width: 768, height: 768});
    const completedTestLine = await firstTextLineFitsScrollViewport(page.getByRole("tabpanel", {name: "Tests", exact: true}).locator("pre"));
    assert.ok(
      completedTestLine && completedTestLine.lineTop >= completedTestLine.viewportTop && completedTestLine.lineBottom <= completedTestLine.viewportBottom,
      "the first completed Test output line fits the Tests scroll viewport at 768x768",
    );

    await consoleTab.click();
    await consolePanel.waitFor();
    assert.equal(await textOccurrences(consolePanel, "first"), 1, "the first captured test log appears exactly once in Console");
    assert.equal(await textOccurrences(consolePanel, "second"), 1, "the second captured test log appears exactly once in Console");

    await testsTab.click();
    await replaceActiveDraft(page, "function echo(value) { console.log(value); return value; }", "function echo(value) { return value === 'first' ? value : 'wrong'; }");
    await testButton.click();
    const firstFailure = page.getByRole("tabpanel", {name: "Tests", exact: true}).getByText("Test 2 failed.", {exact: true});
    await firstFailure.waitFor();
    assert.match(await output.innerText(), /Stopped at the first failing test/, "first failure has an explicit truthful stop status");
    assert.equal(await textOccurrences(output, "Passed: 1/2"), 1, "first-failure output renders the structured passed count exactly once");
    assert.doesNotMatch(await output.innerText(), /Test 2 failed\.\s*(?:\n|\s)*Passed:/, "failure text does not duplicate the structured passed count");
    assert.doesNotMatch(await output.innerText(), /2\s*\/\s*2/, "first-failure output cannot claim later tests passed");

    await replaceActiveDraft(page, "function echo(value) { return value === 'first' ? value : 'wrong'; }", "function echo(value) { console.log('trusted-run-log'); return 42; }");
    await runButton.click();
    await assertNamedRunResult(page, {input: ["first"], actual: 42, expected: "first", knowsFixture: true});
    await consoleTab.click();
    await page.waitForFunction(() => [...document.querySelectorAll('[role="tabpanel"] pre')].some(node => node.textContent?.includes("trusted-run-log")));
    assert.equal(await textOccurrences(consolePanel, "trusted-run-log"), 1, "Run log is captured once in Console");
    assert.match(await consolePanel.innerText(), /\bRun completed\b/, "Console retains the Run terminal status");
    assert.doesNotMatch(await consolePanel.innerText(), /\bActual\b|\bFixture\b|42/, "Console does not duplicate Result-only actual data");

    await replaceActiveDraft(page, "function echo(value) { console.log('trusted-run-log'); return 42; }", "function echo() { throw new Error('trusted-runtime-error'); }");
    await runButton.click({timeout: 10_000});
    await consoleTab.click();
    const visibleConsole = page.getByRole("tabpanel", {name: "Console", exact: true});
    await visibleConsole.getByText(/Runtime error: trusted-runtime-error/).waitFor({timeout: 10_000});
    assert.match(await visibleConsole.innerText(), /Runtime error/, "runtime error has an explicit status distinct from failed tests");
    assert.match(await output.innerText(), /Runtime error: trusted-runtime-error/, "runtime error is distinguished from a failed test");

    await selectTaskFromCatalogue(page, "Output B");
    assert.doesNotMatch(await output.innerText(), /trusted-runtime-error|trusted-run-log|1\s*\/\s*2/, "selecting another task cannot show a stale prior task result");

    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "trusted fixture uses one routed catalog request and has no diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("Two Sum preserves the 1012px industrial workbench geometry and idle Output tabs", {timeout: 30_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1488, height: 1000}});
  const page = await context.newPage();
  const diagnostics = {console: [], page: [], request: [], response: []};
  const closeTo = (actual, expected, tolerance, label) => assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}±${tolerance}px, received ${actual}px`,
  );
  const waitForSettledWorkspaceFit = async expectedWidth => {
    await page.waitForFunction(expectedWidth => {
      const node = document.querySelector("[data-cattasks-workspace]");
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return Math.abs(rect.width - expectedWidth) <= 1 && node.scrollWidth === node.clientWidth;
    }, expectedWidth, {polling: "raf", timeout: 5_000});
    const geometry = await page.evaluate(async expectedWidth => {
      await new Promise(resolve => {
        let paints = 0;
        const afterPaint = () => {
          paints += 1;
          if (paints === 3) resolve();
          else requestAnimationFrame(afterPaint);
        };
        requestAnimationFrame(afterPaint);
      });
      const node = document.querySelector("[data-cattasks-workspace]");
      if (!node) throw new Error("CatTasks workspace is missing after resize");
      const rect = node.getBoundingClientRect();
      return {width: rect.width, spill: node.scrollWidth - node.clientWidth, expectedWidth};
    }, expectedWidth);
    closeTo(geometry.width, expectedWidth, 1, `settled workspace width at ${expectedWidth}px`);
    assert.equal(geometry.spill, 0, `settled workspace has no horizontal spill at ${expectedWidth}px`);
    return geometry;
  };
  try {
    page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
    page.on("pageerror", error => diagnostics.page.push(error.message));
    page.on("requestfailed", request => diagnostics.request.push(`${request.method()} ${request.url()}`));
    page.on("response", response => { if (response.status() >= 400) diagnostics.response.push(`${response.request().method()} ${response.status()} ${response.url()}`); });
    assert.equal((await page.goto(baseUrl, {waitUntil: "domcontentloaded"})).status(), 200, "the real CatTasks task route is reachable");
    await page.getByLabel("User JavaScript code").waitFor({state: "visible"});

    const appearance = page.getByRole("button", {name: /Choose theme/});
    await appearance.click();
    await page.getByRole("button", {name: "Tzeentch", exact: true}).click();
    await appearance.waitFor({state: "visible"});
    assert.match(await appearance.getAttribute("aria-label"), /current: Tzeentch/i, "the disposable session uses Tzeentch before measuring Industrial");
    await appearance.click();
    const motion = page.getByRole("button", {name: "Motion", exact: true});
    if (await motion.getAttribute("aria-pressed") === "true") await motion.click();
    assert.equal(await motion.getAttribute("aria-pressed"), "false", "Motion is off in the disposable comparison session");
    await appearance.click();

    await selectTaskFromCatalogue(page, "Two Sum");
    const workspace = page.locator("[data-cattasks-workspace]");
    await workspace.evaluate(node => {
      node.style.inlineSize = "1012px";
      node.style.maxInlineSize = "1012px";
    });
    await waitForSettledWorkspaceFit(1012);

    const taskPanel = page.getByLabel("Task panel", {exact: true});
    const userEditor = page.getByLabel("User JavaScript code", {exact: true});
    const outputDetails = page.getByLabel("Output details", {exact: true});
    await page.getByRole("button", {name: "All tasks", exact: true}).click();
    const catalogueHeading = page.getByRole("heading", {name: "All tasks", exact: true});
    await catalogueHeading.waitFor({state: "visible"});
    await catalogueHeading.scrollIntoViewIfNeeded();
    const catalogueViewport = await catalogueHeading.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth;
    });
    assert.equal(catalogueViewport, true, "All tasks is visibly open at the desktop 1012px workbench state");
    assert.equal(await taskPanel.isVisible(), false, "opening All tasks hides the task reader rather than leaving it rendered behind the catalogue");
    assert.equal(await userEditor.isVisible(), false, "opening All tasks hides the editor rather than leaving it rendered behind the catalogue");
    assert.equal(await outputDetails.isVisible(), false, "opening All tasks hides Output rather than leaving it rendered behind the catalogue");
    const backToTask = page.getByRole("button", {name: "Back to task", exact: true});
    await backToTask.click();
    await userEditor.waitFor({state: "visible"});
    await outputDetails.waitFor({state: "visible"});
    await waitForSettledWorkspaceFit(1012);

    const argumentsField = page.getByLabel("Arguments JSON array", {exact: true});
    const run = page.getByRole("button", {name: "Run Code", exact: true});
    const testSolution = page.getByRole("button", {name: "Test solution", exact: true});
    const restore = page.getByRole("button", {name: "Restore", exact: true});
    const save = page.getByRole("button", {name: "Save", exact: true});
    const testsTab = page.getByRole("tab", {name: "Tests", exact: true});
    const consoleTab = page.getByRole("tab", {name: "Console", exact: true});
    const output = page.getByRole("region", {name: "Output"});
    await Promise.all([argumentsField.waitFor(), run.waitFor(), testSolution.waitFor(), restore.waitFor(), save.waitFor(), testsTab.waitFor(), consoleTab.waitFor(), output.waitFor()]);

    const dimensions = await Promise.all([argumentsField, run, testSolution, restore, save, testsTab, consoleTab].map(locator => locator.evaluate(node => {
      const {width, height} = node.getBoundingClientRect();
      return {width, height};
    })));
    const [argumentsRect, runRect, testRect, restoreRect, saveRect, testsRect, consoleRect] = dimensions;
    closeTo(argumentsRect.width, 285.08, 2, "Arguments width at 1012px workspace");
    closeTo(argumentsRect.height, 44, 1, "Arguments height at 1012px workspace");
    closeTo(runRect.width, 156.92, 2, "Run width at 1012px workspace");
    closeTo(testRect.width, 156.94, 2, "Test width at 1012px workspace");
    closeTo(runRect.height, 44, 1, "Run height at 1012px workspace");
    closeTo(testRect.height, 44, 1, "Test height at 1012px workspace");
    closeTo(restoreRect.width, 92.38, 2, "Restore width at 1012px workspace");
    closeTo(saveRect.width, 74.59, 2, "Save width at 1012px workspace");
    closeTo(restoreRect.height, 37.69, 1, "Restore height at 1012px workspace");
    closeTo(saveRect.height, 37.69, 1, "Save height at 1012px workspace");
    closeTo(testsRect.width, 58.94, 2, "Tests tab width at 1012px workspace");
    closeTo(consoleRect.width, 78.72, 2, "Console tab width at 1012px workspace");
    closeTo(testsRect.height, 41, 1, "Tests tab height at 1012px workspace");
    closeTo(consoleRect.height, 41, 1, "Console tab height at 1012px workspace");

    const taskDescription = page.getByText(/Given number array numbers and number target, return indexes of the first discovered pair/, {exact: false}).first();
    const solution = page.locator("section[aria-labelledby='taskSolutionHeading']");
    await Promise.all([taskDescription.waitFor(), solution.waitFor()]);
    const columnGeometry = await page.evaluate(() => {
      const description = [...document.querySelectorAll("pre")].find(node => node.textContent?.includes("Given number array numbers"));
      const solution = document.querySelector("section[aria-labelledby='taskSolutionHeading']");
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!description || !solution || !workspace) throw new Error("Two Sum reader, editor, or workspace is missing");
      const solutionAncestors = new Set();
      for (let node = solution; node; node = node.parentElement) solutionAncestors.add(node);
      let main = description;
      while (main && !solutionAncestors.has(main)) main = main.parentElement;
      if (!main) throw new Error("Two Sum reader and editor do not share a workbench ancestor");
      const directChild = (node, ancestor) => {
        let current = node;
        while (current.parentElement && current.parentElement !== ancestor) current = current.parentElement;
        return current;
      };
      const reader = directChild(description, main);
      const editor = directChild(solution, main);
      const readerRect = reader.getBoundingClientRect();
      const editorRect = editor.getBoundingClientRect();
      const mainRect = main.getBoundingClientRect();
      const workspaceRect = workspace.getBoundingClientRect();
      const left = readerRect.left <= editorRect.left ? readerRect : editorRect;
      const right = readerRect.left <= editorRect.left ? editorRect : readerRect;
      return {
        readerWidth: left.width,
        editorWidth: right.width,
        gap: right.left - left.right,
        horizontalInset: left.left - workspaceRect.left,
        rightInset: workspaceRect.right - right.right,
        spill: workspace.scrollWidth - workspace.clientWidth,
      };
    });
    closeTo(columnGeometry.readerWidth, 312.89, 3, "reader column width at 1012px workspace");
    closeTo(columnGeometry.editorWidth, 650.94, 3, "editor column width at 1012px workspace");
    closeTo(columnGeometry.gap, 14, 2, "reader/editor column gap at 1012px workspace");
    closeTo(columnGeometry.horizontalInset, 17, 2, "workbench horizontal inset at 1012px workspace");
    closeTo(columnGeometry.rightInset, 17, 2, "workbench trailing inset at 1012px workspace");
    assert.equal(columnGeometry.spill, 0, "the 1012px workbench has no horizontal spill");

    const taskMetadata = taskDescription.locator("xpath=..");
    const easy = taskMetadata.getByText("Easy", {exact: true});
    const arrays = taskMetadata.getByText("Arrays", {exact: true});
    await Promise.all([easy.waitFor(), arrays.waitFor()]);
    const metadata = await Promise.all([easy, arrays, taskDescription].map(locator => locator.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return {top: rect.top, left: rect.left, width: rect.width, height: rect.height};
    })));
    assert.ok(metadata[0].top < metadata[2].top && metadata[1].top < metadata[2].top, "real Two Sum metadata sits above its description");

    const idleMessage = page.getByText(/^Ready when you are\.?$/, {exact: false});
    await idleMessage.waitFor({state: "visible"});
    const flask = await idleMessage.evaluate(node => {
      const output = node.closest("section[aria-labelledby='taskOutputHeading']");
      let current = node.parentElement;
      while (current && output?.contains(current)) {
        const messageRect = node.getBoundingClientRect();
        const icon = [...current.querySelectorAll("svg")].find(candidate => {
          const rect = candidate.getBoundingClientRect();
          const style = getComputedStyle(candidate);
          return rect.width > 0 && rect.height > 0 && rect.right <= messageRect.left + 1 && style.visibility !== "hidden" && style.display !== "none";
        });
        if (icon) {
          const style = getComputedStyle(icon);
          return {found: true, width: icon.getBoundingClientRect().width, height: icon.getBoundingClientRect().height, stroke: style.stroke, fill: style.fill};
        }
        current = current.parentElement;
      }
      return {found: false};
    });
    assert.equal(flask.found, true, "the idle Output message has a visible outlined flask to its left");
    assert.ok(flask.width > 0 && flask.height > 0, "the idle Output flask occupies visible space");

    const outputPaint = await output.evaluate(node => {
      const header = node.querySelector("header");
      if (!header) throw new Error("Output header is missing");
      const panel = getComputedStyle(node);
      const strip = getComputedStyle(header);
      return {
        panelColor: panel.backgroundColor,
        panelBorder: panel.borderTopColor,
        panelBorderWidth: panel.borderTopWidth,
        headerColor: strip.backgroundColor,
        headerImage: strip.backgroundImage,
      };
    });
    assert.match(outputPaint.panelColor, /^rgb\((?:[0-5]?\d|[6-9]\d),\s*(?:[0-5]?\d|[6-9]\d),\s*(?:[0-5]?\d|[6-9]\d)\)$/, "Output panel remains dark");
    assert.notEqual(outputPaint.panelBorderWidth, "0px", "Output panel retains a thin visible frame");
    assert.notEqual(outputPaint.panelBorder, "rgba(0, 0, 0, 0)", "Output panel frame has visible gold-toned paint");
    assert.notEqual(outputPaint.headerImage, "none", "Output header retains a dark textured strip");
    assert.match(outputPaint.headerColor, /^rgb\((?:[0-5]?\d|[6-9]\d),\s*(?:[0-5]?\d|[6-9]\d),\s*(?:[0-5]?\d|[6-9]\d)\)$/, "Output header texture sits on a dark base");

    const tabPaint = async tab => tab.evaluate(node => {
      const read = target => {
        const style = getComputedStyle(node, target);
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderBottomColor: style.borderBottomColor,
          borderBottomWidth: Number.parseFloat(style.borderBottomWidth),
          height: Number.parseFloat(style.height),
          content: style.content,
        };
      };
      return {self: read(null), before: read("::before"), after: read("::after")};
    });
    const hasGoldTracker = paint => Object.values(paint).some(style => (
      style.borderBottomColor === "rgb(198, 166, 107)" && style.borderBottomWidth >= 2
    ) || (
      style.backgroundColor === "rgb(198, 166, 107)" && style.height >= 2 && style.content !== "none"
    ));
    const assertTabState = async (active, inactive, label) => {
      assert.equal(await active.getAttribute("aria-selected"), "true", `${label}: active tab exposes selected state`);
      assert.equal(await inactive.getAttribute("aria-selected"), "false", `${label}: inactive tab exposes unselected state`);
      const [activePaint, inactivePaint] = await Promise.all([tabPaint(active), tabPaint(inactive)]);
      assert.equal(activePaint.self.color, "rgb(238, 232, 215)", `${label}: active tab text uses the required light color`);
      assert.equal(inactivePaint.self.color, "rgb(158, 175, 186)", `${label}: inactive tab text uses the required muted color`);
      assert.equal(hasGoldTracker(activePaint), true, `${label}: active tab paints a visible 2px gold tracker`);
      assert.equal(hasGoldTracker(inactivePaint), false, `${label}: inactive tab has no active gold tracker`);
    };
    await assertTabState(testsTab, consoleTab, "initial Tests");
    await consoleTab.click();
    await consoleTab.focus();
    assert.equal(await consoleTab.evaluate(node => node === document.activeElement), true, "Console remains keyboard focusable after selection");
    await assertTabState(consoleTab, testsTab, "Console selection");
    await testsTab.click();
    await testsTab.focus();
    assert.equal(await testsTab.evaluate(node => node === document.activeElement), true, "Tests remains keyboard focusable after returning from Console");
    await assertTabState(testsTab, consoleTab, "Tests return selection");

    const readActionRow = async width => {
      await workspace.evaluate((node, width) => {
        node.style.inlineSize = `${width}px`;
        node.style.maxInlineSize = `${width}px`;
      }, width);
      await waitForSettledWorkspaceFit(width);
      return Promise.all([argumentsField, run, testSolution].map(locator => locator.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return {width: rect.width, height: rect.height, top: rect.top};
      })));
    };
    const boundary1100 = await readActionRow(1100);
    closeTo(boundary1100[0].width, 313, 2, "Arguments width at the 1100px boundary");
    closeTo(boundary1100[1].width, 172.6, 2, "Run width at the 1100px boundary");
    closeTo(boundary1100[2].width, 172.6, 2, "Test width at the 1100px boundary");
    closeTo(boundary1100[0].top, boundary1100[1].top, 1, "Arguments and Run share a row at the 1100px boundary");
    closeTo(boundary1100[1].top, boundary1100[2].top, 1, "Run and Test share a row at the 1100px boundary");
    const boundary1100Point5 = await readActionRow(1100.5);
    for (const [index, label] of [[0, "Arguments"], [1, "Run"], [2, "Test"]]) {
      closeTo(boundary1100Point5[index].width, boundary1100[index].width, 2, `${label} has no abrupt width reset at 1100.5px`);
      closeTo(boundary1100Point5[index].height, boundary1100[index].height, 1, `${label} retains its height at 1100.5px`);
    }
    closeTo(boundary1100Point5[0].top, boundary1100Point5[1].top, 1, "Arguments and Run share a row at 1100.5px");
    closeTo(boundary1100Point5[1].top, boundary1100Point5[2].top, 1, "Run and Test share a row at 1100.5px");
    closeTo(boundary1100Point5[1].width, boundary1100Point5[2].width, 1, "Run and Test remain equal-width at 1100.5px");

    for (const width of [1000, 1024]) {
      await workspace.evaluate((node, width) => {
        node.style.inlineSize = `${width}px`;
        node.style.maxInlineSize = `${width}px`;
      }, width);
      const neighbor = await waitForSettledWorkspaceFit(width);
      const actionTop = await Promise.all([argumentsField, run, testSolution].map(locator => locator.evaluate(node => node.getBoundingClientRect().top)));
      closeTo(actionTop[0], actionTop[1], 1, `Arguments and Run share a row at ${width}px neighbor sample`);
      closeTo(actionTop[1], actionTop[2], 1, `Run and Test share a row at ${width}px neighbor sample`);
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: []}, "the real Two Sum visual path has no browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});
