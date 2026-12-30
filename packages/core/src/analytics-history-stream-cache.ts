import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AnalyticsOptions } from './analytics.js';
import type { Report, Session } from './analytics-history-presentation.js';
export type HistoryCachePolicy = {
  availableBytes?: () => number;
  maxBytes?: number;
  /** @deprecated Alias for maxStreamCacheBytes; excludes durable full-stream facts. */
  maxTotalBytes?: number;
  maxStreamCacheBytes?: number;
  maxCompletedBytes?: number;
  maxReportBytes?: number;
};
export class AnalyticsHistoryStreamCache {
  constructor(
    private readonly db: Database.Database,
    private readonly cachePolicy: HistoryCachePolicy,
    private readonly statement: (sql: string) => Database.Statement,
  ) {}
  key(options: AnalyticsOptions, session: Session): string {
    const fields = {
      ...((options.regularThresholdPercent ?? 80) !== 80 ? { threshold: options.regularThresholdPercent } : {}),
      // Only reports including bots need new partial-minute totals.
      format: options.excludedLogins === false ? 15 : 14,
      ...(options.membershipOnly ? { membershipOnly: true } : {}),
      members: session.members ?? null,
      from: Math.max(options.fromMs, session.started_at_ms),
      to: session.ended_at_ms === null ? options.toMs : Math.min(options.toMs, session.ended_at_ms),
      source: options.source ?? 'all',
      category: options.category ?? '',
      timezone: options.timezone ?? 'Europe/Moscow',
      chatWindowMinutes: options.chatWindowMinutes ?? 5,
      excluded: options.excludedLogins === false ? false : [...(options.excludedLogins ?? [])].sort(),
      owner: options.ownerId ?? '',
      youtube: options.youtubeAccount ?? '',
    };
    return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
  }
  cached(options: AnalyticsOptions, session: Session, global: number): Report | undefined {
    if (session.ended_at_ms === null) return undefined;
    const row = this.statement(
      'SELECT payload FROM analytics_stream_cache WHERE session_id=? AND cache_key=? AND revision=? AND global_revision=?',
    ).get(session.id, this.key(options, session), session.revision, global) as
      | {
          payload: Buffer;
        }
      | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(
        gunzipSync(row.payload, { maxOutputLength: this.cachePolicy.maxBytes ?? 16 * 1024 * 1024 }).toString(),
      ) as Report;
    } catch {
      this.statement('DELETE FROM analytics_stream_cache WHERE session_id=? AND cache_key=?').run(
        session.id,
        this.key(options, session),
      );
      return undefined;
    }
  }
  /** Derived reports may be evicted; facts and late corrections remain authoritative. */
  trimCache(protectedSession: string, protectedKey: string): boolean {
    const limit = this.cachePolicy.maxStreamCacheBytes ?? this.cachePolicy.maxTotalBytes ?? 128 * 1024 * 1024;
    let total = (
        this.statement('SELECT coalesce(sum(length(payload)),0) AS bytes FROM analytics_stream_cache').get() as {
          bytes: number;
        }
      ).bytes,
      evicted = false;
    while (total > limit) {
      // Bound JS allocations even when years of reports are present.
      const rows = this.statement(
        'SELECT session_id,cache_key,length(payload) AS bytes FROM analytics_stream_cache WHERE session_id<>? OR cache_key<>? ORDER BY updated_at_ms,session_id,cache_key LIMIT 64',
      ).all(protectedSession, protectedKey) as { session_id: string; cache_key: string; bytes: number }[];
      if (!rows.length) break;
      for (const row of rows) {
        if (total <= limit) break;
        this.statement('DELETE FROM analytics_stream_cache WHERE session_id=? AND cache_key=?').run(
          row.session_id,
          row.cache_key,
        );
        total -= row.bytes;
        evicted = true;
      }
    }
    return evicted;
  }
  save(options: AnalyticsOptions, session: Session, global: number, report: Report, allowEviction = true) {
    if (session.ended_at_ms === null) return;
    const serialized = JSON.stringify(report);
    if (Buffer.byteLength(serialized) > (this.cachePolicy.maxBytes ?? 16 * 1024 * 1024)) return false;
    let available = this.cachePolicy.availableBytes?.() ?? Infinity;
    if (!this.cachePolicy.availableBytes && this.db.name !== ':memory:') {
      const disk = statfsSync(dirname(this.db.name));
      available = disk.bavail * disk.bsize;
    }
    if (available < 1024 * 1024 * 1024) return false;
    const payload = gzipSync(serialized);
    if (
      payload.byteLength > (this.cachePolicy.maxStreamCacheBytes ?? this.cachePolicy.maxTotalBytes ?? 128 * 1024 * 1024)
    )
      return false;
    if (!allowEviction) {
      const retained = (
        this.statement(
          'SELECT coalesce(sum(length(payload)),0) AS bytes FROM analytics_stream_cache WHERE NOT(session_id=? AND (cache_key=? OR revision<>? OR global_revision<>?))',
        ).get(session.id, this.key(options, session), session.revision, global) as { bytes: number }
      ).bytes;
      if (
        retained + payload.byteLength >
        (this.cachePolicy.maxStreamCacheBytes ?? this.cachePolicy.maxTotalBytes ?? 128 * 1024 * 1024)
      )
        return false;
    }
    return this.db
      .transaction(() => {
        this.statement(
          'DELETE FROM analytics_stream_cache WHERE session_id=? AND (revision<>? OR global_revision<>?)',
        ).run(session.id, session.revision, global);
        this.statement(
          'INSERT INTO analytics_stream_cache VALUES (?,?,?,?,?,?) ON CONFLICT(session_id,cache_key) DO UPDATE SET revision=excluded.revision,global_revision=excluded.global_revision,payload=excluded.payload,updated_at_ms=excluded.updated_at_ms',
        ).run(session.id, this.key(options, session), session.revision, global, payload, Date.now());
        this.statement(
          'DELETE FROM analytics_stream_cache WHERE session_id=? AND cache_key<>? AND cache_key NOT IN(SELECT cache_key FROM analytics_stream_cache WHERE session_id=? AND cache_key<>? ORDER BY updated_at_ms DESC,cache_key DESC LIMIT 15)',
        ).run(session.id, this.key(options, session), session.id, this.key(options, session));
        return !this.trimCache(session.id, this.key(options, session));
      })
      .immediate();
  }
}
