import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadCache, READ_CACHE_TTL_MS } from '../src/read-cache.js';
test('local-only cache preserves cloneable values without requiring JSON serialization', async () => {
  const cache = new ReadCache();
  try {
    const value = { amount: 100n };
    let loads = 0;
    const first = await cache.read('native', async () => {
      loads++;
      return value;
    });
    first.amount = 0n;
    assert.deepEqual(
      await cache.read('native', async () => {
        loads++;
        return value;
      }),
      { amount: 100n },
    );
    assert.equal(loads, 1);
  } finally {
    cache.close();
  }
});
test('cached reads deduplicate, clone results, and invalidate immediately after writes', async () => {
  const cache = new ReadCache();
  let count = 0;
  const load = async () => {
    count++;
    return { rows: [count] };
  };
  const [a, b] = await Promise.all([cache.read('ruslan', load), cache.read('ruslan', load)]);
  assert.equal(count, 1);
  a.rows[0] = 99;
  assert.equal(b.rows[0], 1);
  assert.equal((await cache.read('ruslan', load)).rows[0], 1);
  assert.equal((await cache.read('gulnaz', load)).rows[0], 2);
  cache.invalidate();
  assert.equal((await cache.read('ruslan', load)).rows[0], 3);
  cache.close();
});
test('a slow pre-mutation read cannot repopulate the cache or overwrite a new read', async () => {
  const cache = new ReadCache();
  let resolve!: (n: number) => void;
  const old = cache.read('key', () => new Promise<number>((r) => (resolve = r)));
  cache.invalidate();
  assert.equal(await cache.read('key', async () => 2), 2);
  resolve(1);
  assert.equal(await old, 1);
  assert.equal(await cache.read('key', async () => 3), 2);
  cache.close();
});
test('failed reads are not cached and undefined results are valid', async () => {
  const cache = new ReadCache();
  try {
    assert.equal(await cache.read('key', async () => undefined), undefined);
    await assert.rejects(
      cache.read('bad', async () => {
        throw new Error('failure');
      }),
    );
    assert.equal(await cache.read('bad', async () => 4), 4);
  } finally {
    cache.close();
  }
});

test('local entry count is bounded and evicted values are loaded again', async () => {
  const cache = new ReadCache();
  let loads = 0;
  try {
    assert.equal(await cache.read('key', async () => ++loads), 1);
    for (let i = 0; i < 128; i++) await cache.read(String(i), async () => i);
    assert.equal(await cache.read('key', async () => ++loads), 2);
  } finally {
    cache.close();
  }
});

test('expired local values reload without returning stale snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const cache = new ReadCache();
  try {
    assert.equal(await cache.read('key', async () => 1), 1);
    t.mock.timers.tick(READ_CACHE_TTL_MS + 1);
    assert.equal(await cache.read('key', async () => 2), 2);
  } finally {
    cache.close();
    t.mock.timers.reset();
  }
});

test('local cache bounds total serialized bytes and never retains oversized analytics responses', async () => {
  const cache = new ReadCache();
  const inspect = cache as unknown as { local: Map<string, unknown>; localBytes: number };
  try {
    for (let i = 0; i < 20; i++) await cache.read(String(i), async () => ({ payload: 'x'.repeat(1_000_000) }));
    assert.ok(inspect.localBytes <= 8_000_000);
    assert.ok(inspect.local.size < 20);
    let loads = 0;
    await cache.read('huge', async () => {
      loads++;
      return 'x'.repeat(2_000_001);
    });
    await cache.read('huge', async () => {
      loads++;
      return 'x'.repeat(2_000_001);
    });
    assert.equal(loads, 2);
    cache.invalidate();
    assert.equal(inspect.localBytes, 0);
  } finally {
    cache.close();
  }
});

test('unchanged reports survive several polling cycles but expire without writes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const cache = new ReadCache();
  let loads = 0;
  try {
    await cache.read('report', async () => ++loads);
    t.mock.timers.tick(15000);
    assert.equal(await cache.read('report', async () => ++loads), 1);
    t.mock.timers.tick(READ_CACHE_TTL_MS);
    assert.equal(await cache.read('report', async () => ++loads), 2);
  } finally {
    cache.close();
    t.mock.timers.reset();
  }
});

test('analytics retention is revision-scoped while preparation responses are never retained', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const cache = new ReadCache(),
    policy = { ttlMs: 86400000, compressed: true };
  let loads = 0;
  try {
    await cache.read('analytics', async () => ++loads, policy);
    t.mock.timers.tick(3600000);
    assert.equal(await cache.read('analytics', async () => ++loads, policy), 1);
    cache.invalidate();
    assert.equal(await cache.read('analytics', async () => ++loads, policy), 2);
    let preparing = 0;
    for (let i = 0; i < 2; i++)
      await cache.read('building', async () => ({ preparing: true, ready: ++preparing }), policy);
    assert.equal(preparing, 2);
  } finally {
    cache.close();
    t.mock.timers.reset();
  }
});

test('large reports remain locally cached with compression and invalidate on writes', async () => {
  const cache = new ReadCache(),
    policy = { ttlMs: 86400000, compressed: true };
  let loads = 0;
  try {
    const load = async () => {
      loads++;
      return { rows: Array.from({ length: 30000 }, (_, i) => ({ id: i, text: 'content'.repeat(12) })) };
    };
    const first = await cache.read('report', load, policy);
    first.rows[0]!.text = 'changed';
    const second = await cache.read('report', load, policy);
    assert.equal(loads, 1);
    assert.equal(second.rows[0]!.text, 'content'.repeat(12));
    const inspect = cache as unknown as { localBytes: number };
    assert.ok(inspect.localBytes < 2_000_000);
    cache.invalidate();
    await cache.read('report', load, policy);
    assert.equal(loads, 2);
  } finally {
    cache.close();
  }
});
