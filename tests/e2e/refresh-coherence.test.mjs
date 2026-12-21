import test from 'node:test';
import assert from 'node:assert/strict';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate, refreshData } from '../helpers/navigation.mjs';

async function fixture(t) {
  const app = await application();
  const live = await seed(app);
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const held = Promise.withResolvers();
  t.after(async () => {
    held.resolve();
    await browser.close();
    await app.close();
  });
  page.setDefaultTimeout(9000);
  return { app, live, page, held };
}

for (const [tab, path, selector] of [
  ['Обзор', 'overview', '.channel-metrics .total-streams strong'],
  ['Аналитика', 'analytics', '.analytics-kpis strong'],
]) {
  test(tab + ' honors a manual refresh while an older read is pending', { timeout: 45000 }, async (t) => {
    const { app, page, held } = await fixture(t);
    const started = Promise.withResolvers();
    let calls = 0;
    await page.route(new RegExp('/api/v1/' + path + '(?:\\?|$)'), async (route) => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const data = await response.json();
      if (!data.preparing) {
        const first = ++calls === 1;
        (data.summary ?? data).streams = first ? 7 : 9;
        if (first) {
          started.resolve();
          await held.promise;
        }
      }
      await route.fulfill({ response, headers: { ...response.headers(), etag: '' }, json: data }).catch(() => {});
    });
    await goto(page, app.bootstrap());
    if (tab !== 'Обзор') await navigate(page, tab);
    await started.promise;
    await page.evaluate(() => {
      window.addEventListener('sp:data-refresh', (e) => {
        if (e.detail?.force) window.manualRequested = true;
      });
    });
    await refreshData(page);
    await page.waitForFunction(() => window.manualRequested);
    held.resolve();
    await page.locator(selector).first().waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(
      await page.locator(selector).first().textContent(),
      '9',
      'a response requested before the tap cannot satisfy a refresh',
    );
    assert.equal(calls, 2, 'one follow-up read');
    await saveCoverage(page);
  });
}

test(
  'a live report advances once per minute even before another provider event arrives',
  { timeout: 45000 },
  async (t) => {
    const { app, page } = await fixture(t);
    let now = Date.now();
    await page.route('**/api/v1/changes?*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), checkedAt: now } });
    });
    await page.clock.setFixedTime(now);
    await goto(page, app.bootstrap());
    await page.locator('.channel-metrics').waitFor();
    await navigate(page, 'Аналитика');
    await page.locator('.analytics-results[aria-busy="false"]').waitFor();
    await page.waitForLoadState('networkidle');
    const reports = [],
      subscribers = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (u.pathname === '/api/v1/analytics') reports.push(u.searchParams.get('to'));
      if (u.pathname === '/api/v1/analytics/subscribers') subscribers.push(u.search);
    });
    const check = async () => {
      const done = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/changes');
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            window.addEventListener('sp:clock-refresh', () => setTimeout(() => resolve(true), 0), { once: true });
            window.dispatchEvent(new Event('focus'));
          }),
      );
      await (await done).finished();
      await page.waitForLoadState('networkidle');
    };
    now += 120000;
    await page.clock.setFixedTime(now);
    await Promise.all([
      page.waitForRequest((r) => new URL(r.url()).pathname === '/api/v1/analytics', { timeout: 5000 }),
      check(),
    ]);
    assert.deepEqual(reports, [String(Math.floor(now / 60000) * 60000)], 'refresh the right edge of the live report');
    await check();
    assert.equal(reports.length, 1);
    assert.equal(subscribers.length, 0, 'unchanged subscriber facts stay cached');
    await saveCoverage(page);
  },
);

test(
  'returning to Overview cannot resurrect an ended stream while checking the network',
  { timeout: 45000 },
  async (t) => {
    const { app, page, live, held } = await fixture(t);
    await goto(page, app.bootstrap());
    const open = page.getByRole('button', { name: 'Открыть эфир', exact: true });
    await open.waitFor();
    await app.db.call('endSession', live, Date.now());
    await navigate(page, 'Стримы');
    await page.locator('[data-session-id]').first().waitFor();
    await page.waitForLoadState('networkidle');
    await page.route('**/api/v1/changes?*', async (route) => {
      await held.promise;
      await route.continue().catch(() => {});
    });
    await navigate(page, 'Обзор');
    await page.locator('.channel-metrics').waitFor();
    assert.equal(await open.count(), 0, 'use the newest live state already validated by this profile');
    held.resolve();
    await page.waitForLoadState('networkidle');
    await saveCoverage(page);
  },
);

test('after reopening, history and stream details render before the changes check', { timeout: 45000 }, async (t) => {
  const { app, page, live, held } = await fixture(t);
  const open = page.locator(`[data-session-id="${live}"] .stream-open`);
  await goto(page, app.bootstrap());
  await navigate(page, 'Стримы');
  await open.click();
  await page.locator('.stream-kpis').waitFor();
  await navigate(page, 'Обзор');
  await page.waitForLoadState('networkidle');
  await reload(page);
  await page.locator('.channel-metrics').waitFor();
  await page.waitForLoadState('networkidle');
  await page.route('**/api/v1/changes?*', async (route) => {
    await held.promise;
    await route.continue().catch(() => {});
  });
  await navigate(page, 'Стримы');
  await open.click({ timeout: 2000 });
  const messages = page.locator('.stream-kpis > div').filter({ hasText: 'Сообщения' }).locator('strong');
  await messages.waitFor({ timeout: 2000 });
  assert.equal(await messages.textContent(), '8');
  const now = Date.now();
  await app.db.call('ingest', {
    source: 'twitch',
    accountId: 'test-channel',
    externalId: 'new-message',
    type: 'chat.message',
    actor: { externalId: '42', displayName: 'Тестовый зритель' },
    occurredAtMs: now,
    receivedAtMs: now,
    sourceTime: new Date(now).toISOString(),
    timeQuality: 'provider',
    transport: 'eventsub',
    payload: { text: 'Новое сообщение', originChannelId: 'test-channel' },
  });
  held.resolve();
  await messages.filter({ hasText: /^9$/ }).waitFor();
  await page.waitForLoadState('networkidle');
  await saveCoverage(page);
});
