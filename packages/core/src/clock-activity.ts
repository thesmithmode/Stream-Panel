import { dateTimeFormatter } from './date-time-formatter.js';
import { matchesActivityDay } from './time-audience.js';
export const clockMetrics = [
  'viewers',
  'twitchViewers',
  'youtubeViewers',
  'messages',
  'twitchMessages',
  'youtubeMessages',
  'donations',
] as const;
export type ClockMetric = (typeof clockMetrics)[number];
export type ClockViewMetric = ClockMetric | 'watchHours' | 'twitchWatchHours' | 'youtubeWatchHours';
type Signal = {
  botViewers?: number;
  botTwitchViewers?: number;
  botYoutubeViewers?: number;
  botMessages?: number;
  botTwitchMessages?: number;
  botYoutubeMessages?: number;
  donationAmounts?: Record<string, string>;
  at: number;
  isBreak?: boolean;
  viewersPartial?: boolean;
} & Partial<Record<ClockMetric, number | null>>;
export interface ClockActivity {
  botTotals?: number[];
  day: string;
  minute: number;
  totals: number[];
  durations: number[];
  donationAmounts?: Record<string, string>;
  knownViewerTotal?: number;
  knownViewerDuration?: number;
  partialViewerDuration?: number;
  partialBotViewerTotal?: number;
}
function accumulateViewers(row: ClockActivity, point: Signal, duration: number) {
  if (point.viewers == null) return;
  row.knownViewerTotal = (row.knownViewerTotal ?? 0) + point.viewers * duration;
  row.knownViewerDuration = (row.knownViewerDuration ?? 0) + duration;
  if (!point.viewersPartial) return;
  row.partialViewerDuration = (row.partialViewerDuration ?? 0) + duration;
  if (point.botViewers) row.partialBotViewerTotal = (row.partialBotViewerTotal ?? 0) + point.botViewers * duration;
}
/** Preserve numerators and exposure so merging streams never averages averages. */
export function clockActivity(
  points: Signal[],
  windows: { from: number; to: number }[],
  timezone: string,
): ClockActivity[] {
  const rows = new Map<string, ClockActivity>();
  const clock = dateTimeFormatter('ru-RU', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  for (const point of points) {
    if (point.isBreak) continue;
    const duration = windows.reduce(
      (n, w) => n + Math.max(0, Math.min(point.at + 60000, w.to) - Math.max(point.at, w.from)),
      0,
    );
    if (!duration) continue;
    const parts = clock.formatToParts(point.at),
      day = parts.find((p) => p.type === 'weekday')!.value,
      minute =
        Number(parts.find((p) => p.type === 'hour')!.value) * 60 +
        Number(parts.find((p) => p.type === 'minute')!.value),
      key = `${day}:${minute}`;
    let row = rows.get(key);
    if (!row) {
      row = { day, minute, totals: Array(clockMetrics.length).fill(0), durations: Array(clockMetrics.length).fill(0) };
      rows.set(key, row);
    }
    accumulateViewers(row, point, duration);
    if (point.donationAmounts)
      for (const [currency, amount] of Object.entries(point.donationAmounts)) {
        row.donationAmounts ??= {};
        row.donationAmounts[currency] = (BigInt(row.donationAmounts[currency] ?? '0') + BigInt(amount)).toString();
      }
    clockMetrics.forEach((metric, i) => {
      const botKey = ('bot' + metric[0]!.toUpperCase() + metric.slice(1)) as keyof Signal;
      const bot = Number(point[botKey] ?? 0);
      row!.botTotals ??= Array(clockMetrics.length).fill(0);
      row!.botTotals[i]! += metric.endsWith('Messages') || metric === 'messages' ? bot : bot * duration;
      const value = metric === 'donations' ? (point.donations ?? 0) : point[metric];
      if (value == null || (metric === 'viewers' && point.viewersPartial)) return;
      row!.totals[i]! +=
        metric.endsWith('Messages') || metric === 'messages' || metric === 'donations' ? value : value * duration;
      row!.durations[i]! += duration;
    });
  }
  return [...rows.values()];
}
function mergeViewerExposure(prior: ClockActivity, row: ClockActivity) {
  prior.knownViewerTotal =
    (prior.knownViewerTotal ?? prior.totals[0] ?? 0) + (row.knownViewerTotal ?? row.totals[0] ?? 0);
  prior.knownViewerDuration =
    (prior.knownViewerDuration ?? prior.durations[0] ?? 0) + (row.knownViewerDuration ?? row.durations[0] ?? 0);
  prior.partialViewerDuration = (prior.partialViewerDuration ?? 0) + (row.partialViewerDuration ?? 0);
  if (row.partialBotViewerTotal !== undefined)
    prior.partialBotViewerTotal = (prior.partialBotViewerTotal ?? 0) + row.partialBotViewerTotal;
}
export function mergeClockActivity(rows: ClockActivity[], merged = new Map<string, ClockActivity>()): ClockActivity[] {
  for (const row of rows) {
    const key = `${row.day}:${row.minute}`,
      prior = merged.get(key);
    if (prior) {
      mergeViewerExposure(prior, row);
      row.totals.forEach((n, i) => (prior.totals[i] = (prior.totals[i] ?? 0) + n));
      prior.botTotals ??= Array(clockMetrics.length).fill(0);
      row.botTotals?.forEach((n, i) => (prior.botTotals![i] = (prior.botTotals![i] ?? 0) + n));
      row.durations.forEach((n, i) => (prior.durations[i] = (prior.durations[i] ?? 0) + n));
      if (row.donationAmounts) {
        prior.donationAmounts ??= {};
        for (const [currency, amount] of Object.entries(row.donationAmounts))
          prior.donationAmounts[currency] = (
            BigInt(prior.donationAmounts[currency] ?? '0') + BigInt(amount)
          ).toString();
      }
    } else
      merged.set(key, {
        ...row,
        totals: [...row.totals],
        ...(row.botTotals ? { botTotals: [...row.botTotals] } : {}),
        durations: [...row.durations],
        ...(row.donationAmounts ? { donationAmounts: { ...row.donationAmounts } } : {}),
      });
  }
  return [...merged.values()];
}
function clockExposure(row: ClockActivity, index: number, includePartial: boolean) {
  const known = includePartial && index === 0;
  const total = row.totals[index] ?? 0;
  const duration = row.durations[index] ?? 0;
  return {
    total: known ? (row.knownViewerTotal ?? total) : total,
    duration: known ? (row.knownViewerDuration ?? duration) : duration,
    botTotal: (row.botTotals?.[index] ?? 0) - (!known && index === 0 ? (row.partialBotViewerTotal ?? 0) : 0),
    partial: known && (row.partialViewerDuration ?? 0) > 0,
  };
}
export function clockActivitySeries(
  rows: ClockActivity[],
  metric: ClockViewMetric,
  resolution: number,
  day = 'all',
  includePartial = false,
) {
  const watchMetrics: Partial<Record<ClockViewMetric, ClockMetric>> = {
    watchHours: 'viewers',
    twitchWatchHours: 'twitchViewers',
    youtubeWatchHours: 'youtubeViewers',
  };
  const watchMetric = watchMetrics[metric];
  const step = [1, 5, 15, 30, 60].includes(resolution) ? resolution : 60,
    index = clockMetrics.indexOf(watchMetric ?? (metric as ClockMetric)),
    messages = metric === 'messages' || metric.endsWith('Messages') || metric === 'donations';
  const buckets = Array.from({ length: 1440 / step }, (_, i) => ({
    minute: i * step,
    total: 0,
    botTotal: 0,
    duration: 0,
    partial: false,
  }));
  for (const row of rows) {
    if (!matchesActivityDay(day, row.day)) continue;
    const bucket = buckets[Math.floor(row.minute / step)]!;
    const exposure = clockExposure(row, index, includePartial);
    bucket.botTotal += exposure.botTotal;
    bucket.total += exposure.total;
    bucket.duration += exposure.duration;
    bucket.partial ||= exposure.partial;
  }
  return buckets.map((b) => ({
    ...b,
    botValue: b.duration
      ? watchMetric
        ? b.botTotal / 3600000
        : (b.botTotal / b.duration) * (messages ? 3600000 : 1)
      : 0,
    value: b.duration ? (watchMetric ? b.total / 3600000 : (b.total / b.duration) * (messages ? 3600000 : 1)) : null,
  }));
}

/** Sum exact minor units before dividing by actual airtime; currencies never mix. */
export function clockDonationSeries(rows: ClockActivity[], currency: string, resolution: number, day = 'all') {
  const step = [1, 5, 15, 30, 60].includes(resolution) ? resolution : 60,
    index = clockMetrics.indexOf('donations');
  const buckets = Array.from({ length: 1440 / step }, (_, i) => ({ minute: i * step, totalMinor: 0n, duration: 0 }));
  for (const row of rows) {
    if (!matchesActivityDay(day, row.day)) continue;
    const b = buckets[Math.floor(row.minute / step)]!;
    b.totalMinor += BigInt(row.donationAmounts?.[currency] ?? '0');
    b.duration += row.durations[index] ?? 0;
  }
  return buckets.map((b) => ({
    minute: b.minute,
    total: Number(b.totalMinor) / 100,
    duration: b.duration,
    value: b.duration ? (Number(b.totalMinor) * 36000) / b.duration : null,
  }));
}
/** Readable numeric ticks change only the axis, never the measurements. */
export function clockAxis(maximum: number) {
  const peak = maximum > 0 ? maximum : 1,
    rough = peak / 4,
    power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough)!,
    maximumTick = Math.ceil(peak / step) * step;
  return Array.from({ length: Math.round(maximumTick / step) + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

/** Lossless negotiated wire format: retain minute precision, partial data and exact money. */
export type PackedClockActivity = [
  string,
  number,
  number[],
  number[],
  number[] | null,
  Record<string, string> | null,
  number | null,
  number | null,
  number | null,
  (number | null)?,
];
export function packClockActivity(rows: ClockActivity[]): PackedClockActivity[] {
  return rows.map((row) => {
    const packed: PackedClockActivity = [
      row.day,
      row.minute,
      row.totals,
      row.durations,
      row.botTotals ?? null,
      row.donationAmounts ?? null,
      row.knownViewerTotal ?? null,
      row.knownViewerDuration ?? null,
      row.partialViewerDuration ?? null,
    ];
    if (row.partialBotViewerTotal != null) packed[9] = row.partialBotViewerTotal;
    return packed;
  });
}
export function unpackClockActivity(rows: PackedClockActivity[]): ClockActivity[] {
  return rows.map(
    ([day, minute, totals, durations, bots, money, knownTotal, knownDuration, partialDuration, partialBotTotal]) => ({
      day,
      minute,
      totals,
      durations,
      ...(bots === null ? {} : { botTotals: bots }),
      ...(money === null ? {} : { donationAmounts: money }),
      ...(knownTotal === null ? {} : { knownViewerTotal: knownTotal }),
      ...(knownDuration === null ? {} : { knownViewerDuration: knownDuration }),
      ...(partialDuration === null ? {} : { partialViewerDuration: partialDuration }),
      ...(partialBotTotal == null ? {} : { partialBotViewerTotal: partialBotTotal }),
    }),
  );
}
