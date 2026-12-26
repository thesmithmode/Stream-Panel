import test from 'node:test';
import { sealBackup } from '../src/backup-format.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { CloudBackup, CLOUD_PART_SIZE } from '../src/cloud-backup.js';
const filename = 'stream-panel-2099-01-08T00-00-00-000Z-12345678.spbk';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
test('cloud backup bounds remote bodies, validates immutable object names and rotates only owned verified archives', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-01-08T05:00:00Z') });
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-guards-')),
    service = join(dir, 'key'),
    source = join(dir, 'local');
  await writeFile(service, 'fixture');
  await writeFile(source, 'encrypted fixture');
  const options = { url: 'https://fixture.supabase.co', serviceKeyFile: service };
  try {
    for (const opts of [
      { ...options, url: 'http://fixture.supabase.co' },
      { ...options, url: 'https://evil.test' },
      { ...options, url: options.url + '/' },
      { url: options.url },
      { ...options, bucket: '../other' },
    ])
      assert.throws(() => new CloudBackup(opts), /INVALID_BACKUP/);
    const noRequest: typeof fetch = async () => {
      throw new Error('unexpected request');
    };
    const c = new CloudBackup(options, noRequest);
    await assert.rejects(c.uploadFile('../key', source), /BACKUP_NOT_FOUND/);
    await assert.rejects(c.downloadFile('../key', join(dir, 'no')), /BACKUP_NOT_FOUND/);
    await writeFile(service, '');
    await assert.rejects(c.uploadFile(filename, source), /MISSING_BACKUP_SERVICE_KEY/);
    await writeFile(service, 'fixture');
    for (const mode of [
      'private',
      'empty',
      'http',
      'length',
      'stream',
      'invalid-list',
      'missing-list',
      'bad-parts',
      'rotate',
      'valid',
    ]) {
      let uploaded: Buffer | undefined;
      const deletes: string[] = [];
      const old = 'stream-panel-2098-12-01T00-00-00-000Z-12345678.spbk';
      const request: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p.includes('/bucket/')) {
          if (mode === 'empty') return new Response(null);
          if (mode === 'http') return Response.json({}, { status: 503 });
          if (mode === 'length') return new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024) } });
          if (mode === 'stream')
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new Uint8Array(2 * 1024 * 1024));
                  c.close();
                },
              }),
            );
          return Response.json({ public: mode === 'private' });
        }
        if (p.includes('/object/authenticated/')) return new Response(new Uint8Array(uploaded!));
        if (p.includes('/object/list/')) {
          const prefix = JSON.parse(String(init?.body)).prefix;
          if (prefix.endsWith('.parts'))
            return Response.json(mode === 'bad-parts' ? {} : [{ name: '0000.part' }, { name: '../unrelated' }]);
          if (mode === 'invalid-list') return Response.json({});
          if (mode === 'missing-list') return Response.json([]);
          const names =
            mode === 'rotate' || mode === 'bad-parts'
              ? [
                  filename,
                  ...[7, 6, 5, 4].map((day) => `stream-panel-2099-01-0${day}T00-00-00-000Z-12345678.spbk`),
                  'stream-panel-2099-01-03T00-00-00-000Z-12345678.spbk',
                  'stream-panel-2099-01-02T00-00-00-000Z-12345678.spbk',
                  old + '.manifest.json',
                  'stream-panel-2098-12-31T00-00-00-000Z-12345678.spbk',
                ]
              : [filename];
          return Response.json([...names.map((name) => ({ name })), { name: 'unrelated' }, { name: 33 }]);
        }
        if (init?.method === 'DELETE') deletes.push(...JSON.parse(String(init.body)).prefixes);
        else uploaded = Buffer.from(init?.body as Uint8Array);
        return Response.json({});
      };
      const cloud = new CloudBackup(options, request);
      if (['valid', 'rotate'].includes(mode)) {
        await cloud.uploadFile(filename, source);
        assert.ok(uploaded);
        const target = join(dir, mode);
        await cloud.downloadFile(filename, target);
        assert.equal(await readFile(target, 'utf8'), 'encrypted fixture');
        if (mode === 'rotate')
          assert.deepEqual(deletes, [`stream-panel/${old}.parts/0000.part`, `stream-panel/${old}.manifest.json`]);
      } else await assert.rejects(cloud.uploadFile(filename, source));
    }
    const sparse = await open(source, 'w');
    await sparse.truncate(64 * 1024 * 1024 * 1024 + 1);
    await sparse.close();
    await assert.rejects(
      new CloudBackup(options, async () => Response.json({ public: false })).uploadFile(filename, source),
      /BACKUP_SIZE_LIMIT/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('chunk manifests reject traversal, invalid lengths and checksums without leaving a downloaded file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-manifest-')),
    service = join(dir, 'key');
  await writeFile(service, 'fixture');
  const zero = Buffer.alloc(CLOUD_PART_SIZE),
    tail = Buffer.alloc(17),
    hash = createHash('sha256');
  for (let n = 0; n < 3; n++) hash.update(zero);
  hash.update(tail);
  const baseline = {
    format: 'stream-panel-chunks-v1',
    filename,
    size: 3 * CLOUD_PART_SIZE + 17,
    sha256: hash.digest('hex'),
    parts: Array.from({ length: 4 }, (_, n) => ({
      name: `${filename}.parts/${String(n).padStart(4, '0')}.part`,
      size: n === 3 ? 17 : CLOUD_PART_SIZE,
      sha256: sha(n === 3 ? tail : zero),
    })),
  };
  try {
    for (const mode of [
      'format',
      'filename',
      'size',
      'large',
      'integer',
      'hash',
      'parts',
      'count',
      'path',
      'part-size',
      'part-hash',
      'short',
      'checksum',
      'total-checksum',
      'valid',
      'legacy-missing',
      'existing',
    ]) {
      const data = structuredClone(baseline);
      if (mode === 'format') data.format = 'other';
      if (mode === 'filename') data.filename = '../key';
      if (mode === 'size') data.size = 1;
      if (mode === 'large') data.size = 3 * 1024 * 1024 * 1024;
      if (mode === 'integer') data.size = NaN;
      if (mode === 'hash') data.sha256 = 'wrong';
      if (mode === 'parts') (data as any).parts = {};
      if (mode === 'count') data.parts.pop();
      if (mode === 'path') data.parts[0]!.name = '../key';
      if (mode === 'part-size') data.parts[0]!.size--;
      if (mode === 'part-hash') data.parts[0]!.sha256 = 'wrong';
      if (mode === 'total-checksum') data.sha256 = 'f'.repeat(64);
      const request: typeof fetch = async (input) => {
        const p = new URL(String(input)).pathname;
        if (p.includes('/bucket/')) return Response.json({ public: false });
        if (p.endsWith(filename))
          return mode === 'legacy-missing'
            ? Response.json({ statusCode: '404', error: 'not_found', message: 'Object not found' }, { status: 400 })
            : Response.json({}, { status: 404 });
        if (p.endsWith('.manifest.json')) return Response.json(data);
        if (mode === 'short') return new Response(new Uint8Array(0));
        if (mode === 'checksum') return new Response(new Uint8Array(Buffer.alloc(CLOUD_PART_SIZE, 1)));
        return new Response(new Uint8Array(p.endsWith('0003.part') ? tail : zero));
      };
      const cloud = new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: service }, request),
        destination = join(dir, mode);
      if (mode === 'valid' || mode === 'legacy-missing') {
        await cloud.downloadFile(filename, destination);
        assert.equal((await stat(destination)).size, baseline.size);
      } else if (mode === 'existing') {
        await writeFile(destination, 'keep');
        await assert.rejects(cloud.downloadFile(filename, destination), { code: 'EEXIST' });
        assert.equal(await readFile(destination, 'utf8'), 'keep');
      } else {
        await assert.rejects(cloud.downloadFile(filename, destination));
        await assert.rejects(stat(destination), /ENOENT/);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('only explicit missing-object errors allow a manifest fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-missing-')),
    service = join(dir, 'key');
  await writeFile(service, 'fixture');
  try {
    for (const [status, body, missing] of [
      [400, JSON.stringify({ code: 'NoSuchKey' }), true],
      [400, JSON.stringify({ code: 'not_found' }), true],
      [400, JSON.stringify({ error: 'not_found' }), true],
      [400, JSON.stringify({ error: 'AccessDenied', message: 'not_found' }), false],
      [403, JSON.stringify({ error: 'not_found' }), false],
      [400, 'invalid json', false],
      [400, ' '.repeat(16 * 1024) + JSON.stringify({ error: 'not_found' }), false],
    ] as const) {
      let manifestRequested = false;
      const request: typeof fetch = async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.includes('/bucket/')) return Response.json({ public: false });
        if (path.endsWith('.manifest.json')) {
          manifestRequested = true;
          return Response.json({});
        }
        return new Response(body, { status });
      };
      const destination = join(dir, 'download');
      await assert.rejects(
        new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: service }, request).downloadFile(
          filename,
          destination,
        ),
      );
      assert.equal(manifestRequested, missing);
      await assert.rejects(stat(destination), /ENOENT/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('cloud rotation paginates within its installation and rejects an unbounded listing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-pages-')),
    service = join(dir, 'key'),
    source = join(dir, 'source');
  await writeFile(service, 'fixture');
  await writeFile(source, 'encrypted fixture');
  const prefix = 'stream-panel/' + 'a'.repeat(32),
    other = 'stream-panel/' + 'b'.repeat(32),
    old = 'stream-panel-2000-01-01T00-00-00-000Z-12345678.spbk';
  try {
    assert.throws(
      () =>
        new CloudBackup({
          url: 'https://fixture.supabase.co',
          serviceKeyFile: service,
          prefix: 'stream-panel/../other',
        }),
      /INVALID_BACKUP_PREFIX/,
    );
    for (const unbounded of [false, true]) {
      const offsets: number[] = [],
        deletes: string[] = [];
      const request: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        assert.equal(init?.redirect, 'error');
        if (p.includes('/bucket/')) return Response.json({ public: false });
        if (p.includes('/object/list/')) {
          const query = JSON.parse(String(init?.body));
          assert.equal(query.prefix, prefix);
          offsets.push(query.offset);
          return Response.json(
            unbounded || query.offset === 0
              ? Array.from({ length: 1000 }, (_, i) => ({ name: `unrelated-${query.offset + i}` }))
              : [{ name: filename }, { name: old }, { name: other + '/' + old }],
          );
        }
        if (init?.method === 'DELETE') {
          deletes.push(...JSON.parse(String(init.body)).prefixes);
          return Response.json({});
        }
        if (p.includes('/object/authenticated/')) return new Response('encrypted fixture');
        assert.ok(p.includes(prefix));
        return Response.json({});
      };
      const cloud = new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: service, prefix }, request);
      if (unbounded) {
        await assert.rejects(cloud.uploadFile(filename, source), /BACKUP_LIST_LIMIT/);
        assert.equal(offsets.length, 100);
        assert.deepEqual(deletes, []);
      } else {
        await cloud.uploadFile(filename, source);
        assert.deepEqual(offsets, [0, 1000]);
        assert.deepEqual(deletes, [prefix + '/' + old]);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an explicit cloud allocation counts owned parts and reserves new upload space without deleting recovery points', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-budget-')),
    service = join(dir, 'key'),
    source = join(dir, 'source');
  await writeFile(service, 'fixture');
  await writeFile(source, 'small backup');
  try {
    for (const mode of ['over', 'missing', 'allowed', 'invalid']) {
      let writes = 0;
      const request: typeof fetch = async (input, init) => {
        const p = new URL(String(input)).pathname;
        if (p.includes('/bucket/')) return Response.json({ public: false });
        if (p.includes('/object/list/')) {
          const prefix = JSON.parse(String(init?.body)).prefix;
          return Response.json(
            prefix.endsWith('.parts')
              ? [{ name: '0000.part', metadata: { size: 90 } }]
              : [
                  { name: 'stream-panel-2099-01-01T00-00-00-000Z-12345678.spbk.parts' },
                  {
                    name: 'stream-panel-2099-01-01T00-00-00-000Z-12345678.spbk.manifest.json',
                    metadata: mode === 'missing' ? {} : { size: 10 },
                  },
                  ...(writes ? [{ name: filename, metadata: { size: 12 } }] : []),
                ],
          );
        }
        if (init?.method === 'POST') writes++;
        if (p.includes('/object/authenticated/')) return new Response('small backup');
        return Response.json({});
      };
      if (mode === 'invalid') {
        assert.throws(
          () =>
            new CloudBackup({ url: 'https://fixture.supabase.co', serviceKeyFile: service, budgetBytes: 0 }, request),
          /INVALID_BACKUP_BUDGET/,
        );
        continue;
      }
      const c = new CloudBackup(
        { url: 'https://fixture.supabase.co', serviceKeyFile: service, budgetBytes: mode === 'allowed' ? 1000 : 105 },
        request,
      );
      if (mode === 'allowed') {
        await c.uploadFile(filename, source);
        assert.equal(writes, 1);
      } else {
        await assert.rejects(
          c.uploadFile(filename, source),
          mode === 'missing' ? /BACKUP_STORAGE_USAGE_UNAVAILABLE/ : /BACKUP_CLOUD_BUDGET_EXCEEDED/,
        );
        assert.equal(writes, 0);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud budget preflight reclaims only already superseded points and preserves recovery on upload failure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-02-01T05:00:00Z') });
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-budget-recovery-')),
    service = join(dir, 'key'),
    source = join(dir, 'source');
  await writeFile(service, 'fixture');
  const key = Buffer.alloc(32),
    keyFile = join(dir, 'encryption-key');
  const archive = sealBackup(Buffer.from('small backup'), key);
  await writeFile(keyFile, key.toString('hex'));
  await writeFile(source, archive);
  const expired = 'stream-panel-2098-12-01T00-00-00-000Z-12345678.spbk',
    latest = 'stream-panel-2099-01-31T00-00-00-000Z-12345678.spbk',
    next = 'stream-panel-2099-02-01T00-00-00-000Z-12345678.spbk';
  try {
    for (const mode of [
      'recovered',
      'upload-failed',
      'verify-failed',
      'last-expired',
      'protected-budget',
      'historical-retry',
    ]) {
      const objects = new Map<string, Buffer>([
        [expired, archive],
        ...(mode === 'last-expired' ? [] : [[latest, archive] as [string, Buffer]]),
      ]);
      const deletes: string[] = [],
        writes: string[] = [];
      const request: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.includes('/bucket/')) return Response.json({ public: false });
        if (path.includes('/object/list/'))
          return Response.json([...objects].map(([name, data]) => ({ name, metadata: { size: data.length } })));
        if (init?.method === 'DELETE') {
          for (const key of JSON.parse(String(init.body)).prefixes) {
            const name = key.slice('stream-panel/'.length);
            deletes.push(name);
            objects.delete(name);
          }
          return Response.json({});
        }
        const name = path.slice(path.lastIndexOf('/') + 1);
        if (path.includes('/object/authenticated/'))
          return new Response(
            mode === 'verify-failed' && name === next ? 'corrupt' : new Uint8Array(objects.get(name)!),
          );
        assert.equal(init?.method, 'POST');
        writes.push(name);
        if (mode === 'upload-failed' || mode === 'historical-retry') return Response.json({}, { status: 503 });
        objects.set(name, Buffer.from(init.body as Uint8Array));
        return Response.json({});
      };
      const cloud = new CloudBackup(
        {
          url: 'https://fixture.supabase.co',
          serviceKeyFile: service,
          keyFile,
          budgetBytes:
            mode === 'last-expired' || mode === 'protected-budget' ? 2 * archive.length - 1 : 2 * archive.length,
        },
        request,
      );
      const target = mode === 'historical-retry' ? expired : next;
      if (mode === 'recovered') {
        await cloud.uploadFile(target, source);
        assert.deepEqual(deletes, [expired]);
        assert.deepEqual(writes, [next]);
        assert.ok(objects.has(latest));
        assert.ok(objects.has(next));
      } else {
        await assert.rejects(
          cloud.uploadFile(target, source),
          mode === 'verify-failed'
            ? /BACKUP_UPLOAD_VERIFY_FAILED/
            : mode === 'upload-failed' || mode === 'historical-retry'
              ? /BACKUP_UPLOAD_FAILED/
              : /BACKUP_CLOUD_BUDGET_EXCEEDED/,
        );
        assert.ok(objects.has(mode === 'last-expired' ? expired : latest));
        if (mode === 'last-expired' || mode === 'historical-retry') assert.deepEqual(deletes, []);
        else assert.deepEqual(deletes, mode === 'verify-failed' ? [expired, next] : [expired]);
        if (mode === 'historical-retry') assert.ok(objects.has(expired));
        if (mode === 'last-expired' || mode === 'protected-budget') assert.deepEqual(writes, []);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud allocation validates usage and reserves only missing immutable objects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-allocation-')),
    service = join(dir, 'key'),
    small = join(dir, 'small'),
    large = join(dir, 'large'),
    size = 3 * CLOUD_PART_SIZE + 1,
    manifest = filename + '.manifest.json',
    folder = filename + '.parts';
  await writeFile(service, 'fixture');
  await writeFile(small, 'small backup');
  const sparse = await open(large, 'w');
  await sparse.truncate(size);
  await sparse.close();
  const part = (index: number) => ({
    name: String(index).padStart(4, '0') + '.part',
    metadata: { size: index === 3 ? 1 : CLOUD_PART_SIZE },
  });
  const cases = [
    ...[null, '', '  ', undefined, '12x', -1, 1.5].map((value) => ({
      rows: [{ name: filename, metadata: { size: value } }],
      parts: [],
      source: small,
      budget: 100,
      error: /BACKUP_STORAGE_USAGE_UNAVAILABLE/,
      posts: 0,
    })),
    {
      rows: [{ name: filename, metadata: { size: 12 } }],
      parts: [],
      source: large,
      budget: size * 2,
      error: /BACKUP_UPLOAD_VERIFY_FAILED/,
      posts: 0,
    },
    {
      rows: [{ name: manifest, metadata: { size: 100 } }],
      parts: [],
      source: small,
      budget: 1000,
      error: /BACKUP_UPLOAD_VERIFY_FAILED/,
      posts: 0,
    },
    {
      rows: [{ name: filename, metadata: { size: 3 } }],
      parts: [],
      source: small,
      budget: 1000,
      error: /BACKUP_UPLOAD_VERIFY_FAILED/,
      posts: 0,
    },
    {
      rows: [{ name: folder }, { name: manifest, metadata: { size: 100 } }],
      parts: [part(0), part(1), part(2)],
      source: large,
      budget: 3 * CLOUD_PART_SIZE + 100,
      error: /BACKUP_CLOUD_BUDGET_EXCEEDED/,
      posts: 0,
    },
    {
      rows: [{ name: folder }],
      parts: [part(0), part(1)],
      source: large,
      budget: size + 1024 * 1024,
      error: /BACKUP_UPLOAD_FAILED/,
      posts: 1,
    },
    {
      rows: [{ name: folder }, { name: manifest, metadata: { size: 100 } }],
      parts: [part(0), part(1), part(2), part(3)],
      source: large,
      budget: size + 100,
      error: /BACKUP_UPLOAD_FAILED/,
      posts: 1,
    },
  ];
  try {
    for (const scenario of cases) {
      let posts = 0;
      const request: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.includes('/bucket/')) return Response.json({ public: false });
        if (path.includes('/object/list/')) {
          const prefix = JSON.parse(String(init?.body)).prefix;
          return Response.json(prefix.endsWith('.parts') ? scenario.parts : scenario.rows);
        }
        if (init?.method === 'POST') posts++;
        return Response.json({}, { status: 503 });
      };
      const cloud = new CloudBackup(
        { url: 'https://fixture.supabase.co', serviceKeyFile: service, budgetBytes: scenario.budget },
        request,
      );
      await assert.rejects(cloud.uploadFile(filename, scenario.source), scenario.error);
      assert.equal(posts, scenario.posts);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud allocation permits an exact immutable retry at the budget limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-cloud-exact-')),
    service = join(dir, 'key'),
    source = join(dir, 'source'),
    data = 'small backup';
  await writeFile(service, 'fixture');
  await writeFile(source, data);
  let posts = 0,
    reads = 0;
  const request: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.includes('/bucket/')) return Response.json({ public: false });
    if (path.includes('/object/list/'))
      return Response.json([{ name: filename, metadata: { size: String(data.length) } }]);
    if (path.includes('/object/authenticated/')) {
      reads++;
      return new Response(data);
    }
    assert.equal(init?.method, 'POST');
    posts++;
    return Response.json({}, { status: 409 });
  };
  try {
    const cloud = new CloudBackup(
      { url: 'https://fixture.supabase.co', serviceKeyFile: service, budgetBytes: data.length },
      request,
    );
    await cloud.uploadFile(filename, source);
    assert.equal(posts, 1);
    assert.equal(reads, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
