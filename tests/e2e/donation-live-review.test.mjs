import { navigate, withRefresh } from '../helpers/navigation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage } from '../helpers/browser-coverage.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';
test(
  'stream donation history survives busy chat; suggestions assign one donation; compact profile and default refresh work on desktop and mobile',
  { timeout: 90000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const at = Date.now() - 600000,
        sid = await app.db.call('startSession', 'owner', 'live', at, 'platform', at);
      const chat = (id, time, name) => ({
        source: 'twitch',
        accountId: 'owner',
        externalId: id,
        type: 'chat.message',
        actor: { externalId: name, displayName: name },
        occurredAtMs: time,
        receivedAtMs: time,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'Привет' },
      });
      const viewer = (await app.db.call('ingest', chat('near', at + 60000, 'Viewer'))).personId;
      const tip = {
        source: 'donationalerts',
        accountId: 'da',
        externalId: '228',
        type: 'donation',
        actor: { externalId: 'name:unknown', displayName: 'Unknown' },
        occurredAtMs: at + 120000,
        receivedAtMs: at + 120000,
        sourceTime: null,
        timeQuality: 'configured',
        transport: 'centrifugo',
        payload: { actorName: 'Unknown', text: 'Спасибо за стрим', amountMinor: '22800', currency: 'RUB' },
      };
      await app.db.call('ingest', tip);
      for (let i = 0; i < 205; i++) await app.db.call('ingest', chat('later' + i, at + 300000 + i, 'Later'));
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await goto(page, app.bootstrap());
      await withRefresh(page, async () => {
        const refreshControls = page.locator('.sidebar-refresh');
        assert.equal(
          await refreshControls.getByRole('button', { name: /Автообновление/ }).getAttribute('aria-pressed'),
          'true',
        );
      });
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator(`[data-session-id="${sid}"]`).locator('.stream-open').click();
      const donations = page.getByRole('region', { name: 'Донаты стрима' });
      await donations.getByText('228,00 RUB', { exact: true }).waitFor();
      await donations.getByRole('button', { name: 'Привязать к человеку' }).click();
      await donations.getByRole('button', { name: /Viewer.*1 сообщ/ }).click();
      // An edit in another window wins; the draft and conflict must survive the post-failure list refresh.
      const original = (await app.db.call('donations')).items[0];
      const later = (await app.db.call('ingest', chat('far', at + 450000, 'Later'))).personId;
      await app.db.call('reassignDonation', original.id, later, original.revision, at + 460000);
      await donations.getByRole('button', { name: 'Сохранить привязку', exact: true }).click();
      await donations.getByRole('button', { name: 'Связан: Later', exact: true }).waitFor();
      await donations.getByRole('alert').filter({ hasText: 'Привязка уже изменилась' }).waitFor();
      assert.equal((await app.db.call('donation', original.id)).personId, later);
      assert.equal(await donations.getByRole('button', { name: 'Сохранить привязку', exact: true }).isDisabled(), true);
      await donations.getByRole('button', { name: 'Отмена', exact: true }).click();
      await donations.getByRole('button', { name: 'Привязать к человеку' }).click();
      await donations.getByRole('button', { name: /Viewer.*1 сообщ/ }).click();
      await donations.getByRole('button', { name: 'Сохранить привязку', exact: true }).click();
      await donations.getByRole('button', { name: 'Связан: Viewer', exact: true }).waitFor();
      assert.equal((await app.db.call('donations', viewer)).total, 1);
      assert.equal((await app.db.call('summary', sid)).totals.RUB, '22800');
      await app.db.call('ingest', {
        ...tip,
        payload: { ...tip.payload, text: 'Донат аккаунта с ботоподобным ником' },
        externalId: 'excluded-tip',
        actor: { externalId: 'name:streamelements', displayName: 'StreamElements' },
      });
      await page.evaluate(() => window.dispatchEvent(new Event('sp:data-refresh')));
      await donations.getByText('Донат аккаунта с ботоподобным ником', { exact: true }).waitFor();
      await donations.locator('header h2 span').filter({ hasText: /^2$/ }).waitFor();
      assert.equal(await donations.getByText(/Донаты исключённых аккаунтов сохранены/).count(), 0);
      assert.equal(await page.locator('.stream-feed').count(), 0);
      await donations.getByText('Спасибо за стрим', { exact: true }).waitFor();
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await assertUiLayout(page);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: '/tmp/sp-donations-desktop.png', fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: '/tmp/sp-donations-mobile.png', fullPage: true });
      await donations.getByRole('button', { name: 'Связан: Viewer', exact: true }).click();
      await page.getByRole('tab', { name: 'Обзор', exact: true }).waitFor();
      assert.equal(await page.getByLabel('Ник в DonationAlerts').count(), 0);
      assert.equal(
        await page
          .locator('.kpi')
          .getByText(/из .*стримов/)
          .count(),
        0,
      );
      await page.getByRole('button', { name: 'Привязать донаты', exact: true }).click();
      await page.getByLabel('Ник в DonationAlerts').waitFor();
      await navigate(page, 'Настройки');
      assert.equal(await page.getByLabel('Порог посещаемости, %').inputValue(), '80');
      assert.equal(await page.getByLabel('Дополнительное условие ядра').count(), 0);
      assert.equal(await page.getByLabel('Минимум сообщений').count(), 0);
      await withRefresh(page, async () => {
        const refreshControls = page.getByRole('dialog', { name: 'Обновление данных', exact: true });
        assert.equal(
          await refreshControls.getByRole('button', { name: /Автообновление/ }).getAttribute('aria-pressed'),
          'true',
        );
      });
      await reload(page);
      await withRefresh(page, async () => {
        const refreshControls = page.getByRole('dialog', { name: 'Обновление данных', exact: true });
        assert.equal(
          await refreshControls.getByRole('button', { name: /Автообновление/ }).getAttribute('aria-pressed'),
          'true',
        );
      });
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await withRefresh(page, async () => {
        const refreshControls = page.getByRole('dialog', { name: 'Обновление данных', exact: true });
        assert.equal(
          await refreshControls.getByRole('button', { name: /Автообновление/ }).getAttribute('aria-pressed'),
          'true',
        );
      });
      assert.deepEqual(errors, []);
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
