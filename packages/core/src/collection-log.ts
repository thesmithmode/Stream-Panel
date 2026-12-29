import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp } from './domain.js';

export class CollectionLog {
  constructor(private readonly db: Database.Database) {}

  collectionLifecycle(action: 'start' | 'heartbeat' | 'stop', at: number): void {
    assertTimestamp(at);
    if (!['start', 'heartbeat', 'stop'].includes(action)) throw new Error('INVALID_COLLECTION_ACTION');
    this.db
      .transaction(() => {
        const previous = this.db.prepare('SELECT last_seen_ms,running FROM collector_state WHERE id=1').get() as
          { last_seen_ms: number; running: number } | undefined;
        if (previous && at < previous.last_seen_ms) throw new Error('STALE_COLLECTION_STATE');
        if (action === 'start' && previous) {
          const open = this.db
            .prepare(
              "UPDATE collection_gaps SET ended_at_ms=? WHERE source='collector' AND reason='collector_stopped' AND ended_at_ms IS NULL",
            )
            .run(at);
          if (!open.changes && previous.running)
            this.gap('collector', 'collector_restarted', previous.last_seen_ms, at);
        }
        if (action === 'stop' && previous?.running) this.gap('collector', 'collector_stopped', at, null);
        this.db
          .prepare(
            'INSERT INTO collector_state VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET last_seen_ms=excluded.last_seen_ms,running=excluded.running',
          )
          .run(at, Number(action !== 'stop'));
      })
      .immediate();
  }

  gap(source: string, reason: string, fromMs: number, toMs: number | null): void {
    assertTimestamp(fromMs);
    if (toMs !== null) assertTimestamp(toMs);
    this.db
      .prepare('INSERT INTO collection_gaps VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), source, reason, fromMs, toMs);
  }

  gaps(): Record<string, unknown>[] {
    return this.db.prepare('SELECT * FROM collection_gaps ORDER BY started_at_ms DESC LIMIT 50').all() as Record<
      string,
      unknown
    >[];
  }
}
