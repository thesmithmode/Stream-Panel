import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';

test(
  'donations hide unknown count and retry a failed page without replacing the visible page',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const now = Date.now();
      for (let i = 0; i < 12; i++) {
        await app.db.call('ingest', {
          source: 'donationalerts',
          accountId: 'test-recipient',
          externalId: `page-${i}`,
          type: 'donation',
          actor: { externalId: `name:donor ${i}`, displayName: `Donor ${i}` },
          occurredAtMs: now - i * 1000,
          receivedAtMs: now - i * 1000,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'rest',
          payload: { text: `Donation ${i}`, amountMinor: String(100 + i), currency: 'RUB' },
        });
      }
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));

      let firstRequest = true;
      await page.route('**/api/v1/donations?*', async (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.searchParams.has('offset') && firstRequest) {
          firstRequest = false;
          const response = await route.fetch();
          await new Promise((resolve) => setTimeout(resolve, 500));
          await route.fulfill({ response });
          return;
        }
        await route.continue();
      });

      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Донаты', exact: true }).click();
      const donations = page.getByRole('region', { name: 'Все донаты' });
      await page.getByText('Загружаем донаты…', { exact: true }).waitFor();
      assert.equal(await donations.locator('header h2 span').count(), 0, 'unknown count stays hidden while loading');
      await donations.getByText('Donation 0', { exact: true }).waitFor();
      assert.equal(await donations.locator('header h2 span').textContent(), '12');
      assert.equal(await donations.locator('[data-donation-id]').count(), 10);

      let failPage = true;
      await page.route('**/api/v1/donations?*', async (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.searchParams.get('offset') === '10' && failPage) {
          failPage = false;
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'temporary failure' }),
          });
          return;
        }
        await route.continue();
      });
      await donations.getByRole('button', { name: 'Следующие' }).click();
      await donations.getByRole('alert').waitFor();
      assert.equal(await donations.locator('[data-donation-id]').count(), 10, 'failed page keeps prior rows');
      assert.equal(
        await donations.getByText('1–10 из 12', { exact: true }).count(),
        1,
        'failed page keeps prior range',
      );
      await donations.getByRole('button', { name: 'Повторить загрузку' }).click();
      await donations.getByText('Donation 11', { exact: true }).waitFor();
      assert.equal(await donations.locator('[data-donation-id]').count(), 2);
      assert.equal(await donations.getByText('11–12 из 12', { exact: true }).count(), 1);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
