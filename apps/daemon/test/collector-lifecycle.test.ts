import test from 'node:test';
import assert from 'node:assert/strict';
import { startCollectorSet } from '../src/collector-lifecycle.js';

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
