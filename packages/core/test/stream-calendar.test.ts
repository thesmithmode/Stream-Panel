import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';
import { calendarRange, moscowDay, shiftCalendarMonth } from '../src/stream-calendar.js';

test('Moscow calendar day and month share inclusive start and exclusive end boundaries', () => {
  const february = calendarRange('2024-02', 'month')!;
  assert.equal(february.from, Date.parse('2024-01-31T21:00:00Z'));
  assert.equal(february.to, Date.parse('2024-02-29T21:00:00Z'));
  const leapDay = calendarRange('2024-02-29', 'day')!;
  assert.equal(leapDay.from, Date.parse('2024-02-28T21:00:00Z'));
  assert.equal(leapDay.to, february.to);
  assert.equal(moscowDay(leapDay.to - 1), '2024-02-29');
  assert.equal(moscowDay(leapDay.to), '2024-03-01');
});

test('month navigation crosses years and rejects calendar dates outside the supported range', () => {
  assert.equal(shiftCalendarMonth('2024-12', 1), '2025-01');
  assert.equal(shiftCalendarMonth('2025-01', -1), '2024-12');
  assert.equal(shiftCalendarMonth('1900-01', -1), undefined);
  assert.equal(shiftCalendarMonth('9999-12', 1), undefined);
  assert.equal(shiftCalendarMonth('2025-13', 1), undefined);
  assert.equal(calendarRange('2025-2', 'month'), undefined);
  assert.equal(calendarRange('2025-02-29', 'day'), undefined);
  assert.equal(calendarRange('2025-00-01', 'day'), undefined);
});

test('history pagination considers only visible in-range sessions, including ties, and retains the read bounds', () => {
  const db = new StreamStore(':memory:');
  try {
    for (const [name, at] of [
      ['before', 99],
      ['a', 100],
      ['b', 100],
      ['later', 104],
      ['after', 105],
    ] as const) {
      const id = db.startSession('owner', name, at, 'platform', at);
      db.endSession(id, at);
    }
    const range = { from: 100, to: 105 },
      first = db.sessionHistoryPage(0, 2, [], range);
    assert.equal(first.hasMore, true);
    assert.equal(first.items.length, 2);
    assert.deepEqual(first.items, db.sessions(undefined, 0, 2, [], range));
    const last = db.sessionHistoryPage(2, 2, [], range);
    assert.equal(last.hasMore, false);
    assert.equal(last.items.length, 1);
    assert.ok(!first.items.some((item) => item.id === last.items[0]!.id));
    db.deleteSession(String(last.items[0]!.id), 110);
    assert.equal(db.sessionHistoryPage(0, 2, [], range).hasMore, false);
    assert.deepEqual(db.sessionHistoryPage(2, 2, [], range), { items: [], hasMore: false });
    for (const limit of [0, 101]) assert.throws(() => db.sessionHistoryPage(0, limit, [], range), /INVALID_PAGINATION/);
    assert.throws(() => db.sessionHistoryPage(-1, 100, [], range), /INVALID_PAGINATION/);
  } finally {
    db.close();
  }
});
