import { historyProjection } from './analytics-history-projection-cache.js';
import { sessionReport } from './analytics-history-session-report.js';
import { recordMetrics } from './analytics-history-record-metrics.js';
import { prepareStreams } from './analytics-history-prepare.js';
import { rollingMembership } from './analytics-history-membership.js';
import { cachedHistory } from './analytics-history-cached.js';
import { historyAddress } from './analytics-history-address.js';
import { foldHistory } from './analytics-history-tree-fold.js';
import { finalizePeople } from './analytics-history-finalize-people.js';
import { assembleAggregate, collectAggregateInsights } from './analytics-history-aggregate-result.js';
import { mergePeople, mergeCategories, mergeHours, mergeClockBuckets } from './analytics-history-legacy-merge.js';
import { AnalyticsHistoryBackground } from './analytics-history-background.js';
import { AnalyticsHistoryStreamCache, type HistoryCachePolicy } from './analytics-history-stream-cache.js';
import { clockBuckets as calculateClockBuckets } from './analytics-history-clock.js';
import { clockResult, reportPage, reportProjection } from './analytics-history-presentation.js';
import type {
  Session,
  Report,
  ClockResponse,
  Person,
  Stream,
  Category,
  Hour,
  Progress,
  ClockBucket,
} from './analytics-history-presentation.js';
export type { ClockBucket } from './analytics-history-presentation.js';
import { analyticsPresentationSchema } from './change-revisions.js';
import { classifyCore, normalizeCoreOptions } from './core-classification.js';
import { HistoryTree } from './history-tree.js';
import { analyticsStreamCacheSchema } from './schema.js';
import { StreamFacts } from './stream-facts.js';
import { latestFollowerChecksSql } from './follower-queries.js';
import { streamInsights, InsightAccumulator } from './insights.js';
import { mergeClockActivity, type ClockActivity } from './clock-activity.js';
import { AnalyticsWorkspace } from './analytics-workspace.js';
import { AnalyticsReportCache } from './analytics-report-cache.js';
import { HistoryTimeline } from './history-timeline.js';
import { LiveStreamReportCache } from './live-stream-report-cache.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { ReportMemory } from './report-memory.js';
import { performance } from 'node:perf_hooks';
import { audienceAnalytics, analyticsMetadata, validateAnalyticsOptions, type AnalyticsOptions } from './analytics.js';
/** Incremental, derived closed-stream reports. Facts and public event IDs are untouched. */
export class AnalyticsHistory {
  private readonly backgroundJobs: AnalyticsHistoryBackground;
  private readonly streamCache: AnalyticsHistoryStreamCache;
  private readonly reportCache: AnalyticsReportCache<Report>;
  private readonly facts: StreamFacts;
  private readonly tree: HistoryTree;
  private statements = new Map<string, Database.Statement>();
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  private readonly completed: ReportMemory<Report, AnalyticsWorkspace<Person>>;
  get completedBytes() {
    return this.completed.bytes;
  }
  private readonly projections = new ReportMemory<Report>(16, 8 * 1024 * 1024, 4 * 1024 * 1024);
  private readonly jobs = new Map<
    string,
    {
      iterator: Generator<Progress, Report, void>;
      touchedAt: number;
      workspace: AnalyticsWorkspace<Person>;
      liveRevision: string;
      validation: Report;
    }
  >();
  private pruneJobs(now = Date.now()) {
    for (const [key, job] of this.jobs)
      if (now - job.touchedAt > 300000) {
        job.workspace.dispose();
        this.jobs.delete(key);
      }
  }
  constructor(
    private readonly db: Database.Database,
    private readonly cachePolicy: HistoryCachePolicy = {},
  ) {
    this.streamCache = new AnalyticsHistoryStreamCache(db, cachePolicy, (sql) => this.statement(sql));
    this.completed = new ReportMemory(16, cachePolicy.maxCompletedBytes ?? 16 * 1024 * 1024);
    db.exec(analyticsStreamCacheSchema);
    if (!db.prepare("SELECT revision FROM ui_revisions WHERE domain='analyticsPresentation'").get())
      db.transaction(() => db.exec(analyticsPresentationSchema)).immediate();
    this.reportCache = new AnalyticsReportCache(db, cachePolicy.maxReportBytes);
    this.facts = new StreamFacts(db, cachePolicy);
    this.tree = new HistoryTree(db, cachePolicy);
    this.backgroundJobs = new AnalyticsHistoryBackground({
      statement: (sql) => this.statement(sql),
      facts: this.facts,
      streamReport: (options) => this.streamReport(options),
      rollingMembership: (options) => this.rollingMembership(options),
      sessions: (options) => this.sessions(options),
      annotationsRevision: () => this.annotationsRevision(),
      followerRevision: () => this.followerRevision(),
      report: (options) => this.report(options),
      advanceOne: (options) => this.advanceOne(options),
      warmReport: (options) => this.warmReport(options),
    });
    if (db.pragma('temp_store', { simple: true }) !== 1) db.pragma('temp_store=FILE');
    db.pragma('temp.cache_size=-2048');
  }
  close() {
    this.memberships.clear();
    this.addresses.clear();
    this.projections.clear();
    this.liveStreams.clear();
    for (const job of this.jobs.values()) job.workspace.dispose();
    this.jobs.clear();
    this.completed.clear();
  }
  clockAudience(options: AnalyticsOptions): ClockResponse {
    const core = this.rollingMembership(options);
    return core.preparing ? core : this.resolve(core.options, true, true);
  }
  private checkWorkspace(workspace: AnalyticsWorkspace<Person>) {
    for (;;) {
      try {
        workspace.checkBudget();
        return;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'ANALYTICS_WORKSPACE_LIMIT') throw error;
        if (this.completed.releaseWorkspace()) continue;
        const pending = [...this.jobs].find(([, job]) => job.workspace !== workspace);
        if (pending) {
          pending[1].workspace.dispose();
          this.jobs.delete(pending[0]);
          continue;
        }
        throw error;
      }
    }
  }
  private budgetChecked = false;
  private checkCacheBudget() {
    if (this.budgetChecked) return;
    this.db.transaction(() => this.streamCache.trimCache('', '')).immediate();
    this.budgetChecked = true;
  }
  private sessions(options: AnalyticsOptions): Session[] {
    return this.statement(
      `SELECT s.id,s.started_at_ms,s.ended_at_ms,coalesce((SELECT sum(v.activity+v.money) FROM analytics_fact_versions v WHERE v.session_id=s.id OR v.session_id IN(SELECT member_id FROM session_groups WHERE group_id=s.id)),0) AS revision,(SELECT json_group_array(member_id) FROM session_groups WHERE group_id=s.id) members FROM sessions s
   WHERE NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id) AND s.started_at_ms<? AND coalesce(s.ended_at_ms,?)>? ${options.sessionId ? 'AND s.id=?' : ''} ${options.membershipOnly ? 'AND s.ended_at_ms IS NOT NULL' : ''} ORDER BY s.started_at_ms,s.id`,
    ).all(options.toMs, options.toMs, options.fromMs, ...(options.sessionId ? [options.sessionId] : [])) as Session[];
  }
  private followerRevision() {
    // A repeated check of the same payload must not rebuild unchanged history.
    // Seek the latest check for each distinct payload instead of scanning all checks.
    return this.statement(
      `SELECT source,account_id,snapshot_id AS id FROM (${latestFollowerChecksSql}) ORDER BY source,account_id`,
    ).all();
  }
  private build(options: AnalyticsOptions, session: Session): Report {
    const report = this.facts.read(options, session.id, session.started_at_ms, session.ended_at_ms);
    if (options.membershipOnly) return report;
    const clockBuckets = this.facts.details(
      options,
      session.id,
      session.started_at_ms,
      session.ended_at_ms,
      () => calculateClockBuckets(report, options),
      report,
    );
    return { ...report, clockBuckets, insights: streamInsights(report, options.timezone) };
  }
  prepare(options: AnalyticsOptions, sessions = this.sessions(options)) {
    this.pruneJobs();
    this.checkCacheBudget();
    return prepareStreams(
      {
        statement: (sql) => this.statement(sql),
        streamCache: this.streamCache,
        build: (input, session) => this.build(input, session),
      },
      options,
      sessions,
    );
  }
  private readonly liveStreams = new LiveStreamReportCache<Report>();
  private liveReport(options: AnalyticsOptions, session: Session, present?: (snapshot: Report) => Report) {
    const key = session.id + ':' + this.streamCache.key(options, session);
    const revision = String(session.revision);
    return (
      this.liveStreams.get(key, revision, present) ??
      this.liveStreams.set(key, revision, this.build(options, session), present)
    );
  }
  streamReport(options: AnalyticsOptions): Report {
    const session = this.sessions(options).find((s) => s.id === options.sessionId);
    if (!session) return audienceAnalytics(this.db, options);
    if (session.ended_at_ms === null) return this.liveReport(options, session);
    const cached = this.streamCache.cached(options, session, 0);
    if (cached) return cached;
    const report = this.build(options, session);
    this.streamCache.save(options, session, 0, report);
    return report;
  }
  recordMetrics(id: string, excludedLogins: string[] | false) {
    return recordMetrics((sql) => this.statement(sql), this.facts, id, excludedLogins);
  }
  advance(options: AnalyticsOptions) {
    return this.backgroundJobs.advance(options);
  }
  private advanceOne(options: AnalyticsOptions) {
    return this.backgroundJobs.advanceOne(options);
  }
  private warmReport(options: AnalyticsOptions) {
    return this.backgroundJobs.warmReport(options);
  }
  warm(options: AnalyticsOptions, bakeCategories = false) {
    return this.backgroundJobs.warm(options, bakeCategories);
  }
  private annotationsRevision() {
    return this.statement("SELECT revision FROM ui_revisions WHERE domain='analyticsPresentation'").get();
  }
  query(options: AnalyticsOptions): Report {
    const { streamPreview, ...query } = options;
    const preview = Boolean(
      streamPreview &&
      query.sessionId &&
      !query.panel &&
      this.statement('SELECT 1 FROM sessions WHERE id=? AND ended_at_ms IS NOT NULL').get(query.sessionId),
    );
    const core = this.rollingMembership(query, preview);
    if (core.preparing) {
      if (preview)
        return {
          ...this.sessionReport({ ...query, rollingCore: undefined, corePeople: [] }),
          preparing: true,
          streamPreview: true,
        };
      return core;
    }
    options = core.options;
    return options.sessionId
      ? reportProjection(this.sessionReport(options), options)
      : this.resolve(options, options.summaryOnly ?? false);
  }
  private readonly memberships = new ReportMemory<string[]>(8, 4 * 1024 * 1024);
  private rollingMembership(
    options: AnalyticsOptions,
    cachedOnly = false,
  ): { preparing: false; options: AnalyticsOptions } | (Report & { preparing: true }) {
    return rollingMembership(
      {
        statement: (sql) => this.statement(sql),
        sessions: (input) => this.sessions(input),
        annotationsRevision: () => this.annotationsRevision(),
        resolve: (input, historical) => this.resolve(input, historical),
        memberships: this.memberships,
      },
      options,
      cachedOnly,
    );
  }
  cachedStreamPreview(options: AnalyticsOptions): Report | undefined {
    if (!options.streamPreview || !options.sessionId || options.panel) return;
    const { streamPreview: _preview, ...query } = options;
    const core = this.rollingMembership(query, true);
    if (!core.preparing) return this.sessionReport(core.options, true);
    const report = this.sessionReport({ ...query, rollingCore: undefined, corePeople: [] }, true);
    return report && { ...report, preparing: true, streamPreview: true };
  }
  private sessionReport(options: AnalyticsOptions): Report;
  private sessionReport(options: AnalyticsOptions, cachedOnly: true): Report | undefined;
  private sessionReport(options: AnalyticsOptions, cachedOnly = false): Report | undefined {
    return sessionReport(
      {
        db: this.db,
        statement: (sql) => this.statement(sql),
        liveReport: (input, session, present) => this.liveReport(input, session, present),
        facts: this.facts,
        completed: this.completed,
        reportCache: this.reportCache,
        cachePolicy: this.cachePolicy,
      },
      options,
      cachedOnly,
    );
  }
  report(options: AnalyticsOptions): Report {
    return this.resolve(options, true);
  }
  private addresses = new Map<
    string,
    { sessions: Session[]; canonical: AnalyticsOptions; fingerprint: string; liveRevision: string }
  >();
  private resolve(options: AnalyticsOptions, historical: boolean, clockOnly?: false): Report;
  private resolve(options: AnalyticsOptions, historical: boolean, clockOnly: true): ClockResponse;
  private resolve(options: AnalyticsOptions, historical: boolean, clockOnly = false): Report | ClockResponse {
    this.checkCacheBudget();
    // Validate filters without loading audience facts on a completed-cache hit.
    if (
      !Number.isSafeInteger(options.fromMs) ||
      options.fromMs < 0 ||
      !Number.isSafeInteger(options.toMs) ||
      options.toMs <= options.fromMs
    )
      throw new Error('INVALID_ANALYTICS_FILTER');
    validateAnalyticsOptions(options);
    options = normalizeCoreOptions(options);
    const { sessions, live, canonical, fingerprint, liveRevision } = historyAddress(
      {
        addresses: this.addresses,
        statement: (sql) => this.statement(sql),
        sessions: (input) => this.sessions(input),
        annotationsRevision: () => this.annotationsRevision(),
        followerRevision: () => this.followerRevision(),
      },
      options,
      historical,
    );
    const { hit, output } = historyProjection(
      { statement: (sql) => this.statement(sql), projections: this.projections },
      options,
      clockOnly,
      fingerprint,
      liveRevision,
      live,
    );
    if (hit) return hit;

    const cached = cachedHistory(
      {
        db: this.db,
        statement: (sql) => this.statement(sql),
        completed: this.completed,
        reportCache: this.reportCache,
      },
      { options, historical, clockOnly, live, fingerprint, liveRevision, output },
    );
    if (cached) return cached;
    if (!historical && sessions.length <= 200) {
      try {
        const value = audienceAnalytics(this.db, options);
        if (!live) this.completed.set(fingerprint, value);
        return output(reportPage(value, undefined, options));
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'ANALYTICS_RANGE_TOO_LARGE') throw error;
      }
    }
    const now = Date.now();
    this.pruneJobs(now);
    // Fixed cutoffs may run concurrently. A moving request advances its cutoff
    // while polling, so finish the snapshot that started its preparation.
    const jobKey = live && !options.movingEnd ? fingerprint + ':' + options.toMs : fingerprint;
    let job = this.jobs.get(jobKey);
    if (!job) {
      // Each browser/filter keeps its own progress, with a bounded LRU budget.
      while (this.jobs.size >= 4) {
        const key = this.jobs.keys().next().value!;
        this.jobs.get(key)!.workspace.dispose();
        this.jobs.delete(key);
      }
      const validation = analyticsMetadata(options);
      const workspace = new AnalyticsWorkspace<Person>(this.db);
      job = {
        iterator: this.aggregate(options, sessions, validation, workspace),
        touchedAt: now,
        workspace,
        liveRevision,
        validation,
      };
    }
    this.jobs.delete(jobKey);
    this.jobs.set(jobKey, job);
    job.touchedAt = now;
    const validation = job.validation;
    let next: IteratorResult<Progress, Report>;
    try {
      next = job.iterator.next();
    } catch (error) {
      this.jobs.delete(jobKey);
      job.workspace.dispose();
      throw error;
    }
    if (!next.done)
      return clockOnly
        ? { filters: validation.filters, ...next.value, stage: 'aggregate' }
        : { ...validation, ...next.value, stage: 'aggregate' };
    this.jobs.delete(jobKey);
    next.value.clockRevision = fingerprint;
    try {
      const value = clockOnly
        ? clockResult(next.value, job.workspace, options)
        : reportPage(next.value, job.workspace, options);
      if (!live && historical && (this.cachePolicy.availableBytes?.() ?? Infinity) >= 1024 * 1024 * 1024) {
        const { fromMs, toMs, ...scopeOptions } = canonical;
        const period =
          options.fromMs === 0
            ? 'all'
            : ([7, 30].find((days) => options.toMs - options.fromMs === days * 86400000) ?? [fromMs, toMs]);
        const scope = createHash('sha256')
          .update(
            JSON.stringify([
              Object.fromEntries(Object.entries(scopeOptions).sort(([a], [b]) => a.localeCompare(b))),
              period,
            ]),
          )
          .digest('hex');
        this.reportCache.save(fingerprint, scope, next.value, job.workspace, !this.backgroundJobs.background);
      }
      this.completed.set(fingerprint, next.value, { workspace: job.workspace, liveRevision: job.liveRevision });
      // A caller can finish its snapshot after a write. Do not publish
      // that page under the newer revision seen by the last polling request.
      return clockOnly ? value : output(value as Report, job.liveRevision);
    } catch (error) {
      job.workspace.dispose();
      throw error;
    }
  }
  private *aggregate(
    options: AnalyticsOptions,
    sessions: Session[],
    validation: ReturnType<typeof audienceAnalytics>,
    workspace: AnalyticsWorkspace<Person>,
  ): Generator<Progress, Report, void> {
    if (!sessions.length || !this.tree.allowed())
      return yield* this.legacyAggregate(options, sessions, validation, workspace);
    const sliceStart = performance.now();
    const timezone = options.timezone ?? 'Europe/Moscow';
    const { fold, processed } = yield* foldHistory(
      {
        tree: this.tree,
        cache: this.streamCache,
        statement: (sql) => this.statement(sql),
        streamReport: (input) => this.streamReport(input),
        build: (input, session) => this.build(input, session),
        background: () => this.backgroundJobs.background,
      },
      options,
      sessions,
      workspace,
      timezone,
    );
    const people = workspace.people,
      selectedStreams = fold.selectedStreams,
      sample = fold.sample;
    if (options.membershipOnly) {
      const preferences = new Map(
        (
          this.statement('SELECT person_id,manual_core FROM person_preferences').all() as {
            person_id: string;
            manual_core: number | null;
          }[]
        ).map((p) => [p.person_id, p.manual_core]),
      );
      const coreRoster = fold.people
        .filter((p) => {
          const override = preferences.get(p.id);
          return override == null
            ? fold.selectedStreams >= 12 &&
                classifyCore(p.coreAttendanceCount, fold.selectedStreams, options.regularThresholdPercent ?? 80, null)
            : override === 1;
        })
        .map((p) => p.id)
        .sort();
      return { ...validation, coreRoster, summary: { ...validation.summary, streams: fold.selectedStreams } };
    }
    for (const person of fold.people) people.set(person.id, person);
    for (const [id, people] of fold.categoryPeople) for (const person of people) workspace.categoryPerson(id, person);
    const categoryRows = new Map(fold.categories.map((c) => [c.id, c])),
      categories = new Map(fold.availableCategories.map((c) => [c.id, c]));
    const hours = new Map(fold.hours.map((c) => [`${c.day}:${c.hour}`, c])),
      clockRows = new Map(fold.clock.map((c) => [`${c.day}:${c.resolution}:${c.minute}`, c]));
    const activityClock = new Map(fold.activityClock.map((c) => [`${c.day}:${c.minute}`, c]));
    const insightBuilder = options.includeInsights
      ? new InsightAccumulator(workspace.insightPeople, timezone, options.insightSessionId)
      : undefined;
    if (insightBuilder && fold.insights) insightBuilder.append(fold.insights);
    const { summary, composition } = yield* this.finalizePeople(options, selectedStreams, people, sessions.length);
    const daily = new HistoryTimeline(timezone, people);
    daily.append(fold.daily);
    const seen = new Set<string>();
    const streams = fold.streams.map(({ row, visitors }) => {
      const newInPeriod = visitors.filter((id) => !seen.has(id)).length;
      visitors.forEach((id) => seen.add(id));
      return {
        ...row,
        core: visitors.filter((id) => people.get(id)?.core).length,
        newInPeriod,
        returning: visitors.length - newInPeriod,
      };
    });
    this.checkWorkspace(workspace);
    this.tree.collect(
      [...this.jobs.values()]
        .map((j) => j.workspace.reductionRoot())
        .concat([...this.completed.values()].map((c) => c.workspace?.reductionRoot()))
        .filter((key): key is string => !!key),
    );
    const insights = yield* collectAggregateInsights(insightBuilder, sliceStart, processed, sessions.length);
    return assembleAggregate({
      db: this.db,
      statement: (sql) => this.statement(sql),
      options,
      sessions,
      sample,
      validation,
      workspace,
      daily,
      streams,
      categoryRows,
      categories,
      clockRows,
      hours,
      activityClock,
      summary,
      composition,
      insights,
    });
  }
  private *finalizePeople(
    options: AnalyticsOptions,
    selectedStreams: number,
    people: AnalyticsWorkspace<Person>['people'],
    total: number,
  ) {
    return yield* finalizePeople(this.db, (sql) => this.statement(sql), options, selectedStreams, people, total);
  }
  private *legacyAggregate(
    options: AnalyticsOptions,
    sessions: Session[],
    validation: ReturnType<typeof audienceAnalytics>,
    workspace: AnalyticsWorkspace<Person>,
  ): Generator<Progress, Report, void> {
    let sliceStart = performance.now();
    const active = new Map<string, Report>(),
      read = (session: Session) => {
        if (session.ended_at_ms === null) {
          let report = active.get(session.id);
          if (!report) {
            report = this.streamReport({ ...options, sessionId: session.id });
            active.set(session.id, report);
          }
          return report;
        }
        let report = this.streamCache.cached(options, session, 0);
        if (!report) {
          report = this.build(options, session);
          this.streamCache.save(options, session, 0, report, !this.backgroundJobs.background);
        }
        return report;
      };
    let processed = 0;
    const people = workspace.people,
      streams: Stream[] = [],
      categoryRows = new Map<string, Category>(),
      hours = new Map<string, Hour>(),
      clockRows = new Map<string, ClockBucket>(),
      categories = new Map<string, { id: string; name: string }>();
    const activityClock = new Map<string, ClockActivity>();
    const insightBuilder = options.includeInsights
      ? new InsightAccumulator(workspace.insightPeople, options.timezone, options.insightSessionId)
      : undefined;
    let sample: Report | undefined;
    let selectedStreams = 0;
    for (const session of sessions) {
      const report = read(session);
      sample = report;
      if (insightBuilder) {
        const start = report.activityWindows[0]?.from ?? session.started_at_ms,
          end = report.activityWindows.at(-1)?.to ?? start;
        const recording = this.statement('SELECT recording_started_at_ms AS start FROM sessions WHERE id=?').get(
          session.id,
        ) as { start: number };
        const gaps = this.statement(
          "SELECT 1 FROM collection_gaps WHERE source IN('twitch','youtube') AND started_at_ms<? AND coalesce(ended_at_ms,?)>? LIMIT 1",
        ).get(end, end, start);
        const tips = this.statement(
          "SELECT i.person_id AS personId,e.occurred_at_ms AS at FROM event_sessions es CROSS JOIN effective_events e ON e.id=es.event_id JOIN identities i ON i.id=e.identity_id WHERE es.session_id=? AND e.type='donation' AND e.occurred_at_ms>=? AND e.occurred_at_ms<?",
        ).all(session.id, start, end) as { personId: string; at: number }[];
        insightBuilder.add(report, recording.start <= start && !gaps, tips);
      }
      mergeClockActivity(report.activityClock, activityClock);
      if (report.summary.streams) selectedStreams++;
      for (const category of report.availableCategories) categories.set(category.id, category);
      const stream = report.streamComparison[0];
      if (stream) streams.push({ ...stream });
      mergePeople(report, people);
      mergeCategories(report, categoryRows, workspace);
      mergeHours(report, hours);
      mergeClockBuckets(report, clockRows);
      workspace.addClock(session.id, report.clockBuckets ?? []);
      this.checkWorkspace(workspace);
      processed++;
      if (performance.now() - sliceStart > 250) {
        yield { preparing: true, ready: processed, total: sessions.length * 2 };
        sliceStart = performance.now();
      }
    }
    if (!sample)
      return { ...audienceAnalytics(this.db, options), ...(options.includeInsights ? { insights: [] } : {}) };
    const { summary, composition } = yield* this.finalizePeople(options, selectedStreams, people, sessions.length);
    const daily = new HistoryTimeline(options.timezone ?? 'Europe/Moscow', people);
    const streamsById = new Map(streams.map((stream) => [stream.id, stream]));
    for (const session of sessions) {
      const report = read(session),
        stream = streamsById.get(session.id);
      daily.add(report);
      if (stream) {
        const visitors = report.audience
          .filter((person) => person.attendanceSessionIds.length)
          .map((person) => person.id);
        stream.core = visitors.filter((id) => people.get(id)?.core).length;
        stream.newInPeriod = visitors.filter((id) => people.firstVisit(id)).length;
        stream.returning = visitors.length - stream.newInPeriod;
      }
      this.checkWorkspace(workspace);
      processed++;
      if (performance.now() - sliceStart > 250) {
        yield { preparing: true, ready: processed, total: sessions.length * 2 };
        sliceStart = performance.now();
      }
    }
    const insights = yield* collectAggregateInsights(insightBuilder, sliceStart, processed, sessions.length);
    return assembleAggregate({
      db: this.db,
      statement: (sql) => this.statement(sql),
      options,
      sessions,
      sample,
      validation,
      workspace,
      daily,
      streams,
      categoryRows,
      categories,
      clockRows,
      hours,
      activityClock,
      summary,
      composition,
      insights,
    });
  }
}
