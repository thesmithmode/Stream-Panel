import type Database from 'better-sqlite3';
import { donorRanking } from './donation-statistics.js';
import { sessionWindows } from './session-windows.js';
import { ObservedMinuteQueries } from './observed-minute-queries.js';
import { AudienceBotExclusions } from './audience-query-bots.js';
import { AudiencePersonSearch } from './audience-query-people.js';
import { AudiencePresenceQueries } from './audience-query-presence.js';
import { AudienceYoutubeActivity } from './audience-query-youtube.js';
import { AudienceEventQueries } from './audience-query-events.js';
import { AudienceSummaryQueries } from './audience-query-summary.js';

function sessionChatterHistory(db: Database.Database, sessionId: string, botJson: string) {
  const pollRows = db
    .prepare(
      `SELECT p.id, p.completed_at_ms FROM presence_polls p
             WHERE p.session_id = ? AND p.status = 'complete'
             ORDER BY p.completed_at_ms ASC`,
    )
    .all(sessionId) as { id: string; completed_at_ms: number }[];
  const chatterStmt = db.prepare(
    `SELECT count(*) AS n FROM presence_members m
           JOIN identities i ON i.id = m.identity_id
           WHERE m.poll_id = ?
             AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`,
  );
  return pollRows.map((row) => ({
    atMs: row.completed_at_ms,
    chatters: (chatterStmt.get(row.id, botJson) as { n: number }).n,
  }));
}

function observedAudienceCounts(db: Database.Database, sessionId: string, botJson: string) {
  const uniquePersonsObserved = (
    db
      .prepare(
        `SELECT count(DISTINCT i.person_id) AS n
               FROM presence_members m
               JOIN presence_polls p ON p.id = m.poll_id
               JOIN identities i ON i.id = m.identity_id
               WHERE p.session_id = ? AND p.status = 'complete'
                 AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`,
      )
      .get(sessionId, botJson) as { n: number }
  ).n;
  const uniqueIdentitiesObserved = (
    db
      .prepare(
        `SELECT count(DISTINCT i.id) AS n
               FROM presence_members m
               JOIN presence_polls p ON p.id = m.poll_id
               JOIN identities i ON i.id = m.identity_id
               WHERE p.session_id = ? AND p.status = 'complete'
                 AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`,
      )
      .get(sessionId, botJson) as { n: number }
  ).n;
  return { uniquePersonsObserved, uniqueIdentitiesObserved };
}

function summarySessionMetrics(
  db: Database.Database,
  presence: AudiencePresenceQueries,
  sessionId: string | undefined,
  botJson: string,
  messageCount: number,
) {
  let uniquePersonsObserved: number | null = null;
  let uniqueIdentitiesObserved: number | null = null;
  let coverage: {
    knownMinutes: number;
    totalMinutes: number;
    ratio: number | null;
  } | null = null;
  let messagesPerMinuteOfSession: number | null = null;
  let sessionDurationMs: number | null = null;
  let chattersOverTime: { atMs: number; chatters: number }[] = [];
  let gapCount = 0;
  if (sessionId) {
    const session = db.prepare('SELECT started_at_ms, ended_at_ms FROM sessions WHERE id=?').get(sessionId) as
      { started_at_ms: number; ended_at_ms: number | null } | undefined;
    if (session) {
      const fromMs = Math.floor(session.started_at_ms / 60_000) * 60_000;
      const endMs = session.ended_at_ms ?? Date.now();
      const toMs = Math.ceil(endMs / 60_000) * 60_000;
      sessionDurationMs = sessionWindows(db, sessionId, session.started_at_ms, endMs).reduce(
        (sum, span) => sum + span.to - span.from,
        0,
      );
      const durationMin = sessionDurationMs / 60_000;
      messagesPerMinuteOfSession = durationMin > 0 ? Math.round((messageCount / durationMin) * 1000) / 1000 : null;
      const cov = presence.sessionCoverage(sessionId, fromMs, toMs);
      coverage = cov;
      ({ uniquePersonsObserved, uniqueIdentitiesObserved } = observedAudienceCounts(db, sessionId, botJson));
      chattersOverTime = sessionChatterHistory(db, sessionId, botJson);
      gapCount = (
        db
          .prepare(
            `SELECT count(*) AS n FROM collection_gaps g
               WHERE g.started_at_ms < ?
                 AND (g.ended_at_ms IS NULL OR g.ended_at_ms > ?)`,
          )
          .get(toMs, session.started_at_ms) as { n: number }
      ).n;
    }
  } else {
    gapCount = (
      db.prepare('SELECT count(*) AS n FROM collection_gaps').get() as {
        n: number;
      }
    ).n;
  }
  return {
    uniquePersonsObserved,
    uniqueIdentitiesObserved,
    coverage,
    messagesPerMinuteOfSession,
    sessionDurationMs,
    chattersOverTime,
    gapCount,
  };
}

function personObservationBounds(
  db: Database.Database,
  presence: AudiencePresenceQueries,
  personId: string,
  sessionId: string | undefined,
  fromMs: number,
) {
  let observedMinutesThisSession: number | null = null;
  let firstObservedMs: number | null = null;
  let lastObservedMs: number | null = null;
  if (sessionId) {
    const window = presence.sessionMinuteWindow(sessionId);
    const obs = presence.observedMinutesForPerson(sessionId, personId, window.fromMs, window.toMs);
    observedMinutesThisSession = obs.observedMinutes;
    firstObservedMs = obs.firstObservedMs;
    lastObservedMs = obs.lastObservedMs;
  } else {
    const bounds = db
      .prepare(
        `SELECT min(p.completed_at_ms) AS first_ms, max(p.completed_at_ms) AS last_ms
           FROM presence_polls p
           JOIN presence_members m ON m.poll_id = p.id
           JOIN identities i ON i.id = m.identity_id
           WHERE i.person_id = ? AND p.status = 'complete' AND p.completed_at_ms>=${fromMs}`,
      )
      .get(personId) as { first_ms: number | null; last_ms: number | null };
    firstObservedMs = bounds.first_ms;
    lastObservedMs = bounds.last_ms;
  }
  return { observedMinutesThisSession, firstObservedMs, lastObservedMs };
}

function summarizePersonObservations(
  windows: ReturnType<ObservedMinuteQueries['forPerson']> | undefined,
  attended: Set<string>,
) {
  let observedBeforeFollowMinutes = 0;
  let observedSum = 0;
  let observedSessions = 0;
  let offsetSum = 0;
  for (const [id, obs] of windows?.observations ?? []) {
    observedBeforeFollowMinutes += windows?.before?.get(id)?.minutes ?? 0;
    attended.add(id);
    observedSum += obs.minutes;
    observedSessions++;
    offsetSum += Math.max(0, obs.first - obs.startedAt);
  }
  return { observedBeforeFollowMinutes, observedSum, observedSessions, offsetSum };
}

/** Read model for audience/history; never owns collectors or mutations. */
export class AudienceQueries {
  private readonly observed: ObservedMinuteQueries;
  private readonly bots: AudienceBotExclusions;
  private readonly people: AudiencePersonSearch;
  private readonly presence: AudiencePresenceQueries;
  private readonly youtube: AudienceYoutubeActivity;
  private readonly eventsQuery: AudienceEventQueries;
  private readonly summaryQueries: AudienceSummaryQueries;

  constructor(private readonly db: Database.Database) {
    this.observed = new ObservedMinuteQueries(db);
    this.bots = new AudienceBotExclusions(db);
    this.people = new AudiencePersonSearch(db, this.observed, this.bots);
    this.presence = new AudiencePresenceQueries(db);
    this.youtube = new AudienceYoutubeActivity(db);
    this.eventsQuery = new AudienceEventQueries(db);
    this.summaryQueries = new AudienceSummaryQueries(db);
  }

  personOptions(...args: Parameters<AudiencePersonSearch['personOptions']>) {
    return this.people.personOptions(...args);
  }

  persons(...args: Parameters<AudiencePersonSearch['persons']>) {
    return this.people.persons(...args);
  }

  personsPage(...args: Parameters<AudiencePersonSearch['personsPage']>) {
    return this.people.personsPage(...args);
  }

  grid(...args: Parameters<AudiencePresenceQueries['grid']>) {
    return this.presence.grid(...args);
  }

  sessionRow(...args: Parameters<AudiencePresenceQueries['sessionRow']>) {
    return this.presence.sessionRow(...args);
  }

  botJson(...args: Parameters<AudienceBotExclusions['botJson']>) {
    return this.bots.botJson(...args);
  }

  notBotClause(...args: Parameters<AudienceBotExclusions['notBotClause']>) {
    return this.bots.notBotClause(...args);
  }

  person(...args: Parameters<AudienceEventQueries['person']>) {
    return this.eventsQuery.person(...args);
  }

  events(...args: Parameters<AudienceEventQueries['events']>) {
    return this.eventsQuery.events(...args);
  }

  summary(
    sessionId?: string,
    excludedBotLogins: readonly string[] | false = [],
    details = true,
  ): Record<string, unknown> {
    const excluded = this.bots.analyticsExclusions(excludedBotLogins);
    const botKeys = [...excluded];
    const botJson = JSON.stringify(botKeys);
    const sid = sessionId ?? null;
    const scope = sessionId ? [sessionId] : [];
    const inSession = sessionId ? 'e.id IN (SELECT event_id FROM event_sessions WHERE session_id=?)' : '1';
    const { counts, youtubeParticipants, youtubeMessageCount, totals } = this.summaryQueries.base(sessionId, botJson);
    // Stream cards do not need a second expansion of minute presence data.
    if (!details)
      return {
        messages: counts.messages + youtubeMessageCount,
        donations: counts.donations,
        totals,
        chatters: null,
        lastPollAtMs: null,
        events: counts.event_count + youtubeMessageCount,
      };
    const participants = this.db
      .prepare(
        `SELECT i.person_id,i.display_name,count(*) AS messages FROM effective_events e JOIN identities i ON i.id=e.identity_id
      WHERE ${inSession} AND e.type='chat.message' AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))
        AND (json_extract(e.payload_json,'$.originChannelId') IS NULL OR json_extract(e.payload_json,'$.originChannelId')=e.account_id)
      GROUP BY i.person_id`,
      )
      .all(...scope, botJson) as { person_id: string; display_name: string; messages: number }[];
    const combinedParticipants = new Map(
      participants.map((row) => [
        row.person_id,
        { personId: row.person_id, name: row.display_name, messages: row.messages },
      ]),
    );
    for (const row of youtubeParticipants) {
      const previous = combinedParticipants.get(row.person_id);
      if (previous) previous.messages += row.messages;
      else
        combinedParticipants.set(row.person_id, {
          personId: row.person_id,
          name: row.display_name,
          messages: row.messages,
        });
    }
    const latest = this.db
      .prepare(
        `SELECT p.id, p.completed_at_ms FROM presence_polls p
         WHERE p.status='complete' AND (? IS NULL OR p.session_id=?)
         ORDER BY p.completed_at_ms DESC LIMIT 1`,
      )
      .get(sid, sid) as { id: string; completed_at_ms: number } | undefined;
    let chatters: number | null = null;
    if (latest) {
      chatters = (
        this.db
          .prepare(
            `SELECT count(*) n FROM presence_members m
             JOIN identities i ON i.id = m.identity_id
             WHERE m.poll_id = ?
               AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`,
          )
          .get(latest.id, botJson) as { n: number }
      ).n;
    }
    const unique = this.db
      .prepare(
        `SELECT
          (SELECT count(DISTINCT i.person_id) FROM effective_events e
            JOIN identities i ON i.id = e.identity_id
            WHERE ${inSession}
              AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))
          ) AS unique_persons_events,
          (SELECT count(DISTINCT i.id) FROM effective_events e
            JOIN identities i ON i.id = e.identity_id
            WHERE ${inSession}
              AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))
          ) AS unique_identities_events`,
      )
      .get(...scope, botJson, ...scope, botJson) as {
      unique_persons_events: number;
      unique_identities_events: number;
    };
    const {
      uniquePersonsObserved,
      uniqueIdentitiesObserved,
      coverage,
      messagesPerMinuteOfSession,
      sessionDurationMs,
      chattersOverTime,
      gapCount,
    } = summarySessionMetrics(this.db, this.presence, sessionId, botJson, counts.messages + youtubeMessageCount);
    const uniquePeople = new Set(
      (
        this.db
          .prepare(
            `SELECT DISTINCT i.person_id FROM effective_events e JOIN identities i ON i.id=e.identity_id WHERE ${inSession} AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`,
          )
          .all(...scope, botJson) as { person_id: string }[]
      ).map((row) => row.person_id),
    );
    for (const row of youtubeParticipants) uniquePeople.add(row.person_id);
    return {
      messages: counts.messages + youtubeMessageCount,
      participants: [...combinedParticipants.values()].sort(
        (a, b) => b.messages - a.messages || a.name.localeCompare(b.name),
      ),
      donations: counts.donations,
      totals,
      chatters,
      lastPollAtMs: latest?.completed_at_ms ?? null,
      events: counts.event_count + youtubeMessageCount,
      excludedBots: botKeys.length,
      uniquePersons: uniquePeople.size,
      uniqueIdentities: unique.unique_identities_events,
      uniquePersonsObserved,
      uniqueIdentitiesObserved,
      messagesPerMinuteOfSession,
      sessionDurationMs,
      coverage,
      chattersOverTime,
      gapCount,
    };
  }

  personStats(
    personId: string,
    sessionId?: string,
    _excludedBotLogins: readonly string[] | false = [],
    chatWindowMinutes = 5,
    fromMs = 0,
  ): Record<string, unknown> {
    if (!Number.isSafeInteger(fromMs) || fromMs < 0) throw new Error('INVALID_PERIOD');
    const person = this.db.prepare('SELECT id, display_name FROM persons WHERE id=?').get(personId) as
      { id: string; display_name: string } | undefined;
    if (!person) throw new Error('PERSON_NOT_FOUND');
    // A personal card shows its own facts regardless of aggregate bot filters.
    const botJson = JSON.stringify([...this.bots.analyticsExclusions(false)].filter((key) => key.startsWith('owner:')));
    const excludedPerson = Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM identities i WHERE person_id=? AND EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) UNION ALL SELECT 1 FROM youtube_identities y WHERE person_id=? AND (is_owner=1 OR external_id=account_id OR EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||y.person_id OR ((value=y.match_key OR value='person:'||y.person_id) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))) LIMIT 1`,
        )
        .get(personId, botJson, personId, botJson),
    );
    const sid = sessionId ?? null;
    const inSession = `(coalesce(e.occurred_at_ms,e.received_at_ms)>=${fromMs} AND (? IS NULL OR e.id IN (SELECT event_id FROM event_sessions WHERE session_id=?)))`;
    const youtube = this.youtube.youtubePersonActivity(personId, sessionId, botJson, chatWindowMinutes, fromMs);
    const messageCount =
      youtube.messageCount +
      (
        this.db
          .prepare(
            `SELECT count(*) AS n FROM effective_events e
           JOIN identities i ON i.id = e.identity_id
           WHERE i.person_id = ? AND ${inSession}
             AND e.type = 'chat.message'
             AND (
               json_extract(e.payload_json, '$.originChannelId') IS NULL
               OR json_extract(e.payload_json, '$.originChannelId') = e.account_id
             )
             AND ${this.notBotClause('i')}`,
          )
          .get(personId, sid, sid, botJson) as { n: number }
      ).n;
    const donationRows = this.db
      .prepare(
        `SELECT 'RUB' AS currency,
                e.rub_amount_minor AS amount_minor
         FROM valued_events e
         JOIN identities i ON i.id = e.identity_id
         WHERE i.person_id = ? AND ${inSession} AND e.type = 'donation' AND ${this.notBotClause('i')}
           AND e.rub_amount_minor IS NOT NULL`,
      )
      .all(personId, sid, sid, botJson) as { currency: string; amount_minor: string }[];
    const donationTotals: Record<string, string> = {};
    for (const row of donationRows) {
      donationTotals[row.currency] = (
        BigInt(donationTotals[row.currency] ?? '0') + BigInt(row.amount_minor)
      ).toString();
    }
    const donationCount = donationRows.length;
    const eventBounds = this.db
      .prepare(
        `SELECT
           min(coalesce(e.occurred_at_ms, e.received_at_ms)) AS first_event_ms,
           max(coalesce(e.occurred_at_ms, e.received_at_ms)) AS last_event_ms
         FROM effective_events e
         JOIN identities i ON i.id = e.identity_id
         WHERE i.person_id = ? AND ${inSession}`,
      )
      .get(personId, sid, sid) as {
      first_event_ms: number | null;
      last_event_ms: number | null;
    };
    const { observedMinutesThisSession, firstObservedMs, lastObservedMs } = personObservationBounds(
      this.db,
      this.presence,
      personId,
      sessionId,
      fromMs,
    );
    const recordedStreams = (
      this.db
        .prepare(
          `SELECT count(*) AS n FROM sessions
         WHERE kind='platform' AND coalesce(ended_at_ms,?)>?`,
        )
        .get(Date.now(), fromMs) as { n: number }
    ).n;
    const followedAtMs = (
      this.db
        .prepare(
          "SELECT min(e.occurred_at_ms) AS at FROM effective_events e JOIN identities i ON i.id=e.identity_id WHERE i.person_id=? AND e.type='follow'",
        )
        .get(personId) as { at: number | null }
    ).at;
    const attended = new Set(youtube.sessionIds);
    const windows = excludedPerson ? undefined : this.observed.forPerson(personId, fromMs, followedAtMs);
    const { observedBeforeFollowMinutes, observedSum, observedSessions, offsetSum } = summarizePersonObservations(
      windows,
      attended,
    );
    return {
      personId: person.id,
      displayName: person.display_name,
      sessionId: sessionId ?? null,
      messageCount,
      donationCount,
      donationTotals,
      firstEventMs: eventBounds.first_event_ms,
      lastEventMs: eventBounds.last_event_ms,
      firstObservedMs: excludedPerson ? null : firstObservedMs,
      lastObservedMs: excludedPerson ? null : lastObservedMs,
      observedMinutesThisSession: excludedPerson ? 0 : observedMinutesThisSession,
      avgObservedMinutes: observedSessions > 0 ? Math.round((observedSum / observedSessions) * 1000) / 1000 : null,
      avgFirstObservedOffsetMs: observedSessions > 0 ? Math.round(offsetSum / observedSessions) : null,
      sessionsWithObservation: observedSessions,
      sessionsWithAttendance: attended.size,
      estimatedChatMinutes: youtube.estimatedChatMinutes,
      totalObservedMinutes: observedSum,
      recordedStreams,
      attendanceRatio: recordedStreams ? attended.size / recordedStreams : null,
      followedAtMs,
      watchingSinceMs: excludedPerson
        ? null
        : (
            this.db
              .prepare(
                `SELECT min(at) AS at FROM (
        SELECT min(p.completed_at_ms) AS at FROM presence_polls p JOIN presence_members m ON m.poll_id=p.id JOIN identities i ON i.id=m.identity_id WHERE i.person_id=? AND p.status='complete'
        UNION ALL SELECT min(e.occurred_at_ms) AS at FROM effective_events e JOIN identities i ON i.id=e.identity_id WHERE i.person_id=? AND e.type='chat.message' AND (json_extract(e.payload_json,'$.originChannelId') IS NULL OR json_extract(e.payload_json,'$.originChannelId')=e.account_id)
        UNION ALL SELECT ? AS at
      )`,
              )
              .get(personId, personId, youtube.firstSeenMs) as { at: number | null }
          ).at,
      observedBeforeFollowMinutes: followedAtMs === null ? null : observedBeforeFollowMinutes,
    };
  }

  personsTop(
    sortBy: 'messages' | 'donations' | 'observed_minutes' = 'messages',
    sessionId?: string,
    excludedBotLogins: readonly string[] | false = [],
    limit = 50,
    fromMs = 0,
    toMs?: number,
    currency = 'RUB',
  ): Record<string, unknown>[] {
    if (!Number.isSafeInteger(fromMs) || fromMs < 0) throw new Error('INVALID_PERIOD');
    if (!['messages', 'donations', 'observed_minutes'].includes(sortBy)) throw new Error('INVALID_SORT');
    const capped = Math.min(Math.max(1, Math.floor(limit) || 50), 100);
    const botJson = this.botJson(excludedBotLogins);
    if (sortBy === 'donations') return donorRanking(this.db, sessionId, botJson, capped, fromMs, toMs, currency);
    if (sortBy === 'observed_minutes') return this.observedRanking(sessionId, botJson, capped, fromMs);
    return this.messageRanking(sessionId, botJson, capped, fromMs);
  }

  private observedRanking(sessionId: string | undefined, botJson: string, capped: number, fromMs: number) {
    if (!sessionId) {
      // Rank exact lifetime minutes across all confirmed observations.
      const rows = this.db
        .prepare(
          `SELECT p.id, p.display_name, p.revision,
               (SELECT group_concat(DISTINCT i2.source) FROM identities i2 WHERE i2.person_id=p.id) AS sources,
               count(DISTINCT poll.id) AS poll_count
             FROM persons p
             JOIN identities i ON i.person_id = p.id
             JOIN presence_members m ON m.identity_id = i.id
             JOIN presence_polls poll ON poll.id = m.poll_id AND poll.status='complete'
             WHERE poll.completed_at_ms>=${fromMs} AND ${this.notBotClause('i')}
             GROUP BY p.id
             ORDER BY poll_count DESC, p.display_name`,
        )
        .all(botJson) as Record<string, unknown>[];
      const observations = this.observed.batchObserved(
        rows.map((row) => String(row.id)),
        undefined,
        fromMs,
      );
      return rows
        .map((row) => ({
          id: row.id,
          display_name: row.display_name,
          revision: row.revision,
          sources: row.sources,
          messageCount: 0,
          donationCount: 0,
          donationTotals: {},
          observedMinutes: [...(observations.get(String(row.id))?.values() ?? [])].reduce(
            (sum, obs) => sum + obs.minutes,
            0,
          ),
        }))
        .sort((a, b) => b.observedMinutes - a.observedMinutes)
        .slice(0, capped);
    }
    this.presence.sessionMinuteWindow(sessionId); // Preserve invalid-session validation.
    const candidates = this.db
      .prepare(
        `SELECT DISTINCT p.id,p.display_name,p.revision,
        (SELECT group_concat(DISTINCT source) FROM identities WHERE person_id=p.id) AS sources
        FROM persons p JOIN identities i ON i.person_id=p.id JOIN presence_members m ON m.identity_id=i.id JOIN presence_polls poll ON poll.id=m.poll_id
        WHERE poll.session_id=? AND poll.status='complete' AND ${this.notBotClause('i')}`,
      )
      .all(sessionId, botJson) as Record<string, unknown>[];
    const observations = this.observed.batchObserved(
      candidates.map((row) => String(row.id)),
      sessionId,
    );
    return candidates
      .map((row) => ({
        id: row.id,
        display_name: row.display_name,
        revision: row.revision,
        sources: row.sources,
        messageCount: 0,
        donationCount: 0,
        donationTotals: {},
        observedMinutes: observations.get(String(row.id))?.get(sessionId)?.minutes ?? 0,
      }))
      .filter((row) => row.observedMinutes > 0)
      .sort((a, b) => b.observedMinutes - a.observedMinutes)
      .slice(0, capped);
  }

  private messageRanking(sessionId: string | undefined, botJson: string, capped: number, fromMs: number) {
    const sid = sessionId ?? null;
    const inSession = `(coalesce(e.occurred_at_ms,e.received_at_ms)>=${fromMs} AND (? IS NULL OR e.id IN (SELECT event_id FROM event_sessions WHERE session_id=?)))`;
    const typeFilter = `e.type = 'chat.message'
             AND (
               json_extract(e.payload_json, '$.originChannelId') IS NULL
               OR json_extract(e.payload_json, '$.originChannelId') = e.account_id
             )`;
    const rows = this.db
      .prepare(
        `WITH message_counts AS (
      SELECT i.person_id,count(*) AS n FROM effective_events e JOIN identities i ON i.id=e.identity_id
      WHERE ${inSession} AND ${typeFilter} AND ${this.notBotClause('i')} GROUP BY i.person_id
      UNION ALL
      SELECT y.person_id,count(*) AS n FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id
      WHERE m.published_at_ms>=${fromMs} AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent')
       AND (? IS NULL OR EXISTS(SELECT 1 FROM platform_streams ps JOIN sessions ss ON ss.id=ps.session_id WHERE ps.platform='youtube' AND ps.account_id=m.account_id AND ps.session_id=? AND ps.started_at_ms<=m.published_at_ms AND coalesce(ps.ended_at_ms,ss.ended_at_ms,?)>m.published_at_ms))
       AND NOT EXISTS(SELECT 1 FROM youtube_identities z LEFT JOIN youtube_identity_aliases a ON a.identity_id=z.id WHERE z.person_id=y.person_id AND (z.is_owner=1 OR z.external_id=z.account_id OR z.match_key IN(SELECT value FROM json_each(?)) OR (a.match_key IN(SELECT value FROM json_each(?)) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))))
      GROUP BY y.person_id
    ) SELECT p.id,p.display_name,p.revision,sum(c.n) AS metric_count,
      (SELECT group_concat(DISTINCT source) FROM (SELECT source FROM identities WHERE person_id=p.id UNION ALL SELECT 'youtube' AS source FROM youtube_identities WHERE person_id=p.id)) AS sources
      FROM persons p JOIN message_counts c ON c.person_id=p.id GROUP BY p.id ORDER BY metric_count DESC,p.display_name LIMIT ?
    `,
      )
      .all(sid, sid, botJson, sid, sid, Date.now(), botJson, botJson, capped) as Record<string, unknown>[];

    const selectedIds = JSON.stringify(rows.map((row) => row.id));
    const donations = this.db
      .prepare(
        `SELECT i.person_id,'RUB' AS currency,e.rub_amount_minor AS amount_minor FROM valued_events e JOIN identities i ON i.id=e.identity_id WHERE i.person_id IN(SELECT value FROM json_each(?)) AND ${inSession} AND e.type='donation' AND e.rub_amount_minor IS NOT NULL`,
      )
      .all(selectedIds, sid, sid) as { person_id: string; currency: string; amount_minor: string }[];
    const tipsByPerson = new Map<string, typeof donations>();
    for (const tip of donations) {
      const list = tipsByPerson.get(tip.person_id) ?? [];
      list.push(tip);
      tipsByPerson.set(tip.person_id, list);
    }
    const observations = sessionId
      ? this.observed.batchObserved(
          rows.map((row) => String(row.id)),
          sessionId,
        )
      : null;
    return rows.map((row) => {
      const donationRows = tipsByPerson.get(String(row.id)) ?? [];
      const donationTotals: Record<string, string> = {};
      for (const tip of donationRows)
        donationTotals[tip.currency] = (
          BigInt(donationTotals[tip.currency] ?? '0') + BigInt(tip.amount_minor)
        ).toString();
      const messageCount = Number(row.metric_count);
      const observedMinutes = sessionId ? (observations?.get(String(row.id))?.get(sessionId)?.minutes ?? 0) : 0;
      return {
        id: row.id,
        display_name: row.display_name,
        revision: row.revision,
        sources: row.sources,
        messageCount,
        donationCount: donationRows.length,
        donationTotals,
        observedMinutes,
      };
    });
  }
}
