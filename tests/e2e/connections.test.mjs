import { navigate } from '../helpers/navigation.mjs';
import { acceptConfirmation } from '../helpers/confirmation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from '../helpers/browser.mjs';
import { startCoverage, saveCoverage, goto, reload } from '../helpers/browser-coverage.mjs';
import { application, seed } from '../helpers/application.mjs';
import { provider, until } from '../helpers/provider.mjs';
test(
  'browser connections: strict forms, device code, DA OAuth callback, secret persistence and token import',
  { timeout: 45000 },
  async () => {
    let failDevice = true;
    let tips = [];
    const p = await provider(
      (req, body) => {
        if (req.url.endsWith('/device')) {
          if (failDevice) return { status: 503, data: {} };
          assert.match(new URLSearchParams(body).get('scopes'), /bits:read/);
          return {
            data: {
              device_code: 'device',
              user_code: 'ABCD',
              verification_uri: 'https://twitch.tv/activate',
              expires_in: 600,
              interval: 5,
            },
          };
        }
        if (req.url.endsWith('/oauth2/token')) return { status: 400, data: { message: 'authorization_pending' } };
        if (req.url.endsWith('/oauth/token'))
          return {
            data: {
              access_token: 'oauth-secret-access',
              refresh_token: 'oauth-secret-refresh',
            },
          };
        if (req.url.endsWith('/user/oauth'))
          return {
            data: {
              data: {
                id: 7,
                name: 'Owner',
                socket_connection_token: 'socket-token',
              },
            },
          };
        if (req.url.includes('/donations')) return { data: { data: tips, links: { next: null } } };
        if (req.url.endsWith('/centrifuge/subscribe'))
          return {
            data: {
              channels: [{ channel: '$alerts:donation_7', token: 'channel-token' }],
            },
          };
        assert.fail(req.url);
      },
      (s) =>
        s.on('message', (raw) => {
          const msg = JSON.parse(raw);
          s.send(JSON.stringify(msg.id === 1 ? { id: 1, result: { client: 'client' } } : { id: 2, result: {} }));
        }),
    );
    const a = await application({
      twitch: { request: p.request, socket: p.socket },
      donationalerts: { request: p.request, socket: p.socket },
    });
    const browser = await launchBrowser();
    try {
      const context = await browser.newContext(),
        page = await context.newPage();
      await startCoverage(page);
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Открыть интеграции', exact: true }).click();
      const twitch = page.locator('section.settings').filter({
        has: page.getByRole('heading', { name: 'Twitch', exact: true }),
      });
      const da = page.locator('section.settings').filter({
        has: page.getByRole('heading', {
          name: 'DonationAlerts',
          exact: true,
        }),
      });
      await twitch.getByRole('button', { name: 'Войти через Twitch' }).click();
      await page.getByRole('alert').filter({ hasText: 'REQUEST_FAILED' }).waitFor();
      await twitch.getByRole('textbox').fill('client123');
      await twitch.locator('details.compact-details').first().locator('summary').click();
      await twitch.getByRole('checkbox').check();
      await twitch.getByRole('button', { name: 'Войти через Twitch' }).click();
      await page.getByRole('alert').filter({ hasText: 'TWITCH_DEVICE_HTTP_503' }).waitFor();
      failDevice = false;
      await twitch.getByRole('button', { name: 'Войти через Twitch' }).click();
      await page.getByText('Код: ABCD', { exact: true }).waitFor();
      assert.equal(
        await page.getByRole('link', { name: 'Открыть страницу входа' }).getAttribute('href'),
        'https://twitch.tv/activate',
      );
      await twitch.getByRole('button', { name: 'Отменить', exact: true }).click();
      await acceptConfirmation(page, 'Отключить');
      await page.getByText('Код: ABCD', { exact: true }).waitFor({ state: 'hidden' });
      a.twitch.status = {
        state: 'connected',
        account: 'Owner',
        detail: 'Сбор событий включён',
        capabilities: {
          followers: 'Для проверки подписок нужен повторный вход в Twitch с разрешением читать подписчиков',
        },
      };
      await reload(page);
      await twitch
        .getByText('Для проверки подписок нужен повторный вход в Twitch с разрешением читать подписчиков', {
          exact: true,
        })
        .waitFor();
      await twitch.getByRole('button', { name: 'Разрешить чтение подписчиков', exact: true }).click();
      await twitch.getByText('Код: ABCD', { exact: true }).waitFor();
      await twitch.getByRole('button', { name: 'Отменить', exact: true }).click();
      await acceptConfirmation(page, 'Отключить');
      await da.getByRole('button', { name: 'Подключить DonationAlerts' }).click();
      await page.getByRole('alert').filter({ hasText: 'DA_APP_CREDENTIALS_REQUIRED' }).waitFor();
      await da.getByLabel('Client ID', { exact: true }).fill('da-app');
      await da.getByLabel('Client secret', { exact: true }).fill('secret-app');
      await da.locator('details.compact-details').locator('summary').click();
      assert.equal(await da.getByLabel('UTC offset (минуты)', { exact: true }).count(), 0);
      await context.route('https://www.donationalerts.com/oauth/authorize?**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<p>OAuth provider fixture</p>',
        }),
      );
      const popupPromise = page.waitForEvent('popup');
      await da.getByRole('button', { name: 'Подключить DonationAlerts' }).click();
      const popup = await popupPromise;
      await popup.waitForURL('https://www.donationalerts.com/oauth/authorize?**');
      const oauth = new URL(popup.url());
      assert.equal(oauth.searchParams.get('client_id'), 'da-app');
      assert.equal(
        oauth.searchParams.get('redirect_uri'),
        `http://127.0.0.1:${new URL(a.origin).port}/oauth/donationalerts/callback`,
      );
      await popup.close();
      assert.equal(await da.getByLabel('Client secret', { exact: true }).inputValue(), '');
      await goto(
        page,
        `${a.origin}/oauth/donationalerts/callback?code=provider-code&state=${oauth.searchParams.get('state')}`,
      );
      await navigate(page, 'Интеграции');
      await until(() => a.da.status.state === 'connected', 8000);
      await reload(page);
      await navigate(page, 'Интеграции');
      await page.getByText('Сбор донатов включён', { exact: true }).waitFor();
      const publicStatus = await page.evaluate(() => fetch('/api/v1/status').then((r) => r.json()));
      assert.equal(publicStatus.config.hasDaSecret, true);
      assert.equal(publicStatus.config.hasDaToken, true);
      assert.equal(publicStatus.config.daUtcOffsetMinutes, 0);
      assert.equal(JSON.stringify(publicStatus).includes('oauth-secret'), false);
      await da.getByRole('button', { name: 'Обновить данные о донатах' }).click();
      await page.getByRole('status').filter({ hasText: 'Данные о донатах обновлены' }).waitFor();
      tips = [
        { id: 501, amount: '2.34', currency: 'PLN', created_at: '2026-12-11 20:00:00', message: 'PLN replay' },
        { id: 502, amount: '1', currency: 'XYZ', created_at: '2026-12-15 20:00:00' },
      ];
      await da.getByRole('button', { name: 'Обновить данные о донатах' }).click();
      await page.getByRole('alert').filter({ hasText: 'XYZ' }).waitFor();
      assert.equal(await page.getByText('Данные о донатах обновлены.').count(), 0);
      await navigate(page, 'Донаты');
      const list = page.getByRole('region', { name: 'Все донаты' });
      await list.getByText('PLN replay', { exact: true }).waitFor();
      await list.getByText(/2,34 PLN/).waitFor();
      const refresh = list.getByRole('button', { name: 'Обновить донаты' });
      const [request] = await Promise.all([page.waitForRequest('**/donationalerts/rescan'), refresh.click()]);
      assert.equal(request.method(), 'POST');
      await list.getByRole('alert').filter({ hasText: 'XYZ' }).waitFor();
      tips[1].currency = 'PLN';
      await refresh.click();
      await list.getByText(/1,00 PLN/).waitFor();
      assert.equal(await list.getByRole('alert').count(), 0);
      await navigate(page, 'Интеграции');
      await da.getByRole('button', { name: 'Отключить', exact: true }).click();
      await acceptConfirmation(page, 'Отключить');
      await until(() => a.configuration.value.daAccessToken === '', 8000);
      assert.equal(a.configuration.value.daAccessToken, '');
      await da.locator('summary').click();
      await da.getByLabel('Access token', { exact: true }).fill('manual-access');
      await da.getByLabel('Refresh token', { exact: true }).fill('manual-refresh');

      await da.getByRole('button', { name: 'Подключить DonationAlerts' }).click();
      await page.getByRole('status').filter({ hasText: 'Подключение запущено' }).waitFor();
      assert.equal(await da.getByLabel('Access token', { exact: true }).inputValue(), '');
      assert.equal(await da.getByLabel('Refresh token', { exact: true }).inputValue(), '');
      assert.equal(a.configuration.value.daUtcOffsetMinutes, 0);
      assert.equal(a.configuration.value.daAccessToken, 'manual-access');
      await a.db.call('gap', 'twitch', 'fixture_gap', Date.now(), null);
      await reload(page);
      await navigate(page, 'Интеграции');
      assert.equal(await page.getByText('twitch: fixture_gap', { exact: true }).count(), 0);
      await saveCoverage(page);
      await context.close();
    } finally {
      await browser.close();
      await a.close();
      await p.close();
    }
  },
);
test(
  'browser sessions, event filters, person links, automatic platform sessions and local login failure',
  { timeout: 30000 },
  async () => {
    const a = await application(),
      browser = await launchBrowser();
    try {
      const context = await browser.newContext(),
        page = await context.newPage();
      page.setDefaultTimeout(5000);
      await startCoverage(page);
      await goto(page, a.origin);
      await page.getByRole('heading', { name: 'Вход в Stream Panel' }).waitFor();
      await page.getByLabel('Логин', { exact: true }).fill('unknown-user');
      await page.getByLabel('Пароль', { exact: true }).fill('invalid-password');
      const localLogin = page.waitForResponse((response) => response.url().endsWith('/api/v1/auth/login'));
      await page.getByRole('button', { name: 'Войти', exact: true }).click();
      const loginResponse = await localLogin;
      assert.equal(loginResponse.status(), 401);
      assert.deepEqual(await loginResponse.json(), { error: 'LOCAL_LOGIN_REQUIRED' });
      await page.getByRole('alert').filter({ hasText: 'Войдите в свой профиль' }).waitFor();
      await goto(page, a.bootstrap());
      await page.getByRole('button', { name: 'Открыть интеграции', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.getByText('Стримов пока нет', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Люди', exact: true }).click();
      await page.getByText('Пока никого нет', { exact: true }).waitFor();
      const s = await seed(a);
      await reload(page);
      assert.equal(await page.locator('.record-button').count(), 0);
      assert.equal(await page.getByRole('button', { name: /запись/i }).count(), 0);
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator('.stream-platforms').filter({ hasText: 'Twitch' }).waitFor();
      await page.locator('.stream-open').click();
      assert.equal(await page.locator('.stream-feed').count(), 0);
      await page.getByRole('tab', { name: 'Участники', exact: true }).click();
      await page
        .getByRole('region', { name: 'Рейтинг участников' })
        .getByRole('button', { name: 'Тестовый зритель', exact: true })
        .click();
      await page.getByRole('tab', { name: 'Аккаунты', exact: true }).click();
      await page.getByLabel('Имя человека').waitFor();
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      await page.locator('.stream-open').click();
      assert.equal(await page.getByRole('button', { name: 'Назад', exact: true }).count(), 1);
      assert.equal(await page.getByLabel('Период аналитики').count(), 0);
      assert.equal(await page.locator('.stream-feed').count(), 0);
      await navigate(page, 'Обзор');

      await a.db.call('endSession', s, Date.now(), 'estimated');
      await reload(page);
      await page.getByRole('button', { name: 'Стримы', exact: true }).click();
      assert.equal(await page.getByText('Граница приблизительная', { exact: true }).count(), 0);
      await saveCoverage(page);
      await context.close();
    } finally {
      await browser.close();
      await a.close();
    }
  },
);
