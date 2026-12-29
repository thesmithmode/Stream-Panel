import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { AnalyticsOptions } from './analytics.js';
import type { Report } from './analytics-history-presentation.js';
import type { ReportMemory } from './report-memory.js';
type Context = { statement: (sql: string) => Database.Statement; projections: ReportMemory<Report> };
function projectionKeyFor(
  context: Context,
  options: AnalyticsOptions,
  clockOnly: boolean,
  fingerprint: string,
  liveRevision: string,
) {
  return options.panel && !clockOnly
    ? JSON.stringify([
        fingerprint,
        liveRevision,
        context.statement("SELECT revision FROM ui_revisions WHERE domain='donations'").get(),
        options.panel,
        options.clockDay,
        options.clockMinute,
        options.clockOffset,
        options.clockResolution,
        options.clockCompact,
        options.audienceOffset,
        options.audienceSearch,
        options.audienceSort,
        options.audienceCoreOnly,
        options.attendanceOnly,
        options.streamFrom ??
          (options.panel === 'dynamics' && options.streamOffset === undefined ? options.toMs - 31 * 86400000 : null),
        options.streamTo,
        options.streamOffset,
        options.streamLimit,
      ])
    : '';
}
function cachedProjection(context: Context, options: AnalyticsOptions, projectionKey: string): Report | undefined {
  if (projectionKey) {
    const hit = context.projections.get(projectionKey);
    if (hit)
      return structuredClone({
        ...hit.value,
        filters: { ...hit.value.filters, fromMs: options.fromMs, toMs: options.toMs },
      });
  }
}
export function historyProjection(
  context: Context,
  options: AnalyticsOptions,
  clockOnly: boolean,
  fingerprint: string,
  liveRevision: string,
  live: boolean,
) {
  const projectionKey = projectionKeyFor(context, options, clockOnly, fingerprint, liveRevision);
  const hit = cachedProjection(context, options, projectionKey);
  const output = (value: Report, revision = liveRevision) => {
    if (!projectionKey || value.preparing) return value;
    // The full report has a stable identity. Live panel drill-downs also
    // depend on the visitors and cutoff of the snapshot that produced them.
    const page =
      live && value.clockRevision
        ? { ...value, clockRevision: createHash('sha256').update(fingerprint).update(revision).digest('hex') }
        : value;
    if (revision === liveRevision) context.projections.set(projectionKey, page);
    return page;
  };

  return { hit, output };
}
