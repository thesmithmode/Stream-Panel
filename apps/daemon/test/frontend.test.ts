import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { gunzipSync } from 'node:zlib';
const callHttp = (url: string, options: RequestInit = {}) =>
  new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      { method: options.method ?? 'GET', headers: options.headers as Record<string, string> },
      async (res) => {
        const parts: Buffer[] = [];
        for await (const chunk of res) parts.push(Buffer.from(chunk));
        resolve(
          new Response(Buffer.concat(parts), {
            status: res.statusCode ?? 500,
            headers: res.headers as Record<string, string>,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFrontend } from '../src/frontend.js';
import { FrontendProcess } from '../src/frontend-process.js';
import { StreamStore } from '../../../packages/core/src/store.js';
const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)),
  );
const close = (server: ReturnType<typeof createServer>) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
test('frontend serves the SPA, rejects bad hosts and traversal, and preserves streamed API bodies, cookies and redirects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sp-front-'));
  const backend = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    res.writeHead(req.url?.startsWith('/oauth/') ? 302 : 201, {
      'content-type': 'application/json',
      'set-cookie': 'sp_session=opaque; HttpOnly',
      'location': '/',
    });
    res.end(
      JSON.stringify({
        body: Buffer.concat(parts).toString(),
        path: req.url,
        forwarded: req.headers['x-forwarded-for'],
        proto: req.headers['x-forwarded-proto'] ?? null,
      }),
    );
  });
  const backendPort = await listen(backend);
  let frontend: ReturnType<typeof createFrontend> | undefined;
  try {
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<title>Stream Panel</title>');
    await writeFile(join(root, 'assets', 'app.js'), 'window.fixture=true');
    frontend = createFrontend(root, backendPort, 'https://panel.test', { bindHost: '127.0.0.1', trustedProxies: [] });
    const port = await listen(frontend);
    const call = (path: string, options: RequestInit = {}) =>
      callHttp(`http://127.0.0.1:${port}${path}`, { ...options, headers: { host: 'panel.test', ...options.headers } });
    assert.match(await (await call('/')).text(), /Stream Panel/);
    assert.equal((await call('/nested-route')).status, 200);
    assert.equal(
      (await call('/assets/app.js', { method: 'HEAD' })).headers.get('content-type'),
      'text/javascript; charset=utf-8',
    );
    assert.equal((await call('/assets/missing.js')).status, 404);
    assert.equal((await call('/%2e%2e%2fprivate')).status, 403);
    assert.equal((await call('/%FF')).status, 400);
    assert.equal((await call('/', { headers: { host: 'evil.test' } })).status, 403);
    assert.equal((await call('/', { method: 'POST', body: 'x' })).status, 405);
    const reply = await call('/api/v1/test?x=1', {
      method: 'POST',
      body: 'x'.repeat(50000),
      headers: { 'x-forwarded-for': 'spoof', 'x-forwarded-proto': 'https' },
    });
    assert.equal(reply.status, 201);
    assert.match(reply.headers.get('set-cookie')!, /opaque/);
    const data = await reply.json();
    assert.equal(data.body.length, 50000);
    assert.equal(data.forwarded, '127.0.0.1');
    assert.equal(data.proto, null);
    assert.equal((await call('/oauth/youtube/callback', { redirect: 'manual' })).status, 302);
    await close(frontend);
    frontend = createFrontend(root, backendPort, 'https://panel.test', {
      bindHost: '127.0.0.1',
      trustedProxies: ['127.0.0.1'],
    });
    const trustedPort = await listen(frontend);
    const trusted = await callHttp(`http://127.0.0.1:${trustedPort}/healthz`, {
      headers: { host: 'panel.test', 'x-forwarded-for': '1.2.3.4', 'x-forwarded-proto': 'https' },
    });
    assert.equal((await trusted.json()).forwarded, '1.2.3.4, 127.0.0.1');
    await close(backend);
    assert.equal(
      (await callHttp(`http://127.0.0.1:${trustedPort}/api/test`, { headers: { host: 'panel.test' } })).status,
      503,
    );
    await rm(join(root, 'index.html'));
    assert.equal((await callHttp(`http://127.0.0.1:${trustedPort}/`, { headers: { host: 'panel.test' } })).status, 503);
  } finally {
    if (frontend) await close(frontend);
    if (backend.listening) await close(backend);
    await rm(root, { recursive: true, force: true });
  }
});

test('killing the frontend restarts only its process and keeps the stream writable', { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sp-front-restart-')),
    s = new StreamStore(join(root, 'data.sqlite'));
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const frontend = new FrontendProcess(root, port + 1, port, `http://127.0.0.1:${port}`, {
    bindHost: '127.0.0.1',
    trustedProxies: [],
  });
  try {
    await writeFile(join(root, 'index.html'), 'stream');
    const id = s.observePlatformStream('twitch', 'owner', 'stream', 0, 0, null, '')!;
    await frontend.start();
    const previous = frontend.pid!;
    process.kill(previous, 'SIGKILL');
    s.streamSample(id, 60000, 'game', 'Game', 'After UI crash', 5);
    const deadline = Date.now() + 5000;
    while (!frontend.pid || frontend.pid === previous) {
      assert.ok(Date.now() < deadline);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(s.sessions()[0]!.id, id);
    assert.equal(s.sessions()[0]!.ended_at_ms, null);
    await frontend.stop();
    assert.equal(frontend.pid, undefined);
    await frontend.start();
  } finally {
    await frontend.stop();
    s.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an occupied frontend port fails safely without leaving a retry process', { timeout: 10000 }, async () => {
  const server = createServer(),
    port = await listen(server),
    front = new FrontendProcess('/tmp', port + 1, port, 'https://panel.test', {
      bindHost: '127.0.0.1',
      trustedProxies: [],
    });
  try {
    await assert.rejects(front.start(), /FRONTEND_START_FAILED/);
  } finally {
    await front.stop();
    await close(server);
  }
});

test(
  'failure to spawn the frontend does not strand shutdown awaiting a nonexistent process',
  { timeout: 3_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'sp-front-no-executable-'));
    const front = new FrontendProcess(root, 12346, 12345, 'http://127.0.0.1:12345', {
      bindHost: '127.0.0.1',
      trustedProxies: [],
    });
    const executable = process.execPath;
    try {
      // fork emits error/close, but no exit when the OS cannot start an executable.
      process.execPath = join(root, 'missing-node');
      await assert.rejects(front.start(), /FRONTEND_START_FAILED/);
    } finally {
      process.execPath = executable;
      await front.stop();
      await rm(root, { recursive: true, force: true });
    }
    assert.equal(front.pid, undefined);
  },
);

test('delivery compresses JSON and immutable assets without caching private data or altering streams', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sp-delivery-')),
    body = JSON.stringify({ messages: Array(200).fill('Тестовое сообщение') }),
    blob = Buffer.from('private-backup');
  const backend = createServer((_req, res) => {
    if (_req.url === '/api/backup') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(blob);
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'set-cookie': 'private=value; HttpOnly',
      'etag': '"private"',
    });
    res.end(body);
  });
  const backendPort = await listen(backend);
  let front: ReturnType<typeof createFrontend> | undefined;
  try {
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<title>panel</title>');
    await writeFile(join(root, 'assets', 'index-12345678.js'), body);
    await writeFile(join(root, 'assets', 'index-12345678.js.map'), 'private sources');
    await writeFile(join(root, 'assets', 'small.js'), 'ok');
    front = createFrontend(root, backendPort, 'https://panel.test', { bindHost: '127.0.0.1', trustedProxies: [] });
    const port = await listen(front);
    const call = (path: string, encoding?: string, method = 'GET') =>
      callHttp(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { host: 'panel.test', ...(encoding ? { 'accept-encoding': encoding } : {}) },
      });
    const zipped = await call('/api/report', 'br, gzip');
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.equal(zipped.headers.get('cache-control'), 'no-store');
    assert.match(zipped.headers.get('set-cookie')!, /private=value/);
    assert.equal(zipped.headers.get('content-length'), null);
    assert.equal(zipped.headers.get('etag'), null);
    assert.match(zipped.headers.get('vary')!, /Accept-Encoding/);
    const encoded = Buffer.from(await zipped.arrayBuffer());
    assert.ok(encoded.length < Buffer.byteLength(body) / 10);
    assert.equal(gunzipSync(encoded).toString(), body);
    for (const encoding of [undefined, 'gzip;q=0, *;q=1', 'br', 'gzip;q=invalid']) {
      const plain = await call('/api/report', encoding);
      assert.equal(plain.headers.get('content-encoding'), null);
      assert.equal(await plain.text(), body);
    }
    assert.equal(gunzipSync(Buffer.from(await (await call('/api/report', '*;q=0.5')).arrayBuffer())).toString(), body);
    const backup = await call('/api/backup', 'gzip');
    assert.equal(backup.headers.get('content-encoding'), null);
    assert.deepEqual(Buffer.from(await backup.arrayBuffer()), blob);
    const asset = await call('/assets/index-12345678.js', 'gzip');
    assert.match(asset.headers.get('cache-control')!, /max-age=31536000, immutable/);
    assert.equal(gunzipSync(Buffer.from(await asset.arrayBuffer())).toString(), body);
    const head = await call('/assets/index-12345678.js', 'gzip', 'HEAD');
    assert.equal(head.headers.get('content-encoding'), 'gzip');
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await call('/assets/small.js', 'gzip')).headers.get('content-encoding'), null);
    assert.equal((await call('/')).headers.get('cache-control'), 'no-store');
    assert.equal((await call('/assets/index-12345678.js.map')).status, 404);
    assert.equal((await call('/assets/index-12345678.js.map?x=1')).status, 404);
  } finally {
    if (front) await close(front);
    await close(backend);
    await rm(root, { recursive: true, force: true });
  }
});

test('frontend serves the built standalone app manifest and install icons', async () => {
  const frontend = createFrontend('apps/web/dist', 0, 'https://panel.test', {
    bindHost: '127.0.0.1',
    trustedProxies: [],
  });
  const port = await listen(frontend);
  const get = (path: string) => callHttp(`http://127.0.0.1:${port}${path}`, { headers: { host: 'panel.test' } });
  try {
    assert.match(await (await get('/')).text(), /rel="manifest" href="\/manifest.webmanifest"/);
    const response = await get('/manifest.webmanifest');
    assert.match(response.headers.get('content-type') ?? '', /^application\/manifest\+json/);
    const manifest = await response.json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    for (const size of [192, 512]) {
      const icon = manifest.icons.find((entry: { sizes: string }) => entry.sizes === `${size}x${size}`);
      assert.ok(icon);
      const image = await get(icon.src);
      assert.equal(image.headers.get('content-type'), 'image/png');
      const bytes = Buffer.from(await image.arrayBuffer());
      assert.equal(bytes.readUInt32BE(16), size);
      assert.equal(bytes.readUInt32BE(20), size);
    }
  } finally {
    await close(frontend);
  }
});
