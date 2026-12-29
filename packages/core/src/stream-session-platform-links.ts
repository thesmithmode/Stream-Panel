import type Database from 'better-sqlite3';
import { assertTimestamp } from './domain.js';

export class StreamSessionPlatformLinks {
  constructor(private readonly db: Database.Database) {}

  validateInput(
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    startedAtMs: number,
    observedAtMs: number,
    url: string | null,
    title: string,
  ): void {
    if (
      (platform !== 'twitch' && platform !== 'youtube') ||
      !validProviderId(accountId) ||
      !validProviderId(externalId) ||
      typeof title !== 'string' ||
      title.length > 1000 ||
      (url !== null && (typeof url !== 'string' || url.length > 2048))
    )
      throw new Error('INVALID_PLATFORM_STREAM');
    assertTimestamp(startedAtMs);
    assertTimestamp(observedAtMs);
    if (observedAtMs < startedAtMs || (url !== null && !validPlatformStreamUrl(platform, url)))
      throw new Error('INVALID_PLATFORM_STREAM');
  }

  attachPlatformStreamInTransaction(
    sessionId: string,
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    startedAtMs: number,
    observedAtMs: number,
    url: string | null,
    title: string,
  ): void {
    const existing = this.db
      .prepare(
        `
      SELECT session_id,ended_at_ms,last_observed_at_ms,first_missing_at_ms
      FROM platform_streams WHERE platform=? AND account_id=? AND external_id=?
    `,
      )
      .get(platform, accountId, externalId) as
      | {
          session_id: string;
          ended_at_ms: number | null;
          last_observed_at_ms: number;
          first_missing_at_ms: number | null;
        }
      | undefined;
    if (existing && (existing.session_id !== sessionId || existing.ended_at_ms !== null))
      throw new Error('PLATFORM_STREAM_CONFLICT');
    const session = this.db.prepare('SELECT kind,ended_at_ms FROM sessions WHERE id=?').get(sessionId) as
      { kind: string; ended_at_ms: number | null } | undefined;
    if (!session || session.kind !== 'platform' || session.ended_at_ms !== null)
      throw new Error(existing ? 'PLATFORM_STREAM_CONFLICT' : 'PLATFORM_STREAM_SESSION');
    if (existing) {
      if (
        observedAtMs < existing.last_observed_at_ms ||
        (existing.first_missing_at_ms !== null && observedAtMs < existing.first_missing_at_ms)
      )
        return;
      this.db
        .prepare(
          `
        UPDATE platform_streams SET
          last_observed_at_ms=MAX(last_observed_at_ms,?),
          offline_checks=0,first_missing_at_ms=NULL,
          url=CASE WHEN ?>=last_observed_at_ms THEN ? ELSE url END,
          title=CASE WHEN ?>=last_observed_at_ms THEN ? ELSE title END
        WHERE platform=? AND account_id=? AND external_id=?
      `,
        )
        .run(observedAtMs, observedAtMs, url, observedAtMs, title, platform, accountId, externalId);
    } else {
      this.db
        .prepare(
          `
        INSERT INTO platform_streams
          (platform,account_id,external_id,session_id,started_at_ms,last_observed_at_ms,url,title)
        VALUES (?,?,?,?,?,?,?,?)
      `,
        )
        .run(platform, accountId, externalId, sessionId, startedAtMs, observedAtMs, url, title);
    }
    this.db
      .prepare(
        `
      UPDATE sessions SET started_at_ms=MIN(started_at_ms,(
        SELECT MIN(started_at_ms) FROM platform_streams WHERE session_id=?
      )) WHERE id=?
    `,
      )
      .run(sessionId, sessionId);
  }

  backfillPlatformEvents(sessionId: string, observedAtMs: number): void {
    // Events already assigned to a manual or other session are never stolen.
    // This schema currently has Twitch and donation-alert events; YouTube chat is stored separately.
    this.db
      .prepare(
        `
      INSERT OR IGNORE INTO event_sessions(event_id,session_id)
      SELECT e.id,? FROM effective_events e JOIN sessions s ON s.id=?
      WHERE e.occurred_at_ms IS NOT NULL
        AND e.occurred_at_ms>=CASE WHEN e.source='donationalerts' THEN s.started_at_ms ELSE s.recording_started_at_ms END AND e.occurred_at_ms<=?
        AND ((e.source='twitch' AND EXISTS (
          SELECT 1 FROM platform_streams ps WHERE ps.session_id=s.id
            AND ps.platform='twitch' AND ps.account_id=e.account_id
        )) OR e.source='donationalerts')
        AND NOT EXISTS (SELECT 1 FROM event_sessions es WHERE es.event_id=e.id)
        AND NOT EXISTS (
          SELECT 1 FROM sessions m WHERE m.kind='manual' AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=m.id) AND m.started_at_ms<=e.occurred_at_ms
            AND (m.ended_at_ms IS NULL OR m.ended_at_ms>e.occurred_at_ms)
        )
    `,
      )
      .run(sessionId, sessionId, observedAtMs);
    // EventSub can arrive before Helix discovers the stream. Category facts
    // may precede recording coverage, but must belong to a confirmed Twitch
    // broadcast. Do not fabricate viewers or take events from another session.
    this.db
      .prepare(
        `
      INSERT INTO stream_samples(session_id,observed_at_ms,category_id,category_name,title,twitch_viewers,youtube_viewers)
      SELECT ?,e.occurred_at_ms,json_extract(e.payload_json,'$.categoryId'),
        json_extract(e.payload_json,'$.categoryName'),json_extract(e.payload_json,'$.title'),NULL,NULL
      FROM platform_streams ps JOIN events e ON e.account_id=ps.account_id
        AND e.source='twitch' AND e.type='channel.update'
      WHERE ps.session_id=? AND ps.platform='twitch' AND e.occurred_at_ms<=?
        AND e.occurred_at_ms>=ps.started_at_ms
        AND (ps.ended_at_ms IS NULL OR e.occurred_at_ms<ps.ended_at_ms)
        AND NOT EXISTS (SELECT 1 FROM event_sessions es WHERE es.event_id=e.id AND es.session_id<>?)
        AND json_type(e.payload_json,'$.categoryId')='text'
        AND json_type(e.payload_json,'$.categoryName')='text'
        AND json_type(e.payload_json,'$.title')='text'
        AND length(json_extract(e.payload_json,'$.categoryId'))<=1000
        AND length(json_extract(e.payload_json,'$.categoryName'))<=1000
        AND length(json_extract(e.payload_json,'$.title'))<=1000
      ORDER BY e.occurred_at_ms,e.received_at_ms,e.id
      ON CONFLICT(session_id,observed_at_ms) DO UPDATE SET
        category_id=excluded.category_id,category_name=excluded.category_name,title=excluded.title
    `,
      )
      .run(sessionId, sessionId, observedAtMs, sessionId);
  }
}

export function validPlatformStreamUrl(platform: 'twitch' | 'youtube', value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
    if (platform === 'youtube')
      return (
        (url.hostname === 'youtube.com' || url.hostname === 'www.youtube.com') &&
        url.pathname === '/watch' &&
        Boolean(url.searchParams.get('v'))
      );
    return (
      (url.hostname === 'twitch.tv' || url.hostname === 'www.twitch.tv') &&
      /^\/[A-Za-z0-9_]+(?:\/.*)?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function validProviderId(id: string): boolean {
  return typeof id === 'string' && Boolean(id.trim()) && id.length <= 256;
}
