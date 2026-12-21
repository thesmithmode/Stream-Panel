import test from 'node:test';
import assert from 'node:assert/strict';
import { TwitchConnection } from '../src/twitch.js';
import { YouTubeConnection } from '../src/youtube.js';

const configuration = {
  value: {
    twitch: { userId: 'owner', access: 'token', refresh: 'refresh', expiresAt: Date.now() + 3600000, scopes: [] },
    youtube: { userId: 'channel', access: 'token', refresh: 'refresh', expiresAt: Date.now() + 3600000, scopes: [] },
  },
  save: async () => {},
} as never;
const store = { call: async () => null } as never;

test('Twitch recovery fills only a missing poll and leaves EventSub and auth running', async () => {
  const connection = new TwitchConnection(configuration, store),
    internals = connection as unknown as {
      stopped: boolean;
      tick: NodeJS.Timeout | null;
      retry: NodeJS.Timeout | null;
      reconcilingGeneration: number | null;
      rateLimitedUntil: number;
      authGeneration: number;
      sockets: Set<unknown>;
      reconcile(): Promise<void>;
    };
  internals.stopped = false;
  let polls = 0;
  internals.reconcile = async () => void polls++;
  connection.status.state = 'connected';
  const generation = internals.authGeneration;
  await connection.recoverCycle();
  await Promise.resolve();
  assert.equal(polls, 1);
  assert.equal(internals.authGeneration, generation);
  assert.equal(internals.stopped, false);

  internals.tick = setTimeout(() => {}, 60_000);
  await connection.recoverCycle();
  assert.equal(polls, 1, 'scheduled Twitch tick stays untouched');
  clearTimeout(internals.tick);
  internals.tick = null;
  internals.stopped = true;
  await connection.recoverCycle();
  assert.equal(polls, 1, 'stopped Twitch connection is not restarted');
});

test('YouTube recovery starts only a missing cycle and preserves OAuth and retry state', async () => {
  const connection = new YouTubeConnection(configuration, store, 'https://panel.test/oauth', 'profile'),
    internals = connection as unknown as {
      timer: ReturnType<typeof setTimeout> | undefined;
      running: Promise<void> | undefined;
      pending: object | undefined;
      retryUntil: number;
      start(): Promise<void>;
    };
  connection.status.state = 'connected';
  let starts = 0;
  internals.start = async () => void starts++;
  internals.retryUntil = Date.now() + 60_000;
  await connection.recoverCycle();
  assert.equal(starts, 0, 'scheduled backoff is preserved');
  internals.retryUntil = 0;
  internals.pending = { state: 'oauth-in-progress' };
  await connection.recoverCycle();
  assert.equal(starts, 0, 'pending OAuth is untouched');
  internals.pending = undefined;
  internals.timer = setTimeout(() => {}, 60_000);
  await connection.recoverCycle();
  assert.equal(starts, 0, 'scheduled YouTube tick is untouched');
  clearTimeout(internals.timer);
  internals.timer = undefined;
  await connection.recoverCycle();
  assert.equal(starts, 1, 'only a missing poll is started');
});
