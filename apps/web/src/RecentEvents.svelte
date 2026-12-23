<script lang="ts">
  import { onMount } from 'svelte';
  import AudioDonation from './AudioDonation.svelte';
  import { isAudioDonation } from './labels';
  import { readWithPreview, date, donationMoney, sameResponse } from './api';
  import { getProfile } from './api';
  import { routeUrl } from './route';
  import { isRecentEvent, purgeExpiredViewedEvents } from './viewed-data';
  let {
    sessionId = '',
    personId = '',
    messagesOnly = false,
    onPerson,
  }: { sessionId?: string; personId?: string; messagesOnly?: boolean; onPerson: (id: string) => void } = $props();
  type Row = {
    youtubeSecondary?: boolean;
    is_bot?: boolean | number;
    is_human?: boolean;
    is_donor?: boolean;
    id: string;
    source: string;
    type: string;
    actor_name: string | null;
    person_id: string | null;
    person_name?: string | null;
    at_ms: number;
    payload: Record<string, unknown>;
  };
  let rows = $state.raw<Row[]>([]),
    offset = $state(0),
    busy = $state(false),
    error = $state(''),
    refresh = $state(0);
  let loaded = $state(false),
    requestedScope = '';
  onMount(() => {
    const update = () => refresh++;
    window.addEventListener('sp:clock-refresh', update);
    const expire = () => {
      if (rows.some((row) => !isRecentEvent(row))) {
        rows = rows.filter((row) => isRecentEvent(row));
        void purgeExpiredViewedEvents();
      }
    };
    const timer = setInterval(expire, 1000);
    document.addEventListener('visibilitychange', expire);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', expire);
      window.removeEventListener('sp:clock-refresh', update);
    };
  });
  const limit = 50;
  const clock = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const calendar = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const sourceName = (source: string) =>
    source === 'twitch' ? 'Twitch' : source === 'youtube' ? 'YouTube' : 'DonationAlerts';
  const labels: Record<string, string> = {
    'chat.message': 'Сообщение',
    textMessageEvent: 'Сообщение',
    superChatEvent: 'Super Chat',
    superStickerEvent: 'Стикер',
    donation: 'Донат',
    'channel.follow': 'Подписка',
    'chat.message_delete': 'Удаление сообщения',
    'chat.clear': 'Очистка чата',
    'chat.clear_user_messages': 'Очистка сообщений пользователя',
  };
  const archiveKey = $derived(JSON.stringify([getProfile(), sessionId, personId, messagesOnly]));
  $effect(() => {
    const saved = history.state?.archiveCursor;
    offset =
      saved?.key === archiveKey && Number.isSafeInteger(saved.offset) && saved.offset >= 0 && saved.offset % limit === 0
        ? saved.offset
        : 0;
  });
  function changePage(next: number) {
    history.replaceState({ ...history.state, archiveCursor: { key: archiveKey, offset: next } }, '');
    offset = next;
  }
  $effect(() => {
    const q = new URLSearchParams({
      offset: String(offset),
      limit: String(limit + 1),
      ...(sessionId ? { session: sessionId } : {}),
      ...(personId ? { person: personId } : {}),
      ...(messagesOnly ? { messages: '1' } : {}),
    });
    void refresh;
    const scope = q.toString();
    if (requestedScope !== scope) {
      requestedScope = scope;
      rows = [];
      loaded = false;
    }
    const controller = new AbortController();
    busy = true;
    error = '';
    void readWithPreview<Row[]>(
      `events/recent?${q}`,
      (result) => {
        if (!controller.signal.aborted) {
          rows = result;
          loaded = true;
        }
      },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          const recent = result.every((row) => isRecentEvent(row))
            ? result
            : result.filter((row) => isRecentEvent(row));
          // Older rows may expire between visits. A missing tail page isn't an empty archive.
          if (offset > 0 && recent.length === 0) {
            changePage(0);
            return;
          }
          if (!sameResponse(rows, recent)) rows = recent;
          loaded = true;
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) error = e.message;
      })
      .finally(() => {
        if (!controller.signal.aborted) busy = false;
      });
    return () => controller.abort();
  });
</script>

<div class="recent-events" aria-busy={busy}>
  <p class="small muted">7 дней · МСК · новые сверху</p>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if busy && !loaded}<p role="status">Загружаем…</p>{:else}
    {#each rows.slice(0, limit) as row, index (row.id)}
      {#if index === 0 || calendar.format(row.at_ms) !== calendar.format(rows[index - 1]!.at_ms)}<h3 class="event-day"
          >{calendar.format(row.at_ms)}</h3
        >{/if}
      <article class:bot-person={row.is_bot} class:human-person={row.is_human}
        ><time datetime={new Date(row.at_ms).toISOString()} title={date(row.at_ms)}>{clock.format(row.at_ms)}</time
        >{' '}{#if row.person_id}<a
            class="event-author"
            class:twitch={row.source === 'twitch'}
            class:youtube={row.source === 'youtube'}
            class:youtube-secondary={row.youtubeSecondary}
            title={`${row.actor_name ?? 'Без автора'} · ${sourceName(row.source)}`}
            aria-label={`${row.actor_name ?? 'Без автора'} · ${sourceName(row.source)}`}
            href={routeUrl({ view: 'people', session: '', person: row.person_id, profile: getProfile() })}
            onclick={(event) => {
              if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                onPerson(row.person_id!);
              }
            }}>{row.person_name ?? row.actor_name ?? 'Без автора'}:</a
          >{:else}<strong
            class="event-author"
            class:twitch={row.source === 'twitch'}
            class:youtube={row.source === 'youtube'}
            class:youtube-secondary={row.youtubeSecondary}
            title={`${row.actor_name ?? 'Без автора'} · ${sourceName(row.source)}`}
            aria-label={`${row.actor_name ?? 'Без автора'} · ${sourceName(row.source)}`}
            >{row.person_name ?? row.actor_name ?? 'Без автора'}:</strong
          >{/if}{' '}<span class="event-text"
          >{#if row.source === 'twitch' && row.type === 'chat.message' && row.payload.redacted}{typeof row.payload
              .text === 'string' && row.payload.text
              ? row.payload.text
              : 'Исходный текст недоступен.'}{:else if row.payload.redacted}Сообщение удалено модерацией.{:else if typeof row.payload.text === 'string' && row.payload.text}{#if isAudioDonation(row.payload)}<AudioDonation
                text={row.payload.text}
              />{:else}{row.payload.text}{/if}{:else}{labels[row.type] ?? 'Событие'}{/if}</span
        >
        {#if typeof row.payload.amountMinor === 'string' && /^-?\d+$/.test(row.payload.amountMinor) && typeof row.payload.currency === 'string'}{' '}<strong
            class="event-amount"
            >{donationMoney({
              amountMinor: row.payload.amountMinor,
              currency: row.payload.currency,
              rubAmountMinor: typeof row.payload.rubAmountMinor === 'string' ? row.payload.rubAmountMinor : null,
              exchangeRateDate: typeof row.payload.exchangeRateDate === 'string' ? row.payload.exchangeRateDate : null,
            })}</strong
          >{/if}
      </article>
    {:else}{#if loaded}<p class="muted"
          >{messagesOnly
            ? 'Нет сохранённых сообщений за последние 7 дней.'
            : 'Нет сохранённых событий этого стрима за последние 7 дней.'}</p
        >{/if}{/each}
  {/if}
  <div class="actions"
    ><button
      class="outline small"
      disabled={busy || offset === 0}
      onclick={() => changePage(Math.max(0, offset - limit))}>Предыдущие</button
    ><span class="small">Страница {offset / limit + 1}</span><button
      class="outline small"
      disabled={busy || rows.length <= limit}
      onclick={() => changePage(offset + limit)}>Следующие</button
    ><button class="outline small" disabled={busy} onclick={() => refresh++}>Обновить</button></div
  >
</div>

<style>
  a.event-author {
    text-decoration: none;
  }
  a.event-author:hover {
    text-decoration: underline;
  }
  a.event-author:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .recent-events {
    min-width: 0;
  }
  .recent-events > p {
    margin: 0 0 8px;
  }
  .event-day {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    margin: 12px 0 4px;
  }
  article {
    padding: 5px 0;
    border-bottom: 1px solid var(--border);
    font-size: 13px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  time {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    margin-right: 4px;
  }
  .event-author {
    display: inline-block;
    max-width: min(40%, 24ch);
    vertical-align: bottom;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    font-weight: 600;
  }
  .twitch {
    color: var(--twitch, #a970ff);
  }
  .youtube {
    color: var(--youtube, #ff5959);
  }
  .event-text {
    white-space: pre-wrap;
  }
  .event-amount {
    white-space: nowrap;
  }
  .actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 12px;
  }
</style>
