import { dateTimeFormatter, localBucketEnd } from './date-time-formatter.js';
import type { audienceAnalytics } from './analytics.js';
import { HistoricalInsightCards } from './insight-cards.js';
import { append, decimal, evidence, pct } from './insight-helpers.js';

export type InsightGroup = 'schedule' | 'people' | 'content' | 'support' | 'stream';
export interface InsightEvidence {
  sessionId: string;
  at: number;
  label: string;
}
export interface InsightCard {
  id: string;
  kind: string;
  group: InsightGroup;
  title: string;
  detail: string;
  basis: string;
  action: string;
  score: number;
  personId?: string;
  personName?: string;
  sampleSize: number;
  evidence: InsightEvidence[];
}
type Report = ReturnType<typeof audienceAnalytics>;
interface Visit {
  sessionId: string;
  at: number;
  label: string;
  observed: number;
  messages: number;
  donated: boolean;
}
interface Count {
  donorVisits?: number;
  visits: number;
  evidence: InsightEvidence[];
}
export interface InsightPerson {
  id: string;
  name: string;
  sources: string[];
  firstIndex: number;
  firstCategory: string;
  returned: boolean;
  visits: number;
  observed: number;
  messages: number;
  silent: number;
  donorVisits: number;
  slots: Record<string, Count>;
  categories: Record<string, Count>;
  recent: Visit[];
  money: Record<string, string>;
  chatVisits?: number;
  chatEvidence?: InsightEvidence[];
  supportEvidence?: InsightEvidence[];
}
export interface PeopleMap {
  get(id: string): InsightPerson | undefined;
  set(id: string, value: InsightPerson): void;
  values(): Iterable<InsightPerson>;
}
export interface Slot {
  key: string;
  label: string;
  visits: number;
  known: number;
  viewerSum: number;
  viewerMinutes: number;
  minutes: number;
  donorVisits: number;
  donors: string[];
  dates: string[];
  evidence: InsightEvidence[];
}
export interface Category {
  name: string;
  visits: number;
  known: number;
  minutes: number;
  messages: number;
  viewerSum: number;
  viewerMinutes: number;
  evidence: InsightEvidence[];
}
export interface Stream {
  id: string;
  at: number;
  end: number;
  day: string;
  title: string;
  known: boolean;
  messages: number;
  chatters: number;
  topMessages: number;
  mean: number | null;
  early: number | null;
  late: number | null;
  duration: number;
  categories: string[];
  closed: boolean;
  slots: string[];
  restarts: { before: number; returned: number; at: number }[];
}
export interface InsightState {
  slots: [string, Slot][];
  categories: [string, Category][];
  streams: Stream[];
  people: InsightPerson[];
}
function hit(target: Record<string, Count>, key: string, e: InsightEvidence) {
  const c = target[key] ?? { visits: 0, evidence: [] };
  c.visits++;
  append(c.evidence, e);
  target[key] = c;
}
export type Cohorts = Map<string, { total: number; returned: number; evidence: InsightEvidence[] }>;
export type Money = Map<string, { total: bigint; top: bigint; person: InsightPerson; supporters: number }>;
/** Closed-stream history shared by the per-person cards of one `find` pass. */
interface History {
  focus: Stream | undefined;
  closed: Stream[];
  qualifiedIds: Set<string>;
  recent: Stream[];
  earlier: Stream[];
  eligibleSince: number[];
}
function tallyMoney(money: Money, p: InsightPerson) {
  for (const [currency, n] of Object.entries(p.money)) {
    const amount = BigInt(n);
    if (amount <= 0n) continue;
    const row = money.get(currency) ?? { total: 0n, top: 0n, person: p, supporters: 0 };
    row.total += amount;
    row.supporters += Number(!/^(аноним|anonymous|anon)$/i.test(p.name));
    if (!/^(аноним|anonymous|anon)$/i.test(p.name) && amount > row.top) {
      row.top = amount;
      row.person = p;
    }
    money.set(currency, row);
  }
}
type LocalTime = { day: string; hour: number; date: string; minute: number };
interface SlotSamples {
  minutes: number;
  byDate: Map<string, number>;
  knownMinutes: number;
  viewerMinutes: number;
  viewerSum: number;
}
function completeViewerSample(point: Report['timeline'][number]) {
  return !point.isBreak && point.viewers != null && !point.viewersPartial;
}
function addInsightSlots(
  slots: Map<string, Slot>,
  s: Stream,
  eligible: Map<string, SlotSamples>,
  donorSlots: Map<string, Set<string>>,
  namedDonors: Set<string>,
  e: InsightEvidence,
) {
  const closed = s.closed,
    slotKeys = s.slots;
  const knownSlots = new Set<string>();
  for (const key of slotKeys) {
    const [day, hour] = key.split(':'),
      h = Number(hour),
      { minutes, byDate, knownMinutes, viewerMinutes, viewerSum } = eligible.get(key)!;
    const known = s.known && knownMinutes / minutes >= 0.8;
    const row = slots.get(key) ?? {
      key,
      label: `${day} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`,
      visits: 0,
      known: 0,
      viewerSum: 0,
      viewerMinutes: 0,
      minutes: 0,
      donorVisits: 0,
      donors: [],
      dates: [],
      evidence: [],
    };
    if (closed) {
      row.visits++;
      row.known += Number(known);
      row.minutes += minutes;
      append(row.evidence, e);
      for (const [date, dateMinutes] of byDate)
        if (dateMinutes >= 15 && !row.dates.includes(date)) append(row.dates, date, 4);
      if (viewerMinutes / minutes >= 0.8) {
        row.viewerSum += viewerSum;
        row.viewerMinutes += viewerMinutes;
      }
    }
    if (closed && donorSlots.has(key)) {
      row.donorVisits++;
      for (const person of donorSlots.get(key)!)
        if (namedDonors.has(person) && !row.donors.includes(person)) row.donors.push(person);
    }
    if (known) knownSlots.add(key);
    slots.set(key, row);
  }
  return knownSlots;
}
function addClosedPerson(
  p: Report['audience'][number],
  row: InsightPerson,
  s: Stream,
  windows: Report['activityWindows'],
  streamCount: number,
  present: boolean,
  donated: boolean,
  e: InsightEvidence,
) {
  const closed = s.closed;
  if (closed && present) {
    if (row.firstIndex < 0) {
      row.firstIndex = streamCount - 1;
      const at = Math.min(...p.intervals.map((i) => i.from), ...p.messageMinutes.map((m) => m.at));
      row.firstCategory = windows.find((w) => at >= w.from && at < w.to)?.categoryId ?? '';
    } else if (streamCount - 1 - row.firstIndex <= 3) row.returned = true;
  }
  if (closed) {
    if (p.messages >= 5) {
      row.chatVisits = (row.chatVisits ?? 0) + 1;
      row.chatEvidence ??= [];
      append(row.chatEvidence, e);
    }
    if (donated) {
      row.supportEvidence ??= [];
      append(row.supportEvidence, e);
    }
    row.visits += Number(present);
    row.observed += p.observedMinutes;
    row.messages += p.messages;
    row.donorVisits += Number(donated);
    row.silent += Number(p.observedMinutes >= 30 && p.messages === 0 && s.known);
    for (const [currency, n] of Object.entries(p.donations))
      row.money[currency] = (BigInt(row.money[currency] ?? '0') + BigInt(n)).toString();
  }
}
function addKnownPerson(
  localTime: (at: number) => LocalTime,
  p: Report['audience'][number],
  row: InsightPerson,
  s: Stream,
  windows: Report['activityWindows'],
  knownSlots: Set<string>,
  donorSlots: Map<string, Set<string>>,
  e: InsightEvidence,
) {
  const minuteAt = (at: number) => localTime(at).minute;
  if (knownSlots.size) {
    // A viewer's visits are the same for every candidate hour. Bucket once,
    // rather than walking the entire visit history again for each hour.
    const observedBySlot = new Map<string, number>(),
      wroteIn = new Set<string>();
    for (const span of p.intervals) {
      if (span.kind !== 'observed') continue;
      for (let at = span.from; at < span.to;) {
        const local = localTime(at),
          end = localBucketEnd(at, span.to, local.minute, 60, minuteAt),
          key = `${local.day}:${local.hour}`;
        observedBySlot.set(key, (observedBySlot.get(key) ?? 0) + (end - at) / 60000);
        at = end;
      }
    }
    for (const message of p.messageMinutes) {
      const local = localTime(message.at);
      wroteIn.add(`${local.day}:${local.hour}`);
    }
    for (const key of knownSlots) {
      if ((observedBySlot.get(key) ?? 0) >= 15 || wroteIn.has(key)) {
        hit(row.slots, key, e);
        if (donorSlots.get(key)?.has(p.id)) row.slots[key]!.donorVisits = (row.slots[key]!.donorVisits ?? 0) + 1;
      }
    }
  }
  addKnownPersonCategories(p, row, s, windows, e);
}
function addKnownPersonCategories(
  p: Report['audience'][number],
  row: InsightPerson,
  s: Stream,
  windows: Report['activityWindows'],
  e: InsightEvidence,
) {
  for (const key of s.categories) {
    const spans = windows.filter((w) => w.categoryId === key);
    const minutes = p.intervals
      .filter((i) => i.kind === 'observed')
      .reduce(
        (n, i) =>
          n + spans.reduce((m, w) => m + Math.max(0, Math.min(i.to, w.to) - Math.max(i.from, w.from)) / 60000, 0),
        0,
      );
    if (minutes >= 5 || p.messageMinutes.some((m) => spans.some((w) => m.at >= w.from && m.at < w.to)))
      hit(row.categories, key, e);
  }
}
function mergeVisitCounts(target: Record<string, Count>, source: Record<string, Count>) {
  for (const [key, value] of Object.entries(source)) {
    const prior = target[key];
    if (!prior) {
      target[key] = structuredClone(value);
      continue;
    }
    prior.visits += value.visits;
    prior.evidence = [...prior.evidence, ...value.evidence].slice(0, 8);
    if (value.donorVisits !== undefined) prior.donorVisits = (prior.donorVisits ?? 0) + value.donorVisits;
  }
}
function mergePersonHistory(row: InsightPerson, input: InsightPerson, offset: number) {
  row.name = input.name;
  row.sources = [...new Set([...row.sources, ...input.sources])];
  if (input.firstIndex >= 0) {
    const first = input.firstIndex + offset;
    if (row.firstIndex < 0) {
      row.firstIndex = first;
      row.firstCategory = input.firstCategory;
      row.returned = input.returned;
    } else row.returned ||= first - row.firstIndex <= 3;
  }
  for (const field of ['visits', 'observed', 'messages', 'silent', 'donorVisits'] as const) row[field] += input[field];
  if (input.chatVisits !== undefined) row.chatVisits = (row.chatVisits ?? 0) + input.chatVisits;
  for (const field of ['chatEvidence', 'supportEvidence'] as const)
    if (input[field]) row[field] = [...(row[field] ?? []), ...input[field]].slice(0, 8);
  mergeVisitCounts(row.slots, input.slots);
  mergeVisitCounts(row.categories, input.categories);
  for (const [currency, n] of Object.entries(input.money))
    row.money[currency] = (BigInt(row.money[currency] ?? '0') + BigInt(n)).toString();
  row.recent = [...row.recent, ...input.recent].slice(-12);
}
/** Only already-computed stream reports are consumed. Per-person state is held in the
 * existing file-backed workspace. Donation timestamps use one indexed stream query.
 * No new permanent facts are written. */
export class InsightAccumulator {
  private slots = new Map<string, Slot>();
  private categories = new Map<string, Category>();
  private streams: Stream[] = [];
  private clock: Intl.DateTimeFormat;
  private clocks = new Map<number, LocalTime>();
  constructor(
    private people: PeopleMap,
    readonly timezone = 'Europe/Moscow',
    private focus = '',
  ) {
    this.clock = dateTimeFormatter('ru-RU', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hourCycle: 'h23',
    });
  }
  private local(at: number) {
    const key = Math.floor(at / 60000),
      cached = this.clocks.get(key);
    if (cached) return cached;
    const p = Object.fromEntries(this.clock.formatToParts(at).map((p) => [p.type, p.value]));
    const value = {
      day: p.weekday!,
      hour: Number(p.hour),
      date: `${p.year}-${p.month}-${p.day}`,
      minute: 60 * Number(p.hour) + Number(p.minute),
    };
    this.clocks.set(key, value);
    return value;
  }
  add(report: Report, chatComplete: boolean, tips: { personId: string; at: number }[] = []) {
    this.clocks.clear();
    const stream = report.streamComparison[0];
    if (!stream || !stream.durationMs) return;
    const { s, timeline } = this.createStream(report, stream, chatComplete);
    this.streams.push(s);
    this.addRestarts(report, s);
    const { donorSlots, namedDonors } = this.donorSlots(report, tips);
    const eligible = this.eligibleSlots(report);
    s.slots = [...eligible].filter(([, slot]) => slot.minutes >= 15).map(([key]) => key);
    const e = evidence(s);
    const knownSlots = addInsightSlots(this.slots, s, eligible, donorSlots, namedDonors, e);
    this.addCategories(report, s, timeline, chatComplete, e);
    this.addPeople(report, s, knownSlots, donorSlots, e);
  }
  private createStream(report: Report, stream: Report['streamComparison'][number], chatComplete: boolean) {
    const viewerMetric = stream.viewers[report.filters.source === 'all' ? 'all' : report.filters.source];
    const duration = stream.durationMs / 60000,
      knownMinutes = report.timeline.filter((p) => p.presenceKnown && !p.isBreak).length;
    const known = report.filters.source !== 'youtube' && knownMinutes / duration >= 0.8;
    const timeline = report.timeline.filter(completeViewerSample);
    const edge = (from: number, to: number) => {
      const points = timeline.filter((p) => p.at >= from && p.at < to);
      return points.length >= 20 ? points.reduce((n, p) => n + p.viewers!, 0) / points.length : null;
    };
    const s: Stream = {
      id: stream.id,
      at: stream.startedAt,
      end: stream.endedAt,
      day: this.local(stream.startedAt).day,
      title: stream.title || 'Эфир',
      known: known && chatComplete,
      messages: stream.messages,
      chatters: report.audience.filter((p) => p.messages > 0).length,
      topMessages: Math.max(0, ...report.audience.map((p) => p.messages)),
      mean: viewerMetric.coverageRatio != null && viewerMetric.coverageRatio >= 0.8 ? viewerMetric.mean : null,
      early: edge(stream.startedAt, stream.startedAt + 30 * 60000),
      late: edge(stream.endedAt - 30 * 60000, stream.endedAt),
      duration,
      categories: report.categories.filter((c) => c.id && c.minutes >= 15).map((c) => c.id),
      closed: report.sessions.every((session) => session.ended_at_ms !== null),
      slots: [],
      restarts: [],
    };
    return { s, timeline };
  }
  private addRestarts(report: Report, s: Stream) {
    const beforePause = (at: number) =>
      report.audience.filter((p) =>
        p.intervals.some((i) => i.kind === 'observed' && i.from < at && i.to > at - 5 * 60000),
      );
    if (s.known)
      for (const pause of report.breaks ?? []) {
        const before = beforePause(pause.from),
          returned = before.filter((p) =>
            p.intervals.some((i) => i.kind === 'observed' && i.from < pause.to + 15 * 60000 && i.to > pause.to),
          );
        if (before.length >= 3 && s.end >= pause.to + 15 * 60000)
          s.restarts.push({ before: before.length, returned: returned.length, at: pause.to });
      }
  }
  private donorSlots(report: Report, tips: { personId: string; at: number }[]) {
    const windows = report.activityWindows;
    const donorSlots = new Map<string, Set<string>>();
    const donorIds = new Set(
        report.audience.filter((p) => Object.values(p.donations).some((n) => BigInt(n) > 0n)).map((p) => p.id),
      ),
      namedDonors = new Set(report.audience.filter((p) => !/^(аноним|anonymous|anon)$/i.test(p.name)).map((p) => p.id));
    for (const tip of tips) {
      if (!donorIds.has(tip.personId) || !windows.some((w) => tip.at >= w.from && tip.at < w.to)) continue;
      const local = this.local(tip.at),
        key = `${local.day}:${local.hour}`,
        ids = donorSlots.get(key) ?? new Set<string>();
      ids.add(tip.personId);
      donorSlots.set(key, ids);
    }
    return { donorSlots, namedDonors };
  }
  private eligibleSlots(report: Report) {
    const minuteAt = (at: number) => this.local(at).minute;
    const eligible = new Map<string, SlotSamples>();
    for (const w of report.activityWindows)
      for (let at = w.from; at < w.to;) {
        const local = this.local(at),
          end = localBucketEnd(at, w.to, local.minute, 60, minuteAt),
          key = `${local.day}:${local.hour}`,
          minutes = (end - at) / 60000,
          slot = eligible.get(key) ?? {
            minutes: 0,
            byDate: new Map<string, number>(),
            knownMinutes: 0,
            viewerMinutes: 0,
            viewerSum: 0,
          };
        slot.minutes += minutes;
        slot.byDate.set(local.date, (slot.byDate.get(local.date) ?? 0) + minutes);
        eligible.set(key, slot);
        at = end;
      }
    for (const point of report.timeline) {
      const local = this.local(point.at);
      const slot = eligible.get(`${local.day}:${local.hour}`);
      if (!slot) continue;
      if (point.presenceKnown) slot.knownMinutes++;
      if (completeViewerSample(point)) {
        slot.viewerSum += point.viewers!;
        slot.viewerMinutes++;
      }
    }
    return eligible;
  }
  private addCategories(
    report: Report,
    s: Stream,
    timeline: Report['timeline'],
    chatComplete: boolean,
    e: InsightEvidence,
  ) {
    const closed = s.closed,
      windows = report.activityWindows;
    for (const c of report.categories) {
      if (!c.id || c.minutes < 15) continue;
      const row = this.categories.get(c.id) ?? {
        name: c.name,
        visits: 0,
        known: 0,
        minutes: 0,
        messages: 0,
        viewerSum: 0,
        viewerMinutes: 0,
        evidence: [],
      };
      if (closed) {
        row.visits++;
        row.known += Number(s.known);
        row.minutes += c.minutes;
        row.messages += chatComplete ? c.messages : 0;
        append(row.evidence, e);
        const points = timeline.filter((p) =>
          windows.some((w) => w.categoryId === c.id && p.at >= w.from && p.at < w.to),
        );
        if (points.length / c.minutes >= 0.8) {
          row.viewerSum += points.reduce((n, p) => n + p.viewers!, 0);
          row.viewerMinutes += points.length;
        }
      }
      this.categories.set(c.id, row);
    }
  }
  private addPeople(
    report: Report,
    s: Stream,
    knownSlots: Set<string>,
    donorSlots: Map<string, Set<string>>,
    e: InsightEvidence,
  ) {
    const closed = s.closed,
      windows = report.activityWindows;
    for (const p of report.audience) {
      const present = p.observedMinutes >= 5 || p.messages > 0,
        donated = Object.values(p.donations).some((n) => BigInt(n) > 0n);
      if (!present && !donated) continue;
      const row: InsightPerson = this.people.get(p.id) ?? {
        id: p.id,
        name: p.name,
        sources: p.sources,
        firstIndex: -1,
        firstCategory: '',
        returned: false,
        visits: 0,
        observed: 0,
        messages: 0,
        silent: 0,
        donorVisits: 0,
        slots: {},
        categories: {},
        recent: [],
        money: {},
      };
      row.name = p.name;
      row.sources = [...new Set([...row.sources, ...p.sources])];
      addClosedPerson(p, row, s, windows, this.streams.length, present, donated, e);
      if (closed && s.known) addKnownPerson((at) => this.local(at), p, row, s, windows, knownSlots, donorSlots, e);
      row.recent.push({
        sessionId: s.id,
        at: s.at,
        label: s.title,
        observed: p.observedMinutes,
        messages: p.messages,
        donated,
      });
      row.recent = row.recent.slice(-12);
      this.people.set(p.id, row);
    }
  }
  /** Neutral, associative state. Reusing it never replays old minute samples. */
  snapshot(): InsightState {
    return {
      slots: [...this.slots],
      categories: [...this.categories],
      streams: this.streams,
      people: [...this.people.values()],
    };
  }
  append(state: InsightState) {
    const offset = this.streams.length;
    for (const [key, input] of state.slots) {
      const row = this.slots.get(key);
      if (!row) {
        this.slots.set(key, structuredClone(input));
        continue;
      }
      for (const field of ['visits', 'known', 'viewerSum', 'viewerMinutes', 'minutes', 'donorVisits'] as const)
        row[field] += input[field];
      row.donors = [...new Set([...row.donors, ...input.donors])];
      row.dates = [...new Set([...row.dates, ...input.dates])].slice(0, 4);
      row.evidence = [...row.evidence, ...input.evidence].slice(0, 8);
    }
    for (const [key, input] of state.categories) {
      const row = this.categories.get(key);
      if (!row) {
        this.categories.set(key, structuredClone(input));
        continue;
      }
      for (const field of ['visits', 'known', 'minutes', 'messages', 'viewerSum', 'viewerMinutes'] as const)
        row[field] += input[field];
      row.evidence = [...row.evidence, ...input.evidence].slice(0, 8);
    }
    for (const input of state.people) {
      const row = this.people.get(input.id);
      if (!row) {
        this.people.set(input.id, {
          ...structuredClone(input),
          firstIndex: input.firstIndex < 0 ? -1 : input.firstIndex + offset,
        });
        continue;
      }
      mergePersonHistory(row, input, offset);
      this.people.set(row.id, row);
    }
    this.streams.push(...state.streams);
  }
  *find(): Generator<InsightCard | undefined> {
    const cards = new HistoricalInsightCards(this.people, this.slots, this.categories, this.streams, (at) =>
      this.local(at),
    );
    const focus = this.streams.find((s) => s.id === this.focus),
      closed = this.streams.filter((s) => s.closed);
    const cohorts: Cohorts = new Map();
    const money: Money = new Map();
    const qualified = closed.filter((s) => s.known),
      qualifiedIds = new Set(qualified.map((s) => s.id)),
      recent = qualified.slice(-5),
      earlier = qualified.filter((s) => !recent.includes(s)).slice(-7);
    const eligibleSince = Array(this.streams.length + 1).fill(0) as number[];
    for (let i = this.streams.length - 1; i >= 0; i--)
      eligibleSince[i] = eligibleSince[i + 1]! + Number(this.streams[i]!.closed && this.streams[i]!.known);
    const history: History = { focus, closed, qualifiedIds, recent, earlier, eligibleSince };
    for (const p of this.people.values()) {
      tallyMoney(money, p);
      cards.tallyCohort(cohorts, p);
      yield* this.personCards(p, history, cards);
      yield undefined; // Let the report worker yield even when no pattern matches.
    }
    yield* cards.supportCards(money, focus);
    yield* cards.categoryReturnCards(cohorts, focus);
    const reliable = [...this.slots.values()].filter(
      (s) => s.visits >= 4 && s.dates.length >= 3 && s.viewerMinutes >= s.minutes * 0.8,
    );
    yield* cards.slotCards(reliable, focus);
    yield* cards.dailyCards(reliable, focus);
    yield* cards.categoryCards(focus);
    yield* cards.closedStreamCards(closed, focus);
    yield* cards.streamCards(closed, focus);
  }
  /** Cards about one person, in the order the report has always listed them. */
  private *personCards(p: InsightPerson, history: History, cards: HistoricalInsightCards): Generator<InsightCard> {
    const { focus } = history;
    const relevant = !focus || p.recent.some((v) => v.sessionId === focus.id),
      proof = p.recent.map((v) => ({ sessionId: v.sessionId, at: v.at, label: v.label }));
    yield* this.silentRegularCards(p, relevant, proof, history.eligibleSince, cards);
    yield* this.personScheduleCards(p, relevant, cards);
    yield* this.personCategoryCards(p, relevant, cards);
    yield* this.missingRegularCards(p, history, cards);
    yield* this.becameSilentCards(p, relevant, history.qualifiedIds, cards);
    yield* this.returnAfterGapCards(p, focus, cards);
    yield* this.recurringContributionCards(p, history, cards);
  }
  private *silentRegularCards(
    p: InsightPerson,
    relevant: boolean,
    proof: InsightEvidence[],
    eligibleSince: number[],
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    if (
      relevant &&
      p.silent >= 4 &&
      (p.donorVisits >= 2 || p.silent / Math.max(1, eligibleSince[p.firstIndex] ?? 0) >= 0.6) &&
      p.observed >= 120 &&
      p.messages <= Math.max(2, p.visits * 0.2)
    )
      yield cards.card(
        'silent_regular',
        p.donorVisits >= 2 ? 'support' : 'people',
        p.donorVisits >= 2 ? 'Молчаливый участник поддерживает канал' : 'Постоянное присутствие без сообщений',
        `${p.name}: ${p.silent} эфиров с присутствием от 30 минут без сообщений; всего ${p.messages} сообщений.${p.donorVisits >= 2 ? ` Донаты на ${p.donorVisits} эфирах.` : ''}`,
        'Полные опросы Twitch и история сообщений. Для молчаливого ядра нужна регулярность после первого наблюдения; редкие молчаливые донатеры выделяются отдельно. Присутствие в чате не доказывает просмотр видео.',
        'Учитывай этого участника при оценке ядра, даже если он почти не пишет.',
        70 + p.donorVisits,
        p.visits,
        proof,
        p.id,
      );
  }
  private *personScheduleCards(
    p: InsightPerson,
    relevant: boolean,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    for (const [key, c] of Object.entries(p.slots)) {
      const slot = this.slots.get(key)!;
      if (!relevant || c.visits < 4 || slot.known < 5 || c.visits / slot.known < 0.8 || slot.dates.length < 3) continue;
      const otherKnown = [...this.slots.values()].filter((x) => x.key !== key).reduce((n, x) => n + x.known, 0),
        otherVisits = Object.entries(p.slots)
          .filter(([k]) => k !== key)
          .reduce((n, [, v]) => n + v.visits, 0);
      if (otherKnown < 5 || otherVisits / otherKnown >= c.visits / slot.known - 0.3) continue;
      yield cards.card(
        'person_schedule',
        p.donorVisits >= 2 ? 'support' : 'schedule',
        `${p.name} · привычное время`,
        `${slot.label}: присутствие на ${c.visits} из ${slot.known} эфиров с полными данными.${p.donorVisits >= 2 ? ` Донатил именно в этом окне на ${c.donorVisits ?? 0} эфирах; всего поддерживал ${p.donorVisits} эфиров за период.` : ''}`,
        `В других часовых окнах — ${otherVisits} из ${otherKnown} наблюдений. Сравниваются только часы, когда шёл эфир; один эфир может попадать в несколько окон.`,
        'Учитывай это время при планировании. Донаты в будущем не гарантированы.',
        80 + p.donorVisits,
        c.visits,
        c.evidence,
        p.id,
      );
    }
  }
  private *personCategoryCards(
    p: InsightPerson,
    relevant: boolean,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    for (const [key, c] of Object.entries(p.categories)) {
      const category = this.categories.get(key)!;
      const others = [...this.categories].filter(([k]) => k !== key),
        eligible = others.reduce((n, [, x]) => n + x.known, 0),
        visits = Object.entries(p.categories)
          .filter(([k]) => k !== key)
          .reduce((n, [, x]) => n + x.visits, 0);
      if (
        relevant &&
        category.known >= 5 &&
        c.visits >= 4 &&
        c.visits / category.known >= 0.8 &&
        eligible >= 5 &&
        visits / eligible <= 0.3
      )
        yield cards.card(
          'person_category',
          'content',
          `${p.name} чаще приходит на ${category.name}`,
          `Присутствовал на ${c.visits} из ${category.known} эфиров этой категории; в других категориях — ${visits} из ${eligible} наблюдений.`,
          'Учитываются отрезки категории от 15 минут и эфиры с полными данными Twitch. Смешанный эфир может входить в обе группы.',
          'При смене игры учитывай, что часть аудитории приходит ради конкретного контента.',
          75,
          c.visits,
          c.evidence,
          p.id,
        );
    }
  }
  private *missingRegularCards(
    p: InsightPerson,
    { focus, recent, earlier }: History,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    const last = p.recent.at(-1),
      hits = earlier.filter((s) => p.recent.some((v) => v.sessionId === s.id && v.observed >= 5));
    if (
      !focus &&
      last &&
      recent.length === 5 &&
      earlier.length >= 5 &&
      hits.length >= 4 &&
      hits.length / earlier.length >= 0.6 &&
      recent.filter((s) => s.slots.some((key) => (p.slots[key]?.visits ?? 0) >= 4)).length >= 3 &&
      !recent.some((s) => p.recent.some((v) => v.sessionId === s.id))
    )
      yield cards.card(
        'missing_regular',
        'people',
        `${p.name} перестал появляться`,
        `${hits.length} посещений из ${earlier.length} предыдущих наблюдаемых эфиров, затем пропущены последние пять.`,
        'Пять завершённых эфиров с полными данными Twitch. Это отсутствие в чате, а не доказанный уход с канала.',
        'Открой историю участника и проверь, не изменились ли расписание или категория.',
        85,
        recent.length,
        recent.map(evidence),
        p.id,
      );
  }
  private *becameSilentCards(
    p: InsightPerson,
    relevant: boolean,
    qualifiedIds: Set<string>,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    const visits = p.recent.filter((v) => qualifiedIds.has(v.sessionId)),
      before = visits.slice(-6, -3),
      after = visits.slice(-3);
    if (
      relevant &&
      before.length === 3 &&
      after.length === 3 &&
      before.every((v) => v.messages >= 5) &&
      after.every((v) => v.observed >= 15 && v.messages === 0)
    )
      yield cards.card(
        'became_silent',
        'people',
        `${p.name} стал участвовать молча`,
        'На трёх предыдущих посещениях писал не менее пяти сообщений; на последних трёх присутствовал от 15 минут без сообщений.',
        'Шесть посещённых эфиров с полными опросами и без известных разрывов сбора.',
        'Человек продолжает присутствовать: снижение сообщений не равно потере участника.',
        80,
        6,
        visits.slice(-6).map((v) => ({ sessionId: v.sessionId, at: v.at, label: v.label })),
        p.id,
      );
  }
  private *returnAfterGapCards(
    p: InsightPerson,
    focus: Stream | undefined,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    if (focus) {
      const current = p.recent.find((v) => v.sessionId === focus.id),
        prior = p.recent.filter((v) => v.at < focus.at).at(-1);
      if (current && prior && focus.at - prior.at >= 14 * 86400000)
        yield cards.card(
          'return_after_gap',
          'people',
          `${p.name} вернулся после перерыва`,
          `Предыдущее известное участие было ${Math.floor((focus.at - prior.at) / 86400000)} дней назад.`,
          'Сообщения или наблюдения Twitch в пределах истории сравнения.',
          'Возвращение давнего участника может быть незаметно в общих счётчиках.',
          65,
          2,
          [{ sessionId: prior.sessionId, at: prior.at, label: prior.label }, evidence(focus)],
          p.id,
        );
    }
  }
  private *recurringContributionCards(
    p: InsightPerson,
    { focus, closed }: History,
    cards: HistoricalInsightCards,
  ): Generator<InsightCard> {
    const chatVisits = p.chatVisits ?? 0,
      proofs = { chat: p.chatEvidence ?? [], support: p.supportEvidence ?? [] };
    if (!focus && chatVisits >= 3 && chatVisits / Math.max(1, closed.length) >= 0.6)
      yield cards.card(
        'chat_regular',
        'people',
        `${p.name} поддерживает разговор`,
        `${chatVisits} из ${closed.length} эфиров: не менее пяти сообщений. Всего за период — ${p.messages} сообщений.`,
        'Подтверждённые сообщения за выбранный период. Пропуски сбора могут уменьшать число найденных посещений.',
        '',
        65,
        chatVisits,
        proofs.chat,
        p.id,
      );
    if (!focus && p.donorVisits >= 3)
      yield cards.card(
        'repeat_support',
        'support',
        `${p.name} поддерживает повторно`,
        `Донаты на ${p.donorVisits} разных эфирах за выбранный период.${p.messages === 0 ? ' При этом сообщений в чате не найдено.' : ''}`,
        'Установленные связи аккаунтов; суммы разных валют не складываются.',
        '',
        75,
        p.donorVisits,
        proofs.support,
        p.id,
      );
  }
}

/** Facts confined to one broadcast. No historical report is consulted. */
export function streamInsights(report: Report, timezone = 'Europe/Moscow'): InsightCard[] {
  const stream = report.streamComparison[0];
  if (!stream) return [];
  const cards: InsightCard[] = [],
    clock = dateTimeFormatter('ru-RU', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
  const add = (kind: string, title: string, detail: string, basis: string, at: number, score = 70) =>
    cards.push({
      id: `${stream.id}:${kind}:${at}`,
      kind,
      group: 'stream',
      title,
      detail,
      basis,
      action: '',
      score,
      sampleSize: 1,
      evidence: [{ sessionId: stream.id, at, label: stream.title || 'Эфир' }],
    });
  const timeline = report.timeline.filter((p) => !p.isBreak),
    windows = new Map<number, typeof timeline>();
  for (const point of timeline) {
    const at = Math.floor(point.at / 900000) * 900000,
      row = windows.get(at) ?? [];
    row.push(point);
    windows.set(at, row);
  }
  const complete = [...windows].filter(([, p]) => p.length === 15),
    total = timeline.reduce((n, p) => n + p.messages, 0);
  const peaks = complete
      .map(([at, p]) => ({ at, count: p.reduce((n, p) => n + p.messages, 0) }))
      .sort((a, b) => b.count - a.count),
    peak = peaks[0];
  if (peak && total >= 30 && peak.count >= 10 && peak.count / total >= 0.2 && timeline.length >= 45)
    add(
      'chat_peak',
      'Самые оживлённые 15 минут',
      `${clock.format(peak.at)}–${clock.format(peak.at + 900000)}: ${peak.count} сообщений — ${pct(peak.count, total)}% всего чата за эфир.`,
      `${total} сообщений за эфир. Сравниваются полные отрезки по 15 минут; это активность чата, а не число зрителей.`,
      peak.at,
      80,
    );
  const viewerWindows = complete
    .filter(([, p]) => p.every((p) => p.viewers !== null && !p.viewersPartial))
    .map(([at, p]) => ({ at, mean: p.reduce((n, p) => n + p.viewers!, 0) / 15 }));
  const top = [...viewerWindows].sort((a, b) => b.mean - a.mean)[0],
    mean = viewerWindows.length ? viewerWindows.reduce((n, p) => n + p.mean, 0) / viewerWindows.length : 0;
  if (top && viewerWindows.length >= 3 && top.mean >= mean * 1.25 && top.mean - mean >= 2)
    add(
      'viewer_peak',
      'Пик аудитории держался четверть часа',
      `${clock.format(top.at)}–${clock.format(top.at + 900000)}: в среднем ${decimal(top.mean)} зрителя; в остальных измеренных отрезках эфира — ${decimal((mean * viewerWindows.length - top.mean) / (viewerWindows.length - 1))}.`,
      'Только полные замеры всех выбранных площадок, без перерывов и частично известных сумм.',
      top.at,
      85,
    );
  const people = report.audience,
    topWriter = [...people].sort((a, b) => b.messages - a.messages)[0],
    chatters = people.filter((p) => p.messages > 0).length;
  if (topWriter && total >= 30 && chatters >= 3 && topWriter.messages / total >= 0.6) {
    add(
      'chat_concentration',
      'Большая часть чата — один человек',
      `${topWriter.name} написал ${pct(topWriter.messages, total)}% сообщений; всего в чате участвовали ${chatters} человек.`,
      `${topWriter.messages} из ${total} сообщений этого эфира.`,
      stream.startedAt,
    );
    Object.assign(cards.at(-1)!, { personId: topWriter.id, personName: topWriter.name });
  }
  const quiet = people.filter(
    (p) => p.observedMinutes >= 30 && p.messages === 0 && !/^(аноним|anonymous|anon)$/i.test(p.name),
  );
  if (quiet.length && timeline.length >= 30) {
    const names = quiet
      .slice(0, 3)
      .map((p) => p.name)
      .join(', ');
    add(
      'quiet_presence',
      'Долгое присутствие без сообщений',
      `${names}${quiet.length > 3 ? ` и ещё ${quiet.length - 3}` : ''}: не менее 30 наблюдаемых минут без зафиксированных сообщений в этом эфире.`,
      'Имена из опросов Twitch. Присутствие в чате не доказывает просмотр видео; это не вывод о регулярности.',
      stream.startedAt,
      60,
    );
  }
  const before = (at: number) =>
    people.filter((p) => p.intervals.some((i) => i.kind === 'observed' && i.from < at && i.to > at - 300000));
  for (const pause of report.breaks ?? []) {
    const previous = before(pause.from),
      returned = previous.filter((p) =>
        p.intervals.some((i) => i.kind === 'observed' && i.from < pause.to + 900000 && i.to > pause.to),
      );
    if (
      previous.length >= 3 &&
      stream.endedAt >= pause.to + 900000 &&
      timeline.filter((p) => p.presenceKnown && p.at >= pause.to && p.at < pause.to + 900000).length >= 12
    )
      add(
        'restart_return',
        'Участники после перезапуска',
        `В первые 15 минут снова замечены ${returned.length} из ${previous.length} участников, присутствовавших перед перерывом в ${clock.format(pause.from)}.`,
        'Сопоставлены наблюдения Twitch за пять минут до перерыва и первые 15 минут после него.',
        pause.to,
        80,
      );
  }
  return cards.sort((a, b) => b.score - a.score);
}
