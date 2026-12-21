import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveStreamReportCache } from '../src/live-stream-report-cache.js';

test('live stream report cache isolates retained reports from both writers and readers', () => {
  const cache = new LiveStreamReportCache<{ summary: { messages: number } }>();
  const source = { summary: { messages: 1 } };
  cache.set('stream', 'revision-1', source);
  source.summary.messages = 2;
  const first = cache.get('stream', 'revision-1')!;
  assert.equal(first.summary.messages, 1);
  first.summary.messages = 3;
  assert.equal(cache.get('stream', 'revision-1')?.summary.messages, 1);
});

test('live stream report cache ignores stale revisions and bounds retained streams', () => {
  const cache = new LiveStreamReportCache<number>();
  cache.set('stream', 'revision-1', 1);
  assert.equal(cache.get('stream', 'revision-2'), undefined);
  for (let i = 0; i < 13; i++) cache.set(`stream-${i}`, 'revision', i);
  assert.equal(cache.get('stream-0', 'revision'), undefined);
  assert.equal(cache.get('stream-12', 'revision'), 12);
});
