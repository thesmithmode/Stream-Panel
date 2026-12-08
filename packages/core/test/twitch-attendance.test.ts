import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { StreamStore } from '../src/store.js';
import { attendanceRuns, type AttendancePoll } from '../src/twitch-attendance.js';

const poll = (at: number, present: number, status: AttendancePoll['status'] = 'complete') => ({ at, present, status });

test('arrival uses actual poll midpoint or an early message, and the end remains the last successful sighting', () => {
  const polls = [poll(12_222, 0), poll(78_888, 1), poll(143_456, 1), poll(211_000, 0)];
  assert.deepEqual(
    attendanceRuns(polls, 0, () => undefined),
    [{ join: 45_555, first: 78_888, last: 143_456 }],
  );
  assert.deepEqual(
    attendanceRuns(polls, 0, (from, to) => {
      assert.equal(from, 12_223);
      assert.equal(to, 88_888);
      return 80_123;
    }),
    [{ join: 70_123, first: 78_888, last: 143_456 }],
  );
  assert.equal(attendanceRuns(polls, 0, () => 14_000)[0]?.join, 12_222);
});

test('missing, partial and late polls do not imply absence or justify backdating an arrival', () => {
  assert.deepEqual(
    attendanceRuns(
      [
        poll(2000, 0),
        poll(60_000, 0, 'failed'),
        poll(65_000, 1),
        poll(110_000, 0, 'partial'),
        poll(123_000, 1),
        poll(185_000, 0),
        poll(310_001, 1),
        poll(360_000, 0, 'failed'),
      ],
      0,
      (from, to) => {
        assert.deepEqual([from, to], to === 65_000 ? [2001, 65_000] : [190_001, 310_001]);
        return undefined;
      },
    ),
    [
      { join: 65_000, first: 65_000, last: 123_000 },
      { join: 310_001, first: 310_001, last: 310_001 },
    ],
  );
});

test('the first sighting checks preceding messages only within a bounded part-local window', () => {
  assert.deepEqual(
    attendanceRuns([poll(65_000, 1)], 0, (from, to) => {
      assert.deepEqual([from, to], [0, 65_000]);
      return 20_000;
    }),
    [{ join: 10_000, first: 65_000, last: 65_000 }],
  );
  assert.equal(attendanceRuns([poll(65_000, 1)], 15_000, () => 20_000)[0]?.join, 15_000);
  assert.equal(
    attendanceRuns([poll(300_000, 1)], 0, (from, to) => {
      assert.deepEqual([from, to], [180_000, 300_000]);
      return undefined;
    })[0]?.join,
    300_000,
  );
});

test('an early message refines a repeat visit after a failed poll without a synthetic midpoint', () => {
  const polls = [poll(65_000, 1), poll(125_000, 0), poll(155_000, 0, 'failed'), poll(185_000, 1)];
  const run = attendanceRuns(polls, 0, (from, to) => {
    if (to !== 185_000) return undefined;
    assert.equal(from, 125_001);
    return 170_000;
  });
  assert.deepEqual(
    run.map(({ join }) => join),
    [65_000, 160_000],
  );
  assert.equal(attendanceRuns(polls, 0, () => undefined)[1]?.join, 185_000);
});

test('stored Twitch observations and message timestamps resolve separately for each part of a grouped stream', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-twitch-attendance-'));
  const store = new StreamStore(join(dir, 'data.sqlite'), 'gulnaz');
  const start = Date.now() - 3_600_000;
  try {
    const first = store.startSession('42', '200', start, 'platform', start);
    const add = (session: string, offset: number, userIds: string[]) =>
      store.recordPoll(session, '42', {
        startedAtMs: start + offset - 30,
        completedAtMs: start + offset,
        status: 'complete',
        userIds,
      });
    add(first, 15_555, []);
    add(first, 75_321, ['7']);
    add(first, 139_876, ['7']);
    add(first, 200_321, []);
    store.ingest({
      source: 'twitch',
      accountId: '42',
      externalId: 'message',
      type: 'chat.message',
      actor: { externalId: '7', displayName: 'Viewer' },
      occurredAtMs: start + 80_123,
      receivedAtMs: start + 80_123,
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'eventsub',
      payload: { text: 'Hello' },
    });
    store.endSession(first, start + 220_000);
    const second = store.startSession('42', '201', start + 240_000, 'platform', start + 240_000);
    add(second, 241_111, ['7']);
    store.endSession(second, start + 300_000);
    const root = store.mergeSessions([first, second]);
    const person = store.persons('Viewer')[0]?.id;
    assert.ok(typeof person === 'string');
    assert.deepEqual(store.twitchAttendanceRuns(root, person), [
      { streamId: '200', join: start + 70_123, first: start + 75_321, last: start + 139_876 },
      { streamId: '201', join: start + 241_111, first: start + 241_111, last: start + 241_111 },
    ]);
    assert.deepEqual(store.twitchAttendanceRuns(root, 'different-person'), []);
    store.deleteSession(root, Date.now());
    assert.deepEqual(store.twitchAttendanceRuns(root, person), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
