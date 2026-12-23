<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { getServerRevision, money } from './api';
  import { cachedOverview, loadOverview, type OverviewTotals } from './analytics-cache';
  import { readViewed } from './viewed-data';
  import { num } from './format';
  import { ConnectionError } from './request';
  import { formatDuration, formatHours } from './duration';
  let {
    connect,
    checkVersion,
    profile,
    timezone = 'Europe/Moscow',
  }: { connect: () => void; checkVersion: () => Promise<void>; profile: string; timezone?: string } = $props();
  let data = $state<OverviewTotals | null>(untrack(() => cachedOverview(profile) ?? null)),
    error = $state<Error | null>(null),
    savedAt = $state<number | null>(null);
  let retry: () => void;
  // A stored preview can arrive after a failed network read. When it does,
  // transient connectivity no longer blocks the viewer; real API errors remain visible.
  const showError = $derived(error !== null && (!(error instanceof ConnectionError) || data === null));
  const recordDate = (at: number) => new Date(at).toLocaleDateString('ru-RU', { timeZone: timezone });
  onMount(() => {
    let alive = true,
      sequence = 0;
    const refresh = async (force = false) => {
      const current = ++sequence;
      try {
        const value = await loadOverview(profile, force);
        if (alive && current === sequence) {
          data = value;
          savedAt = null;
          error = null;
        }
      } catch (e) {
        if (alive && current === sequence && (data === null || !(e instanceof ConnectionError))) error = e as Error;
      }
    };
    const update = () => void refresh(true);
    retry = update;
    void readViewed<OverviewTotals>(profile, 'overview').then((entry) => {
      if (alive && data === null && entry && typeof entry.value?.streams === 'number' && entry.value.totals) {
        data = entry.value;
        savedAt = entry.savedAt;
      }
    });
    window.addEventListener('sp:data-refresh', update);
    // Show saved totals immediately. Key the first network read by the checked
    // version, even if the request for /changes is still in flight on mount.
    if (getServerRevision(profile, 'overview')) void refresh();
    else {
      const readIfNeeded = () => {
        if (alive && !sequence) void refresh();
      };
      void checkVersion().then(readIfNeeded, readIfNeeded);
    }
    return () => {
      alive = false;
      window.removeEventListener('sp:data-refresh', update);
    };
  });
</script>

{#if showError}
  <p class="notice error" role="alert"
    >{error instanceof ConnectionError ? 'Не удалось загрузить итоги канала.' : error?.message}</p
  >
  <button class="outline small" onclick={() => retry()}>Повторить загрузку итогов</button>
{/if}
{#if savedAt !== null}
  <p class="small muted" role="status"
    >Сохранено в {new Date(savedAt).toLocaleString('ru-RU', { timeZone: timezone })}</p
  >
{/if}
{#if data}
  <section class="metrics channel-metrics" aria-label="Статистика канала за всю историю">
    <div class="metric total-streams"><div><span>Стримы</span><strong>{data.streams}</strong></div></div>
    <div class="metric total-duration"
      ><div
        ><span>Время эфиров</span><strong
          >{#each formatDuration(data.durationMinutes).split(/ (?=\d)/) as part, i}{i ? ' ' : ''}<span
              class="duration-part">{part}</span
            >{/each}</strong
        ><small>({formatHours(data.durationMinutes)})</small></div
      ></div
    >
    <div class="metric total-attendees"><div><span>Участники чата</span><strong>{data.attendees}</strong></div></div>
    <div class="metric total-messages"
      ><div><span>Сообщения</span><strong>{data.messages.toLocaleString('ru-RU')}</strong></div></div
    >
    <div class="donation-summary">
      <div class="metric"><div><span>Донаты</span><strong>{data.donations}</strong></div></div>
      <div class="metric"
        ><div
          ><span>Сумма донатов · RUB</span>{#each Object.entries(data.totals) as [currency, amount]}<strong
              >{money(amount, currency)}</strong
            >{:else}<strong>—</strong>{/each}</div
        ></div
      >
    </div>
  </section>
  {#if data.pendingExchangeDonations}<p class="small muted" role="status"
      >Донаты без пересчёта: {data.pendingExchangeDonations}. Ожидается курс ЦБ или уточнение даты; пока они не включены
      в рублёвую сумму.</p
    >{/if}
  <h2 class="records-heading">Рекорды</h2>
  <section class="metrics channel-records" aria-label="Рекорды канала">
    {#each [['online', 'Средний онлайн'], ['messages', 'Сообщения'], ['peakOnline', 'Пик зрителей'], ['peakChat', 'Пик участников чата']] as [key, label]}{@const record =
        data.records?.[key as 'online' | 'messages' | 'peakOnline' | 'peakChat']}
      <div class="metric"
        ><div
          ><span>{label}</span><strong>{record ? num(record.value) : '—'}</strong><small
            >{record ? recordDate(record.at) : 'Нет данных'}</small
          ></div
        ></div
      >
    {/each}
    <div class="metric"
      ><div
        ><span>Максимальный донат · RUB</span><strong
          >{data.maximumDonation ? money(data.maximumDonation.amount, 'RUB') : '—'}</strong
        ><small
          >{#if data.maximumDonation}{data.maximumDonation.name ?? 'Аноним'} · {data.maximumDonation.at === null
              ? 'Дата неизвестна'
              : recordDate(data.maximumDonation.at)}{:else}Нет данных{/if}</small
        ></div
      ></div
    >
  </section>
  {#if !data.streams}<section class="panel"
      ><div class="empty-small"
        ><p>Стримы появятся автоматически после подключения площадок.</p><button class="primary" onclick={connect}
          >Открыть интеграции</button
        ></div
      ></section
    >{/if}
{:else if !showError}<p class="muted" role="status">Загружаем итоги…</p>{/if}

<style>
  .duration-part {
    font-size: inherit;
    color: inherit;
    line-height: inherit;
    white-space: nowrap;
  }
  .channel-records {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .channel-records small {
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .channel-records strong {
    overflow-wrap: anywhere;
  }

  .channel-metrics {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    margin: 12px 0 24px;
  }
  @media (max-width: 720px) {
    .channel-metrics {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 7px;
      margin: 8px 0 16px;
    }
    .channel-metrics .metric,
    .channel-records .metric {
      padding: 9px 10px;
    }
    .channel-metrics .metric strong,
    .channel-records .metric strong {
      font-size: 19px;
    }
    .total-duration {
      grid-column: 1 / -1;
      grid-row: 2;
    }
    .total-duration > div {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      column-gap: 8px;
    }
    .total-duration > div > span {
      flex-basis: 100%;
    }
    .total-duration small {
      white-space: nowrap;
    }
    .donation-summary {
      grid-column: 1 / -1;
      grid-row: 3;
    }
    .channel-records {
      gap: 7px;
    }
    .channel-records > .metric:last-child > div {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 4px 8px;
    }
    .channel-records > .metric:last-child span {
      grid-column: 1 / -1;
    }
    .channel-records > .metric:last-child strong {
      grid-column: 1;
    }
    .channel-records > .metric:last-child small {
      grid-column: 2;
      grid-row: 2;
      text-align: right;
    }
  }
  .channel-metrics .metric,
  .channel-records .metric {
    min-height: 0;
    padding: 14px 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .channel-metrics .metric > div,
  .channel-records .metric > div {
    gap: 5px;
  }
  .channel-metrics .metric span,
  .channel-records .metric span {
    font-size: 13px;
    line-height: 1.4;
  }
  .channel-metrics .metric strong,
  .channel-records .metric strong {
    font-size: 25px;
    line-height: 1.2;
    letter-spacing: -0.4px;
  }
  .channel-metrics .metric small,
  .channel-records .metric small {
    font-size: 12px;
    line-height: 1.4;
  }
  .channel-metrics .metric strong .duration-part {
    font-size: inherit;
    color: inherit;
    line-height: inherit;
  }
  .total-streams {
    grid-column: 1;
    grid-row: 1;
  }
  .total-attendees {
    grid-column: 2;
    grid-row: 1;
  }
  .total-messages {
    grid-column: 3;
    grid-row: 1;
  }
  .total-duration {
    grid-column: 1/-1;
    grid-row: 2;
  }
  .donation-summary {
    grid-column: 1/-1;
    display: grid;
    grid-template-columns: minmax(90px, 1fr) minmax(0, 2fr);
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    padding: 14px 0;
  }
  .donation-summary .metric {
    border: 0;
    border-radius: 0;
    padding: 0 16px;
    background: none;
  }
  .donation-summary .metric + .metric {
    border-left: 1px solid var(--border);
  }
  .channel-records {
    gap: 10px;
    margin: 0;
  }
  .channel-records > .metric:last-child {
    grid-column: 1/-1;
  }
  .records-heading {
    margin: 0 0 12px;
    font-size: 18px;
  }
  @media (min-width: 1000px) {
    .channel-metrics {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .total-streams {
      grid-column: 1;
      grid-row: 1;
    }
    .total-attendees {
      grid-column: 2;
      grid-row: 1;
    }
    .total-messages {
      grid-column: 3;
      grid-row: 1;
    }
    .total-duration {
      grid-column: 1;
      grid-row: 2;
    }
    .donation-summary {
      grid-column: 2/4;
      grid-row: 2;
    }
    .channel-records {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    .channel-records > .metric:last-child {
      grid-column: 1/-1;
    }
    .channel-records > .metric:last-child > div {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr);
      align-items: center;
      gap: 16px;
    }
    .channel-records > .metric:last-child small {
      text-align: right;
    }
  }
  @media (max-width: 400px) {
    .channel-metrics .metric,
    .channel-records .metric {
      padding: 9px;
    }
    .channel-metrics .metric span,
    .channel-records .metric span {
      font-size: 12px;
    }
    .channel-metrics .metric strong,
    .channel-records .metric strong {
      font-size: 22px;
    }
    .donation-summary .metric {
      padding: 0 12px;
    }
  }
  @media (max-width: 350px) {
    .channel-metrics > .metric:not(.total-duration) > div > span {
      min-height: 2.8em;
    }
  }
</style>
