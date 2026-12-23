<script lang="ts">
  import type { StreamComparisonItem, StreamComparisonResult } from '../../../packages/core/src/stream-comparison.js';
  import { money, num, pct } from './format';
  import { getProfile } from './api';
  import { routeUrl } from './route';
  import Icon from './Icon.svelte';
  import Help from './Help.svelte';

  let {
    data,
    onbase,
    onopen,
    onclose,
  }: {
    data: StreamComparisonResult;
    onbase: (id: string) => void;
    onopen: (id: string) => void;
    onclose: () => void;
  } = $props();

  let selectedId = $state<string>(history.state?.comparisonCandidate ?? '');
  const items = $derived(data.items ?? []);
  const base = $derived(items[0]);
  const candidates = $derived(items.slice(1));
  const selected = $derived(candidates.find((item) => item.id === selectedId) ?? candidates[0]);
  $effect(() => {
    if (!candidates.some((item) => item.id === selectedId)) selectedId = candidates[0]?.id ?? '';
  });

  type Metric = {
    label: string;
    kind: 'number' | 'ratio' | 'money' | 'duration';
    get: (item: StreamComparisonItem) => number | string | null;
    noDelta?: boolean;
    baseDash?: boolean;
  };
  type Group = { title: string; metrics: Metric[] };
  const groups: Group[] = [
    {
      title: 'Главное',
      metrics: [
        { label: 'Средний онлайн', kind: 'number', get: (s) => s.viewers.known.mean },
        { label: 'Пик онлайна', kind: 'number', get: (s) => s.viewers.known.peak },
        { label: 'Участники', kind: 'number', get: (s) => s.audience },
        { label: 'Сообщения', kind: 'number', get: (s) => s.messages },
        { label: 'Сумма донатов', kind: 'money', get: (s) => s.donationMinor },
        { label: 'В эфире', kind: 'duration', get: (s) => s.durationMs },
      ],
    },
    {
      title: 'Аудитория и чат',
      metrics: [
        { label: 'В обоих эфирах', kind: 'number', get: (s) => s.common, noDelta: true, baseDash: true },
        { label: 'Не были в базовом', kind: 'number', get: (s) => s.absentFromBase, noDelta: true, baseDash: true },
        { label: 'Доля ядра', kind: 'ratio', get: (s) => (s.audience ? s.core / s.audience : null) },
        { label: 'Авторы сообщений', kind: 'number', get: (s) => s.uniqueChatters },
        { label: 'Сообщений в час', kind: 'number', get: (s) => s.messagesPerHour },
      ],
    },
    {
      title: 'Донаты',
      metrics: [
        { label: 'Количество', kind: 'number', get: (s) => s.donationCount },
        { label: 'Средний донат', kind: 'money', get: (s) => s.averageMinor },
        { label: 'Сумма в час', kind: 'money', get: (s) => s.perHourMinor },
        { label: 'Без курса', kind: 'number', get: (s) => s.pendingDonations, noDelta: true },
      ],
    },
    {
      title: 'Площадки и замеры',
      metrics: [
        { label: 'Полнота замеров', kind: 'ratio', get: (s) => s.viewers.all.coverageRatio, noDelta: true },
        {
          label: 'Минут с неполными данными',
          kind: 'number',
          get: (s) => s.viewers.known.partialMinutes,
          noDelta: true,
        },
        ...(['twitch', 'youtube'] as const).flatMap((platform) => {
          const title = platform === 'twitch' ? 'Twitch' : 'YouTube';
          const v = (s: StreamComparisonItem) => s.viewers[platform];
          return [
            { label: `${title} · среднее`, kind: 'number' as const, get: (s: StreamComparisonItem) => v(s).mean },
            { label: `${title} · пик`, kind: 'number' as const, get: (s: StreamComparisonItem) => v(s).peak },
            {
              label: `${title} · полнота`,
              kind: 'ratio' as const,
              get: (s: StreamComparisonItem) => v(s).coverageRatio,
            },
          ];
        }),
      ],
    },
  ];

  const raw = (metric: Metric, item: StreamComparisonItem): number | null => {
    const value = metric.get(item);
    if (value === null || value === undefined || value === '') return null;
    if (metric.kind === 'money') {
      const amount = Number(value);
      return Number.isFinite(amount) ? amount / 100 : null;
    }
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const valueText = (metric: Metric, item: StreamComparisonItem): string => {
    const value = metric.get(item);
    if (value === null || value === undefined || value === '') return '—';
    if (metric.kind === 'money') return money(String(value), '₽');
    if (metric.kind === 'ratio') return typeof value === 'number' ? pct(value) : '—';
    if (metric.kind === 'duration') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      const minutes = Math.round(value / 60000);
      const hours = Math.floor(minutes / 60);
      return hours ? `${hours} ч` + (minutes % 60 ? ` ${minutes % 60} мин` : '') : `${minutes} мин`;
    }
    return typeof value === 'number' ? num(value, 1) : '—';
  };
  const deltaText = (metric: Metric, item: StreamComparisonItem): string => {
    if (!base) return '';
    const a = raw(metric, base),
      b = raw(metric, item);
    if (a === null || b === null || a === b) return '';
    if (metric.kind === 'ratio') {
      const diff = (b - a) * 100;
      if (Math.abs(diff) < 0.05) return '';
      return `${diff > 0 ? '+' : ''}${num(diff, 1)} п.п.`;
    }
    if (a === 0) {
      if (metric.kind === 'money') return (b > 0 ? '+' : '') + valueText(metric, item);
      return '+' + valueText(metric, item);
    }
    const change = ((b - a) / Math.abs(a)) * 100;
    if (Math.abs(change) < 0.05) return '';
    return `${change > 0 ? '+' : ''}${num(change, 1)}%`;
  };
  const dateFormat = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
  const date = (at: number) => dateFormat.format(at).replace(' г.', '');
  const platformName = (platform: string) =>
    platform.toLowerCase() === 'twitch' ? 'Twitch' : platform.toLowerCase() === 'youtube' ? 'YouTube' : platform;
  const metadata = (item: StreamComparisonItem) =>
    [...item.platforms.map(platformName), ...item.categories].filter(Boolean).join(' · ') || 'Без категории';
  const title = (item: StreamComparisonItem) => item.title.trim() || 'Без названия';
  const showDelta = (metric: Metric, item: StreamComparisonItem) =>
    !metric.noDelta &&
    !(metric.kind === 'money' && (base?.pendingDonations || 0) > 0) &&
    !(metric.kind === 'money' && item.pendingDonations > 0);
  function selectCandidate(id: string) {
    selectedId = id;
    history.replaceState({ ...history.state, comparisonCandidate: id }, '');
  }
  function setBase(item: StreamComparisonItem) {
    const previous = base!.id;
    onbase(item.id);
    selectCandidate(previous);
  }
  function openStream(event: MouseEvent, id: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onopen(id);
  }
  let width = $state(0);
  const visible = $derived(width && width <= 740 ? [base!, selected!] : items);
  const metrics = $derived(
    groups.map((group) => ({
      ...group,
      rows: group.metrics.map((metric) => {
        const values = visible.map((item) => raw(metric, item));
        const max = Math.max(0, ...values.map((v) => v ?? 0));
        return {
          metric,
          cells: visible.map((item, i) => ({
            id: item.id,
            value: metric.baseDash && !i ? '—' : valueText(metric, item),
            delta: i && showDelta(metric, item) ? deltaText(metric, item) : '',
            width:
              max && values[i] != null && !values.every((value) => value === values[0])
                ? (100 * values[i]!) / max
                : null,
            pending: metric.kind === 'money' && item.pendingDonations > 0,
          })),
        };
      }),
    })),
  );
</script>

<section class="stream-comparison" bind:clientWidth={width} aria-label="Сравнение эфиров">
  <header>
    <h2>Сравнение эфиров</h2>
    <Help
      id="compare-metrics"
      label="Как читать сравнение"
      text="Изменения рассчитаны относительно базового эфира. Полосы показывают долю от максимума в строке. Участников определяем по активности в чатах и спискам Twitch. Это не подтверждает просмотр видео. Время московское."
    />
    <button class="dismiss" aria-label="Закрыть сравнение" title="К истории эфиров" onclick={onclose}
      ><Icon name="close" size={18} /></button
    >
  </header>
  {#if items.length > 2}
    <label class="picker" for="comparison-stream"
      >Сравнить с
      <select
        id="comparison-stream"
        value={selectedId}
        onchange={(event) => selectCandidate(event.currentTarget.value)}
      >
        {#each candidates as item (item.id)}<option value={item.id}
            >{title(item)} · {date(item.startedAt)} · {clock.format(item.startedAt)}</option
          >{/each}
      </select>
    </label>
  {/if}
  <table>
    <thead>
      <tr>
        <th class="index" scope="col">Показатель<small>Время по Москве</small></th>
        {#each visible as item, i (item.id)}
          <th scope="col" class:base-column={!i}>
            <div class:base-card={!i}>
              <time datetime={new Date(item.startedAt).toISOString()}
                >{date(item.startedAt)} <span>{clock.format(item.startedAt)}</span></time
              >
              <a
                class="title"
                href={routeUrl({ view: 'stream', session: item.id, person: '', profile: getProfile() })}
                title={title(item)}
                aria-label={`Открыть эфир «${title(item)}»`}
                onclick={(event) => openStream(event, item.id)}
                ><span>{title(item)}</span><Icon name="external" size={14} /></a
              >
              <small title={metadata(item)}>{metadata(item)}</small>
              {#if !i}<span class="base-label"><Icon name="check" size={14} />Базовый</span>
              {:else}<button class="choose" onclick={() => setBase(item)}>Сделать базой</button>{/if}
            </div>
          </th>
        {/each}
      </tr>
    </thead>
    {#each metrics as group, g}
      <tbody>
        {#if g}<tr class="section"><th scope="rowgroup" colspan={visible.length + 1}>{group.title}</th></tr>{/if}
        {#each group.rows as row}
          <tr class="measure-row">
            <th scope="row">{row.metric.label}</th>
            {#each row.cells as cell, i (cell.id)}
              <td class:base-column={!i}>
                <div class="value">
                  {#if cell.value === '—' && cell.pending}<span class="pending awaiting">Нет курса</span>{:else}<strong
                      >{cell.value}{#if cell.pending}<span class="pending" title="Есть донаты без курса">*</span
                        >{/if}</strong
                    >{/if}
                  {#if cell.delta}<span class="delta" class:loss={cell.delta.startsWith('-')}>{cell.delta}</span>{/if}
                </div>
                {#if !g && cell.width !== null}<div class="track" aria-hidden="true"
                    ><div style:width={cell.width + '%'}></div></div
                  >{/if}
              </td>
            {/each}
          </tr>
        {/each}
        {#if !g && visible.some((item) => item.pendingDonations)}
          <tr
            ><td class="note" colspan={visible.length + 1}
              ><span class="pending">*</span> Суммы учитывают только донаты с известным курсом.</td
            ></tr
          >
        {/if}
      </tbody>
    {/each}
  </table>
</section>

<style>
  .stream-comparison {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    min-width: 0;
    container-type: inline-size;
  }
  header,
  .value,
  .picker,
  .title,
  .base-label {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    padding: 12px 18px;
    border-bottom: 1px solid var(--border);
  }
  header h2 {
    font-size: 19px;
  }
  button {
    border: none;
    background: transparent;
    padding: 0;
    min-height: 0;
    border-radius: 6px;
  }
  .dismiss {
    margin-left: auto;
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    color: var(--muted);
  }
  .dismiss:hover,
  .choose:hover {
    background: #ffffff0b;
    color: var(--text);
  }
  .picker {
    display: none;
  }
  table {
    width: 100%;
    border-spacing: 0;
    border-collapse: separate;
    table-layout: fixed;
    text-align: left;
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    white-space: normal;
    border-bottom: 0;
    color: var(--text);
    padding: 12px clamp(10px, 1.5cqw, 22px);
    font-size: 14px;
    font-weight: 400;
    line-height: 1.35;
    overflow-wrap: anywhere;
    vertical-align: middle;
  }
  thead th {
    background: var(--surface);
    position: sticky;
    top: 0;
    z-index: 1;
    box-shadow: 0 1px var(--border);
    vertical-align: top;
    padding-block: 16px 10px;
  }
  .index {
    width: 21%;
    vertical-align: middle;
    font-weight: 600;
  }
  .base-column {
    background: #211f30;
  }
  thead th:not(.index) {
    box-shadow:
      inset 0 3px #77849b,
      0 1px var(--border);
  }
  thead th.base-column {
    box-shadow:
      inset 0 3px var(--accent),
      0 1px var(--border);
  }
  small,
  time {
    color: var(--muted);
    font-size: 12px;
    display: block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .title {
    text-decoration: none;
    border-radius: 6px;
    width: 100%;
    color: var(--text);
    justify-content: space-between;
    font-size: 15px;
    line-height: 1.3;
    text-align: left;
    font-weight: 650;
    min-height: 44px;
  }
  .title span {
    overflow: hidden;
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .title :global(svg) {
    flex: none;
    color: var(--muted);
  }
  .title:hover,
  .title:hover :global(svg) {
    color: var(--accent);
  }
  .choose,
  .base-label {
    font-size: 13px;
    min-height: 36px;
    margin-top: 6px;
    line-height: 1.2;
    color: var(--accent);
  }
  .choose {
    margin-left: -6px;
    padding: 0 6px;
  }
  .base-label {
    font-weight: 600;
    gap: 5px;
  }
  .measure-row :is(td, th),
  .note {
    border-top: 1px solid #ffffff0e;
  }
  .measure-row:hover :is(td, th) {
    box-shadow: inset 0 0 0 100vh #ffffff04;
  }
  .measure-row th {
    color: #c3c9d6;
  }
  .measure-row strong {
    font-weight: 600;
    font-size: 16px;
    letter-spacing: -0.25px;
  }
  .value {
    flex-wrap: wrap;
    gap: 4px 8px;
  }
  .delta {
    color: var(--teal);
    font-size: 12px;
    line-height: 1.4;
    font-weight: 500;
    white-space: nowrap;
  }
  .loss {
    color: #ffa097;
  }
  .track {
    height: 4px;
    margin-top: 8px;
    background: #ffffff0d;
    border-radius: 3px;
  }
  .track div {
    height: 100%;
    border-radius: inherit;
    background: #8399b9;
  }
  .base-column .track div {
    background: var(--accent);
  }
  .section th {
    background: #11141b;
    font-weight: 600;
    font-size: 15px;
    padding-block: 15px;
    border-block: 1px solid var(--border);
  }
  .note {
    color: var(--muted);
    font-size: 13px;
  }
  .pending {
    color: #ffc580;
  }
  .awaiting {
    font-size: 13px;
  }
  time span {
    margin-left: 4px;
  }
  @container (max-width:490px) {
    time span {
      display: block;
      margin-left: 0;
    }
    .awaiting {
      font-size: 12px;
    }
  }

  tbody:last-child tr:last-child > * {
    padding-bottom: 18px;
  }
  @container (max-width:740px) {
    header {
      padding: 8px 12px;
    }
    header h2 {
      font-size: 17px;
    }
    .picker {
      display: flex;
      padding: 10px 12px;
      font-size: 13px;
      color: var(--muted);
    }
    .picker select {
      flex: 1;
      min-width: 0;
      max-width: 100%;
      font-size: 13px;
      min-height: 38px;
      padding: 6px 8px;
      text-overflow: ellipsis;
    }

    .index {
      width: 31%;
      font-size: 12px;
    }
    .index small {
      display: none;
    }
    th,
    td {
      padding: 11px 8px;
      font-size: 13px;
    }
    .title {
      font-size: 14px;
      gap: 3px;
      min-height: 44px;
    }

    .measure-row strong {
      font-size: 15px;
    }
    .choose,
    .base-label {
      font-size: 12px;
      min-height: 40px;
      margin-top: 0;
    }
    small,
    time {
      font-size: 11px;
    }
    .section th {
      font-size: 14px;
    }
    .note {
      font-size: 12px;
    }
  }
  @container (max-width:390px) {
    th,
    td {
      padding: 10px 6px;
      font-size: 12px;
    }
    .measure-row strong {
      font-size: 14px;
    }
    .delta {
      font-size: 11px;
    }
    .title {
      font-size: 13px;
    }
    .title :global(svg) {
      display: none;
    }
    .title {
      color: #ded0fc;
    }
    time {
      white-space: normal;
      min-height: 30px;
    }
    .choose {
      padding: 0;
      margin: 0;
      text-align: left;
    }
    .base-label {
      gap: 2px;
    }
    .picker {
      font-size: 12px;
    }
    .index {
      font-size: 11px;
    }
    .measure-row th {
      hyphens: auto;
    }
  }
</style>
