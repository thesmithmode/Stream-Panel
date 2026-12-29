import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerStreamsRoutes } from '../src/streams-routes.js';
test('viewers preview uses its dedicated read and does not request the full report', async () => {
  const app = Fastify();
  const calls: string[] = [];
  registerStreamsRoutes(
    app,
    {
      call: async (method: string) => {
        calls.push(method);
        return { streamPreview: true, viewersOnly: true, preparing: true, filters: {}, timeline: [] };
      },
    } as never,
    { value: { excludedBotLogins: [] } } as never,
  );
  try {
    const response = await app.inject('/api/v1/analytics?session=active&streamPreview=viewers');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().viewersOnly, true);
    assert.deepEqual(calls, ['viewersPreview']);
    assert.equal(response.headers.etag, undefined);
  } finally {
    await app.close();
  }
});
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

test('cold analytics batches bounded slices, never consumes a preview or caches progress', async () => {
  const app = Fastify();
  let calls = 0;
  registerStreamsRoutes(
    app,
    {
      call: async (method: string) => {
        if (method === 'cachedStreamPreview') return { streamPreview: true, preparing: true };
        assert.equal(method, 'analytics');
        return { preparing: ++calls < 10, ready: calls };
      },
    } as never,
    { value: { excludedBotLogins: [] } } as never,
  );
  try {
    const path = '/api/v1/analytics?from=100&to=200&panel=dynamics';
    const partial = await app.inject(path);
    assert.deepEqual(partial.json(), { preparing: true, ready: 8 });
    assert.equal(partial.headers.etag, undefined);
    assert.deepEqual((await app.inject('/api/v1/analytics?session=active&streamPreview=1')).json(), {
      streamPreview: true,
      preparing: true,
    });
    assert.equal(calls, 8);
    assert.deepEqual((await app.inject(path)).json(), { preparing: false, ready: 10 });
  } finally {
    await app.close();
  }
});
