import type Database from 'better-sqlite3';
import type { SessionGroups } from './session-groups.js';

export class ProfileChanges {
  constructor(
    private readonly db: Database.Database,
    private readonly reads: Database.Database,
    private readonly groups: Pick<SessionGroups, 'root'>,
  ) {}

  changeStamp() {
    return (this.db.prepare('SELECT coalesce(sum(revision),0) value FROM ui_revisions').get() as { value: number })
      .value;
  }

  cacheRevisions(): Record<string, number> {
    return Object.fromEntries(
      (
        this.db
          .prepare(
            'SELECT domain,revision FROM ui_revisions UNION ALL SELECT domain,revision FROM analytics_cache_revisions',
          )
          .all() as {
          domain: string;
          revision: number;
        }[]
      ).map((row) => [row.domain, row.revision]),
    );
  }

  changes(sessionId?: string) {
    const versions = Object.fromEntries(
      (this.db.prepare('SELECT domain,revision FROM ui_revisions').all() as { domain: string; revision: number }[]).map(
        (r) => [r.domain, r.revision],
      ),
    );
    const active = this.reads
      .prepare(
        'SELECT id FROM sessions s WHERE ended_at_ms IS NULL AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) ORDER BY started_at_ms DESC LIMIT 1',
      )
      .get() as { id: string } | undefined;
    const selected = sessionId ? this.groups.root(sessionId) : '';
    const stream = selected
      ? (this.reads
          .prepare(
            `SELECT s.id,s.ended_at_ms endedAt,coalesce(sum(v.activity+v.money),0) revision,
               coalesce(sum(v.activity),0) activityRevision
             FROM sessions s LEFT JOIN analytics_fact_versions v
               ON v.session_id=s.id OR v.session_id IN(SELECT member_id FROM session_groups WHERE group_id=s.id)
             WHERE s.id=? GROUP BY s.id`,
          )
          .get(selected) as
          { id: string; endedAt: number | null; revision: number; activityRevision: number } | undefined)
      : undefined;
    return { versions, activeStream: active?.id ?? null, stream: stream ?? null };
  }

  streamMatchContext(sessionId: string) {
    const id = this.groups.root(sessionId);
    const row = this.reads
      .prepare(
        `SELECT s.started_at_ms startedAt,s.id=(SELECT x.id FROM sessions x WHERE NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=x.id) ORDER BY x.started_at_ms DESC,x.id LIMIT 1) latest FROM sessions s WHERE s.id=? AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)`,
      )
      .get(id) as { startedAt: number; latest: number } | undefined;
    return row ? { startedAt: row.startedAt, latest: !!row.latest } : null;
  }

  matchingStream(startedAt: number, latest = false) {
    if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new Error('INVALID_STREAM_DATE');
    const where = latest
      ? ''
      : "AND date(s.started_at_ms/1000,'unixepoch','+3 hours')=date(?/1000,'unixepoch','+3 hours')";
    return (
      (
        this.reads
          .prepare(
            `SELECT s.id FROM sessions s WHERE NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) ${where} ORDER BY ${latest ? 's.started_at_ms DESC' : 'abs(s.started_at_ms-?),s.started_at_ms'},s.id LIMIT 1`,
          )
          .get(...(latest ? [] : [startedAt, startedAt])) as { id: string } | undefined
      )?.id ?? null
    );
  }
}
