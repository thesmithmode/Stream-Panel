import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCbrRates, parseCbrRates, startDonationFx } from '../src/donation-fx.js';
const xml =
  '<ValCurs Date="30.10.2026"><Valute ID="usd"><CharCode>USD</CharCode><Nominal>1</Nominal><Value>81,1234</Value></Valute><Valute ID="kzt"><CharCode>KZT</CharCode><Nominal>100</Nominal><Value>16,5432</Value></Valute></ValCurs>';
const day = '2026-10-31',
  result = {
    effectiveDay: '2026-10-30',
    rates: [
      { currency: 'USD', nominal: 1, value: '81.1234' },
      { currency: 'KZT', nominal: 100, value: '16.5432' },
    ],
  };
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
test('CBR parser uses effective day and nominal and rejects partial, malformed and future data', async () => {
  assert.deepEqual(parseCbrRates(xml, day), result);
  for (const bad of [
    '',
    xml.replace('30.10.2026', '01.11.2026'),
    xml.replace('30.10.2026', 'bad'),
    xml.replace('</ValCurs>', ''),
    '<ValCurs Date="30.10.2026"></ValCurs>',
    xml.replace('USD', 'bad'),
    xml.replace('81,1234', 'NaN'),
    xml.replace('<Nominal>1', '<Nominal>0'),
    xml.replace('<Nominal>1', '<Nominal>9007199254740993'),
    xml.replace('<Nominal>1</Nominal>', ''),
  ])
    assert.throws(() => parseCbrRates(bad, day), /INVALID_CBR_RESPONSE/);
  const request: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://www.cbr.ru/scripts/XML_daily.asp?date_req=31/10/2026');
    assert.ok(options?.signal);
    return new Response(xml);
  };
  assert.deepEqual(await fetchCbrRates(day, request), result);
  await assert.rejects(
    fetchCbrRates(day, async () => new Response('', { status: 503 })),
    /CBR_UNAVAILABLE/,
  );
  await assert.rejects(
    fetchCbrRates(day, async () => new Response('x'.repeat(256001))),
    /INVALID_CBR_RESPONSE/,
  );
  await assert.rejects(
    fetchCbrRates(day, async () => {
      throw Error('timeout');
    }),
    /timeout/,
  );
});
test('rate backfill waits for collection, persists one batch, retries failures, does not overlap and stops', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enabled = false,
    errors = 0,
    loads = 0,
    writes = 0,
    defers = 0,
    queries = 0;
  const runtime = {
    db: {
      call: async (method: string, ...args: unknown[]) => {
        if (method === 'pendingExchangeDates') {
          queries++;
          return [day];
        }
        if (method === 'deferExchangeDate') {
          defers++;
          assert.equal(args[0], day);
        } else {
          writes++;
          assert.deepEqual(args.slice(0, 3), [day, result.effectiveDay, result.rates]);
        }
      },
    },
  };
  const stop = startDonationFx(
    () => [runtime] as any,
    () => enabled,
    () => errors++,
    async () => {
      loads++;
      if (loads === 1) throw Error('offline');
      return result;
    },
  );
  try {
    assert.equal(queries, 0);
    enabled = true;
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(errors, 1);
    assert.equal(writes, 0);
    assert.equal(defers, 1);
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(writes, 1);
    assert.equal(loads, 2);
    stop();
    t.mock.timers.tick(120000);
    await settle();
    assert.equal(loads, 2);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});
test('one date failure does not block later dates or profiles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enabled = false;
  const calls: string[] = [],
    runtime = (name: string, dates: string[]) => ({
      db: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push(`${name}:${method}:${String(args[0] ?? '')}`);
          if (method === 'pendingExchangeDates') return dates;
          return undefined;
        },
      },
    });
  try {
    const stop = startDonationFx(
      () => [runtime('a', ['bad-day', day]), runtime('b', [day])] as any,
      () => enabled,
      () => {},
      async (d) => {
        if (d === 'bad-day') throw Error('offline');
        return result;
      },
    );
    enabled = true;
    t.mock.timers.tick(60000);
    await settle();
    assert.ok(calls.includes('a:deferExchangeDate:bad-day'));
    assert.ok(calls.includes(`a:saveExchangeRates:${day}`));
    assert.ok(calls.includes(`b:saveExchangeRates:${day}`));
    stop();
  } finally {
    t.mock.timers.reset();
  }
});
test('a rate outage stops after two consecutive failures per profile and does not defer untried days', async () => {
  const days = Array.from({ length: 10 }, (_, i) => '2026-10-' + (29 - i));
  const attempted: string[] = [],
    deferred: string[] = [],
    saved: string[] = [];
  const runtimes = [days, [day]].map((dates) => ({
    db: {
      call: async (method: string, value: string) => {
        if (method === 'pendingExchangeDates') return dates;
        if (method === 'deferExchangeDate') deferred.push(value);
        if (method === 'saveExchangeRates') saved.push(value);
      },
    },
  }));
  const stop = startDonationFx(
    () => runtimes as any,
    () => true,
    () => {},
    async (date) => {
      attempted.push(date);
      if (date === days[1] || date === day) return result;
      throw Error('CBR_UNAVAILABLE');
    },
  );
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(attempted, [...days.slice(0, 4), day]);
    assert.deepEqual(deferred, [days[0], days[2], days[3]]);
    assert.deepEqual(saved, [days[1], day]);
  } finally {
    stop();
  }
});

test('disabling during a CBR request prevents both saving and deferring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enabled = false,
    release!: (value: any) => void;
  const calls: string[] = [],
    runtime = {
      db: {
        call: async (method: string) => {
          calls.push(method);
          return method === 'pendingExchangeDates' ? [day] : undefined;
        },
      },
    };
  const stop = startDonationFx(
    () => [runtime] as any,
    () => enabled,
    () => {},
    () => new Promise((resolve) => (release = resolve)),
  );
  try {
    enabled = true;
    t.mock.timers.tick(60000);
    await settle();
    enabled = false;
    release(result);
    await settle();
    assert.deepEqual(calls, ['pendingExchangeDates']);
  } finally {
    stop();
    t.mock.timers.reset();
  }
});
test('shutdown during pending query or network load never writes or visits another profile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const phase of ['query', 'network']) {
      let release!: (value: any) => void,
        calls = 0,
        loads = 0;
      const runtime = {
        db: {
          call: async () => {
            calls++;
            if (phase === 'query') return new Promise((resolve) => (release = resolve));
            return [day, day];
          },
        },
      };
      const stop = startDonationFx(
        () => [runtime, runtime] as any,
        () => true,
        () => assert.fail('error'),
        async () => {
          loads++;
          return new Promise((resolve) => (release = resolve));
        },
      );
      await settle();
      t.mock.timers.tick(120000);
      assert.equal(calls, 1);
      stop();
      release(phase === 'query' ? [day] : result);
      await settle();
      assert.equal(calls, 1);
      assert.equal(loads, phase === 'query' ? 0 : 1);
    }
  } finally {
    t.mock.timers.reset();
  }
});

test('unavailable storage for pending days or retry state does not interrupt the next profile', async () => {
  const calls: string[] = [];
  let errors = 0;
  const runtimes = ['offline', 'unwritable', 'ok'].map((profile) => ({
    db: {
      call: async (method: string) => {
        calls.push(profile + ' ' + method);
        if (profile === 'offline' || method === 'deferExchangeDate') throw Error('DB_UNAVAILABLE');
        if (method === 'pendingExchangeDates') return [profile === 'unwritable' ? '2026-10-29' : day];
      },
    },
  }));
  const stop = startDonationFx(
    () => runtimes as any,
    () => true,
    () => errors++,
    async (date) => {
      if (date !== day) throw Error('CBR_UNAVAILABLE');
      return result;
    },
  );
  try {
    await settle();
    assert.equal(errors, 3);
    assert.deepEqual(calls, [
      'offline pendingExchangeDates',
      'unwritable pendingExchangeDates',
      'unwritable deferExchangeDate',
      'ok pendingExchangeDates',
      'ok saveExchangeRates',
    ]);
  } finally {
    stop();
  }
});
