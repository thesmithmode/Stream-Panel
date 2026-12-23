<script lang="ts">
  import { untrack } from 'svelte';
  import { timeAudience, clockLabel, type TimePerson, type Window, type TimeAudienceSummary } from './time-audience';
  import { platformClass } from './period';
  import Help from './Help.svelte';
  import { ClockVisitors, type ClockVisitorLoader, type VisitorPage } from './clock-visitors';
  let {
    scope,
    revision,
    windows,
    people,
    timezone = 'Europe/Moscow',
    onPerson,
    summary = [],
    deferredSummary = false,
    summaryState = 'ready',
    loadVisitors,
    day = 'all',
    resolution = 60,
    selected = null,
  }: {
    revision?: string | undefined;
    scope?: string | undefined;
    windows: Window[];
    people: TimePerson[];
    timezone?: string;
    summary?: TimeAudienceSummary[];
    deferredSummary?: boolean;
    summaryState?: 'loading' | 'error' | 'ready';
    loadVisitors?: ClockVisitorLoader | undefined;
    onPerson: (id: string) => void;
    day?: string;
    resolution?: number;
    selected?: number | null;
  } = $props();
  const chosen = $derived.by(() => {
    if (selected === null) return undefined;
    if (deferredSummary || summary.length)
      return summary.find((b) => b.day === day && b.resolution === resolution && b.minute === selected);
    const b = timeAudience(windows, people, timezone, resolution, day, Math.floor(selected / 60)).find(
      (b) => b.minute === selected,
    );
    return b && b.streams.size
      ? {
          ...b,
          streams: b.streams.size,
          people: [...b.people].map(([id, sessions]) => ({ id, visits: sessions.size })),
          peopleDeferred: false,
        }
      : undefined;
  });
  let cache = $state<ClockVisitors | null>(null),
    cacheEpoch = $state(0);
  $effect(() => {
    void cacheEpoch;
    void summary;
    void people;
    void scope;
    void revision;
    const loader = untrack(() => loadVisitors);
    const next = loader ? new ClockVisitors(loader) : null;
    cache = next;
    return () => next?.close();
  });
  $effect(() => {
    void selected;
    void day;
    void resolution;
    void scope;
    visitorPage = null;
  });
  let visitorOffset = $state(0),
    visitorPage = $state<VisitorPage | null>(null),
    retry = $state(0),
    visitorBusy = $state(false),
    visitorError = $state('');
  $effect(() => {
    void selected;
    void day;
    void resolution;
    void scope;
    visitorOffset = 0;
  });
  $effect(() => {
    void retry;
    const bucket = chosen,
      offset = visitorOffset,
      loader = cache;
    visitorError = '';
    visitorBusy = false;
    if (!bucket?.peopleDeferred || !loader) return;
    const controller = new AbortController();
    visitorBusy = true;
    void loader
      .page(day, resolution, bucket.minute, offset, (page) => {
        if (!controller.signal.aborted) visitorPage = page;
      })
      .then((page) => {
        if (controller.signal.aborted) return;
        if (offset > 0 && !page.items.length && page.total <= offset) {
          // A fresh count overtook our loaded window. Historical first-page chunks are no longer valid.
          visitorPage = null;
          cacheEpoch++;
          visitorOffset = Math.floor(Math.max(0, page.total - 1) / 100) * 100;
        } else visitorPage = page;
      })
      .catch((e) => {
        if (!controller.signal.aborted) visitorError = e.message;
      })
      .finally(() => {
        if (!controller.signal.aborted) visitorBusy = false;
      });
    return () => controller.abort();
  });
  const differentPage = $derived(visitorPage && visitorPage.offset !== visitorOffset);
  const averageLabel = (value: number | null) =>
    value === null ? 'нет данных' : value.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  const byId = $derived(new Map(people.map((p) => [p.id, p])));
  const visitors = $derived(
    chosen?.peopleDeferred
      ? (visitorPage?.items ?? []).map((person: any) => ({ person, visits: person.visits, total: chosen.streams }))
      : chosen
        ? chosen.people
            .map(({ id, visits }: { id: string; visits: number }) => ({
              person: byId.get(id),
              visits,
              total: chosen.streams,
            }))
            .filter((v) => v.person)
            .sort((a, b) => b.visits - a.visits || a.person!.name.localeCompare(b.person!.name))
        : [],
  );
</script>

{#if selected !== null}
  <section class="time-audience" aria-label="Участники выбранного интервала">
    <div class="slot-heading"
      ><h3>Кто бывает в это время</h3><Help
        id="time-attendance-help"
        label="О явке по времени"
        text="Явка = число эфиров с сигналом человека в выбранном интервале / число эфиров, шедших в этом интервале. Повторные сигналы и связанные площадки одного человека учитываются один раз. Активные участники — известные люди по наблюдениям Twitch и сообщениям; это не все зрители. Для YouTube сигнал чата не подтверждает просмотр. Люди показаны за тот же день и интервал, что выбранный столбец."
      /></div
    >
    {#if chosen}<p class="slot-caption"
        ><strong
          >{clockLabel(chosen.minute)}–{clockLabel(chosen.minute + resolution)} · Эфиров: {chosen.streams} · Активных участников
          в среднем: {averageLabel(chosen.averageAudience)}</strong
        ></p
      >
      <div class="table-wrap compact-data" aria-busy={visitorBusy}
        ><table
          ><thead
            ><tr
              ><th scope="col">Человек</th><th scope="col">Явка</th><th
                scope="col"
                aria-label="Посещено эфиров / всего"
                title="Посещено эфиров / всего">Эфиры</th
              ></tr
            ></thead
          ><tbody
            >{#each visitors as v (v.person!.id)}<tr
                ><td
                  ><button
                    class={`text-button ${platformClass(v.person!.sources ?? [v.person!.source ?? ''])}`}
                    onclick={() => onPerson(v.person!.id)}>{v.person!.name}</button
                  ></td
                ><td>{Math.round((v.visits / v.total) * 100)}%</td><td>{v.visits} / {v.total}</td></tr
              >{/each}</tbody
          ></table
        ></div
      >
      {#if visitorBusy && (!visitors.length || differentPage)}<p class="empty-small" role="status"
          >Загрузка участников…</p
        >{:else if visitorError}<div class="empty-small" role="alert"
          >{visitorError}{#if differentPage && visitorPage}
            Показана страница {Math.floor(visitorPage.offset / 100) + 1}.{/if}
          <button class="outline" onclick={() => retry++}>Повторить загрузку участников</button></div
        >{:else if !visitors.length}<p class="empty-small">Персональных сигналов в этом интервале нет.</p>{/if}
      {#if chosen.peopleDeferred && visitorPage && visitorPage.total > visitorPage.limit}<div class="controls"
          ><button
            class="outline"
            aria-label="Предыдущие в интервале"
            disabled={visitorBusy || visitorOffset === 0}
            onclick={() => (visitorOffset = Math.max(0, visitorOffset - 100))}>Назад</button
          ><span>Страница {Math.floor(visitorPage.offset / 100) + 1} · Участников: {visitorPage.total}</span><button
            class="outline"
            aria-label="Следующие в интервале"
            disabled={visitorBusy || !!visitorError || visitorOffset + 100 >= visitorPage.total}
            onclick={() => (visitorOffset += 100)}>Дальше</button
          ></div
        >{:else if chosen.peopleDeferred && visitorPage && visitorPage.total > 0}<p class="visitor-count"
          >Участников: {visitorPage.total}</p
        >{/if}
    {:else if summaryState === 'loading'}<p class="empty-small" role="status"
        >Загружаем данные об эфирах в этом интервале…</p
      >
    {:else if summaryState === 'error'}<p class="empty-small">Нет подтверждённых данных об эфирах в этом интервале.</p>
    {:else}<p class="empty-small">В этом интервале нет записанных эфиров.</p>{/if}
  </section>
{/if}

<style>
  .time-audience {
    border-top: 1px solid var(--border);
  }
  .slot-heading {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 20px 4px;
  }
  .slot-heading h3 {
    font-size: 14px;
    margin: 0;
  }
  .slot-caption {
    padding: 8px 20px;
    font-size: 12px;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    padding: 16px 20px;
  }
  .visitor-count {
    margin: 0;
    padding: 8px 16px;
    color: var(--muted);
    font-size: 12px;
  }
  .controls span {
    font-size: 12px;
    text-align: center;
  }
  @media (max-width: 480px) {
    .controls {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 4px;
      align-items: center;
      padding: 8px;
    }
    .controls button {
      min-height: 44px;
      padding: 5px 9px;
    }
    .compact-data table {
      table-layout: fixed;
    }
    .compact-data th,
    .compact-data td {
      white-space: normal;
      overflow-wrap: anywhere;
      padding: 2px 8px;
    }
    .compact-data th {
      padding-block: 7px;
    }
    .compact-data th:first-child {
      width: 50%;
    }
    .compact-data th:not(:first-child),
    .compact-data td:not(:first-child) {
      text-align: right;
    }
    .compact-data td button {
      min-height: 44px;
      max-width: 100%;
    }
  }
  .compact-data {
    max-height: 420px;
    overflow: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
  }
  th,
  td {
    padding: 12px;
    text-align: left;
    border-bottom: 1px solid var(--border);
    font-size: 12px;
  }
  td button {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .twitch {
    color: var(--twitch, #a970ff);
  }
  .youtube {
    color: var(--youtube, #ff5959);
  }
</style>
