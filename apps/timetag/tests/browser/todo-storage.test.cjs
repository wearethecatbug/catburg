const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

// This suite deliberately uses a fresh Chrome profile and a signed-out account
// response. It never reads a developer's browser data or a live account.
const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name a disposable local TimeTag server.');

const targetUrl = new URL(baseUrl);
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
if (!loopbackHosts.has(targetUrl.hostname) || targetUrl.port === '3003') {
  throw new Error('TIMETAG_E2E_URL must use a disposable loopback server on a non-3003 port.');
}

const STORAGE_KEY = 'timetag-tasks';
const V1_TASK = {
  id: 'v1-task', title: 'Recovered v1 task', workspace: 'work', status: 'active',
  timerMode: 'duration', remainingSec: 600, originalDurationSec: 600, timerStatus: 'idle',
  reminders: [], createdAt: '2035-01-01T00:00:00.000Z', updatedAt: '2035-01-01T00:00:00.000Z',
};
const V2_TODO = {
  id: 'todo-survives', title: 'Keep this checklist item',
  createdAt: '2035-01-01T00:00:00.000Z', updatedAt: '2035-01-01T00:00:00.000Z', completedAt: null,
};

function v1(tasks = [V1_TASK]) {
  return { formatVersion: 1, tasks, reminders: [] };
}

function v2(tasks = [], todos = [V2_TODO]) {
  return { formatVersion: 2, tasks, reminders: [], todos };
}

// Public legacy recovery-key format. Keeping this fixture local prevents an
// old-client compatibility oracle from invoking current code.
function legacyUnscopedV2RecoveryKey(raw) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `timetag-tasks-recovery-${raw.length}-${(hash >>> 0).toString(16)}`;
}

async function createTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  await page.getByText(title, { exact: true }).waitFor({ state: 'visible' });
}

async function withPlanner(run, initialStorage = {}, configureFirstPage) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const errors = [];
  try {
    await context.route('**/api/account/current', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }),
    }));
    await context.addInitScript((values) => {
      // A fresh client observes prior client writes; it is never reseeded.
      for (const [key, value] of Object.entries(values)) {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      }
    }, initialStorage);
    await context.addInitScript(() => {
      window.__timetagStorageWrites = [];
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function trackedSetItem(key, value) {
        window.__timetagStorageWrites.push([String(key), String(value)]);
        return originalSetItem.call(this, key, value);
      };
    });
    const newPage = async () => {
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      return page;
    };
    const first = await newPage();
    if (configureFirstPage) await configureFirstPage(first);
    await first.goto(baseUrl, { waitUntil: 'networkidle' });
    await run({ first, newPage, errors });
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function recoveryKeys(snapshot) {
  return Object.keys(snapshot).filter((key) => /^timetag-tasks-recovery-\d+-[0-9a-f]+$/.test(key));
}

async function storageSnapshot(page) {
  return page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])));
}

async function storageWrites(page) {
  return page.evaluate(() => window.__timetagStorageWrites);
}

async function waitForPersistedTask(page, title) {
  await page.waitForFunction(({ key, expectedTitle }) => {
    try {
      const snapshot = JSON.parse(localStorage.getItem(key));
      return Array.isArray(snapshot.tasks) && snapshot.tasks.some((task) => task.title === expectedTitle);
    } catch {
      return false;
    }
  }, { key: STORAGE_KEY, expectedTitle: title });
}

async function waitForPersistedV2Task(page, id) {
  await page.waitForFunction(({ key, expectedId }) => {
    try {
      const snapshot = JSON.parse(localStorage.getItem(key));
      return snapshot.formatVersion === 2 && Array.isArray(snapshot.tasks) && snapshot.tasks.some((task) => task.id === expectedId);
    } catch {
      return false;
    }
  }, { key: STORAGE_KEY, expectedId: id });
}

async function expectRecoveryMessage(page) {
  await page.locator('[role="alert"], [role="status"]').filter({ hasText: /storage|saved|recover|retry|conflict/i }).waitFor({ state: 'visible' });
}

async function openTodo(page) {
  const navigation = page.getByRole('navigation', { name: 'Planner sections', exact: true });
  const todo = navigation.getByRole('button', { name: 'To-do', exact: true });
  await todo.click();
  await todo.waitFor();
  assert.equal(await todo.getAttribute('aria-current'), 'page', 'To-do is the active section before checking checklist content');
}

test('a valid v1 snapshot is copied byte-for-byte to an old-client-owned recovery key before the first v2 commit', async () => {
  const legacyRaw = JSON.stringify(v1());
  await withPlanner(async ({ first }) => {
    await first.getByText(V1_TASK.title, { exact: true }).waitFor({ state: 'visible' });
    await createTask(first, 'Task after v1 migration');

    const after = await storageSnapshot(first);
    const recovery = recoveryKeys(after);
    assert.ok(recovery.length > 0, 'the v1 source has a recovery key an old client can clean up');
    assert.ok(recovery.some((key) => after[key] === legacyRaw), 'the recovery key retains the exact valid v1 bytes');

    const writes = await storageWrites(first);
    const recoveryWrite = writes.findIndex(([key, value]) => /^timetag-tasks-recovery-\d+-[0-9a-f]+$/.test(key) && value === legacyRaw);
    const firstV2Commit = writes.findIndex(([key, value]) => {
      if (key !== STORAGE_KEY) return false;
      try { return JSON.parse(value).formatVersion === 2; } catch { return false; }
    });
    assert.ok(recoveryWrite >= 0, 'the browser observed the durable recovery write');
    assert.ok(firstV2Commit >= 0, 'the browser observed a v2 task commit');
    assert.ok(recoveryWrite < firstV2Commit, 'recovery is durable before the first v2 task commit');
  }, { [STORAGE_KEY]: legacyRaw });
});

test('identical v1 bytes from separate source generations receive distinct old-client-owned recovery keys', async () => {
  const legacyRaw = JSON.stringify(v1());
  async function migrateAndFindRecovery(initialStorage, title) {
    let key;
    await withPlanner(async ({ first }) => {
      await first.getByText(V1_TASK.title, { exact: true }).waitFor({ state: 'visible' });
      await createTask(first, title);
      const snapshot = await storageSnapshot(first);
      key = recoveryKeys(snapshot).find((candidate) => snapshot[candidate] === legacyRaw);
    }, initialStorage);
    return key;
  }

  const defaultRecovery = await migrateAndFindRecovery({ [STORAGE_KEY]: legacyRaw }, 'Migrate default source');
  const alternateGeneration = 'independent-v1-source';
  const alternateRecovery = await migrateAndFindRecovery({
    'timetag-planner-active-generation': alternateGeneration,
    [`timetag-planner:${alternateGeneration}:${STORAGE_KEY}`]: legacyRaw,
  }, 'Migrate independent source');

  assert.match(defaultRecovery ?? '', /^timetag-tasks-recovery-\d+-[0-9a-f]+$/, 'the default source copy remains eligible for historical cleanup');
  assert.match(alternateRecovery ?? '', /^timetag-tasks-recovery-\d+-[0-9a-f]+$/, 'the independent source copy remains eligible for historical cleanup');
  assert.notEqual(alternateRecovery, defaultRecovery, 'the recovery-key binding distinguishes identical bytes from different active generations');
});

test('malformed task storage remains byte-for-byte intact and offers the user recovery', async () => {
  const malformed = '{not-json';
  await withPlanner(async ({ first }) => {
    await createTask(first, 'Task while saved data is malformed');
    assert.equal(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY), malformed, 'unknown malformed bytes remain recoverable');
    await expectRecoveryMessage(first);
  }, { [STORAGE_KEY]: malformed });
});

test('shared tabs retain todos after an explicit stale v1 overwrite and provide a recovery route', async () => {
  const staleV1Raw = JSON.stringify(v1());
  const sharedRaw = JSON.stringify(v2([V1_TASK]));
  await withPlanner(async ({ first, newPage }) => {
    const second = await newPage();
    await second.goto(baseUrl, { waitUntil: 'networkidle' });
    const secondSnapshot = JSON.parse(await second.evaluate((key) => localStorage.getItem(key), STORAGE_KEY));
    assert.ok(secondSnapshot.todos.some((todo) => todo.id === V2_TODO.id), 'the second tab reads the shared checklist data without reseeding');

    await second.evaluate(([key, value]) => localStorage.setItem(key, value), [STORAGE_KEY, staleV1Raw]);
    await expectRecoveryMessage(first);
    await openTodo(first);
    await first.getByText(V2_TODO.title, { exact: true }).waitFor({ state: 'visible' });

    await first.getByRole('button', { name: 'Recover storage', exact: true }).click();
    await waitForPersistedTask(first, V1_TASK.title);
    const raw = await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
    const stored = JSON.parse(raw);
    assert.equal(stored.formatVersion, 2, 'a user action resolves back to the current storage format');
    assert.ok(stored.todos.some((todo) => todo.id === V2_TODO.id), 'the stale v1 overwrite cannot silently discard todos');
    assert.equal(await first.getByRole('button', { name: 'Recover storage', exact: true }).count(), 0, 'successful recovery clears the resolved recovery action');
    await second.close();
  }, { [STORAGE_KEY]: sharedRaw });
});

test('Reload saved tasks explicitly adopts a legacy peer state once and retains the incoming v1 bytes for recovery', async () => {
  const localRaw = JSON.stringify(v2([V1_TASK]));
  const peerTask = { ...V1_TASK, id: 'peer-task', title: 'Saved by another tab' };
  const peerRaw = JSON.stringify(v1([peerTask]));
  await withPlanner(async ({ first, newPage }) => {
    const second = await newPage();
    await second.goto(baseUrl, { waitUntil: 'networkidle' });

    await second.evaluate(([key, value]) => localStorage.setItem(key, value), [STORAGE_KEY, peerRaw]);
    await expectRecoveryMessage(first);
    await openTodo(first);
    await first.getByText(V2_TODO.title, { exact: true }).waitFor({ state: 'visible' });

    first.once('dialog', (dialog) => dialog.accept());
    await first.getByRole('button', { name: 'Reload saved tasks', exact: true }).click();
    await waitForPersistedV2Task(first, peerTask.id);
    await first.getByRole('navigation', { name: 'Planner sections', exact: true }).getByRole('button', { name: 'Tasks', exact: true }).click();
    await first.getByText(peerTask.title, { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await first.getByRole('button', { name: 'Reload saved tasks', exact: true }).count(), 0, 'the adopted snapshot does not immediately re-open the same conflict');

    const after = await storageSnapshot(first);
    assert.ok(recoveryKeys(after).some((key) => after[key] === peerRaw), 'the incoming legacy snapshot remains byte-for-byte recoverable');
    const selected = JSON.parse(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY));
    assert.equal(selected.formatVersion, 2, 'the accepted legacy peer state is stored in the current schema');
    assert.deepEqual(selected.tasks.map((task) => task.id), [peerTask.id], 'the explicit choice adopts the peer task collection');
    assert.deepEqual(selected.todos, [], 'the explicit choice does not merge the discarded local checklist into the peer state');
    await second.close();
  }, { [STORAGE_KEY]: localRaw });
});

test('a normalization drain racing a legacy peer retains the confirmed TODO instead of silently accepting v1', async () => {
  const runningWithoutClock = {
    ...V1_TASK,
    id: 'legacy-running',
    title: 'Running task without a persisted clock',
    timerStatus: 'running',
  };
  const initialRaw = JSON.stringify(v2([runningWithoutClock]));
  const staleV1Raw = JSON.stringify(v1());
  await withPlanner(async ({ first }) => {
    await first.waitForFunction(({ key, taskId, expectedRaw, staleRaw }) => {
      try {
        return window.__timetagLegacyRaceInjected?.activeRaw === expectedRaw
          && window.__timetagLegacyRaceInjected?.recoveryRaw === expectedRaw
          && window.__timetagLegacyRaceInjected?.previousRunningTaskWasMissingClock
          && window.__timetagLegacyRaceInjected?.storageEvents === 0
          && localStorage.getItem(key) === staleRaw;
      } catch {
        return false;
      }
    }, { key: STORAGE_KEY, taskId: runningWithoutClock.id, expectedRaw: initialRaw, staleRaw: staleV1Raw });
    await openTodo(first);
    await expectRecoveryMessage(first);
    await first.getByRole('button', { name: V2_TODO.title, exact: true }).waitFor({ state: 'visible' });
    assert.equal(JSON.parse(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).formatVersion, 1, 'the peer bytes remain current until the user explicitly resolves the conflict');

    await first.getByRole('button', { name: 'Recover storage', exact: true }).click();
    await waitForPersistedV2Task(first, runningWithoutClock.id);
    await first.getByRole('button', { name: V2_TODO.title, exact: true }).waitFor({ state: 'visible' });
    const recovered = JSON.parse(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY));
    assert.ok(recovered.todos.some((todo) => todo.id === V2_TODO.id), 'recovery writes the confirmed checklist rather than the legacy peer projection');
    assert.equal(typeof recovered.tasks.find((task) => task.id === runningWithoutClock.id)?.lastTimerUpdateAt, 'string', 'the recovered running task remains normalized');
  }, { [STORAGE_KEY]: initialRaw }, async (first) => {
    await first.addInitScript(({ expectedRaw, staleRaw, taskId }) => {
      const nativeRequest = navigator.locks.request.bind(navigator.locks);
      let intercepted = false;
      let storageEvents = 0;
      window.addEventListener('storage', () => { storageEvents += 1; });
      navigator.locks.request = (name, ...args) => {
        if (name !== 'timetag-tasks' || intercepted) return nativeRequest(name, ...args);
        const activeRaw = localStorage.getItem('timetag-tasks');
        let recoveryRaw = null;
        for (let index = 0; index < localStorage.length; index += 1) {
          const key = localStorage.key(index);
          if (key && /^timetag-tasks-recovery-(?:[a-z0-9-]+-)?\d+-[0-9a-f]+$/.test(key) && localStorage.getItem(key) === expectedRaw) {
            recoveryRaw = localStorage.getItem(key);
            break;
          }
        }
        if (activeRaw !== expectedRaw || recoveryRaw !== expectedRaw) return nativeRequest(name, ...args);

        const previous = JSON.parse(activeRaw);
        const previousTask = previous.tasks.find((task) => task.id === taskId);
        intercepted = true;
        navigator.locks.request = nativeRequest;
        localStorage.setItem('timetag-tasks', staleRaw);
        window.__timetagLegacyRaceInjected = {
          activeRaw,
          recoveryRaw,
          previousRunningTaskWasMissingClock: previousTask?.timerStatus === 'running' && !Object.hasOwn(previousTask, 'lastTimerUpdateAt'),
          storageEvents,
        };
        return nativeRequest(name, ...args);
      };
    }, { expectedRaw: initialRaw, staleRaw: staleV1Raw, taskId: runningWithoutClock.id });
  });
});

test('an old tab interrupted after a real v2 active write recovers that exact latest snapshot instead of its stale earlier reference', async () => {
  const legacyRaw = JSON.stringify(v1());
  await withPlanner(async ({ first, newPage }) => {
    await openTodo(first);
    const input = first.getByRole('textbox', { name: 'Add to-do', exact: true });
    await input.fill('Earlier v2 target');
    await input.press('Enter');
    await first.getByRole('button', { name: 'Earlier v2 target', exact: true }).waitFor({ state: 'visible' });
    await first.waitForFunction((key) => {
      try {
        const value = JSON.parse(localStorage.getItem(key));
        return value.formatVersion === 2 && value.todos.some((todo) => todo.title === 'Earlier v2 target');
      } catch {
        return false;
      }
    }, STORAGE_KEY);
    await first.evaluate((key) => {
      const original = Storage.prototype.setItem;
      let armed = true;
      Storage.prototype.setItem = function captureActiveWrite(candidate, value) {
        let parsed;
        try { parsed = candidate === key ? JSON.parse(value) : null; } catch { parsed = null; }
        if (!armed || candidate !== key || parsed?.formatVersion !== 2) return original.call(this, candidate, value);
        window.__timetagInterruptedWrite = { before: Object.fromEntries(Object.keys(localStorage).map((name) => [name, localStorage.getItem(name)])) };
        const result = original.call(this, candidate, value);
        window.__timetagInterruptedWrite.after = Object.fromEntries(Object.keys(localStorage).map((name) => [name, localStorage.getItem(name)]));
        armed = false;
        Storage.prototype.setItem = original;
        return result;
      };
    }, STORAGE_KEY);
    await input.fill('Latest interrupted v2 target');
    await input.press('Enter');
    await first.getByRole('button', { name: 'Latest interrupted v2 target', exact: true }).waitFor({ state: 'visible' });
    await first.waitForFunction(() => Boolean(window.__timetagInterruptedWrite?.after));
    const interrupted = await first.evaluate(() => window.__timetagInterruptedWrite);
    const latestV2Raw = interrupted.after[STORAGE_KEY];
    assert.notEqual(interrupted.before[STORAGE_KEY], latestV2Raw, 'the observer captured the real active v2 write boundary');

    // Replay only the state captured at the real active-write cut. The old
    // client preserves its active raw bytes, then publishes its v1 view.
    await first.evaluate(({ snapshot, activeKey, recoveryKey, replacement }) => {
      localStorage.clear();
      Object.entries(snapshot).forEach(([key, value]) => localStorage.setItem(key, value));
      const active = localStorage.getItem(activeKey);
      localStorage.setItem(recoveryKey, active);
      localStorage.setItem(activeKey, replacement);
    }, { snapshot: interrupted.after, activeKey: STORAGE_KEY, recoveryKey: legacyUnscopedV2RecoveryKey(latestV2Raw), replacement: legacyRaw });
    await first.close();

    const restarted = await newPage();
    await restarted.goto(baseUrl, { waitUntil: 'networkidle' });
    await expectRecoveryMessage(restarted);
    assert.equal(await restarted.getByRole('button', { name: 'Recover storage', exact: true }).count(), 1, 'the new client does not overwrite the recoverable old-tab snapshot automatically');
    assert.equal(await restarted.evaluate((key) => localStorage.getItem(key), STORAGE_KEY), legacyRaw, 'the active legacy bytes remain intact until Recover is chosen');

    await restarted.getByRole('button', { name: 'Recover storage', exact: true }).click();
    await openTodo(restarted);
    await restarted.getByRole('button', { name: 'Latest interrupted v2 target', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await restarted.evaluate((key) => localStorage.getItem(key), STORAGE_KEY), latestV2Raw, 'Recover restores the exact latest v2 snapshot rather than the stale reference or a reconstructed merge');
    const after = await storageSnapshot(restarted);
    const migrationCopies = recoveryKeys(after);
    assert.ok(migrationCopies.length > 0 && migrationCopies.every((key) => /^timetag-tasks-recovery-\d+-[0-9a-f]+$/.test(key)), 'all migration raw copies use the historical unscoped recovery-key ownership pattern');
    assert.ok(Object.values(after).includes(legacyRaw), 'the explicit recovery retains the displaced legacy v1 bytes for the old client to clean up');
    assert.equal(await restarted.getByRole('button', { name: 'Recover storage', exact: true }).count(), 0, 'the resolved old-tab recovery is not offered again as stale work');
    await restarted.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key === 'timetag-tasks' || /^timetag-tasks-recovery-\d+-[0-9a-f]+$/.test(key)) localStorage.removeItem(key);
      }
    });
    const afterOldDelete = await storageSnapshot(restarted);
    assert.equal(Object.keys(afterOldDelete).filter((key) => key.startsWith('timetag-tasks-recovery-')).length, 0, 'the historical old-client Delete cleanup leaves no recovery-prefixed keys');
    assert.equal(Object.values(afterOldDelete).filter((value) => value === legacyRaw || value === latestV2Raw).length, 0, 'the historical old-client Delete cleanup owns every raw v1 and v2 migration copy');
  });
});

test('an old tab interrupted before a real v2 active write preserves the prior v2 and never selects the uncommitted update', async () => {
  const legacyRaw = JSON.stringify(v1());
  const initialV2Raw = JSON.stringify(v2());
  await withPlanner(async ({ first, newPage }) => {
    await openTodo(first);
    await first.getByRole('textbox', { name: 'Add to-do', exact: true }).fill('Earlier v2 target');
    await first.getByRole('textbox', { name: 'Add to-do', exact: true }).press('Enter');
    await first.getByRole('button', { name: 'Earlier v2 target', exact: true }).waitFor({ state: 'visible' });
    await first.waitForFunction(({ key, expectedTitle }) => {
      try {
        const snapshot = JSON.parse(localStorage.getItem(key));
        return snapshot.formatVersion === 2 && snapshot.todos.some((todo) => todo.title === expectedTitle);
      } catch {
        return false;
      }
    }, { key: STORAGE_KEY, expectedTitle: 'Earlier v2 target' });
    await first.evaluate((key) => {
      const original = Storage.prototype.setItem;
      let armed = true;
      Storage.prototype.setItem = function captureBeforeActiveWrite(candidate, value) {
        let parsed;
        try { parsed = candidate === key ? JSON.parse(value) : null; } catch { parsed = null; }
        if (armed && candidate === key && parsed?.formatVersion === 2) {
          window.__timetagInterruptedWrite = { before: Object.fromEntries(Object.keys(localStorage).map((name) => [name, localStorage.getItem(name)])) };
          armed = false;
          Storage.prototype.setItem = original;
        }
        return original.call(this, candidate, value);
      };
    }, STORAGE_KEY);
    await first.getByRole('textbox', { name: 'Add to-do', exact: true }).fill('Uncommitted latest target');
    await first.getByRole('textbox', { name: 'Add to-do', exact: true }).press('Enter');
    await first.waitForFunction(() => Boolean(window.__timetagInterruptedWrite?.before));
    const before = await first.evaluate(() => window.__timetagInterruptedWrite.before);
    const priorV2Raw = before[STORAGE_KEY];
    await first.evaluate(({ snapshot, activeKey, recoveryKey, replacement }) => {
      localStorage.clear();
      Object.entries(snapshot).forEach(([key, value]) => localStorage.setItem(key, value));
      const active = localStorage.getItem(activeKey);
      localStorage.setItem(recoveryKey, active);
      localStorage.setItem(activeKey, replacement);
    }, { snapshot: before, activeKey: STORAGE_KEY, recoveryKey: legacyUnscopedV2RecoveryKey(priorV2Raw), replacement: legacyRaw });
    await first.close();

    const restarted = await newPage();
    await restarted.goto(baseUrl, { waitUntil: 'networkidle' });
    await openTodo(restarted);
    await expectRecoveryMessage(restarted);
    await restarted.getByRole('button', { name: 'Recover storage', exact: true }).click();
    await openTodo(restarted);
    await restarted.getByRole('button', { name: 'Earlier v2 target', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await restarted.evaluate((key) => localStorage.getItem(key), STORAGE_KEY), priorV2Raw, 'before the real active write commits, recovery retains the prior v2 bytes');
    assert.equal(await restarted.getByRole('button', { name: 'Uncommitted latest target', exact: true }).count(), 0, 'the uncommitted active-write target is never selected');
  }, { [STORAGE_KEY]: initialV2Raw });
});

test('a quota failure keeps the task in memory, exposes retry, and persists it after retry succeeds', async () => {
  const prior = JSON.stringify(v2([V1_TASK]));
  await withPlanner(async ({ first }) => {
    await first.evaluate((key) => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function quotaFailure(candidate, value) {
        if (candidate === key) throw new DOMException('quota exhausted', 'QuotaExceededError');
        return original.call(this, candidate, value);
      };
      window.__restoreStorageSetItem = () => { Storage.prototype.setItem = original; };
    }, STORAGE_KEY);

    await createTask(first, 'Visible despite quota failure');
    assert.equal(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY), prior, 'failed persistence retains the last durable raw value');
    await first.getByText('Visible despite quota failure', { exact: true }).waitFor({ state: 'visible' });
    await expectRecoveryMessage(first);

    await first.evaluate(() => window.__restoreStorageSetItem());
    await first.getByRole('button', { name: /retry/i }).click();
    await waitForPersistedTask(first, 'Visible despite quota failure');
    const persisted = JSON.parse(await first.evaluate((key) => localStorage.getItem(key), STORAGE_KEY));
    assert.ok(persisted.tasks.some((task) => task.title === 'Visible despite quota failure'), 'retry persists the task that was retained in memory');
  }, { [STORAGE_KEY]: prior });
});
