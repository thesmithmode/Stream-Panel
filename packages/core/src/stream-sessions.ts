import { messageHumanSql, twitchMessageFilterFor, youtubeMessageFilterFor } from './message-filters.js';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp } from './domain.js';
import { moscowDay, type CalendarDay } from './stream-calendar.js';
import { streamMetrics } from './stream-metrics.js';
import { windowsFromLinks, sessionBreaks } from './session-windows.js';
import { StreamSessionLifecycle } from './stream-session-lifecycle.js';
import { StreamSessionPlatformLinks, validPlatformStreamUrl } from './stream-session-platform-links.js';

function groupSessions<T extends { session_id: string }>(values: T[]) {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const list = groups.get(value.session_id) ?? [];
    list.push(value);
    groups.set(value.session_id, list);
  }
  return groups;
}

function readSessionDetails(reads: Database.Database, ids: string, botJson: string) {
  const humanPeople = 'SELECT person_id FROM message_humans',
    twitchFilter = twitchMessageFilterFor(humanPeople),
    youtubeFilter = youtubeMessageFilterFor(humanPeople);
  const counts = reads
    .prepare(
      `WITH message_humans AS MATERIALIZED (${messageHumanSql}) SELECT session_id,sum(n) AS n FROM (
      SELECT es.session_id,count(*) AS n FROM event_sessions es INDEXED BY event_sessions_session CROSS JOIN events e ON e.id=es.event_id LEFT JOIN identities i ON i.id=e.identity_id WHERE ${twitchFilter} AND es.session_id IN(SELECT value FROM json_each(?)) GROUP BY es.session_id
      UNION ALL SELECT ps.session_id,count(DISTINCT m.account_id||':'||m.id) AS n FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id JOIN platform_streams ps ON ps.platform='youtube' AND ps.account_id=m.account_id AND ps.started_at_ms<=m.published_at_ms AND (ps.ended_at_ms IS NULL OR ps.ended_at_ms>m.published_at_ms) WHERE ps.session_id IN(SELECT value FROM json_each(?)) AND ${youtubeFilter} GROUP BY ps.session_id
    ) GROUP BY session_id`,
    )
    .all(botJson, ids, ids, botJson) as { session_id: string; n: number }[];
  const messagesBySession = new Map(counts.map((row) => [row.session_id, row.n]));
  // Chat service accounts never prove video viewership. Correct only optional
  // audience bot identities, and skip the presence join entirely if there are none.
  const viewerBots = reads
    .prepare(
      `SELECT DISTINCT i.person_id FROM identities i WHERE i.source='twitch'
      AND i.person_id NOT IN(SELECT person_id FROM service_people UNION SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)
      AND EXISTS(SELECT 1 FROM json_each(?) WHERE value=i.match_key OR value='person:'||i.person_id)`,
    )
    .all(botJson) as { person_id: string }[];
  const samples = reads
    .prepare(
      !viewerBots.length
        ? 'SELECT session_id,observed_at_ms,twitch_viewers,youtube_viewers FROM stream_samples WHERE session_id IN(SELECT value FROM json_each(?)) ORDER BY observed_at_ms'
        : `WITH bot_members AS MATERIALIZED (
      SELECT p.session_id,p.started_at_ms,p.completed_at_ms,i.person_id FROM identities i
      JOIN presence_identity_keys ik ON ik.identity_id=i.id
      JOIN presence_members_compact m ON m.identity_key=ik.key
      JOIN presence_poll_keys pk ON pk.key=m.poll_key
      JOIN presence_polls p ON p.id=pk.poll_id
      WHERE i.person_id IN(SELECT value FROM json_each(?)) AND p.status='complete' AND p.session_id IN(SELECT value FROM json_each(?))
    ) SELECT s.session_id,s.observed_at_ms,CASE WHEN s.twitch_viewers IS NULL THEN NULL ELSE max(0,s.twitch_viewers-count(DISTINCT b.person_id)) END twitch_viewers,s.youtube_viewers
      FROM stream_samples s LEFT JOIN bot_members b ON b.session_id=s.session_id AND b.started_at_ms<(cast(s.observed_at_ms/60000 AS INTEGER)+1)*60000 AND b.completed_at_ms>=cast(s.observed_at_ms/60000 AS INTEGER)*60000
      WHERE s.session_id IN(SELECT value FROM json_each(?)) GROUP BY s.session_id,s.observed_at_ms ORDER BY s.observed_at_ms`,
    )
    .all(...(!viewerBots.length ? [ids] : [JSON.stringify(viewerBots.map((p) => p.person_id)), ids, ids])) as {
    session_id: string;
    observed_at_ms: number;
    twitch_viewers: number | null;
    youtube_viewers: number | null;
  }[];
  const platforms = reads
    .prepare(
      'SELECT session_id,platform,started_at_ms AS "from",coalesce(ended_at_ms,?) AS "to" FROM platform_streams WHERE session_id IN(SELECT value FROM json_each(?))',
    )
    .all(Date.now(), ids) as { session_id: string; platform: string; from: number; to: number }[];
  const tips = reads
    .prepare(
      "SELECT es.session_id,'RUB' AS currency,e.rub_amount_minor AS amount FROM valued_events e LEFT JOIN identities i ON i.id=e.identity_id JOIN event_sessions es ON es.event_id=e.id WHERE e.type='donation' AND es.session_id IN(SELECT value FROM json_each(?)) AND (i.id IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))))",
    )
    .all(ids, botJson) as { session_id: string; currency: string | null; amount: string | null }[];
  const samplesBySession = groupSessions(samples),
    platformsBySession = groupSessions(platforms),
    tipsBySession = groupSessions(tips);
  return { messagesBySession, samplesBySession, platformsBySession, tipsBySession };
}

function summarizeSessionDonations(tips: { currency: string | null; amount: string | null }[]) {
  const donations: Record<string, string> = {};
  let donationCount = 0,
    pendingDonations = 0;
  for (const tip of tips) {
    donationCount++;
    if (tip.currency && tip.amount && /^\d+$/.test(tip.amount))
      donations[tip.currency] = (BigInt(donations[tip.currency] ?? '0') + BigInt(tip.amount)).toString();
    else pendingDonations++;
  }
  return { donations, donationCount, pendingDonations };
}

function formatSession(
  { platforms_json, urls_json, members_json, ...row }: Record<string, unknown>,
  sessionId: string | string[] | undefined,
  { messagesBySession, samplesBySession, platformsBySession, tipsBySession }: ReturnType<typeof readSessionDetails>,
) {
  const members = JSON.parse(String(members_json)) as string[];
  const links = platformsBySession.get(String(row.id)) ?? [];
  const windows = windowsFromLinks(
    links.map((p) => ({ started_at_ms: p.from, ended_at_ms: p.to })),
    Number(row.started_at_ms),
    Number(row.ended_at_ms ?? Date.now()),
  );
  const merged = new Map<
    number,
    { observed_at_ms: number; twitch_viewers: number | null; youtube_viewers: number | null }
  >();
  for (const sample of samplesBySession.get(String(row.id)) ?? []) {
    const at = Math.floor(sample.observed_at_ms / 60000) * 60000,
      value = merged.get(at) ?? { observed_at_ms: at, twitch_viewers: null, youtube_viewers: null };
    if (sample.twitch_viewers !== null) value.twitch_viewers = sample.twitch_viewers;
    if (sample.youtube_viewers !== null) value.youtube_viewers = sample.youtube_viewers;
    merged.set(at, value);
  }
  const metrics = streamMetrics(
    windows,
    [...merged.values()],
    new Map(),
    links.length
      ? links
      : [{ platform: 'twitch', from: Number(row.started_at_ms), to: Number(row.ended_at_ms ?? Date.now()) }],
  ).viewers;
  const viewers = metrics.all;
  const { donations, donationCount, pendingDonations } = summarizeSessionDonations(
    tipsBySession.get(String(row.id)) ?? [],
  );
  return {
    ...row,
    memberIds: members.length ? members : [String(row.id)],
    messageCount: messagesBySession.get(String(row.id)) ?? 0,
    durationMs: windows.reduce((sum, w) => sum + w.to - w.from, 0),
    viewerMean: viewers.mean,
    viewerCoverageRatio: viewers.coverageRatio,
    viewerPeak: viewers.peak,
    viewerKnownMean: metrics.known.mean,
    viewerKnownPeak: metrics.known.peak,
    viewerPartial: metrics.known.partialMinutes > 0,
    donationTotals: donations,
    donationCount,
    ...(Array.isArray(sessionId) ? { pendingDonations } : {}),
    breaks: sessionBreaks(windows),
    platforms: JSON.parse(platforms_json as string) as string[],
    confirmedUrls: (JSON.parse(urls_json as string) as { platform: 'twitch' | 'youtube'; url: string }[])
      .filter((link) => validPlatformStreamUrl(link.platform, link.url))
      .filter((link, index, links) => {
        const key = (item: typeof link) => {
          const url = new URL(item.url);
          return item.platform === 'youtube'
            ? `youtube:${url.searchParams.get('v')}`
            : `twitch:${url.pathname.toLowerCase().replace(/\/$/, '')}`;
        };
        return links.findIndex((other) => key(other) === key(link)) === index;
      }),
  };
}

function validatePlatformMissing(
  platform: 'twitch' | 'youtube',
  accountId: string,
  presentIds: string[],
  observedAtMs: number,
): void {
  if (
    (platform !== 'twitch' && platform !== 'youtube') ||
    typeof accountId !== 'string' ||
    !accountId.trim() ||
    accountId.length > 256 ||
    !Array.isArray(presentIds) ||
    presentIds.length > 1000 ||
    presentIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256) ||
    new Set(presentIds).size !== presentIds.length
  )
    throw new Error('INVALID_PLATFORM_MISSING');
  assertTimestamp(observedAtMs);
}

/** Owns broadcast lifecycle and event attribution on the shared profile connection. */
export class StreamSessions {
  private readonly lifecycle: StreamSessionLifecycle;
  private readonly platformLinks: StreamSessionPlatformLinks;

  constructor(
    private readonly db: Database.Database,
    private readonly reads: Database.Database = db,
  ) {
    this.lifecycle = new StreamSessionLifecycle(db);
    this.platformLinks = new StreamSessionPlatformLinks(db);
  }

  /** OAuth supplies the current login; completed broadcasts keep their original facts. */
  refreshTwitchChannelLinks(accountId: string, login: string): void {
    if (!/^[A-Za-z0-9_]{1,25}$/.test(login)) throw new Error('INVALID_TWITCH_LOGIN');
    const current = `https://www.twitch.tv/${login}`;
    const urls = this.db
      .prepare(
        "SELECT DISTINCT url FROM platform_streams WHERE platform='twitch' AND account_id=? AND url IS NOT NULL AND url<>?",
      )
      .all(accountId, current) as { url: string }[];
    for (const { url } of urls) {
      if (!validPlatformStreamUrl('twitch', url)) continue;
      // Channel links change on rename; VODs, clips and other paths do not.
      if (!/^\/[A-Za-z0-9_]+\/?$/.test(new URL(url).pathname)) continue;
      this.db
        .prepare("UPDATE platform_streams SET url=? WHERE platform='twitch' AND account_id=? AND url=?")
        .run(current, accountId, url);
    }
  }

  assignEvent(id: string, accountId: string, atMs: number): void {
    this.lifecycle.assignEvent(id, accountId, atMs);
  }

  startSession(
    accountId: string,
    streamId: string,
    startedAtMs: number,
    kind: 'platform' | 'manual',
    nowMs: number,
  ): string {
    return this.lifecycle.startSession(accountId, streamId, startedAtMs, kind, nowMs);
  }

  endSession(id: string, atMs: number, quality = 'observed'): void {
    this.lifecycle.endSession(id, atMs, quality);
  }

  deleteSession(id: string, atMs: number): void {
    this.lifecycle.deleteSession(id, atMs);
  }

  deleteManualSession(id: string, atMs: number): void {
    this.lifecycle.deleteManualSession(id, atMs);
  }

  sessionCalendar(from: number, to: number): CalendarDay[] {
    const starts = this.reads
      .prepare(
        `SELECT s.started_at_ms FROM sessions s WHERE s.started_at_ms>=? AND s.started_at_ms<?
         AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) ORDER BY s.started_at_ms`,
      )
      .pluck()
      .all(from, to) as number[];
    const counts = new Map<string, number>();
    for (const start of starts) {
      const day = moscowDay(start);
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    return Array.from(counts, ([day, count]) => ({ day, count }));
  }

  sessions(
    sessionId?: string | string[],
    offset = 0,
    limit = 100,
    botJson = '[]',
    range?: { from: number; to: number },
  ): Record<string, unknown>[] {
    return this.readSessions(sessionId, offset, limit, botJson, range, false).items;
  }

  historyPage(offset: number, limit: number, botJson: string, range?: { from: number; to: number }) {
    return this.readSessions(undefined, offset, limit, botJson, range, true);
  }

  private readSessions(
    sessionId: string | string[] | undefined,
    offset: number,
    limit: number,
    botJson: string,
    range: { from: number; to: number } | undefined,
    lookAhead: boolean,
  ): { items: Record<string, unknown>[]; hasMore: boolean } {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('INVALID_PAGINATION');
    const rows = this.reads
      .prepare(
        `SELECT s.*,
          (SELECT json_group_array(member_id) FROM session_groups g WHERE g.group_id=s.id) AS members_json,
          (SELECT count(*) FROM event_sessions es WHERE es.session_id=s.id) AS event_count,
          coalesce(
            (SELECT title FROM platform_streams p WHERE p.session_id=s.id AND trim(title)<>'' ORDER BY CASE platform WHEN 'twitch' THEN 0 ELSE 1 END,last_observed_at_ms DESC,account_id,external_id LIMIT 1),
            (SELECT title FROM stream_samples x WHERE x.session_id=s.id AND trim(title)<>'' ORDER BY observed_at_ms DESC LIMIT 1)
          ) AS primaryTitle,
          (SELECT json_group_array(platform) FROM (SELECT DISTINCT platform FROM platform_streams p WHERE p.session_id=s.id ORDER BY platform)) AS platforms_json,
          (SELECT json_group_array(json_object('platform',platform,'url',url)) FROM (SELECT platform,url FROM platform_streams p WHERE p.session_id=s.id AND url IS NOT NULL GROUP BY platform,url ORDER BY platform,min(started_at_ms),url)) AS urls_json
        FROM sessions s WHERE ${Array.isArray(sessionId) ? 's.id IN (SELECT value FROM json_each(?))' : '(? IS NULL OR s.id=?)'} AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)
         ${range ? 'AND s.started_at_ms>=? AND s.started_at_ms<?' : ''} ORDER BY started_at_ms DESC,s.id DESC LIMIT ? OFFSET ?`,
      )
      .all(
        ...(Array.isArray(sessionId) ? [JSON.stringify(sessionId)] : [sessionId ?? null, sessionId ?? null]),
        ...(range ? [range.from, range.to] : []),
        limit + Number(lookAhead),
        sessionId ? 0 : offset,
      ) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    // Only enrich visible sessions. Do not load events, samples or donations for the lookahead row.
    if (hasMore) rows.pop();
    const ids = JSON.stringify(rows.map((row) => row.id));
    const details = readSessionDetails(this.reads, ids, botJson);
    const items = rows.map((row) => formatSession(row, sessionId, details));
    return { items, hasMore };
  }

  platformStreams(sessionId: string): Record<string, unknown>[] {
    return this.db
      .prepare(
        `
      SELECT * FROM platform_streams WHERE session_id=?
      ORDER BY platform,account_id,external_id
    `,
      )
      .all(sessionId) as Record<string, unknown>[];
  }

  platformMissing(
    platform: 'twitch' | 'youtube',
    accountId: string,
    presentIds: string[],
    observedAtMs: number,
  ): boolean {
    validatePlatformMissing(platform, accountId, presentIds, observedAtMs);
    const present = new Set(presentIds);
    return this.db
      .transaction(() => {
        const open = this.db
          .prepare(
            `
        SELECT external_id,session_id,started_at_ms,last_observed_at_ms,offline_checks,first_missing_at_ms
        FROM platform_streams WHERE platform=? AND account_id=? AND ended_at_ms IS NULL
      `,
          )
          .all(platform, accountId) as {
          external_id: string;
          session_id: string;
          started_at_ms: number;
          last_observed_at_ms: number;
          offline_checks: number;
          first_missing_at_ms: number | null;
        }[];
        const affected = new Set<string>();
        let pending = false;
        for (const link of open) {
          if (present.has(link.external_id)) continue;
          if (observedAtMs <= link.last_observed_at_ms) {
            pending = true;
            continue;
          }
          const firstMissingAtMs = link.first_missing_at_ms ?? observedAtMs;
          const checks = link.offline_checks + 1;
          this.db
            .prepare(
              `
          UPDATE platform_streams SET last_observed_at_ms=?,offline_checks=?,first_missing_at_ms=?
          WHERE platform=? AND account_id=? AND external_id=? AND ended_at_ms IS NULL AND last_observed_at_ms<?
        `,
            )
            .run(observedAtMs, checks, firstMissingAtMs, platform, accountId, link.external_id, observedAtMs);
          if (checks >= 2) {
            this.db
              .prepare(
                `
            UPDATE platform_streams SET ended_at_ms=?
            WHERE platform=? AND account_id=? AND external_id=? AND ended_at_ms IS NULL
          `,
              )
              .run(firstMissingAtMs, platform, accountId, link.external_id);
            affected.add(link.session_id);
          } else pending = true;
        }
        this.endMissingSessions(affected);
        return pending;
      })
      .immediate();
  }

  private endMissingSessions(affected: Set<string>): void {
    for (const sessionId of affected) {
      const state = this.db
        .prepare(
          `
          SELECT MAX(ended_at_ms) AS ended_at_ms,
            SUM(CASE WHEN ended_at_ms IS NULL THEN 1 ELSE 0 END) AS open_links
          FROM platform_streams WHERE session_id=?
        `,
        )
        .get(sessionId) as { ended_at_ms: number | null; open_links: number };
      if (state.open_links === 0 && state.ended_at_ms !== null)
        this.lifecycle.endSessionInTransaction(sessionId, state.ended_at_ms, 'estimated');
    }
  }

  attachPlatformStream(
    sessionId: string,
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    startedAtMs: number,
    observedAtMs: number,
    url: string | null,
    title: string,
  ): void {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256)
      throw new Error('INVALID_PLATFORM_STREAM');
    this.platformLinks.validateInput(platform, accountId, externalId, startedAtMs, observedAtMs, url, title);
    this.db
      .transaction(() =>
        this.platformLinks.attachPlatformStreamInTransaction(
          sessionId,
          platform,
          accountId,
          externalId,
          startedAtMs,
          observedAtMs,
          url,
          title,
        ),
      )
      .immediate();
  }

  observePlatformStream(
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    startedAtMs: number,
    observedAtMs: number,
    url: string | null,
    title: string,
    confirmedPresentIds?: string[],
  ): string | null {
    this.platformLinks.validateInput(platform, accountId, externalId, startedAtMs, observedAtMs, url, title);
    if (
      confirmedPresentIds !== undefined &&
      (!Array.isArray(confirmedPresentIds) ||
        confirmedPresentIds.length > 1000 ||
        new Set(confirmedPresentIds).size !== confirmedPresentIds.length ||
        !confirmedPresentIds.includes(externalId) ||
        confirmedPresentIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256))
    )
      throw new Error('INVALID_PLATFORM_STREAM');
    return this.db
      .transaction(() => {
        const existing = this.db
          .prepare(
            `
        SELECT session_id,ended_at_ms,last_observed_at_ms,first_missing_at_ms
        FROM platform_streams WHERE platform=? AND account_id=? AND external_id=?
      `,
          )
          .get(platform, accountId, externalId) as
          | {
              session_id: string;
              ended_at_ms: number | null;
              last_observed_at_ms: number;
              first_missing_at_ms: number | null;
            }
          | undefined;
        if (existing?.ended_at_ms !== null && existing !== undefined) return null;

        let sessionId = existing?.session_id;
        if (sessionId === undefined) {
          // YouTube supports concurrent broadcasts. A new ID alone cannot prove
          // another broadcast ended; only a complete confirmed set can do that.
          const confirmed = confirmedPresentIds ?? (platform === 'twitch' ? [externalId] : undefined);
          if (confirmed && !this.supersedeProviderLinks(platform, accountId, externalId, observedAtMs, confirmed))
            return null;
          const selected = this.findOrCreateObservedSession(platform, accountId, externalId, startedAtMs, observedAtMs);
          if (selected === null) return null;
          sessionId = selected;
        }
        this.platformLinks.attachPlatformStreamInTransaction(
          sessionId,
          platform,
          accountId,
          externalId,
          startedAtMs,
          observedAtMs,
          url,
          title,
        );
        this.platformLinks.backfillPlatformEvents(sessionId, observedAtMs);
        return sessionId;
      })
      .immediate();
  }

  private findOrCreateObservedSession(
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    startedAtMs: number,
    observedAtMs: number,
  ): string | null {
    let sessionId: string;
    const active = this.db
      .prepare(
        `
          SELECT s.id,s.started_at_ms FROM sessions s
          WHERE s.kind='platform' AND s.ended_at_ms IS NULL
            AND EXISTS (SELECT 1 FROM platform_streams p WHERE p.session_id=s.id AND p.ended_at_ms IS NULL)
          ORDER BY s.started_at_ms DESC,s.id DESC LIMIT 1
        `,
      )
      .get() as { id: string; started_at_ms: number } | undefined;
    if (startedAtMs <= observedAtMs && active && observedAtMs >= active.started_at_ms) sessionId = active.id;
    else {
      // Do not close or reuse an unrelated open session for this provider account.
      const occupied = this.db
        .prepare('SELECT 1 FROM sessions WHERE account_id=? AND ended_at_ms IS NULL LIMIT 1')
        .get(accountId);
      const streamId = `${platform}:${externalId}`;
      const prior = this.db
        .prepare('SELECT 1 FROM sessions WHERE account_id=? AND stream_id=? LIMIT 1')
        .get(accountId, streamId);
      if (occupied || prior) return null;
      const recent = this.db
        .prepare(
          `SELECT s.id FROM sessions s
            WHERE s.kind='platform' AND s.ended_at_ms IS NOT NULL
              AND s.started_at_ms<=? AND s.ended_at_ms<=? AND s.ended_at_ms>=?
              AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)
              AND EXISTS(SELECT 1 FROM platform_streams p WHERE p.session_id=s.id AND p.platform=? AND p.account_id=?)
            ORDER BY s.ended_at_ms DESC,s.id DESC LIMIT 1`,
        )
        .get(startedAtMs, observedAtMs, startedAtMs - 60 * 60000, platform, accountId) as { id: string } | undefined;
      if (recent) {
        sessionId = recent.id;
        this.db.prepare("UPDATE sessions SET ended_at_ms=NULL,end_quality='unknown' WHERE id=?").run(sessionId);
      } else {
        sessionId = randomUUID();
        this.db
          .prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,NULL,'unknown')")
          .run(sessionId, accountId, streamId, 'platform', startedAtMs, observedAtMs);
      }
    }
    return sessionId;
  }

  private supersedeProviderLinks(
    platform: 'twitch' | 'youtube',
    accountId: string,
    externalId: string,
    observedAtMs: number,
    confirmedPresentIds: string[],
  ): boolean {
    const oldLinks = this.db
      .prepare(
        `
      SELECT external_id,session_id,started_at_ms,last_observed_at_ms,first_missing_at_ms
      FROM platform_streams
      WHERE platform=? AND account_id=? AND external_id<>? AND ended_at_ms IS NULL
        AND external_id NOT IN (SELECT value FROM json_each(?))
    `,
      )
      .all(platform, accountId, externalId, JSON.stringify(confirmedPresentIds)) as {
      external_id: string;
      session_id: string;
      started_at_ms: number;
      last_observed_at_ms: number;
      first_missing_at_ms: number | null;
    }[];
    if (oldLinks.some((link) => observedAtMs <= link.last_observed_at_ms)) return false;
    const affected = new Set<string>();
    for (const link of oldLinks) {
      // Do not invent continuous coverage across a collector outage. The old
      // stream end is estimated from its last observation / first missing poll.
      const endAtMs = Math.max(link.started_at_ms, link.first_missing_at_ms ?? link.last_observed_at_ms);
      this.db
        .prepare(
          `
        UPDATE platform_streams SET ended_at_ms=?
        WHERE platform=? AND account_id=? AND external_id=? AND ended_at_ms IS NULL
      `,
        )
        .run(endAtMs, platform, accountId, link.external_id);
      affected.add(link.session_id);
    }
    for (const oldSessionId of affected) {
      const state = this.db
        .prepare(
          `
        SELECT MAX(ended_at_ms) AS ended_at_ms,
          SUM(CASE WHEN ended_at_ms IS NULL THEN 1 ELSE 0 END) AS open_links
        FROM platform_streams WHERE session_id=?
      `,
        )
        .get(oldSessionId) as { ended_at_ms: number | null; open_links: number };
      if (state.open_links === 0 && state.ended_at_ms !== null)
        this.lifecycle.endSessionInTransaction(oldSessionId, state.ended_at_ms, 'estimated');
    }
    return true;
  }

  activeLogicalStream(): Record<string, unknown> | null {
    return (
      (this.db
        .prepare(
          `
      SELECT s.* FROM sessions s
      WHERE s.kind='platform' AND s.ended_at_ms IS NULL
        AND EXISTS (
          SELECT 1 FROM platform_streams p
          WHERE p.session_id=s.id AND p.ended_at_ms IS NULL
        )
      ORDER BY s.started_at_ms DESC,s.id DESC LIMIT 1
    `,
        )
        .get() as Record<string, unknown> | undefined) ?? null
    );
  }
}
