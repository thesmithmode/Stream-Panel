import { dateTimeFormatter, localBucketEnd } from './date-time-formatter.js';
import { windowsFromLinks } from './session-windows.js';
import type Database from 'better-sqlite3';
import { unionSpans } from './analytics.js';
export function personActivity(db: Database.Database, id: string, chatWindowMinutes = 5, timezone = 'Europe/Moscow') {
  if (!db.prepare('SELECT 1 FROM persons WHERE id=?').get(id)) throw new Error('PERSON_NOT_FOUND');
  const now = Date.now();
  const polls = db
    .prepare(
      `SELECT DISTINCT p.session_id AS session,p.started_at_ms AS start,p.completed_at_ms AS end,s.started_at_ms AS stream_start,coalesce(s.ended_at_ms,?) AS stream_end FROM presence_polls p JOIN presence_members m ON m.poll_id=p.id JOIN identities i ON i.id=m.identity_id JOIN sessions s ON s.id=p.session_id WHERE i.person_id=? AND p.status='complete' AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) ORDER BY p.started_at_ms`,
    )
    .all(now, id) as { session: string; start: number; end: number; stream_start: number; stream_end: number }[];
  const observed = polls.map((p) => ({
    session: p.session,
    kind: 'observed' as const,
    from: Math.max(p.stream_start, Math.floor(p.start / 60000) * 60000),
    to: Math.min(p.stream_end, (Math.floor(p.end / 60000) + 1) * 60000),
  }));
  // YouTube exposes message authors, not a roster of video viewers. Use the same
  // five-minute chat activity window as analytics and keep its inferred status.
  const messages = db
    .prepare(
      `SELECT m.published_at_ms AS at,ps.session_id AS session,ps.started_at_ms AS start,coalesce(ps.ended_at_ms,s.ended_at_ms,?) AS end FROM youtube_messages m JOIN youtube_identities i ON i.account_id=m.account_id AND i.external_id=m.author_id JOIN platform_streams ps ON ps.platform='youtube' AND ps.account_id=m.account_id AND m.published_at_ms>=ps.started_at_ms JOIN sessions s ON s.id=ps.session_id WHERE i.person_id=? AND m.published_at_ms<coalesce(ps.ended_at_ms,s.ended_at_ms,?) AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent') AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)`,
    )
    .all(now, id, now) as { at: number; session: string; start: number; end: number }[];
  const inferred = messages.map((m) => ({
    session: m.session,
    kind: 'observed' as const,
    from: Math.max(m.start, m.at),
    to: Math.min(m.end, m.at + chatWindowMinutes * 60000),
  }));
  const all = [...observed, ...inferred],
    ids = JSON.stringify([...new Set(all.map((span) => span.session))]);
  const links = db
    .prepare(
      'SELECT session_id,started_at_ms,ended_at_ms FROM platform_streams WHERE session_id IN(SELECT value FROM json_each(?))',
    )
    .all(ids) as { session_id: string; started_at_ms: number; ended_at_ms: number | null }[];
  const bySession = new Map<string, typeof links>();
  for (const link of links) {
    const rows = bySession.get(link.session_id) ?? [];
    rows.push(link);
    bySession.set(link.session_id, rows);
  }
  const spans = unionSpans(
    all.flatMap((span) =>
      windowsFromLinks(bySession.get(span.session) ?? [], span.from, span.to).map((window) => ({ ...span, ...window })),
    ),
  );
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, minutes: 0 }));
  const clock = dateTimeFormatter('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const minuteAt = (at: number) => {
    const [hour, minute] = clock.format(at).split(':').map(Number) as [number, number];
    return hour * 60 + minute;
  };
  for (const span of spans)
    for (let at = span.from; at < span.to;) {
      const minute = minuteAt(at),
        next = localBucketEnd(at, span.to, minute, 60, minuteAt);
      hours[Math.floor(minute / 60)]!.minutes += (next - at) / 60000;
      at = next;
    }
  const visits = new Map<string, { session: string; at: number; minutes: number }>();
  for (const span of spans) {
    const row = visits.get(span.session) ?? { session: span.session, at: span.from, minutes: 0 };
    row.at = Math.min(row.at, span.from);
    row.minutes += (span.to - span.from) / 60000;
    visits.set(span.session, row);
  }
  return {
    timezone,
    hasEstimatedActivity: messages.length > 0,
    hours,
    visits: [...visits.values()].sort((a, b) => a.at - b.at),
  };
}
