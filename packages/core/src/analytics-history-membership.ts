import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { analyticsMetadata, validateAnalyticsOptions, type AnalyticsOptions } from './analytics.js';
import type { Report, Session } from './analytics-history-presentation.js';
import type { ReportMemory } from './report-memory.js';
type Context = {
  statement: (sql: string) => Database.Statement;
  sessions: (options: AnalyticsOptions) => Session[];
  annotationsRevision: () => unknown;
  resolve: (options: AnalyticsOptions, historical: true) => Report;
  memberships: ReportMemory<string[]>;
};
function membershipBasis(context: Context, options: AnalyticsOptions) {
  // Automatic membership is a completed-stream statistic. While a stream is
  // open, keep the same historical window; live attendance and viewer counts
  // still follow the normal on-demand path. Corrections to completed streams
  // and manual classifications must still become visible immediately.
  const now = Math.floor(Date.now() / 60000) * 60000;
  const active = context
    .statement(
      'SELECT max(s.started_at_ms) AS at FROM sessions s WHERE ended_at_ms IS NULL AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)',
    )
    .get() as { at: number | null };
  const windowMs = (options.coreWindowDays ?? 90) * 86400000;
  const frozen = active.at !== null && active.at >= now - windowMs;
  const toMs = frozen ? Math.max(1, Math.min(now, Math.floor(active.at! / 60000) * 60000)) : now;
  const basis: AnalyticsOptions = {
    fromMs: Math.max(0, toMs - windowMs),
    toMs,
    source: 'all',
    category: '',
    summaryOnly: true,
    membershipOnly: true,
    panel: 'audience',
    audienceCoreOnly: true,
    regularThresholdPercent: options.regularThresholdPercent ?? 80,
    chatWindowMinutes: options.chatWindowMinutes ?? 5,
    timezone: options.timezone ?? 'Europe/Moscow',
    excludedLogins: options.excludedLogins ?? [],
    ownerId: options.ownerId ?? '',
    youtubeAccount: options.youtubeAccount ?? '',
  };
  return { basis, frozen };
}
function membershipKeyFor(context: Context, basis: AnalyticsOptions, frozen: boolean) {
  // Retain a fixed-size key even when the completed-stream window contains
  // thousands of sessions. The membership budget must not hide large keys.
  const membershipKey = createHash('sha256')
    .update(
      JSON.stringify([
        basis,
        frozen
          ? [context.sessions(basis), context.annotationsRevision()]
          : context
              .statement(
                "SELECT domain,revision FROM ui_revisions WHERE domain IN('analyticsActivity','people','donations','follows','analyticsPresentation') ORDER BY domain",
              )
              .all(),
        context.statement('SELECT revision FROM analytics_global_revision').get(),
      ]),
    )
    .digest('hex');
  return membershipKey;
}
export function rollingMembership(
  context: Context,
  options: AnalyticsOptions,
  cachedOnly = false,
): { preparing: false; options: AnalyticsOptions } | (Report & { preparing: true }) {
  if (!options.rollingCore) return { preparing: false, options };
  validateAnalyticsOptions(options);
  const { basis, frozen } = membershipBasis(context, options);
  const membershipKey = membershipKeyFor(context, basis, frozen);
  const retained = context.memberships.get(membershipKey);
  if (retained)
    return { preparing: false, options: { ...options, rollingCore: undefined, corePeople: retained.value } };
  if (cachedOnly) return { ...analyticsMetadata(options), preparing: true };
  const corePeople: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const report = context.resolve({ ...basis, audienceOffset: offset }, true);
    if (report.preparing) return { ...report, preparing: true };
    if (report.coreRoster) {
      corePeople.push(...report.coreRoster);
      break;
    }
    for (const person of report.audience) {
      if (person.manualCore ?? (person.core && report.summary.streams >= 12)) corePeople.push(person.id);
    }
    if (!report.audiencePage || offset + 100 >= report.audiencePage.total) break;
  }
  corePeople.sort();
  context.memberships.set(membershipKey, corePeople);
  return { preparing: false, options: { ...options, rollingCore: undefined, corePeople } };
}
