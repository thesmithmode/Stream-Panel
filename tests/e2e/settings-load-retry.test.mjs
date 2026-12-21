import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

test('settings load failure can be retried without leaving the page', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 320, height: 680 } });
    page.setDefaultTimeout(15000);
    let fail = true;
    await page.route('**/api/v1/settings', async (route) => {
      if (fail && route.request().method() === 'GET') {
        fail = false;
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'temporary failure' }),
        });
      } else await route.continue();
    });
    await goto(page, app.bootstrap());
    await navigate(page, 'Настройки');
    await page.getByRole('alert').getByText('temporary failure').waitFor();
    assert.equal(await page.getByText('Загружаем настройки…').count(), 0);
    await page.route('**/api/v1/backup', (route) => route.fulfill({ json: { filename: 'fixture.spbk' } }));
    await page.getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
    await page.getByText('Резервная копия: fixture.spbk').waitFor();
    assert.equal(await page.getByText('temporary failure').count(), 1);
    assert.equal(await page.getByText('Загружаем настройки…').count(), 0);
    await page.getByRole('button', { name: 'Повторить загрузку' }).click();
    await page.getByRole('button', { name: 'Сохранить настройки' }).waitFor();
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});
