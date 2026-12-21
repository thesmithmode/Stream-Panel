import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

const start = Date.UTC(2026, 8, 24, 10);
const minute = 60_000;
function ready(s: StreamStore, ids: string[]) {
  for (let i = 0; i < 100; i++) {
    const report = s.compareSessions(ids);
    if ('items' in report) return report.items;
  }
  throw Error('comparison never ready');
}
function chat(s: StreamStore, who: string, at: number, displayName = who) {
  return s.ingest({
    source: 'twitch',
    accountId: 'owner',
    externalId: who + at,
    type: 'chat.message',
    actor: { externalId: who, displayName },
    occurredAtMs: at,
    receivedAtMs: at,
    sourceTime: null,
    timeQuality: 'provider',
    transport: 'eventsub',
    payload: { text: 'Hello' },
  });
}
test('comparisons align attendance, exact valuations, missing rates and breaks with the selected logical stream', () => {
  const s = new StreamStore(':memory:');
  try {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const at = start + i * 3600000;
      const id = s.startSession('owner', 's' + i, at, 'platform', at);
      ids.push(id);
      if (i === 0) s.streamSample(id, at, 'game', 'Игра', 'Первый', 12);
      chat(s, 'shared', at + 1000);
      const personId = chat(s, 'user' + i, at + 2000).personId!;
      if (i === 1) {
        for (const currency of ['USD', 'RUB'])
          s.createDonation(
            { personId, amount: '1.01', currency, occurredAtMs: at + 3000, message: '', sourceName: 'Test' },
            at + 3000,
          );
      }
      s.endSession(id, at + 10 * minute);
    }
    const [a, b, c, d] = ids as [string, string, string, string];
    const items = ready(s, ids);
    assert.deepEqual(
      items.map((i) => i.id),
      ids,
    );
    assert.deepEqual(
      items.map((item) => item.overlap),
      [
        [2, 1, 1, 1],
        [1, 2, 1, 1],
        [1, 1, 2, 1],
        [1, 1, 1, 2],
      ],
    );
    assert.equal(items[0]!.audience, 2);
    assert.equal(items[1]!.common, 1);
    assert.equal(items[1]!.absentFromBase, 1);
    assert.equal(items[1]!.viewers.known.mean, null);
    assert.equal(items[1]!.pendingDonations, 1);
    assert.equal(items[1]!.donationMinor, '101');
    assert.equal(items[1]!.averageMinor, '101');
    assert.equal(items[1]!.perHourMinor, '606');
    assert.equal(items[0]!.averageMinor, null);
    assert.equal(items[0]!.messagesPerHour, 12);
    assert.equal(items[0]!.uniqueChatters, 2);
    assert.equal(items[0]!.title, 'Первый');
    assert.deepEqual(items[0]!.categories, ['Игра']);
    assert.ok(!JSON.stringify(items).includes('shared'));
    s.saveExchangeRates('2026-09-24', '2026-09-24', [{ currency: 'USD', nominal: 1, value: '80.0000' }], start);
    const converted = ready(s, [b, a])[0]!;
    assert.equal(converted.pendingDonations, 0);
    assert.equal(converted.donationMinor, '8181');
    assert.equal(converted.averageMinor, '4091');
    assert.equal(converted.perHourMinor, '49086');
    assert.throws(() => s.compareSessions([]), /INVALID_SESSION_COMPARISON/);
    assert.throws(() => s.compareSessions([...ids, 'fifth']), /INVALID_SESSION_COMPARISON/);
    assert.throws(() => s.compareSessions([a, a]), /INVALID_SESSION_COMPARISON/);
    assert.throws(() => s.compareSessions([a, 'nothing']), /SESSION_NOT_FOUND/);
    const merged = s.mergeSessions([a, b]);
    assert.throws(() => s.compareSessions([a, b]), /INVALID_SESSION_COMPARISON/);
    const combined = ready(s, [c, b])[1]!;
    assert.equal(combined.id, merged);
    assert.equal(combined.durationMs, 20 * minute);
    assert.equal(combined.messages, 4);
    assert.equal(combined.audience, 3);
    assert.equal(combined.common, 1);
    assert.equal(combined.donationMinor, '8181');
    s.deleteSession(d, Date.now());
    assert.throws(() => s.compareSessions([c, d]), /SESSION_NOT_FOUND/);
    const live = s.startSession('owner', 'live', start + 6 * 3600000, 'platform', start + 6 * 3600000);
    assert.throws(() => s.compareSessions([c, live]), /SESSION_ACTIVE/);
  } finally {
    s.close();
  }
});

test('match details identify former nicknames and exclude the person, service accounts and absorbed targets', () => {
  const s = new StreamStore(':memory:');
  try {
    const source = chat(s, 'one', start, 'Same').personId!;
    const target = chat(s, 'two', start + 1, 'Same').personId!;
    assert.deepEqual(s.personMatches(source), [
      { id: target, display_name: 'Same', sources: 'twitch', reason: 'name' },
    ]);
    chat(s, 'two', start + 2, 'Now');
    assert.equal(s.personMatches(source)[0]?.reason, 'alias');
    s.ensureOwnerIdentity('owner', 'owner', 'Same', start + 3);
    assert.equal(s.personMatches(source).length, 1);
    s.merge(target, source, Number(s.person(target).revision), Number(s.person(source).revision), start + 4);
    assert.deepEqual(s.personMatches(source), []);
    assert.throws(() => s.personMatches('unknown'), /PERSON_NOT_FOUND/);
  } finally {
    s.close();
  }
});
