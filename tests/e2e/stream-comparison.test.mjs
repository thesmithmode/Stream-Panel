import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage, startCoverage } from '../helpers/browser-coverage.mjs';
import { refreshData } from '../helpers/navigation.mjs';

test(
  'compare streams across calendar days, change baseline, preserve history and handle missing streams',
  { timeout: 120000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const ids = [],
        now = Date.now();
      const personId = (await app.db.call('createPerson', 'Алексей')).id;
      for (let i = 0; i < 4; i++) {
        const start = Date.UTC(2025, 9, i + 1, 13);
        const id = await app.db.call('startSession', 'owner', 'stream' + i, start, 'platform', start);
        ids.push(id);
        if (i !== 3)
          await app.db.call(
            'streamSample',
            id,
            start,
            'game',
            'Приключения',
            ['Вечерний стрим', 'Знакомство с игрой', 'Финал'][i],
            (i + 1) * 20,
          );
        if (i === 1 || i === 2)
          await app.db.call(
            'createDonation',
            {
              personId,
              amount: '12.45',
              currency: i === 1 ? 'RUB' : 'USD',
              occurredAtMs: start + 1000,
              sourceName: 'Test',
              message: '',
            },
            now,
          );
        for (let j = 0; j < i; j++)
          await app.db.call('ingest', {
            source: 'twitch',
            accountId: 'owner',
            externalId: 'msg' + i + '-' + j,
            type: 'chat.message',
            actor: { externalId: 'alex' + j, displayName: 'Alex' + j },
            occurredAtMs: start + 1000,
            receivedAtMs: start + 1000,
            sourceTime: null,
            timeQuality: 'provider',
            transport: 'eventsub',
            payload: { text: 'Hello' },
          });
        await app.db.call('endSession', id, start + 3600000);
      }
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 940 } });
      const errors = [];
      const comparisons = [];
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/v1/sessions/compare') comparisons.push(r.url());
      });
      page.on('pageerror', (e) => errors.push(e.message));
      page.setDefaultTimeout(16000);
      const url = new URL(app.bootstrap());
      url.search = '?view=sessions&mode=calendar&month=2025-10&day=2025-10-01';
      await goto(page, url.href);
      const button = (name) => page.getByRole('button', { name, exact: true });
      await button('Выбрать').click();
      const checkbox = page.getByRole('checkbox', { name: 'Выбрать стрим', exact: true });
      await checkbox.check();
      assert.equal(await button('Сравнить').isDisabled(), true);
      for (let i = 1; i < 4; i++) {
        await button(i + 1 + ' октября, эфиров: 1').click();
        await page.locator('[data-session-id="' + ids[i] + '"] input').check();
      }
      if (process.env.STREAM_PANEL_QA_DIR) {
        await page.setViewportSize({ width: 320, height: 900 });
        await page.screenshot({ path: process.env.STREAM_PANEL_QA_DIR + '/selection.png' });
        await page.setViewportSize({ width: 1280, height: 940 });
      }
      await button('Сравнить').click();
      const table = page.locator('.stream-comparison');
      await table.waitFor();
      assert.deepEqual(new URL(page.url()).searchParams.getAll('compare'), ids);
      assert.equal(await table.locator('thead th').count(), 5);
      assert.match(await table.innerText(), /12,45/);
      assert.doesNotMatch(await table.innerText(), /NaN|Infinity|undefined/);
      const beforeBase = comparisons.length;
      await button('Сделать базой').first().click();
      await table.locator('thead .base-column').filter({ hasText: 'Знакомство с игрой' }).waitFor();
      assert.equal(comparisons.length, beforeBase, 'baseline switch reuses pairwise overlaps');
      await reload(page);
      await table.locator('thead .base-column').filter({ hasText: 'Знакомство с игрой' }).waitFor();
      const afterReload = comparisons.length;
      for (const width of [1280, 1024, 677, 390, 320]) {
        await page.setViewportSize({ width, height: 940 });
        if (width <= 720) await page.locator('#comparison-stream').selectOption(ids[2]);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'layout at ' + width);
        await page.waitForFunction(
          () =>
            document.querySelectorAll('.stream-comparison thead th').length ===
            (document.querySelector('.stream-comparison').clientWidth <= 740 ? 3 : 5),
        );
        assert.ok(await table.locator('thead').isVisible());
        assert.ok(
          await table
            .locator('tbody tr')
            .first()
            .evaluate((row) => row.clientWidth >= row.closest('table').clientWidth - 1),
          'metrics use the full table width',
        );
        if (process.env.STREAM_PANEL_QA_DIR)
          await page.screenshot({ path: process.env.STREAM_PANEL_QA_DIR + '/compare-' + width + '.png' });
      }
      await button('Сделать базой').click();
      await table.locator('.base-card').filter({ hasText: 'Финал' }).waitFor();
      await table
        .getByRole('button', { name: /^Открыть эфир/ })
        .first()
        .click();
      await page.locator('.stream-facts').waitFor();
      await page.goBack();
      await table.waitFor();
      await button('Закрыть сравнение').click();
      await button('Сравнить').waitFor();
      assert.equal(await button('Сравнить').isEnabled(), true);
      await button('Сравнить').click();
      await table.waitFor();
      assert.equal(comparisons.length, afterReload, 'back and reopen reuse the completed comparison');
      const path = '**/api/v1/sessions/compare?*';
      await page.route(path, (route) => route.fulfill({ status: 503, json: { error: 'STORAGE_UNAVAILABLE' } }));
      await refreshData(page);
      await page.getByText('Не удалось обновить сравнение.', { exact: false }).waitFor();
      await page.unroute(path);
      await button('Повторить').click();
      await page.getByText('Не удалось обновить сравнение.', { exact: false }).waitFor({ state: 'hidden' });
      const chunk = '**/assets/StreamComparison-*.js';
      await page.route(chunk, (route) => route.abort());
      await reload(page);
      await button('Перезагрузить страницу').waitFor();
      await saveCoverage(page);
      await page.unroute(chunk);
      await button('Перезагрузить страницу').click();
      await table.waitFor();
      await startCoverage(page);
      await app.db.call('deleteSession', ids[3], Date.now());
      await refreshData(page);
      await button('К истории эфиров').waitFor();
      await button('К истории эфиров').click();
      await page.locator('.stream-history').waitFor();
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
