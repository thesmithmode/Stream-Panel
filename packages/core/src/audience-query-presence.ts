import type Database from 'better-sqlite3';
import { sessionWindows } from './session-windows.js';
import { presenceMinutes, pollCoveredMinutes, type PresencePoll } from './presence.js';

export class AudiencePresenceQueries {
  constructor(private readonly db: Database.Database) {}

  grid(sessionId: string, personId: string, fromMs: number, toMs: number): ReturnType<typeof presenceMinutes> {
    // Overlap query: a poll window may start before fromMs when covering
    // the interval from the previous successful sample.
    const polls = this.db
      .prepare(
        `SELECT p.* FROM presence_polls p WHERE session_id=? AND started_at_ms < ? AND completed_at_ms >= ? ORDER BY completed_at_ms`,
      )
      .all(sessionId, toMs, fromMs) as {
      id: string;
      started_at_ms: number;
      completed_at_ms: number;
      status: PresencePoll['status'];
    }[];
    // One indexed membership query for the whole interval; avoid a query per minute.
    const observed = new Set(
      (
        this.db
          .prepare(
            `SELECT m.poll_id FROM identities i
      JOIN presence_members m ON m.identity_id=i.id
      CROSS JOIN presence_polls p
      WHERE i.person_id=? AND m.identity_id=i.id AND p.id=m.poll_id
      AND p.session_id=? AND p.started_at_ms<? AND p.completed_at_ms>=?`,
          )
          .all(personId, sessionId, toMs, fromMs) as { poll_id: string }[]
      ).map((row) => row.poll_id),
    );
    const normalized = polls.map((poll) => ({
      startedAtMs: poll.started_at_ms,
      completedAtMs: poll.completed_at_ms,
      status: poll.status,
      userIds: observed.has(poll.id) ? [personId] : [],
    }));
    const windows = sessionWindows(this.db, sessionId, fromMs, toMs);
    return presenceMinutes(normalized, personId, fromMs, toMs).map((row) =>
      windows.some((span) => row.minuteStartMs < span.to && row.minuteStartMs + 60000 > span.from)
        ? row
        : { ...row, state: 'break' as const },
    );
  }

  /** Lower bound for clear / clear-user: open session start, else 6h window. */
  sessionRow(sessionId: string): {
    started_at_ms: number;
    ended_at_ms: number | null;
  } {
    const row = this.db.prepare('SELECT started_at_ms, ended_at_ms FROM sessions WHERE id=?').get(sessionId) as
      { started_at_ms: number; ended_at_ms: number | null } | undefined;
    if (!row) throw new Error('SESSION_NOT_FOUND');
    return row;
  }

  sessionMinuteWindow(
    sessionId: string,
    nowMs = Date.now(),
  ): { fromMs: number; toMs: number; startedAtMs: number; endedAtMs: number | null } {
    const session = this.sessionRow(sessionId);
    const fromMs = Math.floor(session.started_at_ms / 60_000) * 60_000;
    const endMs = session.ended_at_ms ?? nowMs;
    let toMs = Math.ceil(endMs / 60_000) * 60_000;
    if (toMs < fromMs) toMs = fromMs;
    if (toMs - fromMs > 31 * 86_400_000) toMs = fromMs + 31 * 86_400_000;
    return {
      fromMs,
      toMs,
      startedAtMs: session.started_at_ms,
      endedAtMs: session.ended_at_ms,
    };
  }

  sessionCoverage(
    sessionId: string,
    fromMs: number,
    toMs: number,
  ): { knownMinutes: number; totalMinutes: number; ratio: number | null } {
    const windows = sessionWindows(this.db, sessionId, fromMs, toMs);
    const liveMinute = (at: number) => windows.some((span) => at < span.to && at + 60000 > span.from);
    const totalMinutes = windows.reduce((sum, span) => sum + span.to - span.from, 0) / 60000;
    const polls = this.db
      .prepare(
        `SELECT started_at_ms, completed_at_ms FROM presence_polls
         WHERE session_id=? AND status='complete'
           AND started_at_ms < ? AND completed_at_ms >= ?`,
      )
      .all(sessionId, toMs, fromMs) as {
      started_at_ms: number;
      completed_at_ms: number;
    }[];
    const known = new Set<number>();
    for (const poll of polls)
      for (const minute of pollCoveredMinutes(poll.started_at_ms, poll.completed_at_ms, fromMs, toMs))
        if (liveMinute(minute)) known.add(minute);
    const knownMinutes =
      [...known].reduce(
        (sum, at) =>
          sum +
          windows.reduce((n, span) => n + Math.max(0, Math.min(at + 60000, span.to) - Math.max(at, span.from)), 0),
        0,
      ) / 60000;
    return {
      knownMinutes,
      totalMinutes,
      ratio: totalMinutes > 0 ? Math.round((knownMinutes / totalMinutes) * 1000) / 1000 : null,
    };
  }

  observedMinutesForPerson(
    sessionId: string,
    personId: string,
    fromMs: number,
    toMs: number,
  ): { observedMinutes: number; firstObservedMs: number | null; lastObservedMs: number | null } {
    const polls = this.db
      .prepare(
        `SELECT p.started_at_ms, p.completed_at_ms FROM presence_polls p
         WHERE p.session_id=? AND p.status='complete'
           AND p.started_at_ms < ? AND p.completed_at_ms >= ?
           AND EXISTS (
             SELECT 1 FROM presence_members m
             JOIN identities i ON i.id = m.identity_id
             WHERE m.poll_id = p.id AND i.person_id = ?
           )`,
      )
      .all(sessionId, toMs, fromMs, personId) as {
      started_at_ms: number;
      completed_at_ms: number;
    }[];
    const windows = sessionWindows(this.db, sessionId, fromMs, toMs);
    const observed = new Set<number>();
    for (const poll of polls)
      for (const minute of pollCoveredMinutes(poll.started_at_ms, poll.completed_at_ms, fromMs, toMs))
        if (windows.some((span) => minute < span.to && minute + 60000 > span.from)) observed.add(minute);
    let firstObservedMs: number | null = null;
    let lastObservedMs: number | null = null;
    for (const minute of observed) {
      if (firstObservedMs === null || minute < firstObservedMs) firstObservedMs = minute;
      if (lastObservedMs === null || minute > lastObservedMs) lastObservedMs = minute;
    }
    return { observedMinutes: observed.size, firstObservedMs, lastObservedMs };
  }
}
