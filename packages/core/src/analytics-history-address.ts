import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { validateAnalyticsOptions, type AnalyticsOptions } from './analytics.js';
import { normalizeCoreOptions } from './core-classification.js';
import type { Session } from './analytics-history-presentation.js';
export type HistoryAddress = {
  sessions: Session[];
  canonical: AnalyticsOptions;
  fingerprint: string;
  liveRevision: string;
};
type Context = {
  addresses: Map<string, HistoryAddress>;
  statement: (sql: string) => Database.Statement;
  sessions: (options: AnalyticsOptions) => Session[];
  annotationsRevision: () => unknown;
  followerRevision: () => unknown;
};
function baseOptionsFor(options: AnalyticsOptions) {
  const {
    panel: _panel,
    movingEnd: _movingEnd,
    streamFrom: _streamFrom,
    streamTo: _streamTo,
    streamOffset: _streamOffset,
    streamLimit: _streamLimit,
    audienceOffset: _audienceOffset,
    audienceSearch: _audienceSearch,
    audienceSort: _audienceSort,
    audienceCoreOnly: _audienceCoreOnly,
    clockDay: _clockDay,
    clockMinute: _clockMinute,
    clockResolution: _clockResolution,
    clockOffset: _clockOffset,
    clockBatch: _clockBatch,
    clockCompact: _clockCompact,
    attendanceOnly: _attendanceOnly,
    ...baseOptions
  } = options;
  return baseOptions;
}
function fingerprintFor(
  context: Context,
  historical: boolean,
  canonical: AnalyticsOptions,
  live: boolean,
  sessions: Session[],
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        11, // Completed/historical replies include the clock and insight results.
        historical,
        Object.fromEntries(
          Object.entries({ ...canonical, toMs: live ? 'live' : canonical.toMs }).sort(([a], [b]) => a.localeCompare(b)),
        ),
        0,
        sessions.map((s) => [s.id, s.members, s.ended_at_ms === null ? 0 : s.revision]),
        context.annotationsRevision(),
        context.followerRevision(),
      ]),
    )
    .digest('hex');
}
export function historyAddress(context: Context, options: AnalyticsOptions, historical: boolean) {
  const baseOptions = baseOptionsFor(options);
  const version = context
    .statement(
      "SELECT domain,revision FROM ui_revisions WHERE domain IN('analyticsActivity','donations','follows','analyticsPresentation') ORDER BY domain",
    )
    .all();
  const addressKey = JSON.stringify([
    historical,
    baseOptions,
    version,
    context.statement('SELECT revision FROM analytics_global_revision').get(),
  ]);
  const address = context.addresses.get(addressKey);
  const sessions = address?.sessions ?? context.sessions(options);
  const live = sessions.some((session) => session.ended_at_ms === null);
  const lastEnd = sessions.reduce((end, session) => Math.max(end, session.ended_at_ms ?? options.toMs), options.fromMs);
  const canonical = address?.canonical ?? {
    ...baseOptions,
    source: options.source ?? 'all',
    category: options.category ?? '',
    fromMs: Math.max(options.fromMs, sessions[0]?.started_at_ms ?? options.fromMs),
    toMs: live ? options.toMs : Math.min(options.toMs, lastEnd),
  };
  const fingerprint = address?.fingerprint ?? fingerprintFor(context, historical, canonical, live, sessions);
  // Provider events invalidate completed pages, but should not restart a
  // multi-step history calculation every time a new message arrives.
  const liveRevision =
    address?.liveRevision ??
    JSON.stringify(sessions.filter((s) => s.ended_at_ms === null).map((s) => [s.id, s.revision, options.toMs]));
  if (!address) {
    if (context.addresses.size >= 16) context.addresses.delete(context.addresses.keys().next().value!);
    context.addresses.set(addressKey, { sessions, canonical, fingerprint, liveRevision });
  }
  return { sessions, live, canonical, fingerprint, liveRevision };
}

export function validateHistoryOptions(options: AnalyticsOptions): AnalyticsOptions {
  if (
    !Number.isSafeInteger(options.fromMs) ||
    options.fromMs < 0 ||
    !Number.isSafeInteger(options.toMs) ||
    options.toMs <= options.fromMs
  )
    throw new Error('INVALID_ANALYTICS_FILTER');
  validateAnalyticsOptions(options);
  return normalizeCoreOptions(options);
}
