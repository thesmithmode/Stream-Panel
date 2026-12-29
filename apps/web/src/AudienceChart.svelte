<script lang="ts">
  import { onDestroy } from 'svelte';
  import TrendChart from './TrendChart.svelte';
  import Help from './Help.svelte';
  import { platformClass } from './period';
  import { participantsAt, type SignalParticipant } from './chart-detail';
  import {
    chartSeries,
    chartMetrics,
    isMessageMetric,
    metricSource,
    type ChartMetric,
    type ChartPoint,
  } from './chart-series';
  let {
    points,
    audience,
    participantStatus = '',
    metric = 'observed',
    resolution = $bindable(1),
    showRegulars = true,
    showResolution = true,
    timezone = 'Europe/Moscow',
    onPerson,
    onselection,
    oninterval,
  }: {
    points: ChartPoint[];
    audience: SignalParticipant[];
    participantStatus?: string;
    metric?: ChartMetric;
    resolution?: number;
    showRegulars?: boolean;
    showResolution?: boolean;
    timezone?: string;
    onPerson: (id: string) => void;
    onselection?: (selected: boolean) => void;
    oninterval?: (interval: { from: number; to: number } | null) => void;
  } = $props();
  const id = $props.id();
  let bucket = $state<ReturnType<typeof chartSeries>[number] | null>(null),
    minute = $state<number | null>(null);
  const minutePoints = $derived(
    bucket ? points.filter((p) => p.at >= bucket!.at && p.at < bucket!.at + bucket!.width) : [],
  );
  const selected = $derived(
    bucket
      ? ((minute === null
          ? chartSeries(minutePoints, metric, bucket.width / 60000)[0]
          : chartSeries(
              minutePoints.filter((p) => p.at === minute),
              metric,
              1,
            )[0]) ?? null)
      : null,
  );
  const people = $derived(
    selected
      ? participantsAt(audience, selected.at, selected.at + selected.width).filter((p) =>
          metricSource(metric) === 'twitch' || metric === 'observed'
            ? p.observed
            : metricSource(metric) === 'youtube' || metric === 'estimated'
              ? p.estimated
              : true,
        )
      : [],
  );
  const label = (at: number) => new Date(at).toLocaleString('ru-RU', { timeZone: timezone });
  $effect(() => {
    void metric;
    void resolution;
    bucket = null;
    minute = null;
  });
  $effect(() => onselection?.(bucket !== null));
  $effect(() => oninterval?.(selected ? { from: selected.at, to: selected.at + selected.width } : null));
  onDestroy(() => onselection?.(false));
</script>

{#if showResolution}<label class="interval-control"
    >Детализация графика<select bind:value={resolution}
      ><option value={1}>1м</option><option value={5}>5м</option><option value={15}>15м</option></select
    ></label
  >{/if}
<TrendChart
  {points}
  {metric}
  {resolution}
  {showRegulars}
  {timezone}
  selectedAt={bucket?.at ?? null}
  onselect={(point) => {
    bucket = point;
    minute = null;
  }}
/>
{#if selected}
  <section class="bar-detail" aria-label="Детали выбранного столбца">
    <header
      ><h3
        >{label(selected.at)}{selected.width > 60000 ? ` — ${label(selected.at + selected.width)}` : ''}
        <Help
          id={`${id}-help`}
          label="О детализации минуты"
          text={isMessageMetric(metric)
            ? 'Столбец показывает сумму сообщений за интервал. Тексты сообщений здесь не отображаются. Ядро определяется по правилам выбранного периода; неизвестный статус подписки не считается отпиской.'
            : 'Высота столбца — среднее по известным замерам. В списке только люди, которых удалось наблюдать в чате Twitch или определить по сообщениям YouTube. Это не список всех зрителей.'}
        /></h3
      ><button
        class="outline small"
        onclick={() => {
          bucket = null;
          minute = null;
        }}>Закрыть детализацию</button
      ></header
    >
    {#if bucket && bucket.width > 60000}<label
        >Минута столбца<select bind:value={minute}
          ><option value={null}>Весь интервал</option>{#each minutePoints as p}<option value={p.at}
              >{label(p.at)}</option
            >{/each}</select
        ></label
      >{/if}
    <div class="detail-values"
      ><span
        >{chartMetrics.find((choice) => choice.value === metric)?.label ?? 'Активность чата'}:
        <strong
          >{selected.isBreak
            ? 'перерыв'
            : selected.known
              ? selected.value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })
              : 'нет данных'}</strong
        >{#if selected.partial}
          · неполные замеры площадок{/if}</span
      >{#if selected.width > 60000 && ['observed', 'estimated'].includes(metric)}<span
          >Уникальные люди за интервал: <strong>{people.length}</strong></span
        >{/if}</div
    >
    {#if isMessageMetric(metric) && selected.known}<div class="detail-values message-groups"
        >{#if selected.botValue}<span>Боты: <strong>{selected.botValue}</strong></span>{/if}<span
          >Ядро: <strong>{selected.regularValue}</strong></span
        ><span>Подписчики: <strong>{selected.followerValue}</strong></span><span
          >Залётные: <strong
            >{Math.max(
              0,
              selected.value -
                selected.botValue -
                selected.regularValue -
                selected.followerValue -
                (selected.unknownValue ?? 0),
            )}</strong
          ></span
        >{#if selected.unknownValue}<span>Статус подписки неизвестен: <strong>{selected.unknownValue}</strong></span
          >{/if}</div
      >{/if}
    {#if !isMessageMetric(metric)}<p class="small muted">Люди из чата в этом интервале</p>{#if participantStatus}<p
          role="status">{participantStatus}</p
        >{:else}<ul
          >{#each people as person}<li
              ><button
                class={`text-button ${platformClass([person.observed ? 'twitch' : '', person.estimated ? 'youtube' : ''])}`}
                onclick={() => onPerson(person.id)}>{person.name}</button
              ><span
                >{person.observed ? 'Twitch' : ''}{person.observed && person.estimated ? ' · ' : ''}{person.estimated
                  ? 'YouTube · оценка'
                  : ''}</span
              ></li
            >{:else}<li class="muted">Нет сохранённых персональных сигналов в этом интервале.</li>{/each}</ul
        >{/if}{/if}
  </section>
{/if}

<style>
  .bar-detail .text-button {
    color: var(--text);
  }
  .twitch {
    color: var(--twitch, #a970ff) !important;
  }
  .youtube {
    color: var(--youtube, #ff5959) !important;
  }
  .message-groups {
    margin-top: 12px;
  }
  .interval-control {
    margin: 12px 20px;
    max-width: 240px;
  }
  .bar-detail {
    margin: 0 20px 20px;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
  }
  header {
    padding: 0 0 12px !important;
    flex-wrap: wrap;
    gap: 12px;
  }
  h3 {
    margin: 0;
    font-size: 15px;
  }
  label {
    display: grid;
    gap: 6px;
    margin-bottom: 12px;
  }
  select {
    max-width: 100%;
  }
  .detail-values {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 12px 0 0;
    display: grid;
    gap: 8px;
  }
  li {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  li button {
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  li span {
    font-size: 12px;
    color: var(--muted);
  }
</style>
