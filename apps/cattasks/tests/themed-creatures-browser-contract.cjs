const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const test = require("node:test");
const playwright = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Independent browser boundary. The asset map is transcribed
// from the four approved Motion-Revision manifests; it deliberately does not
// import the application descriptor or inspect Pixi actors.
const baseUrl = process.env.CATTASKS_BASE_URL || "http://127.0.0.1:44009";
const catalogue = {
  version: 1,
  tasks: [{
    id: "themed-creature-fixture",
    title: "Themed creature fixture",
    description: "Inert browser fixture.",
    entryPoint: "echo",
    difficulty: "easy",
    topic: "Strings",
    examples: [],
    starterCode: "function echo(value) { return value; }",
    tests: [],
  }],
};
const assets = {
  nurgle: {puzan: {idle:"ac5866e5f4f3d817a38e55180af8d0d152fcfba4ddf76e43c4a90877bab67d0f",takeoff:"6a64a67ba737b580d0cb868dd1eef9ea553f640b0378eb693b1d71fa3357c8d5",fly:"d72362d2e5a44dc6e9659f6fbe828ccc40a98064ccd7c67b6b8ef6f232fda3ff",land:"d2f3381d5630e713fa5e2b137ef1e02ddfcd7344770566984afa1d4a44c733c2",turn:"4f5200deeeab1499de13c9a73990d02ca70af92e365c0c64f8d92df7dfc98d68"},mokhovik:{idle:"f6cad3e3d843714a6f56258b52eb5aa5ef4f2701b49fc9dab2f61781c089eafe",takeoff:"bd68c94693ec4d382f53b1468a27baca8a3f3844f0ce03195365c549597ee01e",fly:"80aba0a9eed5cca3efab505929d5cb0d6c11f82cfd99a279f6cf9d8168ea89e8",land:"f9755c414bd9f36783a04cdf4b333ec9551eca58eaf184de5f26d8bea633d002",turn:"2845d5c64f7b86c2a44d29ddd09e84fae52aa34f4eface79b90d69ce05167cff"}},
  khorne: {scorpion:{idle:"92d09986ce4fbcbcba96d436470da8ce071e01ca102f9f6c4d0a6a9c4b2819d0",walk:"31a030a7132858043d7a595e6082223ba2317c7729e80f6d5e9317b3a62338f0",turn:"cd814e267a937f79a2c176550cbc2e5f015b820b839a7a831173b1e78d693a3e",threat:"e31c91781c639f39f71a4fc3a5d282e8511fd39a4f83f4d241295c2756854733"},juggernaut:{idle:"cfbe1dd2423b402f4bcce79f7ced622f8d9371ec8412bf1f9941350633b3e00a",charge:"c49d6fce169c6b744cd9a4f6b8eb06c39af07508e7159bb005c50a86714f57ca",turn:"a35e78b87a76e1ea0c4cd0b65865b7cae8c57d3cff23112d283cc0a58b8d4505"}},
  tzeentch:{screamer:{idle:"f9f48bb3f17ca809c4ce22c23ebbe2dc0b218554456315817b077c4d50173994",fly:"e97c91c8e5a00e9dae808910bc3c56c621a5f37ceed60d270490d74a2f240531",turn:"dafbb664d4a858ce737d9a7778512c3a44d6d9c55dcdfa6bdbf178b2fa6c95d8",dive:"8b21755ffa5f72939eb37e0fa1661dab47ddc6840edad427a87596325021a437"},familiar:{idle:"8f6f4460bca053257b63e1787f4cb37041872da6b45709e248f90b6c2469ed7c",walk:"c4e6d549692bf74dbb65c6854939c9e4594fda6f70d32131ea7aac874fd66a85",turn:"f16490637e0ee66e7d078000a35be8d963ca6b0b6fa9296b0981b418d60fce38"}},
  slaanesh:{fiend:{idle:"0de3d7582a7a46aeeefab38dfe384d7062d1a29416208fb55ffe245152eb4e17",walk:"0e8d670b0b948e8c7ff4d6b707e814fbf0021ac967eb6f5e1b44fa1a07e9a81d",turn:"a1236d6853798c667ec7040222809eb16dd05cdd2cf57a1bafacfcc17b3dcc49",pounce:"936d6c594980ee3fa3e699c7b5fa44e5ab908dc75ba151f1882344a4b2a68d8e"},moth:{idle:"9ac609fdee187e9baf20ef0ef5ae63590475882a36a32c128223ae0cf9816696",takeoff:"e7bb037337a199ce2f8c7b410dd088af735d260f7482e67c3b13ad4fd2cef748",fly:"f81824249ffa4f943d5ccbfe3edb932341b32c2f9fddedc4fa8e455fae4510e1",turn:"2a9af71b0c37e946f2f9c10206ea76b12fbd5fcddceae40aa859d1c9803ca54e",land:"59d1aab013081fabc5318d0880758c17e351f657f016efacadd7459b6aa542ba"}}
};
function paths(theme) {
  return Object.entries(assets[theme]).flatMap(([species, actions]) => (
    Object.entries(actions).map(([action, hash]) => ({path: `/cattasks/ambient/${theme}/${species}/${action}.png`, hash, action}))
  ));
}

function diagnosticsFor(page) {
  const diagnostics = {console: [], page: [], http: []};
  page.on("console", message => { if (message.type() === "error") diagnostics.console.push(message.text()); });
  page.on("pageerror", error => diagnostics.page.push(error.message));
  page.on("response", response => { if (response.status() >= 400) diagnostics.http.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  return diagnostics;
}

function assertDiagnostics(diagnostics, expectedHttp = []) {
  assert.deepEqual(diagnostics.console, [], "creature scenario logs no console errors");
  assert.deepEqual(diagnostics.page, [], "creature scenario has no page errors");
  assert.deepEqual(diagnostics.http, expectedHttp, "creature scenario has no unexpected HTTP errors");
}

async function prepare(page) {
  await page.route("**/task-catalog.v1.json", route => route.fulfill({contentType: "application/json", body: JSON.stringify(catalogue)}));
  await page.goto(baseUrl, {waitUntil: "domcontentloaded"});
  await page.getByRole("button", {name: /Choose theme.*current:/i}).waitFor({state: "visible"});
  await page.locator(".monaco-editor").first().waitFor({state: "visible"});
  await page.waitForFunction(() => Boolean(window.monaco?.editor.getModels().length));
}

async function openAppearance(page) {
  const trigger = page.getByRole("button", {name: /Choose theme.*current:/i});
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  const appearance = page.getByRole("group", {name: "Appearance", exact: true});
  await appearance.waitFor({state: "visible"});
  return appearance;
}

async function chooseTheme(page, theme) {
  const appearance = await openAppearance(page);
  const themes = appearance.getByRole("group", {name: "Themes", exact: true});
  await themes.getByRole("button", {name: theme, exact: true}).click();
  await page.waitForFunction(expected => document.querySelector("[data-cattasks-ambient]")?.getAttribute("data-ambient-theme") === expected, theme.toLowerCase());
}
// The test observes the browser boundary only.  It never reads a Pixi actor or
// display object: response bytes identify the approved sheets, this probe
// proves that the decoded ImageBitmap reached the AmbientCanvas GPU uploader.
async function installAmbientGpuProbe(page) {
  await page.addInitScript(() => {
    const blobs = new WeakMap(), bitmaps = new WeakMap();
    const approved = /^\/cattasks\/ambient\/(?:nurgle|khorne|tzeentch|slaanesh)\//;
    const originalBlob = Response.prototype.blob;
    Response.prototype.blob = async function () {
      const blob = await originalBlob.call(this);
      const path = new URL(this.url).pathname;
      if (approved.test(path)) blobs.set(blob, path);
      return blob;
    };
    const originalBitmap = window.createImageBitmap;
    let bitmapSequence = 0;
    window.__cattasksAmbientBitmapTokens = [];
    if (originalBitmap) window.createImageBitmap = async function (...args) {
      const bitmap = await originalBitmap.apply(this, args);
      const path = blobs.get(args[0]);
      if (path) {
        const token = {id: ++bitmapSequence, path, closed: false};
        bitmaps.set(bitmap, token);
        window.__cattasksAmbientBitmapTokens.push(token);
      }
      return bitmap;
    };
    const originalClose = window.ImageBitmap?.prototype?.close;
    if (originalClose) window.ImageBitmap.prototype.close = function (...args) {
      const token = bitmaps.get(this);
      if (token) token.closed = true;
      return originalClose.apply(this, args);
    };
    window.__cattasksAmbientGpuUploads = new Set();
    window.__cattasksAmbientGpuUploadLog = [];
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const method of ["texImage2D", "texSubImage2D"]) {
        const original = prototype[method];
        if (!original) continue;
        prototype[method] = function (...args) {
          const value = original.apply(this, args);
          if (this.canvas?.closest("[data-cattasks-ambient]")) {
            for (const arg of args) {
              const path = bitmaps.get(arg);
              if (path) {
                window.__cattasksAmbientGpuUploads.add(path.path);
                window.__cattasksAmbientGpuUploadLog.push({path: path.path, tokenId: path.id});
              }
            }
          }
          return value;
        };
      }
    }
  });
}

async function installCopperFramebufferProbe(page) {
  await page.addInitScript(() => {
    const protectedSelectors = [
      '[data-cattasks-workspace-content]', '[data-cattasks-header] h1', '[data-v146-task-number]',
      '[data-cattasks-header] button', "[aria-label='Task filters']", "[aria-labelledby='taskListTitle']",
      "[aria-labelledby='taskSolutionHeading']", "[aria-labelledby='taskOutputHeading']", '.monaco-editor',
      '#cattasks-theme-options', "[aria-controls='cattasks-theme-options']", "[aria-label='Pet feeding strip']", '[role=dialog]',
    ];
    const copper = (r, g, b, a) => a >= 55 && r >= 120 && r >= g * 1.28 && g >= b * 1.1;
    const capture = canvas => {
      if (!window.__cattasksCopperCapture) return;
      if (!canvas.closest("[data-cattasks-ambient]")) return;
      const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
      if (!gl || gl.getParameter(gl.FRAMEBUFFER_BINDING) || gl.drawingBufferWidth * gl.drawingBufferHeight > 2_400_000) return;
      const {drawingBufferWidth: width, drawingBufferHeight: height} = gl;
      const pixels = new Uint8Array(width * height * 4);
      try { gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels); } catch { return; }
      const step = 2, columns = Math.ceil(width / step), rows = Math.ceil(height / step);
      const occupied = new Uint8Array(columns * rows);
      for (let y = 0; y < rows; y += 1) for (let x = 0; x < columns; x += 1) {
        for (let sampleY = y * step; sampleY < Math.min(height, (y + 1) * step); sampleY += 1) {
          for (let sampleX = x * step; sampleX < Math.min(width, (x + 1) * step); sampleX += 1) {
            const offset = (sampleY * width + sampleX) * 4;
            if (copper(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) occupied[y * columns + x] = 1;
          }
        }
      }
      const components = [];
      for (let index = 0; index < occupied.length; index += 1) {
        if (!occupied[index]) continue;
        const queue = [index]; occupied[index] = 0;
        let cursor = 0, cells = 0, left = columns, right = 0, bottom = rows, top = 0;
        const mask = [];
        while (cursor < queue.length) {
          const current = queue[cursor++], x = current % columns, y = Math.floor(current / columns);
          cells += 1; left = Math.min(left, x); right = Math.max(right, x); bottom = Math.min(bottom, y); top = Math.max(top, y);
          mask.push([x, y]);
          for (const [nextX, nextY] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
            const next = nextY * columns + nextX;
            if (nextX >= 0 && nextX < columns && nextY >= 0 && nextY < rows && occupied[next]) {
              occupied[next] = 0; queue.push(next);
            }
          }
        }
        const localMask = mask.map(([x, y]) => `${x - left}:${y - bottom}`);
        const component = {left: left * step, right: (right + 1) * step, bottom: bottom * step, top: (top + 1) * step, cells, mask: localMask};
        component.width = component.right - component.left;
        component.height = component.top - component.bottom;
        if (component.cells >= 18 && component.width >= 12 && component.height >= 12) components.push(component);
      }
      const box = canvas.getBoundingClientRect();
      const protectedRects = [...new Set(protectedSelectors.flatMap(selector => [...document.querySelectorAll(selector)]))]
        .filter(element => {
          const style = getComputedStyle(element), rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        })
        .map(element => element.getBoundingClientRect())
        .map(rect => ({
          left: Math.max(0, (rect.left - box.left) * width / box.width),
          right: Math.min(width, (rect.right - box.left) * width / box.width),
          bottom: Math.max(0, height - (rect.bottom - box.top) * height / box.height),
          top: Math.min(height, height - (rect.top - box.top) * height / box.height),
        }))
        .filter(rect => rect.right > rect.left && rect.top > rect.bottom);
      window.__cattasksCopperFrameVersion += 1;
      window.__cattasksCopperFrame = {
        components,
        protectedRects,
        width,
        height,
        draws: window.__cattasksCopperDraws,
        version: window.__cattasksCopperFrameVersion,
        ambientState: canvas.closest("[data-cattasks-ambient]")?.getAttribute("data-ambient-state"),
        canvasBox: {left: box.left, top: box.top, width: box.width, height: box.height},
      };
      window.__cattasksCopperCapture = false;
    };
    window.__cattasksCopperDraws = 0;
    window.__cattasksCopperLastDrawAt = performance.now();
    window.__cattasksCopperFrameVersion = 0;
    window.__cattasksReadCopperFrame = () => window.__cattasksCopperFrame;
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
        const original = prototype[method];
        if (!original) continue;
        prototype[method] = function (...args) {
          const value = original.apply(this, args);
          if (this.canvas?.closest("[data-cattasks-ambient]")) {
            window.__cattasksCopperDraws += 1;
            window.__cattasksCopperLastDrawAt = performance.now();
            if (window.__cattasksCopperCapture) queueMicrotask(() => capture(this.canvas));
          }
          return value;
        };
      }
    }
  });
}

async function renderedCopperFrame(page, expectedState) {
  const previousVersion = await page.evaluate(() => {
    window.__cattasksCopperCapture = true;
    return window.__cattasksCopperFrameVersion;
  });
  await page.waitForFunction(({version, state}) => {
    const frame = window.__cattasksCopperFrame;
    return window.__cattasksCopperFrameVersion > version && (!state || frame?.ambientState === state);
  }, {version: previousVersion, state: expectedState}, {timeout: 1_500});
  return page.evaluate(() => window.__cattasksReadCopperFrame());
}

function screenshotZonesForFrame(frame) {
  return copperFootprints(frame).map(footprint => ({
    left: frame.canvasBox.left + footprint.left * frame.canvasBox.width / frame.width,
    right: frame.canvasBox.left + footprint.right * frame.canvasBox.width / frame.width,
    top: frame.canvasBox.top + (frame.height - footprint.top) * frame.canvasBox.height / frame.height,
    bottom: frame.canvasBox.top + (frame.height - footprint.bottom) * frame.canvasBox.height / frame.height,
  }));
}

async function screenshotCopperFootprintsForZones(page, zones) {
  const screenshot = await page.screenshot({type: "png"});
  return page.evaluate(async ({image, zones: sourceZones}) => {
    const element = new Image();
    element.src = image;
    await element.decode();
    const canvas = document.createElement("canvas");
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    const context = canvas.getContext("2d", {willReadFrequently: true});
    context.drawImage(element, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const scaleX = canvas.width / innerWidth, scaleY = canvas.height / innerHeight;
    return sourceZones.map(zone => {
      const left = Math.max(0, Math.floor(zone.left * scaleX));
      const right = Math.min(canvas.width, Math.ceil(zone.right * scaleX));
      const top = Math.max(0, Math.floor(zone.top * scaleY));
      const bottom = Math.min(canvas.height, Math.ceil(zone.bottom * scaleY));
      let count = 0, hash = 2166136261;
      for (let y = top; y < bottom; y += 1) for (let x = left; x < right; x += 1) {
        const offset = (y * canvas.width + x) * 4;
        const [r, g, b, a] = pixels.subarray(offset, offset + 4);
        if (a < 55 || r < 120 || r < g * 1.28 || g < b * 1.1) continue;
        count += 1;
        hash = Math.imul(hash ^ (x + y * canvas.width), 16777619);
      }
      return {left, right, top, bottom, count, hash: hash >>> 0};
    });
  }, {image: `data:image/png;base64,${screenshot.toString("base64")}`, zones});
}

async function discoverCopperScreenshotZones(page) {
  const screenshot = await page.screenshot({type: "png"});
  return page.evaluate(async image => {
    const element = new Image();
    element.src = image;
    await element.decode();
    const canvas = document.createElement("canvas");
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    const context = canvas.getContext("2d", {willReadFrequently: true});
    context.drawImage(element, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const step = 2, columns = Math.ceil(canvas.width / step), rows = Math.ceil(canvas.height / step);
    const occupied = new Uint8Array(columns * rows);
    const copper = (r, g, b, a) => a >= 55 && r >= 120 && r >= g * 1.28 && g >= b * 1.1;
    for (let y = 0; y < rows; y += 1) for (let x = 0; x < columns; x += 1) {
      for (let sampleY = y * step; sampleY < Math.min(canvas.height, (y + 1) * step); sampleY += 1) {
        for (let sampleX = x * step; sampleX < Math.min(canvas.width, (x + 1) * step); sampleX += 1) {
          const offset = (sampleY * canvas.width + sampleX) * 4;
          if (copper(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) occupied[y * columns + x] = 1;
        }
      }
    }
    const protectedSelectors = [
      '[data-cattasks-workspace-content]', '[data-cattasks-header] h1', '[data-v146-task-number]',
      '[data-cattasks-header] button', "[aria-label='Task filters']", "[aria-labelledby='taskListTitle']",
      "[aria-labelledby='taskSolutionHeading']", "[aria-labelledby='taskOutputHeading']", '.monaco-editor',
      '#cattasks-theme-options', "[aria-controls='cattasks-theme-options']", "[aria-label='Pet feeding strip']", '[role=dialog]',
    ];
    const protectedRects = [...new Set(protectedSelectors.flatMap(selector => [...document.querySelectorAll(selector)]))]
      .map(node => node.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0);
    const overlapsProtected = component => protectedRects.some(rect => component.left < rect.right && component.right > rect.left && component.top < rect.bottom && component.bottom > rect.top);
    const components = [];
    for (let index = 0; index < occupied.length; index += 1) {
      if (!occupied[index]) continue;
      const queue = [index]; occupied[index] = 0;
      let cursor = 0, cells = 0, left = columns, right = 0, top = rows, bottom = 0;
      while (cursor < queue.length) {
        const current = queue[cursor++], x = current % columns, y = Math.floor(current / columns);
        cells += 1; left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
        for (const [nextX, nextY] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
          const next = nextY * columns + nextX;
          if (nextX >= 0 && nextX < columns && nextY >= 0 && nextY < rows && occupied[next]) {
            occupied[next] = 0; queue.push(next);
          }
        }
      }
      const component = {left: left * step / (canvas.width / innerWidth), right: (right + 1) * step / (canvas.width / innerWidth), top: top * step / (canvas.height / innerHeight), bottom: (bottom + 1) * step / (canvas.height / innerHeight), cells};
      if (component.cells >= 18 && component.right - component.left >= 12 && component.bottom - component.top >= 12 && !overlapsProtected(component)) components.push(component);
    }
    return components.sort((left, right) => right.cells - left.cells).slice(0, 2);
  }, `data:image/png;base64,${screenshot.toString("base64")}`);
}

function copperFootprints(frame) {
  return frame?.components ?? [];
}

function componentsOverlap(left, right) {
  return left.left < right.right && left.right > right.left && left.bottom < right.top && left.top > right.bottom;
}

function assertFootprintsClear(frame, label) {
  const footprints = copperFootprints(frame);
  assert.ok(footprints.length >= 2, `${label} renders both substantial Khorne creature footprints without counting sparks`);
  for (const footprint of footprints) {
    assert.equal(
      frame.protectedRects.some(rect => componentsOverlap(footprint, rect)),
      false,
      `${label} keeps copper creature footprint ${JSON.stringify(footprint)} clear of visible protected UI`,
    );
  }
  return footprints;
}

function localMaskSimilarity(left, right) {
  const rightMask = new Set(right.mask);
  let best = 0;
  for (let shiftX = -2; shiftX <= 2; shiftX += 1) for (let shiftY = -2; shiftY <= 2; shiftY += 1) {
    let common = 0;
    for (const point of left.mask) {
      const [x, y] = point.split(":").map(Number);
      if (rightMask.has(`${x + shiftX}:${y + shiftY}`)) common += 1;
    }
    best = Math.max(best, common / (left.mask.length + right.mask.length - common));
  }
  return best;
}

function hasMeaningfulPoseChange(before, after) {
  return before.some(initial => Math.max(...after.map(next => localMaskSimilarity(initial, next))) < .9);
}

async function waitForCopperFrame(page, label, predicate) {
  const deadline = Date.now() + 5_000;
  let latest;
  while (true) {
    const frame = await renderedCopperFrame(page);
    latest = frame;
    if (predicate(frame)) return frame;
    if (Date.now() >= deadline) assert.fail(`${label} did not reach the required rendered copper creature state: ${JSON.stringify(latest)}`);
    await page.waitForTimeout(80);
  }
}

async function freshPausedCopperCapture(page) {
  try {
    const frame = await renderedCopperFrame(page, "paused");
    assert.ok(
      copperFootprints(frame).length >= 2,
      `Khorne Motion keeps two fresh paused WebGL footprints after the appearance panel closes: ${JSON.stringify(frame)}`,
    );
    return {frame, zones: screenshotZonesForFrame(frame)};
  } catch (error) {
    const zones = await discoverCopperScreenshotZones(page);
    assert.ok(
      zones.length >= 2,
      `Khorne Motion has no fresh paused WebGL draw and its current composited screenshot has fewer than two creature footprints: ${JSON.stringify({error: String(error), zones})}`,
    );
    return {frame: null, zones};
  }
}

function screenshotSignature(footprints) {
  return footprints.map(({left, right, top, bottom, count, hash}) => `${left}:${right}:${top}:${bottom}:${count}:${hash}`).join("|");
}

async function liveKhorneBitmapTokens(page) {
  return page.evaluate(() => window.__cattasksAmbientBitmapTokens
    .filter(token => token.path.includes("/cattasks/ambient/khorne/") && !token.closed)
    .map(token => ({id: token.id, path: token.path})));
}

function assertRetainedTokens(expected, actual, label) {
  const liveIds = new Set(actual.map(token => token.id));
  for (const creature of ["scorpion", "juggernaut"]) {
    const initial = expected.filter(token => token.path.includes(`/khorne/${creature}/`));
    assert.ok(initial.length >= 1, `${label} begins with a live ${creature} ImageBitmap resource`);
    assert.ok(
      initial.some(token => liveIds.has(token.id)),
      `${label} retains one live ${creature} ImageBitmap resource through its natural action boundary: ${JSON.stringify({initial, actual})}`,
    );
  }
}

async function assertCopperMotionToggle(page) {
  const beforePause = await waitForCopperFrame(
    page,
    "Khorne Motion before pause",
    frame => copperFootprints(frame).length >= 2,
  );
  const appearance = await openAppearance(page);
  const motion = appearance.getByRole("button", {name: "Motion", exact: true});
  await motion.click();
  assert.equal(await motion.getAttribute("aria-pressed"), "false", "Motion control reports that the Khorne scene is paused");
  await page.waitForFunction(() => document.querySelector("[data-cattasks-ambient]")?.getAttribute("data-ambient-state") === "paused");
  await page.keyboard.press("Escape");
  await appearance.waitFor({state: "hidden"});
  await page.waitForTimeout(80);
  const pausedCapture = await freshPausedCopperCapture(page);
  const pausedTokens = await liveKhorneBitmapTokens(page);
  assertRetainedTokens(pausedTokens, pausedTokens, "fresh paused Khorne Motion");
  await page.waitForTimeout(800);
  const paused = await screenshotCopperFootprintsForZones(page, pausedCapture.zones);
  assert.ok(
    paused.every(footprint => footprint.count >= 24),
    `Khorne Motion keeps both live creature footprints visible after the appearance panel closes: ${JSON.stringify(paused)}`,
  );
  await page.waitForTimeout(550);
  const stablePause = await screenshotCopperFootprintsForZones(page, pausedCapture.zones);
  assert.ok(
    screenshotSignature(stablePause) === screenshotSignature(paused),
    "Khorne Motion keeps the same visible footprint and placement for 0.5 seconds after the panel closes",
  );
  assertRetainedTokens(pausedTokens, await liveKhorneBitmapTokens(page), "settled paused Khorne Motion");

  const resumedAppearance = await openAppearance(page);
  const resumedMotion = resumedAppearance.getByRole("button", {name: "Motion", exact: true});
  await resumedMotion.click();
  assert.equal(await resumedMotion.getAttribute("aria-pressed"), "true", "Motion control reports that the Khorne scene resumed");
  await page.waitForFunction(() => document.querySelector("[data-cattasks-ambient]")?.getAttribute("data-ambient-state") === "running");
  await page.waitForTimeout(150);
  assertRetainedTokens(pausedTokens, await liveKhorneBitmapTokens(page), "initial resumed Khorne Motion");
  const resumed = await waitForCopperFrame(
    page,
    "Khorne Motion resumed",
    frame => copperFootprints(frame).length >= 2,
  );
  const moved = await waitForCopperFrame(
    page,
    "Khorne Motion resumed movement",
    frame => copperFootprints(frame).length >= 2 && hasMeaningfulPoseChange(copperFootprints(resumed), copperFootprints(frame)),
  );
  assert.ok(hasMeaningfulPoseChange(copperFootprints(resumed), copperFootprints(moved)), "resumed Khorne Motion advances a visible creature pose beyond rigid translation");
  assert.ok(copperFootprints(beforePause).length >= 2, "Khorne pause control begins with two visible creature footprints");
}
async function waitForAll(page, received, expected, label) {
  const deadline = Date.now() + 20_000;
  while (!expected.every(({path}) => received.has(path))) {
    if (Date.now() > deadline) {
      assert.fail(`${label} did not reach every approved action sheet in 20 seconds`);
    }
    await page.waitForTimeout(50);
  }
}

async function waitForUploads(page, expected, label) {
  const deadline = Date.now() + 20_000;
  while (true) {
    const uploads = await page.evaluate(() => [...window.__cattasksAmbientGpuUploads]);
    if (expected.every(({path}) => uploads.includes(path))) return;
    if (Date.now() > deadline) {
      assert.fail(`${label} did not upload every approved action sheet through AmbientCanvas WebGL in 20 seconds`);
    }
    await page.waitForTimeout(50);
  }
}

function observe(page) {
  const received = new Map();
  const requested = [];
  const handler = response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/cattasks/ambient/")) received.set(url.pathname, response);
  };
  const request = request => requested.push(new URL(request.url()));
  page.on("response", handler);
  page.on("request", request);
  return {
    received,
    requested,
    dispose() {
      page.off("response", handler);
      page.off("request", request);
    },
  };
}

async function waitForHeldRoutes(page, held, expectedCount, label) {
  const deadline = Date.now() + 6_000;
  while (held.length < expectedCount) {
    if (Date.now() >= deadline) assert.fail(`${label} did not reach both held idle requests`);
    await page.waitForTimeout(50);
  }
}

async function assertReducedMotionIdleInitialization(browser) {
  const context = await browser.newContext({viewport: {width: 390, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const expected = paths("khorne").filter(item => item.action === "idle");
  const held = [];
  let released = false;
  let releaseHeld;
  const heldGate = new Promise(resolve => { releaseHeld = resolve; });
  const release = () => {
    if (!released) {
      released = true;
      releaseHeld();
    }
  };
  const diagnostics = diagnosticsFor(page);
  const seen = observe(page);
  try {
    await page.route(url => expected.some(item => new URL(url).pathname === item.path), async route => {
      held.push(route);
      await heldGate;
      try { await route.continue(); } catch { /* Context cleanup can abort a held route. */ }
    });
    await installAmbientGpuProbe(page);
    await installCopperFramebufferProbe(page);
    await prepare(page);
    await page.evaluate(() => document.fonts.ready);
    await chooseTheme(page, "Khorne");
    await page.waitForFunction(() => {
      const root = document.querySelector("[data-cattasks-ambient]");
      return root?.getAttribute("data-ambient-theme") === "khorne"
        && root.getAttribute("data-ambient-state") === "paused"
        && document.fonts.status === "loaded"
        && window.__cattasksCopperDraws > 0
        && performance.now() - window.__cattasksCopperLastDrawAt >= 1_600;
    }, undefined, {timeout: 10_000});
    await waitForHeldRoutes(page, held, expected.length, "reduced-motion Khorne");
    assert.deepEqual(
      await page.evaluate(() => [...window.__cattasksAmbientGpuUploads]),
      [],
      "held reduced-motion Khorne idle sheets have not reached the GPU before release",
    );

    release();
    await waitForAll(page, seen.received, expected, "reduced-motion Khorne");
    for (const item of expected) {
      const response = seen.received.get(item.path);
      assert.equal(response.status(), 200, `${item.path} is released from the held real route`);
      assert.equal(createHash("sha256").update(await response.body()).digest("hex"), item.hash, `${item.path} keeps its approved idle bytes`);
    }
    await waitForUploads(page, expected, "reduced-motion Khorne");
    const {draws: baselineDraws, idleTokens} = await page.evaluate(() => ({
      draws: window.__cattasksCopperDraws,
      idleTokens: window.__cattasksAmbientBitmapTokens
        .filter(token => !token.closed && /\/cattasks\/ambient\/khorne\/(?:scorpion|juggernaut)\/idle\.png$/.test(token.path))
        .map(token => token.path),
    }));
    assert.deepEqual(idleTokens.sort(), expected.map(item => item.path).sort(), "reduced-motion Khorne retains both uploaded authored idle ImageBitmaps");
    const baselineUploads = await page.evaluate(() => [...window.__cattasksAmbientGpuUploadLog]);
    assert.deepEqual(
      [...new Set(baselineUploads.map(upload => upload.path))].sort(),
      expected.map(item => item.path).sort(),
      "reduced-motion Khorne uploads only the two held idle actions",
    );
    await page.waitForTimeout(700);
    const settled = await page.evaluate(() => ({
      draws: window.__cattasksCopperDraws,
      uploads: window.__cattasksAmbientGpuUploadLog.map(upload => upload.path),
      state: document.querySelector("[data-cattasks-ambient]")?.getAttribute("data-ambient-state"),
    }));
    assert.equal(settled.state, "paused", "reduced-motion Khorne remains paused after idle initialization");
    assert.equal(settled.draws, baselineDraws, "reduced-motion Khorne makes no later action draw after its authored idle bodies settle");
    assert.deepEqual([...new Set(settled.uploads)].sort(), expected.map(item => item.path).sort(), "reduced-motion Khorne makes no later action-sheet upload");
    assertDiagnostics(diagnostics);
  } finally {
    release();
    seen.dispose();
    await context.close();
  }
}

test("themed creature action sheets are real, byte-identified, route-safe and Motion-controlled", {timeout: 150_000}, async () => {
  const browser = await playwright.chromium.launch({channel: "chrome", headless: true});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  const page = await context.newPage();
  const diagnostics = diagnosticsFor(page);
  const seen = observe(page);
  try {
    await installAmbientGpuProbe(page);
    await installCopperFramebufferProbe(page);
    await prepare(page);

    for (const theme of Object.keys(assets)) {
      await page.setViewportSize({width: 1440, height: 900});
      await chooseTheme(page, theme[0].toUpperCase() + theme.slice(1));
      const expected = paths(theme);

      await waitForAll(page, seen.received, expected, `${theme} Task`);
      for (const item of expected) {
        const response = seen.received.get(item.path);
        assert.equal(response.status(), 200, `${item.path} reaches the browser`);
        assert.equal(
          createHash("sha256").update(await response.body()).digest("hex"),
          item.hash,
          `${item.path} is the approved authored action`,
        );
      }
      await waitForUploads(page, expected, `${theme} Task`);

      if (theme === "khorne") {
        assert.ok(
          expected.some(item => item.path.includes("scorpion")),
          "the independently selected Khorne contract explicitly observes Scorpion",
        );
        const frames = [];
        for (let i = 0; i < 3; i += 1) {
          frames.push(await waitForCopperFrame(page, "Khorne Task", frame => copperFootprints(frame).length >= 2));
        }
        assert.ok(
          frames.every(frame => copperFootprints(frame).every(footprint => footprint.cells >= 18 && footprint.width >= 12 && footprint.height >= 12)),
          "Khorne Task paints substantial connected copper creature silhouettes rather than sparse embers",
        );
        assert.ok(
          frames.slice(1).some((frame, index) => hasMeaningfulPoseChange(copperFootprints(frames[index]), copperFootprints(frame))),
          "Khorne Task advances a tracked substantial creature pose after GPU upload beyond rigid translation",
        );
      }

      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      const host = page.locator("[data-cattasks-ambient]");
      assert.equal(await host.locator("canvas").count(), 1, `${theme} keeps exactly one canvas after real catalogue navigation`);
      if (theme === "khorne") {
        assert.ok(
          copperFootprints(await waitForCopperFrame(page, "Khorne All tasks", frame => copperFootprints(frame).length >= 2)).length >= 2,
          "Khorne All tasks retains two substantial visible creature silhouettes",
        );
      }

      await page.getByRole("button", {name: "Back to task", exact: true}).click();
      await page.locator(".monaco-editor").first().waitFor({state: "visible"});
      await page.setViewportSize({width: 390, height: 900});
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
        true,
        `${theme} compact Task has no horizontal document spill`,
      );
      if (theme === "khorne") {
        assertFootprintsClear(
          await waitForCopperFrame(page, "390px Khorne Task", frame => copperFootprints(frame).length >= 2),
          "390px Khorne Task",
        );
        await page.getByRole("button", {name: "All tasks", exact: true}).click();
        await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
        assertFootprintsClear(
          await waitForCopperFrame(page, "390px Khorne All tasks", frame => copperFootprints(frame).length >= 2),
          "390px Khorne All tasks",
        );
        await assertCopperMotionToggle(page);
        await page.getByRole("button", {name: "Back to task", exact: true}).click();
        await page.locator(".monaco-editor").first().waitFor({state: "visible"});
      }

      await page.setViewportSize({width: 430, height: 900});
      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      assert.equal(await host.locator("canvas").count(), 1, `${theme} compact All tasks retains one canvas`);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
        true,
        `${theme} compact All tasks has no horizontal document spill`,
      );

      await page.getByRole("button", {name: "Back to task", exact: true}).click();
      await page.locator(".monaco-editor").first().waitFor({state: "visible"});
    }

    await assertReducedMotionIdleInitialization(browser);

    const appearance = await openAppearance(page);
    const motion = appearance.getByRole("button", {name: "Motion", exact: true});
    await motion.click();
    assert.equal(await motion.getAttribute("aria-pressed"), "false", "Motion control still pauses themed scene");
    assert.equal(
      seen.requested.some(url => url.pathname.endsWith("/nurgle/puzan/turn.png") && !url.searchParams.has("revision")),
      false,
      "new Nurgle controller never requests the retired unversioned Puzan turn key",
    );
    assert.equal(
      seen.requested.some(url => url.pathname.endsWith("/nurgle/mokhovik/turn.png") && !url.searchParams.has("revision")),
      false,
      "new Nurgle controller never requests the retired unversioned Mokhovik turn key",
    );
    assertDiagnostics(diagnostics);
  } finally {
    seen.dispose();
    await context.close();
    await browser.close();
  }
});
