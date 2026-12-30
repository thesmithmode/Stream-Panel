import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { audienceAnalytics, validateAnalyticsOptions, type AnalyticsOptions } from './analytics.js';
import { normalizeCoreOptions } from './core-classification.js';
import type { Report, Session, Person } from './analytics-history-presentation.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { AnalyticsHistoryStreamCache } from './analytics-history-stream-cache.js';
import type { HistoryCachePolicy } from './analytics-history-stream-cache.js';
import type { AnalyticsReportCache } from './analytics-report-cache.js';
import type { ReportMemory } from './report-memory.js';
import type { StreamFacts } from './stream-facts.js';
type Context = {
  db: Database.Database;
  statement: (sql: string) => Database.Statement;
  liveReport: (options: AnalyticsOptions, session: Session, present?: (snapshot: Report) => Report) => Report;
  facts: StreamFacts;
  completed: ReportMemory<Report, AnalyticsWorkspace<Person>>;
  reportCache: AnalyticsReportCache<Report>;
  cachePolicy: HistoryCachePolicy;
};
export function sessionReport(context: Context, options: AnalyticsOptions, cachedOnly = false): Report | undefined {
  validateAnalyticsOptions(options);
  options = normalizeCoreOptions(options);
  const session = context
    .statement(
      `SELECT s.id,s.started_at_ms,s.ended_at_ms,coalesce((SELECT sum(v.activity+v.money) FROM analytics_fact_versions v WHERE v.session_id=s.id OR v.session_id IN(SELECT member_id FROM session_groups WHERE group_id=s.id)),0) AS revision,(SELECT json_group_array(member_id) FROM session_groups WHERE group_id=s.id) members FROM sessions s WHERE s.id=? AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)`,
    )
    .get(options.sessionId) as Session | undefined;
  if (!session) return cachedOnly ? undefined : audienceAnalytics(context.db, options);
  if (session.ended_at_ms === null) {
    if (cachedOnly) return;
    if (session.started_at_ms >= options.toMs) return audienceAnalytics(context.db, options);
    return context.liveReport(options, session, (report) => context.facts.present(report, options));
  }
  const canonical = {
    ...options,
    fromMs: Math.max(options.fromMs, session.started_at_ms),
    toMs: Math.min(options.toMs, session.ended_at_ms),
  };
  validateAnalyticsOptions(canonical);
  const factualKeys = [
    'sessionId',
    'fromMs',
    'toMs',
    'source',
    'category',
    'timezone',
    'chatWindowMinutes',
    'excludedLogins',
    'ownerId',
    'youtubeAccount',
    'regularThresholdPercent',
  ] as const;
  const scope =
    (canonical.excludedLogins === false ? 'session-v6:' : 'session-v5:') +
    createHash('sha256')
      .update(JSON.stringify(factualKeys.map((key) => [key, canonical[key] ?? null])))
      .digest('hex');
  const key = createHash('sha256')
    .update(JSON.stringify([scope, session.revision]))
    .digest('hex');
  const retained = context.completed.get(key);
  if (retained) {
    context.completed.touch(key);
    return context.facts.present(retained.value, options);
  }
  const saved = context.reportCache.get(key, !cachedOnly);
  if (cachedOnly && !saved) return;
  const value = saved ?? context.facts.read(canonical, session.id, session.started_at_ms, session.ended_at_ms);
  if (!saved && (context.cachePolicy.availableBytes?.() ?? Infinity) >= 1024 * 1024 * 1024)
    context.reportCache.save(key, scope, value);
  context.completed.set(key, value);
  return context.facts.present(value, options);
}

type LegacyReaderContext = {
  cache: AnalyticsHistoryStreamCache;
  streamReport: (options: AnalyticsOptions) => Report;
  build: (options: AnalyticsOptions, session: Session) => Report;
  background: () => boolean;
};
export function legacyStreamReader(context: LegacyReaderContext, options: AnalyticsOptions) {
  const active = new Map<string, Report>();
  return (session: Session) => {
    if (session.ended_at_ms === null) {
      let report = active.get(session.id);
      if (!report) {
        report = context.streamReport({ ...options, sessionId: session.id });
        active.set(session.id, report);
      }
      return report;
    }
    let report = context.cache.cached(options, session, 0);
    if (!report) {
      report = context.build(options, session);
      context.cache.save(options, session, 0, report, !context.background());
    }
    return report;
  };
}
