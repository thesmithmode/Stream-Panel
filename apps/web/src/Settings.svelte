<script lang="ts">
  import Help from './Help.svelte';
  import { api } from './api';
  import BackupFiles from './BackupFiles.svelte';
  let {
    profile,
    status,
    onChange,
  }: {
    profile: string;
    status: any;
    onChange: (mode: 'clock' | 'elapsed', presentationOnly: boolean) => Promise<void>;
  } = $props();
  const canManageBackups = $derived(status.user?.canManageBackups ?? !status.serverMode);
  let rules = $state<any>(null),
    busy = $state(false),
    message = $state(''),
    error = $state('');
  let saved: Record<string, unknown> = {};
  let loadAttempt = $state(0),
    loadError = $state('');
  $effect(() => {
    loadAttempt;
    rules = null;
    loadError = '';
    error = '';
    message = '';
    let cancelled = false;
    void api<Record<string, unknown>>('settings', undefined, undefined, profile)
      .then((value) => {
        if (!cancelled) {
          saved = { ...value };
          rules = value;
        }
      })
      .catch((e) => {
        if (!cancelled) loadError = e.message;
      });
    return () => {
      cancelled = true;
    };
  });
  async function backup() {
    busy = true;
    error = '';
    message = '';
    try {
      const result = await api<{ filename: string; cloudError?: string }>('backup', {});
      message = result.cloudError
        ? 'Локальная копия сохранена. Облачная загрузка не удалась.'
        : `Резервная копия: ${result.filename}`;
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  async function save() {
    busy = true;
    error = '';
    message = '';
    try {
      const scopedProfile = profile;
      const { twitchIntervalTime, ...analyticsRules } = rules;
      const modeChanged = twitchIntervalTime !== saved.twitchIntervalTime;
      const presentationOnly = Object.keys(analyticsRules).every((key) => analyticsRules[key] === saved[key]);
      const body = presentationOnly
        ? modeChanged
          ? { twitchIntervalTime }
          : {}
        : modeChanged
          ? rules
          : analyticsRules;
      const next = await api<typeof rules>('settings', body, undefined, scopedProfile, !presentationOnly);
      if (profile !== scopedProfile) return;
      saved = { ...next };
      rules = next;
      await onChange(next.twitchIntervalTime, presentationOnly);
      message = 'Настройки профиля сохранены.';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<section class="panel profile-settings"
  ><header
    ><h2>Аналитика · {profile === 'gulnaz' ? 'Гульназ' : 'Руслан'}</h2><Help
      id="profile-rules-help"
      label="О правилах аналитики"
      text="Ядро определяется за выбранный период при наличии минимум 12 эфиров. Ручная отметка ядра в карточке человека имеет приоритет. Порог — доля эфиров с суммарной активностью не менее 20% длительности. Активность связанных площадок объединяется."
    /></header
  >
  {#if rules}<form
      class="settings-body"
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div class="settings-fields">
        <label
          >Период расчёта ядра<select bind:value={rules.coreWindowDays}
            >{#each [30, 90, 180] as days}<option value={days}>{days} дней</option>{/each}</select
          ></label
        >
        <label
          >Порог посещаемости, %<input
            type="number"
            min="0"
            max="100"
            step="1"
            required
            bind:value={rules.regularThresholdPercent}
          /></label
        >
        <label
          >Окно активности YouTube, мин<input
            type="number"
            min="1"
            max="30"
            required
            bind:value={rules.chatWindowMinutes}
          /></label
        >
        <label
          >Часовой пояс аналитики<select bind:value={rules.timezone}
            ><option value="Europe/Moscow">Москва</option><option value="UTC">UTC</option><option
              value="Asia/Yekaterinburg">Екатеринбург</option
            ></select
          ></label
        >
      </div>
      <fieldset class="settings-fields appearance">
        <legend>Участники чата</legend>
        <div class="bot-option">
          <label class="check"><input type="checkbox" bind:checked={rules.includeBots} />Отображать ботов</label>
          <Help
            id="bots-rule-help"
            label="Какие боты отображаются"
            text="Показывает участников, помеченных как боты. Служебные чат-боты и владелец канала всегда скрыты. Их присутствие в чате не вычитается из числа зрителей."
          />
        </div>
        <label class="check"><input type="checkbox" bind:checked={rules.highlightBots} />Выделять ботов голубым</label>
        <label class="check"><input type="checkbox" bind:checked={rules.highlightHumans} />Выделять людей красным</label
        >
      </fieldset>
      <fieldset class="settings-fields twitch-settings">
        <legend>Twitch</legend>
        <label
          >Время в списке участников<select bind:value={rules.twitchIntervalTime}>
            <option value="clock">По часам</option>
            <option value="elapsed">От начала стрима</option>
          </select></label
        >
      </fieldset>
      <button class="primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить настройки'}</button>
    </form>
  {:else if loadError}
    <div class="settings-body">
      <p class="notice error" role="alert">{loadError}</p>
      <button class="outline" onclick={() => loadAttempt++}>Повторить загрузку</button>
    </div>
  {:else}<p class="settings-body" role="status">Загружаем настройки…</p>{/if}
  {#if message}<p class="settings-body" role="status">{message}</p>{/if}{#if error}<p
      class="settings-body notice error"
      role="alert">{error}</p
    >{/if}
</section>
{#if canManageBackups && status.storage?.freeBytes !== null && status.storage?.freeBytes !== undefined}<section
    class="panel"
    ><header><h2>Хранение на сервере</h2></header><div class="settings-body"
      ><p>Свободно: {(status.storage.freeBytes / 1024 ** 3).toFixed(1)} ГБ</p><details
        ><summary>Очистка и хранение</summary><p class="small muted"
          >При свободном месте меньше 1 ГБ запускается очистка старых копий; сбор продолжает работать. Запись
          останавливается только при критическом остатке 16 МБ. Redis: до 128 МБ, без записи на диск; локальный кэш: до
          8 МБ на профиль.</p
        ><p class="small muted"
          >Локальные копии очищаются автоматически: сохраняются семь последних точек восстановления и выбранные
          дневные/недельные копии. Дополнительные копии ограничены бюджетом 2 ГБ; семь последних имеют приоритет.</p
        ></details
      ></div
    ></section
  >{/if}
{#if canManageBackups}<section class="panel"
    ><header><h2>Резервные копии</h2></header><div class="settings-body"
      ><button class="outline" disabled={busy} onclick={backup}>Создать резервную копию</button>
      {#if status.backup}<p class="small muted">Резервная копия общая для обоих профилей.</p><BackupFiles
          status={status.backup}
        />{/if}</div
    ></section
  >
{/if}

<style>
  .appearance,
  .twitch-settings {
    border: 0;
    margin: 16px 0;
    padding: 0;
    min-width: 0;
  }
  .twitch-settings legend {
    font-weight: 600;
    margin-bottom: 6px;
  }
  .settings-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
    gap: 16px;
    margin: 16px 0;
  }
  label {
    display: grid;
    gap: 6px;
    align-content: start;
  }
  input,
  select {
    width: 100%;
    min-width: 0;
  }
  .appearance legend {
    font-weight: 600;
  }
  .appearance {
    border-block: 1px solid var(--border);
    padding-block: 6px;
    gap: 4px;
  }
  .bot-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .settings-body .check {
    min-height: 44px;
    margin: 0;
    flex: 1;
    font-size: 14px;
  }
  .settings-body .check input {
    height: 19px;
    width: 19px;
  }
  @media (max-width: 720px) {
    .settings-body > .settings-fields {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .settings-body .settings-fields:not(.appearance) > label {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 45%);
      align-items: center;
      gap: 8px;
      font-size: 14px;
    }
    .settings-body .settings-fields > label :is(input:not([type='checkbox']), select) {
      height: 44px;
      padding-inline: 8px;
    }
    .settings-body .settings-fields.appearance {
      gap: 0;
    }
    .settings-body .primary {
      width: 100%;
      min-height: 46px;
    }
    .settings-body .settings-fields.twitch-settings {
      margin-bottom: 16px;
    }
  }
</style>
