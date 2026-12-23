import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { startCoverage, saveCoverage, goto, reload } from '../helpers/browser-coverage.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';

test('person notes support mobile CRUD and return 409 without losing a stale draft', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10000);
    await startCoverage(page);
    await goto(page, app.bootstrap());
    await page.getByRole('button', { name: 'Люди', exact: true }).click();
    await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
    await page.getByRole('tab', { name: 'Заметки', exact: true }).click();
    const section = page.getByRole('region', { name: 'Заметки о человеке' });
    await section.getByLabel('Новая заметка').fill('Первая заметка\nВторая строка');
    let releaseSave;
    const holdSave = new Promise((resolve) => (releaseSave = resolve));
    await page.route('**/api/v1/persons/*/notes', async (route) => {
      if (route.request().method() === 'POST') await holdSave;
      await route.continue();
    });
    await section.getByRole('button', { name: 'Добавить заметку', exact: true }).click();
    assert.equal(await section.getByLabel('Новая заметка').isDisabled(), true);
    releaseSave();
    await section.locator('.note-body').filter({ hasText: 'Первая заметка' }).waitFor();
    await page.unroute('**/api/v1/persons/*/notes');
    const person = (await app.db.call('persons')).find((p) => p.display_name === 'Тестовый зритель');
    const note = (await app.db.call('personNotes', person.id))[0];
    const denied = await page.evaluate(
      async (id) =>
        (
          await fetch(`/api/v1/persons/${id}/notes`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body: 'Forbidden' }),
          })
        ).status,
      person.id,
    );
    assert.equal(denied, 403);
    await section.getByRole('button', { name: 'Редактировать заметку', exact: true }).click();
    await section.getByLabel('Текст заметки').fill('Мой несохранённый текст');
    await app.db.call('updatePersonNote', person.id, note.id, 'Из другого окна', 0);
    const conflict = page.waitForResponse((r) => r.url().endsWith('/update') && r.status() === 409);
    await section.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
    await conflict;
    await section.getByRole('alert').filter({ hasText: 'другом окне' }).waitFor();
    assert.equal(await section.getByLabel('Текст заметки').inputValue(), 'Мой несохранённый текст');
    await section.getByRole('button', { name: 'Отмена', exact: true }).click();
    await section.getByRole('button', { name: 'Редактировать заметку', exact: true }).click();
    await section.getByLabel('Текст заметки').fill('Исправленная заметка');
    await section.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
    await section.locator('.note-body').filter({ hasText: 'Исправленная заметка' }).waitFor();
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await assertUiLayout(page);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await reload(page);
    await page.getByRole('button', { name: 'Люди', exact: true }).click();
    await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
    await page.getByRole('tab', { name: 'Заметки', exact: true }).click();
    await section.locator('.note-body').filter({ hasText: 'Исправленная заметка' }).waitFor();
    await page.screenshot({ path: '/tmp/sp-notes-mobile.png', fullPage: true });
    assert.equal(await section.getByRole('button', { name: 'Удалить заметку', exact: true }).count(), 0);
    assert.equal(await section.getByRole('button', { name: 'Редактировать заметку', exact: true }).textContent(), '');
    await section.getByRole('button', { name: 'Редактировать заметку', exact: true }).click();
    const deleting = section.getByRole('button', { name: 'Удалить заметку', exact: true });
    assert.equal(await deleting.textContent(), '');
    await deleting.click();
    const dialog = page.getByRole('dialog', { name: 'Удалить заметку?' });
    await dialog.waitFor();
    await assertUiLayout(page);
    assert.equal((await app.db.call('personNotes', person.id)).length, 1, 'opening confirmation must not delete');
    assert.equal(
      await dialog.getByRole('button', { name: 'Отмена', exact: true }).evaluate((el) => el === document.activeElement),
      true,
    );
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await app.db.call('personNotes', person.id)).length, 1);
    await deleting.click();
    await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await app.db.call('personNotes', person.id)).length, 1);
    await deleting.click();
    await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await section.locator('article').waitFor({ state: 'detached' });
    assert.deepEqual(await app.db.call('personNotes', person.id), []);
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test('an old initial read cannot erase a note just saved on a phone', { timeout: 45000 }, async () => {
  const app = await application();
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7000);
    let first;
    const finished = Promise.withResolvers();
    for (const event of ['requestfinished', 'requestfailed'])
      page.on(event, (r) => {
        if (r === first) finished.resolve();
      });
    await page.route('**/api/v1/persons/*/notes', async (route) => {
      if (first || route.request().method() !== 'GET') return route.continue();
      first = route.request();
      const snapshot = await route.fetch();
      assert.deepEqual(await snapshot.json(), []);
      captured.resolve();
      await release.promise;
      await route.fulfill({ response: snapshot });
    });
    await goto(page, app.bootstrap());
    await page.getByRole('button', { name: 'Люди', exact: true }).click();
    await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
    await page.getByRole('tab', { name: 'Заметки', exact: true }).click();
    await captured.promise;
    const notes = page.getByRole('region', { name: 'Заметки о человеке' });
    await notes.getByLabel('Новая заметка').fill('Заметка из этой сессии');
    await notes.getByRole('button', { name: 'Добавить заметку' }).click();
    const saved = notes.getByText('Заметка из этой сессии', { exact: true });
    await saved.waitFor();
    release.resolve();
    await finished.promise;
    await page.waitForFunction(
      () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))),
    );
    assert.equal(await saved.count(), 1, 'older snapshot must not replace the saved list');
    await saveCoverage(page);
  } finally {
    release.resolve();
    await browser?.close();
    await app.close();
  }
});

test(
  'conflicting edits show the current text and a deleted note can be recovered without losing another draft',
  { timeout: 45000 },
  async () => {
    const app = await application();
    let browser;
    try {
      await seed(app);
      const person = (await app.db.call('persons')).find((p) => p.display_name === 'Тестовый зритель');
      const original = await app.db.call('createPersonNote', person.id, 'Начальный текст');
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 740 } });
      page.setDefaultTimeout(4500);
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Люди', exact: true }).click();
      await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
      await page.getByRole('tab', { name: 'Заметки', exact: true }).click();
      const panel = page.getByRole('region', { name: 'Заметки о человеке' });
      await panel.getByLabel('Новая заметка').fill('Отдельный черновик');
      await panel.getByRole('button', { name: 'Редактировать заметку' }).click();
      await panel.getByLabel('Текст заметки').fill('Мои правки');
      await app.db.call('updatePersonNote', person.id, original.id, 'Свежий текст из другого окна', 0);
      await panel.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
      await panel.getByRole('alert').filter({ hasText: 'другом окне' }).waitFor();
      await panel.getByText('Свежий текст из другого окна', { exact: true }).waitFor();
      assert.equal(await panel.getByLabel('Текст заметки').inputValue(), 'Мои правки');
      assert.equal((await app.db.call('personNotes', person.id))[0].body, 'Свежий текст из другого окна');
      await panel.getByRole('button', { name: 'Заменить актуальную моим текстом' }).click();
      await panel.locator('.note-body').filter({ hasText: 'Мои правки' }).waitFor();
      await panel.getByRole('button', { name: 'Редактировать заметку' }).click();
      await panel.getByLabel('Текст заметки').fill('Восстановленный текст');
      await app.db.call('deletePersonNote', person.id, original.id, 2);
      await panel.getByRole('button', { name: 'Сохранить заметку', exact: true }).click();
      await panel.getByRole('alert').filter({ hasText: 'удалена' }).waitFor();
      assert.equal(await panel.getByLabel('Текст удалённой заметки').inputValue(), 'Восстановленный текст');
      assert.deepEqual(await app.db.call('personNotes', person.id), []);
      await assertUiLayout(page);
      await panel.getByRole('button', { name: 'Сохранить как новую заметку' }).click();
      await panel.locator('.note-body').filter({ hasText: 'Восстановленный текст' }).waitFor();
      assert.equal(await panel.getByLabel('Новая заметка').inputValue(), 'Отдельный черновик');
      const rows = await app.db.call('personNotes', person.id);
      assert.equal(rows.length, 1);
      assert.notEqual(rows[0].id, original.id);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test('a deleted cached note keeps its draft when the first response arrives', { timeout: 45000 }, async () => {
  const app = await application();
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  let browser;
  try {
    await seed(app);
    const person = (await app.db.call('persons')).find((p) => p.display_name === 'Тестовый зритель');
    await app.db.call('createPersonNote', person.id, 'Другая запись');
    const original = await app.db.call('createPersonNote', person.id, 'Исходная заметка');
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7000);
    await goto(page, app.bootstrap());
    await page.getByRole('button', { name: 'Люди', exact: true }).click();
    await page.locator('.person-row').filter({ hasText: person.display_name }).click();
    const notes = () => page.getByRole('tab', { name: 'Заметки', exact: true }).click();
    await notes();
    await page.getByText('Исходная заметка', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Активность', exact: true }).click();
    await app.db.call('deletePersonNote', person.id, original.id, 0);
    await page.route('**/api/v1/persons/*/notes', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      held.resolve();
      await release.promise;
      await route.continue();
    });
    await notes();
    await held.promise;
    const panel = page.getByRole('region', { name: 'Заметки о человеке' });
    await panel
      .locator('article')
      .filter({ hasText: 'Исходная заметка' })
      .getByRole('button', { name: 'Редактировать заметку' })
      .click();
    await panel.getByLabel('Текст заметки').fill('Черновик из кеша');
    const response = page.waitForResponse((r) => r.url().endsWith('/notes') && r.request().method() === 'GET');
    release.resolve();
    assert.equal((await (await response).json()).length, 1);
    await panel.getByRole('button', { name: 'Сохранить как новую заметку' }).waitFor();
    assert.equal(await panel.getByLabel('Текст удалённой заметки').inputValue(), 'Черновик из кеша');
    assert.ok(await panel.getByRole('button', { name: 'Редактировать заметку' }).isDisabled());
    await panel.getByRole('button', { name: 'Сохранить как новую заметку' }).click();
    await panel.getByText('Черновик из кеша', { exact: true }).waitFor();
    const rows = await app.db.call('personNotes', person.id);
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].id, original.id);
    assert.equal(rows[0].body, 'Черновик из кеша');
    await saveCoverage(page);
  } finally {
    release.resolve();
    await browser?.close();
    await app.close();
  }
});
