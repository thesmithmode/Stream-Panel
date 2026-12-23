import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { launchBrowser } from '../helpers/browser.mjs';

test(
  'sparse calendar months lead to actual sessions, with aligned digits on small screens',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      let latest;
      for (let i = 0; i < 13; i++) {
        const at = Date.UTC(2025, 7, i === 12 ? 31 : 23, 8, i);
        latest =
          i === 12
            ? await app.db.call(
                'observePlatformStream',
                'youtube',
                'fixture-channel',
                'calendar-replay',
                at,
                at + 1000,
                'https://www.youtube.com/watch?v=calendar-replay',
                'Воскресный эфир',
              )
            : await app.db.call('startSession', 'owner', 'calendar-' + i, at, 'platform', at);
        if (i === 12) {
          assert.equal(
            await app.db.call(
              'observePlatformStream',
              'twitch',
              'fixture-twitch',
              'only-a-channel',
              at,
              at + 1100,
              'https://www.twitch.tv/fixture',
              'Воскресный эфир',
            ),
            latest,
          );
        }
        await app.db.call('endSession', latest, at + 10000);
      }
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 780 } });
      page.setDefaultTimeout(6000);
      await goto(page, app.bootstrap());
      const url = new URL(page.url());
      // Month bookmarks do not name a day. A bare month must land on a
      // real session, while explicit day links (including empty ones) stay exact.
      url.search = '?view=sessions&mode=calendar&month=2025-08';
      await goto(page, url.href);
      await page.getByRole('link', { name: 'Открыть Воскресный эфир', exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('day'), '2025-08-31');
      url.search = '?view=sessions&mode=calendar&month=2025-09&day=2025-09-01';
      await goto(page, url.href);
      await page.getByRole('button', { name: '1 сентября, без эфиров', exact: true }).waitFor();
      await page.getByText('В этом месяце эфиров не было', { exact: true }).waitFor();
      assert.equal(await page.getByText('В этот день стримов не было', { exact: true }).count(), 0);
      const findLast = page.getByRole('button', { name: 'Открыть последний эфир', exact: true });
      const matchPath = (u) => u.pathname === '/api/v1/sessions/match' && u.searchParams.get('latest') === '1';
      await page.route(matchPath, (route) => route.fulfill({ status: 500, json: { error: 'TEST_UNAVAILABLE' } }));
      await findLast.click();
      await page.getByRole('alert').filter({ hasText: 'Не удалось найти последний эфир' }).waitFor();
      await page.unroute(matchPath);
      await findLast.click();
      await page.locator('.stream-facts').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('stream'), latest);
      await page.goBack();
      await page.getByRole('button', { name: '1 сентября, без эфиров', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Предыдущий месяц' }).click();
      const august = page.getByRole('button', { name: '23 августа, эфиров: 12', exact: true });
      await august.waitFor();
      await page
        .locator('[data-session-id="' + latest + '"]')
        .getByRole('link', { name: 'Открыть Воскресный эфир', exact: true })
        .waitFor();
      assert.equal(new URL(page.url()).searchParams.get('day'), '2025-08-31');
      assert.equal(await page.locator('.calendar-recordings a').count(), 1, 'a Twitch channel URL is not a recording');
      const recording = page.getByRole('link', { name: 'Запись · YouTube', exact: true });
      assert.equal(await recording.getAttribute('href'), 'https://www.youtube.com/watch?v=calendar-replay');
      assert.equal(await recording.getAttribute('rel'), 'noopener noreferrer');
      const picker = page.getByRole('combobox', { name: 'Дни с эфирами' });
      assert.equal(await picker.locator('option:not([disabled])').count(), 2);
      assert.equal(await picker.inputValue(), '2025-08-31');
      await picker.selectOption('2025-08-23');
      await page.getByRole('heading', { name: 'Эфиры за 23 августа' }).waitFor();
      await page.locator('[data-session-id]').nth(11).waitFor();
      assert.equal(await page.locator('.calendar-recordings a').count(), 0);
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        const measured = await page.locator('.calendar-grid').evaluate((grid) => {
          const weekdays = [...grid.querySelectorAll('.weekday')].map((cell) => cell.getBoundingClientRect());
          const buttons = [...grid.querySelectorAll('button')];
          return buttons.map((button, i) => {
            const b = button.getBoundingClientRect();
            const number = button.querySelector('.day-number').getBoundingClientRect();
            const marker = button.querySelector('.day-tally, .day-dot')?.getBoundingClientRect();
            const weekday = weekdays[(i + 4) % 7]; // 1 August 2025 was a Friday.
            return [
              Math.abs((number.left + number.right - weekday.left - weekday.right) / 2),
              number.left >= b.left && number.right <= b.right && b.right <= document.documentElement.clientWidth + 1,
              !marker ||
                (marker.top >= number.bottom - 1 &&
                  marker.bottom <= b.bottom &&
                  Math.abs((marker.left + marker.right - number.left - number.right) / 2) < 1.5),
            ];
          });
        });
        assert.ok(
          measured.every(([offset, inside, noOverlap]) => offset < 1.5 && inside && noOverlap),
          String(width),
        );
      }
      await page.getByRole('button', { name: '1 августа, без эфиров', exact: true }).click();
      await page.getByText('В этот день стримов не было', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('day'), '2025-08-01');
      await picker.selectOption('2025-08-31');
      await page
        .locator('[data-session-id="' + latest + '"]')
        .getByRole('link', { name: 'Открыть Воскресный эфир', exact: true })
        .click();
      await page.locator('.stream-facts').waitFor();
      await page.goBack();
      await page.getByRole('heading', { name: 'Эфиры за 31 августа' }).waitFor();
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test('a completely empty history does not fabricate or eagerly fetch a last session', { timeout: 30000 }, async () => {
  const app = await application();
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
    page.setDefaultTimeout(6000);
    let lookups = 0;
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/v1/sessions/match') lookups++;
    });
    await goto(page, app.bootstrap());
    const url = new URL(page.url());
    url.search = '?view=sessions&mode=calendar&day=2025-09-07&month=2025-09';
    await goto(page, url.href);
    const findLast = page.getByRole('button', { name: 'Открыть последний эфир', exact: true });
    await findLast.waitFor();
    assert.equal(lookups, 0);
    await findLast.click();
    await page.getByRole('status').filter({ hasText: 'В истории пока нет эфиров' }).waitFor();
    assert.equal(lookups, 1);
    assert.equal(new URL(page.url()).searchParams.get('view'), 'sessions');
    await saveCoverage(page);
  } finally {
    await browser?.close();
    await app.close();
  }
});

test(
  'opening calendar from the stream directory or a bare calendar link finds a real broadcast in the current month',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      let target;
      for (const day of [12, 19]) {
        const at = Date.UTC(2025, 7, day, 10);
        target = await app.db.call(
          'observePlatformStream',
          'twitch',
          'owner',
          'sparse-current-' + day,
          at,
          at,
          null,
          'Эфир ' + day,
        );
        await app.db.call('endSession', target, at + 60000);
      }
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
      page.setDefaultTimeout(5000);
      await page.clock.setFixedTime(new Date('2025-08-28T12:00:00Z'));
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.getByRole('button', { name: 'Календарь', exact: true }).click();
      const picker = page.getByRole('combobox', { name: 'Дни с эфирами' });
      await picker.waitFor();
      await page.locator('[data-session-id="' + target + '"]').waitFor();
      assert.equal(await picker.inputValue(), '2025-08-19');
      await page.getByRole('button', { name: '28 августа, без эфиров', exact: true }).click();
      await page.getByText('В этот день стримов не было', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Список', exact: true }).click();
      await page.getByRole('button', { name: 'Календарь', exact: true }).click();
      await page.getByText('В этот день стримов не было', { exact: true }).waitFor();
      assert.equal(
        new URL(page.url()).searchParams.get('day'),
        '2025-08-28',
        'an explicitly selected empty day stays selected',
      );
      await goto(page, app.origin + '/?view=sessions&mode=calendar');
      await page.locator('[data-session-id="' + target + '"]').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('day'), '2025-08-19');
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
