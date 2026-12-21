import { navigate, refreshData, withRefresh } from '../helpers/navigation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { createHostedApplication } from '../../dist/apps/daemon/src/hosted.js';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
test(
  'overview is all history with compact aggregate requests and independent profiles',
  { timeout: 60000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-overview-'));
    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const host = await createHostedApplication(dir, `http://127.0.0.1:${port}`, false);
    let browser;
    try {
      await host.accounts.createUser('ruslan', 'ruslan', 'Руслан', 'overview-fixture-password');
      const db = host.runtimes.get('ruslan').db;
      const donor = await db.call('createPerson', 'Donor');
      await db.call(
        'createDonation',
        {
          personId: donor.id,
          amount: '123.45',
          currency: 'RUB',
          occurredAtMs: Date.now() - 86400000,
          message: '',
          sourceName: 'Cash',
        },
        Date.now(),
      );
      for (const [name, days] of [
        ['old', 60],
        ['recent', 3],
      ]) {
        const at = Date.now() - days * 86400000,
          sid = await db.call('startSession', 'owner', name, at, 'platform', at);
        await db.call('ingest', {
          source: 'twitch',
          accountId: 'owner',
          externalId: name,
          type: 'chat.message',
          actor: { externalId: 'viewer', displayName: 'Viewer' },
          occurredAtMs: at + 60000,
          receivedAtMs: at + 60000,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'eventsub',
          payload: { text: name },
        });
        await db.call(
          'streamSample',
          sid,
          at,
          'game',
          'Game',
          name,
          ((value) => (value === null || value <= 0 ? value : value + 1))(days === 60 ? 5 : 3),
        );
        await db.call('endSession', sid, at + 3600000);
      }
      await host.app.listen({ host: '127.0.0.1', port });
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const settingsReads = [];
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/v1/settings') settingsReads.push(r.headers()['x-stream-panel-profile']);
      });
      await goto(page, `http://127.0.0.1:${port}`);
      await page.getByLabel('Логин', { exact: true }).fill('ruslan');
      await page.getByLabel('Пароль', { exact: true }).fill('overview-fixture-password');
      await page.getByRole('button', { name: 'Войти', exact: true }).click();
      await page.locator('.channel-metrics').waitFor();
      assert.equal(
        await page.getByRole('navigation', { name: 'Разделы', exact: true }).getByRole('button').first().textContent(),
        'Обзор',
      );
      assert.equal(await page.getByRole('button', { name: 'Обзор', exact: true }).getAttribute('aria-current'), 'page');
      const records = page.getByRole('region', { name: 'Рекорды канала' });
      await records
        .getByText('Средний онлайн', { exact: true })
        .locator('..')
        .getByText('5', { exact: true })
        .waitFor();
      assert.match(await records.locator('.metric').first().locator('small').textContent(), /\d{2}\.\d{2}\.\d{4}/);
      assert.equal(
        await records.getByText('Сообщения', { exact: true }).locator('..').locator('strong').textContent(),
        '1',
      );
      assert.equal(
        await records.getByText('Пик зрителей', { exact: true }).locator('..').locator('strong').textContent(),
        '5',
      );
      await records.getByText('Пик участников чата', { exact: true }).waitFor();
      assert.equal(await records.locator('.metric').count(), 5);
      assert.match(
        await records.getByText('Максимальный донат · RUB', { exact: true }).locator('..').textContent(),
        /123,45.*Donor/s,
      );
      const stats = page.getByRole('region', { name: 'Статистика канала за всю историю' }),
        count = (label) => stats.getByText(label, { exact: true }).locator('..').locator('strong');
      await count('Стримы').filter({ hasText: '2' }).waitFor();
      assert.equal(await count('Сообщения').textContent(), '2');
      assert.equal(await count('Время эфиров').textContent(), '2 ч');
      assert.equal(await page.locator('.event-list,.stream-list,.trend-chart,input[type="datetime-local"]').count(), 0);
      assert.deepEqual(settingsReads, [], 'overview does not preload analytics settings for either profile');
      const reads = [];
      page.on('request', (r) => reads.push(new URL(r.url()).pathname));
      await page.getByLabel('Профиль', { exact: true }).selectOption('gulnaz');
      await count('Стримы').filter({ hasText: '0' }).waitFor();
      assert.equal(await count('Сообщения').textContent(), '0');
      assert.ok(!reads.includes('/api/v1/sessions') && !reads.includes('/api/v1/events'));
      assert.equal(await records.locator('strong').first().textContent(), '—');
      await page.route('**/api/v1/overview', async (route) => {
        if (route.request().headers()['x-stream-panel-profile'] === 'ruslan')
          await new Promise((resolve) => setTimeout(resolve, 250));
        await route.continue();
      });
      const staleRead = page.waitForRequest(
        (r) => new URL(r.url()).pathname === '/api/v1/overview' && r.headers()['x-stream-panel-profile'] === 'ruslan',
      );
      await page.getByLabel('Профиль', { exact: true }).selectOption('ruslan');
      await refreshData(page);
      await staleRead;
      await page.getByLabel('Профиль', { exact: true }).selectOption('gulnaz');
      await count('Стримы').filter({ hasText: '0' }).waitFor();
      await page.waitForTimeout(350);
      assert.equal(await count('Стримы').textContent(), '0', 'late response must never cross profile scope');
      assert.equal(settingsReads.length, 0, 'other pages do not preload analytics settings');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await host.app.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'overview shows readable days and total hours, reuses snapshots across navigation and refreshes on demand while unchanged history stays cached',
  { timeout: 60000 },
  async () => {
    const { application, seed } = await import('../helpers/application.mjs');
    const a = await application();
    let browser;
    try {
      await seed(a);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
      page.setDefaultTimeout(8000);
      let reads = 0,
        messages = 8;
      await page.route('**/api/v1/overview', (route) => {
        reads++;
        return route.fulfill({
          json: { streams: 1, durationMinutes: 6502, attendees: 2, messages, donations: 0, totals: {} },
        });
      });
      await goto(page, a.bootstrap());
      const metrics = page.locator('.channel-metrics');
      await metrics.getByText('4 д 12 ч 22 мин', { exact: true }).waitFor();
      assert.equal(await metrics.getByText('(108,37 ч)', { exact: true }).count(), 1);
      await page.waitForLoadState('networkidle');
      const initial = reads;
      assert.equal(initial, 1, 'the first version check shares the initial overview read');
      await navigate(page, 'Люди');
      await page.locator('.people-page').waitFor();
      await navigate(page, 'Обзор');
      await metrics.waitFor();
      assert.equal(reads, initial, 'returning to Overview reuses its compact snapshot');
      messages = 9;
      await refreshData(page);
      await metrics.getByText('Сообщения', { exact: true }).locator('..').getByText('9', { exact: true }).waitFor();
      assert.equal(reads, initial + 1, 'manual refresh reads a new snapshot');
      await withRefresh(page, () => page.getByRole('button', { name: 'Автообновление Вкл', exact: true }).click());
      await page.clock.install();
      await page.clock.setSystemTime(Date.now() + 61000);
      await navigate(page, 'Люди');
      await navigate(page, 'Обзор');
      await metrics.waitFor();
      assert.equal(reads, initial + 1, 'unchanged snapshots survive the old time-based expiry');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: '/tmp/overview-hours-320.png' });
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await a.close();
    }
  },
);
