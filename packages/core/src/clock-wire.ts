import type { ClockActivity } from './clock-activity.js';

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
];
export function packClockActivity(rows: ClockActivity[]): PackedClockActivity[] {
  return rows.map((row) => [
    row.day,
    row.minute,
    row.totals,
    row.durations,
    row.botTotals ?? null,
    row.donationAmounts ?? null,
    row.knownViewerTotal ?? null,
    row.knownViewerDuration ?? null,
    row.partialViewerDuration ?? null,
  ]);
}
export function unpackClockActivity(rows: PackedClockActivity[]): ClockActivity[] {
  return rows.map(([day, minute, totals, durations, bots, money, knownTotal, knownDuration, partialDuration]) => ({
    day,
    minute,
    totals,
    durations,
    ...(bots === null ? {} : { botTotals: bots }),
    ...(money === null ? {} : { donationAmounts: money }),
    ...(knownTotal === null ? {} : { knownViewerTotal: knownTotal }),
    ...(knownDuration === null ? {} : { knownViewerDuration: knownDuration }),
    ...(partialDuration === null ? {} : { partialViewerDuration: partialDuration }),
  }));
}
