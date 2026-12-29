import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

test('people pages expose every person with stable ordering and remove bots before pagination', () => {
  const store = new StreamStore(':memory:');
  try {
    for (let i = 0; i < 501; i++) store.createPerson(`Viewer ${String(i).padStart(3, '0')}`);
    for (const name of ['nightbot', 'frankie_showman', 'custom-bot'])
      store.ingest({
        source: 'twitch',
        accountId: 'owner',
        externalId: name,
        type: 'chat.message',
        actor: { externalId: name, displayName: name },
        occurredAtMs: 1000,
        receivedAtMs: 1000,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { count: 1 },
      });
    const ids = new Set();
    for (let offset = 0; offset <= 500; offset += 50) {
      const page = store.personsPage('', ['custom-bot'], 0, offset, 50);
      assert.equal(page.total, 501);
      assert.equal(page.items.length, offset === 500 ? 1 : 50);
      for (const person of page.items) {
        assert.equal(person.is_bot, 0);
        assert.equal(ids.has(person.id), false);
        ids.add(person.id);
        assert.equal('_total' in person, false);
      }
    }
    assert.equal(ids.size, 501);
    const search = store.personsPage('Viewer 500', ['custom-bot']);
    assert.equal(search.total, 1);
    assert.equal(search.items[0]!.display_name, 'Viewer 500');
    const beyond = store.personsPage('', ['custom-bot'], 0, 550);
    assert.equal(beyond.total, 501);
    assert.deepEqual(beyond.items, []);
    assert.equal(store.personsPage('missing').total, 0);
    assert.throws(() => store.personsPage('', [], 0, -1), /INVALID_PERSON_PAGE/);
    assert.throws(() => store.personsPage('', [], 0, 0, 101), /INVALID_PERSON_PAGE/);
    assert.throws(() => store.personsPage('', [], -1), /INVALID_PERIOD/);
  } finally {
    store.close();
  }
});

test('following existence checks do not load event history', () => {
  const store = new StreamStore(':memory:');
  try {
    const id = String(store.createPerson('Viewer').id);
    store['queries']['eventsQuery'].events = () => {
      throw Error('UNEXPECTED_EVENT_HISTORY_READ');
    };
    assert.throws(() => store.person(id), /UNEXPECTED_EVENT_HISTORY_READ/);
    assert.deepEqual(store.personFollowing(id), []);
    assert.throws(() => store.personFollowing('missing'), /PERSON_NOT_FOUND/);
  } finally {
    store.close();
  }
});

test('ranked people pages search past the first hundred, match old Cyrillic nicknames, and exclude zero metrics', () => {
  const store = new StreamStore(':memory:');
  try {
    const at = Date.UTC(2026, 9, 1, 12);
    let target = '';
    for (let i = 0; i < 125; i++) {
      const name = `Пользователь ${String(i).padStart(3, '0')}`;
      const row = store.ingest({
        source: 'twitch',
        accountId: 'owner',
        externalId: `rank-${i}`,
        type: 'chat.message',
        actor: { externalId: `rank-${i}`, displayName: name },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'hello' },
      });
      if (i === 120) target = row.personId!;
    }
    store.renamePerson(target, 'Переименованный');
    store.createPerson('Неактивный');
    const page = store.personsPage('пОЛЬЗОВАТЕЛЬ 120', [], 0, 0, 50, 'humans', 'messages');
    assert.equal(page.total, 1);
    assert.equal(page.items[0]!.id, target);
    assert.equal(page.items[0]!.messageCount, 1);
    const ranked = store.personsPage('', [], 0, 100, 50, 'humans', 'messages');
    assert.equal(ranked.total, 125);
    assert.equal(ranked.items.length, 25);
    assert.ok(ranked.items.every((person) => Number(person.messageCount) > 0));
    assert.throws(() => store.personsPage('', [], 0, 0, 50, 'humans', 'surprise' as any), /INVALID_SORT/);
  } finally {
    store.close();
  }
});

test('ranked pages keep exact rubles, pending donations and distinct observed minutes across filters', () => {
  const store = new StreamStore(':memory:');
  try {
    const at = Date.UTC(2026, 8, 24, 10);
    const session = store.startSession('owner', 'rank', at, 'platform', at);
    for (const [name, amount, currency] of [
      ['B', '9007199254740993', 'RUB'],
      ['A', '9007199254740992', 'RUB'],
      ['C', '600', 'USD'],
    ] as const) {
      store.ingest({
        source: 'donationalerts',
        accountId: 'da',
        externalId: 'tip' + name,
        type: 'donation',
        actor: { externalId: 'name:' + name.toLowerCase(), displayName: name },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'rest',
        payload: { amountMinor: amount, currency },
      });
    }
    const donors = (offset: number, from = 0) => store.personsPage('', [], from, offset, 1, 'humans', 'donations');
    assert.equal(donors(0).total, 3);
    assert.deepEqual(donors(0).items[0]?.donationTotals, { RUB: '9007199254740993' });
    assert.equal(donors(1).items[0]?.display_name, 'A');
    assert.deepEqual(donors(2).items[0]?.donationTotals, {});
    assert.equal(donors(3).total, 3);
    assert.equal(donors(0, at + 1).total, 0);
    for (const [i, userIds] of [
      ['a', 'b', 'nightbot', 'custom-bot'],
      ['b', 'nightbot', 'custom-bot'],
    ].entries()) {
      store.recordPoll(session, 'owner', {
        startedAtMs: at + i * 60000,
        completedAtMs: at + i * 60000 + 59999,
        status: 'complete',
        userIds,
      });
    }
    store.endSession(session, at + 120000);
    const observed = store.personsPage('', ['custom-bot'], 0, 0, 1, 'humans', 'observed_minutes');
    assert.equal(observed.total, 2);
    assert.equal(observed.items[0]?.observedMinutes, 2);
    assert.equal(
      store.personsPage('', ['custom-bot'], 0, 1, 1, 'humans', 'observed_minutes').items[0]?.observedMinutes,
      1,
    );
    assert.equal(store.personsPage('', ['custom-bot'], 0, 0, 10, 'bots', 'observed_minutes').total, 1);
    // The overlap is one minute, and the period boundary excludes the first poll.
    const boundary = store.personsPage('', ['custom-bot'], at + 60000, 0, 10, 'humans', 'observed_minutes');
    assert.deepEqual(
      boundary.items.map((person) => [person.display_name, person.observedMinutes]),
      [['b', 1]],
    );
    const top = store.personsTop('observed_minutes', undefined, ['custom-bot'], 10, at + 60000);
    assert.deepEqual(
      top.map((person) => [person.display_name, person.observedMinutes]),
      [['b', 1]],
    );
    assert.throws(() => store.personsPage('', ['custom-bot'], 0, 0, 10, 'all', 'donations', 'bad'), /INVALID_CURRENCY/);
  } finally {
    store.close();
  }
});

test('observed minute rankings break equal scores by display name consistently', () => {
  const store = new StreamStore(':memory:');
  try {
    const at = Date.UTC(2026, 8, 24, 10);
    const session = store.startSession('owner', 'rank ties', at, 'platform', at);
    store.recordPoll(session, 'owner', {
      startedAtMs: at,
      completedAtMs: at + 59999,
      status: 'complete',
      userIds: ['z-viewer', 'a-viewer'],
    });
    store.endSession(session, at + 60000);

    const page = store.personsPage('', [], 0, 0, 10, 'humans', 'observed_minutes');
    const top = store.personsTop('observed_minutes');
    assert.deepEqual(
      page.items.map((person) => person.display_name),
      ['a-viewer', 'z-viewer'],
    );
    assert.deepEqual(
      top.map((person) => person.display_name),
      ['a-viewer', 'z-viewer'],
    );
  } finally {
    store.close();
  }
});
