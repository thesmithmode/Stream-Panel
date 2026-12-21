import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamStore } from '../../dist/packages/core/src/store.js';
import { collectYouTubePublications } from '../../dist/apps/daemon/src/youtube-publications.js';
import Database from 'better-sqlite3';
import { SubscriberHistory } from '../../dist/packages/core/src/subscriber-history.js';
import { migrateDatabase } from '../../dist/packages/core/src/database-migrations.js';

for (const confirmed of [false, true]) {
  test(`duration changes ${confirmed ? 'preserve Analytics classification' : 'update the estimate'}`, async () => {
    const store = new StreamStore(':memory:');
    const at = Date.now();
    let duration = 'PT20M',
      title = 'Original',
      calls = 0;
    const d = {
      account: 'owner',
      at,
      valid: () => true,
      channel: { contentDetails: { relatedPlaylists: { uploads: 'uploads' } } },
      snapshots: {},
      api: async (resource) =>
        resource === 'playlistItems'
          ? { items: [{ contentDetails: { videoId: 'v', videoPublishedAt: new Date(at - 1000).toISOString() } }] }
          : {
              items: [
                {
                  id: 'v',
                  snippet: { title, publishedAt: new Date(at - 1000).toISOString() },
                  status: { privacyStatus: 'public' },
                  contentDetails: { duration },
                },
              ],
            },
      types: async () => {
        calls++;
        if (!confirmed) throw new Error('unavailable');
        return { columnHeaders: [{ name: 'video' }, { name: 'creatorContentType' }], rows: [['v', 'VIDEO_ON_DEMAND']] };
      },
      save: async (items, time) => store.youtubePublications('owner', items, time),
      cursor: async (key, data) => {
        d.snapshots[key] = { data, updatedAt: d.at };
      },
    };
    try {
      await collectYouTubePublications(d);
      duration = 'PT2M';
      title = 'Corrected';
      d.at += 3600001;
      await collectYouTubePublications(d);
      const result = store.subscriberHistory({ source: 'youtube', account: 'owner', from: at - 2000, to: d.at + 1 });
      assert.equal(result.publications[0].kind, confirmed ? 'video' : 'shorts');
      assert.equal(result.publications[0].title, title);
      if (confirmed) assert.equal(calls, 1);
    } finally {
      store.close();
    }
  });
}

test('legacy kinds survive migration and estimates until Analytics confirms them', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE youtube_publications(account_id TEXT NOT NULL,video_id TEXT NOT NULL,title TEXT NOT NULL,published_at_ms INTEGER NOT NULL,kind TEXT NOT NULL,updated_at_ms INTEGER NOT NULL,PRIMARY KEY(account_id,video_id)) WITHOUT ROWID;
      INSERT INTO youtube_publications VALUES ('owner','v','Old',1000,'video',2000);`);
    db.pragma('user_version=40');
    migrateDatabase(db);
    const history = new SubscriberHistory(db);
    const item = { id: 'v', title: 'New', publishedAt: 1000, kind: 'shorts' };
    const read = () => db.prepare('SELECT kind,kind_source,title FROM youtube_publications').get();
    history.publications('owner', [{ ...item, kindSource: 'duration' }], 3000);
    assert.deepEqual(read(), { kind: 'video', kind_source: 'legacy', title: 'New' });
    history.publications('owner', [item], 4000);
    assert.deepEqual(read(), { kind: 'shorts', kind_source: 'analytics', title: 'New' });
    db.pragma('user_version=40');
    migrateDatabase(db);
    assert.deepEqual(read(), { kind: 'shorts', kind_source: 'analytics', title: 'New' });
    history.publications('owner', [{ ...item, kind: 'unknown' }], 5000);
    assert.equal(read().kind, 'shorts');
  } finally {
    db.close();
  }
});
