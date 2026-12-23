import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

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
      assert.equal(await donations.getAttribute('aria-busy'), 'true');
      assert.equal(await donations.locator('header h2 span').count(), 0, 'unknown count stays hidden while loading');
      await donations.getByText('Donation 0', { exact: true }).waitFor();
      assert.equal(await donations.getAttribute('aria-busy'), 'false');
      assert.equal(await donations.locator('header h2 span').textContent(), '12');
      assert.equal(await donations.locator('[data-donation-id]').count(), 10);
      const pager = donations.locator('.donation-list > .actions'),
        pagerButtons = await pager.getByRole('button').all();
      for (const button of pagerButtons) {
        const box = await button.boundingBox();
        assert.ok(box && box.height >= 44, 'mobile pagination controls have a 44px touch target');
      }
      assert.ok(
        await donations.evaluate((element) => element.scrollWidth <= element.clientWidth),
        'donation list fits the mobile viewport without horizontal scrolling',
      );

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

test('donation overview shows zero for recent totals and preserves unlinked rows', { timeout: 60000 }, async () => {
  const app = await application();
  let browser;
  try {
    await seed(app);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.route('**/api/v1/donations/totals', (route) =>
      route.fulfill({ json: { totals: { RUB: '25000' }, totals30: {} } }),
    );
    await goto(page, app.bootstrap());
    await navigate(page, 'Стримы');
    const summary = page.getByRole('button', { name: 'Донаты за 30 дней и всё время' });
    await summary.getByText('0,00 RUB', { exact: true }).waitFor();
    await summary.getByText('250,00 RUB', { exact: true }).waitFor();

    await summary.click();
    const donations = page.getByRole('region', { name: 'Все донаты' });
    await donations.getByText('Тестовая сумма', { exact: true }).waitFor();
    assert.equal(await donations.getByText('Без привязки к эфиру', { exact: true }).count(), 1);
    assert.equal(await donations.getByText('2026-10-06 20:00:00 · время DA', { exact: true }).count(), 1);
    assert.deepEqual(errors, []);
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test(
  'donation totals reuse a partial snapshot and coalesce refreshes until fresh totals arrive',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    const release = Promise.withResolvers();
    try {
      await seed(app);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(8000);
      let requests = 0;
      await page.route('**/api/v1/donations/totals', async (route) => {
        requests++;
        if (requests === 1) return route.fulfill({ json: { totals: { RUB: '25000' } } });
        await release.promise;
        await route.fulfill({ json: { totals: { RUB: '35000' }, totals30: { RUB: '10000' } } });
      });
      await goto(page, app.bootstrap());
      await navigate(page, 'Стримы');
      const summary = page.getByRole('button', { name: 'Донаты за 30 дней и всё время' });
      await summary.getByText('250,00 RUB', { exact: true }).waitFor();
      await navigate(page, 'Обзор');
      await summary.waitFor({ state: 'detached' });
      await Promise.all([page.waitForRequest('**/api/v1/donations/totals'), navigate(page, 'Стримы')]);
      await summary.getByText('250,00 RUB', { exact: true }).waitFor();
      assert.equal(await summary.locator('strong').first().textContent(), '…');
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('sp:data-refresh'));
        window.dispatchEvent(new CustomEvent('sp:data-refresh'));
      });
      release.resolve();
      await summary.getByText('350,00 RUB', { exact: true }).waitFor();
      await summary.getByText('100,00 RUB', { exact: true }).waitFor();
      assert.equal(requests, 2);
      await saveCoverage(page);
    } finally {
      release.resolve();
      await browser?.close();
      await app.close();
    }
  },
);

test('a manual refresh while totals are loading reads the new revision once', { timeout: 30000 }, async () => {
  const app = await application();
  const release = Promise.withResolvers();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(7000);
    let requests = 0;
    await page.route('**/api/v1/donations/totals', async (route) => {
      const current = ++requests;
      if (current === 1) await release.promise;
      await route.fulfill({ json: { totals: { RUB: current === 1 ? '100' : '200' }, totals30: {} } });
    });
    await goto(page, app.bootstrap());
    await Promise.all([page.waitForRequest('**/api/v1/donations/totals'), navigate(page, 'Стримы')]);
    await page.locator('.manual-refresh:visible').click();
    await page.locator('.manual-refresh:visible:enabled').waitFor();
    release.resolve();
    await page.getByText('2,00 RUB', { exact: true }).waitFor();
    assert.equal(requests, 2);
    await saveCoverage(page);
  } finally {
    release.resolve();
    await browser?.close();
    await app.close();
  }
});

test(
  'a donation opens its archived stream and Back restores the ledger page; a removed last page recovers',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const start = Date.now() - 2 * 86400000;
      const session = await app.db.call(
        'observePlatformStream',
        'twitch',
        'owner',
        'donation-link',
        start,
        start,
        null,
        'Архив доната',
      );
      await app.db.call('endSession', session, start + 600000);
      const second = await app.db.call(
        'observePlatformStream',
        'twitch',
        'owner',
        'second',
        start + 86400000,
        start + 86400000,
        null,
        'Вторая часть',
      );
      await app.db.call('endSession', second, start + 86400000 + 600000);
      for (let n = 0; n < 11; n++) {
        const at = start + (n === 10 ? 86400000 : 0) + 1000 + n * 1000;
        await app.db.call('ingest', {
          source: 'donationalerts',
          accountId: 'recipient',
          externalId: 'archive-tip-' + n,
          actor: null,
          type: 'donation',
          occurredAtMs: at,
          receivedAtMs: at,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'rest',
          payload: { amountMinor: '100', currency: 'RUB', text: 'Донат архива ' + n },
        });
      }
      await app.db.call('mergeSessions', [session, second]);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
      page.setDefaultTimeout(6000);
      await goto(page, app.bootstrap());
      await navigate(page, 'Донаты');
      const ledger = page.getByRole('region', { name: 'Все донаты' });
      await ledger.getByRole('button', { name: 'Следующие', exact: true }).click();
      await ledger.getByText('11–11 из 11', { exact: true }).waitFor();
      const row = ledger.locator('article').filter({ hasText: 'Донат архива 0' }),
        link = row.getByRole('link', { name: 'Открыть эфир доната' });
      assert.deepEqual((await app.db.call('donations', undefined, 10, 10)).items[0].sessionIds, [session]);
      await link.waitFor({ timeout: 2500 });
      assert.equal(new URL(await link.getAttribute('href'), app.origin).searchParams.get('stream'), session);
      assert.ok((await link.boundingBox()).height >= 44);
      await link.click();
      await page.waitForURL((u) => u.searchParams.get('view') === 'stream' && u.searchParams.get('stream') === session);
      const scoped = page.getByRole('region', { name: 'Донаты стрима' });
      await scoped.getByRole('button', { name: 'Следующие', exact: true }).click();
      await scoped.getByText('11–11 из 11', { exact: true }).waitFor();
      await app.db.call('unmergeSessions', session);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('sp:data-refresh')));
      await scoped.getByText('Донат архива 9', { exact: true }).waitFor();
      assert.equal(await scoped.locator('article').count(), 10);
      assert.equal(await scoped.getByText('Донатов в этом стриме пока нет.', { exact: true }).count(), 0);
      await page.goBack();
      await ledger.getByText('11–11 из 11', { exact: true }).waitFor();
      await row.waitFor();
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
