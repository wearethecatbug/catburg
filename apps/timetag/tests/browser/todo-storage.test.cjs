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

async function createTask(page, title) {
  await page.getByRole('textbox', { name: 'Add task', exact: true }).fill(title);
  await page.getByRole('textbox', { name: 'Add task', exact: true }).locator('xpath=ancestor::form[1]').locator('.timetag-composer-add').click();
  await page.getByText(title, { exact: true }).waitFor({ state: 'visible' });
}

async function withPlanner(run, initialStorage = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const errors = [];
  try {
    await context.route('**/api/account/current', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }),
    }));
    await context.addInitScript((values) => {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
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
    await first.goto(baseUrl, { waitUntil: 'networkidle' });
    await run({ first, newPage, errors });
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

function recoveryKeys(snapshot, sourceGeneration = 'default') {
  return Object.keys(snapshot).filter((key) => key.startsWith(`timetag-tasks-recovery-${sourceGeneration}-`));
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

async function expectRecoveryMessage(page) {
  await page.locator('[role="alert"], [role="status"]').filter({ hasText: /storage|saved|recover|retry|conflict/i }).waitFor({ state: 'visible' });
}

test('a valid v1 snapshot is copied byte-for-byte to the default-generation recovery key before the first v2 commit', async () => {
  const legacyRaw = JSON.stringify(v1());
  await withPlanner(async ({ first }) => {
    await first.getByText(V1_TASK.title, { exact: true }).waitFor({ state: 'visible' });
    await createTask(first, 'Task after v1 migration');

    const after = await storageSnapshot(first);
    const recovery = recoveryKeys(after);
    assert.ok(recovery.length > 0, 'the v1 source has a default-generation recovery key');
    assert.ok(recovery.some((key) => after[key] === legacyRaw), 'the recovery key retains the exact valid v1 bytes');

    const writes = await storageWrites(first);
    const recoveryWrite = writes.findIndex(([key, value]) => key.startsWith('timetag-tasks-recovery-default-') && value === legacyRaw);
    const firstV2Commit = writes.findIndex(([key, value]) => {
      if (key !== STORAGE_KEY) return false;
      try { return JSON.parse(value).formatVersion === 2; } catch { return false; }
    });
    assert.ok(recoveryWrite >= 0, 'the browser observed the durable recovery write');
    assert.ok(firstV2Commit >= 0, 'the browser observed a v2 task commit');
    assert.ok(recoveryWrite < firstV2Commit, 'recovery is durable before the first v2 task commit');
  }, { [STORAGE_KEY]: legacyRaw });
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
