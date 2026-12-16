import type { StoreRequest, StoreResult } from '../src/store-contract.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StreamStore } from '../../../packages/core/src/store.js';
import type { Configuration } from '../src/config.js';
import { StoreClient } from '../src/db.js';
import { DonationAlertsConnection, normalizeDonation } from '../src/donationalerts.js';
const base = Date.parse('2026-10-10T12:00:00Z'),
  hour = 3600000;
const stamp = (at: number) => new Date(at).toISOString().slice(0, 19).replace('T', ' ');
const row = (id: number | string, at = base) => ({
  id,
  amount: '7.00',
  currency: 'RUB',
  username: 'Original',
  message: 'Original donation',
  created_at: stamp(at),
});
async function fixture(request: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), 'sp-da-reimport-')),
    db = new StoreClient(join(dir, 'data.sqlite'), 'ruslan');
  await db.ready;
  const config = { value: { daAccessToken: 'fixture' }, save: async () => {} } as unknown as Configuration;
  const c = new DonationAlertsConnection(config, db, request);
  (c as any).stopped = false;
  (c as any).recipient = 'owner';
  return {
    c,
    db,
    dir,
    close: async () => {
      await c.stop();
      await db.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
test('reimports skip known IDs, preserve manual edits, repair only missing timestamps and deduplicate failed rows', async () => {
  let rows: any[] = [row(1), { ...row(2), created_at: '' }, { ...row(3), amount: 'bad' }];
  const f = await fixture(async () => Response.json({ data: rows, links: { next: null } }));
  try {
    await f.c.scanHistory();
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 2);
    assert.equal(await f.db.call('pendingDonationImportCount', 'owner'), 1);
    const original = (await (f.db.call('events') as Promise<any[]>)).find((e) => e.external_id === '1');
    const editor = new StreamStore(join(f.dir, 'data.sqlite'), 'ruslan');
    editor.updateDonation(
      original.id,
      {
        personId: original.person_id,
        amount: '9',
        currency: 'USD',
        occurredAtMs: base - hour,
        message: 'Manual edit',
        sourceName: 'Manual',
      },
      0,
      base + hour,
    );
    editor.close();
    const edited = await f.db.call('donation', original.id),
      audit = await f.db.call('donationAudit', original.id);
    let ingestions = 0;
    const call = f.db.call.bind(f.db);
    f.db.call = async <Request extends StoreRequest>(...request: Request): Promise<StoreResult<Request[0]>> => {
      const [method] = request;
      if (method === 'ingest') ingestions++;
      return call(...request);
    };
    rows = [
      { ...row(1), amount: 'not-money', username: 'Changed' },
      { ...row(2, base + 1000), amount: '999', username: 'Changed' },
      { ...row(3), amount: 'bad' },
    ];
    await f.c.scanHistory();
    assert.equal(ingestions, 1, 'known complete donation never reaches normalizer/ingest');
    assert.deepEqual(await f.db.call('donation', original.id), edited);
    assert.deepEqual(await f.db.call('donationAudit', original.id), audit);
    const repaired = (await (f.db.call('events') as Promise<any[]>)).find((e) => e.external_id === '2');
    assert.equal(repaired.occurred_at_ms, base + 1000);
    assert.equal(repaired.source_time, stamp(base + 1000));
    assert.equal(repaired.payload.amountMinor, '700');
    assert.equal(repaired.payload.actorName, 'Original');
    assert.equal(await f.db.call('pendingDonationImportCount', 'owner'), 1);
    rows = [{ ...row(1), amount: 'not-money' }, row(2, base + 1000), row(3)];
    await f.c.scanHistory();
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 3);
    assert.equal(await f.db.call('pendingDonationImportCount', 'owner'), 0);
    assert.equal(f.c.status.capabilities.history, 'Импорт доступных страниц завершён');
    ingestions = 0;
    await f.c.scanHistory();
    assert.equal(ingestions, 0);
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 3);
  } finally {
    await f.close();
  }
});
test('automatic import checks 48 hours behind the first known donation; explicit reimport remains complete', async () => {
  let late = false;
  const pages: number[] = [];
  const f = await fixture(async (input) => {
    const page = Number(new URL(String(input)).searchParams.get('page'));
    pages.push(page);
    const data =
      page === 1
        ? [row(6, base + hour), row(5, base)]
        : page === 2
          ? [row(4, base - 47 * hour), row(3, base - 49 * hour)]
          : page === 3
            ? [row(2, base - 60 * hour)]
            : late
              ? [row(1, base - 100 * hour)]
              : [];
    return Response.json({ data, links: { next: page === 4 ? null : 'next' } });
  });
  try {
    await f.db.call('ingest', normalizeDonation(row(5), 'owner', 'rest'));
    await f.c.scanHistory(true);
    assert.deepEqual(pages, [1, 2]);
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 4);
    late = true;
    pages.length = 0;
    await f.c.scanHistory();
    assert.deepEqual(pages, [1, 2, 3, 4]);
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 6);
    pages.length = 0;
    await f.c.scanHistory(true);
    assert.deepEqual(pages, [1, 2]);
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 6);
  } finally {
    await f.close();
  }
});
test('unknown dates or non-descending responses disable automatic early stopping', async () => {
  for (const invalid of [true, false]) {
    const pages: number[] = [];
    const f = await fixture(async (input) => {
      const page = Number(new URL(String(input)).searchParams.get('page'));
      pages.push(page);
      return Response.json({
        data:
          page === 1
            ? [row(1), invalid ? { ...row(2), created_at: 'bad' } : row(2, base + hour)]
            : page === 2
              ? [row(3, base - 72 * hour)]
              : [row(4, base - 100 * hour)],
        links: { next: page === 3 ? null : 'next' },
      });
    });
    try {
      await f.db.call('ingest', normalizeDonation(row(1), 'owner', 'rest'));
      await f.c.scanHistory(true);
      assert.deepEqual(pages, [1, 2, 3]);
      assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 4);
    } finally {
      await f.close();
    }
  }
});
test('pending replay preserves high-precision IDs without another provider copy', async () => {
  const f = await fixture(async () => Response.json({ data: [], links: { next: null } }));
  try {
    await f.db.call(
      'saveDonationImportFailure',
      'owner',
      '{"id":9007199254740993,"amount":0.29,"currency":"RUB","username":"Donor","created_at":"2026-10-10 12:00:00"}',
      'LEGACY_PENDING',
      base,
    );
    await f.c.scanHistory();
    const events = await (f.db.call('events') as Promise<any[]>);
    assert.equal(events.length, 1);
    assert.equal(events[0].external_id, '9007199254740993');
    assert.equal(events[0].payload.amountMinor, '29');
    assert.equal(await f.db.call('pendingDonationImportCount', 'owner'), 0);
    await f.c.scanHistory();
    assert.equal((await (f.db.call('summary') as Promise<any>)).donations, 1);
  } finally {
    await f.close();
  }
});

test('PLN imports through both transports and replays quarantined rows once, even with a warm list cache', async () => {
  const tips = [
    { ...row(31), currency: 'PLN' },
    { ...row(32, base + hour), amount: '1.29', currency: 'PLN' },
  ];
  const f = await fixture(async () => Response.json({ data: [], links: { next: null } }));
  try {
    const sessions = [];
    for (const [index, tip] of tips.entries()) {
      const at = base + index * hour;
      const session = await f.db.call('startSession', 'channel', String(tip.id), at - 60000, 'platform', at);
      assert.ok(typeof session === 'string');
      await f.db.call('endSession', session, at + 60000);
      sessions.push(session);
    }
    for (const tip of tips)
      await f.db.call('saveDonationImportFailure', 'owner', JSON.stringify(tip), 'UNSUPPORTED_CURRENCY', base);
    assert.equal((await f.db.call('donations')).total, 0);
    await f.c.scanHistory(true);
    assert.equal(await f.db.call('pendingDonationImportCount', 'owner'), 0);
    const list = await f.db.call('donations');
    assert.equal(list.total, 2);
    assert.deepEqual(
      list.items.map((item) => item.sessionIds),
      [[sessions[1]], [sessions[0]]],
    );
    assert.deepEqual(
      list.items.map((item) => [item.currency, item.amountMinor]),
      [
        ['PLN', '129'],
        ['PLN', '700'],
      ],
    );
    for (const tip of tips)
      assert.equal((await f.db.call('ingest', normalizeDonation(tip, 'owner', 'centrifugo'))).inserted, false);
    await f.c.scanHistory();
    assert.equal((await f.db.call('donations')).total, 2);
    await f.db.call(
      'saveExchangeRates',
      '2026-10-10',
      '2026-10-09',
      [{ currency: 'PLN', nominal: 1, value: '20.0000' }],
      base,
    );
    assert.deepEqual(
      (await f.db.call('donations')).items.map((item) => item.rubAmountMinor),
      ['2580', '14000'],
    );
  } finally {
    await f.close();
  }
});

test('manual requests wait for the background scan and report partial imports including the rejected currency', async () => {
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => (enter = resolve));
  const completion = new Promise<void>((resolve) => (release = resolve));
  let requests = 0;
  const f = await fixture(async () => {
    requests++;
    enter();
    await completion;
    return Response.json({
      data: requests === 1 ? [] : [row(1), { ...row(2), currency: 'XYZ' }],
      links: { next: null },
    });
  });
  try {
    const background = f.c.scanHistory(true);
    await started;
    const manual = f.c.scanHistory(true, true);
    release();
    assert.equal((await background)?.ok, true);
    const result = await manual;
    assert.equal(requests, 2);
    assert.equal(result?.ok, false);
    assert.equal(result?.pending, 1);
    assert.match(result?.history ?? '', /XYZ/);
    assert.equal((await f.db.call('donations')).total, 1);
  } finally {
    release();
    await f.close();
  }
});

test('all DonationAlerts currencies use the Moscow donation day and CBR nominal, including 10,000 UZS', async () => {
  // Public DA /api/v1/currencies and CBR XML_daily.asp?date_req=15/12/2026.
  // One nominal of each currency, rounded once to kopecks.
  const quotes = [
    ['USD', 1, '83.4818', '8348'],
    ['EUR', 1, '90.3273', '9033'],
    ['BYN', 1, '27.4738', '2747'],
    ['KZT', 100, '17.7874', '1779'],
    ['UAH', 10, '18.4526', '1845'],
    ['BRL', 1, '14.5429', '1454'],
    ['TRY', 10, '16.3482', '1635'],
    ['PLN', 1, '20.1365', '2014'],
    ['UZS', 10000, '68.4357', '6844'],
  ] as const;
  const at = Date.parse('2026-12-14T21:00:00Z');
  const data = [
    ...quotes.map(([currency, nominal], index) => ({ ...row(index + 1, at), currency, amount: String(nominal) })),
    row(10, at),
  ];
  const f = await fixture(async () => Response.json({ data, links: { next: null } }));
  try {
    assert.equal((await f.c.scanHistory())?.ok, true);
    assert.deepEqual(await f.db.call('pendingExchangeDates', at), ['2026-12-15']);
    const rates = quotes.map(([currency, nominal, value]) => ({ currency, nominal, value }));
    await f.db.call('saveExchangeRates', '2026-12-15', '2026-12-15', rates, at);
    const list = await f.db.call('donations');
    assert.equal(list.total, 10);
    for (const [code, nominal, , expected] of quotes) {
      const item = list.items.find((tip) => tip.currency === code)!;
      assert.equal(item.amountMinor, String(nominal * 100));
      assert.equal(item.rubAmountMinor, expected);
      assert.equal(item.exchangeRateDate, '2026-12-15');
    }
    assert.equal(list.items.find((tip) => tip.currency === 'RUB')!.rubAmountMinor, '700');
    assert.deepEqual(await f.db.call('pendingExchangeDates', at), []);
  } finally {
    await f.close();
  }
});
