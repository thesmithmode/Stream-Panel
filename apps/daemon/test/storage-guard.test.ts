import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageGuard, STORAGE_RESERVE_BYTES, STORAGE_MIN_FREE_BYTES } from '../src/storage-guard.js';
test('disk checks coalesce, preserve a reserve and recover without touching another application', async () => {
  let free = STORAGE_RESERVE_BYTES + 1,
    now = 10000,
    reads = 0;
  const guard = new StorageGuard(
    '/fixture/data.sqlite',
    async () => {
      reads++;
      return free;
    },
    () => now,
  );
  assert.equal(guard.status().freeBytes, null);
  await Promise.all([guard.check(), guard.check()]);
  assert.equal(reads, 1);
  await guard.check();
  assert.equal(reads, 1);
  free = STORAGE_MIN_FREE_BYTES - 1;
  now += 5000;
  await assert.rejects(guard.check(), /STORAGE_FULL/);
  assert.equal(guard.status().freeBytes, free);
  await assert.rejects(guard.check(), /STORAGE_FULL/);
  assert.equal(reads, 3);
  free = STORAGE_RESERVE_BYTES;
  now += 5000;
  await guard.check();
  const memory = new StorageGuard(':memory:', async () => {
    throw Error('unexpected');
  });
  await memory.check();
  const failing = new StorageGuard('/fixture/data.sqlite', async () => {
    throw Error('offline');
  });
  await assert.rejects(failing.check(), /offline/);
});

test('a wall-clock rollback cannot extend an obsolete disk-space decision', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20, 12) });
  let elapsed = 0;
  let free = STORAGE_RESERVE_BYTES;
  const guard = new StorageGuard(
    '/fixture/data.sqlite',
    async () => free,
    () => elapsed,
  );
  await guard.check();
  t.mock.timers.setTime(Date.now() - 3600_000);
  elapsed += 5000;
  free = STORAGE_MIN_FREE_BYTES - 1;
  await assert.rejects(guard.check(), /STORAGE_FULL/, 'do not keep writing based on a future-dated healthy reading');
  assert.equal(guard.status().checkedAt, Date.now(), 'diagnostics still report wall time');
  t.mock.timers.setTime(Date.now() - 3600_000);
  elapsed += 5000;
  free = STORAGE_RESERVE_BYTES;
  await guard.check();
  assert.equal(guard.status().freeBytes, free, 'do not suspend collection after the operator has freed space');
  await new StorageGuard('/fixture/data.sqlite', async () => free).check();
});
