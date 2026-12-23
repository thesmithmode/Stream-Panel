<script lang="ts">
  import EmptyCalendarMonth from './EmptyCalendarMonth.svelte';
  import { calendarDayMs, shiftCalendarMonth, type CalendarDay } from '../../../packages/core/src/stream-calendar';
  let {
    day,
    counts,
    failed,
    onday,
    onmonth,
    onopen,
  }: {
    day: string;
    counts: CalendarDay[] | null;
    failed: boolean;
    onday: (day: string) => void;
    onmonth: (month: string) => void;
    onopen: (id: string) => void;
  } = $props();
  const month = $derived(day.slice(0, 7));
  const first = $derived(Date.parse(month + '-01T00:00:00Z'));
  const previous = $derived(shiftCalendarMonth(month, -1));
  const next = $derived(shiftCalendarMonth(month, 1));
  const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const dayFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const tally = $derived(new Map(counts?.map(({ day, count }) => [day, count])));
  // The API returns only active days, ordered by the UTC+3 start date.
  const recent = $derived(counts?.toReversed() ?? []);
  const total = $derived(recent.reduce((n, item) => n + item.count, 0));
  const cells = $derived.by(() => {
    const lead = (new Date(first).getUTCDay() + 6) % 7;
    const days = new Date(first);
    days.setUTCMonth(days.getUTCMonth() + 1, 0);
    const length = days.getUTCDate();
    return Array.from({ length: Math.ceil((lead + length) / 7) * 7 }, (_, i) => {
      const offset = i - lead;
      return offset < 0 || offset >= length
        ? null
        : new Date(first + offset * calendarDayMs).toISOString().slice(0, 10);
    });
  });
</script>

<div class="calendar" aria-label="Календарь стримов, МСК">
  <div class="calendar-month">
    <button
      type="button"
      aria-label="Предыдущий месяц"
      disabled={!previous}
      onclick={() => previous && onmonth(previous)}>‹</button
    >
    <h2>{monthFormat.format(first)}</h2>
    <button type="button" aria-label="Следующий месяц" disabled={!next} onclick={() => next && onmonth(next)}>›</button>
  </div>
  <div class="month-summary">
    {#if counts}
      {#if recent.length}
        <div class="month-facts">Эфиров: <strong>{total}</strong> · активных дней: {recent.length}</div>
        <select
          aria-label="Дни с эфирами"
          value={tally.has(day) ? day : ''}
          onchange={(event) => onday(event.currentTarget.value)}
        >
          <option value="" disabled>Выбрать день с эфиром</option>
          {#each recent as item (item.day)}
            <option value={item.day}
              >{dayFormat.format(Date.parse(item.day + 'T00:00:00Z'))} · эфиров: {item.count}</option
            >
          {/each}
        </select>
      {:else}
        {#key day}<EmptyCalendarMonth {onopen} />{/key}
      {/if}
    {:else if !failed}
      <span role="status">Загружаем календарь…</span>
    {/if}
  </div>
  <div class="calendar-grid">
    {#each weekdays as weekday (weekday)}<span class="weekday" aria-hidden="true">{weekday}</span>{/each}
    {#each cells as date, index (index)}
      {#if date}
        {@const count = tally.get(date) ?? 0}
        <button
          type="button"
          aria-label={dayFormat.format(Date.parse(date + 'T00:00:00Z')) +
            (counts ? (count ? `, эфиров: ${count}` : ', без эфиров') : '')}
          aria-pressed={day === date}
          onclick={() => onday(date)}
        >
          <span class="day-number">{Number(date.slice(-2))}</span>
          {#if count === 1}<span class="day-dot" aria-hidden="true"></span>{:else if count > 1}<span
              class="day-tally"
              aria-hidden="true">{count}</span
            >{/if}
        </button>
      {:else}<span></span>{/if}
    {/each}
  </div>
</div>

<style>
  .calendar {
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    padding: 8px;
    margin-bottom: 12px;
  }
  .calendar-month {
    display: grid;
    grid-template-columns: 44px 1fr 44px;
    align-items: center;
    text-align: center;
  }
  h2 {
    font-size: 16px;
  }
  h2::first-letter {
    text-transform: uppercase;
  }
  button {
    min-height: 44px;
    border: 0;
    border-radius: 8px;
    background: transparent;
  }
  .calendar-month button {
    color: var(--accent);
    font-size: 25px;
  }
  .month-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 12px;
    flex-wrap: wrap;
    margin: 4px 0 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .month-facts strong {
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  .month-summary select {
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    min-height: 44px;
    padding: 0 7px;
  }
  .calendar-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    text-align: center;
  }
  .weekday {
    padding: 8px 0;
    color: var(--muted);
    font-size: 13px;
  }
  .calendar-grid button {
    display: grid;
    width: 100%;
    min-width: 0;
    padding: 0;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 18px 12px;
    align-content: center;
    justify-items: center;
    gap: 1px;
    font-size: 14px;
  }
  .day-number {
    grid-row: 1;
    line-height: 18px;
    font-variant-numeric: tabular-nums;
  }
  .day-dot,
  .day-tally {
    grid-row: 2;
    grid-column: 1;
  }
  button:hover:not(:disabled),
  button[aria-pressed='true'] {
    background: color-mix(in srgb, var(--accent) 19%, var(--surface));
  }
  .day-dot {
    align-self: center;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent);
  }
  .day-tally {
    color: var(--accent);
    font-size: 11px;
    line-height: 1;
  }
</style>
