import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AnalyticsReportCache } from './analytics-report-cache.js';
import { notBotClause } from './audience-query-bots.js';
import { primaryYoutubeAccount } from './message-filters.js';

type Activity = { messages: number; attendees: number };

export class OverviewActivity {
  private readonly cache: AnalyticsReportCache<Activity>;

  constructor(private readonly db: Database.Database) {
    this.cache = new AnalyticsReportCache(db);
  }

  read(excluded: string): Activity {
    const revision = this.db.prepare("SELECT revision FROM ui_revisions WHERE domain='overviewAttendance'").get();
    const scope = createHash('sha256')
      .update('overview-attendance-v3:' + excluded)
      .digest('hex');
    const key = createHash('sha256')
      .update(JSON.stringify([scope, revision]))
      .digest('hex');
    const cached = this.cache.get(key);
    if (cached) return cached;
    const activity = this.compute(excluded);
    this.cache.save(key, scope, activity);
    return activity;
  }

  compute(excluded: string): Activity {
    return this.db.prepare(overviewActivityQuery).get(excluded, excluded, excluded) as Activity;
  }
}

// Probe the first valid presence per identity via (identity_key,poll_key).
// Counting distinct people across all three sources also handles merged accounts.
export const overviewActivityQuery = `
      SELECT coalesce(sum(n),0) AS messages, count(DISTINCT person_id) AS attendees FROM (
        SELECT i.person_id,c.n FROM overview_message_counts c
        LEFT JOIN identities i ON i.id=c.actor
        WHERE c.platform='twitch' AND (i.id IS NULL OR ${notBotClause('i')})
        UNION ALL
        SELECT y.person_id,c.n FROM overview_message_counts c
        JOIN youtube_identities y ON y.account_id=c.account_id AND y.external_id=c.actor
        WHERE c.platform='youtube' AND ${primaryYoutubeAccount('c')}
          AND y.is_owner=0 AND y.external_id<>y.account_id AND ${notBotClause('y')}
        UNION ALL
        SELECT i.person_id,0 FROM presence_identity_keys k JOIN identities i ON i.id=k.identity_id
        WHERE EXISTS(
          SELECT 1 FROM presence_members_compact m JOIN presence_poll_keys pk ON pk.key=m.poll_key
          WHERE m.identity_key=k.key AND EXISTS(
            SELECT 1 FROM presence_polls p WHERE p.id=pk.poll_id AND p.status='complete'
              AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=p.session_id)
          )
        ) AND ${notBotClause('i')}
      )`;
