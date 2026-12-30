import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import type { AnalyticsOptions } from './analytics.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { HistoryFold } from './history-fold.js';
import type { HistoryTimeline } from './history-timeline.js';
import type { InsightAccumulator, InsightCard } from './insights.js';
import type { ClockActivity } from './clock-activity.js';
import type {
  Report,
  Person,
  Session,
  Category,
  Hour,
  Stream,
  ClockBucket,
  Progress,
} from './analytics-history-presentation.js';
import { timePatterns } from './time-patterns.js';
import { currencyRates } from './rates.js';
import { donationTiming } from './donation-statistics.js';
type AggregateInput = {
  db: Database.Database;
  statement: (sql: string) => Database.Statement;
  options: AnalyticsOptions;
  sessions: Session[];
  sample: Report;
  validation: Report;
  workspace: AnalyticsWorkspace<Person>;
  daily: HistoryTimeline;
  streams: Stream[];
  categoryRows: Map<string, Category>;
  categories: Map<string, { id: string; name: string }>;
  clockRows: Map<string, ClockBucket>;
  hours: Map<string, Hour>;
  activityClock: Map<string, ClockActivity>;
  summary: Report['summary'];
  composition: Report['composition'];
  insights: InsightCard[];
};
export function* collectAggregateInsights(
  insightBuilder: InsightAccumulator | undefined,
  sliceStart: number,
  processed: number,
  total: number,
): Generator<Progress, InsightCard[], void> {
  const insights: InsightCard[] = [];
  if (insightBuilder)
    for (const card of insightBuilder.find()) {
      if (card) insights.push(card);
      if (performance.now() - sliceStart > 250) {
        yield { preparing: true, ready: processed, total: total * 2 };
        sliceStart = performance.now();
      }
    }
  insights.sort(
    (a, b) =>
      b.score - a.score ||
      (a.personName ?? '').localeCompare(b.personName ?? '', 'ru', { numeric: true }) ||
      a.id.localeCompare(b.id),
  );
  return insights;
}
function outputCategories(categoryRows: Map<string, Category>, workspace: AnalyticsWorkspace<Person>) {
  return [...categoryRows.values()].map((row) => ({
    ...row,
    ...workspace.categoryCounts(row.id),
    meanOnline: row.viewerKnownMinutes ? row.viewerTotal / row.viewerKnownMinutes : null,
    viewerCoverageRatio: row.minutes ? row.viewerKnownMinutes / row.minutes : null,
    donationsPerHourMinor: currencyRates(row.donationTotals, Math.round(row.minutes * 60000)),
    messagesPerHour: row.minutes ? (row.messages * 60) / row.minutes : 0,
    observedPerMinute: row.minutes ? row.observedMinutes / row.minutes : 0,
    observedPerKnownMinute: row.observedKnownMinutes ? row.observedMinutes / row.observedKnownMinutes : null,
    coverageRatio: row.minutes ? row.observedKnownMinutes / row.minutes : null,
  }));
}
export function assembleAggregate(input: AggregateInput): Report {
  const {
    db,
    statement,
    options,
    sessions,
    sample,
    validation,
    workspace,
    daily,
    streams,
    categoryRows,
    categories,
    clockRows,
    hours,
    activityClock,
    summary,
    composition,
    insights,
  } = input;
  const audience = workspace.people.page().items;
  const categoryResults = outputCategories(categoryRows, workspace);
  for (const row of clockRows.values()) {
    // Exact membership is retained in the workspace, not duplicated into
    // every resolution/day bucket. Resolve only the selected interval.
    row.peopleDeferred = true;
    row.averageAudience = row.airtimeMs ? row.personTimeMs / row.airtimeMs : null;
  }
  const youtube =
    options.source !== 'twitch' && options.youtubeAccount
      ? (statement("SELECT payload_json,updated_at_ms FROM youtube_snapshots WHERE account_id=? AND key='report'").get(
          options.youtubeAccount,
        ) as
          | {
              payload_json: string;
              updated_at_ms: number;
            }
          | undefined)
      : undefined;
  return {
    ...sample,
    insights: options.includeInsights ? insights : [],
    activityClock: [...activityClock.values()],
    youtubeReport: youtube ? { data: JSON.parse(youtube.payload_json), updatedAt: youtube.updated_at_ms } : null,
    aggregate: true,
    filters: { ...validation.filters, fromMs: options.fromMs, toMs: options.toMs },
    activityWindows: [],
    timeline: daily.values(),
    breaks: [],
    sessions: [sessions[0]!],
    audience,
    categories: categoryResults,
    availableCategories: [...categories.values()],
    streamComparison: streams,
    clockBuckets: [...clockRows.values()],
    hours: [...hours.values()],
    patterns: timePatterns([...hours.values()]),
    summary,
    composition,
    donationTiming: donationTiming(
      db,
      options.fromMs,
      options.toMs,
      options.timezone ?? 'Europe/Moscow',
      options.category,
    ),
  };
}

export function foldedStreamComparison(fold: HistoryFold, people: AnalyticsWorkspace<Person>['people']): Stream[] {
  const seen = new Set<string>();
  return fold.streams.map(({ row, visitors }) => {
    const newInPeriod = visitors.filter((id) => !seen.has(id)).length;
    visitors.forEach((id) => seen.add(id));
    return {
      ...row,
      core: visitors.filter((id) => people.get(id)?.core).length,
      newInPeriod,
      returning: visitors.length - newInPeriod,
    };
  });
}

export function updateStreamComparison(stream: Stream, report: Report, people: AnalyticsWorkspace<Person>['people']) {
  const visitors = report.audience.filter((person) => person.attendanceSessionIds.length).map((person) => person.id);
  stream.core = visitors.filter((id) => people.get(id)?.core).length;
  stream.newInPeriod = visitors.filter((id) => people.firstVisit(id)).length;
  stream.returning = visitors.length - stream.newInPeriod;
}
