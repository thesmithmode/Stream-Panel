import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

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

    const pollReads = preparedSql.filter((sql) => sql.includes('SELECT DISTINCT i.person_id,p.session_id'));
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
    if (sql.includes('SELECT DISTINCT i.person_id,p.session_id')) polls++;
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
