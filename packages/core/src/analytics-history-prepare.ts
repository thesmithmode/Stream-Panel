import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import type { AnalyticsOptions } from './analytics.js';
import type { Session, Report } from './analytics-history-presentation.js';
import type { AnalyticsHistoryStreamCache } from './analytics-history-stream-cache.js';
type Context = {
  statement: (sql: string) => Database.Statement;
  streamCache: AnalyticsHistoryStreamCache;
  build: (options: AnalyticsOptions, session: Session) => Report;
};
export function prepareStreams(context: Context, options: AnalyticsOptions, sessions: Session[]) {
  const global = 0,
    start = performance.now();
  let ready = 0;
  for (const session of [...sessions].reverse()) {
    if (session.ended_at_ms === null) {
      ready++;
      continue;
    }
    // Bake only recorded categories, with a fixed variant bound per stream.
    const categories = options.category
      ? [options.category]
      : [
          '',
          ...(
            context
              .statement(
                "SELECT DISTINCT category_id FROM stream_samples WHERE session_id=? AND category_id<>'' AND category_name<>'' ORDER BY category_id LIMIT 7",
              )
              .all(session.id) as { category_id: string }[]
          ).map((c) => c.category_id),
        ];
    let complete = true;
    for (const category of categories) {
      const variant = { ...options, category };
      if (
        context
          .statement(
            'SELECT 1 FROM analytics_stream_cache WHERE session_id=? AND cache_key=? AND revision=? AND global_revision=?',
          )
          .get(session.id, context.streamCache.key(variant, session), session.revision, global)
      )
        continue;
      if (performance.now() - start >= 250) {
        complete = false;
        break;
      }
      if (!context.streamCache.save(variant, session, global, context.build(variant, session), false))
        return { preparing: false, ready, total: sessions.length };
    }
    if (complete) ready++;
  }
  return { preparing: ready < sessions.length, ready, total: sessions.length };
}
