const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright');

const origin = new URL(process.env.TIMETAG_E2E_URL ?? 'about:blank');
if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
    || !origin.port || origin.port === '3003' || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash) {
  throw new Error('TIMETAG_E2E_URL must be a disposable HTTP loopback root on an explicit port other than 3003.');
}

const owner = { id: 'order-browser-owner', name: 'Order fixture', email: 'order@example.test', emailVerified: true };
const otherOwner = { ...owner, id: 'order-browser-other', name: 'Second order fixture', email: 'other-order@example.test' };
const stateKey = `timetag-sync-v1:${owner.id}`;
const orderKey = `timetag-task-order-v1:${owner.id}`;
const syncUrl = new URL('/api/account/sync', origin).href;
const epoch = '2035-01-01T00:00:00.000Z';
const en = {
  language: 'en', composer: 'Add task', results: 'Matching tasks', sort: /^Sort(?: tasks)?:/,
  manual: 'My order', edit: 'Edit order…', move: 'Move task', grip: 'Move task: ',
  up: 'Move up', down: 'Move down', done: 'Done', review: 'Review previous order',
  previous: 'Use previous order', device: 'Use device order', account: 'Use account order', retry: 'Retry',
  synchronized: /^Manual order [^.]*sync[^.]*(?:account|devices)\.$/i,
  local: 'In guest mode, manual order stays in this browser only.',
};
const ru = {
  language: 'ru', composer: 'Добавить задачу', results: 'Найденные задачи', sort: /^Сортировка(?: задач)?:/,
  manual: 'Вручную', edit: 'Изменить порядок…', move: 'Переместить задачу', grip: 'Переместить задачу: ',
  up: 'Переместить выше', down: 'Переместить ниже', done: 'Готово', review: 'Посмотреть прежний порядок',
  previous: 'Применить прежний порядок', device: 'Выбрать порядок устройства', account: 'Выбрать порядок аккаунта', retry: 'Повторить',
  synchronized: /^Ручной порядок [^.]*синхрон[^.]*(?:аккаунт|устройств)[^.]*\.$/i,
  local: 'В гостевом режиме ручной порядок сохраняется только в этом браузере.',
};

function task(id, { title = `Order ${id}`, workspace = 'work' } = {}) {
  return {
    id, title, workspace, status: 'active', timerMode: 'duration',
    remainingSec: 1500, originalDurationSec: 1500, timerStatus: 'idle',
    timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt: epoch, updatedAt: epoch,
  };
}

// The isolated transport fixture commits only a matching CAS to existing live slots.
// It deliberately knows nothing about local intent, merge, prompts or UI projection.
function accountServer(tasks, initialOrder = tasks.map(({ id }) => id), initialized = true) {
  let ids = [...initialOrder];
  let orderRevision = initialized ? 10 : 0;
  let entityRevision = 0;
  const records = new Map();
  const lifetimes = new Map();
  const removed = new Map();
  const receipts = new Map();
  function put(id, payload, deleted = false) {
    if (!lifetimes.has(id) && !deleted) lifetimes.set(id, entityRevision + 1);
    const firstLiveRevision = lifetimes.get(id);
    const record = { entity: 'task', entityId: id, revision: ++entityRevision, deleted,
      ...(deleted ? {} : { payload, firstLiveRevision }) };
    records.set(id, record);
    return record;
  }
  for (const { id, reminders, ...payload } of [...tasks].sort((a, b) => a.id.localeCompare(b.id))) put(id, { id, ...payload });

  function exchange(request, headers, omitOrder = false) {
    assert.equal(request.protocolVersion, 1);
    assert.equal(typeof request.requestId, 'string');
    assert.ok(request.deviceId);
    const optedIn = headers['x-timetag-task-order'] === '1';
    if (request.taskOrder) {
      assert.equal(optedIn, true, 'explicit order commands negotiate the extension');
      assert.equal(request.taskOrder.version, 1);
      assert.deepEqual(request.operations, [], 'an order command cannot mutate task records');
      assert.equal(request.transferId, undefined, 'an order command cannot transfer guest data');
    }
    const acknowledgements = request.operations.map((operation) => {
      assert.equal(operation.entity, 'task');
      const { entityId: id, operationId, kind, payload } = operation;
      assert.equal(operation.baseRevision, records.get(id)?.revision ?? null, 'task write uses its observed entity revision');
      if (kind === 'delete') {
        const index = ids.indexOf(id);
        assert.ok(index >= 0, 'only a live fixture task can be deleted');
        removed.set(id, ids.slice(index + 1));
        ids.splice(index, 1);
        orderRevision += 1;
      } else if (!ids.includes(id)) {
        const successor = removed.get(id)?.find((candidate) => ids.includes(candidate));
        ids.splice(successor === undefined ? 0 : ids.indexOf(successor), 0, id);
        orderRevision += 1;
      }
      return { operationId, entityId: id, revision: put(id, payload, kind === 'delete').revision };
    });
    const after = request.cursor === null ? 0 : Number(request.cursor.slice('order-test:'.length));
    assert.ok(Number.isSafeInteger(after));
    const applied = new Set(acknowledgements.map(({ entityId }) => entityId));
    const changes = [...records.values()].filter(({ revision, entityId }) => revision > after && !applied.has(entityId))
      .sort((a, b) => a.revision - b.revision).slice(0, 1000);
    const response = {
      protocolVersion: 1, requestId: request.requestId, expectedUid: request.expectedUid, deviceId: request.deviceId,
      cursor: `order-test:${changes.length === 1000 ? changes.at(-1).revision : entityRevision}`,
      acknowledgements, changes: changes.map(({ firstLiveRevision, ...record }) => ({
        ...record, ...(firstLiveRevision && headers['x-timetag-task-lifetime'] === '1' ? { firstLiveRevision } : {}),
      })), conflicts: [], rejected: [],
    };
    if (!optedIn || omitOrder) return response;
    const command = request.taskOrder?.write;
    let write;
    if (command) {
      const receiptKey = `${request.deviceId}:${command.operationId}`;
      const receipt = receipts.get(receiptKey);
      if (receipt) {
        assert.deepEqual(command, receipt.command, 'retry of a committed command preserves its original CAS and payload');
        write = receipt.outcome;
      } else if (command.expectedRevision !== orderRevision) {
        write = { kind: 'stale', operationId: command.operationId };
      } else {
        const subset = new Set(command.idsInOrder);
        assert.ok(subset.size > 0 && subset.size <= 500);
        assert.equal(subset.size, command.idsInOrder.length, 'a write contains unique IDs');
        assert.ok(command.idsInOrder.every((id) => ids.includes(id)), 'no write contains deleted or unknown tasks');
        const replacement = command.idsInOrder.values();
        ids = ids.map((id) => subset.has(id) ? replacement.next().value : id);
        initialized = true;
        write = { kind: 'ack', operationId: command.operationId, acceptedRevision: ++orderRevision };
        receipts.set(receiptKey, { command, outcome: write });
      }
    }
    const read = request.taskOrder?.read;
    const offset = read?.revision === orderRevision ? read.offset : 0;
    if (offset > 0) assert.equal(offset % 500, 0, 'continuation uses a page boundary');
    response.taskOrder = { version: 1, page: {
      revision: orderRevision, initialized, ids: ids.slice(offset, offset + 500),
      nextOffset: offset + 500 < ids.length ? offset + 500 : null,
    }, ...(write ? { write } : {}) };
    return response;
  }
  return {
    exchange,
    get order() { return [...ids]; },
    get revision() { return orderRevision; },
    peerOrder(next) {
      assert.deepEqual([...next].sort(), [...ids].sort(), 'peer order retains exactly the live membership');
      ids = [...next];
      orderRevision += 1;
    },
    peerDelete(id) {
      assert.ok(ids.includes(id));
      ids = ids.filter((candidate) => candidate !== id);
      orderRevision += 1;
      put(id, undefined, true);
    },
  };
}

function gate() {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  return { wait, release };
}

async function waitForEvent(device, matches, message) {
  for (let elapsed = 0; elapsed < 10_000; elapsed += 25) {
    const event = device.events.find(matches);
    if (event) return event;
    await delay(25);
  }
  assert.fail(`${message}. Reached: ${JSON.stringify(device.events.map(({ request, status, response }) => ({
    cursor: request.cursor, operations: request.operations.length, order: request.taskOrder,
    status, outcome: response?.taskOrder?.write?.kind, entities: response?.changes?.length,
  })))}`);
}

async function withBrowser(t, run) {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }) });
  const devices = [];
  async function open(server, {
    ui = en, width = 1280, cache, unreadableOrder, refuseOrderCopy = false,
    guest = [], beforeSync, firstOrderGate, expected503 = 0,
  } = {}) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, timezoneId: 'UTC',
      locale: ui.language === 'ru' ? 'ru-RU' : 'en-US', serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const device = { page, context, ui, actor: owner, server, events: [], errors: [], beforeSync, firstOrderGate,
      expected503, responses503: 0, console503: 0, offline: false, offlineFailures: 0 };
    devices.push(device);
    const syntheticDevice = `order-browser-device-${devices.length}`;
    await context.addInitScript(({ key, orderKey, unreadableOrder, refuseOrderCopy, stored, guestTasks, language, id, testOrigin }) => {
      if (location.origin !== testOrigin) return;
      localStorage.setItem('timetag-language', language);
      if (localStorage.getItem('timetag-sync-device-v1') !== null) return;
      localStorage.setItem('timetag-sync-device-v1', id);
      if (stored) {
        localStorage.setItem(key, JSON.stringify({
          version: 1, uid: stored.uid, generation: 1, deviceId: id, cursor: null, revisions: {}, pending: [], conflicts: [],
          snapshot: { formatVersion: 2, tasks: stored.tasks, reminders: [], todos: [], workspaceEntries: [] },
        }));
      }
      if (unreadableOrder !== undefined) localStorage.setItem(orderKey, unreadableOrder);
      if (guestTasks.length) localStorage.setItem('timetag-tasks', JSON.stringify({ formatVersion: 2, tasks: guestTasks, reminders: [], todos: [] }));
      if (refuseOrderCopy) {
        const setItem = Storage.prototype.setItem;
        window.orderCopyFailures = 0;
        window.restoreOrderCopy = () => { Storage.prototype.setItem = setItem; };
        Storage.prototype.setItem = function (name, value) {
          const text = String(value);
          if (this === window.localStorage && (text === unreadableOrder || text.includes(JSON.stringify(unreadableOrder)))) {
            window.orderCopyFailures += 1;
            throw new DOMException('Synthetic order preimage copy refusal', 'QuotaExceededError');
          }
          return setItem.call(this, name, value);
        };
      }
    }, { key: stateKey, orderKey, unreadableOrder, refuseOrderCopy, stored: cache && { uid: owner.id, tasks: cache }, guestTasks: guest, language: ui.language,
      id: syntheticDevice, testOrigin: origin.origin });
    page.on('pageerror', (error) => device.errors.push(error.message));
    page.on('response', (response) => {
      if (response.status() < 400) return;
      const request = response.request();
      if (request.url() === syncUrl && request.method() === 'POST' && response.status() === 503) device.responses503 += 1;
      else device.errors.push(`HTTP ${request.method()} ${response.status()} ${new URL(request.url()).pathname}`);
    });
    page.on('console', (entry) => {
      if (entry.type() !== 'error') return;
      if (entry.location().url === syncUrl && /^Failed to load resource: the server responded with a status of 503\b/.test(entry.text())) {
        device.console503 += 1;
      } else if (!(device.offline && entry.location().url === syncUrl && /ERR_INTERNET_DISCONNECTED/.test(entry.text()))) {
        device.errors.push(`Console error: ${entry.text()}`);
      }
    });
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText;
      if (device.offline && request.url() === syncUrl && request.method() === 'POST' && failure === 'net::ERR_INTERNET_DISCONNECTED') {
        device.offlineFailures += 1;
      } else device.errors.push(`Failed request: ${request.method()} ${new URL(request.url()).pathname} (${failure})`);
    });
    await context.routeWebSocket('**/*', (socket) => {
      device.errors.push(`Unexpected WebSocket ${new URL(socket.url()).origin}`);
      void socket.close();
    });
    await context.route('**/*', async (route) => {
      const incoming = route.request();
      const url = new URL(incoming.url());
      const method = incoming.method();
      if (url.origin === origin.origin && method === 'GET' && url.pathname === '/api/account/current') {
        await route.fulfill({ json: { account: device.actor, capabilities: { passwordReset: false, sessionProof: 'local-v1', sync: device.actor !== null } } });
        return;
      }
      if (url.origin === origin.origin && method === 'POST' && url.pathname === '/api/account/sync') {
        try {
          const request = incoming.postDataJSON();
          assert.equal(request.expectedUid, device.actor?.id, 'sync stays bound to the verified fixture account');
          assert.equal(request.deviceId, syntheticDevice);
          const event = { request, headers: incoming.headers() };
          device.events.push(event);
          if (device.firstOrderGate && event.headers['x-timetag-task-order'] === '1') {
            const hold = device.firstOrderGate;
            device.firstOrderGate = null;
            await hold.wait;
          }
          const override = await device.beforeSync?.(event, device);
          event.status = override?.status ?? 200;
          event.response = override?.body ?? device.server.exchange(request, event.headers, override?.omitOrder);
          await route.fulfill({ status: event.status, json: event.response });
        } catch (error) {
          if (!page.isClosed()) device.errors.push(error.message);
          await route.abort().catch(() => {});
        }
        return;
      }
      if (url.origin === origin.origin && method === 'GET' && !url.pathname.startsWith('/api/')) {
        await route.continue();
        return;
      }
      device.errors.push(`Blocked unexpected request ${method} ${url.origin}${url.pathname}`);
      await route.abort();
    });
    if (!server) device.actor = null;
    await page.goto(origin.href, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: ui.composer, exact: true }).waitFor();
    return device;
  }
  try {
    await run(open);
    for (const device of devices) {
      assert.equal(device.responses503, device.expected503, 'only the exact requested number of synthetic sync POSTs failed with 503');
      assert.ok(device.console503 <= device.expected503, '503 console errors are bounded by the controlled sync POST failures');
      assert.deepEqual(device.errors, [], 'no unexpected browser or route errors');
    }
  } finally {
    for (const device of devices) {
      t.diagnostic(`${device.ui.language} intercepted ${device.events.length} sync requests; records=${device.events.map(({ response }) => response?.changes?.length ?? '-').join(',')}; writes=${writes(device).map(({ status, response }) => `${status ?? 'held'}/${response?.taskOrder?.write?.kind ?? '-'}`).join(',')}; POST sync 503=${device.responses503}, offline failures=${device.offlineFailures}; errors=${JSON.stringify(device.errors)}`);
      await device.context.close();
    }
    await browser.close();
  }
}

const exact = (name) => ({ name, exact: true });
const button = (target, name) => target.getByRole('button', exact(name));
const sort = ({ page, ui }) => page.getByRole('button', { name: ui.sort });
const defaultSortLabel = /^Sort(?: tasks)?: Newest first$/;
const preservedOrderNotice = 'The unreadable order data and previous task sequence were kept on this device.';
const refusedOrderNotice = 'The previous task order could not be saved. Check that this browser allows TimeTag to store data and has free space, then retry.';
const result = ({ page, ui }) => page.getByLabel(ui.results, { exact: true });
const rows = (device) => result(device).locator('[data-timer-mode]');
const row = (device, title) => rows(device).filter({ has: device.page.getByText(title, { exact: true }) });

async function expectRows(device, expected) {
  try {
    await device.page.waitForFunction(({ resultsLabel, expected }) => {
      const host = [...document.querySelectorAll('[aria-label]')].find((node) => node.getAttribute('aria-label') === resultsLabel);
      if (!host) return false;
      const actual = [...host.querySelectorAll('[data-timer-mode] .timetag-task-metadata')]
        .map((node) => node.previousElementSibling?.textContent.trim());
      return actual.length === expected.length && actual.every((title, index) => title === expected[index]);
    }, { resultsLabel: device.ui.results, expected });
  } catch (error) {
    const actual = await rows(device).locator('.timetag-task-metadata').locator('xpath=preceding-sibling::span[1]').allTextContents();
    assert.deepEqual(actual, expected, `exact visible task order and membership (${error.message.split('\n')[0]})`);
    throw error;
  }
  assert.equal(await rows(device).count(), expected.length, 'the sequence accounts for every visible task row');
}

async function menu(device) {
  await sort(device).click();
  const opened = device.page.getByRole('menu');
  await opened.waitFor();
  return opened;
}

async function setSort(device, name = device.ui.manual) {
  await (await menu(device)).getByRole('menuitemradio', exact(name)).click();
}

async function activateWithKeyboard(locator) {
  await locator.focus();
  await locator.press('Enter');
}

async function tabTo(page, locator, key = 'Tab') {
  await locator.waitFor();
  for (let step = 0; step < 30; step += 1) {
    if (await locator.evaluate((node) => node === document.activeElement && node.matches(':focus-visible'))) {
      const outline = await locator.evaluate((node) => {
        const style = getComputedStyle(node);
        return (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none';
      });
      assert.ok(outline, 'the keyboard-focused control has a visible focus indicator');
      return;
    }
    await page.keyboard.press(key);
  }
  assert.fail('the named control did not receive visible keyboard focus');
}

async function reachRetryFromFailure(device) {
  const retry = button(device.page, device.ui.retry);
  await retry.waitFor();
  const recoveryControls = retry.or(sort(device).first());
  await assert.doesNotReject(recoveryControls.and(device.page.locator(':focus')).waitFor(),
    'when a failed edit exits the editor, focus returns to Sort or moves to Retry');
  await tabTo(device.page, retry);
}

async function beginEdit(device) {
  await (await menu(device)).getByRole('menuitem', exact(device.ui.edit)).click();
  await result(device).locator('[data-order-grip]').first().waitFor();
}

async function openMove(device, title) {
  const grip = button(row(device, title), `${device.ui.grip}${title}`);
  await activateWithKeyboard(grip);
  const dialog = device.page.getByRole('dialog', exact(device.ui.move));
  await dialog.waitFor();
  return dialog;
}

async function move(device, title, direction) {
  const dialog = await openMove(device, title);
  await activateWithKeyboard(button(dialog, device.ui[direction]));
  await dialog.waitFor({ state: 'hidden' });
}

function action(target, name) {
  return button(target, name).or(target.getByRole('menuitem', exact(name)));
}

async function legacyReview(device) {
  const review = action(device.page, device.ui.review);
  if (!await review.isVisible()) await menu(device);
  await activateWithKeyboard(review);
  const dialog = device.page.getByRole('dialog').filter({ has: button(device.page, device.ui.previous) });
  await dialog.waitFor();
  return dialog;
}

const choice = (device) => device.page.getByRole('dialog').filter({ has: button(device.page, device.ui.device) });
const writes = (device) => device.events.filter(({ request }) => request.taskOrder?.write);
const committed = (event) => event.response?.taskOrder?.write?.kind === 'ack';

function assertNoChoice(device) {
  return Promise.all([device.ui.device, device.ui.account].map(async (name) => {
    assert.equal(await button(device.page, name).count(), 0, `no unsolicited ${name} decision`);
  }));
}

async function pull(device, revision = device.server.revision) {
  const start = device.events.length;
  await device.page.bringToFront();
  await device.page.evaluate(() => window.dispatchEvent(new Event('online')));
  return waitForEvent(device, (event, index) => index >= start && event.response?.taskOrder?.page.revision === revision,
    `device did not read account order revision ${revision}`);
}

async function reloadManual(device) {
  await device.page.waitForLoadState('networkidle');
  await device.page.reload({ waitUntil: 'domcontentloaded' });
  await device.page.getByRole('textbox', exact(device.ui.composer)).waitFor();
  await setSort(device);
}

function titles(ids) { return ids.map((id) => `Order ${id}`); }

async function expectPreviews(dialog, first, second) {
  const shown = (await dialog.innerText()).match(/Order [\w-]+/g) ?? [];
  const forward = [...titles(first), ...titles(second)];
  const reverse = [...titles(second), ...titles(first)];
  if (JSON.stringify(shown) !== JSON.stringify(reverse)) {
    assert.deepEqual(shown, forward, 'both alternatives display the current task titles in their own order');
  }
}

async function readPreviewEntries(dialog, name, expectedCount) {
  const items = dialog.getByRole('region', exact(name)).getByRole('listitem');
  assert.equal(await items.count(), expectedCount, `${name} shows all live tasks`);
  const entries = [];
  for (const item of await items.all()) {
    await item.scrollIntoViewIfNeeded();
    // Text clipped to a screen-reader-only box must not count as visible.
    const visible = await item.evaluate((entry) => {
      const walker = document.createTreeWalker(entry, NodeFilter.SHOW_TEXT);
      const text = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent.trim() || !node.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some(({ x, y, width, height }) =>
          node.parentElement.contains(document.elementFromPoint(x + width / 2, y + height / 2)))) {
          text.push(node.textContent);
        }
      }
      return text.join(' ').replace(/\s+/g, ' ').trim();
    });
    entries.push({ visible, accessible: await item.ariaSnapshot() });
  }
  return entries;
}

async function expectNoRawTaskIds(dialog, ids) {
  const dialogText = await dialog.innerText();
  const dialogAccessibility = await dialog.ariaSnapshot();
  for (const id of ids) {
    assert.ok(!dialogText.includes(id) && !dialogAccessibility.includes(id), 'the preview does not expose raw task IDs');
  }
}

async function expectReturnedFocus(device) {
  await device.page.waitForFunction(() => {
    const focus = document.activeElement;
    return focus && focus !== document.body && focus.getClientRects().length > 0 && !focus.closest('dialog');
  });
  assert.ok(await sort(device).isVisible(), 'focus returns to the task workspace');
}

test('a move reaches an existing and a new device across both paged reads, preserving explicit sort', async (t) => {
  const extra = Array.from({ length: 998 }, (_, index) => `p${String(index).padStart(4, '0')}`);
  const initial = ['a', 'b', ...extra, 'tail-z', 'tail-a'];
  const server = accountServer(initial.map((id) => task(id)), initial);
  await withBrowser(t, async (open) => {
    const writer = await open(server);
    const existing = await open(server);
    await setSort(writer);
    await setSort(existing, 'Least time left');
    await expectRows(writer, titles(initial.slice(0, 10)));
    await expectRows(existing, titles(initial.slice(0, 10)));

    await beginEdit(writer);
    await move(writer, 'Order b', 'up');
    await waitForEvent(writer, committed, 'the device move did not receive a matching write ACK');
    const reordered = ['b', 'a', ...initial.slice(2)];
    assert.deepEqual(server.order, reordered);
    await pull(existing);
    assert.match(await sort(existing).getAttribute('aria-label'), /Least time left/);
    await expectRows(existing, titles(initial.slice(0, 10)));
    await setSort(existing);
    await expectRows(existing, titles(reordered.slice(0, 10)));
    await assertNoChoice(existing);

    const fresh = await open(server);
    await setSort(fresh);
    await expectRows(fresh, titles(reordered.slice(0, 10)));
    for (const offset of [500, 1000]) {
      const continuation = await waitForEvent(fresh, ({ request, response }) => request.taskOrder?.read?.offset === offset && response?.taskOrder,
        `the new device did not request order page offset ${offset}`);
      assert.equal(continuation.request.taskOrder.read.revision, server.revision, 'every page reads the same revision');
    }
    await waitForEvent(fresh, ({ request, response }) => request.cursor === null && response?.changes.length === 1000,
      'the first entity bootstrap page did not fill');
    await waitForEvent(fresh, ({ request, response }) => request.cursor === 'order-test:1000' && response?.changes.length === 2,
      'the entity bootstrap did not fetch its second page');
    await fresh.page.getByRole('textbox', exact('Search tasks')).fill('Order tail');
    await expectRows(fresh, ['Order tail-z', 'Order tail-a']);
    await assertNoChoice(fresh);
    assert.deepEqual(writes(fresh), [], 'a fresh device only reads the established order');

    await reloadManual(existing);
    await expectRows(existing, titles(reordered.slice(0, 10)));
    await assertNoChoice(existing);
  });
});

test('page and workspace slots are preserved and a stale move dialog cannot edit refreshed membership', async (t) => {
  const projectIds = Array.from({ length: 12 }, (_, index) => `p${String(index + 1).padStart(2, '0')}`);
  const initial = ['p01', 'home', ...projectIds.slice(1)];
  const server = accountServer(initial.map((id) => task(id, { workspace: id === 'home' ? 'home' : 'work' })), initial);
  await withBrowser(t, async (open) => {
    const device = await open(server);
    await setSort(device);
    await expectRows(device, titles(initial.slice(0, 10)));
    await device.page.getByRole('tab', exact('Work')).click();
    await expectRows(device, titles(projectIds.slice(0, 10)));
    await button(device.page, 'Next page').click();
    await expectRows(device, ['Order p11', 'Order p12']);
    await beginEdit(device);
    await move(device, 'Order p12', 'up');
    const accepted = await waitForEvent(device, committed, 'the scoped page edit did not receive an ACK');
    assert.deepEqual(accepted.request.taskOrder.write.idsInOrder, ['p12', 'p11'], 'only the eligible page slots are written');
    await expectRows(device, ['Order p12', 'Order p11']);
    assert.deepEqual(server.order, [...initial.slice(0, -2), 'p12', 'p11']);
    assert.equal(await device.page.getByRole('tab', exact('Work')).getAttribute('aria-selected'), 'true');

    const dialog = await openMove(device, 'Order p11');
    const staleUp = button(dialog, en.up);
    assert.equal(await staleUp.isEnabled(), true, 'the open move had a valid target');
    server.peerDelete('p12');
    const pulled = await pull(device);
    assert.deepEqual(pulled.response.changes.map(({ entityId, deleted }) => [entityId, deleted]), [['p12', true]]);
    await device.page.waitForFunction((key) => {
      const snapshot = JSON.parse(localStorage.getItem(key) ?? 'null')?.snapshot;
      return snapshot?.tasks.some(({ id }) => id === 'p11') && !snapshot.tasks.some(({ id }) => id === 'p12');
    }, stateKey);
    if (await staleUp.isVisible() && await staleUp.isEnabled()) await activateWithKeyboard(staleUp);
    await dialog.waitFor({ state: 'hidden' });
    await expectRows(device, ['Order p11']);
    await pull(device);
    assert.equal(writes(device).length, 1, 'the stale dialog cannot emit another order write');
    assert.deepEqual(server.order, [...initial.slice(0, -2), 'p11']);
  });
});

test('creation and valid Delete/Undo keep pinned presentation and unaffected order slots', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const device = await open(server);
    await setSort(device);
    await expectRows(device, titles(['a', 'b', 'c']));
    async function rowAction(title, name) {
      await button(row(device, title), 'Task options').click();
      await device.page.getByRole('menuitem', exact(name)).click();
    }
    await rowAction('Order a', 'Pin task');
    await rowAction('Order b', 'Pin task');
    await rowAction('Order c', 'Pin task');
    await button(device.page, 'Pinned · 3').click();
    const pin = device.page.locator('#timetag-pinned-content').getByRole('heading');
    await pin.filter({ hasText: /^Order a$/ }).waitFor();
    await button(device.page, 'Next pinned task').click();
    await pin.filter({ hasText: /^Order b$/ }).waitFor();
    await button(device.page, 'Previous pinned task').click();
    await pin.filter({ hasText: /^Order a$/ }).waitFor();

    await beginEdit(device);
    await move(device, 'Order b', 'up');
    await waitForEvent(device, committed, 'the reorder did not receive an ACK');
    await expectRows(device, titles(['b', 'a', 'c']));
    assert.equal(await pin.innerText(), 'Order a', 'the selected pin is retained across the order ACK');
    await button(device.page, 'Next pinned task').click();
    await pin.filter({ hasText: /^Order b$/ }).waitFor();
    await button(device.page, en.done).click();

    const composer = device.page.getByRole('textbox', exact(en.composer));
    await composer.fill('Order new');
    await composer.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const created = await waitForEvent(device, ({ request, response }) => request.operations.some(({ payload }) => payload?.title === 'Order new')
      && response?.acknowledgements.length, 'the created task was not confirmed');
    const createdId = created.request.operations.find(({ payload }) => payload?.title === 'Order new').entityId;
    await expectRows(device, titles(['new', 'b', 'a', 'c']));
    assert.deepEqual(server.order, [createdId, 'b', 'a', 'c']);

    function taskAcknowledgement({ request, response }, kind, baseRevision) {
      return response?.acknowledgements.find(({ operationId, entityId }) => request.operations.some((operation) =>
        operation.kind === kind && operation.entityId === 'a' && operation.entityId === entityId
        && operation.operationId === operationId && (baseRevision === undefined || operation.baseRevision === baseRevision)));
    }

    await rowAction('Order a', 'Delete');
    const deleteEvent = await waitForEvent(device, (event) => taskAcknowledgement(event, 'delete'), 'the delete was not confirmed');
    const deletedRevision = taskAcknowledgement(deleteEvent, 'delete').revision;
    await expectRows(device, titles(['new', 'b', 'c']));
    const deleted = device.page.locator('.timetag-toast-card').filter({ hasText: 'Order a' });
    const undoEventStart = device.events.length;
    await button(deleted, 'Undo').click();
    await waitForEvent(device, (event, index) => index >= undoEventStart && taskAcknowledgement(event, 'upsert', deletedRevision),
      'the valid Undo was not confirmed against the deleted revision');
    await expectRows(device, titles(['new', 'b', 'a', 'c']));
    assert.deepEqual(server.order, [createdId, 'b', 'a', 'c']);
  });
});

for (const ui of [en, ru]) {
  test(`compact voluntary preview applies only surviving slots and retains guest wording (${ui.language})`, async (t) => {
    const cache = ['b', 'gone', 'a'].map((id) => task(id));
    const server = accountServer(['a', 'right', 'b', 'gone'].map((id) => task(id)));
    server.peerDelete('gone');
    await withBrowser(t, async (open) => {
      const device = await open(server, { ui, width: 390, cache });
      await setSort(device);
      await expectRows(device, ['Order a', 'Order right', 'Order b']);
      await assertNoChoice(device);
      assert.deepEqual(writes(device), [], 'an ambiguous old cache never silently initializes or overwrites account order');
      await beginEdit(device);
      await device.page.getByText(ui.synchronized).waitFor();
      assert.equal(await device.page.getByText(ui.local, { exact: true }).count(), 0);
      await activateWithKeyboard(button(device.page, ui.done));
      await reloadManual(device);
      await expectRows(device, ['Order a', 'Order right', 'Order b']);
      await assertNoChoice(device);

      let preview = await legacyReview(device);
      await expectPreviews(preview, ['b', 'right', 'a'], ['a', 'right', 'b']);
      await device.page.keyboard.press('Escape');
      await preview.waitFor({ state: 'hidden' });
      assert.deepEqual(writes(device), [], 'closing the preview emits no command');
      await expectRows(device, ['Order a', 'Order right', 'Order b']);

      preview = await legacyReview(device);
      await expectPreviews(preview, ['b', 'right', 'a'], ['a', 'right', 'b']);
      await tabTo(device.page, button(preview, ui.previous));
      await device.page.keyboard.press('Enter');
      const accepted = await waitForEvent(device, committed, 'explicit previous-order recovery was not acknowledged');
      assert.deepEqual(accepted.request.taskOrder.write.idsInOrder, ['b', 'a'], 'only the old still-live IDs occupy their former account slots');
      await preview.waitFor({ state: 'hidden' });
      await expectReturnedFocus(device);
      await expectRows(device, ['Order b', 'Order right', 'Order a']);
      await reloadManual(device);
      await expectRows(device, ['Order b', 'Order right', 'Order a']);
      await assertNoChoice(device);

      const guest = await open(null, { ui, width: 390, guest: cache.filter(({ id }) => id !== 'gone') });
      await setSort(guest);
      await beginEdit(guest);
      await guest.page.getByText(ui.local, { exact: true }).waitFor();
      assert.equal(await guest.page.getByText(ui.synchronized).count(), 0);
      await move(guest, 'Order a', 'up');
      await expectRows(guest, ['Order a', 'Order b']);
      await reloadManual(guest);
      await expectRows(guest, ['Order a', 'Order b']);
      assert.deepEqual(guest.events, [], 'guest reordering stays on this device');
    });
  });
}

test('default sort recovers ordinary sync from malformed order storage and keeps the previous order voluntary', async (t) => {
  const cache = ['b', 'gone', 'a'].map((id) => task(id));
  const server = accountServer(['a', 'r', 'b', 'gone'].map((id) => task(id)));
  server.peerDelete('gone');
  await withBrowser(t, async (open) => {
    const device = await open(server, { width: 390, cache, unreadableOrder: '{"unreadableOrderFixture":' });
    assert.match(await sort(device).getAttribute('aria-label'), defaultSortLabel);

    const pulled = await waitForEvent(device, ({ request, response }) => !request.taskOrder && !request.operations.length
      && response?.changes.some(({ entityId, deleted }) => entityId === 'r' && !deleted),
    'ordinary sync on the default sort did not receive a peer-only task after the malformed order checkpoint');
    assert.equal(pulled.request.expectedUid, owner.id);
    for (const id of ['a', 'r', 'b']) await row(device, `Order ${id}`).waitFor();
    assert.equal(await rows(device).count(), 3, 'the server membership replaces the old cache without duplicates');
    assert.match(await sort(device).getAttribute('aria-label'), defaultSortLabel);
    await device.page.getByRole('status').and(device.page.getByText(preservedOrderNotice, { exact: true })).waitFor();
    assert.equal(await action(device.page, en.review).count(), 0, 'the previous-order action belongs to My order');
    await assertNoChoice(device);

    const composer = device.page.getByRole('textbox', exact(en.composer));
    await composer.fill('Order new');
    await composer.locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
    const accepted = await waitForEvent(device, ({ request, response }) => request.operations.some(({ operationId, payload }) =>
      payload?.title === 'Order new' && response?.acknowledgements.some((ack) => ack.operationId === operationId)),
    'a user-created ordinary task on default sort did not receive its matching acknowledgement');
    assert.equal(accepted.request.expectedUid, owner.id);
    assert.match(await sort(device).getAttribute('aria-label'), defaultSortLabel);
    assert.deepEqual(writes(device), [], 'order recovery and ordinary entity work emit no order command');

    await reloadManual(device);
    await expectRows(device, titles(['new', 'a', 'r', 'b']));
    await assertNoChoice(device);
    const preview = await legacyReview(device);
    await expectPreviews(preview, ['new', 'b', 'r', 'a'], ['new', 'a', 'r', 'b']);
    await device.page.keyboard.press('Escape');
    await preview.waitFor({ state: 'hidden' });
    await expectRows(device, titles(['new', 'a', 'r', 'b']));
    assert.deepEqual(writes(device), [], 'reload and dismissing the preview also emit no order command');
  });
});

test('default sort exposes a keyboard retry when preserving unreadable order storage is refused', async (t) => {
  const former = ['b', 'a'];
  const server = accountServer(['a', 'r', 'b'].map((id) => task(id)));
  const broken = '{"refusedOrderFixture":';
  await withBrowser(t, async (open) => {
    const device = await open(server, { width: 390, cache: former.map((id) => task(id)), unreadableOrder: broken, refuseOrderCopy: true });
    assert.match(await sort(device).getAttribute('aria-label'), defaultSortLabel);
    const retry = button(device.page, en.retry);
    try {
      await device.page.getByText(refusedOrderNotice, { exact: true }).waitFor();
      assert.equal(await device.page.getByText(preservedOrderNotice, { exact: true }).count(), 0);
      assert.ok(await device.page.evaluate(() => window.orderCopyFailures > 0), 'the browser rejected the attempted preservation itself');
      assert.deepEqual(await device.page.evaluate(({ orderKey, stateKey }) => [localStorage.getItem(orderKey),
        JSON.parse(localStorage.getItem(stateKey)).snapshot.tasks.map(({ id }) => id)], { orderKey, stateKey }), [broken, former],
      'both original values remain available while preservation fails');
      assert.deepEqual(device.events, [], 'sync cannot replace the prior task sequence while preserving it fails');
      await tabTo(device.page, retry);
    } finally {
      await device.page.evaluate(() => window.restoreOrderCopy());
    }

    await device.page.keyboard.press('Enter');
    await waitForEvent(device, ({ request, response }) => !request.taskOrder && response?.changes.some(({ entityId }) => entityId === 'r'),
      'the Retry action on default sort did not resume ordinary account sync');
    await row(device, 'Order r').waitFor();
    assert.equal(await rows(device).count(), 3);
    await retry.waitFor({ state: 'hidden' });
    await device.page.getByRole('status').and(device.page.getByText(preservedOrderNotice, { exact: true })).waitFor();
    assert.match(await sort(device).getAttribute('aria-label'), defaultSortLabel);
    assert.deepEqual(writes(device), []);
  });
});

test('a failed order archive on a new device cannot turn the first download into previous order after reload', async (t) => {
  const downloadedOrder = ['a', 'b', 'c'];
  const accountOrder = ['c', 'a', 'b'];
  const server = accountServer(downloadedOrder.map((id) => task(id)), accountOrder);
  const broken = '{"newDeviceArchiveFixture":';
  const firstDownload = gate();
  await withBrowser(t, async (open) => {
    let device;
    try {
      device = await open(server, { width: 390, unreadableOrder: broken, refuseOrderCopy: true, beforeSync: () => firstDownload.wait });
      await waitForEvent(device, ({ request }) => request.cursor === null && !request.taskOrder && !request.operations.length,
        'ordinary first download did not start while order archival was refused');
      await device.page.waitForFunction(() => window.orderCopyFailures > 0);
      assert.deepEqual(await device.page.evaluate(({ stateKey, orderKey }) => ({
        ids: JSON.parse(localStorage.getItem(stateKey))?.snapshot.tasks.map(({ id }) => id) ?? [],
        malformed: localStorage.getItem(orderKey),
      }), { stateKey, orderKey }), { ids: [], malformed: broken }, 'before the first response the device has no earlier task sequence');
    } finally {
      firstDownload.release();
    }

    const received = await waitForEvent(device, ({ request, response }) => request.cursor === null && !request.taskOrder
      && response?.changes.length === downloadedOrder.length, 'the first ordinary download did not return all tasks');
    assert.deepEqual(received.response.changes.map(({ entityId }) => entityId), downloadedOrder);
    await device.page.waitForFunction(({ stateKey, cursor, ids }) => {
      const stored = JSON.parse(localStorage.getItem(stateKey));
      return stored?.cursor === cursor && JSON.stringify(stored.snapshot.tasks.map(({ id }) => id)) === JSON.stringify(ids);
    }, { stateKey, cursor: received.response.cursor, ids: downloadedOrder });
    assert.deepEqual(await device.page.evaluate(({ stateKey, orderKey }) => ({
      cursor: JSON.parse(localStorage.getItem(stateKey)).cursor,
      malformed: localStorage.getItem(orderKey),
      copyRefused: window.orderCopyFailures > 0,
    }), { stateKey, orderKey }),
    { cursor: received.response.cursor, malformed: broken, copyRefused: true },
    'ordinary tasks were persisted while malformed order bytes and the storage refusal were both still present');
    assert.deepEqual(writes(device), [], 'the first download did not initialize or overwrite the account order');

    // Reload lifts the one-document storage refusal without activating Retry in the original document.
    await reloadManual(device);
    assert.equal(await device.page.evaluate(() => typeof window.orderCopyFailures), 'undefined');
    const recovered = await pull(device);
    assert.deepEqual(recovered.response.taskOrder.page.ids, accountOrder);
    await expectRows(device, titles(accountOrder));

    const beforePeer = device.events.length;
    server.peerDelete('c');
    server.peerOrder(['b', 'a']);
    const peer = await pull(device);
    assert.deepEqual(peer.response.taskOrder.page.ids, ['b', 'a']);
    await waitForEvent(device, ({ response }, index) => index >= beforePeer
      && response?.changes.some(({ entityId, deleted }) => entityId === 'c' && deleted), 'the device did not receive the peer deletion');
    await expectRows(device, titles(['b', 'a']));
    assert.deepEqual(server.order, ['b', 'a']);
    assert.deepEqual(writes(device), [], 'reload, recovery and peer sync require no implicit order writes');
    assert.equal(await device.page.evaluate((broken) => Object.values(localStorage)
      .some((value) => value === broken || value.includes(JSON.stringify(broken))), broken), true,
    'the exact malformed bytes remain in browser storage after recovery and peer sync');

    const opened = await menu(device);
    await opened.getByRole('menuitem', exact(en.edit)).waitFor();
    await assertNoChoice(device);
    assert.equal(await action(device.page, en.review).count(), 0,
      'the first downloaded task sequence does not become voluntary previous order after reload');
  });
});

test('equal relative order across different live membership needs no choice', async (t) => {
  const firstOrderGate = gate();
  const server = accountServer(['b', 'a', 'right', 'left'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const device = await open(server, { cache: ['a', 'b', 'left'].map((id) => task(id)), firstOrderGate });
    try {
      await waitForEvent(device, ({ headers }) => headers['x-timetag-task-order'] === '1', 'no negotiated response is held');
      await setSort(device);
      await expectRows(device, ['Order a', 'Order b', 'Order left']);
      await beginEdit(device);
      await move(device, 'Order b', 'up');
      await expectRows(device, ['Order b', 'Order a', 'Order left']);
      assert.deepEqual(writes(device), [], 'the explicit gesture takes place before the first order response');
    } finally {
      firstOrderGate.release();
    }
    await expectRows(device, ['Order b', 'Order a', 'Order right', 'Order left']);
    await assertNoChoice(device);
    assert.deepEqual(server.order, ['b', 'a', 'right', 'left']);
    await reloadManual(device);
    await expectRows(device, ['Order b', 'Order a', 'Order right', 'Order left']);
    await assertNoChoice(device);
  });
});

test('an ID-sorted local cache does not silently claim an existing account order', async (t) => {
  const server = accountServer(['b', 'a', 'c'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const device = await open(server, { cache: ['a', 'b', 'c'].map((id) => task(id)) });
    await setSort(device);
    await expectRows(device, titles(['b', 'a', 'c']));
    await assertNoChoice(device);
    assert.deepEqual(writes(device), [], 'a cached ID sequence alone is no evidence of a user-authored order');
    await reloadManual(device);
    await expectRows(device, titles(['b', 'a', 'c']));
    await assertNoChoice(device);
  });
});

test('a real move before the first response yields a durable compact first-run choice', async (t) => {
  const server = accountServer(['a', 'c', 'b'].map((id) => task(id)));
  const firstOrderGate = gate();
  await withBrowser(t, async (open) => {
    const device = await open(server, { ui: ru, width: 390, cache: ['a', 'b', 'c'].map((id) => task(id)), firstOrderGate });
    try {
      await waitForEvent(device, ({ headers }) => headers['x-timetag-task-order'] === '1', 'no first order response was held');
      await setSort(device);
      await expectRows(device, ['Order a', 'Order b', 'Order c']);
      await beginEdit(device);
      await move(device, 'Order b', 'up');
      await expectRows(device, ['Order b', 'Order a', 'Order c']);
      assert.deepEqual(writes(device), [], 'the real edit occurs before any task-order response');
    } finally {
      firstOrderGate.release();
    }
    const dialog = choice(device);
    await dialog.waitFor();
    await expectPreviews(dialog, ['b', 'a', 'c'], ['a', 'c', 'b']);
    assert.deepEqual(server.order, ['a', 'c', 'b'], 'the device edit cannot silently replace the account order');
    await reloadManual(device);
    await dialog.waitFor();
    await expectPreviews(dialog, ['b', 'a', 'c'], ['a', 'c', 'b']);
    await tabTo(device.page, button(dialog, ru.device));
    await device.page.keyboard.press('Enter');
    await waitForEvent(device, committed, 'the confirmed device alternative did not reach the account');
    await dialog.waitFor({ state: 'hidden' });
    await expectReturnedFocus(device);
    await expectRows(device, ['Order b', 'Order a', 'Order c']);
    assert.deepEqual(server.order, ['b', 'a', 'c']);
    await reloadManual(device);
    await expectRows(device, ['Order b', 'Order a', 'Order c']);
    await assertNoChoice(device);
  });
});

test('a compact keyboard choice distinguishes tasks with identical titles', async (t) => {
  const title = 'Shared task title';
  const anchorTitle = 'Checkpoint task';
  const [first, second, anchor] = ['opaque-order-key-alpha', 'opaque-order-key-beta', 'opaque-order-key-anchor'];
  const accountOrder = [first, anchor, second];
  const deviceOrder = [second, first, anchor];
  const tasks = [task(first, { title }), task(second, { title }), task(anchor, { title: anchorTitle })];
  const server = accountServer(tasks, accountOrder);
  const firstOrderGate = gate();

  await withBrowser(t, async (open) => {
    const device = await open(server, { width: 390, cache: tasks, firstOrderGate });
    try {
      await waitForEvent(device, ({ headers }) => headers['x-timetag-task-order'] === '1', 'no first order response was held');
      await setSort(device);
      await expectRows(device, [title, title, anchorTitle]);
      await beginEdit(device);
      const grips = button(result(device), `${en.grip}${title}`);
      assert.equal(await grips.count(), 2, 'both identical titles have an editable row');
      await activateWithKeyboard(grips.nth(1));
      const moveDialog = device.page.getByRole('dialog', exact(en.move));
      await activateWithKeyboard(button(moveDialog, en.up));
      await moveDialog.waitFor({ state: 'hidden' });
    } finally {
      firstOrderGate.release();
    }

    const dialog = choice(device);
    await dialog.waitFor();
    const alternatives = [];
    for (const name of ['Device order', 'Account order']) {
      alternatives.push(await readPreviewEntries(dialog, name, accountOrder.length));
    }
    await expectNoRawTaskIds(dialog, accountOrder);

    assert.deepEqual(writes(device), [], 'neither order is written before a choice');
    assert.deepEqual(server.order, accountOrder);
    await tabTo(device.page, button(dialog, en.device));
    await device.page.keyboard.press('Enter');
    const accepted = await waitForEvent(device, committed, 'the chosen device sequence did not receive an ACK');
    assert.deepEqual(accepted.request.taskOrder.write.idsInOrder, deviceOrder);
    assert.deepEqual(server.order, deviceOrder);
    await dialog.waitFor({ state: 'hidden' });
    await expectReturnedFocus(device);
    await expectRows(device, [title, title, anchorTitle]);

    const duplicateEntries = alternatives.map((entries) => entries.filter(({ visible }) => visible.includes(title)));
    assert.deepEqual(duplicateEntries.map((entries) => entries.length), [2, 2], 'both alternatives retain both duplicate titles');
    const [deviceLabels, accountLabels] = duplicateEntries.map((entries) => entries.map(({ visible }) => visible));
    assert.notEqual(deviceLabels[0], deviceLabels[1], 'same-title tasks need distinct visible labels in the device alternative');
    assert.deepEqual(deviceLabels, [...accountLabels].reverse(), 'the disambiguators follow their tasks across both alternatives');
    for (const [firstEntry, secondEntry] of duplicateEntries) {
      assert.notEqual(firstEntry.accessible, secondEntry.accessible, 'same-title tasks also need distinguishable accessibility entries');
    }
    for (const { visible, accessible } of duplicateEntries.flat()) {
      assert.ok(visible.includes(title) && accessible.includes(title), 'both surfaces retain the user title');
      const disambiguator = visible.replace(title, '').trim();
      assert.ok(disambiguator && accessible.replace(/\s+/g, ' ').includes(disambiguator),
        'each visible disambiguator is also exposed for that list item in the accessibility tree');
    }
  });
});

for (const [scenario, taskTitles] of [
  ['literal marker collision', ['Plan', 'Plan', 'Plan (task 1)']],
  ['whitespace-equivalent titles', ['Team Plan', 'Team  Plan', 'Team Plan (task 1)']],
]) {
  test(`a compact keyboard order preview distinguishes ${scenario}`, async (t) => {
    const accountOrder = ['opaque-key-alpha', 'opaque-key-beta', 'opaque-key-gamma'];
    const previousOrder = [...accountOrder].reverse();
    const tasks = accountOrder.map((id, index) => task(id, { title: taskTitles[index] }));
    const server = accountServer(tasks, accountOrder);

    await withBrowser(t, async (open) => {
      const device = await open(server, { width: 390, cache: [...tasks].reverse() });
      await setSort(device);
      await expectRows(device, taskTitles);
      await assertNoChoice(device);
      const dialog = await legacyReview(device);
      const previous = await readPreviewEntries(dialog, 'Previous order', previousOrder.length);
      const account = await readPreviewEntries(dialog, 'Account order', accountOrder.length);
      await expectNoRawTaskIds(dialog, accountOrder);
      assert.deepEqual(writes(device), [], 'opening the preview leaves both orders available for a decision');
      assert.deepEqual(server.order, accountOrder);

      await tabTo(device.page, button(dialog, en.previous));
      await device.page.keyboard.press('Enter');
      const accepted = await waitForEvent(device, committed, 'the selected previous order did not receive an ACK');
      assert.deepEqual(accepted.request.taskOrder.write.idsInOrder, previousOrder);
      assert.deepEqual(server.order, previousOrder);
      await dialog.waitFor({ state: 'hidden' });
      await expectReturnedFocus(device);
      await expectRows(device, [...taskTitles].reverse());

      const surfaces = ['visible', 'accessible'];
      const distinctByAlternative = [account, previous].map((entries) =>
        surfaces.map((surface) => new Set(entries.map((entry) => entry[surface])).size));
      assert.deepEqual(distinctByAlternative, [[3, 3], [3, 3]],
        'all tasks have distinguishable visible and accessible entries in both alternatives');
      for (const surface of surfaces) {
        const accountLabels = account.map((entry) => entry[surface]);
        const previousLabels = previous.map((entry) => entry[surface]);
        assert.deepEqual(previousLabels, [...accountLabels].reverse(), `${surface} entries follow task identity when the order reverses`);
        for (const [index, title] of taskTitles.entries()) {
          assert.ok(accountLabels[index].replace(/\s+/g, ' ').includes(title.replace(/\s+/g, ' ')),
            `the ${surface} account entry retains its original title`);
        }
      }
    });
  });
}

test('two independent moves overlap the first uninitialized read and converge after the same order wins', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)), ['a', 'b', 'c'], false);
  const first = gate();
  const second = gate();
  const cache = ['a', 'b', 'c'].map((id) => task(id));
  await withBrowser(t, async (open) => {
    const a = await open(server, { cache, firstOrderGate: first });
    const b = await open(server, { cache, firstOrderGate: second });
    try {
      for (const device of [a, b]) {
        await waitForEvent(device, ({ headers }) => headers['x-timetag-task-order'] === '1', 'no independently held first order read');
        await setSort(device);
        await expectRows(device, titles(['a', 'b', 'c']));
        await beginEdit(device);
        await move(device, 'Order b', 'up');
        await expectRows(device, titles(['b', 'a', 'c']));
      }
      assert.deepEqual([writes(a).length, writes(b).length], [0, 0]);
      first.release();
      const initialized = await waitForEvent(a, committed, 'the first explicit order was not initialized');
      assert.equal(initialized.request.taskOrder.write.expectedRevision, 0);
    } finally {
      first.release();
      second.release();
    }
    await waitForEvent(b, ({ response }) => response?.taskOrder?.page.initialized, 'the second device did not receive the winning order');
    await expectRows(b, titles(['b', 'a', 'c']));
    await assertNoChoice(b);
    assert.deepEqual(server.order, ['b', 'a', 'c']);
    await reloadManual(b);
    await expectRows(b, titles(['b', 'a', 'c']));
    await assertNoChoice(b);
  });
});

async function offlineMove(device, title, direction, expected) {
  device.offline = true;
  await device.context.setOffline(true);
  await beginEdit(device);
  await move(device, title, direction);
  await expectRows(device, titles(expected));
  assert.deepEqual(writes(device), [], 'offline local intent remains unsent');
}

async function reconnect(device) {
  await device.page.bringToFront();
  await device.context.setOffline(false);
  device.offline = false;
  await device.page.evaluate(() => window.dispatchEvent(new Event('online')));
}

test('compatible offline moves from independent compact browsers converge without a choice', async (t) => {
  const server = accountServer(['a', 'b', 'c', 'd'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const a = await open(server, { width: 390 });
    const b = await open(server, { width: 390 });
    for (const device of [a, b]) {
      await setSort(device);
      await expectRows(device, titles(['a', 'b', 'c', 'd']));
    }
    await offlineMove(a, 'Order b', 'up', ['b', 'a', 'c', 'd']);
    await offlineMove(b, 'Order d', 'up', ['a', 'b', 'd', 'c']);
    await reconnect(a);
    await waitForEvent(a, committed, 'the first offline move was not ACKed');
    await reconnect(b);
    await waitForEvent(b, committed, 'the compatible offline move did not merge and receive an ACK');
    assert.deepEqual(server.order, ['b', 'a', 'd', 'c']);
    await pull(a);
    for (const device of [a, b]) {
      await expectRows(device, titles(['b', 'a', 'd', 'c']));
      await assertNoChoice(device);
    }
    await reloadManual(b);
    await expectRows(b, titles(['b', 'a', 'd', 'c']));
    await assertNoChoice(b);
  });
});

test('contradictory offline moves ask and a stale choice needs fresh confirmation', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const a = await open(server, { width: 390 });
    const b = await open(server, { width: 390 });
    for (const device of [a, b]) {
      await setSort(device);
      await expectRows(device, titles(['a', 'b', 'c']));
    }
    await offlineMove(a, 'Order b', 'up', ['b', 'a', 'c']);
    await offlineMove(b, 'Order b', 'down', ['a', 'c', 'b']);
    await reconnect(a);
    await waitForEvent(a, committed, 'the first offline move was not ACKed');
    await reconnect(b);
    const dialog = choice(b);
    await dialog.waitFor();
    await expectPreviews(dialog, ['a', 'c', 'b'], ['b', 'a', 'c']);
    assert.deepEqual(server.order, ['b', 'a', 'c'], 'no account override occurred before user selection');

    const displayedRevision = server.revision;
    const beforeChoice = b.events.length;
    b.beforeSync = ({ request }) => {
      if (!request.taskOrder?.write) return;
      b.beforeSync = null;
      server.peerOrder(['c', 'b', 'a']);
    };
    await tabTo(b.page, button(dialog, en.device));
    await b.page.keyboard.press('Enter');
    const stale = await waitForEvent(b, (event, index) => index >= beforeChoice && event.response?.taskOrder?.write?.kind === 'stale',
      'the choice read before the peer move was not rejected by the fixture CAS');
    assert.equal(stale.request.taskOrder.write.expectedRevision, displayedRevision);
    await dialog.getByText('Order c', { exact: true }).first().waitFor();
    await b.page.waitForFunction(() => [...document.querySelectorAll('dialog[open]')].some((open) =>
      (open.innerText.match(/Order [\w-]+/g) ?? []).join('|').includes('Order c|Order b|Order a')));
    await expectPreviews(dialog, ['a', 'c', 'b'], ['c', 'b', 'a']);
    assert.deepEqual(server.order, ['c', 'b', 'a']);
    assert.deepEqual(writes(b).filter(committed), [], 'the stale selection cannot commit or auto-replay as a new choice');

    await tabTo(b.page, button(dialog, en.account));
    await b.page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    await expectReturnedFocus(b);
    await expectRows(b, titles(['c', 'b', 'a']));
    await pull(a);
    await expectRows(a, titles(['c', 'b', 'a']));
    await reloadManual(b);
    await expectRows(b, titles(['c', 'b', 'a']));
    await assertNoChoice(b);
  });
});

const unavailable = { status: 503, body: { code: 'UNAVAILABLE', retryable: true } };

test('a rejected write stays available for keyboard retry on a compact signed-in device', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const device = await open(server, { ui: ru, width: 390, expected503: 1,
      beforeSync({ request }, current) {
        if (!request.taskOrder?.write) return;
        current.beforeSync = null;
        return unavailable;
      },
    });
    await setSort(device);
    await expectRows(device, titles(['a', 'b', 'c']));
    await beginEdit(device);
    await move(device, 'Order b', 'up');
    const rejected = await waitForEvent(device, ({ request, status }) => request.taskOrder?.write && status === 503,
      'the synthetic failure did not intercept the intended order write');
    assert.deepEqual(server.order, ['a', 'b', 'c'], 'the failed request never committed');
    await reachRetryFromFailure(device);
    await device.page.keyboard.press('Enter');
    const retried = await waitForEvent(device, committed, 'retry did not receive an ACK');
    assert.deepEqual(retried.request.taskOrder.write, rejected.request.taskOrder.write, 'uncertain writes retry the same command');
    assert.deepEqual(server.order, ['b', 'a', 'c']);
    await expectRows(device, titles(['b', 'a', 'c']));
    await reloadManual(device);
    await expectRows(device, titles(['b', 'a', 'c']));
    await assertNoChoice(device);
  });
});

test('a lost acknowledgement survives reload and a different signed-in account without duplicate writes', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)));
  const otherServer = accountServer(['a', 'b'].map((id) => task(id, { title: `Other ${id}` })));
  let lostAck;
  await withBrowser(t, async (open) => {
    const device = await open(server, { expected503: 1,
      beforeSync({ request, headers }, current) {
        if (!request.taskOrder?.write || request.expectedUid !== owner.id) return;
        lostAck = server.exchange(request, headers).taskOrder.write;
        current.beforeSync = null;
        return unavailable;
      },
    });
    await setSort(device);
    await expectRows(device, titles(['a', 'b', 'c']));
    await beginEdit(device);
    await move(device, 'Order b', 'up');
    const lost = await waitForEvent(device, ({ request, status }) => request.taskOrder?.write && status === 503,
      'the browser did not attempt the order write with the lost receipt');
    await button(device.page, en.retry).waitFor();
    assert.equal(lostAck.kind, 'ack', 'the fixture committed before substituting the failure response');
    assert.deepEqual(server.order, ['b', 'a', 'c']);

    await device.page.waitForLoadState('networkidle');
    await device.page.goto('about:blank');
    device.actor = otherOwner;
    device.server = otherServer;
    await device.page.goto(origin.href, { waitUntil: 'domcontentloaded' });
    await setSort(device);
    await expectRows(device, ['Other a', 'Other b']);
    const otherEvents = device.events.filter(({ request }) => request.expectedUid === otherOwner.id);
    assert.ok(otherEvents.length > 0 && otherEvents.every(({ request }) => !request.taskOrder?.write && !request.operations.length),
      'overlapping task IDs in the next account do not receive the first account’s durable write');

    await device.page.waitForLoadState('networkidle');
    await device.page.goto('about:blank');
    device.actor = owner;
    device.server = server;
    await device.page.goto(origin.href, { waitUntil: 'domcontentloaded' });
    await setSort(device);
    const replay = await waitForEvent(device, committed, 'the original account did not replay its uncertain write after reload');
    assert.deepEqual(replay.request.taskOrder.write, lost.request.taskOrder.write);
    assert.deepEqual(replay.response.taskOrder.write, lostAck, 'the held historical receipt matches exactly');
    assert.equal(server.revision, lostAck.acceptedRevision, 'replay does not commit another revision');
    await expectRows(device, titles(['b', 'a', 'c']));
    await assertNoChoice(device);
  });
});

test('a local order save failure is recoverable and cannot send an undurable write', async (t) => {
  const server = accountServer(['a', 'b', 'c'].map((id) => task(id)));
  await withBrowser(t, async (open) => {
    const device = await open(server, { width: 390 });
    await setSort(device);
    await expectRows(device, titles(['a', 'b', 'c']));
    await beginEdit(device);
    await device.page.evaluate((key) => {
      const setItem = Storage.prototype.setItem;
      window.orderSaveFailures = 0;
      window.restoreOrderTestStorage = () => { Storage.prototype.setItem = setItem; };
      Storage.prototype.setItem = function (name, value) {
        if (this === window.localStorage && name === key) {
          window.orderSaveFailures += 1;
          throw new DOMException('Synthetic order fixture quota', 'QuotaExceededError');
        }
        return setItem.call(this, name, value);
      };
    }, orderKey);
    try {
      await move(device, 'Order b', 'up');
      await button(device.page, en.retry).waitFor();
      assert.ok(await device.page.evaluate(() => window.orderSaveFailures > 0), 'the targeted browser storage write was actually refused');
      assert.deepEqual(writes(device), [], 'an undurable intention never reaches the API');
      assert.deepEqual(server.order, ['a', 'b', 'c']);
      await reachRetryFromFailure(device);
    } finally {
      await device.page.evaluate(() => window.restoreOrderTestStorage());
    }
    assert.equal(await button(device.page, en.retry).evaluate((node) => node === document.activeElement && node.matches(':focus-visible')), true,
      'restoring storage access keeps visible keyboard focus on Retry');
    assert.deepEqual(writes(device), [], 'restored storage has not sent the edit before the focused Retry is activated');
    await device.page.keyboard.press('Enter');
    await waitForEvent(device, committed, 'the retained intention did not recover after storage was restored');
    await expectRows(device, titles(['b', 'a', 'c']));
    await reloadManual(device);
    await expectRows(device, titles(['b', 'a', 'c']));
  });
});
