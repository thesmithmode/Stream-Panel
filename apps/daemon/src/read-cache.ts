import { operationsWithPolicy } from './store-contract.js';
import { serialize, deserialize } from 'node:v8';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { createClient } from 'redis';
const redisClient = (url: string) =>
  createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 300, reconnectStrategy: false } });
// The shortest automatic UI refresh and live viewer polling interval is one minute.
export const READ_CACHE_TTL_MS = 60000;
/** Cached results survive polling between writes; domain writes invalidate versioned keys.
 * Derived data only. SQLite remains authoritative; a Redis outage never blocks collection. */
export class ReadCache {
  private readonly prefix = `sp:${randomUUID()}:`;
  private version = 0;
  private readonly scopeVersions = new Map<string, number>();
  private pending = new Map<string, Promise<unknown>>();
  private local = new Map<string, { until: number; value?: unknown; payload?: Buffer; bytes: number }>();
  private localBytes = 0;
  private redis: ReturnType<typeof redisClient> | undefined;
  private retryAt = 0;
  private closed = false;
  constructor(private readonly url = process.env.STREAM_PANEL_REDIS_URL) {
    this.connectRedis();
  }
  private disconnectRedis() {
    const redis = this.redis;
    this.redis = undefined;
    this.retryAt = Date.now() + 5000;
    if (redis?.isOpen) redis.destroy();
  }
  private connectRedis() {
    if (this.closed || !this.url || this.redis?.isOpen || Date.now() < this.retryAt) return;
    this.disconnectRedis();
    try {
      const redis = redisClient(this.url);
      this.redis = redis;
      redis.on('error', () => {});
      void redis.connect().catch(() => {
        if (this.redis === redis) this.disconnectRedis();
      });
    } catch {
      this.redis = undefined;
    }
  }
  invalidate(scopes?: readonly string[]) {
    if (!scopes) {
      this.version++;
      this.scopeVersions.clear();
      this.local.clear();
      this.localBytes = 0;
      this.pending.clear();
      return;
    }
    for (const scope of scopes) {
      const generation = this.scopeVersions.get(scope) ?? 0;
      this.scopeVersions.set(scope, generation + 1);
      const prefix = `${this.version}:${scope}:${generation}:`;
      for (const [key, entry] of this.local)
        if (key.startsWith(prefix)) {
          this.local.delete(key);
          this.localBytes -= entry.bytes;
        }
      for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key);
    }
  }
  async read<T>(
    key: string,
    load: () => Promise<T>,
    policy?: { ttlMs: number; compressed: boolean },
    scope = 'all',
  ): Promise<T> {
    this.connectRedis();
    const version = this.version,
      generation = this.scopeVersions.get(scope) ?? 0,
      cacheKey = `${version}:${scope}:${generation}:${key}`,
      cached = this.local.get(cacheKey);
    if (cached && cached.until > Date.now()) {
      // Retain frequently opened screens instead of evicting them by insertion order.
      this.local.delete(cacheKey);
      this.local.set(cacheKey, cached);
      return (
        cached.payload
          ? deserialize(gunzipSync(cached.payload, { maxOutputLength: 16_000_000 }))
          : structuredClone(cached.value)
      ) as T;
    }
    const prior = this.pending.get(cacheKey);
    if (prior) return structuredClone(await prior) as T;
    const task = (async () => {
      const redisKey = this.prefix + createHash('sha256').update(cacheKey).digest('hex');
      let value: T | undefined,
        until = 0,
        redisHit = false;
      if (this.redis?.isReady) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const raw = await Promise.race([
            this.redis.get(redisKey),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => {
                this.disconnectRedis();
                resolve(null);
              }, 100);
            }),
          ]);
          if (raw !== null && Buffer.byteLength(raw) <= 2_000_000) {
            const entry = JSON.parse(raw);
            if (
              entry &&
              typeof entry.until === 'number' &&
              entry.until > Date.now() &&
              typeof entry.payload === 'string' &&
              (entry.encoding === 'v8' || entry.encoding === 'v8-gzip')
            ) {
              const data = Buffer.from(entry.payload, 'base64');
              value = deserialize(
                entry.encoding === 'v8-gzip' ? gunzipSync(data, { maxOutputLength: 16_000_000 }) : data,
              ) as T;
              until = entry.until;
              redisHit = true;
            }
          }
        } catch {
          /* Read from SQLite. */
        } finally {
          clearTimeout(timer);
        }
      }
      if (!redisHit) {
        value = await load();
        until = Date.now() + (policy?.ttlMs ?? READ_CACHE_TTL_MS);
      }
      if (value && typeof value === 'object' && 'preparing' in value && value.preparing === true) return value;
      if (version === this.version && generation === (this.scopeVersions.get(scope) ?? 0)) {
        const serialized = serialize(value);
        const payload =
          policy?.compressed && serialized.byteLength > 2_000_000 && serialized.byteLength <= 16_000_000
            ? gzipSync(serialized, { level: 1 })
            : undefined;
        const bytes = payload?.byteLength ?? serialized.byteLength;
        if (bytes <= 2_000_000) {
          for (const [key, entry] of this.local)
            if (entry.until <= Date.now() || key === cacheKey) {
              this.local.delete(key);
              this.localBytes -= entry.bytes;
            }
          while (this.local.size >= 128 || this.localBytes + bytes > 8_000_000) {
            const key = this.local.keys().next().value!;
            this.localBytes -= this.local.get(key)!.bytes;
            this.local.delete(key);
          }
          this.local.set(cacheKey, { until, ...(payload ? { payload } : { value: structuredClone(value) }), bytes });
          this.localBytes += bytes;
        }
        if (!redisHit && this.redis?.isReady && serialized.byteLength <= 16_000_000) {
          // Reuse the native serialization; Redis retains large compressible reads of any cached operation.
          const compressed =
            payload ?? (serialized.byteLength > 65536 ? gzipSync(serialized, { level: 1 }) : undefined);
          const data = compressed && compressed.length < serialized.length ? compressed : serialized;
          const raw = JSON.stringify({
            until,
            encoding: data === serialized ? 'v8' : 'v8-gzip',
            payload: data.toString('base64'),
          });
          if (until > Date.now() && Buffer.byteLength(raw) <= 2_000_000)
            void this.redis.set(redisKey, raw, { PX: Math.max(1, until - Date.now()) }).catch(() => {});
        }
      }
      return value as T;
    })();
    this.pending.set(cacheKey, task);
    try {
      return structuredClone(await task);
    } finally {
      if (this.pending.get(cacheKey) === task) this.pending.delete(cacheKey);
    }
  }
  close() {
    this.closed = true;
    this.invalidate();
    this.disconnectRedis();
  }
}
export const cachedReads = operationsWithPolicy('cached');
/** Uncached reads must not invalidate unrelated derived data. */
export const uncachedReads = operationsWithPolicy('read');
