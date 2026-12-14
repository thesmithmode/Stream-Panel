import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { navigate } from '../helpers/navigation.mjs';

test('a late person-stat response cannot replace the selected period', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(10000);
    await page.goto(app.bootstrap());
    await navigate(page, 'Люди');
    await page.locator('.person-row').filter({ hasText: 'Тестовый зритель' }).click();
    const firstMetric = page.locator('.person-detail .kpi-strip strong').first();
    await firstMetric.waitFor();

    let releaseEarlierResponse;
    let earlierResponseStarted;
    const earlierResponse = new Promise((resolve) => (releaseEarlierResponse = resolve));
    const started = new Promise((resolve) => (earlierResponseStarted = resolve));
    await page.route('**/persons/*/stats?period=*', async (route) => {
      const response = await route.fetch();
      const value = await response.json();
      const requestedPeriod = new URL(route.request().url()).searchParams.get('period');
      value.messageCount = requestedPeriod;
      if (requestedPeriod === '7') {
        earlierResponseStarted();
        await earlierResponse;
      }
      await route.fulfill({ response, json: value });
    });

    const period = page.locator('.period-select select').first();
    await period.selectOption('7');
    await started;
    await period.selectOption('30');
    await page.waitForFunction(() => {
      const selected = document.querySelector('.period-select select');
      const metric = document.querySelector('.person-detail .kpi-strip strong');
      return selected?.value === '30' && metric?.textContent?.trim() === '30';
    });
    releaseEarlierResponse();
    await page.waitForTimeout(100);
    assert.equal(await firstMetric.textContent(), '30');
  } finally {
    await browser?.close();
    await app.close();
  }
});
