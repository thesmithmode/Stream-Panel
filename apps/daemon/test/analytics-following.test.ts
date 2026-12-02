import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerStreamsRoutes } from '../src/streams-routes.js';
test('audience response includes following before rendering and validates following changes in its ETag', async () => {
  const app = Fastify();
  let name = 'Alice';
  const calls: any[] = [];
  registerStreamsRoutes(
    app,
    {
      call: async (method: string, ...args: any[]) => {
        calls.push([method, ...args]);
        if (method === 'analytics') return { filters: { fromMs: 100, toMs: 200 }, audience: [] };
        if (method === 'followerChanges')
          return { newFollowers: [{ name }], unfollowers: [], platforms: [], polls: [{ at: 100 }] };
        throw Error(method);
      },
    } as any,
    { value: { excludedBotLogins: ['bot'] } } as any,
  );
  try {
    const base = '/api/v1/analytics?panel=audience&from=100&to=200';
    const legacy = await app.inject(base);
    assert.deepEqual(legacy.json().following.polls, [{ at: 100 }]);
    assert.deepEqual(
      calls.find((row) => row[0] === 'followerChanges'),
      ['followerChanges', 100, 200, ['bot'], true],
    );
    calls.length = 0;
    const path = base + '&followingCompact=1';
    const first = await app.inject(path);
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().following.newFollowers[0].name, 'Alice');
    assert.equal(first.json().following.polls, undefined);
    assert.deepEqual(
      calls.find((row) => row[0] === 'followerChanges'),
      ['followerChanges', 100, 200, ['bot'], false],
    );
    name = 'Bob';
    const next = await app.inject({ url: path, headers: { 'if-none-match': first.headers.etag! } });
    assert.equal(next.statusCode, 200);
    assert.equal(next.json().following.newFollowers[0].name, 'Bob');
    assert.notEqual(next.headers.etag, first.headers.etag);
  } finally {
    await app.close();
  }
});

test('time panel negotiates a lossless compact clock without changing the default API', async () => {
  const app = Fastify();
  const activityClock = [{ day: 'пн', minute: 17, totals: [4], durations: [60000] }];
  registerStreamsRoutes(
    app,
    { call: async () => ({ activityClock, preparing: false }) } as any,
    { value: { excludedBotLogins: [] } } as any,
  );
  try {
    const path = '/api/v1/analytics?panel=time&from=100&to=200';
    const normal = await app.inject(path);
    assert.deepEqual(normal.json().activityClock, activityClock);
    const compact = await app.inject(path + '&clockWire=1');
    assert.equal(compact.statusCode, 200);
    assert.deepEqual(compact.json().activityClock, [['пн', 17, [4], [60000], null, null, null, null, null]]);
  } finally {
    await app.close();
  }
});
