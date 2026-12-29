import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { createHostedApplication } from '../../dist/apps/daemon/src/hosted.js';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate, refreshData } from '../helpers/navigation.mjs';

async function openColdStream(page, id) {
  let release;
  let gate = new Promise((resolve) => {
    release = resolve;
  });
  let previews = 0,
    reports = 0;
  const handler = async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/v1/changes') await gate;
    if (url.pathname === '/api/v1/analytics' && url.searchParams.get('session') === id) {
      if (url.searchParams.get('streamPreview') === 'viewers') previews++;
      else {
        reports++;
        await gate;
      }
    }
    await route.continue();
  };
  await page.route('**/api/v1/**', handler);
  try {
    const checked = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/changes');
    await navigate(page, 'Стримы');
    const open = page.locator(`[data-session-id="${id}"] .stream-open`);
    await open.waitFor();
    release();
    await checked;
    await page.waitForFunction(() => !document.querySelector('.heading-profile select').disabled);
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const start = performance.now();
    await open.click();
    await page.locator('.series-panel .chart-bar').first().click();
    const detail = page.locator('.bar-detail');
    await detail.getByText('Загружаем участников…').waitFor();
    assert.equal(reports, 0, 'full report must use the stream revision from changes');
    console.log(JSON.stringify({ coldChartInteractiveMs: Math.round(performance.now() - start) }));
    const fullReport = page.waitForResponse(async (response) => {
      const url = new URL(response.url());
      if (url.pathname !== '/api/v1/analytics' || url.searchParams.get('session') !== id) return false;
      const report = await response.json().catch(() => null);
      return response.ok() && report && !report.preparing && !report.streamPreview;
    });
    release();
    await fullReport;
    await detail.getByText(/Нет сохранённых персональных сигналов/).waitFor();
    await page.locator('.stream-facts').waitFor();
    await page.waitForFunction(() => !document.querySelector('.heading-profile select').disabled);
    assert.equal(previews, 1);
  } finally {
    release();
    await page.unroute('**/api/v1/**', handler);
  }
}

test(
  'cached screens and profiles render before delayed revalidation without forcing unchanged reports',
  { timeout: 90000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-instant-'));
    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const origin = `http://127.0.0.1:${port}`,
      host = await createHostedApplication(dir, origin, false);
    let browser, release;
    try {
      await host.accounts.createUser('ruslan', 'ruslan', 'Руслан', 'instant-navigation-password');
      const ids = {};
      for (const [profile, online] of [
        ['ruslan', 5],
        ['gulnaz', 9],
      ]) {
        const db = host.runtimes.get(profile).db,
          at = Date.now() - 3600000;
        ids[profile] = await db.call('startSession', 'owner', 'instant-' + profile, at, 'platform', at);
        await db.call(
          'streamSample',
          ids[profile],
          at,
          'game',
          'Game',
          'Private ' + profile,
          ((value) => (value === null || value <= 0 ? value : value + 1))(online),
        );
        await db.call('endSession', ids[profile], at + 60000);
      }
      await host.app.listen({ host: '127.0.0.1', port });
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(10000);
      const errors = [],
        reads = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => {
        const url = new URL(r.url());
        if (url.pathname === '/api/v1/analytics') reads.push([r.headers()['x-stream-panel-profile'], url.search]);
      });
      await goto(page, origin);
      await page.getByLabel('Логин', { exact: true }).fill('ruslan');
      await page.getByLabel('Пароль', { exact: true }).fill('instant-navigation-password');
      await page.getByRole('button', { name: 'Войти', exact: true }).click();
      const ready = () => page.getByLabel('Профиль', { exact: true }).isEnabled();
      for (const profile of ['ruslan', 'gulnaz']) {
        if (profile !== 'ruslan') await page.getByLabel('Профиль', { exact: true }).selectOption(profile);
        await page.locator('.channel-metrics').waitFor();
        await page.waitForFunction(() => !document.querySelector('.heading-profile select').disabled);
        await openColdStream(page, ids[profile]);
        await navigate(page, 'Аналитика');
        await page.locator('.growth-plot').waitFor();
        await page.waitForFunction(
          () => document.querySelector('.analytics-results')?.getAttribute('aria-busy') === 'false',
        );
        await navigate(page, 'Обзор');
        await page.locator('.channel-metrics').waitFor();
        await page.waitForFunction(() => !document.querySelector('.heading-profile select').disabled);
      }
      let gate = null;
      const timings = [];
      await page.route('**/api/v1/changes?*', async (route) => {
        if (gate) await gate;
        await route.continue();
      });
      async function held(action, selector) {
        gate = new Promise((resolve) => {
          release = resolve;
        });
        const requested = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/v1/changes');
        const start = performance.now();
        await action();
        await requested;
        await page.locator(selector).waitFor({ timeout: 1500 });
        timings.push(Math.round(performance.now() - start));
        assert.ok(
          !(await page.locator('main').textContent()).includes('Загружаем данные'),
          'cached content must render while changes is still blocked',
        );
        const checked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/changes');
        release();
        gate = null;
        await checked;
        await page.waitForFunction(() => !document.querySelector('.heading-profile select').disabled);
      }
      for (const [width, height] of [
        [1280, 900],
        [414, 715],
        [372, 827],
        [390, 844],
      ]) {
        await page.setViewportSize({ width, height });
        for (const profile of ['ruslan', 'gulnaz']) {
          await held(() => page.getByLabel('Профиль', { exact: true }).selectOption(profile), '.channel-records');
          assert.equal(
            await page.getByText('Пик зрителей', { exact: true }).locator('..').locator('strong').textContent(),
            profile === 'ruslan' ? '5' : '9',
          );
          const before = reads.length;
          await held(() => navigate(page, 'Стримы'), `[data-session-id="${ids[profile]}"]`);
          await held(() => page.locator(`[data-session-id="${ids[profile]}"] .stream-open`).click(), '.trend-plot svg');
          await held(() => navigate(page, 'Аналитика'), '.growth-plot');
          await page.waitForFunction(
            () => document.querySelector('.analytics-results')?.getAttribute('aria-busy') === 'false',
          );
          assert.equal(
            reads.length,
            before,
            'ordinary navigation must reuse unchanged stream and analytics reports: ' +
              JSON.stringify(reads.slice(before)),
          );
          await held(() => navigate(page, 'Обзор'), '.channel-records');
        }
      }
      assert.equal(await ready(), true);
      await refreshData(page);
      await page.locator('.channel-records').waitFor();
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({ cachedNavigationMaxMs: Math.max(...timings), cachedNavigationCount: timings.length }),
      );
      await page.screenshot({ path: '/tmp/instant-navigation-390.png' });
      await saveCoverage(page);
    } finally {
      release?.();
      await browser?.close();
      await host.app.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
