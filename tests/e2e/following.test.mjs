import { navigate } from '../helpers/navigation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
test(
  'stream subscriptions show platform totals, exact follow dates and independent current and historical viewer status',
  { timeout: 90000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const at = Date.now() - 3600000,
        m = 60000,
        id = await app.db.call('observePlatformStream', 'twitch', 'owner', 'one', at, at, null, 'Following stream');
      const result = await app.db.call('ingest', {
          source: 'twitch',
          accountId: 'owner',
          externalId: 'msg',
          type: 'chat.message',
          actor: { externalId: 'viewer', displayName: 'Follow Viewer' },
          occurredAtMs: at,
          receivedAtMs: at,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'eventsub',
          payload: { text: 'hello' },
        }),
        person = result.personId;
      await app.db.call('recordPoll', id, 'owner', {
        startedAtMs: at,
        completedAtMs: at + 4 * m,
        status: 'complete',
        userIds: ['viewer', 'silent'],
        userNames: { viewer: 'Follow Viewer', silent: 'Silent' },
      });
      await app.db.call('followingSnapshot', 'twitch', 'owner', [], true, at, 0);
      await app.db.call(
        'followingSnapshot',
        'twitch',
        'owner',
        [
          { id: 'viewer', name: 'Follow Viewer', followedAtMs: at + m },
          { id: 'unlinked', name: 'Unlinked subscriber', followedAtMs: at + 2 * m },
        ],
        false,
        at + 3 * m,
        2,
      );
      await app.db.call('youtubeMessages', 'youtube', 'chat', [
        {
          id: 'ytmsg',
          snippet: { type: 'textMessageEvent', publishedAt: new Date(at).toISOString(), displayMessage: 'Hi' },
          authorDetails: { channelId: 'author', displayName: 'YT Viewer' },
        },
      ]);
      const yt = (await app.db.call('persons')).find((p) => p.sources === 'youtube');
      await app.db.call(
        'merge',
        yt.id,
        person,
        (await app.db.call('person', yt.id)).revision,
        (await app.db.call('person', person)).revision,
        at + 3 * m,
      );
      await app.db.call(
        'followingSnapshot',
        'youtube',
        'youtube',
        [{ id: 'public-new', name: 'Public subscriber', followedAtMs: at + 2 * m }],
        true,
        at + 3 * m,
        null,
      );
      await app.db.call(
        'followingSnapshot',
        'youtube',
        'youtube',
        [{ id: 'public-new', name: 'Public subscriber', followedAtMs: at + 2 * m }],
        true,
        at + 3 * m + 1000,
        null,
      );
      await app.db.call('endSession', id, at + 4 * m);
      await app.db.call('followingSnapshot', 'twitch', 'owner', [], true, at + 5 * m, 0);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator(`[data-session-id="${id}"]`).locator('.stream-open').click();
      const wideLast = async (selector) => {
        const cards = page.locator(selector);
        const first = await cards.first().boundingBox(),
          last = await cards.last().boundingBox();
        assert.ok(
          (await cards.count()) % 2 ? last.width > first.width * 1.8 : Math.abs(last.width - first.width) < 2,
          JSON.stringify({ first, last }),
        );
      };
      await wideLast('.stream-kpis > div');
      const evidenceStream = process.env.STREAM_PANEL_BROWSER_COVERAGE_DIR;
      if (evidenceStream) {
        await mkdir(evidenceStream, { recursive: true });
        await page.screenshot({ path: join(evidenceStream, 'stream-tiles-mobile.png'), fullPage: true });
      }
      const following = page.getByRole('region', { name: 'Подписчики за стрим' });
      await following.getByText('Unlinked subscriber', { exact: true }).waitFor();
      assert.equal(await following.getByText('Известных новых подписок', { exact: true }).count(), 0);
      assert.equal(await following.getByText('Частные подписки скрыты', { exact: false }).count(), 0);
      assert.equal(await following.locator('.meter').count(), 0);
      await following.getByRole('button', { name: 'О подписках на канал', exact: true }).click();
      await page.getByRole('dialog', { name: 'О подписках на канал' }).waitFor();
      await page.keyboard.press('Escape');
      await following.getByRole('button', { name: 'Follow Viewer', exact: true }).click();
      await page.getByRole('heading', { name: 'Follow Viewer', exact: true }).waitFor();
      await wideLast('.person-detail .kpi-strip > .kpi');
      const card = page.locator('.account-summary');
      await card.locator('.follow-status').first().waitFor();
      assert.equal(await card.locator('.follow-status').count(), 1, 'unknown YouTube subscription stays invisible');
      assert.equal(await card.locator('.follow-status').first().textContent(), 'Не подписан');
      assert.equal(
        await page.getByRole('region', { name: 'Подписки на канал', exact: true }).count(),
        0,
        'no duplicate framed subscription panel',
      );
      const history = page.locator('.account-follow-history');
      assert.equal(await card.locator('details').count(), 0);
      await history.locator('summary').click();
      assert.equal(await history.locator('li').count(), 3);
      assert.ok(await history.locator('li strong').first().textContent());
      const bounds = await history.boundingBox(),
        accountsBounds = await card.boundingBox();
      assert.ok(Math.abs(bounds.width - accountsBounds.width) < 2, 'shared history spans the account section');
      assert.ok(bounds.y >= accountsBounds.y + accountsBounds.height, 'history follows all accounts');
      await page.locator('.person-detail').screenshot({ path: '/tmp/sp-follow-compact.png' });
      const evidence = process.env.STREAM_PANEL_BROWSER_COVERAGE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({ path: join(evidence, 'following-mobile.png'), fullPage: true });
      }
      const selectPerson = async (name) => {
        await page.getByRole('button', { name: 'Все люди', exact: true }).click();
        await page.getByRole('button', { name, exact: true }).click();
        await page.getByRole('heading', { name, exact: true }).waitFor();
      };
      await selectPerson('Silent');
      await card.getByText('Не подписан', { exact: true }).waitFor();
      await wideLast('.person-detail .kpi-strip > .kpi');
      await app.db.call(
        'followingSnapshot',
        'youtube',
        'youtube',
        [{ id: 'author', name: 'YT Viewer', followedAtMs: null }],
        true,
        at + 6 * m,
        null,
      );
      await selectPerson('Follow Viewer');
      await card.getByText('Подписан', { exact: true }).waitFor();
      await page.getByLabel('Период аналитики').selectOption('7');
      await selectPerson('Follow Viewer');
      await card.getByText('Не подписан', { exact: true }).waitFor();
      await page.getByLabel('Период аналитики').selectOption('all');
      const none = await app.db.call('createPerson', 'No linked account');
      await navigate(page, 'Обзор');
      await page.getByRole('button', { name: 'Люди', exact: true }).click();
      await page.getByRole('button', { name: 'No linked account', exact: true }).click();
      await page.getByRole('heading', { name: 'No linked account', exact: true }).waitFor();
      assert.equal(await card.locator('.follow-status').count(), 0);
      await app.db.call('ingest', {
        source: 'twitch',
        accountId: 'no-follow-access',
        externalId: 'no-follow-data',
        type: 'chat.message',
        actor: { externalId: 'no-follow-viewer', displayName: 'Unverified subscriber' },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'hello' },
      });
      await navigate(page, 'Обзор');
      await navigate(page, 'Люди');
      await page.getByRole('button', { name: 'Unverified subscriber', exact: true }).click();
      await page.getByRole('heading', { name: 'Unverified subscriber', exact: true }).waitFor();
      assert.equal(await card.locator('.follow-status').count(), 0);
      assert.equal(await card.getByText('Неизвестно', { exact: true }).count(), 0);
      await page.route('**/api/v1/persons/*/following?*', (route) =>
        route.fulfill({ status: 400, json: { error: 'FOLLOW_CHECK_UNAVAILABLE' } }),
      );
      await selectPerson('Silent');
      assert.equal(await card.getByText('FOLLOW_CHECK_UNAVAILABLE', { exact: true }).count(), 0);
      assert.ok(new URL(page.url()).searchParams.get('person') !== none.id);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test(
  'follow history shows dates, newest events first, colors and reversible compact pagination',
  { timeout: 90000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const at = Date.UTC(2026, 10, 8, 20, 30),
        day = 86400000;
      const id = await app.db.call('observePlatformStream', 'twitch', 'owner', 'history', at, at, null, 'History');
      await app.db.call('endSession', id, at + day);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const events = Array.from({ length: 45 }, (_, i) => ({
        source: 'twitch',
        account: 'owner',
        externalId: `viewer-${i}`,
        personId: null,
        name: `Viewer ${i}`,
        at: at + i * 3600000,
      }));
      // Interleave both directions and shuffle input so sorting must use full timestamps.
      await page.route(`**/api/v1/sessions/${id}/followers`, (route) =>
        route.fulfill({
          json: {
            newFollowers: events.filter((_, i) => i % 2 === 0).reverse(),
            unfollowers: events.filter((_, i) => i % 2 === 1),
            platforms: [],
          },
        }),
      );
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator(`[data-session-id="${id}"] .stream-open`).click();
      const panel = page.getByRole('region', { name: 'Подписчики за стрим' }),
        rows = panel.locator('.follower-row');
      await panel.getByText('Viewer 44', { exact: true }).waitFor();
      assert.equal(await rows.count(), 10);
      assert.match(await rows.first().textContent(), /Viewer 44.*10\.11\.2026 · 19:30/);
      assert.match(await rows.nth(1).textContent(), /Viewer 43.*Отписался/);
      assert.deepEqual(
        await rows.locator('time').evaluateAll((nodes) => nodes.map((n) => Date.parse(n.dateTime))),
        events
          .slice(35)
          .reverse()
          .map((e) => e.at),
      );
      assert.equal(
        await rows
          .first()
          .locator('.follower-name')
          .evaluate((n) => getComputedStyle(n).color),
        'rgb(120, 219, 169)',
      );
      assert.equal(
        await rows
          .nth(1)
          .locator('.follower-name')
          .evaluate((n) => getComputedStyle(n).color),
        'rgb(237, 137, 144)',
      );
      for (const count of [20, 30, 40]) {
        await panel.getByRole('button', { name: 'Показать ещё 10', exact: true }).click();
        assert.equal(await rows.count(), count);
      }
      await panel.getByRole('button', { name: 'Показать ещё 5', exact: true }).click();
      assert.equal(await rows.count(), 45);
      await panel.getByRole('button', { name: 'Свернуть', exact: true }).click();
      assert.equal(await rows.count(), 10);
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await panel.screenshot({ path: `/tmp/sp-following-history-${width}.png` });
      }
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test(
  'every subscriber nickname opens an internal profile, including previously unlinked Twitch and YouTube subscribers',
  { timeout: 90000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const at = Date.now() - 3600000,
        id = await app.db.call(
          'observePlatformStream',
          'twitch',
          'owner',
          'subscriber-profiles',
          at,
          at,
          null,
          'Subscribers',
        );
      for (const source of ['twitch', 'youtube'])
        await app.db.call(
          'followingSnapshot',
          source,
          'owner',
          [{ id: 'subscriber', name: `${source} subscriber`, followedAtMs: at + 60000 }],
          true,
          at + 120000,
        );
      await app.db.call('endSession', id, at + 180000);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      // A slow lookup must not yank the operator away after they deliberately switch tabs.
      await goto(page, app.bootstrap());
      await navigate(page, 'Стримы');
      await page.locator(`[data-session-id="${id}"] .stream-open`).click();
      const resolvePath = '**/followers/person';
      const { promise: lookupStarted, resolve: started } = Promise.withResolvers();
      const { promise: returnLookup, resolve: release } = Promise.withResolvers();
      await page.route(resolvePath, async (route) => {
        const response = await route.fetch();
        started();
        await returnLookup;
        await route.fulfill({ response });
      });
      await page.getByRole('button', { name: 'youtube subscriber', exact: true }).click();
      await lookupStarted;
      try {
        await navigate(page, 'Настройки');
      } finally {
        release();
      }
      // The route waiter alone fires before the app consumes JSON and applies navigation.
      await page.waitForLoadState('networkidle');
      assert.equal(new URL(page.url()).searchParams.get('view'), 'settings');
      await page.unroute(resolvePath);
      for (const source of ['twitch', 'youtube']) {
        await goto(page, app.bootstrap());
        await page.getByRole('button', { name: 'Стримы', exact: true }).click();
        await page.locator(`[data-session-id="${id}"] .stream-open`).click();
        const panel = page.getByRole('region', { name: 'Подписчики за стрим' });
        await panel.getByRole('button', { name: `${source} subscriber`, exact: true }).click();
        await page.getByRole('heading', { name: `${source} subscriber`, exact: true }).waitFor();
        assert.ok(new URL(page.url()).searchParams.get('person'));
        assert.equal(new URL(page.url()).origin, app.origin);
        await page.locator('.account-summary').getByText('Подписан', { exact: true }).waitFor();
      }
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test('unavailable first subscriber read is not an empty stream and can be retried in place on mobile', async () => {
  const app = await application();
  let browser;
  try {
    const at = Date.now() - 600_000;
    const id = await app.db.call(
      'observePlatformStream',
      'twitch',
      'owner',
      'follow-retry',
      at,
      at,
      null,
      'Test stream',
    );
    await app.db.call('followingSnapshot', 'twitch', 'owner', [], true, at, 0);
    await app.db.call(
      'followingSnapshot',
      'twitch',
      'owner',
      [{ id: 'v', name: 'Настоящий подписчик', followedAtMs: at + 60_000 }],
      false,
      at + 120_000,
      1,
    );
    await app.db.call('endSession', id, at + 180_000);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
    const endpoint = '**/sessions/*/followers';
    await page.route(endpoint, (route) => route.abort('failed'));
    await goto(page, app.bootstrap());
    await navigate(page, 'Стримы');
    await page.locator(`[data-session-id="${id}"] .stream-open`).click();
    const panel = page.getByRole('region', { name: 'Подписчики за стрим' });
    const retry = panel.getByRole('button', { name: 'Повторить загрузку подписок' });
    await retry.waitFor({ timeout: 7_000 });
    assert.equal(await panel.getByText('Изменений подписок не зафиксировано.').count(), 0);
    assert.equal(await panel.getByText('Загружаем подписки…').count(), 0);
    await page.unroute(endpoint);
    await retry.click();
    await panel.getByRole('button', { name: 'Настоящий подписчик', exact: true }).waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(new URL(page.url()).searchParams.get('stream'), id);
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});
