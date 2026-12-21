import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Exercise the frontend module and real request/cache code. No HTTP listener or browser required.
test('an older rolling report cannot replace a newer preview or seed one after a data change', async (t) => {
  // Run source modules natively, just like web unit tests. Match the project's
  // browser resolution of extensionless imports and core .js links to .ts sources.
  const root = new URL('../../', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND' || !context.parentURL?.startsWith(root) || !specifier.startsWith('.'))
          throw error;
        return next(specifier.replace(/\.js$/, '') + '.ts', context);
      }
    },
  });
  try {
    const { summaryQuery, loadAnalytics, cachedAnalytics, loadOverview, cachedOverview, clearAnalyticsCache } =
      await import('../../apps/web/src/analytics-cache.ts');
    const { bumpReadRevision, setServerVersions } = await import('../../apps/web/src/api.ts');
    const requests = [];
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => requests.push(resolve)));
    const q = (to) => {
      const query = summaryQuery(to - 7 * 86400000, to, 'all', 'all', 'Europe/Moscow', 60, 'messages');
      query.set('_period', '7');
      return query;
    };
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

    // Overview has its own compact preview cache. A response that predates a
    // write must not replace the newer revision or show up under another profile.
    const oldOverview = loadOverview('ruslan');
    bumpReadRevision('ruslan');
    const newOverview = loadOverview('ruslan');
    assert.equal(requests.length, 5);
    requests[4](Response.json({ streams: 2 }));
    await newOverview;
    requests[3](Response.json({ streams: 1 }));
    await oldOverview;
    assert.equal(cachedOverview('ruslan')?.streams, 2);
    assert.equal(cachedOverview('gulnaz'), undefined);
    clearAnalyticsCache();

    // On a direct visit, /changes and /analytics start concurrently.
    const versions = (activity) => ({
      versions: { activity, people: 1, donations: 1, follows: 1 },
      activeStream: null,
      stream: null,
      connectionRevision: '1',
    });
    const initial = loadAnalytics('first', old);
    setServerVersions('first', versions(1));
    requests.at(-1)(Response.json({ value: 'fresh' }));
    await initial;
    assert.equal(cachedAnalytics('first', next)?.value, 'fresh');

    for (const profile of ['known', 'unknown']) {
      if (profile === 'known') setServerVersions(profile, versions(1));
      const stale = loadAnalytics(profile, old);
      setServerVersions(profile, versions(1));
      setServerVersions(profile, versions(2));
      requests.at(-1)(Response.json({ value: 'stale' }));
      await stale;
      assert.equal(cachedAnalytics(profile, next), undefined);
    }
    clearAnalyticsCache();
  } finally {
    hooks.deregister();
  }
});
