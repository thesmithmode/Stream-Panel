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

test(
  'two settings tabs keep unrelated saved preferences and edits made while a save is in flight',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser, release;
    const delayed = new Promise((resolve) => {
      release = resolve;
    });
    try {
      browser = await launchBrowser();
      const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
      const a = await context.newPage(),
        b = await context.newPage();
      for (const tab of [a, b]) {
        tab.setDefaultTimeout(6000);
        await goto(tab, tab === a ? app.bootstrap() : app.origin);
        await navigate(tab, 'Настройки');
        await tab.getByLabel('Порог посещаемости, %').waitFor();
      }
      const save = (tab) => tab.getByRole('button', { name: 'Сохранить настройки', exact: true }).click();
      await a.getByLabel('Порог посещаемости, %').fill('66');
      await save(a);
      await a.getByText('Настройки профиля сохранены.', { exact: true }).waitFor();
      let received;
      const firstPost = new Promise((resolve) => {
        received = resolve;
      });
      let block = true;
      await b.route('**/api/v1/settings', async (route) => {
        if (!block || route.request().method() !== 'POST') return route.continue();
        block = false;
        const result = await route.fetch();
        received(await result.json());
        await delayed;
        await route.fulfill({ response: result });
      });
      await b.getByLabel('Часовой пояс аналитики').selectOption('UTC');
      await save(b);
      const persisted = await firstPost;
      await b.getByLabel('Период расчёта ядра').selectOption('30');
      release();
      assert.equal(
        persisted.regularThresholdPercent,
        66,
        'changing timezone in a stale second tab must preserve the first tab’s threshold',
      );
      assert.equal(persisted.coreWindowDays, 90, 'only submitted values are saved');
      await b.getByText('Есть новые несохранённые изменения.', { exact: true }).waitFor();
      assert.equal(await b.getByLabel('Период расчёта ядра').inputValue(), '30');
      assert.equal(await b.getByLabel('Порог посещаемости, %').inputValue(), '66');
      await save(b);
      await b.getByText('Настройки профиля сохранены.', { exact: true }).waitFor();
      const stored = await b.evaluate(() => fetch('/api/v1/settings').then((r) => r.json()));
      assert.deepEqual([stored.timezone, stored.coreWindowDays, stored.regularThresholdPercent], ['UTC', 30, 66]);
      await saveCoverage(a);
      await saveCoverage(b);
    } finally {
      release();
      await browser?.close();
      await app.close();
    }
  },
);
