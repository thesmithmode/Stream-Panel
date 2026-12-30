import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp } from './domain.js';

export class StreamSessionLifecycle {
  constructor(private readonly db: Database.Database) {}

  assignEvent(id: string, accountId: string, atMs: number): void {
    // v1 has one Twitch channel: known-time DA facts share that channel's session.
    const source = (
      this.db.prepare('SELECT source FROM events WHERE id=?').get(id) as {
        source: string;
      }
    ).source;
    const session = this.db
      .prepare(
        `SELECT id FROM sessions WHERE (account_id = ? OR kind = 'manual' OR ? = 'donationalerts' OR EXISTS(SELECT 1 FROM platform_streams p WHERE p.session_id=sessions.id AND p.account_id=? AND p.platform=? AND p.started_at_ms<=? AND (p.ended_at_ms IS NULL OR p.ended_at_ms>?)))
      AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=sessions.id) AND started_at_ms <= ? AND (ended_at_ms IS NULL OR ended_at_ms > ?) ORDER BY kind='platform' DESC, started_at_ms DESC LIMIT 1`,
      )
      .get(accountId, source, accountId, source, atMs, atMs, atMs, atMs) as { id: string } | undefined;
    if (session) this.db.prepare('INSERT OR REPLACE INTO event_sessions VALUES (?, ?)').run(id, session.id);
  }

  startSession(
    accountId: string,
    streamId: string,
    startedAtMs: number,
    kind: 'platform' | 'manual',
    nowMs: number,
  ): string {
    assertTimestamp(startedAtMs);
    assertTimestamp(nowMs);
    return this.db
      .transaction(() => {
        const prior = this.db
          .prepare('SELECT id FROM sessions WHERE account_id = ? AND stream_id = ?')
          .get(accountId, streamId) as { id: string } | undefined;
        if (prior) {
          if (kind === 'platform')
            this.db
              .prepare(
                `
          INSERT OR IGNORE INTO platform_streams
            (platform,account_id,external_id,session_id,started_at_ms,ended_at_ms,last_observed_at_ms)
          SELECT 'twitch',account_id,stream_id,id,started_at_ms,ended_at_ms,recording_started_at_ms
          FROM sessions WHERE id=? AND kind='platform'
        `,
              )
              .run(prior.id);
          return prior.id;
        }
        const closed = this.db
          .prepare(
            "UPDATE sessions SET ended_at_ms = ?, end_quality = 'estimated' WHERE account_id = ? AND ended_at_ms IS NULL",
          )
          .run(startedAtMs, accountId);
        if (closed.changes)
          this.db
            .prepare(
              "UPDATE platform_streams SET ended_at_ms=? WHERE session_id IN (SELECT id FROM sessions WHERE account_id=? AND ended_at_ms=? AND end_quality='estimated') AND ended_at_ms IS NULL",
            )
            .run(startedAtMs, accountId, startedAtMs);
        const id = randomUUID();
        this.db
          .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, NULL, 'unknown')")
          .run(id, accountId, streamId, kind, startedAtMs, nowMs);
        if (kind === 'platform')
          this.db
            .prepare(
              `
        INSERT OR IGNORE INTO platform_streams
          (platform,account_id,external_id,session_id,started_at_ms,ended_at_ms,last_observed_at_ms)
        VALUES ('twitch',?,?,?, ?,NULL,?)
      `,
            )
            .run(accountId, streamId, id, startedAtMs, nowMs);
        const events = this.db
          .prepare(
            "SELECT id, account_id, occurred_at_ms FROM effective_events WHERE (account_id = ? OR source='donationalerts' OR ?='manual') AND occurred_at_ms >= ?",
          )
          .all(accountId, kind, startedAtMs) as {
          id: string;
          account_id: string;
          occurred_at_ms: number;
        }[];
        for (const event of events) this.assignEvent(event.id, event.account_id, event.occurred_at_ms);
        return id;
      })
      .immediate();
  }

  endSession(id: string, atMs: number, quality = 'observed'): void {
    assertTimestamp(atMs);
    this.db.transaction(() => this.endSessionInTransaction(id, atMs, quality)).immediate();
  }

  endSessionInTransaction(id: string, atMs: number, quality: string): void {
    const ended = this.db
      .prepare(
        'UPDATE sessions SET ended_at_ms = ?, end_quality = ? WHERE id = ? AND ended_at_ms IS NULL AND started_at_ms <= ?',
      )
      .run(atMs, quality, id, atMs);
    if (!ended.changes) return;
    this.db
      .prepare(
        'UPDATE platform_streams SET ended_at_ms=(SELECT ended_at_ms FROM sessions WHERE id=?) WHERE session_id=? AND ended_at_ms IS NULL',
      )
      .run(id, id);
    this.db
      .prepare(
        `DELETE FROM event_sessions WHERE session_id = ? AND event_id IN (SELECT id FROM effective_events WHERE occurred_at_ms >= ?)`,
      )
      .run(id, atMs);
  }

  /** Hide the complete logical recording; immutable provider links prevent rediscovery. */
  deleteSession(id: string, atMs: number): void {
    assertTimestamp(atMs);
    this.db
      .transaction(() => {
        const members = this.db
          .prepare('SELECT member_id AS id FROM session_groups WHERE group_id=? UNION SELECT ? AS id')
          .all(id, id) as { id: string }[];
        const rows = members
          .map(
            (member) =>
              this.db.prepare('SELECT id,kind,ended_at_ms FROM sessions WHERE id=?').get(member.id) as
                { id: string; kind: string; ended_at_ms: number | null } | undefined,
          )
          .filter((row) => row !== undefined);
        if (!rows.length) throw new Error('SESSION_NOT_FOUND');
        if (rows.some((row) => row.kind === 'platform' && row.ended_at_ms === null)) throw new Error('SESSION_ACTIVE');
        for (const row of rows) {
          if (row.kind === 'manual') {
            this.deleteManualSession(row.id, atMs);
            continue;
          }
          this.db.prepare('INSERT OR IGNORE INTO session_tombstones VALUES (?,?,?)').run(row.id, atMs, '[]');
        }
      })
      .immediate();
  }

  deleteManualSession(id: string, atMs: number): void {
    assertTimestamp(atMs);
    this.db
      .transaction(() => {
        const session = this.db.prepare('SELECT kind,started_at_ms FROM sessions WHERE id=?').get(id) as
          { kind: string; started_at_ms: number } | undefined;
        if (!session) throw new Error('SESSION_NOT_FOUND');
        if (session.kind !== 'manual' || this.db.prepare('SELECT 1 FROM platform_streams WHERE session_id=?').get(id))
          throw new Error('PLATFORM_SESSION_MANAGED_AUTOMATICALLY');
        if (this.db.prepare('SELECT 1 FROM session_tombstones WHERE session_id=?').get(id)) return;
        const events = this.db
          .prepare(
            'SELECT e.id,e.source,e.account_id,e.occurred_at_ms FROM effective_events e JOIN event_sessions es ON es.event_id=e.id WHERE es.session_id=?',
          )
          .all(id) as { id: string; source: string; account_id: string; occurred_at_ms: number | null }[];
        this.endSessionInTransaction(id, Math.max(atMs, session.started_at_ms), 'manual');
        this.db
          .prepare('INSERT INTO session_tombstones VALUES (?,?,?)')
          .run(id, atMs, JSON.stringify(events.map((event) => event.id)));
        this.db.prepare('DELETE FROM event_sessions WHERE session_id=?').run(id);
        for (const event of events) {
          if (event.occurred_at_ms === null) continue;
          const candidates = this.db
            .prepare(
              `SELECT DISTINCT ps.session_id FROM platform_streams ps JOIN sessions s ON s.id=ps.session_id
          WHERE s.kind='platform' AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) AND ps.started_at_ms<=?
           AND (ps.ended_at_ms IS NULL OR ps.ended_at_ms>?) AND (s.ended_at_ms IS NULL OR s.ended_at_ms>?)
           AND (?='donationalerts' OR (ps.platform=? AND ps.account_id=?)) LIMIT 2`,
            )
            .all(
              event.occurred_at_ms,
              event.occurred_at_ms,
              event.occurred_at_ms,
              event.source,
              event.source,
              event.account_id,
            ) as { session_id: string }[];
          if (candidates.length === 1)
            this.db.prepare('INSERT INTO event_sessions VALUES (?,?)').run(event.id, candidates[0]!.session_id);
        }
      })
      .immediate();
  }
}
