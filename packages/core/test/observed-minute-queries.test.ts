import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

const readsPollWindows = (sql: string) => sql.includes('logical_presence_polls') && sql.includes('p.started_at_ms');

test('a ranked page reads each poll window once regardless of audience size and unions out-of-order overlaps', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const at = Date.UTC(2026, 8, 24, 10);
  const session = store.startSession('owner', 'crowd', at, 'platform', at);
  const viewers = Array.from({ length: 30 }, (_, i) => 'viewer' + String(i).padStart(2, '0'));
  const periods = [
    [4, 5],
    [0, 2],
    [1, 1],
    [1, 2],
    [7, 7],
  ] as const;
  for (const [start, end] of periods)
    store.recordPoll(session, 'owner', {
      startedAtMs: at + start * 60000,
      completedAtMs: at + end * 60000 + 1000,
      status: 'complete',
      userIds: start === 7 ? viewers.slice(0, 12) : viewers,
    });
  store.endSession(session, at + 8 * 60000);

  const db = (store as any).db;
  const prepare = db.prepare.bind(db);
  let rows = 0;
  db.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (readsPollWindows(sql)) {
      const all = statement.all.bind(statement);
      statement.all = (...args: unknown[]) => {
        const result = all(...args);
        rows += result.length;
        return result;
      };
    }
    return statement;
  };
  const page = store.personsPage('', [], 0, 11, 2, 'humans', 'observed_minutes');
  assert.equal(page.total, viewers.length);
  assert.deepEqual(
    page.items.map((row) => [row.display_name, row.observedMinutes]),
    [
      ['viewer11', 6],
      ['viewer12', 5],
    ],
  );
  assert.equal(rows, periods.length);
  rows = 0;
  assert.equal(
    store.personsPage('viewer12', [], at + 60000, 0, 1, 'humans', 'observed_minutes').items[0]?.observedMinutes,
    4,
  );
  assert.equal(rows, 4, 'a single viewer does not load other viewers’ polls');
  const subset = store.personsPage('viewer2', [], at + 60_001, 0, 10, 'humans', 'observed_minutes');
  assert.deepEqual(
    subset.items.map((row) => row.observedMinutes),
    Array(10).fill(3),
  );
});

test('person stats load observation windows once and retain the exact pre-follow minute overlap', () => {
  const store = new StreamStore(':memory:');
  try {
    const minute = Date.UTC(2026, 8, 24, 10),
      session = store.startSession('owner', 'follow boundary', minute + 30_000, 'platform', minute + 30_000),
      followedAtMs = minute + 40_000;
    const personId = store.ingest({
      source: 'twitch',
      accountId: 'owner',
      externalId: 'follow-viewer',
      type: 'follow',
      actor: { externalId: 'viewer', displayName: 'Viewer' },
      occurredAtMs: followedAtMs,
      receivedAtMs: followedAtMs,
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'eventsub',
      payload: {},
    }).personId!;
    store.recordPoll(session, 'owner', {
      startedAtMs: minute + 35_000,
      completedAtMs: minute + 60_000,
      status: 'complete',
      userIds: ['viewer'],
    });
    store.endSession(session, minute + 120_000);

    const db = (store as any).db;
    const prepare = db.prepare.bind(db);
    const preparedSql: string[] = [];
    db.prepare = (sql: string) => {
      preparedSql.push(sql);
      return prepare(sql);
    };
    const stats = store.personStats(personId);
    assert.equal(stats.totalObservedMinutes, 2);
    assert.equal(stats.observedBeforeFollowMinutes, 1);

    const pollReads = preparedSql.filter(readsPollWindows);
    const linkReads = preparedSql.filter((sql) => sql.includes('FROM logical_platform_streams'));
    const sessionReads = preparedSql.filter((sql) =>
      sql.includes('SELECT id, started_at_ms, ended_at_ms FROM logical_sessions'),
    );
    assert.equal(pollReads.length, 1);
    assert.equal(linkReads.length, 1);
    assert.equal(sessionReads.length, 0);
    assert.match(preparedSql.join('\n'), /SELECT count\(\*\) AS n FROM logical_sessions/);
  } finally {
    store.close();
  }
});

test('a follow without presence must not trigger a second search for the same empty result', (t) => {
  const store = new StreamStore(':memory:');
  t.after(() => store.close());
  const person = store.ingest({
    source: 'twitch',
    accountId: 'owner',
    externalId: 'only-follow',
    type: 'follow',
    actor: { externalId: 'viewer', displayName: 'Viewer' },
    occurredAtMs: 500,
    receivedAtMs: 500,
    sourceTime: null,
    timeQuality: 'provider',
    transport: 'eventsub',
    payload: {},
  }).personId!;
  const db = (store as any).db;
  let polls = 0,
    links = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    if (readsPollWindows(sql)) polls++;
    if (sql.includes('FROM logical_platform_streams')) links++;
    return prepare(sql);
  };
  const stats = store.personStats(person);
  assert.equal(stats.totalObservedMinutes, 0);
  assert.equal(stats.observedBeforeFollowMinutes, 0);
  assert.equal(stats.recordedStreams, 0);
  assert.equal(stats.attendanceRatio, null);
  assert.equal(polls, 1);
  assert.equal(links, 0);
});
