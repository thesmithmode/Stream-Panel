import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

test(
  'mobile analytics selection and Insights cached findings remain visible during refresh',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    let refreshing = false;
    const releaseUpdate = Promise.withResolvers();
    try {
      const sessionId = await seed(app);
      await app.db.call('endSession', sessionId, Date.now());
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
        errors = [];
      page.setDefaultTimeout(10000);
      page.on('pageerror', (error) => errors.push(error.message));
      const finding = (title) => ({
        id: title,
        kind: 'returning_audience',
        group: 'people',
        title,
        detail: 'Проверяемый вывод',
        basis: '',
        action: '',
        sampleSize: 2,
        evidence: [],
      });
      await page.route('**/api/v1/insights?*', async (route) => {
        const session = new URL(route.request().url()).searchParams.get('session');
        if (session !== sessionId) return route.continue();
        const title = refreshing ? 'Обновлённый вывод' : 'Первичный вывод';
        if (refreshing) await releaseUpdate.promise;
        return route.fulfill({ json: { insights: [finding(title)] } });
      });
      await goto(page, app.bootstrap());
      await navigate(page, 'Аналитика');
      await page.locator('.growth-plot').waitFor();
      const nav = page.locator('.analytics-mobile-navigation');
      await nav.getByRole('tab', { name: 'Время', exact: true }).click();
      await page.getByRole('tabpanel', { name: 'Время', exact: true }).waitFor();
      await nav.getByRole('tab', { name: 'Аудитория', exact: true }).click();
      await page.getByRole('tabpanel', { name: 'Аудитория', exact: true }).waitFor();
      await nav.getByRole('tab', { name: 'Динамика', exact: true }).click();
      await page.getByRole('tabpanel', { name: 'Динамика', exact: true }).waitFor();

      await navigate(page, 'Стримы');
      await page.locator(`[data-session-id="${sessionId}"] .stream-open`).click();
      const insights = page.getByRole('region', { name: 'Инсайты', exact: true });
      await insights.getByText('Первичный вывод', { exact: true }).waitFor();
      await page.waitForFunction(async (id) => {
        const storage = await new Promise((resolve, reject) => {
          const request = indexedDB.open('stream-panel-viewed-data');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return await new Promise((resolve, reject) => {
            const request = storage.transaction('responses').objectStore('responses').getAllKeys();
            request.onsuccess = () => resolve(request.result.some((key) => key[2] === `stream-insights:${id}`));
            request.onerror = () => reject(request.error);
          });
        } finally {
          storage.close();
        }
      }, sessionId);
      refreshing = true;
      const updateRequested = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname === '/api/v1/insights' && url.searchParams.get('session') === sessionId;
      });
      await Promise.all([updateRequested, reload(page)]);
      await insights.getByText('Первичный вывод', { exact: true }).waitFor();
      releaseUpdate.resolve();
      await insights.getByText('Обновлённый вывод', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      releaseUpdate.resolve();
      await browser?.close();
      await app.close();
    }
  },
);

test(
  'expanded analytics findings survive a real refresh of the same report, not a change of filters',
  { timeout: 60000 },
  async () => {
    const a = await application();
    let browser,
      version = 1;
    try {
      await seed(a);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(6000);
      await page.route('**/api/v1/analytics?*', async (route) => {
        const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
        const data = await response.json();
        if (!data.preparing)
          data.insights = Array.from({ length: version === 1 ? 5 : 6 }, (_, i) => ({
            id: 'finding-' + i,
            kind: 'returning_audience',
            group: 'people',
            title: 'Вывод ' + (i + 1),
            detail: 'Версия ' + version,
            action: '',
            basis: '',
            sampleSize: 2,
            evidence: [],
          }));
        await route.fulfill({ response, headers: { ...response.headers(), etag: '' }, json: data });
      });
      await goto(page, a.bootstrap());
      await navigate(page, 'Аналитика');
      const findings = page.getByRole('region', { name: 'Инсайты' });
      await findings.getByRole('button', { name: 'Показать все (5)' }).click();
      await findings.getByRole('heading', { name: 'Вывод 5' }).waitFor();
      version = 2;
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('sp:data-refresh', { detail: { force: true } })));
      await findings.getByText('Версия 2', { exact: true }).first().waitFor();
      assert.equal(
        await findings.locator('article').count(),
        6,
        'refresh must not hide an expanded list or newest findings',
      );
      await page.getByRole('button', { name: '7 дней', exact: true }).click();
      await findings.getByRole('button', { name: 'Показать все (6)' }).waitFor();
      assert.equal(await findings.locator('article').count(), 3, 'a different reporting period starts collapsed');
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await a.close();
    }
  },
);
