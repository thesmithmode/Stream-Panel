import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { AnalyticsOptions } from './analytics.js';
import type { Report, Person, ClockResponse, Progress } from './analytics-history-presentation.js';
import { AnalyticsWorkspace } from './analytics-workspace.js';
import type { AnalyticsReportCache } from './analytics-report-cache.js';
import type { ReportMemory } from './report-memory.js';
import { clockResult, reportPage } from './analytics-history-presentation.js';
import { donationTiming } from './donation-statistics.js';
type Memory = ReportMemory<Report, AnalyticsWorkspace<Person>>;
type Context = {
  db: Database.Database;
  statement: (sql: string) => Database.Statement;
  completed: Memory;
  reportCache: AnalyticsReportCache<Report>;
};
type Input = {
  options: AnalyticsOptions;
  historical: boolean;
  clockOnly: boolean;
  live: boolean;
  fingerprint: string;
  liveRevision: string;
  output: (value: Report) => Report;
};
function memoryHit(
  context: Context,
  input: Input,
  cached: NonNullable<ReturnType<Memory['get']>>,
): Report | ClockResponse {
  const { options, fingerprint, clockOnly, output } = input;
  const workspace = cached.savedKey ? new AnalyticsWorkspace<Person>(context.db, cached.savedKey) : cached.workspace;
  try {
    if (clockOnly)
      return clockResult(
        { ...cached.value, filters: { ...cached.value.filters, fromMs: options.fromMs, toMs: options.toMs } },
        workspace,
        options,
      );
    context.completed.touch(fingerprint);
    const youtube =
      options.source !== 'twitch' && options.youtubeAccount
        ? (context
            .statement("SELECT payload_json,updated_at_ms FROM youtube_snapshots WHERE account_id=? AND key='report'")
            .get(options.youtubeAccount) as { payload_json: string; updated_at_ms: number } | undefined)
        : undefined;
    return output(
      structuredClone(
        reportPage(
          {
            ...cached.value,
            filters: { ...cached.value.filters, fromMs: options.fromMs, toMs: options.toMs },
            youtubeReport: youtube
              ? { data: JSON.parse(youtube.payload_json), updatedAt: youtube.updated_at_ms }
              : null,
            donationTiming:
              options.panel === 'audience'
                ? cached.value.donationTiming
                : donationTiming(
                    context.db,
                    options.fromMs,
                    options.toMs,
                    options.timezone ?? 'Europe/Moscow',
                    options.category,
                  ),
          },
          workspace,
          options,
        ),
      ),
    );
  } finally {
    if (cached.savedKey) workspace?.dispose();
  }
}
function savedHit(context: Context, input: Input, saved: Report): Report | ClockResponse {
  const { options, fingerprint, clockOnly, output } = input;
  // Rolling requests with unchanged effective stream bounds reuse the
  // decoded report after restart, too. Saved membership is checked on
  // every hit: durable eviction must never turn a cached page empty.
  context.completed.set(fingerprint, saved, { savedKey: fingerprint });
  const workspace = new AnalyticsWorkspace<Person>(context.db, fingerprint);
  try {
    const value = { ...saved, filters: { ...saved.filters, fromMs: options.fromMs, toMs: options.toMs } };
    if (clockOnly) return clockResult(value, workspace, options);
    const youtube =
      options.source !== 'twitch' && options.youtubeAccount
        ? (context
            .statement("SELECT payload_json,updated_at_ms FROM youtube_snapshots WHERE account_id=? AND key='report'")
            .get(options.youtubeAccount) as { payload_json: string; updated_at_ms: number } | undefined)
        : undefined;
    return output(
      reportPage(
        {
          ...value,
          youtubeReport: youtube ? { data: JSON.parse(youtube.payload_json), updatedAt: youtube.updated_at_ms } : null,
          donationTiming:
            options.panel === 'audience'
              ? saved.donationTiming
              : donationTiming(
                  context.db,
                  options.fromMs,
                  options.toMs,
                  options.timezone ?? 'Europe/Moscow',
                  options.category,
                ),
        },
        workspace,
        options,
      ),
    );
  } finally {
    workspace.dispose();
  }
}
export function cachedHistory(context: Context, input: Input): Report | ClockResponse | undefined {
  const { fingerprint, live, liveRevision, historical } = input;
  const retained = context.completed.get(fingerprint);
  const cached =
    retained &&
    (!live || retained.liveRevision === liveRevision) &&
    (!retained.savedKey ||
      context.statement('SELECT 1 FROM analytics_reports WHERE cache_key=?').get(retained.savedKey))
      ? retained
      : undefined;
  if (cached) return memoryHit(context, input, cached);
  const saved = !live && historical ? context.reportCache.get(fingerprint) : undefined;
  if (saved) return savedHit(context, input, saved);
}

export type HistoryJob = {
  iterator: Generator<Progress, Report, void>;
  touchedAt: number;
  workspace: AnalyticsWorkspace<Person>;
  liveRevision: string;
  validation: Report;
};

export function advanceHistoryJob(
  jobs: Map<string, HistoryJob>,
  jobKey: string,
  now: number,
  create: () => HistoryJob,
) {
  let job = jobs.get(jobKey);
  if (!job) {
    // Each browser/filter keeps its own progress, with a bounded LRU budget.
    while (jobs.size >= 4) {
      const key = jobs.keys().next().value!;
      jobs.get(key)!.workspace.dispose();
      jobs.delete(key);
    }
    job = create();
  }
  jobs.delete(jobKey);
  jobs.set(jobKey, job);
  job.touchedAt = now;
  let next: IteratorResult<Progress, Report>;
  try {
    next = job.iterator.next();
  } catch (error) {
    jobs.delete(jobKey);
    job.workspace.dispose();
    throw error;
  }
  if (next.done) jobs.delete(jobKey);
  return { job, next };
}

type PublishContext = {
  completed: Memory;
  reportCache: AnalyticsReportCache<Report>;
  availableBytes: () => number;
  background: () => boolean;
};
type PublishInput = {
  options: AnalyticsOptions;
  canonical: AnalyticsOptions;
  historical: boolean;
  clockOnly: boolean;
  live: boolean;
  fingerprint: string;
  output: (value: Report, revision?: string) => Report;
};
function reportScope(options: AnalyticsOptions, canonical: AnalyticsOptions) {
  const { fromMs, toMs, ...scopeOptions } = canonical;
  const period =
    options.fromMs === 0
      ? 'all'
      : ([7, 30].find((days) => options.toMs - options.fromMs === days * 86400000) ?? [fromMs, toMs]);
  return createHash('sha256')
    .update(
      JSON.stringify([Object.fromEntries(Object.entries(scopeOptions).sort(([a], [b]) => a.localeCompare(b))), period]),
    )
    .digest('hex');
}
export function publishHistory(context: PublishContext, input: PublishInput, job: HistoryJob, report: Report) {
  const { options, canonical, historical, clockOnly, live, fingerprint, output } = input;
  report.clockRevision = fingerprint;
  try {
    const value = clockOnly ? clockResult(report, job.workspace, options) : reportPage(report, job.workspace, options);
    if (!live && historical && context.availableBytes() >= 1024 * 1024 * 1024) {
      const scope = reportScope(options, canonical);
      context.reportCache.save(fingerprint, scope, report, job.workspace, !context.background());
    }
    context.completed.set(fingerprint, report, { workspace: job.workspace, liveRevision: job.liveRevision });
    // A caller can finish its snapshot after a write. Do not publish
    // that page under the newer revision seen by the last polling request.
    return clockOnly ? value : output(value as Report, job.liveRevision);
  } catch (error) {
    job.workspace.dispose();
    throw error;
  }
}
