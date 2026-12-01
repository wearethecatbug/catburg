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
    if (originalBitmap) window.createImageBitmap = async function (...args) {
      const bitmap = await originalBitmap.apply(this, args);
      const path = blobs.get(args[0]);
      if (path) bitmaps.set(bitmap, path);
      return bitmap;
    };
    window.__cattasksAmbientGpuUploads = new Set();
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
              if (path) window.__cattasksAmbientGpuUploads.add(path);
            }
          }
          return value;
        };
      }
    }
  });
}

async function renderedCopperFrame(page) {
  await page.evaluate(() => { window.__cattasksCopperFrame = undefined; window.__cattasksCopperCapture = true; });
  await page.waitForTimeout(180);
  return page.evaluate(() => window.__cattasksCopperFrame);
}

async function installCopperFramebufferProbe(page) {
  await page.addInitScript(() => {
    const capture = canvas => {
      if (!window.__cattasksCopperCapture || !canvas.closest("[data-cattasks-ambient]")) return;
      const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
      if (!gl || gl.getParameter(gl.FRAMEBUFFER_BINDING) || gl.drawingBufferWidth * gl.drawingBufferHeight > 2_400_000) return;
      const {drawingBufferWidth: width, drawingBufferHeight: height} = gl;
      const pixels = new Uint8Array(width * height * 4);
      try { gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels); } catch { return; }
      let hash = 2166136261, count = 0;
      for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
        const offset = (y * width + x) * 4, r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2], a = pixels[offset + 3];
        if (a < 55 || r < 120 || r < g * 1.28 || g < b * 1.1) continue;
        count++; hash = Math.imul(hash ^ (r + 3 * g + 7 * b + 11 * a + x + y), 16777619);
      }
      // Khorne embers are sparse points.  A real authored body contributes a
      // broad copper footprint wherever responsive placement chooses to put it.
      window.__cattasksCopperFrame = {count, hash: hash >>> 0};
      window.__cattasksCopperCapture = false;
    };
    for (const prototype of [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype]) {
      if (!prototype) continue;
      for (const method of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
        const original = prototype[method];
        if (!original) continue;
        prototype[method] = function (...args) {
          const value = original.apply(this, args);
          if (window.__cattasksCopperCapture && this.canvas?.closest("[data-cattasks-ambient]")) queueMicrotask(() => capture(this.canvas));
          return value;
        };
      }
    }
  });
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
        for (let i = 0; i < 3; i += 1) frames.push(await renderedCopperFrame(page));
        assert.ok(
          frames.every(frame => frame?.count > 24),
          "Khorne Task paints a substantial copper authored creature body, not only retained embers",
        );
        assert.ok(
          new Set(frames.map(frame => frame.hash)).size > 1,
          "Khorne Task advances a composited creature frame after GPU upload",
        );
      }

      await page.getByRole("button", {name: "All tasks", exact: true}).click();
      await page.getByRole("heading", {name: "All tasks", exact: true}).waitFor();
      const host = page.locator("[data-cattasks-ambient]");
      assert.equal(await host.locator("canvas").count(), 1, `${theme} keeps exactly one canvas after real catalogue navigation`);
      if (theme === "khorne") {
        assert.ok((await renderedCopperFrame(page))?.count > 24, "Khorne All tasks retains visible copper creature paint");
      }

      await page.getByRole("button", {name: "Back to task", exact: true}).click();
      await page.locator(".monaco-editor").first().waitFor({state: "visible"});
      await page.setViewportSize({width: 390, height: 900});
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
        true,
        `${theme} compact Task has no horizontal document spill`,
      );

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
