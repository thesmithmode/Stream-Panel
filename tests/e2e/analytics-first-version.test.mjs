import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';

test('a report started before the first version check is saved for reopening', { timeout: 30000 }, async () => {
  const app = await application();
  const started = Promise.withResolvers();
  const checked = Promise.withResolvers();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 414, height: 896 }, isMobile: true, hasTouch: true });
    const url = new URL(app.bootstrap());
    url.searchParams.set('view', 'analytics');
    await page.exposeFunction('releaseReport', () => checked.resolve());
    await page.addInitScript(() =>
      window.addEventListener('sp:data-refresh', () => window.releaseReport(), { once: true }),
    );
    await page.route(
      (url) => url.pathname === '/api/v1/changes',
      async (route) => {
        await started.promise;
        await route.continue();
      },
    );
    await page.route(
      (url) => url.pathname === '/api/v1/analytics',
      async (route) => {
        started.resolve();
        await checked.promise;
        await route.continue();
      },
    );
    await goto(page, url.href);
    await page.locator('.analytics-kpis strong').first().waitFor({ timeout: 10000 });
    const reports = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('stream-panel-viewed-data');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const keys = db.transaction('responses').objectStore('responses').getAllKeys();
          keys.onsuccess = () => resolve(keys.result.filter((key) => key[2].startsWith('report:')).length);
          keys.onerror = () => reject(keys.error);
        });
      } finally {
        db.close();
      }
    });
    assert.equal(reports, 1);
    await saveCoverage(page);
  } finally {
    started.resolve();
    checked.resolve();
    await browser?.close();
    await app.close();
  }
});
