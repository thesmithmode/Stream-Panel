import type Database from 'better-sqlite3';
import { pollCoveredMinutes } from './presence.js';
import { windowsFromLinks } from './session-windows.js';

type Observation = { minutes: number; first: number; last: number; startedAt: number };
export type ObservationsByPerson = Map<string, Map<string, Observation>>;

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
    const results = cutoffs.map((): ObservationsByPerson => new Map());
    if (!personIds.length) return results;
    const now = Date.now();
    const single = personIds.length === 1;
    // Return one window per poll with compact offsets into personIds. For a single
    // person, probe the membership index instead of scanning each poll's audience.
    const polls = this.db
      .prepare(
        `WITH requested AS MATERIALIZED (
          SELECT j.key AS person_index,k.key AS identity_key FROM json_each(?) j
          JOIN identities i ON i.person_id=j.value JOIN presence_identity_keys k ON k.identity_id=i.id
        )
        SELECT p.session_id,p.started_at_ms,p.completed_at_ms,s.started_at_ms AS stream_start,s.ended_at_ms AS stream_end,
          (SELECT json_group_array(r.person_index) FROM requested r
           ${single ? 'CROSS JOIN' : 'JOIN'} presence_members_compact m ON m.identity_key=r.identity_key
           WHERE m.poll_key=pk.key) AS people
        FROM presence_polls p JOIN presence_poll_keys pk ON pk.poll_id=p.id JOIN sessions s ON s.id=p.session_id
        WHERE p.status='complete' AND p.completed_at_ms>=? AND (? IS NOT NULL OR s.kind='platform')
          AND (? IS NULL OR p.session_id=?)
          ${single ? "AND people <> '[]'" : ''}
        ORDER BY p.started_at_ms`,
      )
      .all(JSON.stringify(personIds), fromMs, sessionId ?? null, sessionId ?? null, sessionId ?? null) as {
      people: string;
      session_id: string;
      started_at_ms: number;
      completed_at_ms: number;
      stream_start: number;
      stream_end: number | null;
    }[];
    const sessionIds = new Set<string>();
    for (const poll of polls) if (poll.people !== '[]') sessionIds.add(poll.session_id);
    const links = sessionIds.size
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
    for (const poll of polls) {
      if (poll.people === '[]') continue;
      const people = JSON.parse(poll.people) as number[];
      for (const [index, cutoff] of cutoffs.entries()) {
        const sessionWindows = windows[index]!;
        const result = results[index]!;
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
        const minutes = pollCoveredMinutes(poll.started_at_ms, poll.completed_at_ms, window.fromMs, window.toMs).filter(
          (minute) => window.spans.some((span) => minute < span.to && minute + 60000 > span.from),
        );
        const first = minutes[0];
        if (first === undefined) continue;
        for (const offset of people) {
          const id = personIds[offset]!;
          let person = result.get(id);
          if (!person) {
            person = new Map();
            result.set(id, person);
          }
          let observation = person.get(poll.session_id);
          if (!observation) {
            observation = { minutes: 1, first, last: first, startedAt: poll.stream_start };
            person.set(poll.session_id, observation);
          }
          // Windows start in order. Any earlier minute in this window has
          // already been counted, including overlaps from linked accounts.
          for (const minute of minutes)
            if (minute > observation.last) {
              observation.minutes++;
              observation.last = minute;
            }
        }
      }
    }
    return results;
  }
}
