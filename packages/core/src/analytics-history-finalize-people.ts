import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import type { AnalyticsOptions } from './analytics.js';
import type { AnalyticsWorkspace } from './analytics-workspace.js';
import type { Person, Progress, Report } from './analytics-history-presentation.js';
import { classifyCore } from './core-classification.js';
import { latestFollowerSnapshotsSql } from './follower-queries.js';
type People = AnalyticsWorkspace<Person>['people'];
type Statement = (sql: string) => Database.Statement;
type Clock = { start: number };
function* classifyPeople(
  options: AnalyticsOptions,
  selectedStreams: number,
  people: People,
  total: number,
  statement: Statement,
  clock: Clock,
): Generator<Progress, void, void> {
  const coreMembership = options.corePeople ? new Set(options.corePeople) : undefined;
  const preferences = new Map(
    (
      statement('SELECT person_id,manual_core FROM person_preferences').all() as {
        person_id: string;
        manual_core: number | null;
      }[]
    ).map((p) => [p.person_id, p.manual_core]),
  );
  for (const person of people.values()) {
    person.source = person.sources.includes('twitch') ? 'twitch' : 'youtube';
    const attendance = person.attendanceCount,
      ratio = selectedStreams ? attendance / selectedStreams : 0;
    const override = preferences.get(person.id);
    person.manualCore = override == null ? null : override === 1;
    person.core = classifyCore(
      person.coreAttendanceCount,
      selectedStreams,
      options.regularThresholdPercent ?? 80,
      person.manualCore,
      coreMembership?.has(person.id),
    );
    person.regular = person.core;
    person.attendanceRatio = ratio;
    person.sessionRatio = selectedStreams ? person.sessionCount / selectedStreams : 0;
    person.observedMinutesPerSession = attendance ? person.observedMinutes / attendance : 0;
    person.detailAvailable = true;
    people.set(person.id, person);
    if (performance.now() - clock.start > 250) {
      yield { preparing: true as const, ready: total, total: total * 2 };
      clock.start = performance.now();
    }
  }
}
function readFollowers(statement: Statement) {
  const current = statement(latestFollowerSnapshotsSql).all() as {
    source: string;
    account_id: string;
    payload_json: string;
  }[];
  const followers = new Set<string>(),
    negative = new Set<string>();
  for (const snapshot of current) {
    const info = JSON.parse(snapshot.payload_json),
      ids = JSON.stringify(info.followers.map((f: { id: string }) => f.id));
    const members =
      snapshot.source === 'youtube'
        ? statement(
            'SELECT person_id FROM youtube_identities WHERE account_id=? AND external_id IN(SELECT value FROM json_each(?))',
          ).all(snapshot.account_id, ids)
        : statement(
            "SELECT person_id FROM identities WHERE source='twitch' AND account_id=? AND external_id IN(SELECT value FROM json_each(?))",
          ).all(snapshot.account_id, ids);
    for (const row of members as {
      person_id: string;
    }[])
      followers.add(row.person_id);
    if (snapshot.source === 'twitch' && info.complete)
      for (const row of statement(
        "SELECT person_id FROM identities WHERE source='twitch' AND account_id=? AND external_id NOT IN(SELECT value FROM json_each(?))",
      ).all(snapshot.account_id, ids) as {
        person_id: string;
      }[])
        negative.add(row.person_id);
  }
  return { followers, negative };
}
function readTags(db: Database.Database, people: People) {
  // Resolve inherited tags once for the whole roster, rather than one recursive
  // query per participant. The workspace already holds the exact selected IDs.
  const tags = new Map<string, string[]>();
  const tagRows = db
    .prepare(
      `WITH RECURSIVE owners(person_id,origin_id) AS(SELECT id,id FROM ${people.table} UNION SELECT o.person_id,m.source_person_id FROM owners o JOIN person_merges m ON m.target_person_id=o.origin_id WHERE m.undone_at_ms IS NULL) SELECT DISTINCT o.person_id,t.label FROM owners o JOIN person_tags t ON t.person_id=o.origin_id ORDER BY t.label`,
    )
    .all() as { person_id: string; label: string }[];
  for (const row of tagRows) {
    const list = tags.get(row.person_id) ?? [];
    list.push(row.label);
    tags.set(row.person_id, list);
  }
  return tags;
}
function addAttendeeComposition(composition: Report['composition'], person: Person) {
  if (person.is_bot) composition.bots = (composition.bots ?? 0) + 1;
  composition.core += Number(!person.is_bot && person.core);
  composition.followers += Number(!person.is_bot && !person.core && person.follower === true);
  composition.nonFollowers += Number(!person.is_bot && !person.core && person.follower === false);
  composition.unknown += Number(!person.is_bot && !person.core && person.follower === null);
  composition.twitch += Number(person.sources.includes('twitch'));
  composition.youtube += Number(person.sources.includes('youtube'));
  composition.both += Number(person.sources.length > 1);
}
function* summarizePeople(
  selectedStreams: number,
  people: People,
  total: number,
  followers: Set<string>,
  negative: Set<string>,
  tags: Map<string, string[]>,
  clock: Clock,
) {
  const summary = {
    entities: people.size,
    attendees: 0,
    regulars: 0,
    regularShare: null as number | null,
    core: 0,
    streams: selectedStreams,
    chatters: 0,
    messages: 0,
  };
  const composition: {
    bots?: number;
    core: number;
    followers: number;
    nonFollowers: number;
    unknown: number;
    twitch: number;
    youtube: number;
    both: number;
  } = { core: 0, followers: 0, nonFollowers: 0, unknown: 0, twitch: 0, youtube: 0, both: 0 };
  for (const person of people.values()) {
    person.follower = followers.has(person.id)
      ? true
      : negative.has(person.id) && !person.sources.includes('youtube')
        ? false
        : null;
    person.tags = tags.get(person.id) ?? [];
    people.set(person.id, person);
    summary.core += Number(person.core);
    summary.chatters += Number(person.messages > 0);
    summary.messages += person.messages;
    if (person.attendanceSessionIds.length) {
      summary.attendees++;
      addAttendeeComposition(composition, person);
    }
    if (performance.now() - clock.start > 250) {
      yield { preparing: true as const, ready: total, total: total * 2 };
      clock.start = performance.now();
    }
  }
  summary.regulars = summary.core;
  summary.regularShare = summary.entities ? summary.core / summary.entities : null;
  return { summary, composition };
}
export function* finalizePeople(
  db: Database.Database,
  statement: Statement,
  options: AnalyticsOptions,
  selectedStreams: number,
  people: People,
  total: number,
) {
  const clock = { start: performance.now() };
  yield* classifyPeople(options, selectedStreams, people, total, statement, clock);
  const { followers, negative } = readFollowers(statement);
  const tags = readTags(db, people);
  return yield* summarizePeople(selectedStreams, people, total, followers, negative, tags, clock);
}
