const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');

const baseUrl = process.env.TIMETAG_E2E_URL;
if (!baseUrl) throw new Error('TIMETAG_E2E_URL must name an isolated local TimeTag server.');
const origin = new URL(baseUrl);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || origin.pathname !== '/' || origin.port === '3003') {
  throw new Error('TIMETAG_E2E_URL must use an isolated loopback origin at /.');
}

const copy = {
  en: {
    nav: 'Planner sections', tasks: 'Tasks', reminders: 'Reminders', todo: 'To-do', add: 'Add to-do', submit: 'Add', blank: 'Enter a to-do before adding it.',
    completed: /^Completed · \d+$/, empty: 'No to-dos yet', allDone: 'Everything is completed', undo: 'Undo', save: 'Save', cancel: 'Cancel', rename: 'Rename', remove: 'Delete', restore: 'Restore',
    completedList: 'Completed to-dos', openList: 'Open to-dos',
  },
  ru: {
    nav: 'Разделы планировщика', tasks: 'Задачи', reminders: 'Напоминания', todo: 'Дела', add: 'Добавить дело', submit: 'Добавить', blank: 'Введите дело перед добавлением.',
    completed: /^Готово · \d+$/, empty: 'Дел пока нет', allDone: 'Всё выполнено', undo: 'Отменить', save: 'Сохранить', cancel: 'Отмена', rename: 'Переименовать', remove: 'Удалить', restore: 'Вернуть',
    completedList: 'Выполненные дела', openList: 'Открытые дела',
  },
};

const at = (seconds) => new Date(Date.UTC(2035, 0, 1, 9, 0, seconds)).toISOString();

function runningTask() {
  return {
    id: 'timer-task', title: 'Timer remains independent', workspace: 'work', status: 'active', timerMode: 'duration', remainingSec: 600, originalDurationSec: 900,
    timerStatus: 'running', lastTimerUpdateAt: at(0), timerControls: { autoStart: false, autoPlay: false, autoReset: false, allowOverdue: false },
    reminders: [], createdAt: at(0), updatedAt: at(0),
  };
}

function storedSnapshot(todos = []) {
  return JSON.stringify({ formatVersion: 2, tasks: [runningTask()], reminders: [], todos });
}

async function withTodoPage(run, { language = 'en', width = 390, theme = 'classic-light', todos = [] } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width, height: 844 }, locale: language === 'ru' ? 'ru-RU' : 'en-US', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const diagnostics = [];
  page.on('pageerror', (error) => diagnostics.push(`Page error: ${error.message}`));
  page.on('requestfailed', (request) => diagnostics.push(`Request failed: ${request.method()} ${request.url()}`));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(`Console error: ${message.text()}`);
  });
  try {
    await page.route('**/api/account/current', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ account: null }) }));
    await page.addInitScript(({ snapshot, selectedTheme }) => {
      if (localStorage.getItem('timetag-tasks') === null) localStorage.setItem('timetag-tasks', snapshot);
      localStorage.setItem('timetag-theme', selectedTheme);
    }, { snapshot: storedSnapshot(todos), selectedTheme: theme });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await run(page);
    assert.deepEqual(diagnostics, [], `no unexpected page, console, or request diagnostics: ${diagnostics.join('\n')}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

async function openTodo(page, text) {
  const navigation = page.getByRole('navigation', { name: text.nav, exact: true });
  const todo = navigation.getByRole('button', { name: text.todo, exact: true });
  await todo.click();
  await todo.waitFor();
  assert.equal(await todo.getAttribute('aria-current'), 'page', 'To-do navigation is the active screen');
  const main = page.getByRole('main', { name: text.todo, exact: true });
  assert.equal(await main.count(), 1, 'To-do renders one named accessible main region');
  assert.equal(await main.getByRole('heading', { name: text.todo, exact: true, level: 1 }).count(), 1, 'To-do main region exposes its level-one accessible heading');
  return todo;
}

async function waitForFocus(page, locator, message) {
  await page.waitForFunction((element) => document.activeElement === element, await locator.elementHandle());
  assert.equal(await locator.evaluate((element) => document.activeElement === element), true, message);
}

function todoInput(page, text) {
  return page.getByRole('textbox', { name: text.add, exact: true });
}

async function addTodo(page, text, title, submit = 'enter') {
  const input = todoInput(page, text);
  await input.fill(title);
  if (submit === 'button') await page.getByRole('button', { name: text.submit, exact: true }).click();
  else await input.press('Enter');
  await page.getByRole('list', { name: text.openList, exact: true }).getByText(title.trim(), { exact: true }).waitFor();
  await waitForFocus(page, input, 'adding a to-do returns focus to the input');
}

function completedDisclosure(page, text) {
  return page.locator('summary').filter({ hasText: text.completed });
}

async function openCompleted(page, text) {
  const disclosure = completedDisclosure(page, text);
  await disclosure.waitFor();
  const details = disclosure.locator('xpath=ancestor::details[1]');
  if ((await details.getAttribute('open')) === null) await disclosure.click();
  return details;
}

test('TODO navigation retains three reachable section controls on narrow and desktop layouts in every theme', async (t) => {
  for (const language of ['en', 'ru']) {
    for (const theme of ['classic-light', 'classic-dark', 'airy-pink', 'night-shift']) {
      await t.test(`${language} ${theme}`, async () => {
        for (const width of [320, 390, 1280]) {
          const text = copy[language];
          await withTodoPage(async (page) => {
            const navigation = page.getByRole('navigation', { name: text.nav, exact: true });
            const tasks = navigation.getByRole('button', { name: text.tasks, exact: true });
            const reminders = navigation.getByRole('button', { name: text.reminders, exact: true });
            const todo = await openTodo(page, text);
            assert.equal(await page.locator('.timetag-shell').getAttribute('data-theme'), theme, 'the TODO view uses the selected theme token set');
            for (const [name, control] of [['tasks', tasks], ['reminders', reminders], ['todo', todo]]) {
              const box = await control.boundingBox();
              assert.ok(box && box.width >= 44 && box.height >= 44, `${name} keeps a usable target`);
              assert.ok(box.x >= 0 && box.x + box.width <= width, `${name} remains within the viewport`);
            }
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'navigation introduces no horizontal overflow');
            await tasks.click();
            assert.equal(await tasks.getAttribute('aria-current'), 'page', 'Tasks remains reachable after TODO');
            await reminders.click();
            assert.equal(await reminders.getAttribute('aria-current'), 'page', 'Reminders remains reachable after TODO');
          }, { language, width, theme });
        }
      });
    }
  }
});

test('TODO adds trimmed items once, rejects blank input, completes and undoes at the prior open position', async () => {
  const text = copy.en;
  await withTodoPage(async (page) => {
    await openTodo(page, text);
    const input = todoInput(page, text);
    await input.fill('  ');
    await input.press('Enter');
    await page.getByText(text.blank, { exact: true }).waitFor();
    assert.equal(await page.getByRole('list', { name: text.openList, exact: true }).getByRole('listitem').count(), 0, 'blank input creates no record');
    await waitForFocus(page, input, 'blank feedback restores input focus');

    await addTodo(page, text, '  First item  ');
    await addTodo(page, text, 'Second item', 'button');
    const openList = page.getByRole('list', { name: text.openList, exact: true });
    const openItems = openList.getByRole('listitem');
    const [firstBox, secondBox] = await Promise.all([openItems.nth(0).boundingBox(), openItems.nth(1).boundingBox()]);
    assert.ok(firstBox && secondBox && firstBox.y < secondBox.y, 'open items retain creation order');

    const firstCheck = page.getByRole('checkbox', { name: 'Mark First item as done', exact: true });
    await firstCheck.click();
    const completed = completedDisclosure(page, text);
    await completed.waitFor();
    assert.equal(await openItems.count(), 1, 'completion moves the item out of the open list');
    await waitForFocus(page, page.getByRole('checkbox', { name: 'Mark Second item as done', exact: true }), 'completion moves keyboard focus to the next open item');
    await page.getByRole('button', { name: text.undo, exact: true }).click();
    await page.getByRole('checkbox', { name: 'Mark First item as done', exact: true }).waitFor();
    const [restoredFirst, restoredSecond] = await Promise.all([openItems.nth(0).boundingBox(), openItems.nth(1).boundingBox()]);
    assert.ok(restoredFirst && restoredSecond && restoredFirst.y < restoredSecond.y, 'Undo restores the original open-list position');
  });
});

test('TODO keeps only session UI state across navigation while persisted records survive reload', async () => {
  const text = copy.en;
  await withTodoPage(async (page) => {
    await openTodo(page, text);
    await page.getByText(text.empty, { exact: true }).waitFor();
    await addTodo(page, text, 'Persisted item');
    const input = todoInput(page, text);
    await input.fill('Unsubmitted draft');
    await page.getByRole('checkbox', { name: 'Mark Persisted item as done', exact: true }).click();
    const completed = completedDisclosure(page, text);
    await completed.click();
    await page.getByText(text.allDone, { exact: true }).waitFor();
    await page.getByRole('button', { name: text.tasks, exact: true }).click();
    await openTodo(page, text);
    assert.equal(await input.inputValue(), 'Unsubmitted draft', 'an unsubmitted draft stays in the same session across navigation');
    assert.notEqual(await completedDisclosure(page, text).locator('xpath=ancestor::details[1]').getAttribute('open'), null, 'completed disclosure keeps its session state');

    await page.reload({ waitUntil: 'networkidle' });
    await openTodo(page, text);
    assert.equal(await todoInput(page, text).inputValue(), '', 'drafts do not survive reload');
    assert.equal(await completedDisclosure(page, text).locator('xpath=ancestor::details[1]').getAttribute('open'), null, 'disclosure state does not persist');
    await openCompleted(page, text);
    await page.getByRole('button', { name: 'Persisted item', exact: true }).waitFor();
  });
});

test('TODO rename, delete undo, completed restore, keyboard completion and long titles preserve the independent task surface', async () => {
  const text = copy.en;
  const longTitle = 'A deliberately long independent to-do title that must wrap safely on a narrow mobile screen without creating horizontal overflow';
  await withTodoPage(async (page) => {
    await openTodo(page, text);
    await addTodo(page, text, 'Rename me');
    const actions = page.getByRole('button', { name: 'Actions for Rename me', exact: true });
    await actions.click();
    await page.keyboard.press('Escape');
    await waitForFocus(page, actions, 'Escape closes the action menu and restores its trigger focus');
    await page.getByRole('button', { name: 'Rename me', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Rename Rename me', exact: true });
    await editor.fill('Renamed');
    await page.getByRole('button', { name: text.save, exact: true }).click();
    await page.getByRole('button', { name: 'Renamed', exact: true }).waitFor();
    await page.getByRole('checkbox', { name: 'Mark Renamed as done', exact: true }).waitFor();

    const renamedActions = page.getByRole('button', { name: 'Actions for Renamed', exact: true });
    await renamedActions.click();
    await page.getByRole('menuitem', { name: text.remove, exact: true }).click();
    await page.getByRole('button', { name: 'Renamed', exact: true }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: text.undo, exact: true }).click();
    await page.getByRole('checkbox', { name: 'Mark Renamed as done', exact: true }).waitFor();

    const toggle = page.getByRole('checkbox', { name: 'Mark Renamed as done', exact: true });
    await toggle.focus();
    await page.keyboard.press('Space');
    await openCompleted(page, text);
    await page.getByRole('button', { name: 'Actions for Renamed', exact: true }).click();
    await page.getByRole('menuitem', { name: text.restore, exact: true }).click();
    await page.getByRole('checkbox', { name: 'Mark Renamed as done', exact: true }).waitFor();

    await addTodo(page, text, longTitle);
    await addTodo(page, text, 'Rapid one');
    await addTodo(page, text, 'Rapid two');
    await page.waitForTimeout(1100);
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('timetag-tasks')));
    assert.equal(stored.todos.length, 4, 'three rapid additions create three independent checklist records exactly once');
    assert.equal(stored.tasks.length, 1, 'TODO commands do not alter the task collection');
    assert.equal(stored.tasks[0].id, 'timer-task', 'the running task remains the same task while TODO changes');
    assert.equal(stored.tasks[0].timerStatus, 'running', 'TODO commands do not pause the running timer');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'long TODO text wraps instead of overflowing at 390px');
    assert.equal(await page.getByRole('group', { name: 'Task controls', exact: true }).count(), 0, 'TODO does not expose task controls');
    assert.equal(await page.getByRole('navigation', { name: 'Task tools', exact: true }).count(), 0, 'TODO does not expose the task dock');
  }, { width: 390 });
});

test('TODO keeps the last open and completed action menus fully reachable on a short 320px viewport', async () => {
  const text = copy.en;
  const seed = [
    {
      id: 'completed-tail', title: 'Completed tail', createdAt: at(1), updatedAt: at(2), completedAt: at(2),
    },
    ...Array.from({ length: 10 }, (_, index) => ({
      id: `open-${index + 1}`,
      title: `Open item ${index + 1}`,
      createdAt: at(index + 3),
      updatedAt: at(index + 3),
      completedAt: null,
    })),
  ];
  await withTodoPage(async (page) => {
    await page.setViewportSize({ width: 320, height: 620 });
    await openTodo(page, text);

    const assertMenu = async (title, expectedItems) => {
      const trigger = page.getByRole('button', { name: `Actions for ${title}`, exact: true });
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      const menu = page.getByRole('menu');
      await menu.waitFor();
      const items = expectedItems.map((name) => menu.getByRole('menuitem', { name, exact: true }));
      await waitForFocus(page, items[0], `${title} menu moves focus to its first action`);
      const [menuBox, contentBox, itemBoxes] = await Promise.all([
        menu.boundingBox(),
        page.locator('.timetag-content').boundingBox(),
        Promise.all((await menu.getByRole('menuitem').all()).map((item) => item.boundingBox())),
      ]);
      assert.ok(contentBox, 'the TODO scroll area is measurable');
      assert.ok(menuBox && menuBox.y >= contentBox.y && menuBox.y + menuBox.height <= 620, `${title} menu stays entirely within the visible TODO scroll area`);
      assert.equal(itemBoxes.length, expectedItems.length, `${title} menu exposes every expected action`);
      assert.ok(itemBoxes.every((box) => box && box.y >= contentBox.y && box.y + box.height <= 620), `${title} actions remain visible without another scroll`);
      for (let index = 1; index < items.length; index += 1) {
        await page.keyboard.press('ArrowDown');
        await waitForFocus(page, items[index], `${title} ArrowDown reaches action ${index + 1}`);
      }
      await page.keyboard.press('ArrowDown');
      await waitForFocus(page, items[0], `${title} ArrowDown wraps to the first action`);
      await page.keyboard.press('ArrowUp');
      await waitForFocus(page, items.at(-1), `${title} ArrowUp wraps to the last action`);
      await page.keyboard.press('Escape');
      await waitForFocus(page, trigger, `${title} Escape closes the menu and restores its trigger`);
    };

    await assertMenu('Open item 1', [text.rename, text.remove]);
    await openCompleted(page, text);
    await assertMenu('Completed tail', [text.rename, text.restore, text.remove]);
  }, { width: 320, todos: seed });
});

test('a stale TODO rename retains the draft, tells the user to copy, cancel, and reopen, and cannot overwrite a newer peer value', async () => {
  const text = copy.en;
  const originalTitle = 'Original checklist item';
  const peerTitle = 'Peer rename wins';
  const retainedDraft = 'My still-unsaved rename';
  await withTodoPage(async (page) => {
    await openTodo(page, text);
    await addTodo(page, text, originalTitle);
    await page.getByRole('button', { name: `Actions for ${originalTitle}`, exact: true }).click();
    await page.getByRole('menuitem', { name: text.rename, exact: true }).click();
    const rename = page.getByRole('textbox', { name: `Rename ${originalTitle}`, exact: true });
    await rename.fill(retainedDraft);

    await page.evaluate(({ originalTitle, peerTitle }) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const key = generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks';
      const previous = localStorage.getItem(key);
      const snapshot = JSON.parse(previous);
      const next = JSON.stringify({
        ...snapshot,
        todos: snapshot.todos.map((todo) => todo.title === originalTitle
          ? { ...todo, title: peerTitle, updatedAt: '2035-01-01T09:01:00.000Z' }
          : todo),
      });
      localStorage.setItem(key, next);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue: previous, newValue: next, storageArea: localStorage }));
    }, { originalTitle, peerTitle });
    await page.waitForFunction((title) => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      const raw = localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks');
      return JSON.parse(raw).todos.some((todo) => todo.title === title);
    }, peerTitle);

    const liveRename = page.getByRole('textbox', { name: `Rename ${peerTitle}`, exact: true });
    await liveRename.waitFor();
    const editor = liveRename.locator('xpath=ancestor::form');
    await editor.getByRole('button', { name: text.save, exact: true }).click();
    const conflict = editor.getByRole('alert');
    await conflict.waitFor();
    assert.equal(await conflict.textContent(), 'This to-do changed elsewhere. Copy your draft first, then cancel and reopen it to see the latest version.', 'the stale rename gives an accurate non-destructive resolution path');
    assert.equal(await liveRename.inputValue(), retainedDraft, 'the rejected rename preserves the user draft for resolution');
    const persisted = await page.evaluate(() => {
      const generation = localStorage.getItem('timetag-planner-active-generation');
      return JSON.parse(localStorage.getItem(generation ? `timetag-planner:${generation}:timetag-tasks` : 'timetag-tasks'));
    });
    assert.equal(persisted.todos.find((todo) => todo.title === peerTitle)?.title, peerTitle, 'the stale submission cannot overwrite the newer peer rename');
    await editor.getByRole('button', { name: text.cancel, exact: true }).click();
    await page.getByRole('button', { name: peerTitle, exact: true }).click();
    const reopened = page.getByRole('textbox', { name: `Rename ${peerTitle}`, exact: true });
    await reopened.waitFor();
    assert.equal(await reopened.inputValue(), peerTitle, 'after copying the retained draft and cancelling, reopening reads the peer’s latest title');
  });
});
