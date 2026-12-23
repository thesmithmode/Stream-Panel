import { navigate, setFilter } from '../helpers/navigation.mjs';
import { acceptConfirmation } from '../helpers/confirmation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { application, seed } from '../helpers/application.mjs';
import { launchBrowser } from '../helpers/browser.mjs';
import { goto, reload, saveCoverage } from '../helpers/browser-coverage.mjs';
import { assertUiLayout } from '../helpers/ui-layout.mjs';
test(
  'all history discovery, weighted and total metrics, accessible heat cells, persistent settings and donor nickname linking',
  { timeout: 90000 },
  async () => {
    const app = await application();
    let browser;
    try {
      const current = await seed(app);
      await app.db.call('endSession', current, Date.now());
      const now = Date.now(),
        old = Date.UTC(2000, 0, 3, 10),
        sid = await app.db.call('startSession', 'test-channel', 'old-stream', old, 'platform', old);
      await app.db.call('streamSample', sid, old, 'known', 'Known game', 'Old stream', 7);
      await app.db.call('endSession', sid, old + 60000);
      const people = await app.db.call('persons'),
        viewer = people.find((p) => p.display_name === 'Тестовый зритель'),
        tip = (id, name, currency = 'RUB', amountMinor = '100') => ({
          source: 'donationalerts',
          accountId: 'test-recipient',
          externalId: id,
          type: 'donation',
          actor: { externalId: 'name:' + name.toLowerCase(), displayName: name },
          occurredAtMs: now - 60000,
          receivedAtMs: now,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'rest',
          payload: { amountMinor, currency, actorName: name },
        });
      for (const [name, currency] of [
        ['Donor one', 'RUB'],
        ['Donor two', 'RUB'],
        ['Donor three', 'RUB'],
        ['Donor eur', 'EUR'],
      ])
        await app.db.call('ingest', tip(name, name, currency));
      const fxDay = new Date(now + 10800000).toISOString().slice(0, 10);
      await app.db.call('saveExchangeRates', fxDay, fxDay, [{ currency: 'EUR', value: '100.0000', nominal: 1 }], now);
      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await goto(page, app.bootstrap());
      // A cold request can return one or more successful progress responses.
      const response = page.waitForResponse(
        async (r) => r.url().includes('/api/v1/analytics?') && r.status() === 200 && !(await r.json()).preparing,
      );
      await page.getByRole('button', { name: 'Аналитика', exact: true }).click();
      const data = await (await response).json();
      assert.equal(data.filters.fromMs, 0);
      const chart = page.locator('.audience-growth');
      await chart.getByRole('button', { name: 'Предыдущий день с эфиром' }).click();
      assert.match(await chart.locator('.growth-selection').textContent(), /03\.01\.2000/);
      assert.equal(await chart.locator('svg g').count(), 2, 'empty years do not create thousands of SVG buttons');
      await page.getByRole('tab', { name: 'Время', exact: true }).click();
      await page.locator('.time-patterns .pattern-controls>summary').click();
      await page.locator('.donation-patterns .controls>summary').click();
      await page.getByText('Настроить карту', { exact: true }).click();
      assert.equal(data.summary.streams, 2);
      assert.equal(await page.getByText('Категория неизвестна', { exact: true }).count(), 0);
      for (const dim of ['weekday', 'hour']) {
        await page.getByLabel('Сравнение времени', { exact: true }).selectOption(dim);
        for (const metric of ['viewers', 'messages', 'observed', 'estimated', 'donations', 'amount']) {
          await page.getByLabel('Показатель времени', { exact: true }).selectOption(metric);
          for (const mode of ['average', 'total'])
            await page.getByLabel('Расчёт времени', { exact: true }).selectOption(mode);
        }
      }
      await page.getByLabel('Валюта времени', { exact: true }).selectOption('RUB');
      assert.equal(await page.getByRole('heading', { name: 'Кто поддерживает стримы', exact: true }).count(), 0);
      await page.getByLabel('Показатель донатов', { exact: true }).selectOption('amount');
      await page.getByLabel('Валюта донатов', { exact: true }).selectOption('RUB');
      await page.getByRole('button', { name: /пн 4:00 — нет данных/ }).click();
      await page.getByRole('status').filter({ hasText: 'пн 4:00 — нет данных' }).waitFor();
      for (const metric of ['viewers', 'observed', 'estimated', 'messages', 'donations', 'amount']) {
        await page.getByLabel('Метрика карты', { exact: true }).selectOption(metric);
        for (const mode of ['total', 'average'])
          await page.getByLabel('Расчёт карты', { exact: true }).selectOption(mode);
      }
      await page.getByLabel('Валюта карты', { exact: true }).selectOption('RUB');
      for (const label of ['7 дней', '30 дней']) {
        const next = page.waitForResponse((r) => r.url().includes('/api/v1/analytics?') && r.status() === 200);
        await setFilter(page, 'Период аналитики', label.split(' ')[0]);
        await next;
      }
      const evidence = process.env.STREAM_PANEL_BROWSER_COVERAGE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({ path: join(evidence, 'history-analytics-mobile.png'), fullPage: true });
      }
      await navigate(page, 'Настройки');
      assert.equal(await page.getByLabel('Период расчёта ядра').inputValue(), '90');
      await page.getByLabel('Период расчёта ядра').selectOption('30');
      await page.getByLabel('Порог посещаемости, %').fill('70');
      const saveSettings = page.getByRole('button', { name: 'Сохранить настройки', exact: true });
      await saveSettings.scrollIntoViewIfNeeded();
      await saveSettings.evaluate((el) => {
        const navTop = document.querySelector('.sidebar').getBoundingClientRect().top;
        window.scrollBy(0, el.getBoundingClientRect().bottom - navTop + 8);
      });
      assert.ok(
        await saveSettings.evaluate(
          (el) => el.getBoundingClientRect().bottom <= document.querySelector('.sidebar').getBoundingClientRect().top,
        ),
        'core settings can scroll above phone navigation',
      );
      await page.getByLabel('Окно активности YouTube, мин').fill('3');
      await page.getByLabel('Часовой пояс аналитики').selectOption('UTC');
      await page.getByRole('button', { name: 'Сохранить настройки', exact: true }).click();
      await page.getByText('Настройки профиля сохранены.', { exact: true }).waitFor();
      await reload(page);
      assert.equal(await page.getByLabel('Период расчёта ядра').inputValue(), '30');
      assert.equal(await page.getByLabel('Порог посещаемости, %').inputValue(), '70');
      await assertUiLayout(page);
      if (evidence) await page.screenshot({ path: join(evidence, 'profile-settings-mobile.png'), fullPage: true });
      await page.route('**/api/v1/settings', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status: 400, json: { error: 'INVALID_ANALYTICS_SETTINGS' } })
          : route.continue(),
      );
      await page.getByRole('button', { name: 'Сохранить настройки', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'INVALID_ANALYTICS_SETTINGS' }).waitFor();
      await page.unroute('**/api/v1/settings');
      await page.getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
      await page.getByText('Резервная копия:', { exact: false }).waitFor();
      await page.route('**/api/v1/backup', (route) =>
        route.fulfill({ json: { filename: 'fixture.spbk', cloudError: 'BACKUP_UPLOAD_FAILED' } }),
      );
      await page.getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
      await page.getByText('Локальная копия сохранена. Облачная загрузка не удалась.', { exact: true }).waitFor();
      await page.unroute('**/api/v1/backup');
      await page.route('**/api/v1/backup', (route) =>
        route.fulfill({ status: 400, json: { error: 'BACKUP_NOT_CONFIGURED' } }),
      );
      await page.getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
      await page
        .getByRole('region', { name: 'Резервные копии', exact: true })
        .getByRole('alert')
        .filter({ hasText: 'не настроено' })
        .waitFor();
      assert.equal(
        await page
          .locator('.profile-settings')
          .getByRole('alert')
          .filter({ hasText: 'INVALID_ANALYTICS_SETTINGS' })
          .count(),
        1,
        'creating a backup must not clear a profile validation error',
      );
      await page.getByRole('button', { name: 'Люди', exact: true }).click();
      await page.getByRole('button', { name: viewer.display_name, exact: true }).click();
      await page.getByRole('tab', { name: 'Донаты', exact: true }).click();
      await page.getByRole('button', { name: 'Привязать донаты по нику', exact: true }).click();
      await page.getByLabel('Ник в DonationAlerts').fill('Donor one');
      await page.getByRole('button', { name: 'Привязать все донаты', exact: true }).click();
      await acceptConfirmation(page, 'Подтвердить');
      await page.getByText('Ник привязан:', { exact: false }).waitFor();
      await page.getByRole('region', { name: 'Донаты человека' }).getByText('Donor one', { exact: false }).waitFor();
      await app.db.call('ingest', tip('future', 'Donor one'));
      await reload(page);
      await page.getByRole('tab', { name: 'Донаты', exact: true }).click();
      await page.getByRole('button', { name: 'Привязать донаты по нику', exact: true }).click();
      await page.getByText('Donor one · привязан к этому человеку', { exact: true }).waitFor();
      assert.equal((await app.db.call('donations', viewer.id)).total, 2);
      await page.route('**/api/v1/persons/*/donor-bindings', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status: 409, json: { error: 'REVISION_CONFLICT' } })
          : route.continue(),
      );
      await page.getByLabel('Ник в DonationAlerts').fill('Donor two');
      await page.getByRole('button', { name: 'Привязать все донаты', exact: true }).click();
      await acceptConfirmation(page);
      await page.getByRole('alert').filter({ hasText: 'Данные изменились.' }).waitFor();
      await page.getByRole('button', { name: 'Обновить привязки', exact: true }).click();
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await assertUiLayout(page);
      }
      assert.deepEqual(errors, []);
      if (evidence) await page.screenshot({ path: join(evidence, 'donor-linking-desktop.png'), fullPage: true });
      await saveCoverage(page);
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
