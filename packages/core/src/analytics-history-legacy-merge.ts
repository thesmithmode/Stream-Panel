import type Database from 'better-sqlite3';
import type { InsightAccumulator } from './insights.js';
import { coreSessions } from './core-classification.js';
import { unionSpans } from './analytics.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { Report, Person, Session, Category, Hour, ClockBucket } from './analytics-history-presentation.js';
const sumMoney = (target: Record<string, string>, input: Record<string, string>) => {
  for (const [currency, amount] of Object.entries(input))
    target[currency] = (BigInt(target[currency] ?? '0') + BigInt(amount)).toString();
};
export function mergePeople(report: Report, people: AnalyticsWorkspace<Person>['people']) {
  for (const person of report.audience) {
    let row = people.get(person.id);
    if (!row) {
      row = {
        ...person,
        sessionCount: 0,
        attendanceCount: 0,
        coreAttendanceCount: 0,
        coreSessionIds: [],
        sessionIds: [],
        attendanceSessionIds: [],
        intervals: [],
        messageMinutes: [],
        messageCounts: [],
        messages: 0,
        observedMinutes: 0,
        estimatedChatMinutes: 0,
        donations: {},
        visits: 0,
        activityMinutes: 0,
        arrivalHours: [],
      };
    }
    row.messages += person.messages;
    row.visits += person.visits;
    for (const span of person.intervals) {
      const minutes = (span.to - span.from) / 60000;
      if (span.kind === 'observed') row.observedMinutes += minutes;
      else row.estimatedChatMinutes += minutes;
    }
    row.activityMinutes += unionSpans(person.intervals.map((span) => ({ ...span, kind: 'observed' as const }))).reduce(
      (n, span) => n + (span.to - span.from) / 60000,
      0,
    );
    row.sources = [...new Set([...row.sources, ...person.sources])];
    row.accounts = [
      ...new Map([...row.accounts, ...person.accounts].map((a) => [a.source + ':' + a.name, a])).values(),
    ];
    row.sessionCount += person.sessionIds.length;
    row.attendanceCount += person.attendanceSessionIds.length;
    Object.assign(
      row,
      coreSessions(
        [...row.coreSessionIds, ...person.coreSessionIds],
        row.coreAttendanceCount + person.coreSessionIds.length,
      ),
    );
    row.sessionIds = [...row.sessionIds, ...person.sessionIds].slice(-100);
    row.attendanceSessionIds = [...row.attendanceSessionIds, ...person.attendanceSessionIds].slice(-100);
    sumMoney(row.donations, person.donations);
    row.intervals = [...row.intervals, ...person.intervals].slice(-100);
    row.messageMinutes = [...row.messageMinutes, ...person.messageMinutes].slice(-100);
    for (const arrival of person.arrivalHours) {
      let prior = row.arrivalHours.find((a) => a.day === arrival.day && a.hour === arrival.hour);
      if (!prior) {
        prior = { ...arrival, visits: 0 };
        row.arrivalHours.push(prior);
      }
      prior.visits += arrival.visits;
    }
    people.set(person.id, row);
  }
}
export function mergeCategories(
  report: Report,
  categoryRows: Map<string, Category>,
  workspace: AnalyticsWorkspace<Person>,
) {
  for (const category of report.categories) {
    let row = categoryRows.get(category.id);
    if (!row) {
      row = {
        ...category,
        minutes: 0,
        messages: 0,
        observedMinutes: 0,
        observedKnownMinutes: 0,
        botObserved: 0,
        botEstimated: 0,
        botMessages: 0,
        botViewersTotal: 0,
        viewerTotal: 0,
        viewerKnownMinutes: 0,
        viewerPartialMinutes: 0,
        estimatedChatMinutes: 0,
        sessions: 0,
        donationCount: 0,
        donationTotals: {},
      };
      categoryRows.set(category.id, row);
    }
    for (const field of ['botObserved', 'botEstimated', 'botMessages', 'botViewersTotal'] as const)
      row[field] = (row[field] ?? 0) + (category[field] ?? 0);
    for (const key of [
      'minutes',
      'messages',
      'observedMinutes',
      'observedKnownMinutes',
      'estimatedChatMinutes',
      'viewerTotal',
      'viewerKnownMinutes',
      'viewerPartialMinutes',
      'sessions',
      'donationCount',
    ] as const)
      row[key] += category[key];
    sumMoney(row.donationTotals, category.donationTotals);
    for (const person of report.audience)
      if (
        person.intervals.some((span) =>
          report.activityWindows.some(
            (w) => w.categoryId === category.id && w.session === span.session && w.from < span.to && w.to > span.from,
          ),
        ) ||
        person.messageMinutes.some((m) =>
          report.activityWindows.some(
            (w) => w.categoryId === category.id && w.session === m.session && m.at >= w.from && m.at < w.to,
          ),
        )
      )
        workspace.categoryPerson(category.id, person.id);
  }
}
export function mergeHours(report: Report, hours: Map<string, Hour>) {
  for (const cell of report.hours) {
    const key = cell.day + ':' + cell.hour;
    let row = hours.get(key);
    if (!row) {
      row = {
        ...cell,
        observed: 0,
        estimated: 0,
        messages: 0,
        sampleMinutes: 0,
        observedKnownMinutes: 0,
        viewersTotal: 0,
        viewerSamples: 0,
        botObserved: 0,
        botEstimated: 0,
        botMessages: 0,
        botViewersTotal: 0,
        knownViewersTotal: 0,
        knownViewerSamples: 0,
        viewerPartialMinutes: 0,
        donationCount: 0,
        donationTotals: {},
      };
      hours.set(key, row);
    }
    for (const field of ['botObserved', 'botEstimated', 'botMessages', 'botViewersTotal'] as const)
      row[field] = (row[field] ?? 0) + (cell[field] ?? 0);
    for (const field of ['knownViewersTotal', 'knownViewerSamples', 'viewerPartialMinutes'] as const)
      row[field] = (row[field] ?? 0) + (cell[field] ?? 0);
    for (const field of [
      'observed',
      'estimated',
      'messages',
      'sampleMinutes',
      'observedKnownMinutes',
      'viewersTotal',
      'viewerSamples',
      'donationCount',
    ] as const)
      row[field] += cell[field];
    sumMoney(row.donationTotals, cell.donationTotals);
  }
}
export function mergeClockBuckets(report: Report, clockRows: Map<string, ClockBucket>) {
  for (const bucket of report.clockBuckets ?? []) {
    const key = `${bucket.day}:${bucket.resolution}:${bucket.minute}`;
    let row = clockRows.get(key);
    if (!row) {
      row = { ...bucket, streams: 0, airtimeMs: 0, personTimeMs: 0, people: [] };
      clockRows.set(key, row);
    }
    row.streams += bucket.streams;
    row.airtimeMs += bucket.airtimeMs;
    row.personTimeMs += bucket.personTimeMs;
  }
}

export function addLegacyInsights(
  statement: (sql: string) => Database.Statement,
  insightBuilder: InsightAccumulator,
  report: Report,
  session: Session,
) {
  const start = report.activityWindows[0]?.from ?? session.started_at_ms,
    end = report.activityWindows.at(-1)?.to ?? start;
  const recording = statement('SELECT recording_started_at_ms AS start FROM sessions WHERE id=?').get(session.id) as {
    start: number;
  };
  const gaps = statement(
    "SELECT 1 FROM collection_gaps WHERE source IN('twitch','youtube') AND started_at_ms<? AND coalesce(ended_at_ms,?)>? LIMIT 1",
  ).get(end, end, start);
  const tips = statement(
    "SELECT i.person_id AS personId,e.occurred_at_ms AS at FROM event_sessions es CROSS JOIN effective_events e ON e.id=es.event_id JOIN identities i ON i.id=e.identity_id WHERE es.session_id=? AND e.type='donation' AND e.occurred_at_ms>=? AND e.occurred_at_ms<?",
  ).all(session.id, start, end) as { personId: string; at: number }[];
  insightBuilder.add(report, recording.start <= start && !gaps, tips);
}
