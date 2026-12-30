import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StoreClient } from '../src/db.js';
import { daDonorExternalId } from '../../../packages/core/src/domain.js';
test('one SQLite worker isolates profile RPC replies and closing one client leaves its peer collecting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-worker-pool-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'gulnaz');
  let reopened: StoreClient | undefined;
  try {
    await Promise.all([a.ready, b.ready]);
    assert.equal((a as any).worker, (b as any).worker);
    const ids = await Promise.all([a.call('createPerson', 'Ruslan viewer'), b.call('createPerson', 'Gulnaz viewer')]);
    assert.notEqual((ids[0] as any).id, (ids[1] as any).id);
    const [peopleA, peopleB] = await Promise.all([
      a.call('persons') as Promise<any[]>,
      b.call('persons') as Promise<any[]>,
    ]);
    assert.deepEqual(
      peopleA.map((p) => p.display_name),
      ['Ruslan viewer'],
    );
    assert.deepEqual(
      peopleB.map((p) => p.display_name),
      ['Gulnaz viewer'],
    );
    await Promise.all([a.stop(), a.stop()]);
    await assert.rejects(a.call('persons'), /DB_WORKER_STOPPED/);
    assert.equal((await (b.call('persons') as Promise<any[]>)).length, 1);
    reopened = new StoreClient(path, 'ruslan');
    await reopened.ready;
    assert.equal((reopened as any).worker, (b as any).worker);
    assert.deepEqual(
      (await (reopened.call('persons') as Promise<any[]>)).map((p) => p.display_name),
      ['Ruslan viewer'],
    );
    const invalid = new StoreClient(path, 'INVALID');
    await assert.rejects(invalid.ready, /INVALID_PROFILE/);
    await assert.rejects(invalid.stop(), /INVALID_PROFILE/);
    assert.equal((await (b.call('persons') as Promise<any[]>)).length, 1);
    await b.stop();
    assert.equal((await (reopened.call('persons') as Promise<any[]>)).length, 1);
  } finally {
    await Promise.all([a.stop(), b.stop(), reopened?.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});
test('independent in-memory clients never share their database or lifecycle', async () => {
  const a = new StoreClient(':memory:'),
    b = new StoreClient(':memory:');
  try {
    await Promise.all([a.ready, b.ready]);
    await a.call('createPerson', 'Only A');
    assert.deepEqual(await b.call('persons'), []);
    await a.stop();
    assert.deepEqual(await b.call('persons'), []);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
});

test('a shared worker crash fails both clients once and a replacement reads their committed profile facts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-worker-recover-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'gulnaz');
  let next: StoreClient | undefined;
  try {
    await Promise.all([a.ready, b.ready]);
    await a.call('createPerson', 'Preserved');
    let failures = 0;
    a.setFatalHandler(() => failures++);
    b.setFatalHandler(() => failures++);
    await (a as any).worker.terminate();
    assert.equal(failures, 2);
    await assert.rejects(a.call('summary'), /DB_WORKER_STOPPED/);
    await assert.rejects(b.call('summary'), /DB_WORKER_STOPPED/);
    next = new StoreClient(path, 'ruslan');
    await next.ready;
    assert.deepEqual(
      (await (next.call('persons') as Promise<any[]>)).map((p) => p.display_name),
      ['Preserved'],
    );
  } finally {
    await Promise.all([a.stop(), b.stop(), next?.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('writes through another client invalidate long-lived analytics without crossing profile boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-worker-cache-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'ruslan'),
    other = new StoreClient(path, 'gulnaz');
  try {
    await Promise.all([a.ready, b.ready, other.ready]);
    const at = Date.UTC(2026, 9, 1),
      sid = String(await a.call('startSession', 'owner', 'shared-cache', at, 'platform', at));
    await a.call('streamSample', sid, at, 'game', 'Game', '', 4);
    await a.call('endSession', sid, at + 60000);
    const query = { fromMs: at, toMs: at + 120000 };
    assert.equal((await a.call('analytics', query)).streamComparison[0]!.viewers.twitch.mean, 3);
    const calls = a.queueStatus().operations.analytics!.calls;
    assert.equal((await a.call('analytics', query)).summary.streams, 1);
    assert.equal(a.queueStatus().operations.analytics!.calls, calls);
    await other.call('analytics', query);
    const unrelatedCalls = other.queueStatus().operations.analytics!.calls;
    await b.call('streamSample', sid, at, 'game', 'Game', '', 10);
    assert.equal((await a.call('analytics', query)).streamComparison[0]!.viewers.twitch.mean, 9);
    assert.equal((await other.call('analytics', query)).summary.streams, 0);
    assert.equal(
      other.queueStatus().operations.analytics!.calls,
      unrelatedCalls,
      'writes never evict another profile cache',
    );
  } finally {
    await Promise.all([a.stop(), b.stop(), other.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('default people pages use the analytical worker for files and observe new facts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-people-lane-')),
    file = new StoreClient(join(dir, 'data.sqlite')),
    memory = new StoreClient(':memory:');
  try {
    await Promise.all([file.ready, memory.ready]);
    for (const client of [file, memory]) {
      const facts = (client as any).worker;
      const post = t.mock.method(facts, 'postMessage');
      assert.equal((await client.call('personsPage')).total, 0);
      await client.call('createPerson', 'New person');
      assert.equal((await client.call('personsPage')).total, 1);
      assert.equal(
        post.mock.calls.some((call: any) => call.arguments[0]?.method === 'personsPage'),
        client === memory,
      );
      if (client === file) assert.notEqual((client as any).analyticsClient.worker, facts);
      else assert.equal((client as any).analyticsClient, undefined);
      post.mock.restore();
    }
  } finally {
    await Promise.all([file.stop(), memory.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('viewers preview uses the analytical worker for files and the facts worker for memory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-preview-lane-')),
    file = new StoreClient(join(dir, 'data.sqlite')),
    memory = new StoreClient(':memory:');
  try {
    await Promise.all([file.ready, memory.ready]);
    const at = Date.now() - 60000;
    for (const client of [file, memory]) {
      const id = String(await client.call('startSession', 'owner', 'preview-lane', at, 'platform', at));
      const facts = (client as any).worker;
      const post = t.mock.method(facts, 'postMessage');
      const result = await client.call('viewersPreview', { sessionId: id, fromMs: 0, toMs: Date.now() });
      assert.equal(result.viewersOnly, true);
      const sentToFacts = post.mock.calls.some((call: any) => call.arguments[0]?.method === 'viewersPreview');
      assert.equal(sentToFacts, client === memory);
      if (client === file) assert.notEqual((client as any).analyticsClient.worker, facts);
      else assert.equal((client as any).analyticsClient, undefined);
      post.mock.restore();
    }
  } finally {
    await Promise.all([file.stop(), memory.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed analytics worker recovers once for concurrent readers while collection stays available', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-analytics-recovery-')),
    path = join(dir, 'data.sqlite'),
    client = new StoreClient(path, 'ruslan');
  try {
    await client.ready;
    const at = Date.now() - 60000,
      id = String(await client.call('startSession', 'owner', 'recovery', at, 'platform', at));
    await client.call('streamSample', id, at, 'game', 'Game', '', 4);
    await client.call('endSession', id, at + 30000);
    const q = { sessionId: id, fromMs: 0, toMs: Date.now() };
    assert.equal((await client.call('analytics', q)).summary.streams, 1);
    const collection = (client as any).worker,
      old = (client as any).analyticsClient.worker;
    assert.notEqual(collection, old);
    await old.terminate();
    assert.equal((await client.call('changes')).stream, null);
    const [a, b] = await Promise.all([client.call('analytics', q), client.call('analytics', q)]);
    assert.equal(a.summary.streams, 1);
    assert.equal(b.summary.streams, 1);
    assert.notEqual((client as any).analyticsClient.worker, old);
    assert.equal((client as any).worker, collection);
  } finally {
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a merge in one profile reaches cached reads of the other profile at once and settles without repeated work', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-worker-shared-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'gulnaz');
  try {
    await Promise.all([a.ready, b.ready]);
    const at = Date.UTC(2026, 9, 29, 12);
    const chat = (user: string, name: string) => ({
      source: 'twitch' as const,
      accountId: 'owner',
      externalId: `${user}-chat`,
      type: 'chat.message',
      actor: { externalId: user, displayName: name },
      occurredAtMs: at,
      receivedAtMs: at,
      sourceTime: null,
      timeQuality: 'provider' as const,
      transport: 'eventsub' as const,
      payload: { text: 'hi' },
    });
    const video = [
      {
        id: 'yt-chat',
        snippet: { type: 'textMessageEvent', publishedAt: new Date(at).toISOString(), displayMessage: 'hi' },
        authorDetails: { channelId: 'UCsample', displayName: '@samplechannel' },
      },
    ];
    for (const client of [a, b]) {
      await client.call('ingest', chat('100', 'viewer4207'));
      await client.call('youtubeMessages', 'yt', 'chat', video);
    }
    assert.equal((await (b.call('persons') as Promise<any[]>)).length, 2);
    const people = await (a.call('persons') as Promise<any[]>),
      tw = people.find((p) => p.display_name === 'viewer4207'),
      yt = people.find((p) => p.display_name === '@samplechannel');
    await a.call('merge', yt.id, tw.id, yt.revision, tw.revision, at);
    assert.deepEqual(
      (await (b.call('persons') as Promise<any[]>)).map((p) => p.display_name),
      ['viewer4207'],
      'the other profile observes the shared merge before its next cache hit',
    );
    const calls = b.queueStatus().operations.persons!.calls;
    for (let i = 0; i < 3; i++) {
      await b.call('persons');
      await a.call('changes');
    }
    assert.equal(
      b.queueStatus().operations.persons!.calls,
      calls,
      'nothing keeps invalidating after the change settled',
    );
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('classification sync invalidates peer profile caches immediately and preserves personal history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-shared-label-cache-')),
    path = join(dir, 'db'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'gulnaz');
  try {
    await Promise.all([a.ready, b.ready]);
    const at = Date.now() - 3600000;
    for (const client of [a, b]) {
      const sid = await client.call('startSession', 'owner', 'labels', at, 'platform', at);
      await client.call('ingest', {
        source: 'twitch',
        accountId: 'owner',
        externalId: 'message',
        type: 'chat.message',
        actor: { externalId: '42', displayName: 'Viewer' },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'eventsub',
        payload: { text: 'Hello' },
      });
      await client.call('endSession', String(sid), at + 60000);
    }
    const x = (await a.call('persons'))[0]!,
      y = (await b.call('persons'))[0]!;
    assert.equal((await b.call('personBot', String(y.id))).manualBot, false);
    const before = await b.call('personStats', String(y.id));
    assert.equal((await b.call('personsPage', '', [], 0, 0, 50, 'bots')).total, 0);
    await a.call('setPersonClassification', String(x.id), 'bot', Number(x.revision));
    assert.equal((await b.call('personBot', String(y.id))).manualBot, true);
    assert.equal((await b.call('personsPage', '', [], 0, 0, 50, 'bots')).total, 1);
    assert.equal((await b.call('personStats', String(y.id))).messageCount, before.messageCount);
    const current = await b.call('personBot', String(y.id));
    await b.call('setPersonClassification', String(y.id), 'human', current.revision);
    assert.equal((await a.call('personBot', String(x.id))).manualHuman, true);
    const calls = a.queueStatus().operations.personBot!.calls;
    await a.call('personBot', String(x.id));
    assert.equal(a.queueStatus().operations.personBot!.calls, calls, 'stable shared state retains cache hits');
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('calendar, donor ledger, notes and follower history survive unrelated live writes but refresh relevant changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-scoped-cache-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'ruslan');
  try {
    await Promise.all([a.ready, b.ready]);
    const at = Date.UTC(2026, 9, 1, 12);
    const id = String(await a.call('startSession', 'owner', 'scope', at, 'platform', at));
    const person = String((await a.call('createPerson', 'Viewer')).id);
    await a.call('createPersonNote', person, 'first', at);
    await a.call('followingSnapshot', 'twitch', 'owner', [], true, at, 0);
    const from = at - 60000,
      to = at + 120000;
    const read = async () => ({
      calendar: await a.call('sessionCalendar', from, to),
      notes: await a.call('personNotes', person),
      donations: await a.call('donations'),
      following: await a.call('followerChanges', from, to),
    });
    const first = await read();
    const counts = () =>
      ['sessionCalendar', 'personNotes', 'donations', 'followerChanges'].map(
        (method) => a.queueStatus().operations[method]!.calls,
      );
    const before = counts();
    await b.call('streamSample', id, at + 1000, 'game', 'Game', 'Live', 12);
    assert.deepEqual(await read(), first);
    assert.deepEqual(counts(), before, 'viewer samples cannot evict other screens');
    await b.call('followingSnapshot', 'twitch', 'owner', [], true, at + 2000, 0);
    const followed = await read();
    assert.ok(followed.following.polls.length > first.following.polls.length);
    assert.deepEqual(counts(), [before[0], before[1], before[2], before[3]! + 1]);
    await b.call('createPersonNote', person, 'second', at + 3000);
    assert.equal((await a.call('personNotes', person)).length, 2);
    assert.equal(a.queueStatus().operations.personNotes!.calls, before[1]! + 1);
    await b.call(
      'createDonation',
      {
        personId: person,
        amount: '10',
        currency: 'RUB',
        occurredAtMs: at + 4000,
        message: '',
        sourceName: 'Cash',
      },
      at + 4000,
    );
    assert.equal((await a.call('donations')).total, 1);
    const calendarCalls = a.queueStatus().operations.sessionCalendar!.calls;
    await a.call('sessionCalendar', from, to);
    assert.equal(a.queueStatus().operations.sessionCalendar!.calls, calendarCalls);
    await b.call('startSession', 'owner', 'another', at + 60000, 'manual', at + 60000);
    assert.equal((await a.call('sessionCalendar', from, to))[0]!.count, 2);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('subscriber history and directory reuse stable data beyond thirty seconds and invalidate only relevant facts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cache-retention-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'ruslan');
  try {
    await Promise.all([a.ready, b.ready]);
    const at = Date.UTC(2026, 9, 1, 12);
    const id = String(await a.call('startSession', 'owner', 'retention', at, 'platform', at));
    await a.call('createPerson', 'Viewer');
    await a.call('followingSnapshot', 'twitch', 'owner', [], true, at, 10);
    const q = { source: 'twitch' as const, account: 'owner', from: at - 60000, to: at + 120000 };
    const bands = { ...q, streamsOnly: true };
    const before = await a.call('subscriberHistory', q);
    const bandBefore = await a.call('subscriberHistory', bands);
    const directory = await a.call('personOptions');
    const historyCalls = a.queueStatus().operations.subscriberHistory!.calls;
    const directoryCalls = a.queueStatus().operations.personOptions!.calls;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(300000);
    await b.call('streamSample', id, at + 1000, 'game', 'Game', 'Live', 12);
    assert.deepEqual(await a.call('subscriberHistory', q), before);
    assert.deepEqual(await a.call('subscriberHistory', bands), bandBefore);
    assert.deepEqual(await a.call('personOptions'), directory);
    assert.equal(a.queueStatus().operations.subscriberHistory!.calls, historyCalls);
    assert.equal(a.queueStatus().operations.personOptions!.calls, directoryCalls);
    await b.call('followingSnapshot', 'twitch', 'owner', [], true, at + 2000, 11);
    assert.equal((await a.call('subscriberHistory', q)).total, 11);
    assert.deepEqual(await a.call('subscriberHistory', bands), bandBefore);
    assert.equal(a.queueStatus().operations.subscriberHistory!.calls, historyCalls + 1);
    await b.call('createPerson', 'Another viewer');
    assert.equal((await a.call('personOptions')).total, directory.total + 1);
    assert.equal(a.queueStatus().operations.personOptions!.calls, directoryCalls + 1);
  } finally {
    t.mock.timers.reset();
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('donor nickname metadata invalidates a peer cache immediately without repeated reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-binding-cache-')),
    path = join(dir, 'data.sqlite'),
    a = new StoreClient(path, 'ruslan'),
    b = new StoreClient(path, 'gulnaz');
  try {
    await Promise.all([a.ready, b.ready]);
    const at = Date.UTC(2026, 9, 29, 12);
    const ingest = (client: StoreClient) =>
      client.call('ingest', {
        source: 'donationalerts',
        accountId: 'owner',
        externalId: 'tip',
        type: 'donation',
        actor: { externalId: daDonorExternalId('SharedNick'), displayName: 'SharedNick' },
        occurredAtMs: at,
        receivedAtMs: at,
        sourceTime: null,
        timeQuality: 'provider',
        transport: 'rest',
        payload: { amountMinor: '100', currency: 'RUB' },
      });
    const viewer = async (client: StoreClient, id: string, name: string) =>
      (
        await client.call('ingest', {
          source: 'twitch',
          accountId: 'owner',
          externalId: 'chat-' + id,
          type: 'chat.message',
          actor: { externalId: id, displayName: name },
          occurredAtMs: at,
          receivedAtMs: at,
          sourceTime: null,
          timeQuality: 'provider',
          transport: 'eventsub',
          payload: { text: 'hi' },
        })
      ).personId!;
    // A nickname alone is not a shared identity group. Establish the same
    // confirmed account links as the shared-identities regression fixture.
    const first = await viewer(a, '400', 'owner_of_nick'),
      donor = (await ingest(a)).personId!;
    await a.call(
      'merge',
      donor,
      first,
      (await a.call('personMetadata', donor)).revision,
      (await a.call('personMetadata', first)).revision,
      at,
    );
    await viewer(b, '400', 'owner_of_nick');
    await ingest(b);
    const x = await viewer(a, '401', 'real_donor'),
      y = await viewer(b, '401', 'real_donor');
    await a.call('bindDonorNickname', x, 'SharedNick', (await a.call('personMetadata', x)).revision, at);
    assert.deepEqual(await b.call('donorBindings', y), [{ key: 'sharednick', name: 'SharedNick', at }]);
    const calls = b.queueStatus().operations.donorBindings!.calls;
    await a.call('bindDonorNickname', x, 'SHAREDNICK', (await a.call('personMetadata', x)).revision, at + 60000);
    assert.deepEqual(await b.call('donorBindings', y), [{ key: 'sharednick', name: 'SHAREDNICK', at: at + 60000 }]);
    assert.equal(b.queueStatus().operations.donorBindings!.calls, calls + 1);
    await a.call('changes');
    await b.call('changes');
    await b.call('donorBindings', y);
    assert.equal(b.queueStatus().operations.donorBindings!.calls, calls + 1);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});
