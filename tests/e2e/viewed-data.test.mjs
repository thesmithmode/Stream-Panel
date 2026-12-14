import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';

test(
  'a reopened panel restores viewed data after session validation and updates it in the background',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser, access, refresh;
    try {
      await seed(app);
      browser = await launchBrowser();
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const first = await context.newPage();
      await goto(first, app.bootstrap());
      await first.locator('.channel-metrics').waitFor();
      const count = await first.locator('.total-streams strong').textContent();
      await first.waitForFunction(async () => {
        const storage = await new Promise((resolve) => {
          const request = indexedDB.open('stream-panel-viewed-data');
          request.onsuccess = () => resolve(request.result);
        });
        try {
          return await new Promise((resolve) => {
            const request = storage.transaction('responses').objectStore('responses').getAllKeys();
            request.onsuccess = () => resolve(request.result.some((key) => key[2] === 'overview'));
          });
        } finally {
          storage.close();
        }
      });
      const url = first.url();
      await saveCoverage(first);
      await first.close();

      const next = await context.newPage();
      await next.route('**/api/v1/status', async (route) => {
        await new Promise((resolve) => (access = resolve));
        await route.continue();
      });
      await next.route('**/api/v1/overview', async (route) => {
        await new Promise((resolve) => (refresh = resolve));
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({ response, json: { ...json, streams: 42 } });
      });
      const checking = next.waitForRequest('**/api/v1/status');
      await goto(next, url);
      await checking;
      assert.equal(await next.locator('.channel-metrics').count(), 0, 'cache stays hidden until access is verified');
      access();
      await next.locator('.channel-metrics').waitFor();
      assert.equal(await next.locator('.total-streams strong').textContent(), count);
      assert.ok(refresh, 'network request proceeds while the saved count is visible');
      refresh();
      await next.locator('.total-streams strong').getByText('42', { exact: true }).waitFor();
      assert.equal(await next.getByRole('button', { name: 'Войти', exact: true }).count(), 0);
      await saveCoverage(next);
    } finally {
      access?.();
      refresh?.();
      await browser?.close();
      await app.close();
    }
  },
);
