import type Database from 'better-sqlite3';
import { unionSpans } from './analytics.js';

export class AudienceYoutubeActivity {
  constructor(private readonly db: Database.Database) {}

  youtubePersonActivity(
    personId: string,
    sessionId: string | undefined,
    botJson: string,
    chatWindowMinutes = 5,
    fromMs = 0,
  ) {
    const excluded = this.db
      .prepare(
        `SELECT 1 FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id WHERE y.person_id=? AND (y.is_owner=1 OR y.external_id=y.account_id OR EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||y.person_id OR ((value=y.match_key OR value='person:'||y.person_id) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) OR (a.match_key IN(SELECT value FROM json_each(?)) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) LIMIT 1`,
      )
      .get(personId, botJson, botJson);
    if (excluded) return { messageCount: 0, estimatedChatMinutes: 0, sessionIds: new Set<string>(), firstSeenMs: null };
    const now = Date.now();
    const rows = this.db
      .prepare(
        `SELECT m.id,m.published_at_ms FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id WHERE m.published_at_ms>=${fromMs} AND y.person_id=? AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent')`,
      )
      .all(personId) as { id: string; published_at_ms: number }[];
    const matched = this.db
      .prepare(
        `SELECT DISTINCT m.id,m.published_at_ms,s.id AS session_id,s.started_at_ms,min(coalesce(s.ended_at_ms,?),coalesce(ps.ended_at_ms,?)) AS ended_at_ms
      FROM youtube_identities y JOIN youtube_messages m ON m.account_id=y.account_id AND m.author_id=y.external_id
      JOIN platform_streams ps ON ps.platform='youtube' AND ps.account_id=m.account_id AND m.published_at_ms>=ps.started_at_ms AND (ps.ended_at_ms IS NULL OR m.published_at_ms<ps.ended_at_ms)
      JOIN sessions s ON s.id=ps.session_id
      WHERE m.published_at_ms>=${fromMs} AND y.person_id=? AND (? IS NULL OR s.id=?) AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent')`,
      )
      .all(now, now, personId, sessionId ?? null, sessionId ?? null) as {
      id: string;
      published_at_ms: number;
      session_id: string;
      started_at_ms: number;
      ended_at_ms: number;
    }[];
    const spans = unionSpans(
      matched.map((row) => ({
        session: row.session_id,
        kind: 'chat_proxy' as const,
        from: Math.max(fromMs, row.started_at_ms, row.published_at_ms),
        to: Math.min(row.ended_at_ms, row.published_at_ms + chatWindowMinutes * 60000),
      })),
    );
    return {
      messageCount: sessionId ? new Set(matched.map((row) => row.id)).size : rows.length,
      estimatedChatMinutes: spans.reduce((total, span) => total + (span.to - span.from) / 60000, 0),
      sessionIds: new Set(matched.map((row) => row.session_id)),
      firstSeenMs: rows.length ? rows.reduce((first, row) => Math.min(first, row.published_at_ms), Infinity) : null,
    };
  }
}
