import test from 'node:test';
import assert from 'node:assert/strict';
import { StoreClient } from '../src/db.js';
test('status and collector reads preserve valid cached analytics while mutations invalidate it', async () => {
  const db = new StoreClient(':memory:');
  const query = { fromMs: 0, toMs: Date.now() - 60000, youtubeAccount: 'owner' };
  const generation = async () => {
    await db.call('analytics', query);
    return db.queueStatus().operations.analytics!.calls;
  };
  try {
    const before = await generation();
    await db.call('gaps');
    await db.call('activeLogicalStream');
    await db.call('youtubeData', 'owner');
    assert.equal(await generation(), before);
    await db.call('collectionLifecycle', 'start', Date.now());
    const operational = await generation();
    await db.call('collectionLifecycle', 'heartbeat', Date.now());
    await db.call('youtubeQuota', '10/15/2026', 'ruslan');
    await db.call('warmAnalytics', { fromMs: 0, toMs: Date.now() });
    await db.call('youtubeMessages', 'owner', 'chat', []);
    await db.call('youtubeSnapshot', 'owner', 'cursor:chat', 'next-page', Date.now());
    assert.equal((await db.call('youtubeData', 'owner')).snapshots['cursor:chat']!.data, 'next-page');
    assert.equal(await generation(), operational, 'maintenance must not discard ready reports');
    await db.call('youtubeSnapshot', 'owner', 'report', { rows: [[5]] }, Date.now());
    assert.ok((await generation()) > operational, 'actual report changes must invalidate cached responses');
    const reportRevision = await generation();
    await db.call('youtubeMessages', 'owner', 'chat', [
      {
        id: 'message',
        snippet: { type: 'textMessageEvent', publishedAt: new Date().toISOString(), displayMessage: 'Real message' },
        authorDetails: { channelId: 'viewer', displayName: 'Viewer' },
      },
    ]);
    assert.ok((await generation()) > reportRevision, 'real messages must invalidate cached metrics');
    await db.call('createPerson', 'New');
    assert.ok((await generation()) > before);
  } finally {
    await db.stop();
  }
});
