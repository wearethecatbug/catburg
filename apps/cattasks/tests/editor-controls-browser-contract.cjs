const assert = require("node:assert/strict");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:43850";
const testLabel = "Test solution";
const runLabel = "Run Code";
const catalog = {version: 1, tasks: [{
  id: "editor-fixture",
  title: "Editor fixture",
  description: "An inert catalog task for editor presentation checks.",
  entryPoint: "echo",
  starterCode: "function echo(value) { return value; }",
  solution: "function echo(value) { return value; }",
  tests: [{args: ["fixture"], expected: "fixture"}],
}, {
  id: "editor-second-fixture",
  title: "Second editor fixture",
  description: "A second inert task used only to prove current Monaco context.",
  entryPoint: "echo",
  starterCode: "function echo(value) { return value + '!'; }",
  solution: "function echo(value) { return value + '!'; }",
  tests: [{args: ["fixture"], expected: "fixture!"}],
}]};

function contrastRatio(foreground, background) {
  const rgb = value => (value.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 3).map(Number);
  const luminance = channels => {
    const linear = channels.map(channel => {
      const normalized = channel / 255;
      return normalized <= .04045 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4;
    });
    return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2];
  };
  const [lighter, darker] = [luminance(rgb(foreground)), luminance(rgb(background))].sort((a, b) => b - a);
  return (lighter + .05) / (darker + .05);
}

function assertPaintedRunContrast(face, label) {
  const colors = face.backgroundImage.match(/rgba?\([^)]*\)/g) ?? [];
  assert.ok(colors.length >= 2, `${label} exposes an opaque gradient face in the effective paint layer`);
  assert.ok(colors.every(color => !/rgba\([^,]+,[^,]+,[^,]+,\s*(?:0(?:\.\d+)?|\.\d+)\s*\)/.test(color)), `${label} does not substitute a transparent face for its rendered background`);
  if (face.transparentTexture) {
    assert.notEqual(face.transparentTexture.backgroundImage, "none", `${label} retains a separate decorative texture layer`);
    assert.ok(Number.parseFloat(face.transparentTexture.opacity) < 1, `${label} texture remains translucent and is not treated as the face itself`);
  }
  assert.ok(colors.every(color => contrastRatio(face.color, color) >= 4.5), `${label} foreground meets the normal-text 4.5:1 contrast minimum against every opaque stop of its painted face`);
}

async function paintedRunFace(runButton) {
  return runButton.evaluate(node => {
    const button = getComputedStyle(node);
    const before = getComputedStyle(node, "::before");
    const after = getComputedStyle(node, "::after");
    const topmostOpaqueFace = [after, before].find(style => style.backgroundImage !== "none" && style.opacity === "1" && style.mixBlendMode === "normal");
    const face = topmostOpaqueFace ?? button;
    return {
      color: button.color,
      backgroundImage: face.backgroundImage,
      // The ordinary themes retain this translucent texture above the opaque
      // button gradient. It is recorded rather than treated as a black fill.
      transparentTexture: topmostOpaqueFace ? null : {backgroundImage: before.backgroundImage, opacity: before.opacity, mixBlendMode: before.mixBlendMode},
    };
  });
}

test("CatTasks painted Run contrast oracle rejects an insufficient opaque face", () => {
  assert.throws(
    () => assertPaintedRunContrast({color: "rgb(255, 255, 255)", backgroundImage: "linear-gradient(rgb(255, 255, 255), rgb(250, 250, 250))", transparentTexture: null}, "negative control"),
    /4\.5:1/,
    "the painted-face oracle rejects a plausible low-contrast regression",
  );
});

function diagnosticsFor(page) {
  const diagnostics = {console: [], page: [], request: [], response: [], catalogRequests: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("requestfailed", request => diagnostics.request.push(`${request.method()} ${request.url()}`));
  page.on("response", response => {
    if (response.status() >= 400) diagnostics.response.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
  return diagnostics;
}

async function prepare(page) {
  const diagnostics = diagnosticsFor(page);
  await page.route("**/task-catalog.v1.json", route => {
    diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
    return route.fulfill({contentType: "application/json", body: JSON.stringify(catalog)});
  });
  const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  assert.equal(response?.status(), 200, "the isolated dashboard route responds successfully");
  await page.getByRole("button", {name: testLabel, exact: true}).waitFor();
  await page.getByRole("button", {name: runLabel, exact: true}).waitFor();
  await page.getByLabel("User JavaScript code").waitFor();
  return diagnostics;
}

async function visibleCursor(page, text) {
  const cursor = page.getByText(text, {exact: true}).filter({visible: true});
  await cursor.waitFor({state: "visible"});
  assert.equal(await cursor.count(), 1, `one visible cursor context reports ${text}`);
  return cursor;
}

async function measuredControls(page) {
  return page.evaluate(() => {
    const heading = document.getElementById("taskSolutionHeading");
    const editorContext = heading?.parentElement?.querySelector("[role='group'][aria-label='Editor context']");
    const language = [...(editorContext?.querySelectorAll("span") ?? [])].find(node => node.textContent?.trim() === "JavaScript");
    const output = document.getElementById("taskOutputHeading");
    const test = document.querySelector("button[aria-label='Test solution']");
    const run = document.querySelector("button[aria-label='Run Code']");
    if (!heading || !language || !output || !test || !run) throw new Error("editor controls unavailable");
    const read = node => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {width: rect.width, height: rect.height, fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color, backgroundColor: style.backgroundColor, backgroundImage: style.backgroundImage, border: style.border, boxShadow: style.boxShadow};
    };
    const decoration = (node, pseudo) => {
      const style = getComputedStyle(node, pseudo);
      return {
        content: style.content,
        width: style.width,
        height: style.height,
        color: style.color,
        backgroundColor: style.backgroundColor,
        borderLeftColor: style.borderLeftColor,
        borderLeftWidth: style.borderLeftWidth,
        borderTopWidth: style.borderTopWidth,
        borderBottomWidth: style.borderBottomWidth,
        clipPath: style.clipPath,
        display: style.display,
      };
    };
    const hiddenDecoration = node => [...node.querySelectorAll("[aria-hidden='true']")].flatMap(child => {
      const rect = child.getBoundingClientRect();
      const style = getComputedStyle(child);
      const own = {text: child.textContent ?? "", width: `${rect.width}px`, height: `${rect.height}px`, color: style.color, backgroundColor: style.backgroundColor, borderLeftColor: style.borderLeftColor, borderLeftWidth: style.borderLeftWidth, borderTopWidth: style.borderTopWidth, borderBottomWidth: style.borderBottomWidth, clipPath: style.clipPath};
      return [own, decoration(child, "::before"), decoration(child, "::after")];
    });
    const solutionCard = heading.closest("section");
    const headingGroup = heading.parentElement;
    const header = heading.closest("header");
    if (!solutionCard || !headingGroup || !header) throw new Error("solution card or semantic header unavailable");
    const rect = node => { const value = node.getBoundingClientRect(); return {left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height}; };
    return {
      heading: read(heading), language: read(language), output: read(output), test: read(test), run: read(run),
      solutionCard: rect(solutionCard), header: rect(header), headingGroup: rect(headingGroup), languageBox: rect(language), headingBox: rect(heading),
      buttonPadding: {test: getComputedStyle(test).padding, run: getComputedStyle(run).padding},
      materials: [test, run].map(node => {
        const materialOwner = node.closest("[data-material]") ?? node.parentElement?.closest("[data-material]");
        return materialOwner?.getAttribute("data-material") ?? null;
      }),
      textureLayers: [test, run].map(node => {
        const style = getComputedStyle(node, "::before");
        return {backgroundImage: style.backgroundImage, opacity: style.opacity, pointerEvents: style.pointerEvents};
      }),
      labels: [test, run].map(node => [...node.children].filter(child => child.getAttribute("aria-hidden") !== "true").map(child => child.textContent?.trim() ?? "")),
      icons: [test, run].map(node => [...node.querySelectorAll("[aria-hidden='true']")].map(child => ({tagName: child.tagName, text: child.textContent?.trim() ?? ""}))),
      headingMarkers: [decoration(heading, "::before"), decoration(heading, "::after"), ...hiddenDecoration(heading)],
      triangles: [decoration(run, "::before"), decoration(run, "::after"), ...hiddenDecoration(run)],
    };
  });
}

async function replaceEditor(page, code) {
  const actual = await page.evaluate(expected => {
    const model = window.monaco?.editor.getModels().find(candidate => candidate.uri.path === "/solution-editor-fixture.js");
    if (!model) throw new Error("editor fixture model is unavailable");
    model.setValue(expected);
    return model.getValue();
  }, code);
  assert.equal(actual, code, "the editor fixture must contain the exact submitted inert program");
}

async function readTerminalOutput(page, expected) {
  const output = page.getByRole("tabpanel").locator("pre[aria-live='polite']");
  await page.waitForFunction(
    ({source, flags}) => {
      const node = document.querySelector("[role='tabpanel']:not([hidden]) pre[aria-live='polite']");
      return Boolean(node && new RegExp(source, flags).test(node.textContent?.trim() ?? ""));
    },
    {source: expected.source, flags: expected.flags},
    {timeout: 5_000},
  );
  return (await output.textContent()).trim();
}

async function readRunDetail(panel, label) {
  return panel.locator("dt").evaluateAll((terms, expectedLabel) => {
    const term = terms.find(node => node.textContent?.trim() === expectedLabel);
    const definition = term?.nextElementSibling;
    if (!term || definition?.tagName !== "DD") throw new Error(`missing ${expectedLabel} detail row`);
    return definition.textContent?.trim() ?? "";
  }, label);
}

async function assertNamedRunResult(page, actual) {
  const results = page.getByRole("tabpanel", {name: "Tests", exact: true});
  await results.getByText("Run completed", {exact: true}).waitFor({state: "visible"});
  assert.equal(await readRunDetail(results, "Actual"), JSON.stringify(actual), "Run Results serialize the entry-point value in the Actual detail row");
}

async function assertDesktopButtonGeometry(page, width, expectedWidth, expectedHeight) {
  await page.setViewportSize({width, height: 900});
  const geometry = await page.evaluate(() => [...document.querySelectorAll("button[aria-label='Test solution'], button[aria-label='Run Code']")].map(node => {
    const rect = node.getBoundingClientRect();
    return {width: rect.width, height: rect.height, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
  }));
  assert.equal(geometry.length, 2, `both editor actions render at ${width}px`);
  for (const action of geometry) {
    assert.equal(action.width, expectedWidth, `editor action is ${expectedWidth}px wide at ${width}px`);
    assert.equal(action.height, expectedHeight, `editor action is ${expectedHeight}px tall at ${width}px`);
    assert.ok(action.left >= 0 && action.right <= width, `editor action fits horizontally at ${width}px`);
  }
  assert.equal(geometry[0].top, geometry[1].top, `editor actions stay on one row at ${width}px`);
  assert.ok(geometry[0].right <= geometry[1].left || geometry[1].right <= geometry[0].left, `editor actions stay disjoint at ${width}px`);
}

async function measuredTestFace(testButton) {
  return testButton.evaluate(node => {
    const style = getComputedStyle(node);
    return {
      hovered: node.matches(":hover"),
      borderColor: style.borderColor,
      color: style.color,
      backgroundImage: style.backgroundImage,
    };
  });
}

async function pendingVisualState(button) {
  return button.locator("[aria-hidden='true']").evaluate(icon => {
    const svg = icon.querySelector("svg");
    if (!svg) throw new Error("pending action icon SVG is unavailable");
    const ring = getComputedStyle(icon, "::after");
    return {
      svgOpacity: getComputedStyle(svg).opacity,
      ringContent: ring.content,
      ringOpacity: ring.opacity,
      ringBorderTopWidth: ring.borderTopWidth,
      ringBorderTopColor: ring.borderTopColor,
      ringTransform: ring.transform,
      animationName: ring.animationName,
      animations: icon.getAnimations({subtree: true}).map(animation => {
        const effect = animation.effect;
        return {
          playState: animation.playState,
          pseudoElement: effect?.pseudoElement ?? null,
          targetIsIcon: effect?.target === icon,
          transforms: effect?.getKeyframes().map(keyframe => keyframe.transform ?? "none") ?? [],
        };
      }),
    };
  });
}

function assertRotatingLoadingPseudo(animations, label) {
  const rings = animations.filter(animation => animation.pseudoElement === "::after" && animation.targetIsIcon);
  assert.equal(rings.length, 1, `${label} has exactly one icon ::after animation effect`);
  const [ring] = rings;
  assert.equal(ring.playState, "running", `${label} icon ::after effect is actively running`);
  assert.deepEqual(ring.transforms, ["none", "rotate(360deg)"], `${label} icon ::after effect rotates from none through one full turn`);
}

async function waitForBusyState(page, label, expected) {
  await page.waitForFunction(
    ({label, expected}) => (document.querySelector(`button[aria-label='${label}']`)?.getAttribute("aria-busy") === "true") === expected,
    {label, expected},
    {timeout: 5_000},
  );
}

async function assertLoadingVisual(button, {visible, motion, label}) {
  const visual = await pendingVisualState(button);
  assert.equal(visual.ringContent, '""', `${label} keeps the loading-ring pseudo-element available`);
  assert.equal(visual.ringBorderTopWidth, "2px", `${label} loading ring keeps its visible border`);
  assert.notEqual(visual.ringBorderTopColor, "rgba(0, 0, 0, 0)", `${label} loading ring border is not transparent`);
  assert.equal(visual.svgOpacity, visible ? "0" : "1", `${label} ${visible ? "hides" : "retains"} its icon at this loading phase`);
  assert.equal(visual.ringOpacity, visible ? "1" : "0", `${label} ${visible ? "shows" : "hides"} its loading ring at this loading phase`);
  if (visible) {
    if (motion) {
      assert.notEqual(visual.animationName, "none", `${label} exposes ordinary-motion loading feedback`);
      assertRotatingLoadingPseudo(visual.animations, label);
    } else {
      assert.equal(visual.animationName, "none", `${label} keeps a static loading ring when motion is reduced`);
      assert.equal(visual.ringTransform, "none", `${label} keeps the reduced-motion loading ring unrotated`);
      assert.equal(visual.animations.filter(animation => animation.pseudoElement === "::after" && animation.targetIsIcon).length, 0, `${label} has no rotating icon ::after effect when motion is reduced`);
    }
  }
}

async function exerciseDelayedAction(page, button, {key, label, motion}) {
  await button.focus();
  await page.keyboard.press(key);
  await waitForBusyState(page, label, true);
  assert.equal(await button.isDisabled(), true, `${label} is natively disabled immediately while pending`);
  assert.equal(await button.getAttribute("aria-busy"), "true", `${label} announces busy immediately while pending`);
  await assertLoadingVisual(button, {visible: false, motion, label: `${label} before the 200ms threshold`});
  await page.waitForTimeout(235);
  assert.equal(await button.getAttribute("aria-busy"), "true", `${label} remains pending after the visual delay`);
  await assertLoadingVisual(button, {visible: true, motion, label: `${label} after the 200ms threshold`});
  await waitForBusyState(page, label, false);
  assert.equal(await button.isDisabled(), false, `${label} restores native availability as soon as it completes`);
  await assertLoadingVisual(button, {visible: false, motion, label: `${label} after completion`});
}

async function traceFastPendingVisual(page, label) {
  return page.evaluate(label => new Promise(resolve => {
    const button = document.querySelector(`button[aria-label='${label}']`);
    const icon = button?.querySelector("[aria-hidden='true']");
    const svg = icon?.querySelector("svg");
    if (!button || !icon || !svg) throw new Error(`${label} loading visual is unavailable`);
    const samples = [];
    const capture = reason => {
      const ring = getComputedStyle(icon, "::after");
      samples.push({
        reason,
        busy: button.getAttribute("aria-busy"),
        disabled: button.disabled,
        svgOpacity: getComputedStyle(svg).opacity,
        ringOpacity: ring.opacity,
      });
    };
    capture("before-action");
    const observer = new MutationObserver(() => capture("attribute-change"));
    observer.observe(button, {attributes: true, attributeFilter: ["aria-busy", "disabled"]});
    const timer = window.setInterval(() => capture("sample"), 4);
    window.setTimeout(() => {
      window.clearInterval(timer);
      observer.disconnect();
      capture("after-window");
      resolve(samples);
    }, 280);
  }), label);
}

function assertFastTrace(samples, label) {
  const pendingSamples = samples.filter(sample => sample.busy === "true" || sample.disabled);
  assert.ok(pendingSamples.length > 0, `${label} trace observes its complete pending interval`);
  assert.ok(samples.every(sample => sample.svgOpacity === "1" && sample.ringOpacity === "0"), `${label} never flashes its loading ring during a fast completion`);
}

async function exerciseFastActions(page, testButton, runButton) {
  await replaceEditor(page, "function echo(value) { console.log('fast-run'); return value; }");
  const testTrace = traceFastPendingVisual(page, testLabel);
  await testButton.focus();
  await page.keyboard.press("Space");
  assert.match(await readTerminalOutput(page, /^All tests passed: 1\/1$/), /^All tests passed: 1\/1$/, "fast Test completes with its ordinary result");
  assertFastTrace(await testTrace, "fast Test");
  assert.equal(await testButton.getAttribute("aria-busy"), null, "fast Test no longer announces busy after its ordinary result");
  await assertLoadingVisual(testButton, {visible: false, motion: false, label: "fast Test after completion"});

  const runTrace = traceFastPendingVisual(page, runLabel);
  await runButton.focus();
  await page.keyboard.press("Enter");
  await assertNamedRunResult(page, "fixture");
  const consoleTab = page.getByRole("tab", {name: "Console", exact: true});
  await consoleTab.click();
  const consolePanel = page.getByRole("tabpanel", {name: "Console", exact: true});
  assert.match(await consolePanel.innerText(), /fast-run/, "fast Run keeps its log distinct in Console");
  assert.doesNotMatch(await consolePanel.innerText(), /\bActual\b|\bFixture\b/, "fast Run Console does not duplicate Result fields");
  assertFastTrace(await runTrace, "fast Run");
  assert.equal(await runButton.getAttribute("aria-busy"), null, "fast Run no longer announces busy after its ordinary result");
  await assertLoadingVisual(runButton, {visible: false, motion: false, label: "fast Run after completion"});
}

async function assertToolbarFits(page, width) {
  await page.setViewportSize({width, height: 900});
  await page.getByRole("button", {name: testLabel, exact: true}).scrollIntoViewIfNeeded();
  await page.getByRole("button", {name: runLabel, exact: true}).scrollIntoViewIfNeeded();
  const result = await page.evaluate(() => {
    const actionable = [...document.querySelectorAll("button:not([disabled])")];
    const controls = [
      document.querySelector("button[aria-label='Test solution']"),
      document.querySelector("button[aria-label='Run Code']"),
    ];
    const heading = document.getElementById("taskSolutionHeading");
    const editorContext = heading?.parentElement?.querySelector("[role='group'][aria-label='Editor context']");
    const language = [...(editorContext?.querySelectorAll("span") ?? [])].find(node => node.textContent?.trim() === "JavaScript");
    const headingGroup = heading?.parentElement;
    const header = heading?.closest("header");
    const marker = heading?.querySelector("[aria-hidden='true']");
    if (!heading || !language || !headingGroup || !header || controls.some(control => !control)) throw new Error("responsive editor header unavailable");
    const rect = node => {
      const value = node.getBoundingClientRect();
      return {left: value.left, right: value.right, top: value.top, bottom: value.bottom, width: value.width, height: value.height};
    };
    const docWidth = document.documentElement.scrollWidth;
    return {
      docWidth,
      bodyWidth: document.body.scrollWidth,
      viewport: window.innerWidth,
      controls: controls.map(control => {
        const rect = control.getBoundingClientRect();
        return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height, hit: control.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))};
      }),
      actionableOffscreen: actionable.some(control => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && (rect.left < 0 || rect.right > window.innerWidth);
      }),
      header: rect(header),
      headingGroup: rect(headingGroup),
      heading: rect(heading),
      markerAnchor: rect(marker || heading),
      language: rect(language),
      semanticHeaderMembership: header.contains(heading) && header.contains(language),
    };
  });
  assert.ok(result.docWidth <= result.viewport, `document has no horizontal overflow at ${width}px`);
  assert.ok(result.bodyWidth <= result.viewport, `body has no horizontal overflow at ${width}px`);
  assert.equal(result.actionableOffscreen, false, `no actionable control is offscreen at ${width}px`);
  for (const control of result.controls) {
    assert.ok(control.left >= 0 && control.right <= width, `editor control fits at ${width}px`);
    assert.equal(control.hit, true, `editor control remains hit-testable at ${width}px`);
  }
  if (width === 320) {
    const [test, run] = result.controls;
    assert.equal(test.width, run.width, "Test and Run keep equal outer widths at 320px");
    assert.equal(test.height, run.height, "Test and Run keep equal outer heights at 320px");
    assert.equal(test.top, run.top, "Test and Run stay in one compact row at 320px");
    assert.ok(test.right <= run.left || run.right <= test.left, "Test and Run stay disjoint at 320px");
    assert.ok(test.height >= 44, "compact controls retain a 44px minimum hit height");
  }
  if (width === 390) {
    const [test, run] = result.controls;
    assert.equal(test.width, run.width, "Test and Run keep equal flexible widths at 390px");
    assert.equal(test.top, run.top, "Test and Run stay in one compact row at 390px");
    assert.ok(test.right <= run.left || run.right <= test.left, "Test and Run stay disjoint at 390px");
    assert.ok(test.width >= 44 && run.width >= 44 && test.height >= 44 && run.height >= 44, "390px compact controls retain 44px minimum hit areas");
  }
  if ([1250, 1220, 1151, 600, 601].includes(width)) {
    const contains = (outer, inner) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
    const overlaps = (first, second) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
    assert.equal(result.semanticHeaderMembership, true, `heading and JavaScript remain in the semantic editor header at ${width}px`);
    for (const [label, box] of [["heading group", result.headingGroup], ["heading", result.heading], ["code marker anchor", result.markerAnchor], ["JavaScript", result.language]]) {
      assert.equal(contains(result.header, box), true, `${label} stays within the semantic editor header at ${width}px`);
      for (const [action, control] of [["Test", result.controls[0]], ["Run", result.controls[1]]]) {
        assert.equal(overlaps(box, control), false, `${label} does not overlap ${action} at ${width}px`);
      }
    }
  }
}

function hasCodeMarker(decoration) {
  return decoration.content?.includes("</>") || decoration.text?.includes("</>");
}

assert.equal(hasCodeMarker({content: '"</>"'}), true, "code-marker classifier accepts a generated marker");
assert.equal(hasCodeMarker({content: "none", text: ""}), false, "code-marker classifier rejects absent decoration");
assert.throws(() => assertRotatingLoadingPseudo([], "absent animation control"), /exactly one icon ::after/, "loading-motion oracle rejects an absent pseudo animation");
assert.throws(() => assertRotatingLoadingPseudo([{pseudoElement: "::after", targetIsIcon: false, playState: "running", transforms: ["none", "rotate(360deg)"]}], "wrong target control"), /::after/, "loading-motion oracle rejects an animation attached to a different target");
assert.throws(() => assertRotatingLoadingPseudo([{pseudoElement: "::after", targetIsIcon: true, playState: "finished", transforms: ["none", "rotate(360deg)"]}], "static animation control"), /actively running/, "loading-motion oracle rejects a static icon ring");

async function assertWorkbenchRails(page, width, {stacked}) {
  await page.setViewportSize({width, height: 1024});
  const layout = await page.evaluate(() => {
    const solution = document.getElementById("taskSolutionHeading")?.closest("section");
    const output = document.getElementById("taskOutputHeading")?.closest("section");
    const editorRail = solution?.parentElement;
    const main = editorRail?.parentElement;
    const readerRail = main && [...main.children].find(child => child !== editorRail);
    if (!solution || !output || !editorRail || !main || !readerRail) throw new Error("workbench rails unavailable");
    const rect = node => { const box = node.getBoundingClientRect(); return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}; };
    return {main: rect(main), reader: rect(readerRail), editor: rect(editorRail), solution: rect(solution), output: rect(output)};
  });
  const contains = (outer, inner) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
  const overlaps = (first, second) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;
  assert.equal(contains(layout.main, layout.reader), true, `reader rail remains contained at ${width}px`);
  assert.equal(contains(layout.main, layout.editor), true, `editor rail remains contained at ${width}px`);
  assert.equal(overlaps(layout.reader, layout.editor), false, `reader and editor rails do not overlap at ${width}px`);
  if (stacked) assert.ok(layout.editor.top >= layout.reader.bottom - 1, `Light workbench stacks the editor after the reader at ${width}px`);
  else assert.ok(layout.reader.right <= layout.editor.left + 1, `desktop reader and editor retain distinct horizontal rails at ${width}px`);
  assert.equal(contains(layout.editor, layout.solution), true, `solution stays in the editor rail at ${width}px`);
  assert.equal(contains(layout.editor, layout.output), true, `Output stays in the editor rail at ${width}px`);
  assert.ok(Math.abs(layout.solution.left - layout.output.left) <= 1 && Math.abs(layout.solution.right - layout.output.right) <= 1, `solution and Output share editor-rail edges at ${width}px`);
  assert.ok(layout.output.top >= layout.solution.bottom, `Output follows the solution without overlapping it at ${width}px`);
}

async function assertVisibleFocusAndReducedMotion(button, label) {
  await button.focus();
  const focus = await button.evaluate(node => {
    const style = getComputedStyle(node);
    return {active: document.activeElement === node, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, duration: style.transitionDuration};
  });
  assert.equal(focus.active, true, `${label} receives keyboard focus`);
  assert.notEqual(focus.outlineStyle, "none", `${label} has a visible focus style`);
  assert.ok(Number.parseFloat(focus.outlineWidth) > 0, `${label} focus style has positive width`);
  assert.ok(focus.duration.split(",").every(value => Number.parseFloat(value) === 0), `reduced-motion removes ${label} decoration motion`);
}

test("CatTasks renders accessible editor controls and Output across responsive widths without executing fixture code", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1536, height: 1024}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const runButton = page.getByRole("button", {name: runLabel, exact: true});
    const solutionHeading = page.getByRole("heading", {name: "Your solution", exact: true});
    const outputMessage = page.getByRole("tabpanel").locator("pre[aria-live='polite']");

    assert.equal(await testButton.isDisabled(), false, "valid inert catalog selection enables Test");
    assert.equal(await runButton.isDisabled(), false, "valid inert catalog selection enables Run");
    assert.equal(await solutionHeading.count(), 1, "solution accessible name excludes the code marker");
    assert.equal(await runButton.count(), 1, "Run accessible name excludes its decorative triangle");
    assert.equal(await outputMessage.textContent(), "Run code or tests to see output.", "Output keeps its initial live result message");
    const flask = testButton.locator("[aria-hidden='true'] svg");
    assert.equal(await flask.count(), 1, "Test contains one decorative inline FlaskConical SVG inside its separate icon element");
    assert.deepEqual(await flask.evaluate(node => ({
      paths: [...node.querySelectorAll("path")].map(path => path.getAttribute("d")),
    })), {
      paths: ["M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2", "M6.453 15h11.094", "M8.5 2h7"],
    }, "Test renders the official decorative FlaskConical path set before its visible label");

    const desktop = await measuredControls(page);
    assert.deepEqual([desktop.heading.fontSize, desktop.heading.fontWeight, desktop.heading.color], ["22px", "650", "rgb(35, 75, 54)"], "solution heading matches accepted desktop type and ink");
    assert.deepEqual([desktop.language.fontSize, desktop.language.fontWeight, desktop.language.color], ["14px", "400", "rgb(35, 75, 54)"], "language label matches accepted desktop type and ink");
    assert.equal(desktop.headingMarkers.some(hasCodeMarker), true, "solution heading draws a decorative code marker through CSS or aria-hidden decoration");
    assert.ok(desktop.headingMarkers.filter(hasCodeMarker).every(marker => marker.text === undefined || marker.text.includes("</>")), "code marker is either CSS-generated or contained by aria-hidden decoration");
    assert.equal((await testButton.innerText()).trim(), testLabel, "Test solution keeps a real visible text label after its decorative icon");
    assert.equal((await runButton.innerText()).trim(), "Run", "Run keeps a real visible text label after its decorative icon");
    assert.deepEqual(desktop.labels, [[testLabel], ["Run"]], "Test solution and Run labels remain ordinary interactive DOM content, not CSS-generated text while Run Code remains its accessible name");
    assert.deepEqual(desktop.icons.map(icons => icons.length), [1, 1], "each editor action has one separate aria-hidden decorative icon");
    assert.ok(desktop.icons.flat().every(icon => icon.tagName === "SPAN" || icon.tagName === "SVG"), "decorative editor icons remain DOM elements instead of button-image text");
    assert.deepEqual(desktop.materials, ["wood", "wood"], "the paired editor actions share the approved painted-wood material");
    assert.ok(desktop.textureLayers.every(layer => /painted-wood-grain\.png/.test(layer.backgroundImage)), "both actions load only the painted wood PNG through their texture pseudo-layer");
    assert.ok(desktop.textureLayers.every(layer => layer.pointerEvents === "none"), "texture pseudo-layers cannot intercept action clicks");
    assert.deepEqual(desktop.textureLayers.map(layer => Number.parseFloat(layer.opacity)), [0.69, 0.46], "Test and Run retain the approved moderate wood texture strengths");
    assert.match(desktop.test.backgroundImage, /rgb\(75, 116, 73\).*rgb\(53, 92, 56\)/, "Test retains the accepted green CSS face beneath wood texture");
    assert.match(desktop.run.backgroundImage, /rgb\(251, 246, 233\).*rgb\(236, 229, 208\)/, "Run retains the accepted cream CSS face beneath wood texture");
    assertPaintedRunContrast(await paintedRunFace(runButton), "desktop Run");
    assert.match(desktop.test.border, /solid/, "Test keeps its visible CSS border");
    assert.match(desktop.test.boxShadow, /rgba/, "Test keeps its soft CSS shadow");
    const outputDisclosure = page.getByRole("button", {name: /Output.*Check result/i});
    assert.equal(await outputDisclosure.count(), 1, "Output is exposed by one keyboard-operable disclosure");
    assert.ok(await outputDisclosure.getAttribute("aria-controls"), "Output disclosure identifies its controlled details region");
    assert.ok((await outputDisclosure.boundingBox()).height >= 46, "the actual Output disclosure meets its 46px minimum hit height");
    await outputDisclosure.focus();
    await page.keyboard.press("Space");
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "false", "Output disclosure responds to keyboard activation");
    await page.keyboard.press("Space");
    assert.equal(await outputDisclosure.getAttribute("aria-expanded"), "true", "Output disclosure restores its expanded state after keyboard activation");
    assert.deepEqual([desktop.output.fontSize, desktop.output.color], ["18px", "rgb(35, 75, 54)"], "Output title matches accepted type and ink");
    assert.ok(desktop.languageBox.left > desktop.headingBox.right, "JavaScript stays inline after Your solution on desktop");
    assert.ok(desktop.languageBox.top >= desktop.header.top && desktop.languageBox.bottom <= desktop.header.bottom, "JavaScript remains inside the desktop editor header");
    await assertWorkbenchRails(page, 1536, {stacked: false});
    await assertWorkbenchRails(page, 1151, {stacked: false});
    await assertWorkbenchRails(page, 1150, {stacked: true});
    await assertWorkbenchRails(page, 390, {stacked: true});

    await assertVisibleFocusAndReducedMotion(testButton, "Test");
    await assertVisibleFocusAndReducedMotion(runButton, "Run");

    await assertDesktopButtonGeometry(page, 1440, 124, 48);
    await assertDesktopButtonGeometry(page, 1268, 124, 48);
    for (const width of [1536, 1250, 1220, 1151, 780, 768, 601, 600, 390, 320, 768, 780, 1151, 1220, 1250, 1536]) await assertToolbarFits(page, width);
    assert.equal(await outputMessage.getAttribute("aria-live"), "polite", "Output retains its live result semantics after selection changes");
    assert.match(await outputMessage.evaluate(node => getComputedStyle(node).overflowY), /auto|scroll/, "Output retains vertical overflow handling");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "inert presentation checks finish without browser diagnostics and make one catalogue request");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps full Test solution and Run labels rendered, focusable, and contrast-safe in the approved theme envelope", {timeout: 120_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1600, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    async function selectTheme(name) {
      const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name, exact: true}).click();
      await page.locator(`[data-cattasks-theme='${name.toLowerCase()}']`).waitFor({state: "visible"});
    }
    async function selectGothic() {
      const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Gothic", exact: true}).click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Gothic", exact: true}).waitFor();
    }
    for (const theme of ["Light", "Dark", "Nurgle"]) {
      await selectTheme(theme);
      if (theme === "Nurgle") await selectGothic();
      for (const width of [320, 430, 834, 1600]) {
        await page.setViewportSize({width, height: 1000});
        const controls = [page.getByRole("button", {name: testLabel, exact: true}), page.getByRole("button", {name: runLabel, exact: true})];
        assertPaintedRunContrast(await paintedRunFace(controls[1]), `${theme} ${width}px Run`);
        for (const [name, control] of [[testLabel, controls[0]], [runLabel, controls[1]]]) {
          await control.focus();
          // Run is first in DOM order; Test solution is second. Move through
          // the adjacent real keyboard stop and back, rather than letting
          // pointer modality make programmatic focus look keyboard-visible.
          if (name === runLabel) {
            await page.keyboard.press("Tab");
            await page.keyboard.press("Shift+Tab");
          } else {
            await page.keyboard.press("Shift+Tab");
            await page.keyboard.press("Tab");
          }
          const measured = await control.evaluate(node => {
            const box = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {active: document.activeElement === node, focusVisible: node.matches(":focus-visible"), text: node.innerText.trim(), clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}, color: style.color, backgroundColor: style.backgroundColor, outline: style.outlineStyle};
          });
          assert.equal(measured.text, name === runLabel ? "Run" : name, `${theme} ${width}px ${name} renders its approved visible label`);
          assert.ok(measured.scrollWidth <= measured.clientWidth, `${theme} ${width}px ${name} label is not clipped`);
          assert.ok(measured.box.left >= 0 && measured.box.right <= width && measured.box.width >= 44 && measured.box.height >= 44, `${theme} ${width}px ${name} remains a fully visible 44px hit target`);
          assert.equal(measured.active, true, `${theme} ${width}px ${name} remains keyboard focusable`);
          assert.equal(measured.focusVisible, true, `${theme} ${width}px ${name} receives real keyboard-visible focus`);
          assert.notEqual(measured.outline, "none", `${theme} ${width}px ${name} retains a visible keyboard focus indication`);
        }
      }
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "theme-envelope presentation checks remain isolated to the inert catalogue");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks keeps Khorne Hide task inside its real reader-control owner at compact and desktop widths", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await trigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Khorne", exact: true}).click();
    await page.locator("[data-cattasks-theme='khorne']").waitFor({state: "visible"});
    for (const width of [430, 1440]) {
      await page.setViewportSize({width, height: 900});
      const hide = page.getByRole("button", {name: /Hide task/, exact: false});
      await hide.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      const measured = await hide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const owner = node.parentElement;
        const ownerBox = owner?.getBoundingClientRect();
        return {focused: document.activeElement === node, focusVisible: node.matches(":focus-visible"), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}, owner: ownerBox && {left: ownerBox.left, right: ownerBox.right, width: ownerBox.width}};
      });
      assert.ok(measured.owner, `Khorne ${width}px Hide task has a real control owner`);
      assert.ok(measured.box.width >= 44 && measured.box.height >= 44, `Khorne ${width}px Hide task retains a 44px hit target`);
      assert.ok(measured.box.left >= measured.owner.left - 1 && measured.box.right <= measured.owner.right + 1, `Khorne ${width}px Hide task stays inside its own rendered control owner`);
      assert.equal(measured.overflow, 0, `Khorne ${width}px Hide task does not create horizontal spill`);
      assert.equal(measured.focused, true, `Khorne ${width}px Hide task is reached through native keyboard traversal`);
      assert.equal(measured.focusVisible, true, `Khorne ${width}px Hide task exposes keyboard focus`);
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Khorne fit checks remain isolated to the inert catalogue");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks delays loading visuals for fast and slow Test and Run actions", {timeout: 35_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  try {
    const finiteSlowFixture = "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }";
    for (const [reducedMotion, motion] of [["no-preference", true], ["reduce", false]]) {
      const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion});
      const page = await context.newPage();
      try {
        const diagnostics = await prepare(page);
        const testButton = page.getByRole("button", {name: testLabel, exact: true});
        const runButton = page.getByRole("button", {name: runLabel, exact: true});

        await exerciseFastActions(page, testButton, runButton);

        await replaceEditor(page, finiteSlowFixture);
        const initialTestBox = await testButton.boundingBox();
        await exerciseDelayedAction(page, testButton, {key: "Space", label: testLabel, motion});
        assert.deepEqual(await testButton.boundingBox(), initialTestBox, `${reducedMotion} pending Test preserves its button geometry and label slot`);
        assert.equal((await testButton.innerText()).trim(), testLabel, `${reducedMotion} pending Test solution preserves its visible label`);

        await replaceEditor(page, finiteSlowFixture);
        await exerciseDelayedAction(page, runButton, {key: "Enter", label: runLabel, motion});
        assert.equal(await testButton.isDisabled(), false, `${reducedMotion} completed Run does not disable Test`);
        assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, `${reducedMotion} delayed-loading checks make one inert catalogue request without browser diagnostics`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("CatTasks keeps pending state with the newest Test or Run action", {timeout: 20_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const runButton = page.getByRole("button", {name: runLabel, exact: true});
    const finiteSlowFixture = "const until = performance.now() + 750; while (performance.now() < until) {} function echo(value) { return value; }";

    await replaceEditor(page, finiteSlowFixture);
    await testButton.focus();
    await page.keyboard.press("Space");
    await waitForBusyState(page, testLabel, true);
    assert.equal(await runButton.isDisabled(), false, "Run remains available to supersede a pending Test action");
    assert.equal(await runButton.getAttribute("aria-busy"), null, "the inactive Run action is not announced busy");

    await runButton.focus();
    await page.keyboard.press("Enter");
    await waitForBusyState(page, runLabel, true);
    await page.waitForTimeout(120);
    assert.equal(await testButton.getAttribute("aria-busy"), null, "the superseded Test action clears its own busy state");
    assert.equal(await testButton.isDisabled(), false, "the superseded Test action becomes available again");
    assert.equal(await runButton.isDisabled(), true, "the newer Run action is natively disabled while pending");
    assert.equal(await runButton.getAttribute("aria-busy"), "true", "a stale Test finalizer cannot clear newer Run busy state");

    await replaceEditor(page, "function echo(value) { console.log('fresh-after-edit'); return value; }");
    await waitForBusyState(page, runLabel, false);
    assert.equal(await runButton.isDisabled(), false, "editing cancels the active Run action and restores native availability");
    await assertLoadingVisual(runButton, {visible: false, motion: false, label: "Run after editing cancellation"});

    await runButton.focus();
    await page.keyboard.press("Enter");
    await assertNamedRunResult(page, "fixture");
    await page.getByRole("tab", {name: "Console", exact: true}).click();
    assert.match(await page.getByRole("tabpanel", {name: "Console", exact: true}).innerText(), /fresh-after-edit/, "keyboard Run retains the newest inert log in Console after pending cancellation");
    assert.equal(await runButton.getAttribute("aria-busy"), null, "completed Run no longer announces busy");
    assert.equal(await runButton.isDisabled(), false, "completed Run restores native availability");
    assert.equal(await testButton.isDisabled(), false, "completed Run does not disable Test");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "bounded newest-wins checks make one inert catalogue request without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks retains completed Test success and failure feedback while hovered", {timeout: 15_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    await page.mouse.move(0, 0);
    const idle = await measuredTestFace(testButton);

    await testButton.hover();
    await testButton.click();
    assert.match(await readTerminalOutput(page, /^All tests passed: 1\/1$/), /^All tests passed: 1\/1$/, "the inert default fixture completes Test successfully");
    const successHovered = await measuredTestFace(testButton);
    assert.equal(successHovered.hovered, true, "the pointer remains over Test after mouse activation");
    assert.equal(successHovered.borderColor, "rgb(77, 139, 89)", "hover preserves the completed-success Test border rather than returning to idle border");
    assert.equal(successHovered.color, "rgb(36, 75, 51)", "hover preserves completed-success Test ink");
    assert.notEqual(successHovered.borderColor, idle.borderColor, "completed-success feedback stays visibly distinct from idle Test");

    await page.mouse.move(0, 0);
    const successUnhovered = await measuredTestFace(testButton);
    assert.equal(successUnhovered.hovered, false, "moving the pointer away removes hover state");
    assert.deepEqual([successUnhovered.borderColor, successUnhovered.color], [successHovered.borderColor, successHovered.color], "completed-success feedback persists after unhover");
    assert.notEqual(successUnhovered.backgroundImage, successHovered.backgroundImage, "hover changes the Test face without masking completed-success feedback");

    await replaceEditor(page, "function echo() { return 'wrong'; }");
    await testButton.hover();
    await testButton.click();
    assert.match(await readTerminalOutput(page, /^Test 1 failed\.$/), /^Test 1 failed\.$/, "the trusted wrong-value fixture completes Test with failure feedback without duplicating the structured count");
    const failureHovered = await measuredTestFace(testButton);
    assert.equal(failureHovered.hovered, true, "the pointer remains over Test after a failed mouse activation");
    assert.equal(failureHovered.borderColor, "rgb(173, 99, 78)", "hover preserves the completed-failure Test border rather than returning to idle border");
    assert.equal(failureHovered.color, "rgb(105, 52, 38)", "hover preserves completed-failure Test ink");
    assert.notEqual(failureHovered.borderColor, idle.borderColor, "completed-failure feedback stays visibly distinct from idle Test");

    await page.mouse.move(0, 0);
    const failureUnhovered = await measuredTestFace(testButton);
    assert.equal(failureUnhovered.hovered, false, "moving the pointer away clears failed-Test hover state");
    assert.deepEqual([failureUnhovered.borderColor, failureUnhovered.color], [failureHovered.borderColor, failureHovered.color], "completed-failure feedback persists after unhover");
    assert.notEqual(failureUnhovered.backgroundImage, failureHovered.backgroundImage, "hover changes the Test face without masking completed-failure feedback");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "terminal hover checks make one inert catalogue request without browser diagnostics");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch controls keep their violet slate treatment, tab state, and compact reader geometry", {timeout: 75_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
    await trigger.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await page.locator("[data-cattasks-theme='tzeentch']").waitFor({state: "visible"});
    const industrialHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial']");
    await industrialHeader.waitFor({state: "visible"});

    for (const width of [320, 430, 622, 623, 834, 900, 1440]) {
      await page.setViewportSize({width, height: 1000});
      const task = page.getByRole("tab", {name: "Task", exact: true});
      await task.click();
      await task.hover();
      const selected = await task.evaluate(node => {
        const style = getComputedStyle(node);
        const before = getComputedStyle(node, "::before");
        const after = getComputedStyle(node, "::after");
        return {
          selected: node.getAttribute("aria-selected"),
          paint: [style.backgroundImage, style.backgroundColor, before.backgroundImage, before.backgroundColor, after.backgroundImage, after.backgroundColor].join(" "),
        };
      });
      assert.equal(selected.selected, "true", `Tzeentch ${width}px Task click selects the real tab before its hover paint is read`);
      assert.doesNotMatch(selected.paint, /rgb\(171,\s*43,\s*34\)|rgb\(90,\s*26,\s*22\)/, `Tzeentch ${width}px selected Task hover does not regress to the Khorne red face`);

      const hide = page.getByRole("button", {name: /Hide task/, exact: false});
      const hideGeometry = await hide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const owner = node.parentElement?.getBoundingClientRect();
        const workspace = document.querySelector("[data-cattasks-workspace]")?.getBoundingClientRect();
        const labelNode = node.querySelector("span:not([aria-hidden='true'])");
        const label = labelNode?.getBoundingClientRect();
        const labelRange = labelNode && document.createRange();
        labelRange?.selectNodeContents(labelNode);
        const paintedText = labelRange?.getBoundingClientRect();
        const icon = node.querySelector("[aria-hidden='true']")?.getBoundingClientRect();
        const isDeliberatelyHidden = (rect, target) => {
          if (!rect || !target || rect.width > 1.5 || rect.height > 1.5) return false;
          const style = getComputedStyle(target);
          return style.position === "absolute" && style.overflow === "hidden"
            && style.whiteSpace === "nowrap"
            && (style.clip !== "auto" || style.clipPath !== "none");
        };
        const isFullyPainted = (rect, target, text = rect) => {
          if (!rect || rect.width <= .5 || rect.height <= .5) return false;
          const style = getComputedStyle(target);
          const clipped = style.clip !== "auto" || style.clipPath !== "none" || style.overflow === "hidden" || style.textOverflow === "ellipsis";
          return !clipped && target.scrollWidth <= target.clientWidth
            && style.visibility !== "hidden" && Number.parseFloat(style.opacity) > 0
            // Range exposes the actual text line box, which can legitimately
            // exceed an inline span's content-box height by font leading.
            && text && text.width > .5 && text.height > .5;
        };
        const inside = (rect, target, text = rect) => !rect || !isFullyPainted(rect, target, text) || (text.left >= box.left - 1 && text.right <= box.right + 1 && text.top >= box.top - 1 && text.bottom <= box.bottom + 1);
        return {
          box: {left: box.left, right: box.right, width: box.width, height: box.height},
          owner: owner && {left: owner.left, right: owner.right},
          workspace: workspace && {width: workspace.width},
          label: label && {
            state: isDeliberatelyHidden(label, labelNode) ? "deliberately-hidden" : isFullyPainted(label, labelNode, paintedText) && inside(label, labelNode, paintedText) ? "painted" : "clipped",
            paintedText: paintedText && {left: paintedText.left, right: paintedText.right, width: paintedText.width, height: paintedText.height},
          },
          icon: icon && {visible: isFullyPainted(icon, node.querySelector("[aria-hidden='true']")), inside: inside(icon, node.querySelector("[aria-hidden='true']"))},
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      assert.ok(hideGeometry.box.width >= 44 && hideGeometry.box.height >= 44, `Tzeentch ${width}px Hide task retains a 44px target`);
      assert.ok(hideGeometry.owner && hideGeometry.box.left >= hideGeometry.owner.left - 1 && hideGeometry.box.right <= hideGeometry.owner.right + 1, `Tzeentch ${width}px Hide task stays in its reader-control owner`);
      assert.equal(hideGeometry.overflow, 0, `Tzeentch ${width}px Hide task creates no horizontal spill`);
      assert.ok(hideGeometry.icon?.visible && hideGeometry.icon.inside, `Tzeentch ${width}px Hide task keeps its chevron entirely inside the hit target`);
      assert.ok(hideGeometry.workspace, `Tzeentch ${width}px exposes a measured workspace for its responsive reader contract`);
      assert.equal(await industrialHeader.count(), 1, `Tzeentch ${width}px verifies the Industrial-specific reader composition`);
      assert.equal(Math.round(hideGeometry.box.width), 44, `Tzeentch Industrial ${width}px keeps Hide task as one compact 44px target`);
      assert.equal(hideGeometry.label?.state, "deliberately-hidden", `Tzeentch Industrial ${width}px keeps the accessible Hide task label visually clipped beside its chevron`);

      const run = page.getByRole("button", {name: runLabel, exact: true});
      const testButton = page.getByRole("button", {name: testLabel, exact: true});
      assertPaintedRunContrast(await paintedRunFace(run), `Tzeentch ${width}px Run`);
      const actionPaint = await page.evaluate(() => [...document.querySelectorAll("button[aria-label='Run Code'], button[aria-label='Test solution']")].map(node => {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        return {name: node.getAttribute("aria-label"), radius: style.borderTopLeftRadius, color: style.color, paint: `${style.backgroundImage} ${style.backgroundColor}`, text: node.innerText.trim(), clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, box: {left: box.left, right: box.right, width: box.width, height: box.height}};
      }));
      const tzeentchRun = actionPaint.find(action => action.name === runLabel);
      const tzeentchTest = actionPaint.find(action => action.name === testLabel);
      for (const action of [tzeentchRun, tzeentchTest]) {
        assert.ok(action && action.box.width >= 44 && action.box.height >= 44 && action.box.left >= 0 && action.box.right <= width, `Tzeentch ${width}px ${action?.name ?? "action"} remains a visible 44px target`);
        assert.ok(action.scrollWidth <= action.clientWidth, `Tzeentch ${width}px ${action.name} visible label is not clipped`);
        assert.ok(Number.parseFloat(action.radius) <= 3.1, `Tzeentch ${width}px ${action.name} keeps the approved near-square control geometry`);
      }
      assert.equal(tzeentchRun.text, "Run", `Tzeentch ${width}px Run remains ordinary visible DOM text`);
      assert.equal(tzeentchTest.text, testLabel, `Tzeentch ${width}px Test solution remains ordinary visible DOM text`);
      assert.match(tzeentchRun.paint, /rgb\(.*\)/, `Tzeentch ${width}px Run exposes a rendered slate/gold CSS face`);
      assert.match(tzeentchTest.paint, /rgb\(.*\)/, `Tzeentch ${width}px Test solution exposes a rendered violet CSS face`);
    }

    // Gothic deliberately retains the roomy labelled control. Armor has its
    // own compact, icon-only contract below; grouping the two variants used
    // to preserve the obsolete Armor appearance by accident.
    for (const construction of ["Gothic"]) {
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: construction, exact: true}).click();
      await page.locator(`[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='${construction.toLowerCase()}']`).waitFor({state: "visible"});
      const alternativeHide = page.getByRole("button", {name: /Hide task/, exact: false});
      const alternative = await alternativeHide.evaluate(node => {
        const box = node.getBoundingClientRect();
        const label = node.querySelector("span:not([aria-hidden='true'])");
        const labelBox = label?.getBoundingClientRect();
        return {width: box.width, labelWidth: labelBox?.width ?? 0, labelText: label?.textContent?.trim() ?? ""};
      });
      assert.ok(alternative.width >= 96, `Tzeentch ${construction} retains its roomy Hide task control`);
      assert.ok(alternative.labelWidth > 1 && alternative.labelText === "Hide task", `Tzeentch ${construction} retains its painted Hide task label`);
    }

    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await industrialHeader.waitFor({state: "visible"});
    await page.keyboard.press("Escape");

    const hide = page.getByRole("button", {name: /Hide task/, exact: false});
    await hide.focus();
    await page.keyboard.press("Enter");
    const show = page.getByRole("button", {name: "Show task", exact: true});
    await show.waitFor({state: "visible"});
    assert.equal(await show.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch collapse restores keyboard focus to the replacement Show task control");
    await page.keyboard.press("Enter");
    const restored = page.getByRole("button", {name: /Hide task/, exact: false});
    await restored.waitFor({state: "visible"});
    assert.equal(await restored.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch expansion restores keyboard focus to Hide task");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch control regression checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Armor keeps reader and Output controls semantic across compact collapse", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Armor", exact: true}).click();
    await page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='armor']").waitFor({state: "visible"});
    await page.keyboard.press("Escape");

    const output = page.getByRole("region", {name: "Output", exact: true});
    const disclosure = output.getByRole("button", {name: /Output/i});
    const tests = output.getByRole("tab", {name: "Tests", exact: true});
    const consoleTab = output.getByRole("tab", {name: "Console", exact: true});
    await Promise.all([disclosure.waitFor(), tests.waitFor(), consoleTab.waitFor()]);
    assert.ok(await disclosure.getAttribute("aria-controls"), "Armor Output disclosure identifies its details region");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "Armor Output starts expanded for its tab controls");
    assert.equal(await tests.getAttribute("aria-selected"), "true", "Armor Output starts with Tests selected");
    await consoleTab.click();
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "pointer activation selects Armor Console");
    assert.equal(await tests.getAttribute("aria-selected"), "false", "pointer activation clears the inactive Armor Tests selection");
    await consoleTab.focus();
    await page.keyboard.press("Home");
    assert.equal(await tests.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Armor Output Home moves keyboard-visible focus to Tests");
    assert.equal(await tests.getAttribute("aria-selected"), "true", "Armor Output Home selects Tests rather than only moving focus");
    await page.keyboard.press("End");
    assert.equal(await consoleTab.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Armor Output End moves keyboard-visible focus to Console");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "Armor Output End selects Console rather than only moving focus");
    await disclosure.focus();
    await page.keyboard.press("Space");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false", "Armor Output disclosure collapses through Space");
    await page.keyboard.press("Space");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true", "Armor Output disclosure restores through Space");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "Armor Output preserves the independently selected Console tab across disclosure collapse");

    for (const width of [1440, 430, 320]) {
      await page.setViewportSize({width, height: 1000});
      const task = page.getByRole("tab", {name: "Task", exact: true});
      const hints = page.getByRole("tab", {name: /Hints/, exact: false});
      const solution = page.getByRole("tab", {name: "My solution", exact: true});
      const hide = page.getByRole("button", {name: "Hide task", exact: true});
      await Promise.all([task.waitFor(), hints.waitFor(), solution.waitFor(), hide.waitFor()]);
      const expanded = await page.evaluate(() => {
        const read = node => {
          const box = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return {left: box.left, right: box.right, width: box.width, height: box.height, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, text: node.textContent?.trim() ?? "", overflow: style.overflow};
        };
        const tabs = [...document.querySelectorAll("[role='tab']")].filter(node => ["Task", "My solution"].includes(node.textContent?.trim() ?? "") || /^Hints/.test(node.textContent?.trim() ?? ""));
        const hide = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === "Hide task");
        const editor = document.querySelector("textarea[aria-label='User JavaScript code']");
        const hintLabel = tabs.find(node => /^Hints/.test(node.textContent?.trim() ?? ""));
        const badge = hintLabel && [...hintLabel.querySelectorAll("span")].find(node => /^\d+$/.test(node.textContent?.trim() ?? ""));
        const hideLabel = hide && [...hide.querySelectorAll("span")].find(node => node.textContent?.trim() === "Hide task");
        const hideLabelBox = hideLabel?.getBoundingClientRect();
        const hideLabelStyle = hideLabel && getComputedStyle(hideLabel);
        const panelGlyph = hide?.querySelector("svg[aria-hidden='true']");
        const panelGlyphBox = panelGlyph?.getBoundingClientRect();
        const panelGlyphStyle = panelGlyph && getComputedStyle(panelGlyph);
        if (tabs.length !== 3 || !hide || !editor || !hintLabel) throw new Error("Armor reader controls unavailable");
        return {
          tabs: tabs.map(read), hide: read(hide), hintLabel: read(hintLabel), badge: badge && read(badge), editor: read(editor), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hideLabelIsVisuallyHidden: Boolean(hideLabelBox && hideLabelStyle && hideLabelBox.width <= 1.5 && hideLabelBox.height <= 1.5 && hideLabelStyle.position === "absolute" && hideLabelStyle.overflow === "hidden" && (hideLabelStyle.clip !== "auto" || hideLabelStyle.clipPath !== "none")),
          panelGlyph: panelGlyph && {
            ariaHidden: panelGlyph.getAttribute("aria-hidden"),
            visible: panelGlyphBox.width > 0 && panelGlyphBox.height > 0 && panelGlyphStyle.display !== "none" && panelGlyphStyle.visibility !== "hidden",
            meaningfulShapeCount: panelGlyph.querySelectorAll("rect, line, path, polyline, polygon").length,
          },
        };
      });
      assert.equal(expanded.spill, 0, `Armor ${width}px reader controls create no document horizontal overflow`);
      assert.ok(expanded.tabs.every(tab => tab.width > 0 && tab.scrollWidth <= tab.clientWidth), `Armor ${width}px renders every reader-tab label without clipping`);
      assert.ok(expanded.hide.width >= 44 && expanded.hide.height >= 44, `Armor ${width}px Hide task keeps an adequate target`);
      assert.ok(expanded.hide.width <= 48, `Armor ${width}px keeps expanded Hide task icon-only rather than a roomy text button`);
      assert.equal(expanded.hideLabelIsVisuallyHidden, true, `Armor ${width}px exposes no painted Hide task text while retaining its accessible name`);
      assert.ok(expanded.panelGlyph?.visible && expanded.panelGlyph.meaningfulShapeCount >= 2, `Armor ${width}px Hide task renders a visible panel-collapse glyph, not a bare chevron`);
      assert.equal(expanded.panelGlyph?.ariaHidden, "true", `Armor ${width}px Hide task keeps the decorative panel glyph out of its accessible name`);
      assert.ok(expanded.badge && expanded.badge.width > 0 && expanded.badge.text === "0", `Armor ${width}px renders the real hint count as a separate compact badge`);
      assert.equal(await hide.getAttribute("aria-expanded"), "true", `Armor ${width}px Hide task reports the expanded reader state`);
      assert.ok(await hide.getAttribute("aria-controls"), `Armor ${width}px Hide task identifies its controlled reader content`);

      await hide.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      assert.equal(await hide.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Armor ${width}px reaches Hide task through native Tab traversal`);
      await page.keyboard.press("Enter");
      const show = page.getByRole("button", {name: "Show task", exact: true});
      await show.waitFor({state: "visible"});
      const collapsed = await show.evaluate((node, beforeWidth) => {
        const box = node.getBoundingClientRect();
        const editor = document.querySelector("textarea[aria-label='User JavaScript code']")?.getBoundingClientRect();
        return {text: node.textContent?.trim(), focus: document.activeElement === node && node.matches(":focus-visible"), width: box.width, height: box.height, editorWidth: editor?.width ?? 0, beforeWidth};
      }, expanded.editor.width);
      assert.equal(collapsed.text, "Show task", `Armor ${width}px collapsed control keeps the exact visible Show task text`);
      assert.equal(collapsed.focus, true, `Armor ${width}px collapse returns keyboard focus to Show task`);
      assert.ok(collapsed.width >= 44 && collapsed.height >= 44, `Armor ${width}px Show task remains an adequate keyboard target`);
      assert.ok(collapsed.editorWidth >= collapsed.beforeWidth - 1, `Armor ${width}px collapse does not take usable width from the code editor`);
      assert.equal(await show.getAttribute("aria-expanded"), "false", `Armor ${width}px Show task reports the collapsed reader state`);
      assert.ok(await show.getAttribute("aria-controls"), `Armor ${width}px Show task identifies its controlled reader content`);
      const showBox = await show.boundingBox();
      assert.ok(showBox, `Armor ${width}px Show task is pointer-visible`);
      await page.mouse.click(showBox.x + Math.max(3, Math.min(showBox.width - 3, showBox.width * .2)), showBox.y + showBox.height / 2);
      await hide.waitFor({state: "visible"});
      await hide.focus();
      await page.keyboard.press("Space");
      await show.waitFor({state: "visible"});
      await page.keyboard.press("Space");
      await hide.waitFor({state: "visible"});
      assert.equal(await hide.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Armor ${width}px keyboard expansion returns focus to Hide task`);
    }
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Armor reader and Output checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Industrial keeps the registered header art exposed through real inert task navigation", {timeout: 60_000}, async () => {
  const navigationCatalog = {
    version: 1,
    tasks: [catalog.tasks[0], {
      ...catalog.tasks[0],
      id: "editor-navigation-fixture",
      title: "Second inert editor fixture",
      description: "A second inert catalog task used only to prove native header navigation.",
    }],
  };
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = diagnosticsFor(page);
    await page.route("**/task-catalog.v1.json", route => {
      diagnostics.catalogRequests.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({contentType: "application/json", body: JSON.stringify(navigationCatalog)});
    });
    const response = await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
    assert.equal(response?.status(), 200, "the inert Tzeentch navigation route responds successfully");
    await page.getByRole("button", {name: runLabel, exact: true}).waitFor();

    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("button[aria-label*='Choose theme']")?.getAttribute("aria-expanded") === "false");
    const header = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='task']");
    await header.waitFor({state: "visible"});

    for (const width of [430, 900]) {
      await page.setViewportSize({width, height: 1000});
      const controls = await header.evaluate(node => {
        const headerBox = node.getBoundingClientRect();
        const read = (nativeSelector, artworkSelector) => {
          const native = node.querySelector(nativeSelector);
          const artwork = node.querySelector(artworkSelector);
          if (!native || !artwork) throw new Error(`missing ${nativeSelector} or ${artworkSelector}`);
          const style = getComputedStyle(native);
          const box = native.getBoundingClientRect();
          const art = artwork.getBoundingClientRect();
          const center = {x: box.left + box.width / 2, y: box.top + box.height / 2};
          const centerHit = document.elementFromPoint(center.x, center.y);
          return {
            backgroundColor: style.backgroundColor,
            backgroundImage: style.backgroundImage,
            borderColor: style.borderColor,
            focusOutline: style.outlineStyle,
            disabled: native.hasAttribute("disabled"),
            centerHitsNative: centerHit !== null && native.contains(centerHit),
            centerHit: centerHit?.getAttribute("aria-label") ?? centerHit?.tagName ?? null,
            nativeCenterWithinArt: center.x >= art.left - 1 && center.x <= art.right + 1 && center.y >= art.top - 1 && center.y <= art.bottom + 1,
            native: {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height},
            art: {left: art.left, right: art.right, top: art.top, bottom: art.bottom, width: art.width, height: art.height},
          };
        };
        return {
          header: {top: headerBox.top, bottom: headerBox.bottom},
          back: read("[data-v146-back]", "[data-wh7-control='back']"),
          previous: read("[data-v146-nav='previous']", "[data-wh7-control='previous']"),
          next: read("[data-v146-nav='next']", "[data-wh7-control='next']"),
        };
      });
      for (const [name, control] of Object.entries(controls).filter(([name]) => name !== "header")) {
        assert.equal(control.backgroundImage, "none", `Tzeentch Industrial ${width}px ${name} leaves the registered control painting visible`);
        assert.match(control.backgroundColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, `Tzeentch Industrial ${width}px ${name} keeps a transparent native face`);
        assert.match(control.borderColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, `Tzeentch Industrial ${width}px ${name} keeps a transparent native border`);
        assert.ok(control.native.width >= 44 && control.native.height >= 44, `Tzeentch Industrial ${width}px ${name} retains a 44px native hit target`);
        assert.ok(control.art.width > 0 && control.art.height > 0, `Tzeentch Industrial ${width}px ${name} retains its registered decorative art`);
        assert.ok(control.nativeCenterWithinArt, `Tzeentch Industrial ${width}px ${name} centers its native hit target within the registered art bounds`);
        assert.ok(control.centerHitsNative, `Tzeentch Industrial ${width}px ${name} receives pointer hit testing at the native target center instead of ${control.centerHit}`);
      }
      assert.equal(controls.previous.disabled, true, `Tzeentch Industrial ${width}px first task disables Previous`);
      const nextControl = page.getByRole("button", {name: "Select next task", exact: true});
      await nextControl.focus();
      assert.equal(await nextControl.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, `Tzeentch Industrial ${width}px enabled Next exposes keyboard focus`);
    }

    const next = page.getByRole("button", {name: "Select next task", exact: true});
    await next.click();
    await page.getByRole("heading", {name: "Second inert editor fixture", exact: true}).waitFor({state: "visible"});
    assert.equal(await page.getByRole("button", {name: "Select previous task", exact: true}).isDisabled(), false, "Second inert task enables Previous through the native header route");
    await page.getByRole("button", {name: "Select previous task", exact: true}).click();
    await page.getByRole("heading", {name: "Editor fixture", exact: true}).waitFor({state: "visible"});

    const allTasks = page.getByRole("button", {name: "All tasks", exact: true});
    await allTasks.focus();
    const taskHeaderBottom = await header.evaluate(node => node.getBoundingClientRect().bottom);
    await page.keyboard.press("Enter");
    const back = page.getByRole("button", {name: "Back to task", exact: true});
    await back.waitFor({state: "visible"});
    const catalogueHeader = page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial'][data-v146-mode='catalogue']");
    const catalogueHeaderBottom = await catalogueHeader.evaluate(node => node.getBoundingClientRect().bottom);
    assert.ok(Math.abs(catalogueHeaderBottom - taskHeaderBottom) <= 1, "Tzeentch Industrial Task and catalogue share one aligned header baseline");
    const catalogueBack = await catalogueHeader.evaluate(node => {
      const native = node.querySelector("[data-v146-back]");
      const artwork = node.querySelector("[data-wh7-control='back']");
      if (!native || !artwork) throw new Error("catalogue Back control or art unavailable");
      const style = getComputedStyle(native);
      const box = native.getBoundingClientRect();
      const art = artwork.getBoundingClientRect();
      const center = {x: box.left + box.width / 2, y: box.top + box.height / 2};
      const centerHit = document.elementFromPoint(center.x, center.y);
      return {
        backgroundColor: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        borderColor: style.borderColor,
        centerHitsNative: centerHit !== null && native.contains(centerHit),
        centerHit: centerHit?.getAttribute("aria-label") ?? centerHit?.tagName ?? null,
        nativeCenterWithinArt: center.x >= art.left - 1 && center.x <= art.right + 1 && center.y >= art.top - 1 && center.y <= art.bottom + 1,
        native: {width: box.width, height: box.height},
        art: {width: art.width, height: art.height},
      };
    });
    assert.equal(catalogueBack.backgroundImage, "none", "Tzeentch Industrial catalogue Back leaves the registered control painting visible");
    assert.match(catalogueBack.backgroundColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, "Tzeentch Industrial catalogue Back keeps a transparent native face");
    assert.match(catalogueBack.borderColor, /rgba?\(0,\s*0,\s*0,\s*0\)/, "Tzeentch Industrial catalogue Back keeps a transparent native border");
    assert.ok(catalogueBack.native.width >= 44 && catalogueBack.native.height >= 44, "Tzeentch Industrial catalogue Back retains a 44px native hit target");
    assert.ok(catalogueBack.art.width > 0 && catalogueBack.art.height > 0, "Tzeentch Industrial catalogue Back retains its registered decorative art");
    assert.ok(catalogueBack.nativeCenterWithinArt, "Tzeentch Industrial catalogue Back centers its native hit target within the registered art bounds");
    assert.ok(catalogueBack.centerHitsNative, `Tzeentch Industrial catalogue Back receives pointer hit testing at the native target center instead of ${catalogueBack.centerHit}`);
    await back.focus();
    assert.equal(await back.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch Industrial catalogue Back exposes keyboard focus");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", {name: "Editor fixture", exact: true}).waitFor({state: "visible"});
    const restoredAllTasks = page.getByRole("button", {name: "All tasks", exact: true});
    assert.equal(await restoredAllTasks.evaluate(node => document.activeElement === node && node.matches(":focus-visible")), true, "Tzeentch catalogue Back returns keyboard focus to All tasks on the selected task");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch Industrial navigation stays on the inert catalogue and never executes editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks reports the live active Monaco filename, language, and cursor after keyboard and task-model changes", {timeout: 45_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 900, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const editor = page.getByLabel("User JavaScript code");
    await page.getByText("solution.js", {exact: true}).waitFor({state: "visible"});
    await page.getByText("JavaScript", {exact: true}).first().waitFor({state: "visible"});
    await visibleCursor(page, "Ln 1, Col 1");
    await editor.focus();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowRight");
    await visibleCursor(page, "Ln 1, Col 2");

    await page.getByRole("button", {name: "Select next task", exact: true}).click();
    await page.getByRole("heading", {name: "Second editor fixture", exact: true}).waitFor({state: "visible"});
    await visibleCursor(page, "Ln 1, Col 1");
    const active = await page.evaluate(() => {
      const textarea = document.querySelector("textarea[aria-label='User JavaScript code']");
      const editor = (window.monaco?.editor.getEditors() ?? []).find(candidate => candidate.getDomNode()?.contains(textarea));
      return {uri: editor?.getModel()?.uri.path ?? null, position: editor?.getPosition() ?? null};
    });
    assert.match(active.uri ?? "", /editor-second-fixture/, "the displayed cursor belongs to the newly selected task's actual Monaco model");
    assert.deepEqual(active.position, {lineNumber: 1, column: 1}, "the current editor model position agrees with the visible reset cursor context");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "cursor context checks use only the inert catalogue and never execute editor code");
  } finally {
    await context.close();
    await browser.close();
  }
});

test("CatTasks Tzeentch Industrial keeps the editor workbench truthful and responsive without running fixture code", {timeout: 60_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 834, height: 1000}, reducedMotion: "reduce"});
  const page = await context.newPage();
  try {
    const diagnostics = await prepare(page);
    const chooser = page.getByRole("button", {name: /Choose theme.*current:/i});
    await chooser.click();
    await page.getByRole("group", {name: "Themes", exact: true}).getByRole("button", {name: "Tzeentch", exact: true}).click();
    await chooser.click();
    await page.getByRole("group", {name: "Header construction", exact: true}).getByRole("button", {name: "Industrial", exact: true}).click();
    await page.locator("[data-v146-header][data-warhammer-variant='tzeentch'][data-v146-construction='industrial']").waitFor();

    const argumentsField = page.getByLabel("Arguments JSON array", {exact: true});
    const run = page.getByRole("button", {name: runLabel, exact: true});
    const testButton = page.getByRole("button", {name: testLabel, exact: true});
    const editorContext = page.getByRole("group", {name: "Editor context", exact: true});
    const draftStatus = page.getByRole("status", {name: "Draft autosave status", exact: true});
    const cursor = page.locator("[role='status'][aria-label='Draft autosave status'] + *").filter({hasText: /^Ln 1, Col 1$/});
    const savedControls = page.locator("[aria-label='Saved solution controls']");
    const starterRestore = savedControls.getByRole("button", {name: "Restore", exact: true});
    const save = savedControls.getByRole("button", {name: "Save", exact: true});
    const output = page.getByRole("region", {name: "Output", exact: true});

    await Promise.all([
      argumentsField.waitFor(), run.waitFor(), testButton.waitFor(), editorContext.waitFor(), draftStatus.waitFor(), cursor.waitFor(), starterRestore.waitFor(), save.waitFor(), output.waitFor(),
    ]);
    assert.equal(await editorContext.getByText("solution.js", {exact: true}).count(), 1, "the active editor truthfully identifies solution.js");
    assert.equal(await editorContext.getByText("JavaScript", {exact: true}).count(), 1, "the active editor truthfully identifies its language");
    assert.match((await draftStatus.innerText()).trim(), /\S/, "the lower metadata row retains its distinct draft autosave label");
    assert.equal(await cursor.count(), 1, "the active editor exposes one visible lower cursor context beside autosave");
    assert.equal(await cursor.innerText(), "Ln 1, Col 1", "the lower cursor context starts at the actual Monaco position");
    for (const width of [622, 700, 834, 1600]) {
      await page.setViewportSize({width, height: 1000});
      const geometry = await page.evaluate(() => {
        const read = selector => {
          const node = document.querySelector(selector);
          if (!node) throw new Error(`missing ${selector}`);
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        const context = document.querySelector("[role='group'][aria-label='Editor context']");
        const autosave = document.querySelector("[role='status'][aria-label='Draft autosave status']");
        const cursor = autosave?.nextElementSibling;
        const saved = document.querySelector("[aria-label='Saved solution controls']");
        if (!context || !autosave || !cursor || !saved || cursor.textContent?.trim() !== "Ln 1, Col 1") throw new Error("editor metadata controls unavailable");
        const rect = node => { const box = node.getBoundingClientRect(); return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height}; };
        return {
          arguments: read("#task-run-arguments"), run: read("button[aria-label='Run Code']"), test: read("button[aria-label='Test solution']"),
          context: rect(context), autosave: rect(autosave), cursor: rect(cursor), saved: rect(saved), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      for (const [label, control] of [["Run", geometry.run], ["Test", geometry.test]]) {
        assert.ok(control.height >= 44 && control.left >= 0 && control.right <= width, `Tzeentch Industrial ${width}px ${label} remains a visible 44px action target`);
      }
      assert.ok(geometry.arguments.height >= 44, `Tzeentch Industrial ${width}px Arguments has the desktop 44px control height`);
      assert.ok(Math.abs((geometry.arguments.top + geometry.arguments.bottom) / 2 - (geometry.run.top + geometry.run.bottom) / 2) <= 1, `Tzeentch Industrial ${width}px Arguments and Run share one control row`);
      assert.ok(Math.abs(geometry.run.top - geometry.test.top) <= 1, `Tzeentch Industrial ${width}px Run and Test share one control row`);
      assert.ok(geometry.arguments.right <= geometry.run.left || geometry.run.right <= geometry.arguments.left, `Tzeentch Industrial ${width}px Arguments and Run remain disjoint`);
      assert.ok(geometry.run.right <= geometry.test.left || geometry.test.right <= geometry.run.left, `Tzeentch Industrial ${width}px Run and Test remain disjoint`);
      assert.ok(geometry.saved.left >= geometry.context.right - 1, `Tzeentch Industrial ${width}px snapshot controls stay to the right of truthful editor metadata`);
      assert.ok(Math.abs((geometry.cursor.top + geometry.cursor.bottom) / 2 - (geometry.autosave.top + geometry.autosave.bottom) / 2) <= 1, `Tzeentch Industrial ${width}px Ln/Col shares the lower metadata row with draft autosave`);
      assert.ok(geometry.cursor.left >= geometry.autosave.right - 1, `Tzeentch Industrial ${width}px cursor context stays beside rather than inside the draft autosave live region`);
      assert.equal(geometry.spill, 0, `Tzeentch Industrial ${width}px editor controls create no document horizontal overflow`);
    }

    for (const width of [320, 360, 430]) {
      await page.setViewportSize({width, height: 1000});
      const geometry = await page.evaluate(() => {
        const read = selector => {
          const node = document.querySelector(selector);
          if (!node) throw new Error(`missing ${selector}`);
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        return {arguments: read("#task-run-arguments"), run: read("button[aria-label='Run Code']"), test: read("button[aria-label='Test solution']"), spill: document.documentElement.scrollWidth - document.documentElement.clientWidth};
      });
      for (const [label, control] of [["Run", geometry.run], ["Test", geometry.test]]) {
        assert.ok(control.height >= 44 && control.left >= 0 && control.right <= width, `Tzeentch Industrial ${width}px ${label} remains a visible 44px compact action target`);
      }
      assert.ok(geometry.run.top >= geometry.arguments.bottom, `Tzeentch Industrial ${width}px moves Run below Arguments`);
      assert.ok(Math.abs(geometry.run.top - geometry.test.top) <= 1, `Tzeentch Industrial ${width}px keeps Run and Test together on their compact action row`);
      assert.equal(geometry.spill, 0, `Tzeentch Industrial ${width}px editor controls create no document horizontal overflow`);
    }

    await page.setViewportSize({width: 834, height: 1000});
    const constrainedWorkspace = await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace) throw new Error("editor workspace owner is unavailable");
      Object.assign(workspace.style, {width: "320px", maxWidth: "320px", inlineSize: "320px", maxInlineSize: "320px", minInlineSize: "0px", marginInline: "0px"});
      const read = selector => {
        const node = document.querySelector(selector);
        if (!node) throw new Error(`missing ${selector}`);
        const box = node.getBoundingClientRect();
        return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth};
      };
      const workspaceBox = workspace.getBoundingClientRect();
      return {
        workspace: {width: workspaceBox.width},
        arguments: read("#task-run-arguments"),
        run: read("button[aria-label='Run Code']"),
        test: read("button[aria-label='Test solution']"),
      };
    });
    assert.ok(Math.abs(constrainedWorkspace.workspace.width - 320) <= 2, "the desktop-viewport case measures a real 320px editor workspace");
    assert.ok(constrainedWorkspace.arguments.width >= 260, "a 320px workspace retains a usable full-width Arguments field rather than shrinking it beside fixed actions");
    assert.equal(constrainedWorkspace.arguments.scrollWidth <= constrainedWorkspace.arguments.clientWidth, true, "the constrained Arguments field keeps its text inside the visible input");
    assert.ok(constrainedWorkspace.run.top >= constrainedWorkspace.arguments.bottom, "a constrained workspace moves Run below Arguments even when the outer viewport is wide");
    assert.ok(Math.abs(constrainedWorkspace.run.top - constrainedWorkspace.test.top) <= 1, "the constrained workspace keeps Run and Test together on their compact action row");
    assert.ok(constrainedWorkspace.run.height >= 44 && constrainedWorkspace.test.height >= 44, "the constrained workspace preserves 44px Run and Test targets");
    await page.evaluate(() => {
      const workspace = document.querySelector("[data-cattasks-workspace]");
      if (!workspace) throw new Error("editor workspace owner is unavailable for restoration");
      Object.assign(workspace.style, {width: "", maxWidth: "", inlineSize: "", maxInlineSize: "", minInlineSize: "", marginInline: ""});
    });

    assert.match(await output.getByRole("button").innerText(), /\bReady\b/, "idle Output uses the concise Ready state rather than an imperative placeholder");
    assert.match(await output.getByRole("tabpanel", {name: "Tests", exact: true}).innerText(), /Run code or tests to see output\./, "idle Output gives meaningful next-step guidance");
    const consoleTab = output.getByRole("tab", {name: "Console", exact: true});
    const testsTab = output.getByRole("tab", {name: "Tests", exact: true});
    await consoleTab.click();
    const consolePanel = output.getByRole("tabpanel", {name: "Console", exact: true});
    const consoleMessage = consolePanel.getByText("No console output captured.", {exact: true}).filter({visible: true});
    await consoleMessage.waitFor({state: "visible"});
    assert.equal(await consoleMessage.count(), 1, "idle Console exposes one meaningful empty-state message");
    assert.equal(await consoleMessage.innerText(), "No console output captured.", "idle Console names the absent console output directly");
    assert.equal(await output.getByText("No result", {exact: true}).filter({visible: true}).count(), 0, "idle Console does not expose the superseded No result placeholder");
    assert.equal(await consoleTab.getAttribute("aria-selected"), "true", "the Console tab reports its active state");
    await testsTab.click();
    assert.equal(await testsTab.getAttribute("aria-selected"), "true", "the Tests tab remains available after inspecting idle Console");
    assert.deepEqual(diagnostics, {console: [], page: [], request: [], response: [], catalogRequests: [`GET ${new URL("/task-catalog.v1.json", baseUrl).href}`]}, "Tzeentch Industrial editor presentation checks use only the inert catalogue and never execute fixture code");
  } finally {
    await context.close();
    await browser.close();
  }
});
