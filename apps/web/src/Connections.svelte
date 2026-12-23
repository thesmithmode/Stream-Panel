<script lang="ts">
  import { confirmAction } from './confirmation.svelte';
  import { api, rescanDonations } from './api';
  import { dateTime } from './format';
  import { statusLabel } from './labels';
  import Icon from './Icon.svelte';
  import Credentials from './Credentials.svelte';
  import IntegrationGuide from './IntegrationGuide.svelte';
  import YouTube from './YouTube.svelte';
  let { status, onChange }: { status: any; onChange: () => Promise<void> } = $props();
  let twitchClient = $state(''),
    extended = $state(true),
    youtubeClient = $state(''),
    youtubeSecret = $state(''),
    secondaryClient = $state(''),
    secondarySecret = $state(''),
    daClient = $state(''),
    daSecret = $state(''),
    daToken = $state(''),
    daRefresh = $state(''),
    busy = $state(false),
    message = $state(''),
    error = $state(''),
    seeded = $state(false);
  // Prefill from saved secrets/config once; keep user edits afterwards.
  $effect(() => {
    const cfg = status?.config;
    if (!cfg || seeded) return;
    secondaryClient = cfg.youtubeSecondaryClientId ?? cfg.youtubeClientId ?? '';
    if (cfg.youtubeClientId) youtubeClient = cfg.youtubeClientId;
    if (cfg.twitchClientId) twitchClient = cfg.twitchClientId;
    if (cfg.daClientId) daClient = cfg.daClientId;
    seeded = true;
  });
  const twitchConnected = $derived(status?.twitch?.state === 'connected');
  const twitchError = $derived(status?.twitch?.state === 'error');
  const daLive = $derived(['connected', 'degraded'].includes(status?.donationalerts?.state));
  const youtubeDetail = $derived(
    (
      {
        YOUTUBE_REFRESH_REJECTED:
          'Google отклонил токен продления. Войдите снова; сохранённый Client secret вводить заново не нужно. Если приложение Google в режиме Testing, его токены действуют 7 дней — переведите приложение в Production и повторите вход.',
        YOUTUBE_CLIENT_REJECTED: 'Google отклонил Client ID или Client secret. Проверьте настройки приложения Google.',
        YOUTUBE_AUTH_REQUIRED:
          'Google отклонил доступ после обновления токена. Проверьте разрешения или повторите вход.',
        YOUTUBE_ACCESS_OR_QUOTA: 'Google ограничил доступ или квоту API. Панель повторит запрос автоматически.',
        YOUTUBE_DAILY_BUDGET: 'Достигнут дневной бюджет запросов YouTube. Повторный вход не требуется.',
        YOUTUBE_REQUEST_FAILED: 'Ошибка сервиса Google. Панель повторит запрос автоматически.',
        YOUTUBE_CONNECTION_FAILED: 'Временная ошибка соединения. Панель повторит запрос автоматически.',
      } as Record<string, string>
    )[status.youtube?.detail] ??
      status.youtube?.detail ??
      'Подключите канал этого профиля',
  );
  async function secondaryLogin() {
    const result = await api<{ url: string }>('youtube/connect', {
      account: 'secondary',
      clientId: secondaryClient,
      clientSecret: secondarySecret,
    });
    secondarySecret = '';
    offerLogin(result.url, 'Выберите второй канал в Google.');
  }
  async function youtubeLogin() {
    const result = await api<{ url: string }>('youtube/connect', {
      clientId: youtubeClient || status.config.youtubeClientId,
      clientSecret: youtubeSecret,
    });
    youtubeSecret = '';
    offerLogin(result.url, 'Завершите вход в Google.');
  }
  let expanded = $state<Record<string, boolean>>({});
  let noticeFor = $state('');
  let loginUrl = $state('');
  function offerLogin(url: string, instructions: string) {
    const address = new URL(url);
    if (address.protocol !== 'https:') throw new Error('Нет действительной ссылки для входа.');
    loginUrl = address.href;
    message = instructions;
    // After the network request some browsers no longer allow an automatic tab.
    // The native link reuses the same attempt and never relies on window.open's return value.
    try {
      window.open(loginUrl, '_blank', 'noopener,noreferrer');
    } catch {
      // Embedded browsers that reject the call can still follow the link.
    }
  }
  $effect(() => {
    if (loginUrl && ['connected', 'degraded'].includes(status[noticeFor]?.state)) {
      loginUrl = '';
      message = '';
    }
  });
  async function run(provider: string, action: () => Promise<void>) {
    noticeFor = provider;
    loginUrl = '';
    busy = true;
    error = '';
    message = '';
    try {
      await action();
      await onChange();
    } catch (e) {
      const code = (e as Error).message;
      error =
        code === 'DA_CLIENT_SECRET_IS_URL'
          ? 'В Client Secret вставлен адрес. Скопируйте секрет приложения из кабинета DonationAlerts; Redirect URI указывается отдельно.'
          : code;
    } finally {
      busy = false;
    }
  }
  async function twitch() {
    await api('twitch/connect', {
      clientId: twitchClient || status.config.twitchClientId,
      extended,
    });
    message = 'Подтвердите вход по ссылке ниже.';
  }
  async function donation() {
    const result = await api<{ url?: string }>('donationalerts/connect', {
      clientId: daClient || status.config.daClientId,
      clientSecret: daSecret,
      accessToken: daToken,
      refreshToken: daRefresh,
      utcOffsetMinutes: 0,
    });
    daSecret = daToken = daRefresh = '';
    if (result.url) offerLogin(result.url, 'Завершите вход в DonationAlerts.');
    else message = 'Подключение запущено.';
  }
</script>

{#snippet notice(provider: string)}
  {#if noticeFor === provider}
    {#if error}<p role="alert" class="notice error">{error}</p>{/if}
    {#if message}<p role="status" class="notice">
        {message}
        {#if loginUrl}<a href={loginUrl} target="_blank" rel="noopener noreferrer">Продолжить вход</a>{/if}
      </p>{/if}
  {/if}
{/snippet}
{#snippet syncInfo(provider: string)}
  <div class="integration-sync"
    ><span>Синхронизация</span><time
      >{status.sync?.[provider]?.lastSyncAt ? dateTime(status.sync[provider].lastSyncAt) : 'Пока не завершена'}</time
    >{#if status.sync?.[provider]?.lastFollowersAt}<span>Подписчики</span><time
        >{dateTime(status.sync[provider].lastFollowersAt)}</time
      >{/if}</div
  >
{/snippet}
{#snippet providerHeader(key: string, name: string, active: boolean)}
  {@const open = expanded[key] ?? active}
  <header>
    <h2>{name}</h2>
    <span class="state" class:online={status[key]?.state === 'connected'}
      >{statusLabel(status[key]?.state ?? 'disconnected')}</span
    >
    <button
      class="provider-toggle"
      aria-label={'Настроить ' + name}
      aria-controls={'setup-' + key}
      aria-expanded={open}
      onclick={() => (expanded[key] = !open)}><Icon name="arrow" size={18} /></button
    >
  </header>
{/snippet}
<div class="settings-grid">
  <section class="panel settings">
    {@render providerHeader(
      'twitch',
      'Twitch',
      !!status.device || ['error', 'authorizing', 'connecting'].includes(status.twitch?.state),
    )}
    <div class="settings-body" id="setup-twitch">
      <div class="provider-tools"><IntegrationGuide provider="Twitch" /></div>
      {#if status.sync?.twitch?.lastSyncAt || status.sync?.twitch?.lastFollowersAt}{@render syncInfo('twitch')}{/if}
      {#if twitchError}<p role="alert" class="notice error"> Войди снова в Twitch — авторизация сброшена. </p>{/if}
      {#if twitchConnected}
        <p class="small">
          {#if status.twitch.account}<strong>{status.twitch.account}</strong>{/if}
          <span class="muted">{status.twitch.detail}</span>
        </p>
        {#if status.twitch.capabilities.followers}<p class="small muted">{status.twitch.capabilities.followers}</p>{/if}
        <div class="actions">
          {#if status.twitch.capabilities.followers === 'Для проверки подписок нужен повторный вход в Twitch с разрешением читать подписчиков'}<button
              class="primary"
              disabled={busy}
              onclick={() => run('twitch', twitch)}>Разрешить чтение подписчиков</button
            >{/if}
          <button
            class="outline"
            disabled={busy}
            onclick={() =>
              run('twitch', async () => {
                if (
                  !(await confirmAction(
                    'Отключить Twitch?',
                    'Сбор новых данных остановится. История сохранится.',
                    'Отключить',
                  ))
                )
                  return;
                await api('twitch/disconnect', {});
              })}>Отключить</button
          >
        </div>
      {:else}
        <label
          >Client ID<input
            bind:value={twitchClient}
            placeholder={status.config.twitchClientId || 'Client ID'}
            autocomplete="off"
          /></label
        >
        <details class="compact-details">
          <summary>Дополнительно</summary>
          <label class="check"
            ><input type="checkbox" bind:checked={extended} /> Полный сбор событий: подписки, Bits, награды и активность канала</label
          >
          <p class="small muted">
            <a href="https://dev.twitch.tv/console/apps" target="_blank" rel="noreferrer">Twitch Developer Console</a> — public
            client, Device Code.
          </p>
        </details>
        <div class="actions">
          <button class="primary" disabled={busy} onclick={() => run('twitch', twitch)}>Войти через Twitch</button>
        </div>
        {#if status.device}<div class="device">
            <strong>Код: {status.device.userCode}</strong><a
              href={status.device.verificationUri}
              target="_blank"
              rel="noreferrer">Открыть страницу входа</a
            >
            <button
              class="outline small"
              disabled={busy}
              onclick={() =>
                run('twitch', async () => {
                  if (
                    !(await confirmAction(
                      'Отключить Twitch?',
                      'Сбор новых данных остановится. История сохранится.',
                      'Отключить',
                    ))
                  )
                    return;
                  await api('twitch/disconnect', {});
                })}>Отменить</button
            >
          </div>{/if}
        {#if status.twitch.detail}<p class="small muted">
            {status.twitch.detail}
          </p>{/if}
      {/if}

      {@render notice('twitch')}</div
    ></section
  >
  <section class="panel settings">
    {@render providerHeader(
      'donationalerts',
      'DonationAlerts',
      ['error', 'authorizing', 'connecting'].includes(status.donationalerts?.state),
    )}
    <div class="settings-body" id="setup-donationalerts">
      <div class="provider-tools"
        ><IntegrationGuide provider="DonationAlerts" redirect={status.config.daRedirectUri} /></div
      >
      {#if status.sync?.donationalerts?.lastSyncAt || status.sync?.donationalerts?.lastFollowersAt}{@render syncInfo(
          'donationalerts',
        )}{/if}
      {#if daLive && status.donationalerts.capabilities?.history && !error}
        <p class="small muted">{status.donationalerts.capabilities.history}</p>
      {/if}
      {#if daLive}
        <p class="small">
          {#if status.donationalerts.account}<strong>{status.donationalerts.account}</strong>{/if}
          <span class="muted">{status.donationalerts.detail}</span>
        </p>
        <div class="actions">
          <button
            class="outline"
            disabled={busy}
            onclick={() =>
              run('donationalerts', async () => {
                if (
                  !(await confirmAction(
                    'Отключить DonationAlerts?',
                    'Сбор новых данных остановится. История сохранится.',
                    'Отключить',
                  ))
                )
                  return;
                await api('donationalerts/disconnect', {});
              })}>Отключить</button
          >
          <button
            class="text-button"
            disabled={busy}
            onclick={() =>
              run('donationalerts', async () => {
                error = await rescanDonations();
                if (!error) message = 'Данные о донатах обновлены.';
              })}>Обновить данные о донатах</button
          >
        </div>
      {:else}
        <label
          >Client ID<input
            bind:value={daClient}
            placeholder={status.config.daClientId || 'Client ID'}
            autocomplete="off"
          /></label
        >
        {#if ['DA_REAUTH_REQUIRED', 'DA_LOGIN_REQUIRED'].includes(status.donationalerts.detail)}
          <p class="small">Доступ DonationAlerts истёк или отозван. Подключите аккаунт снова.</p>
        {/if}
        <label
          >Client secret<input
            type="password"
            bind:value={daSecret}
            placeholder={status.config.hasDaSecret ? 'Сохранён — можно не вводить' : 'Client secret'}
            autocomplete="new-password"
          /></label
        >
        {#if status.config.hasDaSecret && !daSecret}<p class="small muted"> Secret уже сохранён. </p>{/if}
        <p class="small muted">
          В настройках приложения DA укажите Redirect URI: <code>{status.config.daRedirectUri}</code>
        </p>
        <p class="small muted">
          Client Secret — секрет из карточки приложения DA, а не адрес Redirect URI.
          <a href="https://www.donationalerts.com/application/clients" target="_blank" rel="noreferrer"
            >Открыть приложения DA</a
          >
        </p>
        <details class="compact-details">
          <summary>Дополнительно</summary>
          <label>Access token<input type="password" bind:value={daToken} autocomplete="new-password" /></label>
          <label>Refresh token<input type="password" bind:value={daRefresh} autocomplete="new-password" /></label>
          <p class="small muted">
            <a href="https://www.donationalerts.com/application/clients" target="_blank" rel="noreferrer"
              >Регистрация приложения DA</a
            >
          </p>
        </details>
        <div class="actions">
          <button class="primary" disabled={busy} onclick={() => run('donationalerts', donation)}
            >Подключить DonationAlerts</button
          >
        </div>
        {#if status.donationalerts.detail}<p class="small muted">
            {status.donationalerts.detail}
          </p>{/if}
      {/if}

      {@render notice('donationalerts')}</div
    ></section
  >
  <section class="panel settings">
    {@render providerHeader(
      'youtube',
      'YouTube',
      (!!status.config.hasYoutubeSecret && status.youtube?.state !== 'connected') ||
        ['error', 'authorizing', 'connecting'].includes(status.youtube?.state),
    )}
    <div class="settings-body" id="setup-youtube">
      <div class="provider-tools"
        ><IntegrationGuide provider="YouTube" redirect={status.config.youtubeRedirectUri ?? ''} /></div
      >
      {#if status.sync?.youtube?.lastSyncAt || status.sync?.youtube?.lastFollowersAt}{@render syncInfo('youtube')}{/if}
      {#if status.youtube?.state !== 'connected'}<p class="small muted">{youtubeDetail}</p>{/if}
      {#if status.youtube?.state === 'connected'}<YouTube />{/if}
      {#if ['connected', 'connecting', 'error'].includes(status.youtube?.state)}
        {#if status.youtube?.state === 'error'}
          <details
            ><summary>Настройки приложения Google</summary>
            <label>YouTube Client ID<input bind:value={youtubeClient} autocomplete="off" /></label>
            <label
              >Новый Client secret<input
                type="password"
                bind:value={youtubeSecret}
                autocomplete="new-password"
                placeholder={status.config.hasYoutubeSecret ? 'Сохранён; можно оставить пустым' : 'Client secret'}
              /></label
            >
          </details>{/if}
        <div class="actions">
          {#if status.youtube?.state === 'error'}<button
              class="primary"
              disabled={busy}
              onclick={() => run('youtube', youtubeLogin)}>Повторить вход в Google</button
            >{/if}
          <button
            class="outline"
            disabled={busy}
            onclick={() =>
              run('youtube', async () => {
                if (
                  !(await confirmAction(
                    'Отключить YouTube?',
                    'Сбор новых данных остановится. История сохранится.',
                    'Отключить',
                  ))
                )
                  return;
                await api('youtube/disconnect', {});
              })}>Отключить YouTube</button
          >
        </div>
      {:else}
        <label>YouTube Client ID<input bind:value={youtubeClient} autocomplete="off" /></label>
        {#if status.config.hasYoutubeSecret}<p class="small muted"
            >Client secret сохранён. Повторный ввод не требуется.</p
          >
          <details
            ><summary>Изменить Client secret</summary><label
              >YouTube Client secret<input
                type="password"
                bind:value={youtubeSecret}
                autocomplete="new-password"
              /></label
            ></details
          >
        {:else}<label
            >YouTube Client secret<input
              type="password"
              bind:value={youtubeSecret}
              autocomplete="new-password"
            /></label
          >{/if}
        <p class="small muted">Redirect: <code>{status.config.youtubeRedirectUri ?? ''}</code></p>
        <button class="primary" disabled={busy} onclick={() => run('youtube', youtubeLogin)}>Войти через YouTube</button
        >
      {/if}

      {@render notice('youtube')}</div
    ></section
  >
  <section class="panel settings" aria-label="Дополнительный YouTube">
    {@render providerHeader(
      'youtubeSecondary',
      'YouTube · второй канал',
      ['error', 'authorizing', 'connecting'].includes(status.youtubeSecondary?.state),
    )}
    <div class="settings-body" id="setup-youtubeSecondary">
      <p class="small muted"
        >Участники и события второго канала. Аналитика — по основному каналу; ники второго отмечены тёмно-красным.</p
      >
      {#if status.youtubeSecondary?.account}<p class="small">{status.youtubeSecondary.account}</p>{/if}
      {#if status.youtubeSecondary?.state === 'error'}<p class="notice error" role="alert"
          >{status.youtubeSecondary.detail}</p
        >{/if}
      {#if !['connected', 'connecting', 'authorizing'].includes(status.youtubeSecondary?.state)}
        <label>Второй YouTube Client ID<input bind:value={secondaryClient} autocomplete="off" /></label>
        <label
          >Второй YouTube Client secret<input
            type="password"
            bind:value={secondarySecret}
            autocomplete="new-password"
            placeholder={status.config.hasYoutubeSecondarySecret ? 'Сохранён; можно оставить пустым' : 'Client secret'}
          /></label
        >
        <p class="small muted">Redirect: <code>{status.config.youtubeRedirectUri ?? ''}</code></p>
        <button class="primary" disabled={busy} onclick={() => run('youtubeSecondary', secondaryLogin)}
          >Подключить второй YouTube</button
        >
      {/if}
      {#if ['connected', 'connecting', 'error', 'authorizing'].includes(status.youtubeSecondary?.state)}<button
          class="outline"
          disabled={busy}
          onclick={() =>
            run('youtubeSecondary', async () => {
              if (await confirmAction('Отключить второй YouTube?', 'История сохранится.', 'Отключить'))
                await api('youtube/disconnect', { account: 'secondary' });
            })}>Отключить второй YouTube</button
        >{/if}

      {@render notice('youtubeSecondary')}</div
    ></section
  >
  {#if status.user?.canViewCredentials ?? !status.serverMode}<Credentials />{/if}
</div>

<style>
  .integration-sync {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px 12px;
    font-size: 12px;
    margin-bottom: 12px;
  }
  .integration-sync > span {
    color: var(--muted);
  }
  .integration-sync time {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .settings-grid {
    gap: 12px;
    align-items: start;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
  }
  .settings-grid :global(.panel) {
    margin: 0;
    min-width: 0;
  }
  .provider-toggle {
    display: none;
  }
  .provider-tools {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .provider-tools :global(.integration-guide) {
    flex-basis: 100%;
  }
  .settings > header {
    flex-wrap: wrap;
    gap: 12px;
  }
  @media (max-width: 720px) {
    .settings > header {
      position: relative;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 32px;
      gap: 4px 8px;
      min-height: 72px;
      padding: 12px 16px;
    }
    .state {
      grid-column: 1;
      letter-spacing: 0;
      font-size: 13px;
      text-transform: none;
    }
    .provider-toggle {
      display: flex;
      align-items: center;
      justify-content: center;
      grid-area: 1/2/3/3;
      border: none;
      background: transparent;
      color: var(--accent);
      padding: 0;
      min-height: 44px;
    }
    .provider-toggle::after {
      content: '';
      position: absolute;
      inset: 0;
    }
    .provider-toggle[aria-expanded='true'] :global(svg) {
      transform: rotate(90deg);
    }
    .settings > header:has([aria-expanded='false']) {
      border-bottom: 0;
    }
    .settings > header:has([aria-expanded='false']) + .settings-body {
      display: none;
    }
    .settings-body :global(button) {
      min-height: 44px;
    }
    .settings-body :global(.actions) {
      margin-bottom: 4px;
    }
    .settings-grid .settings > .settings-body {
      padding: 8px 14px 14px;
    }
  }
</style>
