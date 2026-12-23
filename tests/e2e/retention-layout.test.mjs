import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { navigate } from '../helpers/navigation.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';
test(
  'retention keeps counts, unknown and zero shares readable with paged rows on phone and desktop',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      await seed(app);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
      page.setDefaultTimeout(10000);
      const pairs = [
        [18, 24],
        [9, 18],
        [15, 20],
        [6, 15],
        [12, 16],
        [0, 10],
        [0, 0],
      ];
      const rows = Array.from({ length: 21 }, (_, i) => ({
        id: `retention-${i}`,
        title: i === 0 ? 'Турнир с очень длинным названием стрима '.repeat(4).trim() : `Эфир ${i}`,
        startedAt: i === 1 ? Date.UTC(2026, 10, 13, 21, 10) : Date.UTC(2026, 10, 13 - i, 23, 15),
        returning: pairs[i % 7][0],
        audience: pairs[i % 7][1],
      }));
      await page.route('**/api/v1/analytics?*', async (route) => {
        const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } }),
          data = await response.json();
        if (!data.preparing) {
          data.streamRange = { first: rows.at(-1).startedAt, total: rows.length };
          const q = new URL(route.request().url()).searchParams;
          if (q.has('streamOffset'))
            data.streamComparison = rows.slice(
              Number(q.get('streamOffset')),
              Number(q.get('streamOffset')) + Number(q.get('streamLimit')),
            );
        }
        await route.fulfill({ response, headers: { ...response.headers(), etag: '' }, json: data });
      });
      await page.addInitScript(() => localStorage.setItem('sp-analytics-ruslan', JSON.stringify({ timezone: 'UTC' })));
      await goto(page, app.bootstrap());
      await navigate(page, 'Аналитика');
      await page.locator('.growth-plot').waitFor();
      const card = page.locator('.retention-disclosure');
      await card.locator('summary').click();
      await page.waitForFunction(() =>
        document.querySelector('.retention-table tbody')?.textContent.includes('18 из 24'),
      );
      assert.equal(await card.locator('tbody tr').count(), 7);
      const firstLink = card.locator('tbody tr').first().getByRole('link');
      assert.match(await firstLink.getAttribute('aria-label'), /Турнир.*13\.11\.26, 23:15/);
      assert.match(
        await card.locator('tbody tr').nth(1).getByRole('link').getAttribute('aria-label'),
        /Эфир 1.*13\.11\.26, 21:10/,
      );
      assert.match(await card.locator('tbody tr').nth(5).textContent(), /0 из 10.*0 %/);
      assert.match(await card.locator('tbody tr').nth(6).textContent(), /0 из 0.*Нет данных/);
      assert.equal(await card.getByRole('button', { name: 'Предыдущие эфиры', exact: true }).isDisabled(), true);
      await card.getByRole('button', { name: 'Следующие эфиры', exact: true }).click();
      await card.getByText('8–14 из 21', { exact: true }).waitFor();
      await card.getByRole('button', { name: 'Предыдущие эфиры', exact: true }).click();
      await card.getByText('1–7 из 21', { exact: true }).waitFor();
      await page.waitForFunction(() =>
        document.querySelector('.retention-table tbody')?.textContent.includes('18 из 24'),
      );
      const shots = process.env.STREAM_PANEL_UI_SCREENSHOTS;
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 1000 });
        await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await assertUiLayout(page);
        const hit = await firstLink.boundingBox();
        assert.ok(hit && hit.height >= 44 && hit.width >= 44);
        assert.ok(await firstLink.locator('span').evaluate((el) => el.scrollWidth > el.clientWidth));
        assert.equal(await card.locator('table').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
        if (shots) {
          await mkdir(shots, { recursive: true });
          await card.screenshot({ path: `${shots}/retention-${width}.png` });
        }
      }
      await saveCoverage(page, 'retention-layout');
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
