import type { AnalyticsHistory } from './analytics-history.js';
import type { AnalyticsOptions } from './analytics.js';
import type { streamMetrics } from './stream-metrics.js';
import { minorPerHour } from './rates.js';

export interface StreamComparisonItem {
  id: string;
  startedAt: number;
  endedAt: number;
  title: string;
  categories: string[];
  platforms: string[];
  durationMs: number;
  audience: number;
  core: number;
  overlap: number[];
  common: number;
  absentFromBase: number;
  viewers: ReturnType<typeof streamMetrics>['viewers'];
  uniqueChatters: number;
  messages: number;
  messagesPerHour: number | null;
  donationCount: number;
  donationMinor: string | null;
  perHourMinor: string | null;
  averageMinor: string | null;
  pendingDonations: number;
}
export interface StreamComparisonResult {
  items: StreamComparisonItem[];
}
export type ComparisonSettings = Pick<
  AnalyticsOptions,
  | 'coreWindowDays'
  | 'regularThresholdPercent'
  | 'chatWindowMinutes'
  | 'timezone'
  | 'excludedLogins'
  | 'ownerId'
  | 'youtubeAccount'
>;

/** Compute all pairwise counts in one pass so switching baseline requires no other report or audience IDs on the client. */
export function compareStreams(
  history: Pick<AnalyticsHistory, 'query'>,
  ids: string[],
  sessions: Record<string, unknown>[],
  settings: ComparisonSettings,
): StreamComparisonResult | { preparing: true } {
  const ordered = ids.map((id) => {
    const row = sessions.find((session) => session.id === id);
    if (!row) throw Error('SESSION_NOT_FOUND');
    if (row.ended_at_ms === null) throw Error('SESSION_ACTIVE');
    if (Number(row.started_at_ms) >= Number(row.ended_at_ms)) throw Error('INVALID_SESSION_COMPARISON');
    return row;
  });
  const items: StreamComparisonItem[] = [];
  const attendance = new Map<string, number>();
  for (const row of ordered) {
    const id = String(row.id),
      endedAt = Number(row.ended_at_ms);
    const report = history.query({
      ...settings,
      rollingCore: true,
      sessionId: id,
      fromMs: 0,
      toMs: endedAt,
      source: 'all',
      category: '',
    });
    if (report.preparing) return { preparing: true };
    const stream = report.streamComparison.find((s) => s.id === id);
    if (!stream) throw Error('INVALID_SESSION_COMPARISON');
    const people = report.audience.filter((p) => p.attendanceSessionIds.includes(id)).map((p) => p.id);
    const index = items.length;
    const overlap = Array<number>(ordered.length).fill(0);
    overlap[index] = people.length;
    for (const person of people) {
      const seen = attendance.get(person) ?? 0;
      for (let j = 0; j < index; j++)
        if (seen & (1 << j)) {
          overlap[j] = overlap[j]! + 1;
          items[j]!.overlap[index] = overlap[j]!;
        }
      attendance.set(person, seen | (1 << index));
    }
    const common = overlap[0]!;
    // Use the event ledger just like history, including tips attributed to a stream without a known timestamp.
    const donationCount = Number(row.donationCount),
      pendingDonations = Number(row.pendingDonations);
    const donationMinor = (row.donationTotals as Record<string, string>).RUB ?? (donationCount ? null : '0');
    const count = BigInt(donationCount - pendingDonations);
    const durationMs = Number(row.durationMs);
    items.push({
      id,
      startedAt: stream.startedAt,
      endedAt,
      title: String(row.primaryTitle || stream.title),
      categories: stream.categories,
      platforms: row.platforms as string[],
      durationMs,
      audience: people.length,
      core: stream.core,
      overlap,
      common,
      absentFromBase: people.length - common,
      viewers: stream.viewers,
      uniqueChatters: stream.uniqueChatters,
      messages: stream.messages,
      messagesPerHour: stream.messagesPerHour,
      donationCount,
      pendingDonations,
      donationMinor,
      perHourMinor: donationMinor === null ? null : minorPerHour(donationMinor, durationMs),
      averageMinor: donationMinor === null || !count ? null : ((BigInt(donationMinor) + count / 2n) / count).toString(),
    });
  }
  return { items };
}
