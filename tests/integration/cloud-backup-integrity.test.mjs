import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { CloudBackup, CLOUD_PART_SIZE } from '../../dist/apps/daemon/src/cloud-backup.js';
import { BackupService } from '../../dist/apps/daemon/src/backup.js';
import { sealBackup } from '../../dist/apps/daemon/src/backup-format.js';
import { sealBackupFile } from '../../dist/apps/daemon/src/backup-stream.js';
import { restoreBackupFile } from '../../dist/apps/daemon/src/backup-restore.js';

test('cloud retention requires a recoverable replacement', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-integrity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const installationId = 'a'.repeat(32);
  const options = {
    prefix: 'stream-panel/' + installationId,
    url: 'https://fixture.supabase.co',
    serviceKeyFile: join(dir, 'service'),
    keyFile: join(dir, 'key'),
  };
  await writeFile(options.serviceKeyFile, 'fixture');
  await writeFile(options.keyFile, key.toString('hex'));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sp_auth_sessions(id); CREATE TABLE marker(value); INSERT INTO marker VALUES (42)');
  const meta = Buffer.from('{"version":1,"profiles":{}}');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(meta.length);
  const payload = () => Buffer.concat([header, meta, db.serialize()]);
  const good = sealBackup(payload(), key);
  const small = join(dir, 'small'),
    large = join(dir, 'large');
  await writeFile(small, good);
  db.exec('CREATE TABLE padding AS SELECT randomblob(50331648) AS data');
  await sealBackupFile(
    (async function* () {
      yield payload();
    })(),
    large,
    key,
  );
  db.close();
  const old = 'stream-panel-2000-01-01T00-00-00-000Z-12345678.spbk';
  const candidate = old.replace('2000', '2001'),
    next = old.replace('2000', '2002');
  let objects = new Map(),
    fault = '';
  const posts = [];
  const request = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.includes('/bucket/')) return Response.json({ public: false });
    if (path.includes('/object/list/')) {
      if (fault === 'oversized-list') {
        fault = '';
        return new Response('[]', { headers: { 'Content-Length': '5000000' } });
      }
      const prefix = JSON.parse(init.body).prefix.slice(options.prefix.length + 1);
      const folder = prefix ? prefix + '/' : '';
      const names = new Set(
        [...objects.keys()].filter((k) => k.startsWith(folder)).map((k) => k.slice(folder.length).split('/')[0]),
      );
      return Response.json(
        [...names].map((name) => ({ name, metadata: { size: objects.get(folder + name)?.length } })),
      );
    }
    if (init.method === 'DELETE') {
      for (const k of JSON.parse(init.body).prefixes) objects.delete(k.slice(options.prefix.length + 1));
      return Response.json({});
    }
    const name = path.split('/' + options.prefix + '/')[1];
    if (init.method === 'POST') {
      posts.push(name);
      if (fault === 'oversized-error') {
        fault = '';
        return new Response('bad request', { status: 400, headers: { 'Content-Length': '17000' } });
      }
      if (fault === 'manifest-full' && name.endsWith('.json') && objects.has(old))
        return new Response(null, { status: 507 });
      if (fault === 'capacity' && objects.size >= 2) return new Response(null, { status: 507 });
      if (fault === 'busy') return new Response(null, { status: 503 });
      if (fault === 'server') return new Response(null, { status: 507 });
      if ((fault === 'part' && name.endsWith('0001.part')) || (fault === 'manifest' && name.endsWith('.json')))
        throw Error('interrupted');
      if (fault === 'corrupt-before-manifest' && name === next + '.manifest.json') {
        const part = next + '.parts/0000.part';
        const damaged = Buffer.from(objects.get(part));
        damaged[99] ^= 1;
        objects.set(part, damaged);
      }
      if (objects.has(name)) return new Response(null, { status: 409 });
      objects.set(name, Buffer.from(init.body));
      if ((fault === 'lost' || fault === 'manifest-full') && name.endsWith('.json')) throw Error('lost');
      return Response.json({});
    }
    if (fault === 'oversized-part' && name === first) {
      fault = '';
      return new Response('part', { headers: { 'Content-Length': String(CLOUD_PART_SIZE + 1) } });
    }
    if (fault === 'offline' && name.startsWith(candidate)) return new Response(null, { status: 503 });
    return objects.has(name) ? new Response(objects.get(name)) : new Response(null, { status: 404 });
  };
  const cloud = new CloudBackup(options, request);
  await cloud.uploadFile(candidate, large);
  const chunks = new Map(objects);
  const manifest = candidate + '.manifest.json';
  const first = candidate + '.parts/0000.part';
  assert.ok(chunks.has(first));
  const restore = async (name, label) => {
    const file = join(dir, label + '.spbk'),
      target = join(dir, label);
    await cloud.downloadFile(name, file);
    await restoreBackupFile(file, key, target);
    const restored = new Database(join(target, 'data.sqlite'), { readonly: true });
    try {
      assert.equal(restored.prepare('SELECT value FROM marker').pluck().get(), 42);
    } finally {
      restored.close();
    }
  };
  await t.test('corruption after part read-back preserves the last usable backup', async () => {
    objects = new Map([[old, good]]);
    fault = 'corrupt-before-manifest';
    try {
      await assert.rejects(cloud.uploadFile(next, large), /BACKUP_UPLOAD_VERIFY_FAILED/);
      await restore(old, 'after-part-read-back');
      await assert.rejects(cloud.downloadFile(next, join(dir, 'corrupted-fresh.spbk')), /BACKUP_UPLOAD_VERIFY_FAILED/);
    } finally {
      fault = '';
    }
  });
  await t.test('a damaged pending file does not block a restorable upload or get forgotten', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2000-01-02T05:00:00Z') });
    objects = new Map([[old, good]]);
    const damaged = Buffer.from(good);
    damaged[22] ^= 1;
    await mkdir(join(dir, 'backups'));
    const path = join(dir, 'backups', candidate);
    await writeFile(path, damaged);
    await writeFile(join(dir, 'backups', next), good);
    const ledger = join(dir, 'backup-state.json');
    await writeFile(
      ledger,
      JSON.stringify({ version: 1, installationId, uploaded: [], pending: [candidate, next], attempts: 0, retryAt: 0 }),
    );
    const service = new BackupService(dir, options, request);
    await service.retryPending();
    await service.stop();
    const state = JSON.parse(await readFile(ledger, 'utf8'));
    assert.deepEqual(state.pending, [candidate]);
    assert.deepEqual(state.uploaded, [next]);
    assert.equal(state.cloud.error, 'BACKUP_UPLOAD_VERIFY_FAILED');
    assert.equal(state.cloud.filename, candidate);
    assert.ok(state.retryAt > 0 && state.cloud.lastSuccessAt > 0);
    assert.ok(!objects.has(candidate));
    await restore(old, 'queue-fallback');
    await restore(next, 'queue-good');
    await writeFile(path, good);
    const restarted = new BackupService(dir, options, request);
    await restarted.retryPending(state.retryAt);
    await restarted.stop();
    assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')).pending, []);
    await restore(candidate, 'queue-repaired');
  });
  for (const mode of ['checksum', 'preflight', 'oversized-part']) {
    const preflight = mode === 'preflight';
    await t.test('conflicting part requires confirmed local damage before queue progress: ' + mode, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2000-01-02T05:00:00Z') });
      const root = await mkdtemp(join(dir, 'conflict-'));
      await mkdir(join(root, 'backups'));
      const path = join(root, 'backups', candidate);
      const ledger = join(root, 'backup-state.json');
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          installationId,
          uploaded: [],
          pending: [candidate, next],
          attempts: 0,
          retryAt: 0,
        }),
      );
      await writeFile(join(root, 'backups', next), good);
      const local = await readFile(large);
      const other = Buffer.from(chunks.get(first).subarray(0, preflight ? 100 : CLOUD_PART_SIZE));
      other[99] ^= 1;
      objects = new Map([
        [old, good],
        [first, other],
      ]);
      const service = new BackupService(root, { ...options, cloudBudgetBytes: 6 * CLOUD_PART_SIZE }, request);
      t.after(() => service.stop());
      for (const damaged of [false, true]) {
        if (damaged) {
          local[22] ^= 1;
          if (!preflight) objects.set(first, chunks.get(first));
        }
        const existing = objects.get(first);
        await writeFile(path, local);
        posts.length = 0;
        if (damaged && mode !== 'oversized-part') {
          fault = preflight ? 'oversized-list' : 'oversized-error';
          await service.retryPending(Date.now(), true);
          const failed = JSON.parse(await readFile(ledger, 'utf8'));
          assert.equal(failed.cloud.error, 'BACKUP_SIZE_LIMIT');
          assert.deepEqual(failed.pending, [candidate, next]);
          assert.deepEqual(posts, preflight ? [] : [first]);
          posts.length = 0;
          await restore(old, 'transport-fallback-' + mode);
        }
        if (mode === 'oversized-part') fault = mode;
        await service.retryPending(Date.now(), true);
        const state = JSON.parse(await readFile(ledger, 'utf8'));
        assert.equal(
          state.cloud.error,
          mode === 'oversized-part' && !damaged ? 'BACKUP_SIZE_LIMIT' : 'BACKUP_UPLOAD_VERIFY_FAILED',
        );
        assert.equal(objects.get(first), existing);
        await restore(old, 'conflict-fallback-' + mode + '-' + damaged);
        assert.deepEqual(state.pending, damaged ? [candidate] : [candidate, next]);
        assert.deepEqual(posts, [...(preflight ? [] : [first]), ...(damaged ? [next] : [])]);
      }
      await restore(next, 'conflict-next-' + mode);
    });
  }
  for (const mode of ['capacity', 'server', 'busy', 'damaged']) {
    await t.test('server quota with spare local budget: ' + mode, async () => {
      const replacement = Buffer.from(good);
      if (mode === 'damaged') replacement[22] ^= 1;
      objects = new Map([
        [old, good],
        [candidate, replacement],
      ]);
      options.budgetBytes = good.length * 10;
      fault = mode === 'damaged' ? 'capacity' : mode;
      posts.length = 0;
      if (mode === 'capacity') {
        await cloud.uploadFile(next, small);
        await restore(next, 'server-retry');
      } else {
        await assert.rejects(cloud.uploadFile(next, small), /BACKUP_UPLOAD_FAILED/);
        await restore(mode === 'server' ? candidate : old, 'fallback-' + mode);
      }
      assert.equal(posts.length, mode === 'capacity' || mode === 'server' ? 2 : 1);
      fault = '';
    });
  }
  await t.test('quota retry publishes only the manifest and survives a lost response', async () => {
    objects = new Map([
      [old, good],
      [candidate, good],
    ]);
    options.budgetBytes = 5 * CLOUD_PART_SIZE;
    posts.length = 0;
    fault = 'manifest-full';
    await assert.rejects(cloud.uploadFile(next, large), /lost/);
    fault = '';
    assert.equal(posts.filter((name) => name.endsWith('.json')).length, 2);
    assert.equal(posts.filter((name) => name.endsWith('.part')).length, chunks.size - 1);
    await restore(candidate, 'manifest-fallback');
    await restore(next, 'manifest-committed');
  });
  await t.test('a compressed SPBK2 mistaken for an oversized SPBK1 cannot displace a fallback', async () => {
    const source = new Database(':memory:');
    source.exec(
      'CREATE TABLE sp_auth_sessions(id); CREATE TABLE marker(value); INSERT INTO marker VALUES (42); CREATE TABLE padding AS SELECT zeroblob(67108864) AS data',
    );
    const path = join(dir, 'compressed');
    try {
      await sealBackupFile(
        (async function* () {
          yield header;
          yield meta;
          yield source.serialize();
        })(),
        path,
        key,
      );
    } finally {
      source.close();
    }
    const bytes = await readFile(path);
    assert.ok(bytes.length < CLOUD_PART_SIZE);
    objects = new Map([
      [old, good],
      [candidate, bytes],
    ]);
    await restore(candidate, 'compressed-valid');
    bytes[4] = '1'.charCodeAt(0);
    options.budgetBytes = bytes.length + good.length - 1;
    await assert.rejects(cloud.uploadFile(next, small), /BUDGET_EXCEEDED/);
    await restore(old, 'compressed-fallback');
    await assert.rejects(
      cloud.downloadFile(candidate, join(dir, 'invalid-format')),
      /BACKUP_SIZE_LIMIT|BACKUP_INVALID/,
    );
  });
  for (const mode of [
    'byte',
    'total',
    'single',
    'missing',
    'malformed',
    'offline',
    'local',
    'server',
    'part',
    'manifest',
    'lost',
    'rotation',
    'preflight',
    'keyless',
    'shadow',
    'direct-shadow',
  ]) {
    await t.test(mode, async () => {
      fault = mode;
      objects = new Map([[old, good]]);
      const interrupted = ['part', 'manifest', 'lost'].includes(mode);
      if (['byte', 'total', 'missing', 'malformed', 'offline', 'preflight'].includes(mode)) {
        for (const [name, data] of chunks) objects.set(name, data);
        if (mode === 'byte') {
          const damaged = Buffer.from(objects.get(first));
          damaged[99] ^= 1;
          objects.set(first, damaged);
        }
        if (mode === 'total')
          objects.set(
            manifest,
            Buffer.from(JSON.stringify({ ...JSON.parse(objects.get(manifest)), sha256: '0'.repeat(64) })),
          );
        if (mode === 'missing') objects.delete(first);
        if (mode === 'malformed') objects.set(manifest, Buffer.from('{'));
      }
      if (mode === 'single') {
        const damaged = Buffer.from(good);
        damaged[20] ^= 1;
        objects.set(candidate, damaged);
      }
      const used = [...objects.values()].reduce((n, b) => n + b.length, 0);
      options.budgetBytes = interrupted || mode === 'server' || mode === 'rotation' ? 5 * CLOUD_PART_SIZE : used - 1;
      if (mode === 'direct-shadow') {
        delete options.budgetBytes;
        objects.set(next + '.manifest.json', Buffer.from('{'));
        await assert.rejects(cloud.uploadFile(next, small), /BACKUP_UPLOAD_NOT_VERIFIED/);
        await restore(old, mode);
        const later = next.replace('2002', '2003');
        await cloud.uploadFile(later, small);
        assert.ok(!objects.has(next) && !objects.has(next + '.manifest.json'));
        return restore(later, 'later');
      }
      if (mode === 'shadow') {
        delete options.budgetBytes;
        objects.set(next, Buffer.from('shadow'));
        await assert.rejects(cloud.uploadFile(next, large), /BACKUP_UPLOAD_NOT_VERIFIED/);
        return restore(old, mode);
      }
      if (mode === 'keyless') {
        objects.set(candidate, good);
        options.budgetBytes = 2 * good.length;
        const legacy = new CloudBackup({ ...options, keyFile: undefined }, request);
        await assert.rejects(legacy.uploadFile(next, small), /BUDGET_EXCEEDED/);
        return restore(old, mode);
      }
      if (mode === 'preflight') {
        options.budgetBytes = used;
        fault = 'server';
        await assert.rejects(cloud.uploadFile(next, small), /UPLOAD_FAILED/);
        assert.ok(!objects.has(old));
        return restore(candidate, mode);
      }
      if (mode === 'rotation') {
        await cloud.uploadFile(next, small);
        assert.ok(!objects.has(old));
        return restore(next, mode);
      }
      await assert.rejects(
        cloud.uploadFile(next, interrupted ? large : small),
        interrupted ? /interrupted|lost/ : mode === 'server' ? /UPLOAD_FAILED/ : /BUDGET_EXCEEDED/,
      );
      fault = '';
      await restore(old, mode);
      if (mode === 'single') await assert.rejects(cloud.downloadFile(candidate, join(dir, 'damaged')));
      if (interrupted) {
        if (mode === 'part') assert.equal(objects.size, 1);
        if (mode === 'lost') await restore(next, 'published');
        await cloud.uploadFile(next, large);
        await restore(next, mode + '-retry');
      }
    });
  }
  await t.test('a new upload cannot displace a fallback in another daily window', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2000-01-02T05:00:00Z') });
    const sameDay = old.replace('T00', 'T01');
    const damaged = Buffer.from(good);
    damaged[22] ^= 1;
    objects = new Map([
      [old, good],
      [sameDay, damaged],
    ]);
    delete options.budgetBytes;
    await cloud.uploadFile(next, small);
    await restore(old, 'daily');
    objects.set(sameDay, good);
    await cloud.uploadFile(next, small);
    assert.ok(!objects.has(old));
    await restore(sameDay, 'daily-verified');
  });
});
