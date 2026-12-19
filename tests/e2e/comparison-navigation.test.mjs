import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate, refreshData } from '../helpers/navigation.mjs';

async function setup(t, direct = false) {
  const app = await application();
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
  });
  const url = new URL(app.bootstrap());
  url.searchParams.set('view', 'sessions');
  for (let i = 0; i < 2; i++) {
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
