import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudBackup } from '../../dist/apps/daemon/src/cloud-backup.js';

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
