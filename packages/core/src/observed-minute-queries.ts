import type Database from 'better-sqlite3';
import { pollCoveredMinutes } from './presence.js';
import { windowsFromLinks } from './session-windows.js';

export type ObservationsByPerson = Map<
  string,
  Map<string, { minutes: Set<number>; first: number | null; last: number | null; startedAt: number }>
>;

/** Shared presence-minute read model for person pages, rankings, and statistics. */
export class ObservedMinuteQueries {
  constructor(private readonly db: Database.Database) {}

  batchObserved(personIds: readonly string[], sessionId?: string, fromMs = 0) {
    return this.read(personIds, sessionId, fromMs, [undefined])[0]!;
  }

  forPerson(personId: string, fromMs: number, followedAt: number | null) {
    const [all, before] = this.read(
      [personId],
      undefined,
      fromMs,
      followedAt === null ? [undefined] : [undefined, followedAt],
    );
    return { observations: all!.get(personId), before: before?.get(personId) };
  }

  private read(
    personIds: readonly string[],
    sessionId: string | undefined,
    fromMs: number,
    cutoffs: readonly (number | undefined)[],
  ): ObservationsByPerson[] {
    const now = Date.now(),
      ids = JSON.stringify(personIds);
    const polls = this.db
      .prepare(
        `SELECT DISTINCT i.person_id,p.session_id,p.started_at_ms,p.completed_at_ms,s.started_at_ms AS stream_start,s.ended_at_ms AS stream_end
      FROM presence_polls p JOIN presence_members m ON m.poll_id=p.id JOIN identities i ON i.id=m.identity_id JOIN sessions s ON s.id=p.session_id
      WHERE p.status='complete' AND p.completed_at_ms>=? AND (? IS NOT NULL OR s.kind='platform') AND i.person_id IN(SELECT value FROM json_each(?)) AND (? IS NULL OR p.session_id=?)`,
      )
      .all(fromMs, sessionId ?? null, ids, sessionId ?? null, sessionId ?? null) as {
      person_id: string;
      session_id: string;
      started_at_ms: number;
      completed_at_ms: number;
      stream_start: number;
      stream_end: number | null;
    }[];
    const sessionIds = new Set<string>();
    for (const poll of polls) sessionIds.add(poll.session_id);
    const links = polls.length
      ? (this.db
          .prepare(
            'SELECT session_id,started_at_ms,ended_at_ms FROM platform_streams WHERE session_id IN(SELECT value FROM json_each(?))',
          )
          .all(JSON.stringify([...sessionIds])) as {
          session_id: string;
          started_at_ms: number;
          ended_at_ms: number | null;
        }[])
      : [];
    const bySession = new Map<string, typeof links>();
    for (const link of links) {
      const rows = bySession.get(link.session_id) ?? [];
      rows.push(link);
      bySession.set(link.session_id, rows);
    }
    const windows = cutoffs.map(
      () => new Map<string, { fromMs: number; toMs: number; spans: { from: number; to: number }[] }>(),
    );
    const results = cutoffs.map((): ObservationsByPerson => new Map());
    for (const [index, cutoff] of cutoffs.entries()) {
      const sessionWindows = windows[index]!;
      const result = results[index]!;
      for (const poll of polls) {
        let window = sessionWindows.get(poll.session_id);
        if (!window) {
          const rangeStart = Math.max(fromMs, Math.floor(poll.stream_start / 60000) * 60000),
            toMs = Math.min(Math.ceil((poll.stream_end ?? now) / 60000) * 60000, cutoff ?? Infinity);
          window = {
            fromMs: rangeStart,
            toMs,
            spans: windowsFromLinks(bySession.get(poll.session_id) ?? [], rangeStart, toMs),
          };
          sessionWindows.set(poll.session_id, window);
        }
        if (window.toMs <= window.fromMs) continue;
        const person = result.get(poll.person_id) ?? new Map();
        result.set(poll.person_id, person);
        const observation = person.get(poll.session_id) ?? {
          minutes: new Set<number>(),
          first: null,
          last: null,
          startedAt: poll.stream_start,
        };
        person.set(poll.session_id, observation);
        for (const minute of pollCoveredMinutes(poll.started_at_ms, poll.completed_at_ms, window.fromMs, window.toMs))
          if (window.spans.some((span) => minute < span.to && minute + 60000 > span.from)) {
            observation.minutes.add(minute);
            observation.first = observation.first === null ? minute : Math.min(observation.first, minute);
            observation.last = observation.last === null ? minute : Math.max(observation.last, minute);
          }
      }
    }
    return results;
  }
}
