import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate, refreshData } from '../helpers/navigation.mjs';

async function setup(t, direct = false, count = 2) {
  const app = await application();
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
  });
  const url = new URL(app.bootstrap());
  url.searchParams.set('view', 'sessions');
  for (let i = 0; i < count; i++) {
    const start = Date.UTC(2025, 9, i + 1, 13);
    const id = await app.db.call('startSession', 'owner', 'stream' + i, start, 'platform', start);
    await app.db.call('endSession', id, start + 3600000);
    if (direct) url.searchParams.append('compare', id);
  }
  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  page.setDefaultTimeout(12000);
  await goto(page, url.href);
  return { page, button: (name) => page.getByRole('button', { name, exact: true }) };
}

test('cancelled selection stays cleared on a second visit to stream history', async (t) => {
  const { page, button } = await setup(t);
  await button('Сравнить два последних').click();
  await button('Закрыть сравнение').click();
  await button('Отмена').click();
  await button('Выбрать').waitFor();
  await navigate(page, 'Обзор');
  await page.goBack();
  await page.locator('.stream-history').waitFor();
  assert.equal(await button('Отмена').count(), 0);
  await button('Сравнить два последних').waitFor();
  await saveCoverage(page);
});

test('closing a direct comparison during a refresh loads the stream list', { timeout: 60000 }, async (t) => {
  const { page, button } = await setup(t, true);
  await page.locator('.stream-comparison').waitFor();
  const status = Promise.withResolvers();
  await page.route('**/api/v1/status*', (route) => status.resolve(route), { times: 1 });
  await refreshData(page);
  const route = await status.promise;
  await button('Закрыть сравнение').click();
  await route.continue();
  await page.locator('.stream-history').waitFor();
  await button('Сравнить два последних').waitFor();
  assert.equal(await page.locator('[data-session-id]').count(), 2);
  await saveCoverage(page);
});

test('restores a saved comparison before the network responds after reload', { timeout: 60000 }, async (t) => {
  const { page, button } = await setup(t, true);
  await page.locator('.stream-comparison').waitFor();
  // Wait for the IndexedDB transaction to finish before simulating a reload.
  await page.waitForFunction(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('stream-panel-viewed-data');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('responses').objectStore('responses').getAllKeys();
        request.onsuccess = () => resolve(request.result.some((key) => key[2]?.startsWith('sessions/compare?')));
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
  const held = Promise.withResolvers(),
    release = Promise.withResolvers();
  await page.route('**/api/v1/sessions/compare?*', async (route) => {
    held.resolve();
    await release.promise;
    await route.continue().catch(() => {});
  });
  await reload(page);
  await held.promise;
  await page.getByText('Показаны сохранённые данные. Обновляем сравнение…').waitFor();
  await page.locator('.stream-comparison').waitFor();
  release.resolve();
  await page.getByText('Показаны сохранённые данные. Обновляем сравнение…').waitFor({ state: 'hidden' });
  await button('Закрыть сравнение').click();
  await saveCoverage(page);
});

test('a mobile comparison keeps the chosen pair when opening a stream or refreshing', { timeout: 60000 }, async (t) => {
  const { page } = await setup(t, true, 4);
  const ids = new URL(page.url()).searchParams.getAll('compare'),
    table = page.locator('.stream-comparison');
  await table.waitFor();
  await table.locator('select').selectOption(ids[3]);
  const compact = table.locator('thead .title').last();
  await compact.click();
  await page.locator('.stream-facts').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('stream'), ids[3]);
  await page.goBack();
  await table.waitFor();
  assert.equal(
    await table.locator('select').inputValue(),
    ids[3],
    'Back preserves the second visible stream, not the next one by position',
  );
  await reload(page);
  await table.waitFor();
  assert.equal(await table.locator('select').inputValue(), ids[3]);
  const link = table.getByRole('link', { name: /Открыть эфир/ }).last();
  assert.equal(new URL(await link.getAttribute('href'), page.url()).searchParams.get('stream'), ids[3]);
  const opened = page.context().waitForEvent('page');
  await link.click({ button: 'middle' });
  const other = await opened;
  await other.locator('.stream-facts').waitFor();
  assert.equal(new URL(other.url()).searchParams.get('stream'), ids[3]);
  assert.equal(await table.locator('select').inputValue(), ids[3], 'the original comparison stays put');
  await other.close();
  await saveCoverage(page);
});
