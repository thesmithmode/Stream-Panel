import type { AnalyticsOptions, audienceAnalytics } from './analytics.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { InsightCard } from './insights.js';
import type { TimeAudienceSummary } from './time-audience.js';
export type Session = {
  id: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  revision: number;
  members?: string;
};
export type Report = ReturnType<typeof audienceAnalytics> & {
  coreRoster?: string[];
  streamPreview?: true;
  streamRange?: { first: number; last: number; total: number };
  insights?: InsightCard[];
  clockBuckets?: ClockBucket[];
  clockRevision?: string;
  clockSelection?: { day: string; resolution: number };
  aggregate?: boolean;
  preparing?: boolean;
  ready?: number;
  total?: number;
  stage?: string;
  audiencePage?: { total: number; offset: number; limit: number };
  clockVisitors?: ReturnType<AnalyticsWorkspace<Person>['clockPage']>;
};
export type ClockResponse = {
  filters: Report['filters'];
  clockVisitors?: ReturnType<AnalyticsWorkspace<Person>['clockPage']>;
  clockPages?: ReturnType<AnalyticsWorkspace<Person>['clockPages']>;
  preparing?: boolean;
  ready?: number;
  total?: number;
  stage?: string;
};
export type Person = Report['audience'][number] & {
  sessionCount: number;
  attendanceCount: number;
  coreAttendanceCount: number;
  activityMinutes: number;
  detailAvailable?: boolean;
};
export type Stream = Report['streamComparison'][number];
export type Category = Report['categories'][number];
export type Hour = Report['hours'][number];
export type Progress = {
  preparing: true;
  ready: number;
  total: number;
};
export type ClockBucket = TimeAudienceSummary;

const days = ['all', 'weekdays', 'weekends', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
function compactClock(value: Report, options: AnalyticsOptions): Report {
  if (options.clockCompact) {
    const day = options.clockDay ?? 'all',
      resolution = options.clockResolution ?? 15;
    value = {
      ...value,
      clockSelection: { day, resolution },
      clockBuckets: (value.clockBuckets ?? []).filter(
        (b) => (b.day === day && b.resolution === resolution) || (b.resolution === 60 && days.slice(3).includes(b.day)),
      ),
    };
  }
  return value;
}
export function reportPage(
  value: Report,
  workspace: AnalyticsWorkspace<Person> | undefined,
  options: AnalyticsOptions,
): Report {
  // Project before cloning or crossing the worker boundary. The complete cached
  // report stays available for every day/resolution and legacy API clients.
  value = compactClock(value, options);
  if (options.panel && options.panel !== 'audience') return reportProjection(value, options);
  if (!workspace)
    return reportProjection(
      options.attendanceOnly
        ? { ...value, audience: value.audience.filter((person) => person.attendanceSessionIds.length > 0) }
        : value,
      options,
    );
  const page = workspace.people.page(
    options.audienceOffset ?? 0,
    options.audienceSearch ?? '',
    options.audienceSort ?? 'core',
    options.audienceCoreOnly ?? false,
    100,
    options.attendanceOnly ?? false,
  );
  return reportProjection(
    {
      ...value,
      audience: page.items,
      ...(workspace.people.size > 100
        ? { audiencePage: { total: page.total, offset: page.offset, limit: page.limit } }
        : {}),
      ...(options.clockMinute !== undefined
        ? {
            clockVisitors: workspace.clockPage(
              options.clockDay ?? 'all',
              options.clockMinute,
              options.clockResolution ?? 60,
              options.clockOffset ?? 0,
            ),
          }
        : {}),
    },
    options,
  );
}
export function clockResult(
  value: Report,
  workspace: AnalyticsWorkspace<Person> | undefined,
  options: AnalyticsOptions,
): ClockResponse {
  const day = options.clockDay ?? 'all',
    minute = options.clockMinute ?? 0,
    resolution = options.clockResolution ?? 60;
  return {
    filters: value.filters,
    ...(options.clockBatch
      ? { clockPages: workspace?.clockPages(day, minute, resolution) ?? [] }
      : {
          clockVisitors: workspace?.clockPage(day, minute, resolution, options.clockOffset ?? 0) ?? {
            items: [],
            total: 0,
            offset: options.clockOffset ?? 0,
            limit: 100,
          },
        }),
  };
}
function selectStreams(
  all: Report['streamComparison'],
  panel: NonNullable<AnalyticsOptions['panel']>,
  options: AnalyticsOptions,
) {
  let streams = all;
  if (options.streamOffset !== undefined)
    streams = all
      .slice()
      .reverse()
      .slice(options.streamOffset, options.streamOffset + (options.streamLimit ?? 7));
  else if (panel === 'dynamics')
    streams = all.filter(
      (s) =>
        s.startedAt >= (options.streamFrom ?? options.toMs - 31 * 86400000) &&
        s.startedAt < (options.streamTo ?? options.toMs),
    );
  return streams;
}
export function reportProjection(report: Report, options: AnalyticsOptions): Report {
  if (!options.panel || report.preparing) return report;
  const panel = options.panel,
    all = report.streamComparison;
  const streamRange = {
    first: all[0]?.startedAt ?? options.fromMs,
    last: all.at(-1)?.startedAt ?? options.toMs,
    total: all.length,
  };
  const streams = selectStreams(all, panel, options);
  return {
    ...report,
    streamRange,
    timeline: [],
    sessions: [],
    youtubeReport: null,
    audience: panel === 'audience' ? report.audience : [],
    streamComparison: panel === 'dynamics' ? streams : [],
    insights: panel === 'dynamics' ? (report.insights ?? []) : [],
    activityClock: panel === 'time' ? report.activityClock : [],
    activityWindows: [],
    clockBuckets: panel === 'time' ? (report.clockBuckets ?? []) : [],
    hours: panel === 'time' ? report.hours : [],
    categories: panel === 'dynamics' ? report.categories : [],
  };
}
