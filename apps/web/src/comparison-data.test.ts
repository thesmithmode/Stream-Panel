import test from 'node:test';
import assert from 'node:assert/strict';
import { comparisonData } from './comparison-data.ts';
import type { StreamComparisonItem } from '../../../packages/core/src/stream-comparison.js';

test('comparison uses request order for aliases and rejects stale selections', () => {
  const item = (id: string, overlap: number[]) => ({ id, audience: 10, overlap }) as StreamComparisonItem;
  const response = { items: [item('root-a', [10, 4]), item('root-b', [4, 10])] };
  assert.equal(comparisonData({ items: [] }, [], []), null);
  assert.equal(comparisonData(response, ['a', 'b'], ['a', 'a']), null);
  assert.equal(comparisonData(response, ['a'], ['a']), null);
  assert.equal(comparisonData(response, ['a', 'b'], ['a', 'c']), null);
  const reordered = comparisonData(response, ['a', 'b'], ['b', 'a']);
  assert.deepEqual(
    reordered?.items.map(({ id, common, absentFromBase }) => [id, common, absentFromBase]),
    [
      ['root-b', 10, 0],
      ['root-a', 4, 6],
    ],
  );
});
