import type Database from 'better-sqlite3';
import { twitchMessageFilter, youtubeMessageFilter } from './message-filters.js';

export class AudienceSummaryQueries {
  constructor(private readonly db: Database.Database) {}

  base(sessionId: string | undefined, botJson: string) {
    const sid = sessionId ?? null;
    const scope = sessionId ? [sessionId] : [];
    const inSession = sessionId ? 'e.id IN (SELECT event_id FROM event_sessions WHERE session_id=?)' : '1';
    // SQL aggregates — avoid loading/parsing every event row in JS.
    const counts = this.db
      .prepare(
        `SELECT
        (SELECT count(*) FROM effective_events e WHERE ${inSession}) AS event_count,
        (SELECT count(*) FROM effective_events e
          LEFT JOIN identities i ON i.id = e.identity_id
          WHERE ${inSession}
          AND ${twitchMessageFilter}
        ) AS messages,
        (SELECT count(*) FROM effective_events e LEFT JOIN identities i ON i.id=e.identity_id WHERE ${inSession} AND e.type = 'donation' AND (i.id IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))))) AS donations`,
      )
      .get(...scope, ...scope, botJson, ...scope, botJson) as {
      event_count: number;
      messages: number;
      donations: number;
    };
    const youtubeParticipants = this.db
      .prepare(
        `SELECT y.person_id,y.display_name,count(*) AS messages
      FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id
      WHERE ${youtubeMessageFilter}
        AND (? IS NULL OR EXISTS(SELECT 1 FROM platform_streams ps WHERE ps.session_id=? AND ps.platform='youtube' AND ps.account_id=m.account_id AND m.published_at_ms>=ps.started_at_ms AND (ps.ended_at_ms IS NULL OR m.published_at_ms<ps.ended_at_ms)))
      GROUP BY y.person_id`,
      )
      .all(botJson, sid, sid) as { person_id: string; display_name: string; messages: number }[];
    const youtubeMessageCount = youtubeParticipants.reduce((sum, row) => sum + row.messages, 0);
    const donationRows = this.db
      .prepare(
        `SELECT 'RUB' AS currency,
                e.rub_amount_minor AS amount_minor
         FROM valued_events e LEFT JOIN identities i ON i.id=e.identity_id
         WHERE ${inSession} AND e.type = 'donation' AND (i.id IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))))
           AND e.rub_amount_minor IS NOT NULL`,
      )
      .all(...scope, botJson) as { currency: string; amount_minor: string }[];
    const totals: Record<string, string> = {};
    for (const row of donationRows) {
      totals[row.currency] = (BigInt(totals[row.currency] ?? '0') + BigInt(row.amount_minor)).toString();
    }
    return { counts, youtubeParticipants, youtubeMessageCount, totals };
  }
}
