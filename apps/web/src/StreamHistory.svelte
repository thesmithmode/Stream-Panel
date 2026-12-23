<script lang="ts">
  import type { Session } from './api';
  import { money, num } from './format';
  import { formatDuration } from './duration';
  import { sessionGroup } from './session-group';
  import { compactStreamRange as streamRange } from './stream-time';
  import Help from './Help.svelte';
  import ActionMenu from './ActionMenu.svelte';
  import { routeUrl, type HistoryMode } from './route';
  import type { CalendarDay } from '../../../packages/core/src/stream-calendar';
  import StreamCalendar from './StreamCalendar.svelte';
  import { getProfile } from './api';
  let {
    sessions,
    selected = $bindable([]),
    busy = false,
    page,
    hasMore,
    mode,
    calendarDay,
    calendarDays,
    pending,
    failed,
    onmode,
    onday,
    onmonth,
    onretry,
    onpage,
    onopen,
    onmerge,
    oncompare,
    onunmerge,
    ondelete,
    validUrl,
  }: {
    sessions: Session[];
    selected?: Pick<Session, 'id' | 'kind' | 'ended_at_ms'>[];
    busy?: boolean;
    page: number;
    hasMore: boolean;
    mode: HistoryMode;
    calendarDay: string;
    calendarDays: CalendarDay[] | null;
    pending: boolean;
    failed: boolean;
    onmode: (mode: HistoryMode) => void;
    onday: (day: string) => void;
    onmonth: (month: string) => void;
    onretry: () => void;
    onpage: (page: number) => void;
    onopen: (id: string) => void;
    onmerge: () => Promise<void>;
    oncompare: () => void;
    onunmerge: (id: string) => void;
    ondelete: (id: string) => void;
    validUrl: (entry: { platform: string; url: string }) => boolean;
  } = $props();
  const modes = [
    ['list', 'Список'],
    ['tiles', 'Плитки'],
    ['calendar', 'Календарь'],
  ] as const;
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit' });
  const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
  const fullDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' });
  type StreamLink = NonNullable<Session['confirmedUrls']>[number];
  function linkLabel(links: StreamLink[], index: number) {
    const platform = links[index]!.platform;
    const name = platform === 'twitch' ? 'Twitch' : 'YouTube';
    if (links.filter((link) => link.platform === platform).length < 2) return name;
    return name + ' · часть ' + links.slice(0, index + 1).filter((link) => link.platform === platform).length;
  }
  const metrics = ['Длительность', 'Средние зрители', 'Пик зрителей', 'Донаты', 'Сообщения'];
  let selecting = $state(false);
  const active = $derived(selected.some((s) => s.ended_at_ms === null));
  const choosing = $derived(selecting || selected.length > 0);
  function toggle({ id, kind, ended_at_ms }: Session, checked: boolean) {
    selecting = true;
    selected = checked ? [...selected, { id, kind, ended_at_ms }] : selected.filter((s) => s.id !== id);
  }
  const lastPair = $derived(
    sessions
      .filter((s) => s.ended_at_ms !== null)
      .slice(0, 2)
      .reverse(),
  );
  function selection() {
    selecting = !choosing;
    if (!selecting) selected = [];
  }
</script>

<section class="stream-history" aria-label="История стримов">
  <div class="history-toolbar"
    >{#if mode !== 'calendar' && page === 0 && lastPair.length === 2 && !choosing}
      <button
        class="text-button compare-latest"
        disabled={busy || pending}
        onclick={() => {
          selected = lastPair.map(({ id, kind, ended_at_ms }) => ({ id, kind, ended_at_ms }));
          oncompare();
        }}>Сравнить два последних</button
      >
    {:else}<span>История эфиров</span>{/if}<button class="text-button" aria-pressed={choosing} onclick={selection}
      >{choosing ? 'Отмена' : 'Выбрать'}</button
    ></div
  >
  <div class="history-modes" role="group" aria-label="Вид истории эфиров">
    {#each modes as [value, label] (value)}
      <button type="button" aria-pressed={mode === value} onclick={() => onmode(value)}>{label}</button>
    {/each}
  </div>
  {#if mode === 'calendar'}
    <StreamCalendar day={calendarDay} counts={calendarDays} {failed} {onday} {onmonth} {onopen} />
    {#if calendarDays?.length || sessions.length}<h2 class="history-date"
        >Эфиры за {fullDate.format(Date.parse(calendarDay + 'T00:00:00Z'))}</h2
      >{/if}
  {/if}
  {#if choosing}<div class="selection-toolbar">
      <div class="picked">
        <div aria-live="polite">
          <strong>Выбрано: {selected.length}</strong>
          <small
            >{active
              ? 'Для сравнения завершите эфир или снимите отметку'
              : selected.length > 4
                ? 'Для сравнения оставьте до 4 эфиров'
                : selected.length < 2
                  ? 'Отметьте от 2 до 4 эфиров'
                  : 'Первый выбранный эфир будет базовым'}</small
          >
        </div>
        <Help
          id="compare-help"
          label="О сравнении и объединении эфиров"
          text="Сравнить можно от 2 до 4 завершённых эфиров. Базовый эфир можно сменить в таблице. Объединить можно до 100 частей за 31 день. Активным может быть только последний эфир. Объединение можно отменить, перерывы сохраняются."
        />
      </div>
      <button
        class="primary"
        disabled={busy || selected.length < 2 || selected.length > 4 || active}
        onclick={oncompare}>Сравнить</button
      >
      <button
        class="outline"
        aria-label="Объединить выбранные"
        disabled={busy || selected.length < 2 || selected.some((s) => s.kind !== 'platform')}
        onclick={async () => {
          await onmerge();
          if (!selected.length) selecting = false;
        }}>Объединить</button
      >
    </div>
  {/if}
  {#if failed}
    <div class="history-error">
      <span role="alert">Не удалось загрузить историю эфиров.</span>
      <button class="text-button" onclick={onretry} disabled={busy}>Повторить</button>
    </div>
  {/if}
  {#if pending && (mode !== 'calendar' || calendarDays)}<p class="empty-small" role="status">Загружаем эфиры…</p>{/if}
  {#if mode === 'list' && sessions.length}
    <div class="history-columns stream-line" aria-hidden="true">
      <span>Начало · МСК</span><span>Стрим</span><span class="wide">Площадки</span>
      {#each metrics as metric, index (metric)}<span class:wide={index > 0}>{metric}</span>{/each}
    </div>
  {/if}
  {#each sessions as session, index (session.id)}
    {@const confirmed = (session.confirmedUrls ?? []).filter(validUrl)}
    {@const recordings =
      mode === 'calendar' && session.ended_at_ms !== null
        ? confirmed.filter(
            (entry) => entry.platform === 'youtube' || /^\/videos\/\d+\/?$/.test(new URL(entry.url).pathname),
          )
        : []}
    {@const durationMs = session.durationMs ?? (session.ended_at_ms ?? Date.now()) - session.started_at_ms}
    {@const platforms =
      session.platforms?.map((p) => (p === 'twitch' ? 'Twitch' : 'YouTube')).join(' · ') || 'Источник неизвестен'}
    {@const mean = session.viewerKnownMean ?? session.viewerMean}
    {@const average = mean == null ? '—' : num(mean)}
    {@const maximum = session.viewerKnownPeak ?? session.viewerPeak}
    {@const peak = maximum == null ? '—' : num(maximum, 0)}
    {@const donations =
      Object.entries(session.donationTotals ?? {})
        .map(([c, a]) => money(a, c))
        .join(' · ') || '—'}
    {#if mode !== 'calendar' && (index === 0 || sessionGroup(session.started_at_ms) !== sessionGroup(sessions[index - 1]!.started_at_ms))}<h2
        class="history-date">{sessionGroup(session.started_at_ms)}</h2
      >{/if}
    <article
      class:stream-card={mode !== 'list'}
      class:picked-stream={choosing && selected.some((item) => item.id === session.id)}
      class:history-row={mode === 'list'}
      class:short-stream={session.ended_at_ms !== null && durationMs < 15 * 60_000}
      data-session-id={session.id}
    >
      <a
        class:stream-open={mode !== 'list'}
        class:stream-line={mode === 'list'}
        aria-label={`Открыть ${session.primaryTitle || 'стрим'}${mode === 'list' && session.ended_at_ms === null ? ', в эфире' : ''}`}
        href={routeUrl({ view: 'stream', session: session.id, person: '', profile: getProfile() })}
        onclick={(e) => {
          if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            onopen(session.id);
          }
        }}
      >
        {#if mode === 'list'}
          <time datetime={new Date(session.started_at_ms).toISOString()}
            >{date.format(session.started_at_ms)} {clock.format(session.started_at_ms)}</time
          >
          <span class="stream-line-title" title={session.primaryTitle || 'Без названия'}>
            {#if session.ended_at_ms === null}<span class="live-dot" role="img" aria-label="В эфире"></span>{/if}
            <strong>{session.primaryTitle || 'Без названия'}</strong>
          </span>
          <span class="wide" title={platforms}>{platforms}</span>
          <span class="line-duration" aria-label={'Длительность: ' + formatDuration(durationMs / 60000)}
            >{formatDuration(durationMs / 60000)}</span
          >
          <span class="wide" aria-label={'Средние зрители: ' + average}>{average}</span>
          <span class="wide" aria-label={'Пик зрителей: ' + peak}>{peak}</span>
          <span class="wide" aria-label={'Донаты: ' + donations} title={donations}>{donations}</span>
          <span class="wide" aria-label={'Сообщения: ' + (session.messageCount ?? 0)}>{session.messageCount ?? 0}</span>
        {:else}
          <div class="stream-card-heading">
            <div
              ><span class="stream-period">{streamRange(session.started_at_ms, session.ended_at_ms)}</span><h3
                >{session.primaryTitle || 'Без названия'}</h3
              ><span class="stream-platforms"
                >{platforms}{#if session.ended_at_ms === null}<span class="live-label">В эфире</span
                  >{/if}{#if (session.memberIds?.length ?? 0) > 1}<span>
                    · {session.memberIds!.length} части</span
                  >{/if}</span
              ></div
            >
          </div>
          {#if mode === 'tiles'}
            <dl class="stream-card-metrics">
              {#each [formatDuration(durationMs / 60000), average, peak, donations, session.messageCount ?? 0] as value, i (i)}
                <div><dt>{metrics[i]}</dt><dd>{value}</dd></div>
              {/each}
            </dl>
          {/if}
        {/if}</a
      >
      {#if recordings.length}
        <div class="calendar-recordings">
          {#each recordings as entry, i}
            <a href={entry.url} target="_blank" rel="noopener noreferrer">Запись · {linkLabel(recordings, i)}</a>
          {/each}
        </div>
      {/if}
      {#if choosing && (session.kind === 'platform' || session.ended_at_ms !== null)}<label class="stream-selection"
          ><input
            type="checkbox"
            aria-label="Выбрать стрим"
            checked={selected.some((s) => s.id === session.id)}
            disabled={busy}
            onchange={(event) => toggle(session, event.currentTarget.checked)}
          />{#if mode !== 'list'}Выбрать{/if}</label
        >{/if}
      <ActionMenu variant="stream-actions" label={`Действия: ${session.primaryTitle || 'стрим'}`} title="Детали эфира"
        >{#snippet children(close)}
          {#if session.viewerPartial}<span class="small muted">Неполные данные площадок: сумма известных зрителей.</span
            >{/if}<span class="small muted">Донатов: {session.donationCount ?? 0}</span>
          {#each confirmed as entry, index}
            <a href={entry.url} target="_blank" rel="noopener noreferrer">{linkLabel(confirmed, index)}</a>
          {/each}
          {#each session.breaks ?? [] as pause}<span class="small">Перерыв: {streamRange(pause.from, pause.to)}</span
            >{/each}
          {#if (session.memberIds?.length ?? 0) > 1}<button
              disabled={busy}
              onclick={() => {
                close();
                onunmerge(session.id);
              }}>Разъединить</button
            >{/if}
          {#if session.kind === 'manual' || session.ended_at_ms !== null}<button
              class="danger"
              disabled={busy}
              onclick={() => {
                close();
                ondelete(session.id);
              }}>Удалить</button
            >{/if}
        {/snippet}</ActionMenu
      >
    </article>
  {:else}
    {#if !pending && !failed && (mode !== 'calendar' || calendarDays?.length)}<div class="empty-small"
        >{mode === 'calendar' ? 'В этот день стримов не было' : 'Стримов пока нет'}</div
      >{/if}
  {/each}
  {#if !pending && !failed && (page > 0 || hasMore)}<div class="history-pages"
      ><button class="outline" disabled={busy || page === 0} onclick={() => onpage(page - 1)}>Предыдущие</button><span
        >Страница {page + 1}</span
      ><button class="outline" disabled={busy || !hasMore} onclick={() => onpage(page + 1)}>Следующие</button></div
    >{/if}
</section>

<style>
  .calendar-recordings {
    display: flex;
    flex-wrap: wrap;
    gap: 0 12px;
  }
  .calendar-recordings a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    font-size: 14px;
  }
  .stream-card:not(:has(details[open])) {
    content-visibility: auto;
    contain-intrinsic-block-size: auto 166px;
  }
  .history-toolbar button {
    min-height: 44px;
  }
  .history-toolbar .compare-latest {
    font-size: 14px;
    font-weight: 600;
  }
  .stream-card .stream-selection {
    min-height: 44px;
    margin: 0;
  }
  .stream-selection input {
    height: 19px;
    width: 19px;
  }
  .selection-toolbar {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 12px;
    padding: 12px 14px;
    gap: 12px;
  }
  .picked {
    flex: 1;
    min-width: 190px;
  }
  .picked small {
    display: block;
    color: var(--muted);
    margin-top: 3px;
  }
  .picked {
    justify-content: space-between;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .picked-stream {
    box-shadow: inset 0 0 0 1px var(--accent);
    background: #201d2d;
    border-radius: 12px;
  }
  @media (max-width: 850px) {
    .selection-toolbar {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      padding: 10px;
    }
    .picked {
      grid-column: 1/-1;
    }
    .selection-toolbar > button {
      padding-inline: 5px;
      min-height: 44px;
      font-size: 14px;
      min-width: 0;
    }
  }

  .history-modes {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 3px;
    margin-bottom: 12px;
    max-width: 420px;
  }
  .history-modes button {
    min-height: 44px;
    padding: 0 4px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    font-size: 14px;
  }
  .history-modes button[aria-pressed='true'] {
    background: color-mix(in srgb, var(--accent) 19%, var(--surface));
    color: var(--text);
  }
  .history-error {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .history-row {
    display: flex;
    align-items: center;
    min-width: 0;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    margin-bottom: 3px;
  }
  .history-row.short-stream {
    background: color-mix(in srgb, #f55c65 15%, var(--surface));
  }
  .stream-line {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr) fit-content(74px);
    gap: 6px;
    align-items: center;
    flex: 1;
    min-width: 0;
    min-height: 44px;
    padding-left: 8px;
    text-decoration: none;
    color: inherit;
    font-size: 13px;
    white-space: nowrap;
  }
  .stream-line > *,
  .stream-line-title strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stream-line:focus-visible {
    outline-offset: -2px;
  }
  .stream-line-title {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  time,
  .history-columns {
    color: var(--muted);
  }
  .history-row .stream-selection {
    margin: 0;
    min-width: 44px;
    min-height: 44px;
    justify-content: center;
  }
  .live-dot {
    flex: 0 0 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--teal);
  }
  .line-duration {
    text-align: right;
  }
  .history-columns,
  .wide {
    display: none;
  }
  @media (min-width: 1050px) {
    .stream-line {
      grid-template-columns: 90px minmax(0, 2.5fr) minmax(0, 1.3fr) repeat(5, minmax(0, 1fr));
      gap: 10px;
    }
    .wide {
      display: block;
    }
    .history-columns {
      display: grid;
      margin-right: 45px;
      min-height: 32px;
    }
    .line-duration {
      text-align: left;
    }
  }
  @media (max-width: 720px) {
    .stream-history .history-toolbar {
      margin: 2px 0;
    }
    .history-toolbar {
      gap: 8px;
    }
    .history-toolbar .text-button {
      font-size: clamp(13px, 3.55vw, 15px);
    }
    .history-pages {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .history-pages span {
      grid-column: 1/-1;
      grid-row: 1;
      text-align: center;
    }
    .history-pages button {
      min-height: 44px;
      padding-inline: 4px;
    }
    .selection-toolbar {
      position: sticky;
      top: 0;
      z-index: 4;
    }
    .stream-card .stream-card-metrics {
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 8px 5px;
    }
    .stream-card .stream-card-metrics > div {
      grid-column: span 2;
    }
    .stream-card .stream-card-metrics > div:nth-child(3) {
      border-top: 0;
      padding: 0;
    }
    .stream-card .stream-card-metrics > div:nth-child(n + 4) {
      grid-column: span 3;
    }
    .stream-card .stream-card-metrics dt {
      font-size: clamp(11px, 3.1vw, 13px);
    }
    .stream-card .stream-card-metrics dd {
      font-size: clamp(14px, 4vw, 16px);
    }
    .stream-card .stream-card-metrics > div:nth-child(-n + 3) {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .stream-card .stream-card-metrics > div:nth-child(4) dd {
      color: var(--teal);
    }
  }
  @media (max-height: 520px) {
    .selection-toolbar {
      position: static;
    }
  }
</style>
