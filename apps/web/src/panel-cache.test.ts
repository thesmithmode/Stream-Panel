import test from 'node:test';
import assert from 'node:assert/strict';
import { PanelCache } from './panel-cache.ts';
import type { Changes } from './refresh-policy.ts';

const idle: Changes = { connectionRevision: 'online', activeStream: null, stream: null, versions: { activity: 1 } };
const live = { ...idle, activeStream: 'current' };
const scope = { profile: 'ruslan', tab: 'overview', session: '', page: 0, day: null } as const;
const overview = { ...scope };
const summary = { messages: 1, donations: 0, totals: {}, chatters: 0, lastPollAtMs: null, events: 1 };
const state = { changes: live, sessions: [], historyHasMore: false, summary, calendarDays: null };

test('a newer profile check supersedes the live shortcut without certifying an old report as fresh', () => {
  const cache = new PanelCache<string>();
  cache.updateStatus(scope.profile, live, 'connected', 1000);
  cache.save(overview, 0, state);
  cache.updateStatus(scope.profile, { ...idle, versions: { activity: 3 } }, 'connected');
  const snapshot = cache.restore(overview, 0);
  assert.equal(snapshot?.changes.activeStream, null);
  assert.equal(snapshot?.changes.versions.activity, 1);
  assert.equal(state.changes.activeStream, 'current');
  assert.equal(cache.restore(overview, 1), undefined);
  assert.equal(cache.restore({ ...scope, profile: 'gulnaz' }, 0), undefined);
  cache.clear();
  assert.equal(cache.restore(overview, 0), undefined);
  assert.equal(cache.status(scope.profile), undefined);
});

test('a background check must not keep storage and backup health fresh forever', () => {
  const cache = new PanelCache<string>();
  assert.ok(cache.needsStatus('ruslan', idle, 1000));
  cache.updateStatus('ruslan', idle, 'ok', 1000);
  cache.updateStatus('ruslan', live, 'sync');
  assert.equal(cache.status('ruslan')?.value, 'sync');
  assert.equal(cache.needsStatus('ruslan', live, 300999), false);
  assert.equal(cache.needsStatus('ruslan', live, 301000), true);
  assert.equal(cache.needsStatus('gulnaz', idle, 1001), true);
  for (const field of ['connectionRevision', 'configRevision', 'dataEpoch']) {
    assert.ok(cache.needsStatus('ruslan', { ...live, [field]: 'changed' }, 1001));
  }
});

test('history pages, days and streams are scoped independently and the oldest entry is evicted', () => {
  const cache = new PanelCache<string>();
  const history = { ...scope, tab: 'sessions' as const };
  for (let page = 0; page < 24; page++) cache.save({ ...history, page }, 1, state);
  cache.save(history, 1, state);
  cache.save({ ...history, day: '2026-03-01' }, 1, state);
  assert.equal(cache.restore(history, 1)?.summary.messages, 1);
  assert.equal(cache.restore({ ...history, page: 1 }, 1), undefined);
  assert.equal(cache.restore({ ...history, day: '2026-03-02' }, 1), undefined);
  const stream = { ...scope, tab: 'stream' as const, session: 'a' };
  cache.save(stream, 2, state);
  assert.equal(cache.restore({ ...stream, session: 'b' }, 2), undefined);
  assert.equal(cache.restore(stream, 2)?.summary.messages, 1);
});
