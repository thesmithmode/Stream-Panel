import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';
import { AnalyticsHistory } from '../src/analytics-history.js';

const start = Date.UTC(2026, 9, 1, 12);
const minute = 60_000;

for (const mode of ['foreground', 'warm']) {
  test(`a moving current-time ${mode} request completes multi-step preparation`, (t) => {
    const store = new StreamStore(':memory:');
    t.after(() => store.close());
    const id = store.startSession('owner', 'moving', start, 'platform', start);
    store.streamSample(id, start, 'game', 'Game', 'Live', 11);
    let now = start + minute;
    t.mock.method(Date, 'now', () => now);
    let cpu = 0;
    t.mock.method(performance, 'now', () => (cpu += 300));
    for (let i = 0; i < 30; i++, now += 1000) {
      const report =
        mode === 'warm'
          ? store.warmAnalytics({ fromMs: 0, toMs: now })
          : store.analytics({ fromMs: 0, toMs: now, movingEnd: true, summaryOnly: true, panel: 'dynamics' });
      if (!report.preparing) return;
    }
    assert.fail('moving requests never finished preparing');
  });
}

for (const mode of ['stream', 'history', 'restart', 'partial']) {
  test(mode + ' advances the live interval without new provider events', (t) => {
    let now = start + minute + (mode === 'partial' ? 1000 : 0);
    t.mock.method(Date, 'now', () => now);
    const store = new StreamStore(':memory:');
    t.after(() => store.close());
    const sessionId = store.startSession('owner', 'time', start, 'platform', start);
    store.streamSample(sessionId, start, 'game', 'Game', 'Live', 11);
    const read = () => {
      const q = { fromMs: 0, toMs: now, ownerId: 'owner' };
      if (mode === 'restart') {
        const h = new AnalyticsHistory((store as any).reads);
        try {
          return h.query({ ...q, sessionId });
        } finally {
          h.close();
        }
      }
      if (mode !== 'history') return store.analytics({ ...q, sessionId });
      for (let i = 0; i < 20; i++) {
        const report = store.analytics({ ...q, summaryOnly: true, panel: 'dynamics' });
        if (!report.preparing) return report;
      }
      assert.fail('single live stream did not finish preparing');
    };
    assert.equal(read().streamComparison[0]!.durationMs, now - start);
    now += minute;
    const updated = read();
    assert.equal(updated.streamComparison[0]!.durationMs, now - start);
    if (mode !== 'history') assert.equal(updated.timeline.length, Math.ceil((now - start) / minute));
    assert.deepEqual(read(), updated, 'repeating an interval returns the same report');
  });
}

test('live presentation respects the selected attendance threshold and isolates returned rows', (t) => {
  const now = start + minute;
  t.mock.method(Date, 'now', () => now);
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const sessionId = store.startSession('owner', 'filters', start, 'platform', start);
  store.streamSample(sessionId, start, 'game', 'Game', 'Live', 11);
  const q = { fromMs: 0, toMs: now, ownerId: 'owner', sessionId };
  const report = store.analytics(q);
  assert.equal(report.filters.regularThresholdPercent, 80);
  report.summary.messages = 999;
  assert.equal(store.analytics(q).summary.messages, 0);
  assert.equal(store.analytics({ ...q, regularThresholdPercent: 40 }).filters.regularThresholdPercent, 40);
});

test('different panels and pages share prepared history but apply their own projections', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 4; i++) {
    const at = start + i * 2 * minute;
    const id = store.startSession('owner', 'panel' + i, at, 'platform', at);
    store.streamSample(id, at, 'game', 'Game', 'Live', i + 1);
    store.endSession(id, at + minute);
  }
  const opts = { fromMs: 0, toMs: start + 10 * minute, summaryOnly: true, ownerId: 'owner' };
  const read = (offset: number) => {
    for (let i = 0; i < 20; i++) {
      const report = store.analytics({ ...opts, panel: 'dynamics', streamOffset: offset, streamLimit: 2 });
      if (!report.preparing) return report;
    }
    assert.fail('history did not finish preparing');
  };
  const first = read(0);
  const second = read(2);
  assert.equal(first.streamComparison.length, 2);
  assert.equal(second.streamComparison.length, 2);
  assert.notDeepEqual(first.streamComparison, second.streamComparison);
  assert.equal(first.clockRevision, second.clockRevision);
  const other = store.analytics({ ...opts, panel: 'time', clockDay: 'all', clockCompact: true, clockResolution: 15 });
  assert.equal(other.preparing, undefined);
  assert.equal(other.clockRevision, first.clockRevision);
  assert.deepEqual(read(0), first);
});

test('the default dynamics window follows the requested end even when no new streams are added', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'single', start, 'platform', start);
  store.endSession(id, start + minute);
  const read = (toMs: number) => {
    for (let i = 0; i < 20; i++) {
      const r = store.analytics({ fromMs: 0, toMs, summaryOnly: true, panel: 'dynamics' });
      if (!r.preparing) return r.streamComparison.length;
    }
    assert.fail('history did not finish preparing');
  };
  assert.equal(read(start + minute), 1);
  assert.equal(read(start + 32 * 86400000), 0);
});

test('audience projection keeps clock visitor selection separate by minute and page', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'attendance', start, 'platform', start);
  store.recordPoll(id, 'owner', {
    startedAtMs: start,
    completedAtMs: start + minute,
    status: 'complete',
    userIds: ['u'],
  });
  store.endSession(id, start + 2 * minute);
  const read = (clockMinute: number, clockOffset = 0) => {
    for (let i = 0; i < 20; i++) {
      const r = store.analytics({
        fromMs: 0,
        toMs: start + 3 * minute,
        summaryOnly: true,
        panel: 'audience',
        timezone: 'UTC',
        clockMinute,
        clockOffset,
        clockResolution: 1,
        clockDay: 'all',
      });
      if (!r.preparing) return r.clockVisitors;
    }
    assert.fail('history did not finish preparing');
  };
  assert.equal(read(12 * 60 + 10)?.total, 0);
  assert.equal(read(12 * 60 + 1)?.total, 1);
  assert.equal(read(12 * 60 + 1, 100)?.items.length, 0);
});

test('repeated reads let presentation reuse its snapshot without sharing public objects', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const sessionId = store.startSession('owner', 'reuse', start, 'platform', start);
  const q = { fromMs: 0, toMs: start + minute, sessionId };
  const present = t.mock.method((store as any).history.facts, 'present');
  const first = store.analytics(q);
  const second = store.analytics(q);
  assert.notEqual(first.summary, second.summary);
  assert.equal(present.mock.callCount(), 2);
  assert.equal(
    present.mock.calls[0]!.arguments[0],
    present.mock.calls[1]!.arguments[0],
    'a stable identity permits reuse of names, tags and follower joins',
  );
});

test('live clock drill-down revision follows changed visitors even within the same minute', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'clock', start, 'platform', start);
  const read = () => {
    for (let i = 0; i < 20; i++) {
      const r = store.analytics({ fromMs: 0, toMs: start + minute * 3, summaryOnly: true, panel: 'time' });
      if (!r.preparing) return r.clockRevision;
    }
    assert.fail('clock did not finish preparing');
  };
  const initial = read();
  assert.ok(initial);
  assert.equal(read(), initial);
  store.recordPoll(id, 'owner', {
    startedAtMs: start,
    completedAtMs: start + minute,
    status: 'complete',
    userIds: ['u'],
  });
  const after = read();
  assert.notEqual(after, initial, 'cached visitors from the old timeline must expire');
  assert.equal(read(), after);
});

test('finishing an older background job must not cache its result as the new live window', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'job', start, 'platform', start);
  store.streamSample(id, start, 'game', 'Game', 'Live', 11);
  let cpu = 0;
  t.mock.method(performance, 'now', () => (cpu += 300));
  const query = (toMs: number) =>
    store.analytics({ fromMs: 0, toMs, summaryOnly: true, panel: 'dynamics', streamOffset: 0 });
  assert.equal(query(start + minute).preparing, true);
  const read = () => {
    for (let i = 0; i < 20; i++) {
      const result = query(start + 2 * minute);
      if (!result.preparing) return result.streamComparison[0]!.durationMs;
    }
    assert.fail('refresh did not finish preparing');
  };
  read();
  assert.equal(read(), 2 * minute);
});

test('a provider update arriving mid-calculation invalidates the completed page on its next read', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'provider', start, 'platform', start);
  store.streamSample(id, start, 'game', 'Game', 'Live', 11);
  let cpu = 0;
  t.mock.method(performance, 'now', () => (cpu += 300));
  const query = () => store.analytics({ fromMs: 0, toMs: start + minute * 3, summaryOnly: true, panel: 'dynamics' });
  assert.equal(query().preparing, true);
  store.streamSample(id, start + minute, 'game', 'Game', 'Live', 30);
  const read = () => {
    for (let i = 0; i < 20; i++) {
      const result = query();
      if (!result.preparing) return result.streamComparison[0]!.viewers.known;
    }
    assert.fail('refresh did not finish preparing');
  };
  read();
  const actual = read();
  const reference = store.analytics({ fromMs: 0, toMs: start + minute * 3, sessionId: id });
  assert.deepEqual(actual, reference.streamComparison[0]!.viewers.known);
});

test('two live streams with identical bounds and equal write counts do not share a report', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const a = store.startSession('first', 'a', start, 'platform', start);
  const b = store.startSession('second', 'b', start, 'platform', start);
  store.streamSample(a, start, 'a', 'First', 'Live', 3);
  store.streamSample(b, start, 'b', 'Second', 'Live', 19);
  const read = (sessionId: string) => store.analytics({ sessionId, fromMs: 0, toMs: start + minute });
  const first = read(a);
  const second = read(b);
  assert.equal(first.streamComparison[0]!.id, a);
  assert.equal(second.streamComparison[0]!.id, b);
  assert.notDeepEqual(first.streamComparison, second.streamComparison);
  assert.deepEqual(read(a), first);
});

test('fixed recent cuts are exact even inside a single minute of the same active session', (t) => {
  const now = start + 2 * minute;
  t.mock.method(Date, 'now', () => now);
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const sessionId = store.startSession('owner', 'cutoffs', start, 'platform', start);
  const duration = (toMs: number) => store.analytics({ sessionId, fromMs: 0, toMs }).streamComparison[0]!.durationMs;
  assert.equal(duration(now - 45000), 75000);
  assert.equal(duration(now - 15000), 105000);
  assert.equal(duration(now - 45000), 75000);
});

test('live panel visitor invalidation preserves the legacy report identity in both cache orders', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const id = store.startSession('owner', 'mixed-clock', start, 'platform', start);
  const read = (panel?: 'time') => {
    for (let i = 0; i < 20; i++) {
      const report = store.analytics({
        fromMs: 0,
        toMs: start + 3 * minute,
        summaryOnly: true,
        ...(panel ? { panel } : {}),
      });
      if (!report.preparing) return report.clockRevision;
    }
    assert.fail('report never settled');
  };
  const full = read();
  const clock = read('time');
  assert.ok(full && clock);
  store.recordPoll(id, 'owner', {
    startedAtMs: start,
    completedAtMs: start + minute,
    status: 'complete',
    userIds: ['viewer'],
  });
  assert.notEqual(read('time'), clock);
  assert.equal(read(), full);
});
