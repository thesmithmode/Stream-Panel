import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { ReportMemory } from '../src/report-memory.js';

test('report memory bounds total bytes, remembers reuse and releases owned workspaces once', () => {
  const value = { rows: [1, 2] };
  const bytes = serialize(value).byteLength;
  const released: string[] = [];
  const workspace = (name: string) => ({ dispose: () => released.push(name) });
  const memory = new ReportMemory<typeof value, ReturnType<typeof workspace>>(3, bytes * 2);
  memory.set('a', value, { workspace: workspace('old') });
  memory.set('a', value, { workspace: workspace('a') });
  memory.set('b', value, { workspace: workspace('b') });
  assert.equal(memory.bytes, bytes * 2);
  memory.touch('a');
  memory.set('c', value, { workspace: workspace('c') });
  assert.equal(memory.get('b'), undefined);
  assert.equal(memory.size, 2);
  value.rows[1] = 100;
  assert.deepEqual(memory.get('a')!.value.rows, [1, 2]);
  assert.deepEqual(released, ['old', 'b']);
  memory.set('d', { rows: Array(100).fill(1) }, { workspace: workspace('large') });
  assert.deepEqual(released, ['old', 'b', 'large']);
  assert.equal(memory.size, 2);
  assert.equal(memory.releaseWorkspace(), true);
  assert.equal(memory.get('a'), undefined);
  memory.clear();
  memory.clear();
  assert.equal(memory.bytes, 0);
  assert.deepEqual(released, ['old', 'b', 'large', 'a', 'c']);
});
test('projections have a separate item limit and no disposable workspaces', () => {
  const memory = new ReportMemory<string>(2, 1000, 30);
  for (const key of ['a', 'b', 'c']) memory.set(key, key);
  memory.set('big', 'x'.repeat(31));
  assert.equal(memory.get('a'), undefined);
  assert.equal(memory.get('big'), undefined);
  assert.deepEqual(
    [...memory.values()].map((item) => item.value),
    ['b', 'c'],
  );
  assert.equal(memory.releaseWorkspace(), false);
  assert.equal(memory.size, 2);
});
