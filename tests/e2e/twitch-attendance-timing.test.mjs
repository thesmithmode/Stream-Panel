import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto } from '../helpers/browser-coverage.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';

test(
  'mobile Twitch timing loads on disclosure, uses the last sighting, and turns into text after expiry',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    const archive = Promise.withResolvers();
    let archiveCalls = 0;
    try {
      app.configuration.value.twitch = {
        userId: '42',
        access: 'test',
        refresh: 'test',
        expiresAt: Date.now() + 3600000,
        scopes: [],
      };
      app.twitch.api = async (path) => {
        if (!path.startsWith('videos?')) return { data: [] };
        archiveCalls++;
        await archive.promise;
        return {
          data: [
            { id: '301', user_id: '43', stream_id: '200', type: 'archive' },
            { id: '300', user_id: '42', stream_id: '200', type: 'archive' },
          ],
        };
      };
      const start = Math.floor((Date.now() - 3_600_000) / 60_000) * 60_000 + 7215;
      const end = start + 245_000;
      const session = await app.db.call('startSession', '42', '200', start, 'platform', start);
      for (const [offset, present] of [
        [16_000, false],
        [77_321, true],
        [138_765, true],
        [200_000, false],
      ]) {
        await app.db.call('recordPoll', session, '42', {
          startedAtMs: start + Math.max(0, offset - 60_000),
          completedAtMs: start + offset,
          status: 'complete',
          userIds: present ? ['7'] : [],
          userNames: { '7': 'Viewer' },
        });
      }
      await app.db.call('endSession', session, end, 'observed');
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
      const timingRequests = [];
      page.on('request', (request) => {
        if (request.url().includes('/attendance-')) timingRequests.push(request.url());
      });
      await goto(page, app.bootstrap());
      const openStream = async () => {
        await page.getByRole('button', { name: 'Стримы', exact: true }).click();
        await page.locator(`[data-session-id="${session}"] .stream-open`).click();
        await page.getByRole('tab', { name: 'Участники', exact: true }).click();
      };
      await openStream();
      await page.getByRole('button', { name: 'Интервалы Viewer' }).click();
      assert.deepEqual(timingRequests, []);
      assert.equal(await page.locator('.elapsed-range').count(), 0);

      await page.getByRole('button', { name: 'Настройки', exact: true }).click();
      await page.getByLabel('Время в списке участников').selectOption('elapsed');
      await page.getByRole('button', { name: 'Сохранить настройки' }).click();
      await page.getByText('Настройки профиля сохранены.').waitFor();
      await openStream();
      assert.deepEqual(timingRequests, []);
      await page.getByRole('button', { name: 'Интервалы Viewer' }).click();
      const interval = page.getByRole('region', { name: 'Интервалы Viewer' }).locator('.elapsed-range').first();
      await interval.getByText('2:18', { exact: true }).waitFor();
      assert.equal(await interval.getByRole('link').count(), 0);
      archive.resolve();
      const last = interval.getByRole('link', { name: /Последнее обнаружение, 2:18/ });
      await last.waitFor();
      assert.equal(await last.getAttribute('href'), 'https://www.twitch.tv/videos/300?t=0h2m18s');
      assert.equal(
        await interval.getByRole('link', { name: /Начало интервала, 0:46/ }).getAttribute('href'),
        'https://www.twitch.tv/videos/300?t=0h0m46s',
      );
      assert.equal(timingRequests.length, 2);
      assert.equal(archiveCalls, 1);
      await assertUiLayout(page);
      await page.clock.setFixedTime(new Date(end + 7 * 86400_000));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await last.waitFor({ state: 'detached' });
      assert.equal(await interval.getByText('2:18', { exact: true }).count(), 1);
    } finally {
      archive.resolve();
      await browser?.close();
      await app.close();
    }
  },
);
