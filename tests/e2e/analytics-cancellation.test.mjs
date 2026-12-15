import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { setFilter, navigate } from '../helpers/navigation.mjs';
test(
  'leaving a preparing filtered report stops polling and does not show an abort error',
  { timeout: 30000 },
  async () => {
    const app = await application();
    let browser;
    try {
      await seed(app);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(8000);
      const poll = Promise.withResolvers();
      let calls = 0;
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/v1/analytics?*', async (route) => {
        if (new URL(route.request().url()).searchParams.get('source') !== 'twitch') return route.continue();
        calls++;
        if (calls === 1) return route.fulfill({ json: { preparing: true } });
        // Hold the next chunk until navigation cancels it, regardless of runner speed.
        if (calls === 2) return poll.resolve(route.request());
        await route.abort();
      });
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      await page.locator('.audience-growth').waitFor();
      await setFilter(page, 'Площадка', 'twitch');
      const pending = await Promise.race([
        poll.promise,
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Filtered report did not request a second chunk')), 8000).unref();
        }),
      ]);
      const cancelled = page.waitForEvent('requestfailed', (request) => request === pending);
      await Promise.all([cancelled, navigate(page, 'Обзор')]);
      await page.locator('.channel-metrics').waitFor();
      assert.equal(calls, 2, 'unmounted report must stop requesting preparation chunks');
      assert.equal(await page.locator('[role="alert"]').count(), 0);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
