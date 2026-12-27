import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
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

test('immutable upload retry verifies an existing object without taking ownership of it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-immutable-retry-'));
  const local = join(dir, 'data'),
    key = join(dir, 'key');
  const name = 'stream-panel-2099-12-22T10-00-00-000Z-12345678.spbk';
  try {
    await writeFile(key, 'fixture');
    await writeFile(local, 'original');
    for (const [status, code, message, stored, expected] of [
      [400, '409', 'The resource already exists', 'original', 'ok'],
      [400, '409', 'The resource already exists', 'another!', 'mismatch'],
      [409, '', '', 'original', 'ok'],
      [400, null, '', 'original', 'reject'],
      [400, '400', 'Invalid request', 'original', 'reject'],
      [400, '409', 'Unrelated conflict', 'original', 'reject'],
    ]) {
      let reads = 0,
        deletes = 0;
      const request = async (input, init) => {
        const path = new URL(input).pathname;
        if (path.includes('/bucket/')) return Response.json({ public: false });
        if (path.includes('/object/list/')) return Response.json([{ name }]);
        if (init.method === 'DELETE') {
          deletes++;
          return Response.json({});
        }
        if (init.method === 'POST' && code === null) return new Response('<html>', { status });
        if (init.method === 'POST') return Response.json({ statusCode: code, message }, { status });
        reads++;
        return new Response(stored);
      };
      const cloud = new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: key }, request);
      if (expected === 'ok') await cloud.uploadFile(name, local);
      else
        await assert.rejects(
          cloud.uploadFile(name, local),
          expected === 'mismatch' ? /BACKUP_UPLOAD_VERIFY_FAILED/ : /BACKUP_UPLOAD_FAILED/,
        );
      assert.equal(reads, expected === 'ok' ? 2 : expected === 'mismatch' ? 1 : 0);
      assert.equal(deletes, 0, 'a retry must never delete a previously committed object');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a retained recovery point can rotate expired multipart archives beyond the Storage delete limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-rotation-batches-'));
  const name = 'stream-panel-2099-12-22T12-00-00-000Z-12345678.spbk';
  const expired = name.replace('2099', '1999');
  const parts = Array.from({ length: 1001 }, (_, i) => String(i).padStart(4, '0') + '.part');
  const batches = [];
  const request = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.includes('/bucket/')) return Response.json({ public: false });
    if (path.includes('/object/list/')) {
      const { prefix, offset, limit } = JSON.parse(init.body);
      return Response.json(
        (prefix.endsWith('.parts') ? parts.slice(offset, offset + limit) : [name, expired + '.manifest.json']).map(
          (name) => ({ name }),
        ),
      );
    }
    if (init.method === 'DELETE') {
      const { prefixes } = JSON.parse(init.body);
      batches.push(prefixes);
      return Response.json({}, { status: prefixes.length > 1000 ? 400 : 200 });
    }
    if (init.method === 'POST') return Response.json({});
    return new Response('new snapshot');
  };
  try {
    const key = join(dir, 'key'),
      local = join(dir, 'local');
    await writeFile(key, 'fixture');
    await writeFile(local, 'new snapshot');
    await new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: key }, request).uploadFile(name, local);
    assert.deepEqual(
      batches.map((b) => b.length),
      [1000, 2],
    );
    assert.deepEqual(batches.flat(), [
      ...parts.map((p) => 'stream-panel/' + expired + '.parts/' + p),
      'stream-panel/' + expired + '.manifest.json',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('backup transport releases response bodies it will not consume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-storage-release-'));
  const name = 'stream-panel-2099-12-22T12-00-00-000Z-12345678.spbk';
  const expired = name.replace('2099', '1999');
  const key = join(dir, 'key'),
    local = join(dir, 'data');
  try {
    await writeFile(key, 'fixture');
    await writeFile(local, 'original');
    for (const mode of ['success', 'denied', 'oversized', 'conflict', 'missing']) {
      const opened = [],
        cancelled = [];
      const payload = (id, status, headers) => {
        opened.push(id);
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled.push(id);
            },
          }),
          { status, headers },
        );
      };
      const request = async (input, init) => {
        const path = new URL(input).pathname;
        if (path.includes('/bucket/')) {
          if (mode === 'denied') return payload('denied', 403);
          if (mode === 'oversized') return payload('oversized', 200, { 'content-length': String(2 * 1024 * 1024) });
          return Response.json({ public: false });
        }
        if (path.includes('/object/list/')) return Response.json([{ name }, { name: expired }]);
        if (init.method === 'DELETE') return payload('delete', 200);
        if (init.method === 'POST') return payload('publish', mode === 'conflict' ? 409 : 201);
        if (mode === 'missing')
          return path.endsWith('.manifest.json') ? new Response(null, { status: 404 }) : payload('missing', 404);
        return new Response('original');
      };
      const cloud = new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: key }, request);
      if (mode === 'missing')
        await assert.rejects(cloud.downloadFile(name, join(dir, 'restored')), /BACKUP_UPLOAD_FAILED/);
      else if (mode === 'denied' || mode === 'oversized')
        await assert.rejects(cloud.uploadFile(name, local), /BACKUP_(UPLOAD_FAILED|SIZE_LIMIT)/);
      else await cloud.uploadFile(name, local);
      assert.deepEqual(cancelled, opened, mode);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lost manifest reply keeps verified parts and retries preserve the last usable point', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const local = join(dir, 'local'),
    key = join(dir, 'key');
  await writeFile(key, 'fixture');
  await writeFile(local, '');
  const mib = 1024 * 1024;
  await truncate(local, 48 * mib + 1);
  const old = 'stream-panel-2001-01-01T00-00-00-000Z-12345678.spbk';
  const name = old.replace('2001', '2002');
  const orphan = old.replace('2001', '1999') + '.parts/';
  const queued = old.replace('2001', '2000');
  const objects = new Map([
    [old, Buffer.from('previous')],
    [orphan + '0000.part', Buffer.alloc(16 * mib)],
    [orphan + 'other', Buffer.from('foreign')],
    [queued + '.parts/0000.part', Buffer.from('pending')],
  ]);
  const request = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.includes('/bucket/')) return Response.json({ public: false });
    if (path.includes('/object/list/')) {
      const folder = JSON.parse(init.body).prefix.slice('stream-panel'.length);
      const prefix = folder ? folder.slice(1) + '/' : '';
      const names = new Set(
        [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split('/')[0]),
      );
      return Response.json(
        [...names].map((name) => ({ name, metadata: { size: objects.get(prefix + name)?.length } })),
      );
    }
    if (init.method === 'DELETE') {
      for (const key of JSON.parse(init.body).prefixes) objects.delete(key.slice('stream-panel/'.length));
      return Response.json({});
    }
    const object = path.split('/stream-panel/')[1];
    if (init.method === 'POST') {
      if (objects.has(object)) return new Response(null, { status: 409 });
      objects.set(object, init.body);
      if (object.endsWith('.manifest.json')) throw new Error('lost reply');
      return Response.json({});
    }
    return objects.has(object) ? new Response(objects.get(object)) : new Response(null, { status: 404 });
  };
  const options = {
    url: 'https://fixture.supabase.co',
    serviceKeyFile: key,
    budgetBytes: 50 * mib,
    pending: () => [queued],
  };
  const cloud = new CloudBackup(options, request);
  await assert.rejects(cloud.uploadFile(name, local), /lost reply/);
  assert.ok(!objects.has(orphan + '0000.part'));
  assert.ok(objects.has(orphan + 'other'));
  assert.ok(objects.has(queued + '.parts/0000.part'));
  await cloud.downloadFile(name, join(dir, 'restored'));
  // An older client may already have removed a part after losing the reply.
  objects.delete(name + '.parts/0000.part');
  options.budgetBytes = mib;
  await assert.rejects(cloud.uploadFile(name, local), /BACKUP_CLOUD_BUDGET_EXCEEDED/);
  assert.ok(objects.has(old));
  await assert.rejects(cloud.uploadFile(name.replace('2002', '2003'), local), /BACKUP_CLOUD_BUDGET_EXCEEDED/);
  assert.ok(objects.has(old));
  options.budgetBytes = 50 * mib;
  await cloud.uploadFile(name, local);
  assert.ok(objects.has(name + '.parts/0000.part'));
  assert.ok(!objects.has(old));
  const broken = name.replace('2002', '2003') + '.manifest.json';
  objects.set(broken, Buffer.from('{'));
  await writeFile(local, 'next');
  const next = name.replace('2002', '2004');
  options.budgetBytes = mib;
  await assert.rejects(cloud.uploadFile(next, local), /BACKUP_CLOUD_BUDGET_EXCEEDED/);
  assert.ok(objects.has(name + '.manifest.json'));
  assert.ok(objects.has(name + '.parts/0000.part'));
  options.budgetBytes = 50 * mib;
  await cloud.uploadFile(next, local);
  assert.equal(Buffer.from(objects.get(next)).toString(), 'next');
  assert.ok(!objects.has(broken));
});
