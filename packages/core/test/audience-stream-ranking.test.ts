import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

test('stream message and donor rankings use the selected stream and rank before limiting', () => {
  const store = new StreamStore(':memory:');
  const start = 1_000_000;
  const end = start + 120_000;
  try {
    const session = store.startSession('owner', 'ranking', start, 'platform', start);
    store.endSession(session, end);
    const message = (id: string, name: string, at: number) =>
      store.ingest({
        source: 'twitch',
        accountId: 'owner',
        externalId: id,
        type: 'chat.message',
        actor: { externalId: name.toLowerCase(), displayName: name },
        occurredAtMs: at,
        receivedAtMs: end + 1,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'hello' },
      }).personId!;
    const tip = (id: string, name: string, amount: string, at: number) =>
      store.ingest({
        source: 'donationalerts',
        accountId: 'da',
        externalId: id,
        type: 'donation',
        actor: { externalId: `name:${name.toLowerCase()}`, displayName: name },
        occurredAtMs: at,
        receivedAtMs: end + 1,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'rest',
        payload: { amountMinor: amount, currency: 'RUB' },
      });

    const alpha = message('a1', 'Alpha', start);
    message('a2', 'Alpha', end - 1);
    const bravo = message('b1', 'Bravo', start + 1);
    message('outside', 'Outside', end);
    message('before', 'Outside', start - 1);
    tip('a-start', 'Alpha', '100', start);
    tip('a-last', 'Alpha', '100', end - 1);
    tip('b', 'Bravo', '500', start + 1);
    tip('outside-end', 'Outside', '10000', end);
    tip('outside-before', 'Outside', '10000', start - 1);

    const messages = store.personsTop('messages', session);
    assert.deepEqual(
      messages.map((row) => [row.id, row.messageCount]),
      [
        [alpha, 2],
        [bravo, 1],
      ],
    );
    assert.deepEqual(
      store.personsTop('messages', session, [], 1).map((row) => row.id),
      [alpha],
    );
    const donors = store.personsTop('donations', session);
    assert.deepEqual(
      donors.map((row) => [row.id, row.donationCount, row.donationTotals]),
      [
        [bravo, 1, { RUB: '500' }],
        [alpha, 2, { RUB: '200' }],
      ],
    );
    assert.deepEqual(
      store.personsTop('donations', session, [], 1).map((row) => row.id),
      [bravo],
    );
    const windowed = store.personsTop('donations', session, [], 50, start + 1, end - 1);
    assert.deepEqual(
      windowed.map((row) => [row.id, row.donationTotals]),
      [[bravo, { RUB: '500' }]],
    );
  } finally {
    store.close();
  }
});
