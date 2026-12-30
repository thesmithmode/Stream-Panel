import test from 'node:test';
import assert from 'node:assert/strict';
import { OverviewActivity, overviewActivityQuery } from '../src/overview-activity.js';
import { overviewMessageSchema } from '../src/overview-message-schema.js';
import { StreamStore } from '../src/store.js';
test('all-history overview has compact real totals and excludes breaks, deleted streams and bot participants', () => {
  const s = new StreamStore(':memory:');
  try {
    const at = Date.now() - 7200000,
      id = s.startSession('owner', 'one', at, 'platform', at);
    s.ingest({
      source: 'twitch',
      accountId: 'owner',
      externalId: 'msg',
      type: 'chat.message',
      actor: { externalId: 'viewer', displayName: 'Viewer' },
      occurredAtMs: at + 60000,
      receivedAtMs: at + 60000,
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'eventsub',
      payload: { text: 'hi' },
    });
    s.recordPoll(id, 'owner', {
      startedAtMs: at,
      completedAtMs: at + 60000,
      status: 'complete',
      userIds: ['viewer', 'silent', 'bot'],
      userNames: { bot: 'jeetbot' },
    });
    s.endSession(id, at + 3600000);
    const compact = s.summary(id, [], false);
    s.summary = () => {
      throw Error('Opening overview must not build the detailed audience report');
    };
    const data = s.channelOverview();
    assert.equal(data.streams, 1);
    assert.equal(data.durationMinutes, 60);
    assert.equal(data.messages, 1);
    assert.equal(compact.messages, 1);
    assert.equal('chattersOverTime' in compact, false);
    assert.equal(data.attendees, 2);
    assert.deepEqual(data.totals, {});
    assert.equal('timeline' in data, false);
  } finally {
    s.close();
  }
});

test('overview donation window uses exact timestamps, corrections and historical RUB totals', () => {
  const s = new StreamStore(':memory:');
  const now = Date.now,
    at = Date.parse('2026-10-21T12:00:00Z');
  Date.now = () => at;
  try {
    const day = 86400000;
    for (const [id, time, currency, amount, name] of [
      ['boundary', at - 30 * day, 'RUB', '100', 'Viewer'],
      ['old', at - 30 * day - 1, 'RUB', '200', 'Viewer'],
      ['recent', at - 1, 'EUR', '300', 'Viewer'],
      ['future', at, 'RUB', '400', 'Viewer'],
      ['unknown', null, 'RUB', '500', 'Viewer'],
      ['bot', at - 1000, 'RUB', '600', 'jeetbot'],
    ] as const)
      s.ingest({
        source: 'donationalerts',
        accountId: 'donations',
        externalId: id,
        type: 'donation',
        actor: { externalId: `name:${name.toLowerCase()}`, displayName: name },
        occurredAtMs: time,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: time === null ? 'unknown' : 'provider',
        transport: 'rest',
        payload: { currency, amountMinor: amount },
      });
    s.saveExchangeRates('2026-10-21', '2026-10-21', [{ currency: 'EUR', value: '100.0000', nominal: 1 }], at);
    const data = s.channelOverview();
    assert.deepEqual(data.totals30, { RUB: '30700' });
    assert.deepEqual(data.totals, { RUB: '31800' });
    assert.equal('hours' in data, false);
    const person = s.persons().find((p) => p.display_name === 'Viewer')!;
    const input = {
      personId: String(person.id),
      amount: '4.00',
      currency: 'RUB',
      occurredAtMs: at - 1000,
      message: '',
      sourceName: 'Manual',
    };
    const donation = s.createDonation(input, at);
    assert.equal(s.channelOverview().totals30.RUB, '31100');
    const corrected = s.updateDonation(
      String(donation.id),
      { ...input, occurredAtMs: at - 31 * day },
      Number(donation.revision),
      at,
    );
    assert.equal(s.channelOverview().totals30.RUB, '30700');
    s.deleteDonation(String(corrected.id), Number(corrected.revision), at);
    assert.deepEqual(s.channelOverview().totals, data.totals);
  } finally {
    Date.now = now;
    s.close();
  }
});

test('overview counts a repeated chatter and linked YouTube account once, while silent chat participants remain unique', () => {
  const s = new StreamStore(':memory:'),
    at = Date.now() - 7200000;
  try {
    for (let n = 0; n < 2; n++) {
      const start = at + n * 3600000,
        id = s.startSession('owner', `unique-${n}`, start, 'platform', start);
      for (let m = 0; m < 3; m++)
        s.ingest({
          source: 'twitch',
          accountId: 'owner',
          externalId: `unique-${n}-${m}`,
          type: 'chat.message',
          actor: { externalId: 'viewer', displayName: 'Viewer' },
          occurredAtMs: start + m * 60000,
          receivedAtMs: start + m * 60000,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'eventsub',
          payload: { text: 'hi' },
        });
      for (let m = 0; m < 2; m++)
        s.recordPoll(id, 'owner', {
          startedAtMs: start + m * 60000,
          completedAtMs: start + m * 60000,
          status: 'complete',
          userIds: ['viewer', 'silent', 'bot'],
          userNames: { silent: 'Silent', bot: 'jeetbot' },
        });
      s.endSession(id, start + 1800000);
    }
    s.youtubeMessages('channel', 'chat', [
      {
        id: 'linked-yt',
        snippet: { type: 'textMessageEvent', publishedAt: new Date(at + 60000).toISOString(), displayMessage: 'hello' },
        authorDetails: { channelId: 'yt-viewer', displayName: 'Viewer' },
      },
    ]);
    s.ingest({
      source: 'donationalerts',
      accountId: 'da',
      externalId: 'donor-only',
      type: 'donation',
      actor: { externalId: 'name:donor', displayName: 'Donor' },
      occurredAtMs: at,
      receivedAtMs: at,
      sourceTime: null,
      timeQuality: 'provider',
      transport: 'rest',
      payload: { currency: 'RUB', amountMinor: '100' },
    });
    const overview = s.channelOverview();
    assert.equal(overview.attendees, 2);
    assert.equal(overview.streams, 2);
    assert.equal(overview.durationMinutes, 60);
    assert.equal(overview.messages, 7);
  } finally {
    s.close();
  }
});

test('late donations, notes and followers reuse the durable overview activity snapshot', (t) => {
  const s = new StreamStore(':memory:');
  try {
    const at = Date.now() - 3600000,
      id = s.startSession('owner', 'cached-overview', at, 'platform', at);
    s.streamSample(id, at, 'game', 'Game', '', 6);
    s.endSession(id, at + 60000);
    const person = String(s.createPerson('Donor').id),
      before = s.channelOverview();
    t.mock.method(OverviewActivity.prototype, 'compute', () => {
      throw Error('Historical activity was reread');
    });
    s.createPersonNote(person, 'note', at);
    s.followingSnapshot('twitch', 'owner', [], true, at);
    s.createDonation(
      {
        personId: person,
        amount: '11',
        currency: 'RUB',
        occurredAtMs: at + 30000,
        message: 'Late',
        sourceName: 'Cash',
      },
      Date.now(),
    );
    const after = s.channelOverview();
    assert.equal(after.messages, before.messages);
    assert.equal(after.attendees, before.attendees);
    assert.deepEqual(after.totals, { RUB: '1100' });
    assert.equal(after.donations, 1);
  } finally {
    s.close();
  }
});

test('online-only updates reuse overview attendance while real presence changes invalidate it', (t) => {
  const s = new StreamStore(':memory:');
  try {
    const at = Date.now() - 3600000,
      id = s.startSession('owner', 'overview-cache', at, 'platform', at);
    s.streamSample(id, at, 'g', 'Game', '', 3);
    const reads = t.mock.method(OverviewActivity.prototype, 'compute');
    const first = s.channelOverview();
    assert.equal(reads.mock.callCount(), 1);
    s.streamSample(id, at, 'g', 'Game', '', 9);
    const next = s.channelOverview();
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(next.attendees, first.attendees);
    assert.equal(next.records.peakOnline?.value, 8);
    s.recordPoll(id, 'owner', { startedAtMs: at, completedAtMs: at + 60000, status: 'complete', userIds: ['viewer'] });
    assert.equal(s.channelOverview().attendees, 1);
    assert.equal(reads.mock.callCount(), 2);
  } finally {
    s.close();
  }
});

test('overview looks up presence by identity without scanning the membership history', () => {
  const s = new StreamStore(':memory:');
  try {
    const plan = s['db'].prepare('EXPLAIN QUERY PLAN ' + overviewActivityQuery).all('[]', '[]', '[]') as {
      detail: string;
    }[];
    assert.ok(
      plan.some(({ detail }) => /SEARCH m .*identity_key=\?/.test(detail)),
      JSON.stringify(plan),
    );
    assert.ok(!plan.some(({ detail }) => /^SCAN m\b/.test(detail)), JSON.stringify(plan));
  } finally {
    s.close();
  }
});

test('overview follows YouTube moderation and channel role changes', () => {
  const s = new StreamStore(':memory:');
  try {
    const message = {
      id: 'm1',
      snippet: { type: 'textMessageEvent', publishedAt: new Date().toISOString() },
      authorDetails: { channelId: 'yt-viewer', displayName: 'Viewer' },
    };
    s.youtubeMessages('yt', 'chat', [message, message, { ...message, id: 'm2' }]);
    const counts = () => {
      const { messages, attendees } = s.channelOverview();
      return [messages, attendees];
    };
    const revision = () => s['db'].prepare("SELECT revision FROM ui_revisions WHERE domain='analyticsActivity'").get();
    const before = revision();
    assert.deepEqual(counts(), [2, 1]);
    s.youtubeSnapshot('yt', 'collectionRole', 'secondary');
    const secondary = revision();
    assert.notDeepEqual(secondary, before);
    s.youtubeSnapshot('yt', 'collectionRole', 'secondary');
    assert.deepEqual(revision(), secondary);
    assert.deepEqual(counts(), [0, 0]);
    s.youtubeSnapshot('yt', 'collectionRole', 'primary');
    assert.notDeepEqual(revision(), secondary);
    assert.deepEqual(counts(), [2, 1]);
    s.youtubeSnapshot('yt', 'collectionRole', 'secondary');
    assert.deepEqual(counts(), [0, 0]);
    s['db'].prepare("DELETE FROM youtube_snapshots WHERE key='collectionRole'").run();
    assert.deepEqual(counts(), [2, 1]);
    s['db'].prepare("UPDATE youtube_messages SET payload_json='{}' WHERE id='m2'").run();
    assert.deepEqual(counts(), [1, 1]);
    s['db'].prepare("DELETE FROM youtube_messages WHERE id='m1'").run();
    assert.deepEqual(counts(), [0, 0]);
  } finally {
    s.close();
  }
});

test('overview backfills local messages and keeps counts correct through edits and deletes', () => {
  const s = new StreamStore(':memory:');
  try {
    const at = Date.now();
    for (const originChannelId of ['owner', 'other'])
      s.ingest({
        source: 'twitch',
        accountId: 'owner',
        externalId: originChannelId,
        type: 'chat.message',
        actor: { externalId: 'viewer', displayName: 'Viewer' },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { originChannelId },
      });
    const db = s['db'];
    db.exec('DELETE FROM overview_message_counts');
    db.exec(overviewMessageSchema);
    assert.equal(s.channelOverview().messages, 1);
    db.prepare("UPDATE events SET payload_json='{}' WHERE external_id='other'").run();
    assert.equal(s.channelOverview().messages, 2);
    db.prepare("DELETE FROM events WHERE type='chat.message'").run();
    const after = s.channelOverview();
    assert.equal(after.messages, 0);
    assert.equal(after.attendees, 0);
  } finally {
    s.close();
  }
});
