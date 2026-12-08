import type Database from 'better-sqlite3';

export type AttendancePoll = { at: number; status: 'complete' | 'partial' | 'failed'; present: number };
export type AttendanceRun = { join: number; first: number; last: number };
const MAX_POLL_GAP = 120_000;
const MESSAGE_LEAD = 10_000;

/** Use completed sweeps as observations, never their minute-rounded report windows. */
export function attendanceRuns(
  polls: AttendancePoll[],
  partStart: number,
  firstMessage: (from: number, to: number) => number | undefined,
) {
  const runs: AttendanceRun[] = [];
  let lastAbsent: number | undefined;
  let previous: AttendancePoll | undefined;
  let run: AttendanceRun | undefined;
  for (const poll of polls) {
    if (poll.status !== 'complete') {
      // Preserve the last known presence, but don't infer an arrival across a failed sweep.
      previous = undefined;
      continue;
    }
    if (!poll.present) {
      lastAbsent = poll.at;
      run = undefined;
    } else if (run && poll.at - run.last <= MAX_POLL_GAP) {
      run.last = poll.at;
    } else {
      let join = poll.at;
      if (previous && !previous.present && poll.at > previous.at && poll.at - previous.at <= MAX_POLL_GAP) {
        const message = firstMessage(previous.at + 1, poll.at + MESSAGE_LEAD);
        join =
          message === undefined
            ? Math.floor((previous.at + poll.at) / 2)
            : Math.max(previous.at, Math.min(poll.at, message - MESSAGE_LEAD));
      } else if (runs.length === 0) {
        // A message can confirm presence before the first usable positive poll,
        // even when there is no reliable negative poll to estimate a midpoint.
        const from = Math.max(partStart, poll.at - MAX_POLL_GAP, (lastAbsent ?? -1) + 1);
        const message = from <= poll.at ? firstMessage(from, poll.at) : undefined;
        if (message !== undefined) join = Math.max(partStart, lastAbsent ?? partStart, message - MESSAGE_LEAD);
      }
      run = { join, first: poll.at, last: poll.at };
      runs.push(run);
    }
    previous = poll;
  }
  return runs;
}

type TwitchPart = { streamId: string; accountId: string; start: number; end: number | null };
export function twitchAttendanceParts(db: Database.Database, session: string, account: string | null) {
  return db
    .prepare(
      `SELECT external_id AS streamId, account_id AS accountId, started_at_ms AS start, ended_at_ms AS end
    FROM logical_platform_streams
    WHERE session_id=? AND platform='twitch' AND (? IS NULL OR account_id=?)
      AND NOT EXISTS(SELECT 1 FROM session_tombstones WHERE session_id=?)
    ORDER BY started_at_ms,external_id`,
    )
    .all(session, account, account, session) as TwitchPart[];
}

export function twitchAttendanceRuns(db: Database.Database, session: string, person: string) {
  const parts = twitchAttendanceParts(db, session, null);
  const polls = db.prepare(`
    SELECT p.completed_at_ms AS at,p.status,EXISTS(
      SELECT 1 FROM identities i INDEXED BY identities_person
      CROSS JOIN presence_identity_keys ik ON ik.identity_id=i.id
      CROSS JOIN presence_poll_keys pk ON pk.poll_id=p.id
      JOIN presence_members_compact m ON m.identity_key=ik.key AND m.poll_key=pk.key
      WHERE i.person_id=? AND i.source='twitch' AND i.account_id=p.account_id
    ) AS present
    FROM logical_presence_polls p
    WHERE p.session_id=? AND p.account_id=? AND p.completed_at_ms>=? AND p.completed_at_ms<?
    ORDER BY p.completed_at_ms,(SELECT key FROM presence_poll_keys WHERE poll_id=p.id)`);
  const message = db.prepare(`
    SELECT min(e.occurred_at_ms) AS at
    FROM events e INDEXED BY events_type_time JOIN identities i ON i.id=e.identity_id
    WHERE EXISTS(SELECT 1 FROM logical_event_sessions es WHERE es.event_id=e.id AND es.session_id=?)
      AND e.account_id=? AND e.source='twitch' AND e.type='chat.message'
      AND i.person_id=? AND e.occurred_at_ms BETWEEN ? AND ?
      AND (json_extract(e.payload_json,'$.originChannelId') IS NULL OR json_extract(e.payload_json,'$.originChannelId')=e.account_id)`);
  return parts.flatMap((part, index) => {
    // An estimated prior end can overlap a replacement broadcast. Don't assign the new poll to both.
    const end = Math.min(part.end ?? Number.MAX_SAFE_INTEGER, parts[index + 1]?.start ?? Number.MAX_SAFE_INTEGER);
    if (end <= part.start) return [];
    return attendanceRuns(
      polls.all(person, session, part.accountId, part.start, end) as AttendancePoll[],
      part.start,
      (from, to) =>
        (message.get(session, part.accountId, person, from, Math.min(to, end - 1)) as { at: number | null }).at ??
        undefined,
    ).map((run) => ({ ...run, streamId: part.streamId }));
  });
}
