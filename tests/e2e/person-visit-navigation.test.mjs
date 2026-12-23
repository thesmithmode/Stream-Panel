import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { goto, saveCoverage } from '../helpers/browser-coverage.mjs';
import { launchBrowser } from '../helpers/browser.mjs';

test(
  'a viewer card opens older attended streams and Back retains the exact visit page on mobile',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const now = Date.now(),
        sessions = [];
      let viewer;
      for (let i = 0; i < 31; i++) {
        const at = Math.floor((now - (32 - i) * 86400000) / 60000) * 60000;
        const session = await app.db.call(
          'observePlatformStream',
          'twitch',
          'visit-channel',
          'visit-' + i,
          at,
          at,
          null,
          'Архив ' + i,
        );
        if (!viewer)
          viewer = (
            await app.db.call('ingest', {
              source: 'twitch',
              accountId: 'visit-channel',
              externalId: 'visit-message',
              type: 'chat.message',
              actor: { externalId: 'visitor', displayName: 'Visit Viewer' },
              occurredAtMs: at,
              receivedAtMs: at,
              sourceTime: null,
              timeQuality: 'provider',
              transport: 'eventsub',
              payload: { text: 'Hi' },
            })
          ).personId;
        await app.db.call('recordPoll', session, 'visit-channel', {
          startedAtMs: at,
          completedAtMs: at + 60000,
          status: 'complete',
          userIds: ['visitor'],
        });
        await app.db.call('endSession', session, at + 120000);
        sessions.push(session);
      }
      const data = await app.db.call('personActivity', viewer);
      assert.deepEqual(
        data.visits.map((v) => v.session),
        sessions,
      );
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 720 } });
      page.setDefaultTimeout(8000);
      await goto(page, app.bootstrap());
      await goto(
        page,
        app.origin + '/?view=people&profile=ruslan&person=' + encodeURIComponent(viewer) + '&section=activity',
      );
      const visits = page.getByRole('region', { name: 'Посещения стримов' });
      await visits.getByText('1–7 из 31', { exact: true }).waitFor();
      let reads = 0;
      page.on('request', (r) => {
        if (new URL(r.url()).pathname.endsWith('/activity')) reads++;
      });
      for (const slice of ['8–14', '15–21', '22–28', '29–31']) {
        await visits.getByRole('button', { name: 'Более ранние посещения' }).click();
        await visits.getByText(slice + ' из 31', { exact: true }).waitFor();
      }
      assert.equal(reads, 0, 'paging uses the existing visits response');
      assert.equal(await visits.getByRole('link').count(), 3);
      assert.equal(await visits.getByRole('button', { name: 'Более ранние посещения' }).isDisabled(), true);
      await page.getByRole('tab', { name: 'Заметки', exact: true }).click();
      await page.getByLabel('Новая заметка').waitFor();
      await page.goBack();
      await visits.getByText('29–31 из 31', { exact: true }).waitFor();
      const earliest = visits.getByRole('link').last();
      assert.equal(new URL(await earliest.getAttribute('href'), app.origin).searchParams.get('stream'), sessions[0]);
      for (const width of [390, 1280, 320]) {
        await page.setViewportSize({ width, height: 800 });
        const rect = await earliest.boundingBox();
        assert.ok(
          rect && rect.height >= 44 && rect.x >= 0 && rect.x + rect.width <= width + 1,
          '44px visit target must fit the ' + width + 'px viewport',
        );
      }
      const [separate] = await Promise.all([
        page.context().waitForEvent('page'),
        earliest.click({ modifiers: ['Control'] }),
      ]);
      await separate.waitForURL((url) => url.searchParams.get('stream') === sessions[0]);
      await separate.close();
      assert.equal(new URL(page.url()).searchParams.get('person'), viewer);
      await earliest.click();
      await page.waitForURL((url) => url.searchParams.get('stream') === sessions[0]);
      await page.getByRole('tab', { name: 'Итоги', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Назад', exact: true }).click();
      await visits.getByText('29–31 из 31', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('section'), 'activity');
      await visits.getByRole('button', { name: 'Более поздние посещения' }).click();
      await visits.getByText('22–28 из 31', { exact: true }).waitFor();
      await visits.getByRole('link').last().click();
      await page.waitForURL((url) => url.searchParams.has('stream'));
      await page.goBack();
      await visits.getByText('22–28 из 31', { exact: true }).waitFor();
      await page.goForward();
      await page.waitForURL((url) => url.searchParams.has('stream'));
      await page.getByRole('button', { name: 'Люди', exact: true }).click();
      await page.locator('.person-row').filter({ hasText: 'Visit Viewer' }).click();
      await page.getByRole('tab', { name: 'Активность', exact: true }).click();
      await visits.getByText('1–7 из 31', { exact: true }).waitFor();
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
