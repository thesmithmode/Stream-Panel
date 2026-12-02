import { operationsWithPolicy } from './store-contract.js';
import { serialize, deserialize } from 'node:v8';
import { gzipSync, gunzipSync } from 'node:zlib';
export const READ_CACHE_TTL_MS = 30000;
/** Cached results survive polling between writes; domain writes invalidate versioned keys.
 * Derived data only. SQLite remains authoritative. */
export class ReadCache {
  private version = 0;
  private pending = new Map<string, Promise<unknown>>();
  private local = new Map<string, { until: number; value?: unknown; payload?: Buffer; bytes: number }>();
  private localBytes = 0;
  invalidate() {
    this.version++;
    this.local.clear();
    this.localBytes = 0;
    this.pending.clear();
  }
  async read<T>(key: string, load: () => Promise<T>, policy?: { ttlMs: number; compressed: boolean }): Promise<T> {
    const version = this.version,
      cacheKey = `${version}:${key}`,
      cached = this.local.get(cacheKey);
    if (cached && cached.until > Date.now())
      return (
        cached.payload
          ? deserialize(gunzipSync(cached.payload, { maxOutputLength: 16_000_000 }))
          : structuredClone(cached.value)
      ) as T;
    const prior = this.pending.get(cacheKey);
    if (prior) return structuredClone(await prior) as T;
    const task = (async () => {
      const value = await load();
      const until = Date.now() + (policy?.ttlMs ?? READ_CACHE_TTL_MS);
      if (value && typeof value === 'object' && 'preparing' in value && value.preparing === true) return value;
      if (version === this.version) {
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
      }
      return value;
    })();
    this.pending.set(cacheKey, task);
    try {
      return structuredClone(await task);
    } finally {
      if (this.pending.get(cacheKey) === task) this.pending.delete(cacheKey);
    }
  }
  close() {
    this.invalidate();
  }
}
export const cachedReads = operationsWithPolicy('cached');
/** Uncached reads must not invalidate unrelated derived data. */
export const uncachedReads = operationsWithPolicy('read');
