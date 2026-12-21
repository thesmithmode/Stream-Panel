import test from 'node:test';
import assert from 'node:assert/strict';
import { viewRequests } from './view-requests.ts';
test('screens read only rendered data and stream requests preserve scope', () => {
  assert.deepEqual(viewRequests('sessions', ''), [
    ['status', 'status'],
    ['sessions', 'sessions'],
  ]);
  assert.deepEqual(viewRequests('sessions', '', true), [['status', 'status']]);
  assert.deepEqual(viewRequests('people', 'id'), [['status', 'status']]);
  assert.deepEqual(viewRequests('overview', 'id'), [['status', 'status']]);
  for (const view of ['analytics', 'connections', 'donations'] as const)
    assert.deepEqual(viewRequests(view, ''), [['status', 'status']]);
  assert.deepEqual(viewRequests('stream', 'id /'), [
    ['status', 'status'],
    ['sessions', 'sessions?session=id%20%2F'],
    ['summary', 'summary?session=id%20%2F&compact=1'],
  ]);
  assert.equal(viewRequests('stream', '')[2]?.[1], 'summary?compact=1');
});
