import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';
import { localDateWindow } from '../../dist/packages/core/src/time-audience.js';

// Inspect the screenshot's painted pixels, rather than only an SVG path's presence.
async function paintedLineWidth(page, card, source) {
  await card.locator('.subscriber-plot').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const png = await card.locator('.subscriber-plot').screenshot();
  return page.evaluate(
    async ({ bytes, source }) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let longest = 0;
      for (let y = 0; y < canvas.height; y++) {
        let run = 0;
        for (let x = 0; x < canvas.width; x++) {
          const i = (y * canvas.width + x) * 4,
            r = data[i],
            g = data[i + 1],
            b = data[i + 2];
          const painted =
            source === 'Twitch' ? b > 170 && r > 100 && b > g * 1.4 : r > 180 && r > g * 1.7 && r > b * 1.7;
          run = painted ? run + 1 : 0;
          longest = Math.max(longest, run);
        }
      }
      return { longest, width: canvas.width };
    },
    { bytes: [...png], source },
  );
}

test(
  'both subscriber series paint continuous unchanged totals on separate colored axes at mobile and desktop widths',
  { timeout: 60000 },
  async () => {
    const a = await application();
    let browser;
    try {
      const midnight = localDateWindow('2026-10-21', 'Europe/Moscow').from,
        now = midnight + 5 * 60000;
      a.configuration.value.twitch = {
        userId: 'owner',
        access: 'fixture',
        refresh: 'fixture',
        expiresAt: Date.now() + 3600000,
        scopes: [],
      };
      a.configuration.value.youtubeAccountId = 'yt';
      await a.db.call('followingSnapshot', 'twitch', 'owner', [], true, midnight - 31 * 86400000, 56);
      await a.db.call(
        'youtubeSnapshot',
        'yt',
        'channel',
        { statistics: { subscriberCount: '29' } },
        midnight - 31 * 86400000,
      );
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
        errors = [];
      page.setDefaultTimeout(8000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.clock.setFixedTime(now);
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      const card = page.locator('.subscriber-growth');
      await card.locator('[data-source=twitch] strong').filter({ hasText: '56' }).waitFor();
      await card.locator('[data-source=youtube] strong').filter({ hasText: '29' }).waitFor();
      assert.equal(await card.getByRole('button', { name: 'Twitch', exact: true }).count(), 0);
      assert.equal(await card.getByRole('button', { name: 'YouTube', exact: true }).count(), 0);
      assert.equal(await card.getByRole('button', { name: 'Сутки', exact: true }).count(), 0);
      for (const period of ['30 дней', '7 дней', 'Всё время']) {
        await page.locator('.analytics-toolbar').getByRole('button', { name: period, exact: true }).click();
        await page.waitForFunction(
          () => document.querySelector('.analytics-results')?.getAttribute('aria-busy') === 'false',
        );
        await page.waitForFunction(
          () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
        );
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await card.scrollIntoViewIfNeeded();
          for (const source of ['Twitch', 'YouTube']) {
            const painted = await paintedLineWidth(page, card, source);
            assert.ok(
              painted.longest > painted.width * 0.6,
              `${source} ${period} ${width}: ${JSON.stringify(painted)}`,
            );
          }
          await assertUiLayout(page);
          assert.equal(await card.locator('input,select,.subscriber-switch').count(), 0);
        }
      }
      assert.equal(await card.locator('.subscriber-history-note').count(), 0);
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await a.close();
    }
  },
);
test(
  'combined timeline hides publications before YouTube observations, retains earlier streams and removes publication clutter',
  { timeout: 60000 },
  async () => {
    const a = await application();
    let browser;
    try {
      const today = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Moscow',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date(Date.now() - 86400000)),
        base = localDateWindow(today, 'Europe/Moscow').from,
        h = 3600000;
      a.configuration.value.twitch = {
        userId: 'owner',
        access: 'fixture',
        refresh: 'fixture',
        expiresAt: Date.now() + h,
        scopes: [],
      };
      a.configuration.value.youtubeAccountId = 'yt';
      for (const [n, total] of [
        [1, 52],
        [8, 53],
        [10, 55],
        [12, 56],
      ])
        await a.db.call('followingSnapshot', 'twitch', 'owner', [], true, base + n * h, total);
      for (const [n, total] of [
        [8, 29],
        [10, 30],
        [12, 31],
      ])
        await a.db.call(
          'youtubeSnapshot',
          'yt',
          'channel',
          { statistics: { subscriberCount: String(total) } },
          base + n * h,
        );
      const early = await a.db.call(
        'observePlatformStream',
        'youtube',
        'yt',
        'early',
        base + 2 * h,
        base + 2 * h,
        'https://youtube.com/watch?v=early',
        'Ранний эфир',
      );
      await a.db.call('endSession', early, base + 3 * h);
      const tw = await a.db.call(
        'observePlatformStream',
        'twitch',
        'owner',
        'tw',
        base + 9 * h,
        base + 9 * h,
        'https://twitch.tv/owner',
        'Вместе',
      );
      const yt = await a.db.call(
        'observePlatformStream',
        'youtube',
        'yt',
        'yt-live',
        base + 9 * h,
        base + 9 * h,
        'https://youtube.com/watch?v=yt-live',
        'Вместе',
      );
      await a.db.call('endSession', tw, base + 13 * h);
      if (yt !== tw) await a.db.call('endSession', yt, base + 13 * h);
      await a.db.call(
        'youtubePublications',
        'yt',
        [
          { id: 'old-short', title: 'СКРЫТЫЙ СТАРЫЙ ШОРТС', publishedAt: base + 7 * h, kind: 'shorts' },
          { id: 'old-video', title: 'СКРЫТОЕ СТАРОЕ ВИДЕО', publishedAt: base + 7 * h, kind: 'video' },
          { id: 'short', title: 'СКРЫТОЕ НАЗВАНИЕ ШОРТСА', publishedAt: base + 8 * h, kind: 'shorts' },
          { id: 'long', title: 'Большое видео', publishedAt: base + 18 * h, kind: 'video' },
        ],
        base + 20 * h,
      );
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
        errors = [];
      page.setDefaultTimeout(8000);
      page.on('pageerror', (e) => errors.push(e.message));
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      const card = page.locator('.subscriber-growth');
      await card.locator('[data-source=youtube] strong').filter({ hasText: '31' }).waitFor();
      await page.locator('.analytics-toolbar').getByRole('button', { name: '7 дней', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.analytics-results')?.getAttribute('aria-busy') === 'false',
      );
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      assert.equal(await card.locator('.subscriber-line').count(), 2);
      assert.ok((await card.locator('.subscriber-date-tick').count()) <= 7);
      const tickDates = await card.locator('.subscriber-date-tick text').allTextContents();
      assert.equal(new Set(tickDates).size, tickDates.length);
      const axisColors = await card
        .locator('.subscriber-axis')
        .evaluateAll((axes) => axes.map((el) => getComputedStyle(el).stroke));
      assert.notEqual(axisColors[0], axisColors[1]);
      assert.equal(await card.locator('[data-kind=shorts] .publication-shape').getAttribute('r'), '2');
      assert.ok((await card.locator('[data-kind=video] .publication-shape').getAttribute('d')).includes('5.4'));
      assert.equal(await card.locator('.stream-fill').first().getAttribute('height'), '200');
      assert.equal(await card.locator('.stream-fill').first().getAttribute('opacity'), '.08');
      assert.equal(await card.locator('.publication-marker').count(), 2);
      assert.equal(await card.locator('[data-video-id^=old]').count(), 0);
      assert.equal(await card.locator('.stream-band[data-source=both]').count(), 1);
      assert.equal(await card.locator('.stream-band[data-source=youtube]').count(), 1);
      assert.equal(await card.getByText('YouTube: история с', { exact: false }).count(), 0);
      assert.equal(await card.locator('.subscriber-history-note').count(), 0);
      await card.locator('[data-video-id=short]').focus();
      await page.keyboard.press('Enter');
      await card.locator('.publication-selection').filter({ hasText: 'Shorts' }).waitFor();
      assert.equal((await card.textContent()).includes('СКРЫТОЕ НАЗВАНИЕ'), false);
      assert.equal((await card.locator('[data-video-id=short] title').textContent()).includes('СКРЫТОЕ'), false);
      assert.equal(await card.locator('.subscriber-publications').count(), 0);
      assert.equal(await card.getByRole('link', { name: /Открыть на YouTube/ }).count(), 0);
      await card.locator('[data-video-id=long]').focus();
      await page.keyboard.press(' ');
      await card.locator('.publication-selection').filter({ hasText: 'Большое видео' }).waitFor();
      await card.locator('[data-series=youtube] .count-marker').first().focus();
      await page.keyboard.press('Enter');
      await card.getByText('Замер счётчика. Точное время подписки неизвестно.').waitFor();
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await card.scrollIntoViewIfNeeded();
        await assertUiLayout(page);
        const legend = await card.locator('.subscriber-legend').evaluate((el) => ({
          text: el.textContent,
          ys: [...el.children].map((child) => child.getBoundingClientRect().top),
        }));
        assert.equal(new Set(legend.ys).size, 1);
        assert.equal(legend.text, 'ОбаShortsВидео');
        const labels = await card.locator('.subscriber-date-tick text').evaluateAll((nodes) =>
          nodes.map((el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right };
          }),
        );
        for (let i = 1; i < labels.length; i++)
          assert.ok(labels[i].left >= labels[i - 1].right - 1, `date labels overlap at ${width}`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await card.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await card.screenshot({ path: `/tmp/approved-subscribers-${width}.png` });
      }
      await page.locator('.analytics-toolbar').getByRole('button', { name: '30 дней', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.analytics-results')?.getAttribute('aria-busy') === 'false',
      );
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      assert.equal(await card.locator('.publication-marker').count(), 2);
      await page.locator('.analytics-toolbar').getByRole('button', { name: 'Свои даты', exact: true }).click();
      await page.getByLabel('Начало периода', { exact: true }).fill('2020-01-01T00:00');
      await page.getByLabel('Конец периода', { exact: true }).fill('2020-01-02T00:00');
      await page.getByRole('button', { name: 'Готово', exact: true }).click();
      await card.getByText('Нет замеров за этот период.', { exact: true }).waitFor();
      await page.locator('.analytics-toolbar').getByRole('button', { name: '30 дней', exact: true }).click();
      await card.locator('[data-source=youtube] strong').filter({ hasText: '31' }).waitFor();
      await card.locator('.stream-band[data-source=both] .stream-fill').click({ position: { x: 1, y: 20 } });
      await card.getByRole('button', { name: 'Открыть эфир', exact: true }).click();
      await page.waitForURL((url) => url.searchParams.has('stream'));
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await a.close();
    }
  },
);
test('combined timeline retries failed loads and refreshes both platform counts', { timeout: 45000 }, async () => {
  const a = await application();
  let browser;
  try {
    a.configuration.value.youtubeAccountId = 'yt';
    const at = Date.now() - 60000;
    await a.db.call('youtubeSnapshot', 'yt', 'channel', { statistics: { subscriberCount: '29' } }, at);
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    await page.route('**/api/v1/analytics/subscribers?*', (route) =>
      route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } }),
    );
    await goto(page, a.bootstrap());
    await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
    const card = page.locator('.subscriber-growth');
    await card.getByRole('button', { name: 'Повторить', exact: true }).waitFor();
    await page.unroute('**/api/v1/analytics/subscribers?*');
    await card.getByRole('button', { name: 'Повторить', exact: true }).click();
    await card.locator('[data-source=youtube] strong').filter({ hasText: '29' }).waitFor();
    await a.db.call('youtubeSnapshot', 'yt', 'channel', { statistics: { subscriberCount: '30' } }, at + 30000);
    await page.evaluate(() => window.dispatchEvent(new Event('sp:subscribers-refresh')));
    await card.locator('[data-source=youtube] strong').filter({ hasText: '30' }).waitFor();
    await card.getByRole('button', { name: 'О графике подписчиков' }).click();
    await card.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await a.close();
  }
});

test(
  'global periods share requests, preserve the previous subscriber graph while pending, and retain it on refresh failure',
  { timeout: 60000 },
  async () => {
    const a = await application();
    let browser, release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let requested = 0,
      holdMonthly = true,
      failRefresh = false;
    try {
      a.configuration.value.youtubeAccountId = 'yt';
      const now = Date.now();
      await a.db.call(
        'youtubeSnapshot',
        'yt',
        'channel',
        { statistics: { subscriberCount: '28' } },
        now - 45 * 86400000,
      );
      await a.db.call('youtubeSnapshot', 'yt', 'channel', { statistics: { subscriberCount: '29' } }, now - 60000);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(10000);
      await page.route('**/api/v1/analytics/subscribers?*', async (route) => {
        requested++;
        const u = new URL(route.request().url()),
          span = Number(u.searchParams.get('to')) - Number(u.searchParams.get('from'));
        if (holdMonthly && span > 10 * 86400000 && span < 40 * 86400000) await held;
        if (failRefresh) await route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
        else await route.continue();
      });
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      const card = page.locator('.subscriber-growth'),
        toolbar = page.locator('.analytics-toolbar');
      await card.locator('[data-source=youtube] strong').filter({ hasText: '29' }).waitFor();
      assert.equal(requested, 2, 'only the selected period requests both platforms');
      const snapshot = () =>
        card.evaluate((el) => ({
          plot: el.querySelector('.subscriber-plot').outerHTML,
          totals: el.querySelector('.subscriber-totals').textContent,
          range: el.querySelector('.subscriber-range').textContent,
        }));
      const all = await snapshot();
      assert.match(all.range, /–/);
      await toolbar.getByRole('button', { name: '30 дней', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'true',
      );
      assert.deepEqual(await snapshot(), all, 'pending request keeps the displayed graph and dates together');
      await toolbar.getByRole('button', { name: 'Всё время', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      assert.deepEqual(await snapshot(), all, 'returning to cached period ignores the pending response');
      release();
      holdMonthly = false;
      await toolbar.getByRole('button', { name: '30 дней', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      await page.waitForFunction(
        (previous) => document.querySelector('.subscriber-range')?.textContent !== previous,
        all.range,
      );
      const monthly = await snapshot();
      assert.notEqual(monthly.range, all.range);
      assert.ok((await card.locator('.subscriber-date-tick').count()) <= 7);
      await toolbar.getByRole('button', { name: '7 дней', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      await page.waitForFunction(
        (previous) => document.querySelector('.subscriber-range')?.textContent !== previous,
        monthly.range,
      );
      const weekly = await snapshot();
      assert.notEqual(weekly.range, monthly.range);
      failRefresh = true;
      await page.evaluate(() => window.dispatchEvent(new Event('sp:subscribers-refresh')));
      await card.getByRole('alert').waitFor();
      assert.deepEqual(await snapshot(), weekly, 'refresh failure retains the last graph');
      failRefresh = false;
      await card.getByRole('button', { name: 'Повторить', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('.subscriber-growth')?.getAttribute('aria-busy') === 'false',
      );
      assert.equal(await card.getByRole('alert').count(), 0);
      await saveCoverage(page);
    } finally {
      release();
      await browser?.close();
      await a.close();
    }
  },
);

test(
  'stream-only refresh expands both ends of the live all-time subscriber graph without reloading counts',
  { timeout: 30000 },
  async () => {
    const a = await application();
    let browser;
    try {
      const h = 3600000,
        firstView = Date.now() - 4 * h,
        nextView = firstView + 2 * h;
      a.configuration.value.twitch = {
        userId: 'owner',
        access: 'fixture',
        refresh: 'fixture',
        expiresAt: Date.now() + h,
        scopes: [],
      };
      await a.db.call('followingSnapshot', 'twitch', 'owner', [], true, firstView - h, 52);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(7000);
      await page.clock.setFixedTime(firstView);
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      const card = page.locator('.subscriber-growth');
      await card.locator('[data-source=twitch] strong').getByText('52', { exact: true }).waitFor();
      const extraCounts = [];
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/v1/analytics/subscribers') extraCounts.push(r.url());
      });
      for (const [external, at] of [
        ['archive', firstView - 3 * h],
        ['latest', firstView + h],
      ]) {
        const id = await a.db.call(
          'observePlatformStream',
          'twitch',
          'owner',
          external,
          at,
          at,
          'https://twitch.tv/owner',
          external,
        );
        await a.db.call('endSession', id, at + 15 * 60000);
      }
      await page.clock.setFixedTime(nextView);
      const response = page.waitForResponse((r) => {
        const u = new URL(r.url());
        return u.pathname === '/api/v1/analytics/subscriber-streams' && u.searchParams.get('source') === 'twitch';
      });
      await page.evaluate(() => window.dispatchEvent(new Event('sp:stream-bands-refresh')));
      const read = await response;
      assert.equal(Number(new URL(read.url()).searchParams.get('to')), nextView);
      assert.equal((await read.json()).streams.length, 2);
      await card.locator('.stream-band[data-source=twitch]').nth(1).waitFor();
      assert.equal(await card.locator('.stream-band').count(), 2);
      assert.deepEqual(extraCounts, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await a.close();
    }
  },
);
