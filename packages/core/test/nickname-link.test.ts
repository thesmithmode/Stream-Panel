import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { StreamStore } from '../src/store.js';
import { eventKey, daDonorExternalId } from '../src/domain.js';
import { IdentityLinks } from '../src/identity-links.js';
import { schemaV1, schemaV3 } from '../src/schema.js';
const at = Date.UTC(2026, 9, 11, 12);
test('keyed nickname reconciliation uses an equality lookup on the match key index', () => {
  const db = new Database(':memory:');
  try {
    db.exec(schemaV1 + schemaV3);
    let query = '';
    const observed = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            query = sql;
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    new IdentityLinks(observed, () => 0).reconcileNicknameLinks('viewer');
    const bindings = Array.from({ length: (query.match(/\?/g) ?? []).length }, () => 'viewer');
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(...bindings) as { detail: string }[];
    assert.ok(
      plan.some((row) => /SEARCH identities USING INDEX identities_match \(match_key=\?\)/.test(row.detail)),
      JSON.stringify(plan),
    );
  } finally {
    db.close();
  }
});
const tip = (id: string, name = 'Chekist007') => ({
  source: 'donationalerts' as const,
  accountId: 'da',
  externalId: id,
  type: 'donation',
  actor: { externalId: daDonorExternalId(name), displayName: name },
  occurredAtMs: at,
  receivedAtMs: at,
  sourceTime: null,
  timeQuality: 'provider' as const,
  transport: 'rest' as const,
  payload: { actorName: name, amountMinor: '10000', currency: 'RUB', text: 'Original' },
});
test('presence-only viewers link to an existing same-name donor, including later name resolution', () => {
  const s = new StreamStore(':memory:');
  try {
    const donor = s.ingest(tip('one')).personId!;
    const session = s.startSession('channel', 'stream', at, 'platform', at);
    s.recordPoll(session, 'channel', {
      startedAtMs: at,
      completedAtMs: at,
      status: 'complete',
      userIds: ['42'],
      userNames: { '42': 'chekist007' },
    });
    assert.equal(
      s.persons().filter((p) => p.display_name === 'Chekist007' || p.display_name === 'chekist007').length,
      1,
    );
    assert.equal(s.personStats(donor).totalObservedMinutes, 1);
    const second = s.ingest(tip('two', 'LaterName')).personId!;
    s.recordPoll(session, 'channel', { startedAtMs: at, completedAtMs: at, status: 'complete', userIds: ['43'] });
    s.updateChatterNames('channel', [{ user_id: '43', user_name: 'LaterName' }], at + 1);
    const active = s.persons().find((p) => p.display_name === 'LaterName')!;
    assert.equal(s.personStats(String(active.id)).totalObservedMinutes, 1);
    assert.equal(s.personStats(String(active.id)).donationCount, 1);
    assert.ok(second);
  } finally {
    s.close();
  }
});
test('YouTube, Twitch and DA exact nicknames share one person; repeat import preserves single assignment', () => {
  const s = new StreamStore(':memory:');
  try {
    const e = tip('one'),
      donor = s.ingest(e).personId!;
    s.youtubeMessages('yt', 'chat', [
      {
        id: 'yt-message',
        snippet: { type: 'textMessageEvent', publishedAt: new Date(at).toISOString() },
        authorDetails: { channelId: 'yt-viewer', displayName: 'Chekist007' },
      },
    ]);
    assert.equal(s.persons().length, 1);
    assert.equal(s.person(donor).identities instanceof Array, true);
    const other = s.ingest(tip('other', 'Other')).personId!;
    const original = s.donation(eventKey(e));
    const reassigned = s.reassignDonation(original.id, other, original.revision, at + 1);
    for (let i = 0; i < 3; i++) s.ingest(e);
    assert.equal(s.donation(original.id).personId, other);
    assert.equal(s.donation(original.id).originalActorName, 'Chekist007');
    assert.equal(s.donation(original.id).message, 'Original');
    assert.equal(s.donation(original.id).amountMinor, '10000');
    assert.equal(s.donations().total, 2);
    assert.equal(reassigned.revision, 1);
    s.reassignDonation(original.id, null, 1, at + 2);
    assert.equal(s.donation(original.id).personName, 'Аноним');
    assert.equal(s.donations().total, 2);
  } finally {
    s.close();
  }
});
