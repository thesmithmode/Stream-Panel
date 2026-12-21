import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';

test(
  'mobile shortcuts use the active profile and completed streams, and keep setup accessible',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const t = Date.now() - (4 - i) * 86400000;
        const id = await app.db.call('startSession', 'test-channel', 'past-' + i, t, 'platform', t);
        await app.db.call('streamSample', id, t, 'game', 'Игра', 'Эфир ' + i, 15);
        await app.db.call('endSession', id, t + 3600000);
        ids.push(id);
      }
      const live = await seed(app);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(9000);
      const errors = [],
        calls = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => calls.push(new URL(r.url()).pathname));
      const button = (name) => page.getByRole('button', { name, exact: true });
      await goto(page, app.bootstrap());
      await button('Открыть эфир').waitFor();
      assert.equal(calls.filter((p) => p === '/api/v1/sessions').length, 0);
      const initial = calls.filter((p) => p === '/api/v1/status').length;
      await button('Сейчас в чате').tap();
      await page.locator('.current-chat').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('stream'), live);
      const tabs = await page
        .locator('.stream-page .section-tabs button')
        .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect()));
      assert.equal(new Set(tabs.map((t) => t.top)).size, 1);
      assert.ok(tabs.every((t) => t.height >= 44 && t.right <= 320));
      await navigate(page, 'Обзор');
      await button('Открыть эфир').tap();
      await page.locator('.stream-facts').waitFor();
      await navigate(page, 'Стримы');
      await button('Сравнить два последних').tap();
      await page.locator('.stream-comparison').waitFor();
      assert.deepEqual(new URL(page.url()).searchParams.getAll('compare'), ids.slice(1));
      assert.equal(calls.filter((p) => p === '/api/v1/status').length, initial);
      await navigate(page, 'Интеграции');
      for (const name of ['Twitch', 'DonationAlerts', 'YouTube', 'YouTube · второй канал']) {
        const control = button('Настроить ' + name);
        await control.tap();
        assert.equal(await control.getAttribute('aria-expanded'), 'true');
        const body = page.locator('#' + (await control.getAttribute('aria-controls')));
        assert.ok(await body.isVisible());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await control.tap();
        assert.equal(await body.isVisible(), false);
      }
      await button('Настроить DonationAlerts').tap();
      await button('Инструкция DonationAlerts').tap();
      await page.getByText('Время истории DA обрабатывается в UTC автоматически.').waitFor();
      assert.equal(await page.getByText('В «Дополнительно» задайте UTC offset', { exact: false }).count(), 0);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
