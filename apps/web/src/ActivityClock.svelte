<script lang="ts">
  import { untrack } from 'svelte';
  import {
    clockActivitySeries,
    clockDonationSeries,
    clockAxis,
    type ClockActivity,
  } from '../../../packages/core/src/clock-activity';
  import { clockLabel, timeAudience, type Window, type TimePerson, type TimeAudienceSummary } from './time-audience';
  import TimeAudience from './TimeAudience.svelte';
  import type { ClockVisitorLoader } from './clock-visitors';
  import type { ActivityMetric } from './analytics-view';
  import { chartMetrics } from './chart-series';
  import Help from './Help.svelte';
  let {
    scope,
    visitorRevision,
    rows,
    metric = $bindable('viewers'),
    resolution = $bindable(15),
    timezone,
    windows = [],
    people = [],
    summary = [],
    summarySelection,
    loadSummary,
    onPerson,
    loadVisitors,
  }: {
    visitorRevision?: string | undefined;
    scope?: string;
    rows: ClockActivity[];
    metric?: ActivityMetric;
    resolution?: number;
    timezone: string;
    windows?: Window[];
    people?: TimePerson[];
    summary?: TimeAudienceSummary[];
    summarySelection?: { day: string; resolution: number };
    loadSummary?: (
      params: Record<string, string | number>,
      signal: AbortSignal,
      preview?: (value: any) => void,
    ) => Promise<any>;
    onPerson: (id: string) => void;
    loadVisitors?: ClockVisitorLoader;
  } = $props();
  let day = $state('all'),
    currency = $state('RUB'),
    selected = $state<number | null>(null),
    focusedMinute = $state<number | null>(null),
    availableWidth = $state(800);
  const plotWidth = $derived(Math.max(300, availableWidth));
  const step = $derived([1, 5, 15, 30, 60].includes(resolution) ? resolution : 15);
  let loadedSummaries = $state<Record<string, { buckets: TimeAudienceSummary[]; confirmed: boolean }>>({}),
    summaryBusy = $state(false),
    summaryError = $state(''),
    summaryRetry = $state(0);
  const summaryKey = $derived(JSON.stringify([scope, visitorRevision, day, step]));
  const initialSummary = $derived(
    !summarySelection ||
      (summarySelection.day === day && summarySelection.resolution === step) ||
      (step === 60 && ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'].includes(day)),
  );
  const displayedSummary = $derived(initialSummary ? summary : (loadedSummaries[summaryKey]?.buckets ?? []));
  $effect(() => {
    const key = summaryKey,
      loader = loadSummary,
      initial = initialSummary,
      currentDay = day,
      resolution = step;
    void summaryRetry;
    summaryBusy = false;
    summaryError = '';
    if (initial || !loader || untrack(() => loadedSummaries[key]?.confirmed)) return;
    const controller = new AbortController();
    summaryBusy = true;
    const apply = (result: any, confirmed: boolean) => {
      if (controller.signal.aborted || !Array.isArray(result?.clockBuckets)) return;
      const retained = Object.entries(untrack(() => loadedSummaries)).slice(-49);
      loadedSummaries = { ...Object.fromEntries(retained), [key]: { buckets: result.clockBuckets, confirmed } };
    };
    void untrack(() =>
      loader({ clockDay: currentDay, clockResolution: resolution }, controller.signal, (value) => apply(value, false)),
    )
      .then((value) => apply(value, true))
      .catch((e) => {
        if (!controller.signal.aborted) summaryError = e.message;
      })
      .finally(() => {
        if (!controller.signal.aborted) summaryBusy = false;
      });
    return () => controller.abort();
  });
  const attendance = $derived(
    summarySelection || displayedSummary.length
      ? displayedSummary.filter((b) => b.day === day && b.resolution === step)
      : timeAudience(windows, people, timezone, step, day).map((b) => ({ ...b, streams: b.streams.size, people: [] })),
  );
  const currencies = $derived([...new Set(rows.flatMap((row) => Object.keys(row.donationAmounts ?? {})))].sort());
  const activeCurrency = $derived(currencies.includes(currency) ? currency : (currencies[0] ?? 'RUB'));
  const attendanceByMinute = $derived(new Map(attendance.map((b) => [b.minute, b])));
  const buckets = $derived(
    metric === 'activeAudience'
      ? Array.from({ length: 1440 / step }, (_, i) => {
          const minute = i * step,
            b = attendanceByMinute.get(minute);
          return {
            minute,
            value: b?.averageAudience ?? null,
            duration: b?.airtimeMs ?? 0,
            total: b?.personTimeMs ?? 0,
          };
        })
      : metric === 'donations'
        ? clockDonationSeries(rows, activeCurrency, step, day)
        : clockActivitySeries(rows, metric, step, day, true),
  );
  const start = 0,
    span = 1440,
    ticks = [0, 360, 720, 1080, 1440],
    timeGrid = [180, 360, 540, 720, 900, 1080, 1260];
  const levels = $derived(clockAxis(Math.max(0, ...buckets.map((b) => b.value ?? 0))));
  const maximum = $derived(levels.at(-1)!);
  const chosen = $derived(buckets.find((b) => b.minute === selected));
  const tabMinute = $derived(focusedMinute ?? selected ?? buckets.find((b) => b.value !== null)?.minute ?? 0);
  function selectMinute(minute: number) {
    focusedMinute = selected = minute;
  }
  function navigateBar(event: KeyboardEvent, minute: number) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectMinute(minute);
      return;
    }
    let target: number;
    if (event.key === 'ArrowLeft') target = minute - step;
    else if (event.key === 'ArrowRight') target = minute + step;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = 1440 - step;
    else return;
    event.preventDefault();
    target = Math.max(0, Math.min(1440 - step, target));
    const group = event.currentTarget as SVGGElement;
    group.ownerSVGElement?.querySelector<SVGGElement>(`[data-clock-minute="${target}"]`)?.focus();
  }
  const choices = [
    ...chartMetrics,
    { value: 'activeAudience', label: 'Активные участники' },
    { value: 'watchHours', label: 'Часы просмотра (все)' },
    { value: 'twitchWatchHours', label: 'Часы просмотра Twitch' },
    { value: 'youtubeWatchHours', label: 'Часы просмотра YouTube' },
    { value: 'donations', label: 'Донаты · сумма / час' },
  ];
  const watchHours = $derived(metric.endsWith('WatchHours') || metric === 'watchHours');
  const unit = $derived(
    watchHours
      ? ' зритель·ч'
      : metric === 'donations'
        ? ` ${activeCurrency}/ч`
        : metric.endsWith('Messages') || metric === 'messages'
          ? ' сообщ./ч'
          : metric === 'activeAudience'
            ? ' активных участников'
            : ' зрителей',
  );
  const label = (value: number | null) =>
    value === null ? 'нет данных' : value.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  const partialViewers = $derived(buckets.some((b) => 'partial' in b && b.partial));
  const description = (b: (typeof buckets)[number]) =>
    `${clockLabel(b.minute)}–${clockLabel(b.minute + step)}: ${label(b.value)}${b.value === null ? '' : unit} · ${label(b.duration / 60000)} мин с данными`;
  $effect(() => {
    void metric;
    void step;
    void day;
    void scope;
    void activeCurrency;
    selected = null;
    focusedMinute = null;
  });
</script>

<section class="panel chart-panel activity-clock">
  <header
    ><h2>Активность по часам</h2><Help
      id="activity-clock-help"
      label="О суточном графике"
      text="Все дни выбранного периода совмещены на шкале 00:00–24:00 в часовом поясе аналитики. Зрители — среднее по времени с известными замерами; сообщения — число на час эфира. Время без эфиров и пропущенные замеры не считаются нулями. При неполных данных площадок показана сумма известных зрителей с пометкой о неполных данных; неизвестные значения не считаются нулями. Сумма зрителей площадок не означает уникальных людей. Активные участники — известные люди по наблюдениям Twitch и сигналам чата; это отдельная метрика. Нажмите столбец, чтобы увидеть людей и их явку за тот же интервал. Часы просмотра — накопленная сумма: онлайн × фактическое время известных замеров; она зависит от количества эфиров. Донаты — сумма в выбранной валюте на час эфира, только во время записанных эфиров. Нажмите столбец для точного значения. Клавиатура: стрелки перемещают фокус, Enter открывает интервал. Для мелкого шага можно ввести время под графиком."
    /></header
  >
  <details class="clock-settings"
    ><summary>Настроить график</summary><div class="clock-controls">
      <label
        >Метрика графика<select bind:value={metric}
          >{#each choices as choice}<option value={choice.value}>{choice.label}</option>{/each}</select
        ></label
      >
      <label
        >Шаг графика<select bind:value={resolution}
          ><option value={1}>1м</option><option value={5}>5м</option><option value={15}>15м</option><option value={30}
            >30м</option
          ><option value={60}>1ч</option></select
        ></label
      >
      <label
        >Дни недели<select bind:value={day}
          ><option value="all">Все дни</option><option value="weekdays">Будни</option><option value="weekends"
            >Выходные</option
          >{#each ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'] as d}<option value={d}>{d}</option>{/each}</select
        ></label
      >
      {#if metric === 'donations'}<label
          >Валюта донатов графика<select bind:value={currency}
            >{#each currencies as c}<option value={c}>{c}</option>{:else}<option value="RUB">RUB</option>{/each}</select
          ></label
        >{/if}
    </div></details
  >
  <p class="small muted clock-caption"
    >{watchHours
      ? 'Часы просмотра · сумма'
      : metric === 'donations'
        ? `Донаты · ${activeCurrency}/ч`
        : metric.endsWith('Messages') || metric === 'messages'
          ? 'Сообщения/ч'
          : metric === 'activeAudience'
            ? 'Активная аудитория · среднее'
            : 'Зрители · среднее'} · {timezone === 'Europe/Moscow' ? 'МСК' : timezone}</p
  >
  {#if partialViewers}<p class="clock-caption small muted">Неполные данные площадок: сумма известных зрителей.</p>{/if}
  <div class="clock-plot" bind:clientWidth={availableWidth}
    ><svg
      viewBox={`0 0 ${plotWidth} 250`}
      role="group"
      aria-label={`Активность с ${clockLabel(start)} до ${clockLabel(start + span)}`}
    >
      {#each levels as value}
        {@const y = 200 - (value / maximum) * 170}
        <line class="value-grid" x1="45" x2={plotWidth - 25} y1={y} y2={y} stroke="currentColor" opacity=".15" />
        <text class="value-tick" x="39" y={y + 4} text-anchor="end" fill="currentColor" font-size="11"
          >{value.toLocaleString('ru-RU', { notation: 'compact', maximumFractionDigits: 2 })}</text
        >
      {/each}
      {#each timeGrid as minute}<line
          class="time-grid"
          x1={45 + (minute / 1440) * (plotWidth - 70)}
          x2={45 + (minute / 1440) * (plotWidth - 70)}
          y1="30"
          y2="200"
          stroke="currentColor"
          opacity=".1"
        />{/each}
      <line x1="45" x2={plotWidth - 25} y1="200" y2="200" stroke="currentColor" opacity=".3" />
      {#each buckets as b (b.minute)}
        {@const height = ((b.value ?? 0) / maximum) * 170}
        <g
          class:chosen={selected === b.minute}
          role="button"
          tabindex={tabMinute === b.minute ? 0 : -1}
          data-clock-minute={b.minute}
          aria-pressed={selected === b.minute}
          aria-label={description(b)}
          onfocus={() => (focusedMinute = b.minute)}
          onclick={() => selectMinute(b.minute)}
          onkeydown={(event) => navigateBar(event, b.minute)}
        >
          <rect
            x={45 + ((b.minute - start) / span) * (plotWidth - 70)}
            y={b.value === null ? 196 : 200 - height}
            width={Math.max(0.3, (step / span) * (plotWidth - 70) * 0.9)}
            height={b.value === null ? 4 : height}
            fill={b.value === null ? '#737c8a' : 'var(--teal)'}
            opacity={b.value === null ? 0.35 : 1}><title>{description(b)}</title></rect
          >
          {#if 'botValue' in b && Number(b.botValue) > 0 && b.value !== null}<rect
              class="bot-segment"
              x={45 + ((b.minute - start) / span) * (plotWidth - 70)}
              y={200 - (Math.min(b.value, Number(b.botValue)) / maximum) * 170}
              width={Math.max(0.3, (step / span) * (plotWidth - 70) * 0.9)}
              height={(Math.min(b.value, Number(b.botValue)) / maximum) * 170}
              fill="#69bce9"
            />{/if}
          <rect
            x={45 + ((b.minute - start) / span) * (plotWidth - 70)}
            y="25"
            width={(step / span) * (plotWidth - 70)}
            height="175"
            fill="transparent"><title>{description(b)}</title></rect
          >
        </g>
      {/each}
      {#each ticks as minute}<text
          x={45 + ((minute - start) / span) * (plotWidth - 70)}
          y="230"
          text-anchor={minute === start ? 'start' : minute === start + span ? 'end' : 'middle'}
          fill="currentColor"
          font-size="12">{clockLabel(minute)}</text
        >{/each}
    </svg></div
  >
  {#if step <= 5}<label class="clock-seek"
      >Выбрать время на графике<input
        type="time"
        step="60"
        value={selected === null ? '' : clockLabel(selected)}
        onchange={(e) => {
          const minute = e.currentTarget.valueAsNumber / 60000;
          if (Number.isFinite(minute)) {
            const slot = Math.floor(minute / step) * step;
            e.currentTarget.value = clockLabel(slot);
            selectMinute(slot);
          } else focusedMinute = selected = null;
        }}
      /></label
    >{/if}
  <p class="clock-caption small" role="status">{chosen ? description(chosen) : ''}</p>
  {#if summaryBusy}<p class="refresh-status" role="status">Загружаем детализацию графика…</p>{/if}
  {#if summaryError}<p class="clock-caption small" role="alert"
      >{summaryError}{#if !initialSummary && loadedSummaries[summaryKey]}
        Показана сохранённая детализация.{/if} <button onclick={() => summaryRetry++}>Повторить</button></p
    >{/if}
  <TimeAudience
    deferredSummary={!!summarySelection}
    summaryState={summaryBusy ? 'loading' : summaryError ? 'error' : 'ready'}
    {scope}
    revision={visitorRevision}
    {windows}
    {people}
    summary={displayedSummary}
    {timezone}
    {onPerson}
    {loadVisitors}
    {day}
    resolution={step}
    {selected}
  />
</section>

<style>
  .clock-seek {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    padding: 0 16px 8px;
    font-size: 12px;
  }
  .clock-seek input {
    min-height: 44px;
    max-width: 100%;
  }
  .refresh-status {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .clock-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    padding: 16px 20px;
  }
  .clock-controls label {
    display: grid;
    gap: 6px;
    font-size: 12px;
    flex: 1 1 160px;
    min-width: 0;
  }
  select {
    width: 100%;
    min-width: 0;
  }
  .clock-caption {
    padding: 0 20px 12px;
    margin: 0;
  }
  .clock-plot {
    padding: 8px 16px;
    min-width: 0;
  }
  svg {
    display: block;
    width: 100%;
    height: auto;
    overflow: visible;
  }
  g {
    cursor: pointer;
  }
  g.chosen {
    outline: 1px solid var(--accent);
  }
  g:focus {
    outline: 2px solid var(--accent);
  }
  @media (max-width: 600px) {
    .clock-plot {
      padding: 8px;
    }
    .clock-controls {
      padding: 12px;
      gap: 10px;
    }
    .clock-controls label:first-child {
      flex-basis: 100%;
    }
    .clock-caption {
      padding-left: 12px;
      padding-right: 12px;
    }
  }
</style>
