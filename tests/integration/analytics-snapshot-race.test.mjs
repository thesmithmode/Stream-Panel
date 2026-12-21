import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

// Exercise the frontend module and real request/cache code. No HTTP listener or browser required.
test('an older rolling report cannot replace a newer preview or seed one after a data change', async (t) => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    appType: 'custom',
  });
  try {
    const { loadAnalytics, cachedAnalytics, clearAnalyticsCache } = await vite.ssrLoadModule(
      '/apps/web/src/analytics-cache.ts',
    );
    const { bumpReadRevision } = await vite.ssrLoadModule('/apps/web/src/api.ts');
    const requests = [];
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => requests.push(resolve)));
    const q = (to) => new URLSearchParams({ _period: '7', from: String(to - 7 * 86400000), to: String(to) });
    const old = q(900000000),
      newer = q(900060000),
      next = q(900120000);
    const first = loadAnalytics('ruslan', old),
      second = loadAnalytics('ruslan', newer);
    assert.equal(requests.length, 2);
    requests[1](Response.json({ value: 'new' }));
    await second;
    requests[0](Response.json({ value: 'old' }));
    await first;
    assert.equal(cachedAnalytics('ruslan', next)?.value, 'new');
    clearAnalyticsCache();
    const obsolete = loadAnalytics('ruslan', old);
    bumpReadRevision('ruslan');
    requests[2](Response.json({ value: 'obsolete' }));
    await obsolete;
    assert.equal(cachedAnalytics('ruslan', next), undefined);
    clearAnalyticsCache();
  } finally {
    await vite.close();
  }
});
