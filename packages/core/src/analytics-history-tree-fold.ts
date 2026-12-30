import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { AnalyticsOptions } from './analytics.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { Session, Report, Person, Progress } from './analytics-history-presentation.js';
import type { AnalyticsHistoryStreamCache } from './analytics-history-stream-cache.js';
import type { HistoryTree } from './history-tree.js';
import { streamFold, type HistoryFold } from './history-fold.js';
import { InsightAccumulator } from './insights.js';
import { classifyCore } from './core-classification.js';

type Gap = { id: string; started_at_ms: number; ended_at_ms: number | null };
type Context = {
  tree: HistoryTree;
  cache: AnalyticsHistoryStreamCache;
  statement: (sql: string) => Database.Statement;
  streamReport: (options: AnalyticsOptions) => Report;
  build: (options: AnalyticsOptions, session: Session) => Report;
  background: () => boolean;
};
function scopeFor(options: AnalyticsOptions) {
  const { fromMs, toMs, corePeople, rollingCore, coreWindowDays, ...settings } = options;
  void corePeople;
  void rollingCore;
  void coreWindowDays;
  const period = fromMs === 0 ? 'all' : ([7, 30].find((days) => toMs - fromMs === days * 86400000) ?? [fromMs, toMs]);
  return createHash('sha256')
    .update(JSON.stringify([settings, period]))
    .digest('hex');
}
function rootFor(context: Context, options: AnalyticsOptions, sessions: Session[], gaps: Gap[], scope: string) {
  return context.tree.root(
    sessions.map((session) => ({
      id: session.id,
      position: session.started_at_ms.toString(36).padStart(11, '0') + ':' + session.id,
      version: JSON.stringify([
        context.cache.key(options, session),
        session.id,
        session.revision,
        !!options.includeInsights,
        options.includeInsights
          ? gaps.filter(
              (g) =>
                g.started_at_ms < (session.ended_at_ms ?? options.toMs) &&
                (g.ended_at_ms ?? options.toMs) > session.started_at_ms,
            )
          : [],
      ]),
    })),
    scope,
  );
}
function prepareInsights(context: Context, report: Report, session: Session, timezone: string, gaps: Gap[]) {
  const builder = new InsightAccumulator(new Map(), timezone);
  const start = report.activityWindows[0]?.from ?? session.started_at_ms,
    end = report.activityWindows.at(-1)?.to ?? start;
  const recording = context
    .statement('SELECT recording_started_at_ms AS start FROM sessions WHERE id=?')
    .get(session.id) as { start: number };
  const tips = context
    .statement(
      "SELECT i.person_id AS personId,e.occurred_at_ms AS at FROM event_sessions es CROSS JOIN effective_events e ON e.id=es.event_id JOIN identities i ON i.id=e.identity_id WHERE es.session_id=? AND e.type='donation' AND e.occurred_at_ms>=? AND e.occurred_at_ms<?",
    )
    .all(session.id, start, end) as { personId: string; at: number }[];
  builder.add(
    report,
    recording.start <= start && !gaps.some((g) => g.started_at_ms < end && (g.ended_at_ms ?? end) > start),
    tips,
  );
  return builder.snapshot();
}
function foldSession(
  context: Context,
  options: AnalyticsOptions,
  session: Session,
  key: string,
  timezone: string,
  gaps: Gap[],
) {
  let report =
    session.ended_at_ms === null
      ? context.streamReport({ ...options, sessionId: session.id })
      : context.cache.cached(options, session, 0);
  if (!report) {
    report = context.build(options, session);
    context.cache.save(options, session, 0, report, !context.background());
  }
  const prepared = options.includeInsights ? prepareInsights(context, report, session, timezone, gaps) : undefined;
  context.tree.clock(key, session.id, report.clockBuckets ?? []);
  return streamFold(report, timezone, prepared);
}
export function* foldHistory(
  context: Context,
  options: AnalyticsOptions,
  sessions: Session[],
  workspace: AnalyticsWorkspace<Person>,
  timezone: string,
): Generator<Progress, { fold: HistoryFold; processed: number }, void> {
  let processed = 0;
  const scope = scopeFor(options);
  const gaps = context
    .statement(
      "SELECT id,source,started_at_ms,ended_at_ms FROM collection_gaps WHERE source IN('twitch','youtube') ORDER BY id",
    )
    .all() as Gap[];
  const root = rootFor(context, options, sessions, gaps, scope);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  workspace.useFold(root.key);
  const reduction = context.tree.reduce(root, timezone, (leaf, key) => {
    const result = foldSession(context, options, byId.get(leaf.id)!, key, timezone, gaps);
    processed++;
    return result;
  });
  let next = reduction.next();
  while (!next.done) {
    yield { preparing: true, ready: processed, total: sessions.length };
    next = reduction.next();
  }
  return { fold: next.value, processed };
}

export function foldedCoreReport(
  statement: (sql: string) => Database.Statement,
  options: AnalyticsOptions,
  validation: Report,
  fold: HistoryFold,
): Report {
  const preferences = new Map(
    (
      statement('SELECT person_id,manual_core FROM person_preferences').all() as {
        person_id: string;
        manual_core: number | null;
      }[]
    ).map((p) => [p.person_id, p.manual_core]),
  );
  const coreRoster = fold.people
    .filter((p) => {
      const override = preferences.get(p.id);
      return override == null
        ? fold.selectedStreams >= 12 &&
            classifyCore(p.coreAttendanceCount, fold.selectedStreams, options.regularThresholdPercent ?? 80, null)
        : override === 1;
    })
    .map((p) => p.id)
    .sort();
  return { ...validation, coreRoster, summary: { ...validation.summary, streams: fold.selectedStreams } };
}
