import test from 'node:test';
import assert from 'node:assert/strict';
import { ServerVersions } from './server-versions.ts';
import type { Changes } from './refresh-policy.ts';

const live: Changes = {
  versions: { activity: 1, people: 1, donations: 1, subscribers: 1, follows: 1 },
  activeStream: 'live',
  requestedSession: 'alias',
  stream: { id: 'live', revision: 4, endedAt: null },
  checkedAt: 60000,
  connectionRevision: 'online',
};
const domains = [
  'liveReport',
  'report',
  'overview',
  'subscribers',
  'bands',
  'people',
  'donations',
  'classifications',
  'stream:live',
  'streamFacts:live',
];
test('only time-dependent reports advance on an otherwise unchanged live minute', () => {
  const cache = new ServerVersions();
  const values = () => domains.map((key) => cache.get('ruslan', key));
  cache.update('ruslan', live);
  assert.equal(cache.get('ruslan', 'stream:live'), cache.get('ruslan', 'stream:alias'));
  assert.equal(cache.get('ruslan', 'streamFacts:live'), cache.get('ruslan', 'streamFacts:alias'));
  assert.ok(values().every(Boolean));
  const previous = values();
  cache.update('ruslan', { ...live, checkedAt: 119999 });
  assert.deepEqual(values(), previous);
  cache.update('ruslan', { ...live, checkedAt: 120000 });
  assert.deepEqual(
    domains.filter((_, i) => values()[i] !== previous[i]),
    ['liveReport', 'stream:live'],
  );
  cache.update('ruslan', { ...live, activeStream: null });
  const idle = values();
  cache.update('ruslan', { ...live, activeStream: null, checkedAt: 180000 });
  assert.deepEqual(values(), idle);
});
test('isolate profiles and invalidate just the facts affected by a change', () => {
  const cache = new ServerVersions();
  const read = (profile: string) => domains.map((key) => cache.get(profile, key));
  cache.update('ruslan', live);
  cache.update('gulnaz', live);
  const initial = read('ruslan');
  for (const [field, expected] of [
    ['subscribers', ['subscribers']],
    ['follows', ['liveReport', 'report', 'subscribers', 'people', 'stream:live', 'streamFacts:live']],
    ['activity', ['liveReport', 'report', 'overview', 'bands', 'people']],
    [
      'donations',
      ['liveReport', 'report', 'overview', 'people', 'donations', 'classifications', 'stream:live', 'streamFacts:live'],
    ],
    [
      'people',
      ['liveReport', 'report', 'overview', 'people', 'donations', 'classifications', 'stream:live', 'streamFacts:live'],
    ],
  ] as const) {
    cache.update('ruslan', { ...live, versions: { ...live.versions, [field]: 2 } });
    assert.deepEqual(
      domains.filter((_, i) => read('ruslan')[i] !== initial[i]),
      expected,
    );
    assert.deepEqual(read('gulnaz'), initial);
  }
  cache.update('ruslan', { ...live, dataEpoch: 'after-restore' });
  assert.ok(read('ruslan').every((v, i) => v !== initial[i]));
  cache.update('ruslan', { ...live, stream: null });
  assert.notEqual(cache.get('ruslan', 'stream:alias'), cache.get('gulnaz', 'stream:alias'));
  cache.delete('ruslan');
  assert.ok(read('ruslan').every((v) => v === ''));
  assert.deepEqual(read('gulnaz'), initial);
  cache.clear();
  assert.ok(read('gulnaz').every((v) => v === ''));
});
test('bound retained stream revisions and discard earlier identities after a restore', () => {
  const cache = new ServerVersions();
  for (let i = 0; i < 100; i++)
    cache.update('ruslan', { ...live, requestedSession: String(i), stream: { ...live.stream!, id: String(i) } });
  assert.equal(cache.get('ruslan', 'stream:0'), '');
  assert.ok(cache.get('ruslan', 'stream:99'));
  cache.update('ruslan', { ...live, requestedSession: null, stream: null, dataEpoch: 'restarted' });
  assert.equal(cache.get('ruslan', 'stream:99'), '');
});
