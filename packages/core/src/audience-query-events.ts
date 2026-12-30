import type Database from 'better-sqlite3';
import { assertTimestamp } from './domain.js';

function pair(value: string | number | undefined) {
  return [value ?? null, value ?? null];
}

type EventFilters = {
  sessionId: string | undefined;
  personId: string | undefined;
  fromMs: number | undefined;
  toMs: number | undefined;
  type: string | undefined;
  source: string | undefined;
};

export class AudienceEventQueries {
  constructor(private readonly db: Database.Database) {}

  person(id: string, includeEvents = true): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM persons WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error('PERSON_NOT_FOUND');
    return {
      ...row,
      identities: this.db
        .prepare(
          "SELECT * FROM identities WHERE person_id=? UNION ALL SELECT id,'youtube' AS source,account_id,external_id,display_name,match_key AS candidate_key,person_id,match_key FROM youtube_identities WHERE person_id=?",
        )
        .all(id, id),
      aliases: this.db
        .prepare(
          'SELECT a.* FROM identity_aliases a JOIN identities i ON i.id=a.identity_id WHERE i.person_id=? UNION ALL SELECT a.identity_id,a.name,a.match_key AS candidate_key,a.first_seen_ms,a.last_seen_ms FROM youtube_identity_aliases a JOIN youtube_identities y ON y.id=a.identity_id WHERE y.person_id=?',
        )
        .all(id, id),
      events: includeEvents ? this.events(undefined, id) : [],
    };
  }

  events(
    sessionId?: string,
    personId?: string,
    fromMs?: number,
    toMs?: number,
    type?: string,
    source?: string,
  ): Record<string, unknown>[] {
    if (source !== undefined && !['all', 'twitch', 'youtube', 'donationalerts'].includes(source))
      throw new Error('INVALID_EVENT_SOURCE');
    if (fromMs !== undefined) assertTimestamp(fromMs);
    if (toMs !== undefined) assertTimestamp(toMs);
    if (fromMs !== undefined && toMs !== undefined && toMs <= fromMs) throw new Error('INVALID_EVENT_WINDOW');
    const filters = { sessionId, personId, fromMs, toMs, type, source };
    const events = this.regularEvents(filters);
    const yt = this.youtubeEvents(filters);
    return [
      ...events,
      ...yt
        .filter((row) => !sessionId || row.session_id === sessionId)
        .map((row) => ({
          id: `youtube:${row.account_id}:${row.id}`,
          type: 'chat.message',
          source: 'youtube',
          account_id: row.account_id,
          display_name: row.display_name,
          person_id: row.person_id,
          session_id: row.session_id,
          occurred_at_ms: row.published_at_ms,
          received_at_ms: row.published_at_ms,
          time_quality: 'provider',
          payload: { text: JSON.parse(row.payload_json).snippet.displayMessage ?? '', originChannelId: row.account_id },
        })),
    ]
      .sort(
        (a, b) =>
          Number(b.occurred_at_ms ?? b.received_at_ms) - Number(a.occurred_at_ms ?? a.received_at_ms) ||
          String(b.id).localeCompare(String(a.id)),
      )
      .slice(0, 200);
  }

  private regularEvents({ sessionId, personId, fromMs, toMs, type, source }: EventFilters): Record<string, unknown>[] {
    // The effective identity can differ from the provider identity after a
    // donation correction. Narrow raw events by their indexed identity first,
    // then add corrections and legacy anonymous donations before checking the
    // effective person below. This preserves reassignment/merge semantics
    // without expanding the effective_events view for every historical event.
    const personScope =
      personId === undefined
        ? ''
        : `e.id IN (
      SELECT id FROM events WHERE identity_id IN (SELECT id FROM identities WHERE person_id=?)
      UNION SELECT c.event_id FROM donation_corrections c JOIN identities i ON i.id=c.identity_id WHERE i.person_id=?
      UNION SELECT e.id FROM events e WHERE e.identity_id IS NULL AND e.source='donationalerts' AND e.type='donation'
        AND e.account_id IN (SELECT a.account_id FROM anonymous_donors a JOIN identities i ON i.id=a.identity_id WHERE i.person_id=?)
    ) AND `;
    return source === 'youtube'
      ? []
      : this.db
          .prepare(
            `SELECT e.*, i.display_name, i.person_id FROM effective_events e LEFT JOIN identities i ON i.id=e.identity_id
      WHERE ${personScope}(? IS NULL OR e.id IN (SELECT event_id FROM event_sessions WHERE session_id=?)) AND (? IS NULL OR i.person_id=?)
      AND (? IS NULL OR e.occurred_at_ms>=?) AND (? IS NULL OR e.occurred_at_ms<?) AND (? IS NULL OR e.type=?) AND (? IS NULL OR e.source=?)
      ORDER BY coalesce(e.occurred_at_ms,e.received_at_ms) DESC, e.id DESC LIMIT 200`,
          )
          .all(
            ...(personId === undefined ? [] : [personId, personId, personId]),
            ...pair(sessionId),
            ...pair(personId),
            ...pair(fromMs),
            ...pair(toMs),
            ...pair(type),
            ...pair(source && source !== 'all' ? source : undefined),
          )
          .map((value) => {
            const row = value as Record<string, unknown>;
            return {
              ...row,
              payload: JSON.parse(String(row.payload_json)),
              payload_json: undefined,
            };
          });
  }

  private youtubeEvents({ sessionId, personId, fromMs, toMs, type, source }: EventFilters): any[] {
    return (source && source !== 'all' && source !== 'youtube') || (type && type !== 'chat.message')
      ? []
      : (this.db
          .prepare(
            `SELECT m.*,y.person_id,y.display_name,
      (SELECT s.id FROM sessions s JOIN platform_streams ps ON ps.session_id=s.id
       WHERE ps.platform='youtube' AND ps.account_id=m.account_id
       AND m.published_at_ms>=ps.started_at_ms AND (ps.ended_at_ms IS NULL OR m.published_at_ms<ps.ended_at_ms)
       ORDER BY s.started_at_ms DESC LIMIT 1) AS session_id
      FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id
      WHERE (? IS NULL OR y.person_id=?) AND (? IS NULL OR m.published_at_ms>=?) AND (? IS NULL OR m.published_at_ms<?)
      AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent')
      AND (? IS NULL OR session_id=?)
      ORDER BY m.published_at_ms DESC,m.id DESC LIMIT 200`,
          )
          .all(
            personId ?? null,
            personId ?? null,
            fromMs ?? null,
            fromMs ?? null,
            toMs ?? null,
            toMs ?? null,
            sessionId ?? null,
            sessionId ?? null,
          ) as any[]);
  }
}
