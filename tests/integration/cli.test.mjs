import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
test(
  'production serves UI through a separate process and closes both processes cleanly',
  { timeout: 20000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-split-cli-')),
      port = await freePort();
    let collectorPort = await freePort();
    while (collectorPort === port) collectorPort = await freePort();
    let c;
    try {
      c = start(dir, port, { NODE_ENV: 'production', STREAM_PANEL_COLLECTOR_PORT: String(collectorPort) });
      await c.ready();
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /Stream Panel/);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/events`)).status, 401);
      assert.equal(
        (await fetch(`http://127.0.0.1:${collectorPort}/`)).status,
        403,
        'collector rejects the internal Host header',
      );
      c.child.kill('SIGTERM');
      assert.equal((await c.exit).code, 0);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
    } finally {
      if (c) {
        c.child.kill();
        await c.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
function start(dir, port, extra = {}, args = []) {
  const child = spawn(process.execPath, [...args, 'dist/apps/daemon/src/index.js'], {
    env: {
      ...process.env,
      STREAM_PANEL_DATA_DIR: dir,
      STREAM_PANEL_PORT: String(port),
      STREAM_PANEL_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (b) => (stdout += b));
  child.stderr.on('data', (b) => (stderr += b));
  const exit = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal, stdout, stderr })));
  const ready = async () => {
    const deadline = Date.now() + 15000;
    while (!stdout.includes('server listening')) {
      if (child.exitCode !== null) throw new Error(stderr);
      if (Date.now() > deadline) throw new Error('START_TIMEOUT');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const diagnostics = async (pattern) => {
    const deadline = Date.now() + 7000;
    while (!pattern.test(stderr)) {
      assert.equal(child.exitCode, null, 'server exited before diagnostics');
      assert.ok(Date.now() < deadline, 'background diagnostic did not arrive');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { child, exit, ready, diagnostics };
}
test(
  'server entrypoint serves health, rejects a second listener, shuts down and reopens one SQLite',
  { timeout: 30000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-server-cli-'));
    const port = await freePort();
    const children = [];
    try {
      const a = start(dir, port);
      children.push(a);
      await a.ready();
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/events`)).status, 401);
      const duplicate = start(dir, port);
      children.push(duplicate);
      assert.equal((await duplicate.exit).code, 1);
      a.child.kill('SIGTERM');
      assert.equal((await a.exit).code, 0);
      const b = start(dir, port);
      children.push(b);
      await b.ready();
      b.child.kill('SIGINT');
      assert.equal((await b.exit).code, 0);
    } finally {
      for (const c of children) c.child.kill();
      await Promise.all(children.map((c) => c.exit));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
test(
  'server entrypoint fails before exposing data when origin, directory or port is invalid',
  { timeout: 10000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-server-invalid-'));
    try {
      for (const [env, expected] of [
        [{ STREAM_PANEL_PUBLIC_ORIGIN: '' }, 'PUBLIC_ORIGIN_REQUIRED'],
        [{ STREAM_PANEL_DATA_DIR: '' }, 'DATA_DIR_REQUIRED'],
        [{ STREAM_PANEL_PORT: '80' }, 'INVALID_PORT'],
        [{ STREAM_PANEL_PUBLIC_ORIGIN: 'http://public.example.test' }, 'INVALID_PUBLIC_ORIGIN'],
      ]) {
        const c = start(dir, 47831, env);
        const r = await c.exit;
        assert.equal(r.code, 1);
        assert.match(r.stderr, new RegExp(expected));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'deployment maintenance delays startup backup until promotion; remote configuration errors stay private and do not kill the server',
  { timeout: 15000 },
  async () => {
    const { writeFile, unlink, readdir } = await import('node:fs/promises');
    const { randomBytes } = await import('node:crypto');
    const dir = await mkdtemp(join(tmpdir(), 'sp-server-maintenance-')),
      port = await freePort();
    let c;
    try {
      await writeFile(join(dir, 'deploying'), '');
      await writeFile(join(dir, 'initializing'), '');
      await writeFile(join(dir, 'key'), randomBytes(32).toString('hex'));
      await writeFile(join(dir, 'service'), 'fixture');
      c = start(dir, port, {
        STREAM_PANEL_BACKUP_KEY_FILE: join(dir, 'key'),
        STREAM_PANEL_SUPABASE_URL: 'http://invalid.example.test',
        STREAM_PANEL_SUPABASE_KEY_FILE: join(dir, 'service'),
      });
      await c.ready();
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/events`)).status, 503);
      assert.equal((await readdir(dir)).includes('backups'), false);
      await unlink(join(dir, 'deploying'));
      await new Promise((r) => setTimeout(r, 2300));
      assert.equal(
        (await readdir(dir)).includes('backups'),
        false,
        'independent initialization marker still holds collectors and backup',
      );
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/events`)).status, 503);
      await unlink(join(dir, 'initializing'));
      const deadline = Date.now() + 7000;
      while (!(await readdir(dir)).includes('backups')) {
        assert.ok(Date.now() < deadline, 'startup backup must run after maintenance');
        await new Promise((r) => setTimeout(r, 20));
      }
      const snapshotDeadline = Date.now() + 3000;
      while (!(await readdir(join(dir, 'backups'))).some((x) => x.endsWith('.spbk'))) {
        assert.ok(Date.now() < snapshotDeadline, 'local encrypted backup remains available on remote error');
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      c.child.kill('SIGTERM');
      const exit = await c.exit;
      assert.equal(exit.code, 0);
      assert.match(exit.stderr, /Cloud backup failed; local copy saved; see protected status/);
      assert.doesNotMatch(exit.stderr, /invalid.example.test|fixture/);
    } finally {
      if (c) {
        c.child.kill();
        await c.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'server starts both existing profile collectors and retains password accounts after clean shutdown',
  { timeout: 15000 },
  async () => {
    const { AccountStore } = await import('../../dist/apps/daemon/src/auth.js');
    const { default: Database } = await import('better-sqlite3');
    const dir = await mkdtemp(join(tmpdir(), 'sp-server-profiles-')),
      port = await freePort();
    let c;
    try {
      const accounts = new AccountStore(join(dir, 'data.sqlite'));
      try {
        for (const profile of ['ruslan', 'gulnaz'])
          await accounts.createUser(profile, profile, profile, 'profile-fixture-password');
      } finally {
        accounts.close();
      }
      const heartbeatClock = `
        const interval = globalThis.setInterval;
        globalThis.setInterval = (callback, delay, ...args) =>
          interval(callback, delay === 30_000 ? 100 : delay, ...args);
      `;
      c = start(dir, port, {}, ['--import', `data:text/javascript,${encodeURIComponent(heartbeatClock)}`]);
      await c.ready();
      const db = new Database(join(dir, 'data.sqlite'), { readonly: true });
      try {
        const readHeartbeats = () =>
          ['ruslan', 'gulnaz'].map(
            (profile) =>
              db.prepare(`SELECT last_seen_ms FROM p_${profile}_collector_state WHERE running=1`).get()?.last_seen_ms,
          );
        const started = Date.now();
        const deadline = started + 5000;
        while (!readHeartbeats().every((time) => time > started)) {
          assert.ok(Date.now() < deadline, 'both collector heartbeats must advance');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        db.close();
      }
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      c.child.kill('SIGTERM');
      assert.equal((await c.exit).code, 0);
      const reopened = new AccountStore(join(dir, 'data.sqlite'));
      try {
        assert.equal(reopened.users().length, 2);
      } finally {
        reopened.close();
      }
    } finally {
      if (c) {
        c.child.kill();
        await c.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'startup backup failure with no remote settings remains private and leaves health available',
  { timeout: 10000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sp-server-backup-failure-')),
      port = await freePort();
    let c;
    try {
      c = start(dir, port, { STREAM_PANEL_BACKUP_KEY_FILE: join(dir, 'missing-private-key') });
      await c.ready();
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      await c.diagnostics(/Backup failed; see protected status/);
      c.child.kill('SIGTERM');
      const result = await c.exit;
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Backup failed; see protected status/);
      assert.doesNotMatch(result.stderr, /missing-private-key/);
    } finally {
      if (c) {
        c.child.kill();
        await c.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('an unreadable maintenance state fails closed instead of starting collectors', { timeout: 10000 }, async () => {
  const { symlink } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'sp-server-maintenance-error-')),
    port = await freePort();
  let c;
  try {
    await symlink('deploying', join(dir, 'deploying'));
    c = start(dir, port);
    await c.ready();
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    c.child.kill('SIGTERM');
    const result = await c.exit;
    assert.equal(result.code, 0);
    assert.match(result.stderr, /Maintenance state unavailable; collectors remain stopped/);
  } finally {
    if (c) {
      c.child.kill();
      await c.exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'local preview imports legacy credentials/history, requires setup password and persists login across upgrades',
  { timeout: 30000 },
  async () => {
    const { mkdir, writeFile, readFile } = await import('node:fs/promises');
    const { StreamStore } = await import('../../dist/packages/core/src/store.js');
    const root = await mkdtemp(join(tmpdir(), 'sp-local-cli-')),
      legacy = join(root, '.local/share/stream-panel'),
      dir = join(root, '.local/share/stream-panel-local'),
      port = await freePort();
    await mkdir(legacy, { recursive: true });
    const store = new StreamStore(join(legacy, 'data.sqlite'));
    store.startSession('owner', 'old-stream', Date.now() - 60000, 'platform', Date.now() - 60000);
    store.close();
    await writeFile(
      join(legacy, 'secrets.json'),
      JSON.stringify({ version: 1, twitchClientId: 'old-client', daClientId: 'old-da', daClientSecret: 'fixture' }),
    );
    const run = (password, browser = '1') => {
      const c = spawn(process.execPath, ['dist/apps/daemon/src/local.js'], {
        env: {
          ...process.env,
          HOME: root,
          XDG_DATA_HOME: undefined,
          STREAM_PANEL_DATA_DIR: browser === '0' ? dir : undefined,
          STREAM_PANEL_LEGACY_DIR: browser === '0' ? legacy : undefined,
          STREAM_PANEL_PORT: String(port),
          STREAM_PANEL_INITIAL_PASSWORD: password ?? '',
          STREAM_PANEL_NO_BROWSER: browser,
          ...(browser === '0' ? { PATH: join(root, 'missing-bin') } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '',
        err = '';
      c.stdout.on('data', (b) => (out += b));
      c.stderr.on('data', (b) => (err += b));
      const exit = new Promise((r) => c.on('exit', (code) => r({ code, out, err })));
      return {
        c,
        exit,
        browserError: async () => {
          const deadline = Date.now() + 5000;
          while (!err.includes('Откройте адрес панели')) {
            assert.ok(Date.now() < deadline, 'missing desktop opener must show manual browser fallback');
            await new Promise((r) => setTimeout(r, 10));
          }
        },
        ready: async () => {
          const deadline = Date.now() + 15000;
          while (!out.includes('server listening')) {
            if (c.exitCode !== null) throw Error(err);
            if (Date.now() > deadline) throw Error('TIMEOUT');
            await new Promise((r) => setTimeout(r, 10));
          }
        },
      };
    };
    const children = [];
    try {
      const bad = run();
      children.push(bad);
      assert.match((await bad.exit).err, /LOCAL_PASSWORD_REQUIRED/);
      const a = run('local-password-for-browser');
      children.push(a);
      await a.ready();
      const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
        method: 'POST',
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ruslan', password: 'local-password-for-browser' }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const status = await (
        await fetch(`http://127.0.0.1:${port}/api/v1/status`, { headers: { Cookie: cookie } })
      ).json();
      assert.equal(status.config.twitchClientId, 'old-client');
      assert.equal(status.config.daClientId, 'old-da');
      assert.equal(
        (await (await fetch(`http://127.0.0.1:${port}/api/v1/sessions`, { headers: { Cookie: cookie } })).json())
          .length,
        1,
      );
      assert.ok((await readFile(join(dir, 'legacy-backup/data.sqlite'))).length > 0);
      a.c.kill('SIGTERM');
      assert.equal((await a.exit).code, 0);
      const b = run(undefined, '0');
      children.push(b);
      await b.ready();
      await b.browserError();
      b.c.kill('SIGTERM');
      assert.equal((await b.exit).code, 0);
    } finally {
      for (const c of children) c.c.kill();
      await Promise.all(children.map((c) => c.exit));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'full restore streams through production frontend, restarts safely and activates both profiles before SQLite reopens',
  { timeout: 30000 },
  async () => {
    const { writeFile, readFile } = await import('node:fs/promises');
    const { createHostedApplication } = await import('../../dist/apps/daemon/src/hosted.js');
    const dir = await mkdtemp(join(tmpdir(), 'sp-cli-restore-')),
      port = await freePort(),
      collectorPort = await freePort(),
      origin = `http://127.0.0.1:${port}`,
      key = join(dir, 'key'),
      children = [];
    await writeFile(key, 'c'.repeat(64));
    try {
      const h = await createHostedApplication(dir, origin, false, { keyFile: key }, undefined, false);
      let blob;
      try {
        for (const profile of ['ruslan', 'gulnaz']) {
          await h.accounts.createUser(profile, profile, profile, 'restore-entrypoint-password');
          h.runtimes.get(profile).configuration.value.daClientId = profile + '-saved-id';
          await h.runtimes.get(profile).configuration.save();
        }
        blob = await h.backup.file((await h.backup.run()).filename);
      } finally {
        await h.app.close();
      }
      const env = {
        NODE_ENV: 'production',
        STREAM_PANEL_COLLECTOR_PORT: String(collectorPort),
        STREAM_PANEL_BACKUP_KEY_FILE: key,
      };
      const first = start(dir, port, env);
      children.push(first);
      await first.ready();
      const login = async () => {
        const response = await fetch(origin + '/api/v1/auth/login', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'ruslan', password: 'restore-entrypoint-password' }),
        });
        assert.equal(response.status, 200);
        return {
          Origin: origin,
          Cookie: response.headers.get('set-cookie').split(';')[0],
          'X-CSRF-Token': (await response.json()).csrf,
        };
      };
      const headers = await login();
      const response = await fetch(origin + '/api/v1/backups/restore', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      assert.equal(response.status, 202, await response.text());
      assert.equal((await first.exit).code, 75);
      const reservation = net.createServer();
      await new Promise((resolve) => reservation.listen(collectorPort, '127.0.0.1', resolve));
      const conflict = start(dir, port, env);
      children.push(conflict);
      assert.equal((await conflict.exit).code, 1);
      assert.ok(await readFile(join(dir, 'restore-pending', 'data.sqlite')));
      await new Promise((resolve) => reservation.close(resolve));
      const next = start(dir, port, env);
      children.push(next);
      await next.ready();
      assert.equal((await fetch(origin + '/api/v1/auth/me', { headers })).status, 401);
      const restoredHeaders = await login();
      for (const profile of ['ruslan', 'gulnaz']) {
        const r = await fetch(origin + '/api/v1/integrations/credentials', {
          method: 'POST',
          headers: { ...restoredHeaders, 'Content-Type': 'application/json', 'X-Stream-Panel-Profile': profile },
          body: '{}',
        });
        assert.equal((await r.json()).donationalerts.clientId, profile + '-saved-id');
      }
      next.child.kill('SIGTERM');
      assert.equal((await next.exit).code, 0);
    } finally {
      for (const child of children) child.child.kill();
      await Promise.all(children.map((child) => child.exit));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('startup warms both profiles without changing recorded facts', { timeout: 20000 }, async () => {
  const { StreamStore } = await import('../../dist/packages/core/src/store.js'),
    { AccountStore } = await import('../../dist/apps/daemon/src/auth.js'),
    { default: Database } = await import('better-sqlite3');
  const dir = await mkdtemp(join(tmpdir(), 'sp-analytics-startup-')),
    path = join(dir, 'data.sqlite'),
    port = await freePort(),
    at = Date.now() - 3600000;
  let c;
  try {
    const accounts = new AccountStore(path);
    try {
      for (const profile of ['ruslan', 'gulnaz'])
        await accounts.createUser(profile, profile, profile, 'fixture-startup-password');
    } finally {
      accounts.close();
    }
    for (const profile of ['ruslan', 'gulnaz']) {
      const s = new StreamStore(path, profile),
        id = s.startSession('owner', 'closed', at, 'platform', at);
      s.endSession(id, at + 60000);
      s.close();
    }
    c = start(dir, port);
    await c.ready();
    const db = new Database(path, { readonly: true });
    try {
      const deadline = Date.now() + 7000;
      while (
        ['ruslan', 'gulnaz'].some((p) => db.prepare(`SELECT count(*) n FROM p_${p}_analytics_stream_cache`).get().n < 2)
      ) {
        assert.ok(Date.now() < deadline, 'both profiles must warm without a viewer lease');
        await new Promise((r) => setTimeout(r, 20));
      }
      for (const p of ['ruslan', 'gulnaz'])
        assert.equal(db.prepare(`SELECT count(*) n FROM p_${p}_analytics_stream_cache`).get().n, 2);
      for (const p of ['ruslan', 'gulnaz'])
        assert.equal(db.prepare(`SELECT count(*) n FROM p_${p}_sessions`).get().n, 1);
    } finally {
      db.close();
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    c.child.kill('SIGTERM');
    assert.equal((await c.exit).code, 0);
  } finally {
    if (c) {
      c.child.kill();
      await c.exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'a missing expendable stream cache repairs itself without blocking server readiness or factual collection',
  { timeout: 15000 },
  async () => {
    const { StreamStore } = await import('../../dist/packages/core/src/store.js'),
      { default: Database } = await import('better-sqlite3');
    const dir = await mkdtemp(join(tmpdir(), 'sp-warm-isolation-')),
      path = join(dir, 'data.sqlite'),
      port = await freePort();
    let c;
    try {
      const at = Date.now() - 3600000,
        s = new StreamStore(path, 'gulnaz'),
        id = s.startSession('owner', 'closed', at, 'platform', at);
      s.endSession(id, at + 60000);
      s.close();
      const damaged = new Database(path);
      damaged.exec('DROP TABLE p_gulnaz_analytics_stream_cache');
      damaged.close();
      c = start(dir, port);
      await c.ready();
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      c.child.kill('SIGTERM');
      const result = await c.exit;
      assert.equal(result.code, 0);
      assert.doesNotMatch(result.stderr, /Historical analytics preparation failed/);
    } finally {
      if (c) {
        c.child.kill();
        await c.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('shutdown deadline also covers a stalled collector start after promotion', { timeout: 25000 }, async () => {
  const { writeFile, unlink } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'sp-promoting-'));
  const port = await freePort();
  let server;
  try {
    const marker = join(dir, 'deploying');
    await writeFile(marker, '');
    const preload = `
      import {isMainThread} from 'node:worker_threads';
      if (isMainThread) {
        const { StoreClient } = await import(${JSON.stringify(new URL('../../dist/apps/daemon/src/db.js', import.meta.url).href)});
        const call = StoreClient.prototype.call;
        StoreClient.prototype.call = function(...args) {
          if (args[0]==='collectionLifecycle' && args[1]==='start'){
            console.error('fixture: collector start pending');
            return new Promise(()=>{});
          }
          return call.apply(this,args);
        };
        // Shorten the existing ten-second exit deadline for this child only.
        const schedule = globalThis.setTimeout;
        globalThis.setTimeout = (fn, delay, ...args) =>
          schedule(fn, delay === 10000 ? 200 : delay, ...args);
      }
    `;
    server = start(dir, port, {}, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
    await server.ready();
    await unlink(marker);
    await server.diagnostics(/fixture: collector start pending/);
    server.child.kill('SIGTERM');
    const watchdog = setTimeout(() => server.child.kill('SIGKILL'), 3000);
    const result = await server.exit;
    clearTimeout(watchdog);
    assert.equal(result.signal, null, 'service must exit before the supervisor kills it');
    assert.equal(result.code, 1, 'incomplete shutdown must be reported');
  } finally {
    if (server) {
      server.child.kill('SIGKILL');
      await server.exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'interrupted restore without a pending snapshot clears its marker and releases the reserved socket',
  { timeout: 20000 },
  async () => {
    const { writeFile, access } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'sp-interrupted-restore-'));
    const port = await freePort();
    let server;
    try {
      const marker = join(dir, 'restoring');
      await writeFile(marker, 'pending');
      server = start(dir, port);
      await server.ready();
      await assert.rejects(access(marker), { code: 'ENOENT' });
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      server.child.kill('SIGTERM');
      assert.equal((await server.exit).code, 0);
    } finally {
      if (server) {
        server.child.kill('SIGKILL');
        await server.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'one failed lifecycle write is retried and both profiles run without restarting the web server',
  { timeout: 30000 },
  async () => {
    const { default: Database } = await import('better-sqlite3');
    const dir = await mkdtemp(join(tmpdir(), 'sp-start-retry-'));
    const port = await freePort();
    let server;
    try {
      const preload = `
      import {isMainThread} from 'node:worker_threads';
      if(isMainThread){
        const { StoreClient } = await import(${JSON.stringify(new URL('../../dist/apps/daemon/src/db.js', import.meta.url).href)});
        const call=StoreClient.prototype.call;
        StoreClient.prototype.call=function(...args){
          if(args[0]==='collectionLifecycle' && args[1]==='start'){
            StoreClient.prototype.call=call;
            return Promise.reject(new Error('fixture: temporary storage error'));
          }
          return call.apply(this,args);
        };
      }
    `;
      server = start(dir, port, {}, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
      await server.ready();
      await server.diagnostics(/Collector startup failed; will retry/);
      const url = `http://127.0.0.1:${port}/healthz`;
      assert.equal((await fetch(url)).status, 200);
      const db = new Database(join(dir, 'data.sqlite'), { readonly: true });
      try {
        const deadline = Date.now() + 10000;
        const running = ['ruslan', 'gulnaz'].map((profile) =>
          db.prepare(`SELECT running FROM p_${profile}_collector_state`),
        );
        while (!running.every((stmt) => stmt.get()?.running === 1)) {
          assert.ok(Date.now() < deadline, 'retry failed to restore both profiles');
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      } finally {
        db.close();
      }
      assert.equal((await fetch(url)).status, 200);
      server.child.kill('SIGTERM');
      assert.equal((await server.exit).code, 0);
    } finally {
      if (server) {
        server.child.kill('SIGKILL');
        await server.exit;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('shutdown deadline covers a stalled initial collector start', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sp-initial-stall-'));
  let server;
  try {
    const preload = `
      import {isMainThread} from 'node:worker_threads';
      if (isMainThread) {
        const { StoreClient } = await import(${JSON.stringify(new URL('../../dist/apps/daemon/src/db.js', import.meta.url).href)});
        const call = StoreClient.prototype.call;
        StoreClient.prototype.call = function(...args) {
          if (args[0]==='collectionLifecycle' && args[1]==='start') {
            console.error('fixture: initial collector start pending');
            return new Promise(()=>{});
          }
          return call.apply(this,args);
        };
        const schedule = globalThis.setTimeout;
        globalThis.setTimeout = (fn, delay, ...args) =>
          schedule(fn, delay === 10000 ? 200 : delay, ...args);
      }
    `;
    server = start(dir, await freePort(), {}, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
    await server.diagnostics(/fixture: initial collector start pending/);
    server.child.kill('SIGTERM');
    const watchdog = setTimeout(() => server.child.kill('SIGKILL'), 3000);
    const result = await server.exit;
    clearTimeout(watchdog);
    assert.equal(result.signal, null, 'shutdown handlers must already be installed');
    assert.equal(result.code, 1, 'stalled startup must report incomplete shutdown');
  } finally {
    if (server) {
      server.child.kill('SIGKILL');
      await server.exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
