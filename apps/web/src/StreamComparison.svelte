<script lang="ts">
  import type { StreamComparisonItem, StreamComparisonResult } from '../../../packages/core/src/stream-comparison.js';
  import { money, num, pct } from './format';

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

  let selectedId = $state('');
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
      title: 'Аудитория',
      metrics: [
        { label: 'Уникальные участники', kind: 'number', get: (s) => s.audience },
        { label: 'Средний онлайн', kind: 'number', get: (s) => s.viewers.known.mean },
        { label: 'Пик онлайна', kind: 'number', get: (s) => s.viewers.known.peak },
        { label: 'Полные данные зрителей', kind: 'ratio', get: (s) => s.viewers.all.coverageRatio },
        { label: 'Частичные минуты', kind: 'number', get: (s) => s.viewers.known.partialMinutes },
        { label: 'Ядро аудитории', kind: 'ratio', get: (s) => (s.audience ? s.core / s.audience : null) },
        { label: 'Были в обоих эфирах', kind: 'number', get: (s) => s.common, noDelta: true, baseDash: true },
        { label: 'Не отмечены в базовом', kind: 'number', get: (s) => s.absentFromBase, noDelta: true, baseDash: true },
      ],
    },
    {
      title: 'Зрители по площадкам',
      metrics: [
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
    {
      title: 'Чат',
      metrics: [
        { label: 'Уникальные авторы', kind: 'number', get: (s) => s.uniqueChatters },
        { label: 'Сообщения', kind: 'number', get: (s) => s.messages },
        { label: 'Сообщений в час', kind: 'number', get: (s) => s.messagesPerHour },
      ],
    },
    {
      title: 'Поддержка',
      metrics: [
        { label: 'Донаты', kind: 'number', get: (s) => s.donationCount },
        { label: 'Сумма', kind: 'money', get: (s) => s.donationMinor },
        { label: 'В час', kind: 'money', get: (s) => s.perHourMinor },
        { label: 'Средний донат', kind: 'money', get: (s) => s.averageMinor },
      ],
    },
    { title: 'Эфир', metrics: [{ label: 'Длительность', kind: 'duration', get: (s) => s.durationMs }] },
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
      return hours ? `${hours} ч ${minutes % 60} мин` : `${minutes} мин`;
    }
    return typeof value === 'number' ? num(value, 1) : '—';
  };
  const deltaText = (metric: Metric, item: StreamComparisonItem): string => {
    if (!base) return '';
    const a = raw(metric, base),
      b = raw(metric, item);
    if (a === null || b === null) return '';
    if (metric.kind === 'ratio') {
      const diff = (b - a) * 100;
      if (Math.abs(diff) < 0.05) return '0 п.п.';
      return `${diff > 0 ? '+' : ''}${num(diff, 1)} п.п.`;
    }
    if (a === 0) {
      if (metric.kind === 'money') return (b > 0 ? '+' : '') + valueText(metric, item);
      const diff = b - a;
      return diff === 0 ? '0' : '+' + num(diff, 1);
    }
    const change = ((b - a) / Math.abs(a)) * 100;
    if (Math.abs(change) < 0.05) return '0%';
    return `${change > 0 ? '+' : ''}${num(change, 1)}%`;
  };
  const date = (timestamp: number) =>
    new Date(timestamp).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  const platformName = (platform: string) =>
    platform.toLowerCase() === 'twitch' ? 'Twitch' : platform.toLowerCase() === 'youtube' ? 'YouTube' : platform;
  const metadata = (item: StreamComparisonItem) =>
    [...item.platforms.map(platformName), ...item.categories].filter(Boolean).join(' · ') || 'Без категории';
  const title = (item: StreamComparisonItem) => item.title.trim() || 'Без названия';
  const pendingText = (item: StreamComparisonItem) =>
    item.pendingDonations > 0 ? `Донатов без пересчёта в ₽ — ${num(item.pendingDonations, 0)}` : '';
  const showDelta = (metric: Metric, item: StreamComparisonItem) =>
    !metric.noDelta &&
    !(metric.kind === 'money' && (base?.pendingDonations || 0) > 0) &&
    !(metric.kind === 'money' && item.pendingDonations > 0);
  const setBase = (item: StreamComparisonItem) => onbase(item.id);
</script>

<section class="stream-comparison" aria-label="Сравнение эфиров">
  <header class="comparison-heading">
    <div><p class="eyebrow">СРАВНЕНИЕ ЭФИРОВ</p><h2>Показатели стримов</h2></div>
    <button class="close" aria-label="Закрыть сравнение" onclick={onclose}>Закрыть</button>
  </header>
  <p class="comparison-note"
    >Участников определяем по присутствию в чате Twitch и сообщениям YouTube. Это не подтверждает просмотр видео.
    Сравниваем каждый эфир с первым выбранным. Время указано по Москве.</p
  >

  {#if !base || candidates.length === 0}
    <p class="empty">Выберите эфиры для сравнения.</p>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -- the labelled scroll region needs keyboard focus. -->
    <div class="desktop-table" role="region" aria-label="Таблица сравнения эфиров" tabindex="0">
      <table>
        <thead>
          <tr
            ><th class="metric-head" scope="col">Показатель</th>
            {#each items as item, i (item.id)}
              <th class:base-column={i === 0} scope="col">
                <div class="stream-head">
                  <span class="stream-title" title={title(item)}>{title(item)}</span>
                  <span class="stream-meta">{date(item.startedAt)}</span>
                  <span class="stream-tags" title={metadata(item)}>{metadata(item)}</span>
                  {#if pendingText(item)}<small class="pending-note">{pendingText(item)}</small>{/if}
                  {#if i === 0}<span class="base-tag">База</span><button
                      class="text-action"
                      onclick={() => onopen(item.id)}>Открыть эфир</button
                    >{:else}
                    <div class="head-actions"
                      ><button class="text-action" onclick={() => setBase(item)}>Сделать базой</button><button
                        class="text-action"
                        onclick={() => onopen(item.id)}>Открыть эфир</button
                      ></div
                    >
                  {/if}
                </div>
              </th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each groups as group}
            <tr class="group-row"><th colspan={items.length + 1}>{group.title}</th></tr>
            {#each group.metrics as metric}
              <tr class="metric-row"
                ><th scope="row">{metric.label}</th>
                {#each items as item, i (item.id)}
                  <td class:base-column={i === 0}>
                    <strong>{metric.baseDash && i === 0 ? '—' : valueText(metric, item)}</strong>
                    {#if i > 0 && showDelta(metric, item) && deltaText(metric, item)}<small class="delta"
                        >{deltaText(metric, item)}</small
                      >{/if}
                  </td>
                {/each}
              </tr>
            {/each}
          {/each}
        </tbody>
      </table>
    </div>

    <div class="mobile-pair">
      <div class="pair-toolbar">
        <label for="comparison-stream">Сравнить с базой</label>
        <select id="comparison-stream" bind:value={selectedId}>
          {#each candidates as item (item.id)}<option value={item.id}>{date(item.startedAt)} · {title(item)}</option
            >{/each}
        </select>
      </div>
      {#if selected}
        <div class="pair-heads">
          <article class="pair-head base-card"
            ><span class="base-tag">БАЗА</span><strong title={title(base)}>{title(base)}</strong><small
              >{date(base.startedAt)}</small
            ><small class="stream-tags">{metadata(base)}</small>{#if pendingText(base)}<small class="pending-note"
                >{pendingText(base)}</small
              >{/if}<button class="text-action" onclick={() => onopen(base.id)}>Открыть эфир</button></article
          >
          <article class="pair-head"
            ><span class="compare-tag">СРАВНЕНИЕ</span><strong title={title(selected)}>{title(selected)}</strong><small
              >{date(selected.startedAt)}</small
            ><small class="stream-tags">{metadata(selected)}</small>{#if pendingText(selected)}<small
                class="pending-note">{pendingText(selected)}</small
              >{/if}<button class="text-action" onclick={() => setBase(selected)}>Сделать базой</button><button
              class="text-action"
              onclick={() => onopen(selected.id)}>Открыть эфир</button
            ></article
          >
        </div>
        {#each groups as group}
          <section class="mobile-group"
            ><h3>{group.title}</h3>
            {#each group.metrics as metric}
              <article class="mobile-metric"
                ><span class="metric-name">{metric.label}</span><div class="pair-values"
                  ><div><small>База</small><strong>{metric.baseDash ? '—' : valueText(metric, base)}</strong></div><div
                    ><small>{title(selected)}</small><strong>{valueText(metric, selected)}</strong
                    >{#if showDelta(metric, selected) && deltaText(metric, selected)}<small class="delta"
                        >{deltaText(metric, selected)}</small
                      >{/if}</div
                  ></div
                ></article
              >
            {/each}
          </section>
        {/each}
      {/if}
    </div>
  {/if}
</section>

<style>
  .stream-comparison {
    min-width: 0;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
  }
  .comparison-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 18px;
    border-bottom: 1px solid var(--border);
  }
  .comparison-heading h2 {
    font-size: 19px;
    margin: 0;
  }
  .comparison-note {
    margin: 0;
    padding: 8px 18px;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
    border-bottom: 1px solid var(--border);
  }
  .eyebrow {
    color: var(--accent);
    font-size: 10px;
    letter-spacing: 0.12em;
    font-weight: 700;
    margin: 0 0 3px;
  }
  button {
    color: inherit;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 8px;
    min-height: 36px;
    padding: 6px 10px;
    font-size: 12px;
  }
  button:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
  button:focus-visible,
  select:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .desktop-table {
    overflow-x: auto;
    overscroll-behavior-inline: contain;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    min-width: 0;
  }
  thead th {
    text-align: left;
    vertical-align: top;
    font-weight: 400;
    padding: 14px 12px;
    border-bottom: 1px solid var(--border);
  }
  .metric-head,
  tbody tr > th:first-child {
    width: 190px;
  }
  .stream-head {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 5px;
  }
  .stream-title {
    font-weight: 650;
    font-size: 14px;
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  .stream-meta,
  .stream-tags {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .base-tag,
  .compare-tag {
    color: var(--accent);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
  }
  .head-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 3px;
  }
  .text-action {
    border: 0;
    min-height: 32px;
    padding: 3px 7px;
    color: var(--accent);
  }
  .group-row th {
    text-align: left;
    padding: 10px 12px 6px;
    color: var(--muted);
    font-size: 10px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    border-top: 1px solid var(--border);
  }
  .metric-row > th,
  .metric-row > td {
    padding: 8px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--border) 72%, transparent);
    vertical-align: top;
  }
  .metric-row > th {
    text-align: left;
    font-size: 12px;
    font-weight: 450;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .metric-row td strong {
    display: block;
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .base-column {
    background: color-mix(in srgb, var(--accent) 4%, transparent);
  }
  .delta {
    display: block;
    margin-top: 3px;
    color: var(--teal);
    font-size: 10px;
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  .pending-note {
    display: block;
    margin-top: 3px;
    color: #e8b976;
    font-size: 10px;
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  .empty {
    margin: 0;
    padding: 24px 18px;
    color: var(--muted);
    text-align: center;
  }

  .mobile-pair {
    display: none;
  }
  @media (max-width: 720px) {
    .desktop-table {
      display: none;
    }
    .mobile-pair {
      display: block;
      padding: 12px;
    }
    .comparison-heading {
      padding: 12px;
    }
    .comparison-heading h2 {
      font-size: 17px;
    }
    .comparison-note {
      padding: 8px 12px;
    }
    .pair-toolbar {
      display: grid;
      grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
      gap: 8px;
      align-items: center;
      margin-bottom: 10px;
    }
    .pair-toolbar label {
      min-width: 0;
      font-size: 11px;
      color: var(--muted);
    }
    .pair-toolbar select {
      width: 100%;
      min-width: 0;
      min-height: 42px;
      padding: 7px 28px 7px 9px;
      color: inherit;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 12px;
    }
    .pair-heads {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .pair-head {
      min-width: 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 5px;
      padding: 10px;
      border: 1px solid var(--border);
      border-radius: 9px;
    }
    .base-card {
      border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    }
    .pair-head strong {
      font-size: 12px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }
    .pair-head > small {
      color: var(--muted);
      font-size: 10px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }
    .pair-head button {
      align-self: stretch;
      text-align: left;
    }
    .mobile-group {
      margin-top: 14px;
    }
    .mobile-group h3 {
      margin: 0;
      padding: 8px 0 5px;
      font-size: 11px;
      color: var(--muted);
      letter-spacing: 0.08em;
      text-transform: uppercase;
      border-bottom: 1px solid var(--border);
    }
    .mobile-metric {
      padding: 9px 0;
      border-bottom: 1px solid color-mix(in srgb, var(--border) 72%, transparent);
    }
    .metric-name {
      display: block;
      color: var(--muted);
      font-size: 11px;
      margin-bottom: 6px;
      overflow-wrap: anywhere;
    }
    .pair-values {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .pair-values > div {
      min-width: 0;
    }
    .pair-values small {
      display: block;
      color: var(--muted);
      font-size: 9px;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .pair-values strong {
      display: block;
      margin-top: 2px;
      font-size: 13px;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .pair-values .delta {
      font-size: 9px;
    }
  }
  @media (max-width: 360px) {
    .mobile-pair {
      padding: 9px;
    }
    .comparison-heading {
      gap: 6px;
    }
    .comparison-heading h2 {
      font-size: 16px;
    }
    .close {
      padding-inline: 8px;
      font-size: 11px;
    }
    .pair-toolbar {
      grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr);
      gap: 6px;
    }
    .pair-head {
      padding: 8px;
    }
    .pair-head strong {
      font-size: 11px;
    }
  }
</style>
