const assert = require("node:assert/strict");
const test = require("node:test");
const { chromium } = require("playwright");
const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl)
  throw new Error(
    "TIMETAG_E2E_URL must name an isolated TimeTag browser target.",
  );
const target = new URL(baseUrl);
if (
  !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
  target.port === "3003" ||
  target.username ||
  target.password ||
  target.pathname !== "/"
)
  throw new Error(
    "TIMETAG_E2E_URL must be a credential-free isolated loopback root and must not target port 3003.",
  );

const accountA = {
  id: "f1a00000-0000-4000-8000-000000000001",
  name: "Account A",
  email: "account-a@example.test",
  emailVerified: true,
};
const accountB = {
  id: "f1b00000-0000-4000-8000-000000000002",
  name: "Account B",
  email: "account-b@example.test",
  emailVerified: true,
};
function task(id, title) {
  return {
    id,
    title,
    workspace: "work",
    status: "active",
    timerMode: "duration",
    remainingSec: 1500,
    originalDurationSec: 1500,
    timerStatus: "idle",
    timerControls: {
      autoStart: false,
      autoPlay: false,
      autoReset: false,
      allowOverdue: false,
    },
    reminders: [],
    createdAt: "2035-01-01T00:00:00.000Z",
    updatedAt: "2035-01-01T00:00:00.000Z",
  };
}
function remoteTask(taskRecord) {
  const { reminders, ...payload } = taskRecord;
  return payload;
}
function currentBody(account, sessionProof, sync = true) {
  return {
    account,
    capabilities: { passwordReset: false, sessionProof, sync },
  };
}
function success(request, { changes = [] } = {}) {
  return {
    protocolVersion: 1,
    requestId: request.requestId,
    expectedUid: request.expectedUid,
    deviceId: request.deviceId,
    cursor: `cursor-${request.requestId}`,
    changes,
    acknowledgements: request.operations.map((operation, index) => ({
      operationId: operation.operationId,
      entityId: operation.entityId,
      revision: index + 1,
    })),
    conflicts: [],
    rejected: [],
    ...(request.transferId ? { transferId: request.transferId } : {}),
  };
}
function deferred(label, timeoutMs = 6_000) {
  let resolve;
  let timeout;
  const promise = new Promise((done, fail) => {
    timeout = setTimeout(
      () => fail(new Error(`fixture response timed out: ${label}`)),
      timeoutMs,
    );
    resolve = (value) => {
      clearTimeout(timeout);
      done(value);
    };
  });
  return { promise, resolve };
}
async function transfer(page, language, action = "move") {
  const dialog = page.locator(
    'dialog[aria-labelledby="timetag-sync-transfer-title"]',
  );
  await dialog.waitFor({ state: "visible" });
  await dialog
    .getByRole("button", {
      name:
        action === "later"
          ? language === "ru"
            ? /Позже/i
            : /Later/i
          : language === "ru"
            ? /Перенести/i
            : /Move data/i,
    })
    .click();
}

async function withPage(
  run,
  {
    language = "en",
    initial = currentBody(accountA, "firebase-production-v1"),
    reply: initialReply = (request) => ({
      status: 200,
      body: success(request),
    }),
  } = {},
) {
  const browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? {
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
          headless: true,
        }
      : { channel: "chrome", headless: true },
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: language === "ru" ? "ru-RU" : "en-US",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const currentCalls = [],
    syncCalls = [],
    httpFailures = [],
    pageErrors = [],
    consoleErrors = [],
    failedRequests = [];
  let current = initial;
  let reply = initialReply;
  let expectedConsoleFailureStatus = null;
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error")
      consoleErrors.push({
        text: message.text(),
        location: message.location(),
      });
  });
  page.on("requestfailed", (request) =>
    failedRequests.push(
      `${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText ?? "unknown"}`,
    ),
  );
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.status() >= 400)
      httpFailures.push(
        `${response.request().method()} ${url.pathname}${url.search} ${response.status()}`,
      );
  });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      await route.abort("blockedbyclient");
    else await route.continue();
  });
  await page.addInitScript(
    ({ snapshot, selectedLanguage }) => {
      if (localStorage.getItem("timetag-session-boundary-seeded") === "1")
        return;
      localStorage.setItem("timetag-session-boundary-seeded", "1");
      localStorage.setItem("timetag-language", selectedLanguage);
      localStorage.setItem("timetag-tasks", JSON.stringify(snapshot));
    },
    {
      selectedLanguage: language,
      snapshot: {
        formatVersion: 2,
        tasks: [task("guest-f1", "Guest recovery label")],
        reminders: [],
        todos: [],
      },
    },
  );
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function setSessionBoundaryStorageItem(key, value) {
      if (
        window.__timetagSessionBoundaryFailSyncStorage === true &&
        typeof key === "string" &&
        key.startsWith("timetag-sync-v1:")
      )
        throw new DOMException("fixture sync storage failure", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (path === "/api/account/current") {
      currentCalls.push({
        header: await request.headerValue("X-TimeTag-Session-Contract"),
      });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(current),
      });
      return;
    }
    if (path === "/api/account/sync") {
      const body = request.postDataJSON();
      syncCalls.push(body);
      const result = await reply(body, current);
      await route.fulfill({
        status: result.status,
        contentType: "application/json",
        body: JSON.stringify(result.body),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });
  try {
    const observedCurrent = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/account/current",
    );
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await observedCurrent;
    await page
      .getByRole("textbox", {
        name: language === "ru" ? "Добавить задачу" : "Add task",
        exact: true,
      })
      .waitFor();
    assert.deepEqual(
      currentCalls.map((call) => call.header),
      currentCalls.map(() => "1"),
      "the account boundary negotiates X-TimeTag-Session-Contract: 1 before any sync fixture runs",
    );
    await run({
      page,
      currentCalls,
      syncCalls,
      httpFailures,
      setCurrent: (value) => {
        current = value;
      },
      setExpectedConsoleFailureStatus: (status) => {
        expectedConsoleFailureStatus = status;
      },
      setSyncStorageFailure: (enabled) =>
        page.evaluate((value) => {
          window.__timetagSessionBoundaryFailSyncStorage = value;
        }, enabled),
      language,
    });
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join("\n")}`);
    if (expectedConsoleFailureStatus === null)
      assert.deepEqual(
        consoleErrors,
        [],
        `console errors: ${consoleErrors.map((error) => error.text).join("\n")}`,
      );
    else {
      assert.equal(
        consoleErrors.length,
        1,
        `only one Chrome failed-resource diagnostic is expected: ${consoleErrors.map((error) => error.text).join("\n")}`,
      );
      assert.match(
        consoleErrors[0].text,
        new RegExp(
          `Failed to load resource: the server responded with a status of ${expectedConsoleFailureStatus}`,
        ),
      );
      assert.equal(
        consoleErrors[0].location.url,
        new URL("/api/account/sync", baseUrl).toString(),
        "the sole Chrome failed-resource diagnostic identifies the exact rejected sync URL",
      );
    }
    assert.deepEqual(
      failedRequests,
      [],
      `failed requests: ${failedRequests.join("\n")}`,
    );
  } finally {
    await context.close();
    await browser.close();
  }
}

test("explicit verified local, Firebase dev, and Firebase production contracts allow the same V2 guest transfer protocol", async (t) => {
  for (const sessionProof of [
    "local-v1",
    "firebase-dev-v1",
    "firebase-production-v1",
  ])
    await t.test(sessionProof, async () => {
      await withPage(
        async ({ page, currentCalls, syncCalls, language }) => {
          const transferred = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/sync" &&
              response.status() === 200,
          );
          await transfer(page, language);
          await transferred;
          assert.deepEqual(
            currentCalls.map((call) => call.header),
            currentCalls.map(() => "1"),
            "every session read negotiates contract version 1",
          );
          const transfers = syncCalls.filter(
            (request) => typeof request.transferId === "string",
          );
          assert.equal(
            transfers.length,
            1,
            "exactly one confirmed transfer follows the automatic bootstrap pull",
          );
          assert.equal(
            transfers[0].expectedUid,
            accountA.id,
            "transfer request uses the opaque verified UID",
          );
          assert.match(
            transfers[0].deviceId,
            /\S/,
            "transfer request carries a concrete deviceId",
          );
          assert.equal(
            transfers[0].operations.some(
              (operation) =>
                operation.entity === "task" &&
                operation.entityId === "guest-f1" &&
                operation.payload?.title === "Guest recovery label",
            ),
            true,
            "the V2 guest task and its visible label are carried in the protocol request",
          );
        },
        { initial: currentBody(accountA, sessionProof, true) },
      );
    });
});

test("missing, unknown, unverified, empty-UID, and sync-disabled contracts deny before the transfer dialog or private request", async (t) => {
  for (const [name, initial] of [
    [
      "missing proof",
      { account: accountA, capabilities: { passwordReset: false, sync: true } },
    ],
    ["unknown proof", currentBody(accountA, "unknown-v1", true)],
    ["sync false", currentBody(accountA, "firebase-production-v1", false)],
    [
      "unverified",
      currentBody(
        { ...accountA, emailVerified: false },
        "firebase-production-v1",
        true,
      ),
    ],
    [
      "empty UID",
      currentBody({ ...accountA, id: "" }, "firebase-production-v1", true),
    ],
  ])
    await t.test(name, async () => {
      await withPage(
        async ({ page, currentCalls, syncCalls }) => {
          assert.deepEqual(
            currentCalls.map((call) => call.header),
            currentCalls.map(() => "1"),
            "denied session still negotiates the current contract",
          );
          const dialog = page.locator(
            'dialog[aria-labelledby="timetag-sync-transfer-title"]',
          );
          assert.equal(
            await dialog.count(),
            1,
            "the mounted dialog shell remains a single DOM node",
          );
          assert.equal(
            await dialog.evaluate((element) => element.open),
            false,
            "denied session leaves the mounted transfer dialog closed and non-actionable",
          );
          assert.deepEqual(
            syncCalls,
            [],
            "denied session cannot send private sync traffic",
          );
        },
        { initial },
      );
    });
});

test("a successful production projection then 401/403 mutation rejection clears it without reload, preserves the UID operation, and only same-user reauth retries it", async (t) => {
  for (const scenario of [
    {
      name: "401 English",
      language: "en",
      status: 401,
      body: { code: "UNAUTHENTICATED" },
    },
    {
      name: "403 Russian malformed body",
      language: "ru",
      status: 403,
      body: { malformed: true },
    },
  ])
    await t.test(scenario.name, async () => {
      const remote = task("private-remote-a", "Account A private remote task");
      const sentinel = task(
        "private-sentinel-a",
        "Account A untouched private sentinel",
      );
      const storageEdit = task(
        "private-storage-edit-a",
        "Account A independent storage edit",
      );
      let phase = "bootstrap";
      let rejectedOperationId;
      const deniedResponse = deferred(`Account A ${scenario.status} denial`);
      const reply = (request) => {
        if (
          phase === "bootstrap" &&
          request.operations.length === 0 &&
          request.transferId === undefined
        ) {
          phase = "edit";
          return {
            status: 200,
            body: success(request, {
              changes: [
                {
                  entity: "task",
                  entityId: remote.id,
                  revision: 9,
                  deleted: false,
                  payload: remoteTask(remote),
                },
                {
                  entity: "task",
                  entityId: sentinel.id,
                  revision: 10,
                  deleted: false,
                  payload: remoteTask(sentinel),
                },
                {
                  entity: "task",
                  entityId: storageEdit.id,
                  revision: 11,
                  deleted: false,
                  payload: remoteTask(storageEdit),
                },
              ],
            }),
          };
        }
        if (phase === "edit") {
          const operation = request.operations.find(
            (candidate) =>
              candidate.entity === "task" &&
              candidate.entityId === remote.id &&
              candidate.kind === "upsert" &&
              candidate.payload?.status === "done",
          );
          assert.ok(
            operation,
            "editing visible remote task sends its exact UID-bound pending operation",
          );
          rejectedOperationId = operation.operationId;
          phase = "reauth";
          return deniedResponse.promise;
        }
        if (phase === "reauth") return { status: 200, body: success(request) };
        throw new Error(`unexpected sync phase ${phase}`);
      };
      await withPage(
        async ({
          page,
          syncCalls,
          httpFailures,
          setCurrent,
          setExpectedConsoleFailureStatus,
          setSyncStorageFailure,
          language,
        }) => {
          await transfer(page, language, "later");
          await page.getByText(remote.title, { exact: true }).waitFor();
          await page.getByText(sentinel.title, { exact: true }).waitFor();
          await page.getByText(storageEdit.title, { exact: true }).waitFor();
          const row = page
            .getByText(remote.title, { exact: true })
            .locator("xpath=ancestor::div[@data-timer-mode][1]");
          const rejected = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/sync" &&
              response.status() === scenario.status,
          );
          const deniedRequest = page.waitForRequest(
            (request) =>
              new URL(request.url()).pathname === "/api/account/sync" &&
              request
                .postDataJSON()
                .operations.some(
                  (operation) => operation.entityId === remote.id,
                ),
          );
          await row
            .getByRole("button", {
              name: language === "ru" ? "Отметить выполненной" : "Mark as done",
              exact: true,
            })
            .click();
          await deniedRequest;
          await setSyncStorageFailure(true);
          const storageEditRow = page
            .getByText(storageEdit.title, { exact: true })
            .locator("xpath=ancestor::div[@data-timer-mode][1]");
          await storageEditRow
            .getByRole("button", {
              name: language === "ru" ? "Отметить выполненной" : "Mark as done",
              exact: true,
            })
            .click();
          deniedResponse.resolve({ status: scenario.status, body: scenario.body });
          await rejected;
          await page
            .getByText(remote.title, { exact: true })
            .waitFor({ state: "hidden" });
          await page
            .getByText(sentinel.title, { exact: true })
            .waitFor({ state: "hidden" });
          await page
            .getByText(storageEdit.title, { exact: true })
            .waitFor({ state: "hidden" });
          const storageWarningText =
            language === "ru"
              ? "Не удалось сохранить изменения. Не закрывайте вкладку и повторите попытку."
              : "Changes could not be saved. Keep this tab open and try again.";
          const storageWarning = page
            .getByRole("alert")
            .filter({ hasText: storageWarningText });
          await storageWarning.waitFor();
          assert.equal(
            (await storageWarning.textContent())?.trim(),
            storageWarningText,
            "the storage-recovery warning remains exact and visible after the authorization denial clears every private projection row",
          );
          await setSyncStorageFailure(false);
          setExpectedConsoleFailureStatus(scenario.status);
          const durable = await page
            .waitForFunction(
              ({ uid, operationId }) => {
                const raw = localStorage.getItem(
                  `timetag-sync-v1:${encodeURIComponent(uid)}`,
                );
                if (!raw) return false;
                try {
                  return (
                    JSON.parse(raw).pending?.some(
                      (operation) => operation.operationId === operationId,
                    ) || false
                  );
                } catch {
                  return false;
                }
              },
              { uid: accountA.id, operationId: rejectedOperationId },
            )
            .then((handle) => handle.jsonValue());
          assert.equal(
            durable,
            true,
            "the rejected Account A edit remains in Account A durable pending state",
          );
          const guest = await page.evaluate(() =>
            JSON.parse(localStorage.getItem("timetag-tasks")),
          );
          assert.equal(
            guest.tasks.some((item) => item.id === "guest-f1"),
            true,
            "failed account sync preserves the recoverable guest snapshot",
          );
          setCurrent(currentBody(accountB, "firebase-production-v1", true));
          const currentB = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/current",
          );
          const syncedB = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/sync" &&
              response.status() === 200 &&
              response.request().postDataJSON().expectedUid === accountB.id,
          );
          await page.reload({ waitUntil: "domcontentloaded" });
          await currentB;
          await syncedB;
          await page
            .getByText(remote.title, { exact: true })
            .waitFor({ state: "hidden" });
          const bState = JSON.parse(
            await page.evaluate(
              (uid) =>
                localStorage.getItem(
                  `timetag-sync-v1:${encodeURIComponent(uid)}`,
                ),
              accountB.id,
            ),
          );
          assert.equal(
            bState.uid,
            accountB.id,
            "Account B receives its own durable envelope",
          );
          assert.deepEqual(
            bState.pending,
            [],
            "Account B receives no Account A pending operation",
          );
          assert.equal(
            bState.snapshot.tasks.some(
              (item) => item.id === remote.id || item.id === sentinel.id,
            ),
            false,
            "Account B receives no Account A private projection",
          );
          setCurrent(currentBody(accountA, "firebase-production-v1", true));
          const retried = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/sync" &&
              response.status() === 200 &&
              response
                .request()
                .postDataJSON()
                .operations.some(
                  (operation) => operation.operationId === rejectedOperationId,
                ),
          );
          const currentA = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/account/current",
          );
          await page.reload({ waitUntil: "domcontentloaded" });
          await currentA;
          await retried;
          const retry = syncCalls
            .at(-1)
            .operations.find(
              (operation) => operation.operationId === rejectedOperationId,
            );
          assert.ok(
            retry,
            "same-user reauthentication retries exactly the original pending operation",
          );
          assert.equal(
            retry.entityId,
            remote.id,
            "same-user retry remains bound to original private entity",
          );
          assert.deepEqual(
            httpFailures,
            [`POST /api/account/sync ${scenario.status}`],
            "the declared authorization response remains the sole HTTP failure after B isolation and A reauthentication",
          );
        },
        { language: scenario.language, reply },
      );
    });
});
