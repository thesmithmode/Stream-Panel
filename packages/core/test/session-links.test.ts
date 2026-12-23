import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../src/store.js';

test('stream history exposes only confirmed source URLs and latest nonempty title', () => {
  const store = new StreamStore(':memory:');
  try {
    const id = store.observePlatformStream(
      'youtube',
      'yt-channel',
      'yt-video',
      1000,
      1100,
      'https://youtube.com/watch?v=yt-video',
      'Video title',
    )!;
    let row = store.sessions().find((s) => s.id === id)!;
    assert.deepEqual(row.platforms, ['youtube']);
    assert.deepEqual(row.confirmedUrls, [{ platform: 'youtube', url: 'https://youtube.com/watch?v=yt-video' }]);
    assert.equal(row.primaryTitle, 'Video title');
    store.observePlatformStream(
      'twitch',
      'twitch-account',
      'twitch-stream',
      1050,
      1200,
      'https://www.twitch.tv/channel',
      'Latest title',
    );
    row = store.sessions().find((s) => s.id === id)!;
    assert.deepEqual(row.platforms, ['twitch', 'youtube']);
    assert.equal(row.primaryTitle, 'Latest title');
    assert.equal((row.confirmedUrls as unknown[]).length, 2);
    store.observePlatformStream(
      'youtube',
      'yt-channel',
      'yt-video',
      1000,
      1250,
      'https://youtube.com/watch?v=yt-video',
      '',
    );
    assert.equal(store.sessions().find((s) => s.id === id)!.primaryTitle, 'Latest title');
    const legacy = store.startSession('legacy-account', 'arbitrary-not-a-url', 2000, 'platform', 2100);
    assert.deepEqual(store.sessions().find((s) => s.id === legacy)!.confirmedUrls, []);
    store.streamSample(legacy, 2200, 'game', 'Игра', 'Начало', 4);
    store.streamSample(legacy, 2300, 'game', 'Игра', 'Финал', 7);
    store.streamSample(legacy, 2400, 'game', 'Игра', '  ', 7);
    store.streamSample(id, 2400, 'game', 'Игра', 'Sample', 4);
    assert.equal(store.sessions(legacy)[0]!.primaryTitle, 'Финал');
    assert.equal(store.sessions(id)[0]!.primaryTitle, 'Latest title');
    const manual = store.startSession('manual-account', 'manual-id', 3000, 'manual', 3100);
    const manualRow = store.sessions().find((s) => s.id === manual)!;
    assert.deepEqual(manualRow.platforms, []);
    assert.deepEqual(manualRow.confirmedUrls, []);
    assert.equal(manualRow.primaryTitle, null);
  } finally {
    store.close();
  }
});

test('URL variants of one YouTube recording collapse while distinct recordings are retained', () => {
  const s = new StreamStore(':memory:');
  try {
    const id = s.observePlatformStream('twitch', 'owner', 'stream', 1000, 1000, null, 'Stream')!;
    s.observePlatformStream('youtube', 'channel', 'one', 1000, 1100, 'https://youtube.com/watch?v=z-first', 'One');
    s.observePlatformStream(
      'youtube',
      'channel',
      'two',
      1000,
      1200,
      'https://www.youtube.com/watch?v=z-first&feature=share',
      'Same recording',
    );
    s.observePlatformStream(
      'youtube',
      'channel',
      'three',
      1200,
      1300,
      'https://www.youtube.com/watch?v=a-second',
      'Another recording',
    );
    const links = s.sessions(id)[0]!.confirmedUrls as { platform: string; url: string }[];
    assert.deepEqual(
      links.map((link) => new URL(link.url).searchParams.get('v')),
      ['z-first', 'a-second'],
      'numbered recording parts follow the original broadcast starts, not URL order',
    );
  } finally {
    s.close();
  }
});
