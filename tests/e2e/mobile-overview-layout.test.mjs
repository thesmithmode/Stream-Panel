import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { AccountStore } from '../../dist/apps/daemon/src/auth.js';
import { createHostedApplication } from '../../dist/apps/daemon/src/hosted.js';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';

test('mobile overview keeps all metrics clear of the fixed navigation', { timeout: 90000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-mobile-overview-'));
  const port = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const value = server.address().port;
      server.close(() => resolve(value));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  let host, browser;
  try {
    const accounts = new AccountStore(join(dir, 'data.sqlite'));
    await accounts.createUser('ruslan', 'ruslan', 'Руслан', 'mobile-overview-password');
    accounts.close();
    host = await createHostedApplication(dir, origin, false);
    const db = host.runtimes.get('ruslan').db;
    const startedAt = Date.now() - 3 * 86400000;
    const sessionId = await db.call('startSession', 'owner', 'mobile-layout-fixture', startedAt, 'platform', startedAt);
    await db.call('streamSample', sessionId, startedAt, 'game', 'Game', 'Mobile layout fixture', 12345);
    await db.call('endSession', sessionId, startedAt + 3600000);
    await host.app.listen({ host: '127.0.0.1', port });

    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
    page.setDefaultTimeout(10000);
    await page.route('**/api/v1/status', async (route) => {
      const response = await route.fetch();
      const status = await response.json();
      await route.fulfill({
        response,
        json: { ...status, backup: { ...status.backup, cloud: { state: 'success' }, pendingUploads: 0 } },
      });
    });
    await page.route('**/api/v1/overview', async (route) => {
      const response = await route.fetch();
      const original = await response.json();
      const record = (value) => ({ value, at: startedAt });
      await route.fulfill({
        response,
        json: {
          ...original,
          streams: 57,
          attendees: 384,
          messages: 12068,
          durationMinutes: 15787,
          donations: 49,
          totals: { RUB: '14586075' },
          records: { online: record(88), messages: record(1250), peakOnline: record(198), peakChat: record(81) },
          maximumDonation: { name: 'Зритель канала', amount: '320000', at: startedAt },
        },
      });
    });
    await goto(page, origin);
    await page.getByLabel('Логин', { exact: true }).fill('ruslan');
    await page.getByLabel('Пароль', { exact: true }).fill('mobile-overview-password');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page
      .locator('.channel-records')
      .getByText(/Зритель канала/)
      .waitFor();

    for (const viewport of [
      { width: 320, height: 640 },
      { width: 360, height: 740 },
      { width: 390, height: 844 },
      { width: 430, height: 932 },
    ]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.scrollTo(0, 0));
      const measureLayout = () =>
        page.evaluate(() => {
          const nav = document.querySelector('[aria-label="Разделы"]');
          const cards = [...document.querySelectorAll('.channel-metrics, .channel-records')];
          const buttons = [...nav.querySelectorAll('button')];
          return {
            buttonLabels: buttons.map((button) => button.getAttribute('aria-label')),
            navigationRows: new Set(buttons.map((button) => button.getBoundingClientRect().top)).size,
            documentWidth: document.documentElement.scrollWidth,
            navigationTop: nav.getBoundingClientRect().top,
            navigationLeft: Math.min(...buttons.map((button) => button.getBoundingClientRect().left)),
            navigationRight: Math.max(...buttons.map((button) => button.getBoundingClientRect().right)),
            contentBottom: Math.max(...cards.map((card) => card.getBoundingClientRect().bottom)),
            metricLabels: [...document.querySelectorAll('.channel-metrics .metric, .channel-records .metric')].map(
              (metric) => metric.firstElementChild.firstElementChild.textContent.trim(),
            ),
          };
        });
      let layout = await measureLayout();

      assert.equal(layout.documentWidth, viewport.width, 'mobile content must not scroll horizontally');
      assert.ok(
        layout.navigationLeft >= 0 && layout.navigationRight <= viewport.width,
        'all seven navigation buttons must fit',
      );
      assert.deepEqual(layout.buttonLabels, [
        'Обзор',
        'Стримы',
        'Аналитика',
        'Люди',
        'Донаты',
        'Интеграции',
        'Настройки',
      ]);
      assert.equal(layout.navigationRows, 1, 'navigation must fit in one row');
      assert.deepEqual(layout.metricLabels, [
        'Стримы',
        'Время эфиров',
        'Участники чата',
        'Сообщения',
        'Донаты',
        'Сумма донатов · RUB',
        'Средний онлайн',
        'Сообщения',
        'Пик зрителей',
        'Пик участников чата',
        'Максимальный донат · RUB',
      ]);
      if (viewport.width === 320 && layout.contentBottom > layout.navigationTop) {
        const distance = Math.ceil(layout.contentBottom - layout.navigationTop) + 10;
        await page.evaluate((distance) => window.scrollBy({ top: distance, behavior: 'instant' }), distance);
        layout = await measureLayout();
      }
      assert.ok(
        layout.contentBottom <= layout.navigationTop,
        `overview records must be readable above navigation at ${viewport.width}×${viewport.height}: ${JSON.stringify(layout)}`,
      );
    }
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await host?.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
