import Database from 'better-sqlite3';
import { schemaV1, schemaV2 } from '../src/schema.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore, priorModerationQuery } from '../src/store.js';
import type { EventInput } from '../src/domain.js';
const message = (id: string, at: number, user = 'one', account = 'channel'): EventInput => ({
  source: 'twitch',
  accountId: account,
  externalId: id,
  type: 'chat.message',
  actor: { externalId: user, displayName: user },
  occurredAtMs: at,
  receivedAtMs: at + 1000,
  sourceTime: null,
  timeQuality: 'provider',
  transport: 'eventsub',
  payload: { text: 'private text' },
});
const moderation = (
  type: string,
  id: string,
  at: number,
  payload: Record<string, unknown>,
  account = 'channel',
): EventInput => ({
  ...message(id, at, 'one', account),
  type,
  actor: null,
  payload,
});
for (const kind of ['chat.message_delete', 'chat.clear', 'chat.clear_user_messages'])
  test(`${kind}: delayed moderation and delayed messages preserve deletion after database restart`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-moderation-')),
      path = join(dir, 'data.sqlite');
    let db = new StreamStore(path);
    try {
      db.ingest(message('newer', 180000));
      db.ingest(message('other-user', 60000, 'two'));
      db.ingest(message('other-account', 60000, 'one', 'other-channel'));
      db.ingest(
        moderation(kind, 'deletion', 120000, {
          targetMessageId: 'old',
          targetUserId: 'one',
        }),
      );
      db.close();
      db = new StreamStore(path);
      db.ingest(message('old', 60000));
      const rows = db.events();
      const oldPayload = rows.find((x) => x.external_id === 'old')!.payload as any;
      assert.equal(oldPayload.text, undefined, 'message text must never be persisted');
      assert.equal(oldPayload.redacted, 1);
      assert.equal(
        (rows.find((x) => x.external_id === 'newer')!.payload as any).text,
        undefined,
        'later messages contain only counting metadata',
      );
      assert.notEqual((rows.find((x) => x.external_id === 'newer')!.payload as any).redacted, 1);
      assert.equal((rows.find((x) => x.external_id === 'other-account')!.payload as any).text, undefined);
      if (kind !== 'chat.clear')
        assert.equal((rows.find((x) => x.external_id === 'other-user')!.payload as any).text, undefined);
      assert.equal(db.ingest(message('old', 60000)).inserted, false);
      assert.equal(db.eventCount(), 5);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test('clearing chat redacts messages without rewriting overview counts', () => {
  const store = new StreamStore(':memory:');
  try {
    store.ingest(message('first', 60000));
    store.ingest(message('second', 61000));
    assert.equal(store.channelOverview().messages, 2);
    for (const action of ['INSERT', 'UPDATE', 'DELETE'])
      store['db'].exec(`CREATE TEMP TRIGGER reject_count_${action} BEFORE ${action} ON overview_message_counts
        BEGIN SELECT RAISE(ABORT, 'unexpected count write'); END;`);
    store.ingest(moderation('chat.clear', 'clear', 120000, {}));
    const messages = store.events().filter((row) => row.type === 'chat.message');
    assert.equal(messages.length, 2);
    for (const row of messages) assert.equal((row.payload as Record<string, unknown>).redacted, 1);
    assert.equal(store.channelOverview().messages, 2);
  } finally {
    store.close();
  }
});

test('checking prior moderation uses a type-indexed lookup without walking message history', () => {
  const db = new Database(':memory:');
  try {
    db.exec(schemaV1 + schemaV2);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + priorModerationQuery)
      .all('channel', 'message', 60000, 60000, 'user') as { detail: string }[];
    assert.ok(
      plan.some((row) => row.detail.includes('type=?')),
      JSON.stringify(plan),
    );
  } finally {
    db.close();
  }
});

test('moderation events without target ids leave messages visible', () => {
  const db = new StreamStore(':memory:');
  try {
    db.ingest(message('kept-delete', 60_000));
    db.ingest(message('kept-user', 60_000, 'two'));
    db.ingest(moderation('chat.message_delete', 'delete-without-target', 120_000, {}));
    db.ingest(moderation('chat.clear_user_messages', 'clear-user-without-target', 120_000, {}));
    const rows = db.events();
    assert.equal((rows.find((row) => row.external_id === 'kept-delete')!.payload as any).redacted, undefined);
    assert.equal((rows.find((row) => row.external_id === 'kept-user')!.payload as any).redacted, undefined);
  } finally {
    db.close();
  }
});

for (const kind of ['chat.clear', 'chat.clear_user_messages'])
  test(`${kind}: delayed messages respect the moderation session and fallback window`, () => {
    const db = new StreamStore(':memory:');
    try {
      const start = 30_000_000;
      const first = db.startSession('channel', 'first', start, 'platform', start);
      db.endSession(first, start + 100_000);
      db.startSession('channel', 'second', start + 200_000, 'platform', start + 200_000);
      db.ingest(moderation(kind, 'clear-session', start + 300_000, { targetUserId: 'one' }));
      db.ingest(message('previous-session', start + 50_000));
      db.ingest(message('same-session', start + 250_000));
      db.ingest(moderation(kind, 'clear-fallback', start + 30_000_000, { targetUserId: 'one' }, 'offline'));
      db.ingest(message('outside-fallback', start + 1_000_000, 'one', 'offline'));
      db.ingest(message('inside-fallback', start + 29_000_000, 'one', 'offline'));
      const rows = db.events();
      const redacted = (id: string) => (rows.find((row) => row.external_id === id)!.payload as any).redacted;
      assert.equal(redacted('previous-session'), undefined);
      assert.equal(redacted('same-session'), 1);
      assert.equal(redacted('outside-fallback'), undefined);
      assert.equal(redacted('inside-fallback'), 1);
    } finally {
      db.close();
    }
  });
