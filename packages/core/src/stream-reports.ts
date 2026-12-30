import type Database from 'better-sqlite3';
import type { AudienceQueries } from './audience-queries.js';
import type { SessionGroups } from './session-groups.js';
import type { AnalyticsHistory } from './analytics-history.js';
import type { StreamSessions } from './stream-sessions.js';
import type { PersonBots } from './person-bots.js';
import { compareStreams, type ComparisonSettings } from './stream-comparison.js';
import { viewersPreview, type AnalyticsOptions } from './analytics.js';

export class StreamReports {
  constructor(
    private readonly reads: Database.Database,
    private readonly groups: Pick<SessionGroups, 'root'>,
    private readonly streams: Pick<StreamSessions, 'sessions' | 'historyPage'>,
    private readonly queries: Pick<AudienceQueries, 'botJson' | 'sessionRow'>,
    private readonly history: Pick<AnalyticsHistory, 'cachedStreamPreview' | 'query' | 'report' | 'streamReport'>,
    private readonly bots: Pick<PersonBots, 'decorate'>,
  ) {}

  sessions(
    sessionId?: string,
    offset = 0,
    limit = 100,
    excludedBotLogins: readonly string[] | false = [],
    range?: { from: number; to: number },
  ) {
    return this.streams.sessions(
      sessionId ? this.groups.root(sessionId) : undefined,
      offset,
      limit,
      this.queries.botJson(excludedBotLogins),
      range,
    );
  }

  sessionHistoryPage(
    offset: number,
    limit: number,
    excludedBotLogins: readonly string[] | false,
    range?: { from: number; to: number },
  ) {
    return this.streams.historyPage(offset, limit, this.queries.botJson(excludedBotLogins), range);
  }

  compareSessions(ids: string[], settings: ComparisonSettings = {}) {
    if (
      !Array.isArray(ids) ||
      ids.length < 2 ||
      ids.length > 4 ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 256)
    )
      throw Error('INVALID_SESSION_COMPARISON');
    const roots = ids.map((id) => this.groups.root(id));
    if (new Set(roots).size !== ids.length) throw Error('INVALID_SESSION_COMPARISON');
    return compareStreams(
      this.history,
      roots,
      this.streams.sessions(roots, 0, 4, this.queries.botJson(settings.excludedLogins)),
      settings,
    );
  }

  streamMetadata(sessionId: string) {
    sessionId = this.groups.root(sessionId);
    this.queries.sessionRow(sessionId);
    return this.reads
      .prepare(
        `SELECT observed_at_ms AS at,category_id AS categoryId,category_name AS categoryName,title
      FROM stream_samples WHERE session_id=? AND (twitch_viewers IS NOT NULL OR category_id<>'' OR title<>'') ORDER BY observed_at_ms`,
      )
      .all(sessionId);
  }

  insights(
    sessionId?: string,
    excludedBotLogins: readonly string[] | false = [],
    options: Partial<AnalyticsOptions> = {},
  ) {
    const id = sessionId ? this.groups.root(sessionId) : undefined;
    const session = this.insightSession(id);
    const now = Date.now(),
      to = session
        ? Math.min(
            session.end ?? options.toMs ?? (now - session.start >= 60000 ? Math.floor(now / 60000) * 60000 : now),
            now,
            options.toMs ?? now,
          )
        : (options.toMs ?? now);
    const settings: AnalyticsOptions = {
      ...options,
      fromMs: session ? session.start : (options.fromMs ?? 0),
      toMs: to,
      excludedLogins: excludedBotLogins === false ? false : [...excludedBotLogins],
      includeInsights: true,
      ...(id ? { sessionId: id } : {}),
    };
    const report = id ? this.history.streamReport(settings) : this.history.report(settings);
    return { insights: report.insights ?? [], preparing: report.preparing === true, comparisonToMs: to };
  }

  private insightSession(id: string | undefined) {
    const session = id
      ? (this.reads
          .prepare(
            'SELECT started_at_ms AS start,ended_at_ms AS end FROM sessions WHERE id=? AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=sessions.id)',
          )
          .get(id) as { start: number; end: number | null } | undefined)
      : undefined;
    if (id && !session) throw new Error('SESSION_NOT_FOUND');
    return session;
  }

  analytics(options: AnalyticsOptions) {
    const report = this.history.query(
      options.sessionId ? { ...options, sessionId: this.groups.root(options.sessionId) } : options,
    );
    return { ...report, audience: this.bots.decorate(report.audience, (p) => p.id) };
  }

  viewersPreview(options: AnalyticsOptions) {
    if (!options.sessionId || options.panel) throw new Error('INVALID_ANALYTICS_FILTER');
    return this.reads.transaction(() =>
      viewersPreview(this.reads, { ...options, sessionId: this.groups.root(options.sessionId!) }),
    )();
  }

  cachedStreamPreview(options: AnalyticsOptions) {
    if (!options.sessionId) return;
    return this.reads.transaction(() => {
      const report = this.history.cachedStreamPreview({ ...options, sessionId: this.groups.root(options.sessionId!) });
      return report && { ...report, audience: this.bots.decorate(report.audience, (p) => p.id) };
    })();
  }
}
