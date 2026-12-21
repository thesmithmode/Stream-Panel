import test from 'node:test';
import assert from 'node:assert/strict';
import { readCacheKey, readCachePolicy } from '../src/read-cache-key.js';
import { cacheReadScope, cacheInvalidationScopes } from '../src/store-contract.js';
const now = Date.parse('2026-10-15T08:00:00Z');
test('moving analytics and People windows reuse polling keys but expire at the next interval', () => {
  const args = (at: number) => [{ fromMs: 0, toMs: at, movingEnd: true, source: 'all', sessionId: 'stream' }];
  assert.equal(readCacheKey('analytics', args(now), now), readCacheKey('analytics', args(now + 15000), now + 15000));
  assert.equal(readCacheKey('analytics', args(now), now), readCacheKey('analytics', args(now + 59000), now + 59000));
  assert.notEqual(readCacheKey('analytics', args(now), now), readCacheKey('analytics', args(now + 60000), now + 60000));
  for (const days of [7, 30]) {
    const people = (at: number) => ['', [], at - days * 86400000];
    assert.equal(readCacheKey('persons', people(now), now), readCacheKey('persons', people(now + 15000), now + 15000));
    const top = (at: number) => ['donations', undefined, [], 50, at - days * 86400000, undefined, 'RUB'];
    assert.equal(readCacheKey('personsTop', top(now), now), readCacheKey('personsTop', top(now + 15000), now + 15000));
  }
});
test('historical endpoints, filters, searches and periods remain distinct', () => {
  const first = { fromMs: 0, toMs: now - 86400000, source: 'all' };
  assert.equal(readCacheKey('analytics', [first], now), readCacheKey('analytics', [first], now + 15000));
  assert.notEqual(
    readCacheKey('analytics', [first], now),
    readCacheKey('analytics', [{ ...first, toMs: first.toMs + 1 }], now),
  );
  assert.notEqual(
    readCacheKey('analytics', [first], now),
    readCacheKey('analytics', [{ ...first, source: 'youtube' }], now),
  );
  assert.notEqual(readCacheKey('persons', ['a', [], 0], now), readCacheKey('persons', ['b', [], 0], now));
  assert.notEqual(
    readCacheKey('persons', ['', [], now - 7 * 86400000], now),
    readCacheKey('persons', ['', [], now - 30 * 86400000], now),
  );
  assert.equal(readCacheKey('summary', ['stream'], now), readCacheKey('summary', ['stream'], now + 15000));
});

test('stable facts retain a day while implicit clock-driven reports retain bounded freshness', () => {
  for (const method of ['subscriberHistory', 'personOptions', 'personBot', 'donations', 'sessionCalendar'])
    assert.equal(readCachePolicy(method, [], now)?.ttlMs, 86400000);
  assert.equal(readCachePolicy('analytics', [{ toMs: now }], now)?.ttlMs, 60000);
  assert.equal(readCachePolicy('analytics', [{ toMs: now - 30000 }], now)?.ttlMs, 300000);
  assert.equal(readCachePolicy('analytics', [{ toMs: now - 120000 }], now)?.ttlMs, 86400000);
  assert.equal(readCachePolicy('analytics', [{ toMs: now - 120000, rollingCore: true }], now)?.ttlMs, 300000);
  assert.equal(readCachePolicy('personFollowing', [], now)?.ttlMs, 300000);
  assert.equal(readCachePolicy('followingAnalytics', [], now)?.ttlMs, 300000);
  assert.equal(readCachePolicy('channelOverview', [], now), undefined);
  assert.equal(readCachePolicy('donationPeriodTotals', [], now), undefined);
  assert.equal(cacheReadScope('subscriberHistory', [{ streamsOnly: true }]), 'calendar');
  assert.equal(cacheReadScope('subscriberHistory', [{}]), 'subscribers');
  assert.ok(!cacheInvalidationScopes(['activity'])?.includes('directory'));
  assert.ok(cacheInvalidationScopes(['people'])?.includes('directory'));
  assert.ok(cacheInvalidationScopes(['donations'])?.includes('directory'));
  assert.ok(!cacheInvalidationScopes(['subscribers'])?.includes('calendar'));
});
test('ranking pages distinguish all filters and expire sliding windows', () => {
  const args: unknown[] = ['Иван', [], now - 7 * 86400000, 50, 50, 'humans', 'donations', 'RUB'];
  const key = readCacheKey('personsPage', args, now);
  for (const [index, value] of ['Иванов', ['nightbot'], 0, 100, 20, 'all', 'messages', 'USD'].entries())
    assert.notEqual(readCacheKey('personsPage', args.with(index, value), now), key);
  for (const advance of [1000, 60000]) {
    const next = readCacheKey('personsPage', args.with(2, now + advance - 7 * 86400000), now + advance);
    assert.equal(next === key, advance === 1000);
  }
  for (const domain of ['people', 'donations', 'activity', 'analyticsPresentation', 'cacheDonationLinks']) {
    for (const method of ['personsPage', 'compareSessions'] as const)
      assert.ok(cacheInvalidationScopes([domain])?.includes(cacheReadScope(method)));
  }
});

test('donation totals follow minute boundaries while preserving the bot filter', () => {
  const key = (at: number, excluded: string[] | false = []) => readCacheKey('donationPeriodTotals', [excluded], at);
  assert.equal(key(now), key(now + 59999));
  assert.notEqual(key(now + 59999), key(now + 60000));
  assert.notEqual(key(now), key(now, false));
  assert.notEqual(key(now), key(now, ['custom-bot']));
});

test('fixed analytics cutoffs are exact even within a second of a live request', () => {
  const at = now + 200;
  for (const method of ['analytics', 'clockAudience']) {
    const fixed = (toMs: number) => readCacheKey(method, [{ fromMs: 0, toMs }], at);
    assert.notEqual(fixed(now), fixed(now + 1));
    const live = (toMs: number) => readCacheKey(method, [{ fromMs: 0, toMs, movingEnd: true }], toMs);
    assert.equal(live(now), live(now + 15000));
    assert.notEqual(live(now), fixed(now));
  }
});
