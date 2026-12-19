import test from 'node:test';
import assert from 'node:assert/strict';
import { pollCoveredMinutes, presenceMinutes, type PresencePoll } from '../src/presence.js';

const minute = 60_000;

test('overlapping polls, gaps, partial windows and exact minute boundaries agree with the minute definition', () => {
  const polls: PresencePoll[] = Array.from({ length: 200 }, (_, i) => {
    const start = ((i * 17) % 95) * minute + (i % 2) * 1000;
    return {
      startedAtMs: start,
      completedAtMs: start + (i % 6) * minute,
      status: i % 7 === 0 ? 'partial' : i % 11 === 0 ? 'failed' : 'complete',
      userIds: i % 5 === 0 ? ['a', 'b'] : i % 2 === 0 ? ['b'] : [],
    };
  });
  for (const id of ['a', 'b', 'missing']) {
    const expected = Array.from({ length: 110 }, (_, i) => {
      const minuteStartMs = (i + 3) * minute;
      const complete = polls.filter(
        (p) => p.status === 'complete' && p.startedAtMs < minuteStartMs + minute && p.completedAtMs >= minuteStartMs,
      );
      return {
        minuteStartMs,
        state: complete.some((p) => p.userIds.includes(id)) ? 'observed' : complete.length ? 'not_observed' : 'unknown',
      };
    });
    assert.deepEqual(presenceMinutes(polls, id, 3 * minute, 113 * minute), expected);
  }
  for (const from of [undefined, 0, minute, minute + 1, 3 * minute + 1])
    for (const to of [undefined, 0, minute, minute + 1, 3 * minute + 1]) {
      assert.deepEqual(
        pollCoveredMinutes(0, 3 * minute, from, to),
        [0, minute, 2 * minute, 3 * minute].filter(
          (t) => (from === undefined || t >= from) && (to === undefined || t < to),
        ),
      );
    }
});

test('each overlapping poll needs at most one membership check, independent of the requested minutes', () => {
  let reads = 0;
  const poll: PresencePoll = {
    startedAtMs: 0,
    completedAtMs: 24 * 60 * minute,
    status: 'complete',
    get userIds() {
      reads++;
      return ['viewer'];
    },
  };
  const rows = presenceMinutes([poll], 'viewer', minute, 24 * 60 * minute);
  assert.equal(rows.length, 1439);
  assert.ok(rows.every((row) => row.state === 'observed'));
  assert.ok(reads <= 1, `repeated the same membership lookup ${reads} times`);
});
