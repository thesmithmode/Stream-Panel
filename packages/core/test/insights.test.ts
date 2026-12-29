import test from 'node:test';
import assert from 'node:assert/strict';
import { streamInsights, InsightAccumulator, type InsightPerson } from '../src/insights.js';
import { StreamStore } from '../src/store.js';
const minute = 60000,
  day = 86400000,
  base = Date.UTC(2026, 7, 1, 14); // Saturday 17:00 Moscow
function person(id = 'quiet', messages = 0, donation = '0', from = 60, to = 120) {
  return {
    id,
    name: id,
    sources: ['twitch'],
    observedMinutes: to - from,
    messages,
    donations: donation === '0' ? {} : { RUB: donation },
    intervals: [{ from: base + from * minute, to: base + to * minute, kind: 'observed' }],
    messageMinutes: messages ? [{ at: base + from * minute }] : [],
  };
}
function report(
  n: number,
  opts: {
    people?: ReturnType<typeof person>[];
    category?: string;
    duration?: number;
    known?: boolean;
    live?: boolean;
    viewers?: number;
    late?: number;
    source?: string;
    start?: number;
  } = {},
) {
  const start = opts.start ?? base + n * 7 * day,
    duration = opts.duration ?? 120,
    end = start + duration * minute,
    shift = start - base,
    people = structuredClone(opts.people ?? [person('quiet', 0, '100'), person('supporter', 0, '10')]);
  for (const p of people) {
    for (const i of p.intervals) {
      i.from += shift;
      i.to += shift;
    }
    for (const m of p.messageMinutes) m.at += shift;
  }
  const timeline = Array.from({ length: duration }, (_, i) => ({
    at: start + i * minute,
    presenceKnown: opts.known !== false,
    isBreak: false,
    viewers: opts.viewers === 0 ? null : i < 60 ? (opts.viewers ?? 4) : (opts.late ?? 10),
    viewersPartial: false,
  }));
  const category = opts.category ?? 'dota',
    hours = [];
  for (let i = 0; i < duration; i += 60) {
    const date = new Date(start + i * minute),
      day = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'][date.getUTCDay()];
    hours.push({
      day,
      hour: (date.getUTCHours() + 3) % 24,
      donationCount: i === 60 && people.some((p) => Object.keys(p.donations).length) ? 1 : 0,
    });
  }
  return {
    sessions: [{ ended_at_ms: opts.live ? null : end }],
    filters: { source: opts.source ?? 'all' },
    activityWindows: [{ from: start, to: end, categoryId: category }],
    streamComparison: [
      {
        id: `s${n}`,
        startedAt: start,
        endedAt: end,
        durationMs: duration * minute,
        messages: people.reduce((sum, p) => sum + p.messages, 0),
        title: `Эфир ${n}`,
        viewers: {
          all: { mean: opts.viewers === 0 ? null : (opts.viewers ?? 7), coverageRatio: opts.viewers === 0 ? 0 : 1 },
        },
      },
    ],
    timeline,
    hours,
    categories: [
      { id: category, name: category, minutes: duration, messages: people.reduce((sum, p) => sum + p.messages, 0) },
    ],
    audience: people,
  } as any;
}
function engine(focus = '') {
  return new InsightAccumulator(new Map<string, InsightPerson>(), 'Europe/Moscow', focus);
}
const collect = (e: InsightAccumulator) => [...e.find()].filter((c) => c !== undefined);
const kinds = (e: InsightAccumulator) => new Set(collect(e).map((c) => c.kind));
test('recurring silent participants, habitual donor hours, strong slots and support concentration retain evidence without a card cap', () => {
  const e = engine();
  for (let i = 0; i < 6; i++)
    e.add(report(i), true, [
      { personId: 'quiet', at: base + i * 7 * day + 65 * minute },
      { personId: 'supporter', at: base + i * 7 * day + 70 * minute },
    ]);
  const cards = collect(e),
    found = new Set(cards.map((c) => c.kind));
  for (const kind of ['silent_regular', 'person_schedule', 'strong_hour', 'donor_window', 'support_concentration'])
    assert.ok(found.has(kind), kind);
  assert.ok(cards.some((c) => c.group === 'support'));
  assert.ok(cards.some((c) => c.detail.includes('6 из 6')));
  assert.ok(cards.every((c) => c.evidence.length && c.basis && c.sampleSize > 0));
  const many = engine();
  for (let i = 0; i < 5; i++)
    many.add(report(i, { people: Array.from({ length: 45 }, (_, j) => person(`p${j}`)) }), true);
  assert.equal(collect(many).filter((c) => c.kind === 'silent_regular').length, 45);
});
test('category affinity compares actual opportunities and category-level audience requires repeated measurements', () => {
  const e = engine();
  for (let i = 0; i < 12; i++)
    e.add(
      report(i, {
        category: i < 6 ? 'wow' : 'dota',
        people: i < 6 ? [person('fan', 2, '0', 0, 120)] : [],
        viewers: i < 6 ? 20 : 5,
        late: i < 6 ? 20 : 5,
      }),
      true,
    );
  const cards = collect(e);
  assert.ok(cards.some((c) => c.kind === 'person_category' && c.personId === 'fan'));
  assert.ok(cards.some((c) => c.kind === 'category_audience'));
});
test('regular absence requires five complete closed opportunities in familiar hours; activity changes need six qualified visits', () => {
  const missing = engine();
  for (let i = 0; i < 10; i++)
    missing.add(report(i, { people: i < 5 ? [person('missing', 10, '0', 0, 120)] : [] }), true);
  assert.ok(kinds(missing).has('missing_regular'));
  const changed = engine();
  for (let i = 0; i < 6; i++) changed.add(report(i, { people: [person('changed', i < 3 ? 5 : 0, '0', 0, 120)] }), true);
  assert.ok(kinds(changed).has('became_silent'));
  const gaps = engine();
  for (let i = 0; i < 10; i++) gaps.add(report(i, { people: i < 5 ? [person('missing')] : [], known: i < 5 }), i < 5);
  assert.equal(kinds(gaps).has('missing_regular'), false);
});
test('focus excludes unrelated people, compares preceding categories and reports a return rather than a generic regular label', () => {
  const e = engine('s6');
  for (let i = 0; i < 7; i++)
    e.add(
      report(i, {
        people: i === 0 || i === 6 ? [person('returning', 2, '0', 0, 120)] : [person('unrelated', 2)],
        viewers: i === 6 ? 30 : 5,
        late: i === 6 ? 30 : 5,
      }),
      true,
    );
  const cards = collect(e);
  assert.ok(cards.some((c) => c.kind === 'return_after_gap'));
  assert.ok(cards.some((c) => c.kind === 'stream_audience'));
  assert.ok(cards.every((c) => c.personId !== 'unrelated'));
  assert.equal(
    cards.some((c) => c.kind === 'strong_hour'),
    false,
  );
});
test('long streams flag repeated declines and concentrated chat with concrete denominators', () => {
  const e = engine();
  for (let i = 0; i < 5; i++)
    e.add(
      report(i, {
        duration: 180,
        viewers: 10,
        late: 2,
        people: [person('talkative', 90), person('second', 5), person('third', 5)],
      }),
      true,
    );
  assert.ok(kinds(e).has('late_decline'));
  assert.ok(kinds(e).has('chat_concentration'));
});
test('incomplete, live, YouTube and sparse observations do not manufacture attendance or silent patterns', () => {
  for (const opts of [{ known: false }, { live: true }, { source: 'youtube' }, { viewers: 0 }]) {
    const e = engine();
    for (let i = 0; i < 3; i++) {
      const r = report(i, { ...opts, people: [person('quiet')] });
      r.streamComparison[0].viewers.youtube = r.streamComparison[0].viewers.all;
      r.streamComparison[0].viewers.twitch = r.streamComparison[0].viewers.all;
      e.add(r, false);
    }
    assert.ok(collect(e).every((c) => c.kind === 'daily_audience_window'));
  }
  const e = engine();
  e.add({ streamComparison: [] } as any, true);
  e.add(report(1, { duration: 0 }), true);
  assert.deepEqual(collect(e), []);
  const blank = report(2, { people: [person('anonymous', 0, '1000')] });
  blank.streamComparison[0].title = '';
  blank.categories[0].id = '';
  blank.audience[0].sources = ['youtube'];
  blank.audience[0].intervals[0].kind = 'chat_proxy';
  blank.audience[0].observedMinutes = 0;
  e.add(blank, true);
  assert.deepEqual(collect(e), []);
});
test('source facts remain unchanged, owner exclusions and late corrections invalidate cached findings', () => {
  const s = new StreamStore(':memory:');
  try {
    for (let i = 0; i < 5; i++) {
      const at = base + i * day,
        id = s.startSession('owner', String(i), at, 'platform', at);
      s.streamSample(id, at, 'dota', 'Dota', 'Title', 6);
      s.recordPoll(id, 'owner', {
        startedAtMs: at,
        completedAtMs: at + 59 * minute,
        status: 'complete',
        userIds: ['quiet', 'owner'],
        userNames: { quiet: 'Quiet' },
      });
      s.endSession(id, at + 60 * minute);
    }
    const db = (s as any).db,
      before = db.prepare('SELECT count(*) n FROM events').get(),
      opts = { fromMs: base, toMs: base + 6 * day, includeInsights: true, summaryOnly: true, ownerId: 'owner' };
    let r = s.analytics(opts);
    while (r.preparing) r = s.analytics(opts);
    assert.ok(r.insights?.some((c) => c.kind === 'silent_regular'));
    assert.ok(!JSON.stringify(r.insights).includes('owner'));
    assert.deepEqual(db.prepare('SELECT count(*) n FROM events').get(), before);
    assert.deepEqual(s.analytics(opts).insights, r.insights);
    const quiet = String(s.persons().find((p) => p.display_name === 'Quiet')!.id);
    s.renamePerson(quiet, 'Renamed');
    let changed = s.analytics(opts);
    while (changed.preparing) changed = s.analytics(opts);
    assert.ok(JSON.stringify(changed.insights).includes('Renamed'));
    const all = s.insights(undefined, [], { ownerId: 'owner' });
    assert.ok(all.preparing || all.insights?.length);
    assert.throws(() => s.insights('missing'), /SESSION_NOT_FOUND/);
  } finally {
    s.close();
  }
});
test('category return cohorts have equal follow-up; immature cohorts never count as failures to return', () => {
  const e = engine();
  for (let i = 0; i < 8; i++) {
    const r = report(i, {
      category: i < 4 ? 'wow' : 'dota',
      people:
        i < 2
          ? Array.from({ length: 6 }, (_, n) => person(`wow-${n}`, 1, '0', 0, 120))
          : i === 4
            ? Array.from({ length: 6 }, (_, n) => person(`dota-${n}`, 1, '0', 0, 120))
            : [],
    });
    e.add(r, true);
    if (i === 6) assert.equal(kinds(e).has('category_return'), false);
  }
  const c = collect(e).find((c) => c.kind === 'category_return')!;
  assert.ok(c);
  assert.match(c.detail, /6 из 6/);
  assert.match(c.detail, /0 из 6/);
  assert.equal(c.sampleSize, 12);
});
test('restart insight measures observed returns and a concentrated chat in the selected stream', () => {
  const e = engine('s0'),
    r = report(0, { people: [person('a', 90, '0', 0, 30), person('b', 5, '0', 0, 30), person('c', 5, '0', 0, 30)] });
  r.breaks = [{ from: base + 30 * minute, to: base + 35 * minute }];
  for (const p of r.audience.slice(0, 2))
    p.intervals.push({ from: base + 35 * minute, to: base + 60 * minute, kind: 'observed' });
  e.add(r, true, [
    { personId: 'not-in-scope', at: base + 60 * minute },
    { personId: 'a', at: base - 60 * minute },
  ]);
  const c = collect(e).find((c) => c.kind === 'restart_return')!;
  assert.ok(c);
  assert.match(c.detail, /2 из 3/);
  assert.ok(kinds(e).has('chat_concentration'));
});
test('anonymous money is part of the total but cannot masquerade as a dominant single supporter', () => {
  const e = engine();
  for (let i = 0; i < 4; i++)
    e.add(
      report(i, { people: [person('anonymous', 0, '1000'), person('named', 0, '100'), person('other', 0, '10')] }),
      true,
    );
  assert.equal(kinds(e).has('support_concentration'), false);
});
test('donor windows cannot be inferred from coincident names or donation times outside the selected stream', () => {
  const e = engine();
  for (let i = 0; i < 6; i++)
    e.add(report(i, { people: [person('one'), person('two')] }), true, [
      { personId: 'one', at: base + i * 7 * day + 60 * minute },
      { personId: 'two', at: base + i * 7 * day + 60 * minute },
    ]);
  assert.equal(kinds(e).has('donor_window'), false);
  const out = engine();
  for (let i = 0; i < 6; i++)
    out.add(report(i), true, [
      { personId: 'quiet', at: base - 1 },
      { personId: 'supporter', at: base - 1 },
    ]);
  assert.equal(kinds(out).has('donor_window'), false);
});
test('identical return counts after two interruptions have distinct stable finding IDs', () => {
  const e = engine('s0'),
    r = report(0, { people: ['a', 'b', 'c'].map((id) => person(id, 0, '0', 0, 30)) });
  r.breaks = [
    { from: base + 30 * minute, to: base + 35 * minute },
    { from: base + 60 * minute, to: base + 65 * minute },
  ];
  for (const p of r.audience)
    p.intervals.push(
      { from: base + 35 * minute, to: base + 60 * minute, kind: 'observed' },
      { from: base + 65 * minute, to: base + 90 * minute, kind: 'observed' },
    );
  e.add(r, true);
  const cards = collect(e).filter((c) => c.kind === 'restart_return');
  assert.equal(cards.length, 2);
  assert.equal(new Set(cards.map((c) => c.id)).size, 2);
});
test('live insight preparation reuses a fixed server cutoff across polls instead of restarting the history job', () => {
  const s = new StreamStore(':memory:');
  try {
    const start = Date.now() - 600000,
      id = s.startSession('owner', 'live-insight', start, 'platform', start),
      cutoff = Date.now() - 1000;
    s.recordPoll(id, 'owner', {
      startedAtMs: start,
      completedAtMs: cutoff - 1,
      status: 'complete',
      userIds: ['viewer'],
    });
    const first = s.insights(id, [], { toMs: cutoff });
    assert.equal(first.comparisonToMs, cutoff);
    const second = s.insights(id, [], { toMs: first.comparisonToMs });
    assert.equal(second.comparisonToMs, cutoff);
    assert.equal(second.preparing, false);
  } finally {
    s.close();
  }
});
test('a few silent visits over a long history do not label an occasional participant as the regular core', () => {
  const e = engine();
  for (let i = 0; i < 30; i++) e.add(report(i, { people: i < 4 ? [person('occasional')] : [] }), true);
  assert.equal(kinds(e).has('silent_regular'), false);
});
test('a short introductory category without a comparable category report cannot crash cohort comparisons', () => {
  const e = engine();
  for (let i = 0; i < 8; i++) {
    const r = report(i, {
      category: i < 4 ? 'dota' : 'wow',
      people:
        i === 0
          ? Array.from({ length: 6 }, (_, j) => person(`intro-${j}`, 1, '0', 0, 120))
          : i === 4
            ? Array.from({ length: 6 }, (_, j) => person(`wow-${j}`, 1, '0', 0, 120))
            : [],
    });
    if (i === 0) {
      r.activityWindows = [
        { from: base, to: base + 5 * minute, categoryId: 'intro' },
        { from: base + 5 * minute, to: base + 120 * minute, categoryId: 'dota' },
      ];
      r.categories.push({ id: 'intro', name: 'Intro', minutes: 5, messages: 0 });
    }
    e.add(r, true);
  }
  assert.doesNotThrow(() => collect(e));
  assert.equal(kinds(e).has('category_return'), false);
});

test('broadcast facts are confined to its own time windows, with sustained audience and chat peaks', () => {
  const r = report(0, { people: [person('a', 80), person('b', 5), person('c', 5)] });
  for (let i = 0; i < r.timeline.length; i++) {
    r.timeline[i].messages = i >= 60 && i < 75 ? 4 : 0;
    r.timeline[i].viewers = i >= 60 && i < 75 ? 30 : 5;
  }
  const cards = streamInsights(r);
  assert.ok(cards.some((c) => c.kind === 'chat_peak'));
  assert.ok(cards.some((c) => c.kind === 'viewer_peak'));
  assert.ok(cards.some((c) => c.kind === 'chat_concentration'));
  assert.ok(
    cards.every((c) => c.evidence.every((e) => e.sessionId === 's0' && e.at >= base && e.at < base + 120 * minute)),
  );
  for (const p of r.timeline) p.viewersPartial = true;
  assert.equal(
    streamInsights(r).some((c) => c.kind === 'viewer_peak'),
    false,
  );
  assert.deepEqual(streamInsights({ streamComparison: [] } as any), []);
});
test('stream endpoint never reads other broadcasts and reuses baked facts until correction', () => {
  const s = new StreamStore(':memory:');
  try {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const at = base + i * day,
        id = s.startSession('owner', `scope-${i}`, at, 'platform', at);
      ids.push(id);
      s.recordPoll(id, 'owner', {
        startedAtMs: at,
        completedAtMs: at + 59 * minute,
        status: 'complete',
        userIds: [i === 4 ? 'current' : 'historical'],
        userNames: { current: 'Current', historical: 'Historical' },
      });
      s.endSession(id, at + 60 * minute);
    }
    const result = s.insights(ids[4]);
    assert.equal(result.preparing, false);
    assert.ok(result.insights.some((c) => c.kind === 'quiet_presence'));
    assert.ok(!JSON.stringify(result).includes('Historical'));
    assert.ok(result.insights.every((c) => c.evidence.every((e) => e.sessionId === ids[4])));
    const history = (s as any).history,
      build = history.build;
    history.build = () => {
      throw Error('unexpected rebuild');
    };
    assert.deepEqual(s.insights(ids[4]), result);
    history.build = build;
    const current = s.persons().find((p) => p.display_name === 'Current')!;
    s.renamePerson(String(current.id), 'Updated');
    assert.ok(JSON.stringify(s.insights(ids[4])).includes('Updated'));
  } finally {
    s.close();
  }
});
test('daily hour opportunities and support work over different weekdays without viewer data for donations', () => {
  const e = engine();
  for (let i = 0; i < 3; i++)
    e.add(report(i, { start: base + i * day }), true, [
      { personId: 'quiet', at: base + i * day + 65 * minute },
      { personId: 'supporter', at: base + i * day + 70 * minute },
    ]);
  assert.ok(kinds(e).has('daily_audience_window'));
  assert.ok(kinds(e).has('daily_support_window'));
  assert.ok(kinds(e).has('repeat_support'));
  const noViewers = engine();
  for (let i = 0; i < 3; i++)
    noViewers.add(report(i, { viewers: 0, start: base + i * day }), false, [
      { personId: 'quiet', at: base + i * day + 65 * minute },
      { personId: 'supporter', at: base + i * day + 70 * minute },
    ]);
  assert.ok(kinds(noViewers).has('daily_support_window'));
  assert.equal(kinds(noViewers).has('daily_audience_window'), false);
  const chat = engine();
  for (let i = 0; i < 3; i++) chat.add(report(i, { people: [person('author', 5)] }), false);
  assert.ok(kinds(chat).has('chat_regular'));
});

test('whole-history participation and support keep counts and proof beyond the recent-visit tail', () => {
  const e = engine();
  for (let i = 0; i < 30; i++) e.add(report(i, { people: [person('longtime', 5, i < 3 ? '100' : '0')] }), true);
  const cards = collect(e),
    chat = cards.find((c) => c.kind === 'chat_regular')!,
    support = cards.find((c) => c.kind === 'repeat_support')!;
  assert.match(chat.detail, /30 из 30/);
  assert.equal(chat.sampleSize, 30);
  assert.equal(support.sampleSize, 3);
  assert.equal(support.evidence.length, 3);
  assert.ok(support.evidence.every((e) => ['s0', 's1', 's2'].includes(e.sessionId)));
});

test('merging cached history preserves the chronological totals and leaves reusable snapshots unchanged', () => {
  const direct = engine();
  const cached = engine();
  const parts = [engine(), engine()];
  for (let i = 0; i < 6; i++) {
    const people = [person('regular', 6, '9007199254740993')];
    if (i === 0) people.push(person('donor', 0, '35', 60, 60));
    if (i >= 3) people.push(person('newcomer'), person('donor'));
    const input = report(i, { people });
    const tips = [{ personId: 'regular', at: base + i * 7 * day + 65 * minute }];
    direct.add(input, true, tips);
    parts[i < 3 ? 0 : 1]!.add(input, true, tips);
  }
  const snapshots = parts.map((part) => part.snapshot());
  const original = structuredClone(snapshots);
  for (const snapshot of snapshots) cached.append(snapshot);
  const result = cached.snapshot();
  assert.deepEqual(result, direct.snapshot());
  assert.equal(result.people.find((p) => p.id === 'newcomer')!.firstIndex, 3);
  assert.equal(result.people.find((p) => p.id === 'donor')!.firstIndex, 3);
  assert.equal(result.people.find((p) => p.id === 'regular')!.money.RUB, '54043195528445958');
  assert.deepEqual(snapshots, original);
});
test('hourly presence and complete viewer samples qualify independently at exactly 80 percent', () => {
  const acc = engine();
  const stream = report(0, { duration: 180, people: [], viewers: 4, late: 10 });
  for (const point of stream.timeline.slice(0, 12)) point.presenceKnown = false;
  for (const point of stream.timeline.slice(0, 13)) point.viewersPartial = true;
  for (const point of stream.timeline.slice(60, 73)) point.presenceKnown = false;
  for (const point of stream.timeline.slice(60, 72)) point.viewers = null;
  acc.add(stream, true);
  assert.deepEqual(
    acc.snapshot().slots.map(([key, slot]) => [key, slot.known, slot.viewerMinutes, slot.viewerSum]),
    [
      ['сб:17', 1, 0, 0],
      ['сб:18', 0, 48, 480],
      ['сб:19', 1, 60, 600],
    ],
  );
});
test('viewer clock slots sum disjoint observed visits and messages without borrowing adjacent or estimated minutes', () => {
  const e = engine();
  const p = person('across-hours', 1, '0', 0, 14);
  const observed = (from: number, to: number) => ({
    from: base + from * minute,
    to: base + to * minute,
    kind: 'observed',
  });
  p.intervals = [observed(0, 7), observed(10, 18), observed(70, 84), { ...observed(85, 90), kind: 'estimated' }];
  p.observedMinutes = 29;
  p.messageMinutes = [{ at: base + 121 * minute }];
  e.add(report(0, { duration: 180, people: [p] }), true);
  const slots = e.snapshot().people.find((v) => v.id === p.id)!.slots;
  assert.deepEqual(Object.keys(slots).sort(), ['сб:17', 'сб:19']);
});

test('fractional-offset local hours split broadcast and viewer minutes at the actual hour boundary', () => {
  const acc = new InsightAccumulator(new Map(), 'Asia/Kathmandu');
  acc.add(
    report(0, {
      duration: 60,
      people: [person('under', 0, '0', 14, 29), person('threshold', 0, '0', 15, 30), person('above', 0, '0', 15, 31)],
    }),
    true,
  );
  const { slots, people } = acc.snapshot();
  assert.deepEqual(
    slots.map(([key, row]) => [key, row.minutes]),
    [
      ['сб:19', 15],
      ['сб:20', 45],
    ],
  );
  assert.deepEqual(
    people.map((p) => [p.id, Object.keys(p.slots)]),
    [
      ['under', []],
      ['threshold', ['сб:20']],
      ['above', ['сб:20']],
    ],
  );
});

test('after-midnight donations only qualify as recurrent on three actual local calendar dates', () => {
  const acc = engine(),
    people = [person('a', 0, '100', 0, 20), person('b', 0, '100', 0, 20)];
  const add = (i: number, start: number) =>
    acc.add(
      report(i, { start, duration: 30, people }),
      true,
      people.map((p) => ({ personId: p.id, at: start + 16 * minute })),
    );
  add(0, Date.UTC(2026, 7, 7, 20, 50)); // starts on Friday, donation on Saturday
  add(1, Date.UTC(2026, 7, 7, 21, 30)); // Saturday, again
  add(2, Date.UTC(2026, 7, 8, 21)); // Sunday
  assert.deepEqual(new Map(acc.snapshot().slots).get('сб:0')?.dates, ['2026-08-08']);
  assert.ok(!kinds(acc).has('daily_support_window'));
  add(3, Date.UTC(2026, 7, 9, 21)); // Monday: third distinct date
  assert.ok(kinds(acc).has('daily_support_window'));
});

test('a DST transition inside the local hour neither drops nor invents time for insight slots', () => {
  // Chatham advances at local 02:45 and returns at 03:45, not at a whole local hour.
  for (const [start, expected] of [
    [
      '2026-09-26T13:00Z',
      [
        [1, 15],
        [2, 45],
        [3, 15],
        [4, 60],
        [5, 45],
      ],
    ],
    [
      '2026-04-04T13:00Z',
      [
        [2, 30],
        [3, 105],
        [4, 45],
      ],
    ],
  ] as const) {
    const acc = new InsightAccumulator(new Map(), 'Pacific/Chatham');
    acc.add(report(0, { duration: 180, start: Date.parse(start), people: [] }), true);
    assert.deepEqual(
      acc.snapshot().slots.map(([k, s]) => [Number(k.split(':')[1]), s.minutes]),
      expected,
    );
  }
});
