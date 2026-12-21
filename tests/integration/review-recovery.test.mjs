import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudBackup } from '../../dist/apps/daemon/src/cloud-backup.js';
import { collectYouTubePublications } from '../../dist/apps/daemon/src/youtube-publications.js';
import { StreamStore } from '../../dist/packages/core/src/store.js';

test('late upload after an outage leaves its verified cloud archive downloadable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-retry-retention-'));
  const name = 'stream-panel-2000-01-01T12-00-00-000Z-12345678.spbk';
  const newer = name.replace('01-01', '01-02');
  const prunable = name.replace('2000', '1999');
  const objects = new Map([
    [newer, 'previous point'],
    [prunable, 'expired'],
  ]);
  const request = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.includes('/bucket/')) return Response.json({ public: false });
    if (path.includes('/object/list/')) return Response.json([...objects.keys()].map((name) => ({ name })));
    if (init.method === 'DELETE') {
      for (const key of JSON.parse(init.body).prefixes) objects.delete(key.split('/').at(-1));
      return Response.json({});
    }
    const key = path.split('/').at(-1);
    if (init.method === 'POST') {
      objects.set(key, Buffer.from(init.body).toString());
      return Response.json({});
    }
    return objects.has(key) ? new Response(objects.get(key)) : new Response(null, { status: 404 });
  };
  try {
    await writeFile(join(dir, 'key'), 'fixture');
    await writeFile(join(dir, 'local'), 'historical snapshot');
    const cloud = new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: join(dir, 'key') }, request);
    await cloud.uploadFile(name, join(dir, 'local'));
    assert.deepEqual([...objects.keys()].sort(), [name, newer].sort());
    await cloud.downloadFile(name, join(dir, 'restored'));
    assert.equal(await readFile(join(dir, 'restored'), 'utf8'), 'historical snapshot');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hourly YouTube refresh updates the title but does not overwrite authoritative video type', async () => {
  const store = new StreamStore(':memory:');
  const at = Date.UTC(2026, 10, 1),
    id = 'clip',
    publishedAt = new Date(at - 3600000).toISOString();
  let title = 'first',
    analyticsCalls = 0;
  const snapshots = {};
  const d = {
    account: 'owner',
    at,
    valid: () => true,
    channel: { contentDetails: { relatedPlaylists: { uploads: 'list' } } },
    snapshots,
    api: async (resource) =>
      resource === 'playlistItems'
        ? { items: [{ contentDetails: { videoId: id, videoPublishedAt: publishedAt } }] }
        : {
            items: [
              {
                id,
                snippet: { title, publishedAt },
                status: { privacyStatus: 'public' },
                contentDetails: { duration: 'PT1M' },
              },
            ],
          },
    types: async () => {
      analyticsCalls++;
      return { columnHeaders: [{ name: 'video' }, { name: 'creatorContentType' }], rows: [[id, 'VIDEO_ON_DEMAND']] };
    },
    save: async (...args) => store.youtubePublications('owner', ...args),
    cursor: async (key, data) => {
      snapshots[key] = { data, updatedAt: d.at };
    },
  };
  const get = () =>
    store.subscriberHistory({ source: 'youtube', account: 'owner', from: at - 7200000, to: d.at + 1 }).publications[0];
  try {
    await collectYouTubePublications(d);
    assert.equal(get().kind, 'video');
    d.at += 3600001;
    title = 'corrected title';
    await collectYouTubePublications(d);
    assert.equal(analyticsCalls, 1);
    assert.equal(get().title, title);
    assert.equal(get().kind, 'video');
  } finally {
    store.close();
  }
});
