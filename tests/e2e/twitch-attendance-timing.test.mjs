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
    const timing = Promise.withResolvers();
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
      await page.route('**/attendance-timing/*', async (route) => {
        await timing.promise;
        await route.continue();
      });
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
      const save = page.waitForRequest(
        (request) => request.url().endsWith('/api/v1/settings') && request.method() === 'POST',
      );
      await page.getByRole('button', { name: 'Сохранить настройки' }).click();
      assert.deepEqual((await save).postDataJSON(), { twitchIntervalTime: 'elapsed' });
      await page.getByText('Настройки профиля сохранены.').waitFor();
      await openStream();
      assert.deepEqual(timingRequests, []);
      await page.getByRole('button', { name: 'Интервалы Viewer' }).click();
      const interval = page.getByRole('region', { name: 'Интервалы Viewer' }).locator('.elapsed-range').first();
      await interval.getByText(/^≈/).first().waitFor();
      assert.equal(await interval.getByRole('link').count(), 0);
      timing.resolve();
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
      timing.resolve();
      await browser?.close();
      await app.close();
    }
  },
);

test(
  'an open live row follows new polls and the final result, and archive retries are bounded and deferred',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    let archiveCalls = 0;
    try {
      app.configuration.value.analyticsSettings = {
        ...app.configuration.value.analyticsSettings,
        twitchIntervalTime: 'elapsed',
      };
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
        if (archiveCalls === 1) throw Error('mock temporary failure');
        return { data: archiveCalls === 2 ? [] : [{ id: '300', user_id: '42', stream_id: '200', type: 'archive' }] };
      };
      const start = Math.floor((Date.now() - 245_000) / 60_000) * 60_000 + 7215;
      const session = await app.db.call('startSession', '42', '200', start, 'platform', start);
      const poll = (offset, present) =>
        app.db.call('recordPoll', session, '42', {
          startedAtMs: start + Math.max(0, offset - 60_000),
          completedAtMs: start + offset,
          status: 'complete',
          userIds: present ? ['7'] : [],
          userNames: { '7': 'Viewer' },
        });
      await poll(16_000, false);
      await poll(77_321, true);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
      const listenForArchive = () => page.waitForResponse((r) => r.url().endsWith('/attendance-recordings'));
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator(`[data-session-id="${session}"] .stream-open`).click();
      await page.getByRole('tab', { name: 'Участники', exact: true }).click();
      const disclosure = page.getByRole('button', { name: 'Интервалы Viewer' });
      const interval = page.getByRole('region', { name: 'Интервалы Viewer' }).locator('.elapsed-range').first();
      await disclosure.click();
      await interval.getByText('1:17', { exact: true }).waitFor();
      await poll(138_765, true);
      await refresh();
      await interval.getByText('2:18', { exact: true }).waitFor();

      await poll(199_987, true);
      await app.db.call('endSession', session, start + 220_000, 'observed');
      const unavailable = listenForArchive();
      await refresh();
      assert.equal((await (await unavailable).json()).status, 'unavailable');
      await interval.getByText('3:19', { exact: true }).waitFor();
      assert.equal(await interval.getByRole('link').count(), 0);

      const reopen = async () => {
        await disclosure.click();
        await disclosure.click();
      };
      await reopen();
      assert.equal(archiveCalls, 1, 'no immediate repeat during cooldown');
      const clientNow = await page.evaluate(() => Date.now());
      await page.clock.setFixedTime(new Date(clientNow + 16_000));
      const pending = listenForArchive();
      await reopen();
      assert.equal((await (await pending).json()).status, 'pending');
      await page.clock.setFixedTime(new Date(clientNow + 32_000));
      await reopen();
      const last = interval.getByRole('link', { name: /Последнее обнаружение, 3:19/ });
      await last.waitFor();
      assert.equal(await last.getAttribute('href'), 'https://www.twitch.tv/videos/300?t=0h3m19s');
      await reopen();
      await last.waitFor();
      assert.equal(archiveCalls, 3);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);

test(
  'rounded Twitch minutes keep separate visits and disclosed historical timings follow a person merge',
  { timeout: 60000 },
  async () => {
    const app = await application();
    let browser;
    const timingGate = Promise.withResolvers();
    try {
      app.configuration.value.analyticsSettings = {
        ...app.configuration.value.analyticsSettings,
        twitchIntervalTime: 'elapsed',
      };
      app.configuration.value.twitch = {
        userId: '42',
        access: 'test',
        refresh: 'test',
        expiresAt: Date.now() + 3600000,
        scopes: [],
      };
      app.twitch.api = async (path) => ({
        data: path.startsWith('videos?') ? [{ id: '300', user_id: '42', stream_id: '200', type: 'archive' }] : [],
      });
      const start = Math.floor((Date.now() - 3600_000) / 60_000) * 60_000 + 7215;
      const session = await app.db.call('startSession', '42', '200', start, 'platform', start);
      await app.db.call('ingest', {
        source: 'twitch',
        accountId: '42',
        externalId: 'twitch-before-poll',
        type: 'chat.message',
        actor: { externalId: '7', displayName: 'Viewer' },
        occurredAtMs: start + 20_000,
        receivedAtMs: start + 20_000,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'Hello' },
      });
      for (const [offset, userIds] of [
        [65_000, ['7']],
        [125_000, []],
        [185_000, ['7']],
        [245_000, ['8']],
      ]) {
        await app.db.call('recordPoll', session, '42', {
          startedAtMs: start + offset - 60_000,
          completedAtMs: start + offset,
          status: 'complete',
          userIds,
          userNames: { '7': 'Viewer', '8': 'Alt' },
        });
      }
      await app.db.call('endSession', session, start + 300_000, 'observed');

      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 320, height: 760 }, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(8_000);
      let timingCalls = 0;
      await page.route('**/attendance-timing/*', async (route) => {
        if (++timingCalls > 1) await timingGate.promise;
        await route.continue();
      });
      await goto(page, app.bootstrap());
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator(`[data-session-id="${session}"] .stream-open`).click();
      await page.getByRole('tab', { name: 'Участники', exact: true }).click();
      await page.getByRole('button', { name: 'Интервалы Viewer' }).click();
      const intervals = page.getByRole('region', { name: 'Интервалы Viewer' });
      await intervals.getByRole('link', { name: /Последнее обнаружение, 3:05/ }).waitFor();
      assert.equal(
        await intervals.locator('.elapsed-intervals').count(),
        1,
        'the minute report still has one rounded interval',
      );
      assert.equal(await intervals.locator('.elapsed-range').count(), 2);
      assert.equal(
        await intervals.getByRole('link', { name: /Начало интервала, 0:10/ }).getAttribute('href'),
        'https://www.twitch.tv/videos/300?t=0h0m10s',
      );
      assert.equal(
        await intervals.getByRole('link', { name: /Последнее обнаружение, 1:05/ }).getAttribute('href'),
        'https://www.twitch.tv/videos/300?t=0h1m5s',
      );
      await assertUiLayout(page);

      const before = await app.db.call('changes', session);
      await app.db.call('ingest', {
        source: 'donationalerts',
        accountId: '42',
        externalId: 'unrelated-donation',
        type: 'donation',
        actor: { externalId: 'name:donor', displayName: 'Donor' },
        occurredAtMs: start + 230_000,
        receivedAtMs: start + 230_000,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'centrifugo',
        payload: { amountMinor: '10000', currency: 'RUB' },
      });
      const after = await app.db.call('changes', session);
      assert.notEqual(after.stream.revision, before.stream.revision);
      assert.notEqual(after.versions.people, before.versions.people);
      assert.equal(after.stream.activityRevision, before.stream.activityRevision);
      const [source] = await app.db.call('persons', 'Alt');
      const [target] = await app.db.call('persons', 'Viewer');
      await app.db.call('merge', source.id, target.id, source.revision, target.revision, Date.now());
      const merged = await app.db.call('changes', session);
      assert.notEqual(merged.stream.activityRevision, after.stream.activityRevision);
      const refreshTiming = page.waitForRequest((r) => r.url().includes('/attendance-timing/'));
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await refreshTiming;
      assert.equal(await intervals.getByRole('link', { name: /Последнее обнаружение, 3:05/ }).count(), 1);
      timingGate.resolve();
      await intervals.getByRole('link', { name: /Последнее обнаружение, 4:05/ }).waitFor();
      assert.equal(await intervals.getByRole('link', { name: /Последнее обнаружение, 3:05/ }).count(), 0);
      assert.equal(await intervals.getByRole('link', { name: /Последнее обнаружение, 1:05/ }).count(), 1);
    } finally {
      timingGate.resolve();
      await browser?.close();
      await app.close();
    }
  },
);
