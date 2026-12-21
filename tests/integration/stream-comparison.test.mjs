import test from 'node:test';
import assert from 'node:assert/strict';
import { application } from '../helpers/application.mjs';

test('completed stream comparison and ranked pages refresh after a rate is saved in the facts worker', async () => {
  const a = await application();
  try {
    const host = new URL(a.origin).host;
    const auth = await a.app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      headers: { host, origin: a.origin },
      payload: { key: a.bootstrap().split('#key=')[1] },
    });
    assert.equal(auth.statusCode, 200);
    const headers = { host, cookie: auth.cookies.map((c) => c.name + '=' + c.value).join('; ') };
    const get = (url, etag) =>
      a.app.inject({ url: '/api/v1/' + url, headers: etag ? { ...headers, 'if-none-match': etag } : headers });
    const start = Date.UTC(2025, 9, 1, 12);
    const one = await a.db.call('startSession', 'owner', 'one', start, 'platform', start);
    const personId = (await a.db.call('createPerson', 'Алексей')).id;
    await a.db.call(
      'createDonation',
      { personId, amount: '1.00', currency: 'USD', occurredAtMs: start + 1000, sourceName: 'Test', message: '' },
      start + 1000,
    );
    await a.db.call('endSession', one, start + 60000);
    const two = await a.db.call('startSession', 'owner', 'two', start + 120000, 'platform', start + 120000);
    const path = 'sessions/compare?id=' + one + '&id=' + two;
    for (const url of [
      'sessions/compare?id=' + one,
      'sessions/compare?id=' + one + '&id=' + one,
      'persons/page?by=invalid',
      'persons/page?by=messages&period=14',
    ])
      assert.equal((await get(url)).statusCode, 400);
    assert.equal((await get(path)).json().error, 'SESSION_ACTIVE');
    await a.db.call('endSession', two, start + 180000);
    const comparison = async (etag) => {
      for (let i = 0; i < 30; i++) {
        const res = await get(path, etag);
        if (res.statusCode !== 200 || !res.json().preparing) return res;
      }
      throw Error('comparison not ready');
    };
    const rank = 'persons/page?by=donations&currency=RUB';
    assert.deepEqual((await get(rank)).json().items[0].donationTotals, {});
    const first = await comparison();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().items[0].donationMinor, null);
    assert.ok(first.headers.etag);
    assert.equal((await comparison(first.headers.etag)).statusCode, 304);
    await a.db.call(
      'saveExchangeRates',
      '2025-10-01',
      '2025-10-01',
      [{ currency: 'USD', nominal: 1, value: '80.0000' }],
      start + 200000,
    );
    const updated = await comparison(first.headers.etag);
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().items[0].donationMinor, '8000');
    assert.deepEqual((await get(rank)).json().items[0].donationTotals, { RUB: '8000' });
  } finally {
    await a.close();
  }
});
