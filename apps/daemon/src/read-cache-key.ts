import { normalizeCoreOptions } from '../../../packages/core/src/core-classification.js';
import { READ_CACHE_TTL_MS } from './read-cache.js';
/** Moving live/rolling windows share one bounded polling interval.
 * Historical endpoints and all non-time filters stay exact. Queries still use original args. */
export function readCacheKey(method: string, args: unknown[], now = Date.now()): string {
  const moving = (value: unknown, offset = 0) =>
    typeof value === 'number' && Math.abs(value - (now - offset)) < 1000
      ? { rollingOffset: offset, tick: Math.floor(now / READ_CACHE_TTL_MS) }
      : value;
  const rolling = (value: unknown) => {
    for (const days of [7, 30]) {
      const normalized = moving(value, days * 86400000);
      if (normalized !== value) return normalized;
    }
    return value;
  };
  const key = [...args];
  // totals30 moves even without writes. Match the UI bucket so two cache lifetimes cannot stack.
  if (method === 'donationPeriodTotals') key.push(Math.floor(now / READ_CACHE_TTL_MS));
  if ((method === 'analytics' || method === 'clockAudience') && args[0] && typeof args[0] === 'object') {
    const options = args[0] as Record<string, unknown>;
    // Only the route knows whether the cutoff advances. A fixed endpoint can
    // be just milliseconds behind now, including a completed minute.
    key[0] = {
      ...normalizeCoreOptions(options),
      toMs:
        options.movingEnd && typeof options.toMs === 'number'
          ? { tick: Math.floor(options.toMs / READ_CACHE_TTL_MS) }
          : options.toMs,
    };
  }
  if (method === 'persons' || method === 'personsPage') key[2] = rolling(args[2]);
  if (method === 'personsTop') key[4] = rolling(args[4]);
  return JSON.stringify([method, key]);
}

const day = 86400000;
const fiveMinutes = 300000;
const durableReads = new Set([
  'followerChanges',
  'sessionCalendar',
  'subscriberHistory',
  'streamMetadata',
  'personNotes',
  'personMetadata',
  'donorNicknames',
  'donorBindings',
  'personOptions',
  'candidatePersons',
  'personBot',
  'donation',
  'donations',
  'donationAudit',
]);

/** Retention is an upper bound, not a polling interval. Fact changes invalidate
 * independently; implicit clock-dependent calculations still have short deadlines. */
export function readCachePolicy(method: string, args: readonly unknown[], now = Date.now()) {
  if (durableReads.has(method)) return { ttlMs: day, compressed: true };
  if (method === 'personFollowing' || method === 'followingAnalytics') return { ttlMs: fiveMinutes, compressed: true };
  if (method === 'analytics' || method === 'clockAudience') {
    const options = args[0] as { toMs?: number; rollingCore?: boolean } | undefined;
    // Near-now requests move even without a write. Do not retain obsolete
    // polling keys for a whole day; the persistent SQLite facts remain reusable.
    const to = options?.toMs;
    const moving = typeof to === 'number' && Math.abs(to - now) < 1000;
    const recent = typeof to === 'number' && to >= now - 60000;
    return {
      ttlMs: moving ? READ_CACHE_TTL_MS : recent || options?.rollingCore ? fiveMinutes : day,
      compressed: true,
    };
  }
  return undefined;
}
