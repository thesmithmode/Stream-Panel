import test from 'node:test';
import assert from 'node:assert/strict';
import { followingAnalytics } from '../src/following.js';
import { StreamStore } from '../src/store.js';
const at = Date.UTC(2026, 9, 10, 12),
  m = 60000;
function event(s: StreamStore, id: string, type: 'follow' | 'chat.message', time: number, received = time) {
  return s.ingest({
    source: 'twitch',
    accountId: 'owner',
    externalId: id,
    type,
    actor: { externalId: 'viewer', displayName: 'Viewer' },
    occurredAtMs: time,
    receivedAtMs: received,
    sourceTime: null,
    timeQuality: 'provider',
    transport: 'eventsub',
    payload: { text: 'hi' },
  }).personId!;
}
test('per-platform follow status distinguishes unknown, complete negative, subscription date, stream history and first chat signals', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'one', at, at, null, 'Stream')!,
      person = event(s, 'message', 'chat.message', at);
    assert.equal(s.personFollowing(person)[0]!.status, null);
    assert.deepEqual(s.personFollowing(String(s.createPerson('No account').id)), []);
    s.recordPoll(id, 'owner', { startedAtMs: at, completedAtMs: at + m, status: 'complete', userIds: ['viewer'] });
    s.followingSnapshot('twitch', 'owner', [], false, at);
    assert.equal(s.personFollowing(person, id)[0]!.streamStatus, null);
    s.followingSnapshot('twitch', 'owner', [], true, at + m);
    assert.equal(s.personFollowing(person, id)[0]!.status, false);
    s.followingSnapshot(
      'twitch',
      'owner',
      [
        { id: 'viewer', name: 'Viewer', followedAtMs: at + 2 * m },
        { id: 'unlinked', name: 'Other', followedAtMs: at + 2 * m },
      ],
      true,
      at + 3 * m,
      2,
    );
    s.endSession(id, at + 4 * m);
    s.followingSnapshot('twitch', 'owner', [], true, at + 5 * m, 0);
    const state = s.personFollowing(person, id)[0]!;
    assert.equal(state.status, false);
    assert.equal(state.followedAtMs, at + 2 * m);
    assert.equal(state.streamStatus, true);
    assert.equal(state.followedDuringStreamMs, at + 2 * m);
    assert.equal(state.history.length, 3);
    const analytics = s.followingAnalytics(id);
    assert.equal(analytics.newFollowers.length, 2);
    assert.equal(analytics.newFollowers[0]!.personId, person);
    assert.equal(analytics.newFollowers[1]!.personId, null);
    assert.equal(analytics.polls.length, 3);
    assert.deepEqual(s.followingAnalytics(id, [], false), { ...analytics, polls: [] });
    // YouTube hides private subscribers: absence never proves a negative.
    s.youtubeMessages('channel', 'chat', [
      {
        id: 'yt',
        snippet: { type: 'textMessageEvent', publishedAt: new Date(at).toISOString(), displayMessage: 'Hello' },
        authorDetails: { channelId: 'author', displayName: 'YT' },
      },
    ]);
    const yt = String(s.persons().find((p) => p.sources === 'youtube')!.id);
    s.followingSnapshot('youtube', 'channel', [], true, at + 3 * m);
    assert.equal(s.personFollowing(yt, id)[0]!.status, null);
    s.followingSnapshot('youtube', 'channel', [{ id: 'author', name: 'YT', followedAtMs: null }], false, at + 4 * m);
    assert.equal(s.personFollowing(yt)[0]!.status, true);
    assert.equal(s.personFollowing(yt)[0]!.followedAtMs, null);
    s.merge(yt, person, s.personRevision(yt), s.personRevision(person), at + 5 * m);
    assert.equal(s.personFollowing(person, id).length, 2);
    assert.throws(() => s.personFollowing('missing'), /PERSON_NOT_FOUND/);
    assert.throws(() => s.personFollowing(person, 'missing'), /SESSION_NOT_FOUND/);
    assert.throws(() => s.followingAnalytics('missing'), /SESSION_NOT_FOUND/);
  } finally {
    s.close();
  }
});
test('EventSub follow beats an older poll and retains exact follow time after the stream', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'one', at, at, null, 'Stream')!,
      person = event(s, 'message', 'chat.message', at);
    s.followingSnapshot('twitch', 'owner', [], true, at);
    event(s, 'follow', 'follow', at + m, at + 2 * m);
    s.endSession(id, at + 3 * m);
    const row = s.personFollowing(person, id)[0]!;
    assert.equal(row.status, true);
    assert.equal(row.checkedAtMs, at + 2 * m);
    assert.equal(row.streamStatus, true);
    assert.equal(row.followedDuringStreamMs, at + m);
    assert.equal(s.followingAnalytics(id).newFollowers.length, 1);
    const active = s.observePlatformStream('twitch', 'owner', 'next', at + 80 * m, at + 80 * m, null, 'Next')!;
    assert.equal(s.personFollowing(person, active)[0]!.followedDuringStreamMs, null);
    assert.equal(s.followingAnalytics(active).newFollowers.length, 0);
    s.followingSnapshot(
      'twitch',
      'owner',
      [
        { id: 'viewer', name: 'Viewer', followedAtMs: at + m },
        { id: 'viewer', name: 'New name', followedAtMs: at + m },
      ],
      true,
      at + 81 * m,
    );
    assert.equal(s.followingAnalytics(id).newFollowers.length, 1);
    assert.equal(s.followingAnalytics(active).polls[0]!.total, 1);
  } finally {
    s.close();
  }
});
test('a follow event belongs only to its identity after people are merged', () => {
  const s = new StreamStore(':memory:');
  try {
    const stream = s.observePlatformStream('twitch', 'owner', 'one', at, at, null, 'Stream')!;
    const first = event(s, 'first', 'chat.message', at);
    const second = s.ingest({
      source: 'twitch',
      accountId: 'owner',
      externalId: 'second',
      type: 'chat.message',
      actor: { externalId: 'other', displayName: 'Other' },
      occurredAtMs: at,
      receivedAtMs: at,
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'eventsub',
      payload: { text: 'hi' },
    }).personId!;
    s.merge(second, first, s.personRevision(second), s.personRevision(first), at);
    s.followingSnapshot('twitch', 'owner', [], true, at);
    event(s, 'follow', 'follow', at + m);
    s.endSession(stream, at + 2 * m);
    const rows = s.personFollowing(first, stream);
    const followed = rows.find((row) => row.externalId === 'viewer')!;
    const other = rows.find((row) => row.externalId === 'other')!;
    assert.equal(followed.status, true);
    assert.equal(followed.followedDuringStreamMs, at + m);
    assert.equal(other.status, false);
    assert.equal(other.streamStatus, false);
    assert.equal(other.followedDuringStreamMs, null);
    assert.deepEqual(
      other.history.map((entry) => entry.status),
      [false],
    );
    assert.equal(s.followingAnalytics(stream).newFollowers[0]!.personId, first);
  } finally {
    s.close();
  }
});
test('follower snapshots reject malformed input without overwriting existing raw history', () => {
  const s = new StreamStore(':memory:');
  try {
    for (const args of [
      ['bad', 'owner', [], true, at],
      ['twitch', '', [], true, at],
      ['twitch', 'owner', [], null, at],
      ['twitch', 'owner', Array(25001).fill({}), true, at],
      ['twitch', 'owner', [], true, at, -1],
      ['twitch', 'owner', [], true, at, 0.5],
      ['twitch', 'owner', [{ id: '', name: 'x', followedAtMs: null }], true, at],
      ['twitch', 'owner', [{ id: 'x', name: null, followedAtMs: null }], true, at],
      ['twitch', 'owner', [{ id: 'x', name: 'x', followedAtMs: -1 }], true, at],
    ])
      assert.throws(() => (s.followingSnapshot as (...args: any[]) => void)(...args));
  } finally {
    s.close();
  }
});
test('live follow events without polls and public YouTube subscribers retain platform-specific dates', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'one', at, at, null, 'Stream')!,
      person = event(s, 'follow-only', 'follow', at + m);
    const state = s.personFollowing(person, id)[0]!;
    assert.equal(state.status, true);
    assert.equal(state.streamStatus, true);
    assert.equal(state.followedDuringStreamMs, at + m);
    s.youtubeMessages('channel', 'chat', [
      {
        id: 'yt',
        snippet: { type: 'textMessageEvent', publishedAt: new Date(at).toISOString(), displayMessage: 'Hello' },
        authorDetails: { channelId: 'author', displayName: 'YT' },
      },
    ]);
    const yt = String(s.persons().find((p) => p.sources === 'youtube')!.id);
    s.followingSnapshot(
      'youtube',
      'channel',
      [
        { id: 'author', name: 'YT', followedAtMs: at + 2 * m },
        { id: 'before', name: 'Earlier', followedAtMs: at - m },
        { id: 'future', name: 'Later', followedAtMs: at + 100 * m },
      ],
      true,
      at + 3 * m,
    );
    s.endSession(id, at + 4 * m);
    assert.equal(s.personFollowing(yt, id)[0]!.followedDuringStreamMs, at + 2 * m);
    assert.equal(s.followingAnalytics(id).newFollowers.find((f) => f.source === 'youtube')!.personId, yt);
    s.followingSnapshot('twitch', 'owner', [{ id: 'viewer', name: 'Viewer', followedAtMs: at + m }], true, at + 5 * m);
    s.followingSnapshot(
      'twitch',
      'owner',
      [{ id: 'viewer', name: 'Viewer', followedAtMs: at + 6 * m }],
      true,
      at + 7 * m,
    );
    assert.deepEqual(
      s.personFollowing(person)[0]!.history.map((p) => p.followedAtMs),
      [at + m],
    );
  } finally {
    s.close();
  }
});
test('long stream history retains an early subscription after recent snapshot limits', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'long', at, at, null, 'Long')!,
      person = event(s, 'message', 'chat.message', at);
    s.followingSnapshot('twitch', 'owner', [{ id: 'viewer', name: 'Viewer', followedAtMs: at + m }], true, at + 2 * m);
    for (let n = 3; n <= 210; n++) s.followingSnapshot('twitch', 'owner', [], true, at + n * m);
    s.endSession(id, at + 211 * m);
    const state = s.personFollowing(person, id)[0]!;
    assert.equal(state.status, false);
    assert.equal(state.streamStatus, false);
    assert.equal(state.followedAtMs, at + m);
    assert.equal(state.followedDuringStreamMs, at + m);
    assert.equal(state.history.length, 2);
  } finally {
    s.close();
  }
});
test('stream follower summary distinguishes known identities, net count and stale YouTube totals', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.startSession('owner', 'summary', at, 'platform', at);
    s.followingSnapshot('twitch', 'owner', [], true, at, 63);
    s.followingSnapshot(
      'twitch',
      'owner',
      [{ id: 'old', name: 'Old follower', followedAtMs: at - m }],
      true,
      at + 10 * m,
      65,
    );
    s.followingSnapshot('youtube', 'yt', [], true, at, 100);
    s.followingSnapshot(
      'youtube',
      'yt',
      [{ id: 'public', name: 'Public', followedAtMs: at + 5 * m }],
      true,
      at + 10 * m,
      101,
    );
    s.endSession(id, at + 11 * m);
    const summary = s.followingAnalytics(id),
      tw = summary.platforms.find((p) => p.source === 'twitch')!,
      yt = summary.platforms.find((p) => p.source === 'youtube')!;
    assert.equal(tw.knownNew, 0);
    assert.equal(tw.change, 2);
    assert.equal(tw.fromAt, at);
    assert.equal(tw.toAt, at + 10 * m);
    assert.equal(yt.knownNew, 1);
    assert.equal(yt.change, null);
    assert.equal(yt.fromAt, null);
    const next = s.startSession('owner', 'next-summary', at + 20 * m, 'platform', at + 20 * m);
    s.followingSnapshot('twitch', 'owner', [], true, at + 21 * m, 60);
    s.endSession(next, at + 22 * m);
    assert.equal(s.followingAnalytics(next).platforms.find((p) => p.source === 'twitch')!.change, null);
  } finally {
    s.close();
  }
});

test('stream follower linking uses a fixed number of queries as the signup list grows', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'bulk', at, at, null, 'Stream')!,
      person = event(s, 'known', 'chat.message', at);
    const db = (s as any).reads;
    let queries = 0;
    const tracked = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            queries++;
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const followers = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: i ? 'unknown-' + i : 'viewer',
        name: 'Follower ' + i,
        followedAtMs: at + m,
      }));
    s.followingSnapshot('twitch', 'owner', followers(2), true, at + 2 * m);
    followingAnalytics(tracked, id);
    const small = queries;
    s.followingSnapshot('twitch', 'owner', followers(200), true, at + 3 * m);
    queries = 0;
    const bulk = followingAnalytics(tracked, id);
    assert.equal(queries, small);
    assert.equal(bulk.newFollowers.length, 200);
    assert.equal(bulk.newFollowers.find((f) => f.externalId === 'viewer')!.personId, person);
    assert.equal(bulk.newFollowers.find((f) => f.externalId === 'unknown-199')!.personId, null);
  } finally {
    s.close();
  }
});

test('known status transitions omit repeat checks and unknown checks; unsubscriptions are named once in the stream and period', () => {
  const s = new StreamStore(':memory:');
  try {
    const person = event(s, 'changes', 'chat.message', at),
      id = s.startSession('owner', 'changes', at, 'platform', at);
    s.followingSnapshot('twitch', 'owner', [], true, at - m, 0);
    s.followingSnapshot('twitch', 'owner', [], true, at, 0);
    s.followingSnapshot('twitch', 'owner', [], false, at + m, null);
    s.followingSnapshot(
      'twitch',
      'owner',
      [{ id: 'viewer', name: 'Viewer', followedAtMs: at + 2 * m }],
      true,
      at + 2 * m,
      1,
    );
    s.followingSnapshot(
      'twitch',
      'owner',
      [{ id: 'viewer', name: 'Viewer', followedAtMs: at + 2 * m }],
      true,
      at + 3 * m,
      1,
    );
    s.followingSnapshot('twitch', 'owner', [], false, at + 4 * m, null);
    s.followingSnapshot('twitch', 'owner', [], true, at + 5 * m, 0);
    s.followingSnapshot('twitch', 'owner', [], true, at + 6 * m, 0);
    s.endSession(id, at + 7 * m);
    assert.deepEqual(
      s.personFollowing(person)[0]!.history.map((p) => [p.at, p.status]),
      [
        [at - m, false],
        [at + 2 * m, true],
        [at + 5 * m, false],
      ],
    );
    const stream = s.followingAnalytics(id);
    assert.equal(stream.newFollowers.length, 1);
    assert.equal(stream.unfollowers.length, 1);
    assert.equal(stream.unfollowers[0]!.personId, person);
    assert.equal(stream.unfollowers[0]!.at, at + 5 * m);
    assert.equal(s.followerChanges(at, at + 7 * m).unfollowers.length, 1);
    assert.throws(() => s.followerChanges(10, 1), /INVALID_PERIOD/);
  } finally {
    s.close();
  }
});

test('subscriber profile resolution is idempotent, scoped by platform/account and adds no viewing facts', () => {
  const s = new StreamStore(':memory:');
  try {
    const stream = s.observePlatformStream('twitch', 'owner', 'profile', at, at, null, 'Stream')!;
    for (const source of ['twitch', 'youtube'] as const)
      s.followingSnapshot(
        source,
        'owner',
        [{ id: 'subscriber', name: `${source} subscriber`, followedAtMs: at + m }],
        true,
        at + 2 * m,
      );
    const twitch = s.followerPerson('twitch', 'owner', 'subscriber'),
      youtube = s.followerPerson('youtube', 'owner', 'subscriber');
    assert.notEqual(twitch.personId, youtube.personId);
    assert.deepEqual(s.followerPerson('twitch', 'owner', 'subscriber'), twitch);
    assert.deepEqual(s.followerPerson('youtube', 'owner', 'subscriber'), youtube);
    assert.equal(s.person(twitch.personId).display_name, 'twitch subscriber');
    assert.equal(s.personFollowing(twitch.personId)[0]!.status, true);
    assert.equal(s.personFollowing(youtube.personId)[0]!.status, true);
    assert.equal(
      s.followingAnalytics(stream).newFollowers.every((f) => f.personId !== null),
      true,
    );
    assert.equal(s.events(undefined, twitch.personId).length, 0);
    assert.equal(s.events(undefined, youtube.personId).length, 0);
    assert.throws(() => s.followerPerson('twitch', 'other', 'subscriber'), /FOLLOWER_NOT_FOUND/);
    assert.throws(() => s.followerPerson('twitch', 'owner', 'missing'), /FOLLOWER_NOT_FOUND/);
    assert.throws(() => s.followerPerson('other', 'owner', 'subscriber'), /INVALID_FOLLOWER/);
  } finally {
    s.close();
  }
});
