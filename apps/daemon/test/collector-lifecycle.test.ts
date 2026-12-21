import test from 'node:test';
import assert from 'node:assert/strict';
import { startCollectorRuntimes, startCollectorSet } from '../src/collector-lifecycle.js';

const fakeConnection = (name: string, needsRecovery = false) => {
  let recover = needsRecovery;
  const calls = { started: 0, recovered: 0 };
  return {
    calls,
    setNeedsRecovery: (value: boolean) => (recover = value),
    status: { state: 'connected' },
    start: () => void calls.started++,
    needsCycleRecovery: () => recover,
    recoverCycle: async () => {
      calls.recovered++;
      recover = false;
    },
    name,
  };
};

test('a rejected provider start is reported and retried without blocking other providers', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const twitch = fakeConnection('twitch'),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary');
  const errors: string[] = [];
  let attempts = 0;
  twitch.start = () => {
    if (++attempts === 1) return Promise.reject(new Error('start failed')) as never;
  };
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never, (name) =>
    errors.push(name),
  );
  await Promise.resolve();
  assert.deepEqual(errors, ['twitch']);
  assert.deepEqual(
    [da, youtube, secondary].map((item) => item.calls.started),
    [1, 1, 1],
  );
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(attempts, 2);
  stop();
});

test('supervisor never recovers a provider while its start or retry is pending', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const twitch = fakeConnection('twitch', true),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary');
  let release!: () => void;
  twitch.start = () => new Promise<void>((resolve) => (release = resolve)) as never;
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never);
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 0);
  release();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 1);
  stop();
});

test('supervisor does not recover during a failed start retry', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const twitch = fakeConnection('twitch', true),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary');
  let attempts = 0;
  let release!: () => void;
  twitch.start = () => {
    if (++attempts === 1) return Promise.reject(Error('temporary')) as never;
    return new Promise<void>((resolve) => (release = resolve)) as never;
  };
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never, () => {});
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.equal(twitch.calls.recovered, 0);
  release();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 1);
  stop();
});

test('collector lifecycle starts primary and secondary providers', () => {
  const twitch = fakeConnection('twitch'),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary');
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never);
  stop();
  assert.deepEqual(
    [twitch, da, youtube, secondary].map((item) => item.calls.started),
    [1, 1, 1, 1],
  );
});

test('supervisor leaves a scheduled collector alone and recovers only a missing poll once', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const twitch = fakeConnection('twitch', true),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary');
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never);
  let release!: () => void;
  twitch.recoverCycle = () => {
    twitch.calls.recovered++;
    return new Promise<void>((resolve) => (release = resolve));
  };
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 1);
  assert.equal(youtube.calls.recovered, 0);
  assert.equal(secondary.calls.recovered, 0);
  // An in-flight repair is not launched a second time on the next supervisor tick.
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 1);
  twitch.setNeedsRecovery(false);
  release();
  stop();
});

test('stop prevents later supervisor checks', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const twitch = fakeConnection('twitch', true),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube', true),
    secondary = fakeConnection('youtubeSecondary');
  const stop = startCollectorSet(twitch as never, da as never, youtube as never, secondary as never);
  stop();
  t.mock.timers.tick(5 * 60_000);
  await Promise.resolve();
  assert.equal(twitch.calls.recovered, 0);
  assert.equal(youtube.calls.recovered, 0);
});

test('failed lifecycle startup rolls back and can be retried before collectors start', async () => {
  let fail = true;
  const lifecycleCalls: string[] = [],
    twitch = fakeConnection('twitch'),
    da = fakeConnection('da'),
    youtube = fakeConnection('youtube'),
    secondary = fakeConnection('youtubeSecondary'),
    runtime = {
      db: {
        call: async (_method: string, action: string) => {
          lifecycleCalls.push(action);
          if (action === 'start' && fail) {
            fail = false;
            throw new Error('temporary database error');
          }
        },
      },
      twitch,
      da,
      youtube,
      youtubeSecondary: secondary,
    };
  await assert.rejects(() => startCollectorRuntimes([runtime] as never), /temporary database error/);
  assert.deepEqual(
    [twitch, da, youtube, secondary].map((item) => item.calls.started),
    [0, 0, 0, 0],
  );
  assert.deepEqual(await startCollectorRuntimes([runtime] as never, () => true), []);
  assert.deepEqual(
    [twitch, da, youtube, secondary].map((item) => item.calls.started),
    [0, 0, 0, 0],
  );
  const stops = await startCollectorRuntimes([runtime] as never);
  assert.deepEqual(
    [twitch, da, youtube, secondary].map((item) => item.calls.started),
    [1, 1, 1, 1],
  );
  assert.deepEqual(lifecycleCalls, ['start', 'stop', 'start', 'stop', 'start']);
  stops.forEach((stop) => stop());
});
