import type Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import type { AnalyticsOptions } from './analytics.js';
import type { StreamFacts } from './stream-facts.js';
import type { Report, Session } from './analytics-history-presentation.js';
type Membership = { preparing: false; options: AnalyticsOptions } | (Report & { preparing: true });
type Dependencies = {
  statement: (sql: string) => Database.Statement;
  facts: StreamFacts;
  streamReport: (options: AnalyticsOptions) => Report;
  rollingMembership: (options: AnalyticsOptions) => Membership;
  sessions: (options: AnalyticsOptions) => Session[];
  annotationsRevision: () => unknown;
  followerRevision: () => unknown;
  report: (options: AnalyticsOptions) => Report;
  advanceOne: (options: AnalyticsOptions) => { pending: number };
  warmReport: (options: AnalyticsOptions) => Report;
};
export class AnalyticsHistoryBackground {
  constructor(private readonly deps: Dependencies) {}
  private warmedRevision = '';
  /** Bounded serial batches avoid an idle delay for every historical stream. */
  advance(options: AnalyticsOptions) {
    const start = performance.now();
    let result: { pending: number };
    do {
      result = this.deps.advanceOne(options);
    } while (result.pending && performance.now() - start < 200);
    return result;
  }
  advanceOne(options: AnalyticsOptions) {
    const job = this.deps
      .statement(
        `SELECT j.session_id,j.attempts FROM analytics_jobs j WHERE retry_at_ms<=? ORDER BY priority DESC,requested_at_ms,session_id LIMIT 1`,
      )
      .get(Date.now()) as { session_id: string; attempts: number } | undefined;
    if (!job) return { pending: 0 };
    const session = this.deps
      .statement(
        `SELECT s.id,s.started_at_ms,s.ended_at_ms,coalesce((SELECT sum(v.activity+v.money) FROM analytics_fact_versions v WHERE v.session_id=s.id OR v.session_id IN(SELECT member_id FROM session_groups WHERE group_id=s.id)),0) revision,(SELECT json_group_array(member_id) FROM session_groups WHERE group_id=s.id) members FROM sessions s WHERE s.id=coalesce((SELECT group_id FROM session_groups WHERE member_id=?),?) AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)`,
      )
      .get(job.session_id, job.session_id) as Session | undefined;
    if (!session) {
      this.deps.statement('DELETE FROM analytics_jobs WHERE session_id=?').run(job.session_id);
      return { pending: 1 };
    }
    const before = this.deps.facts.versions(session.id);
    try {
      this.deps.streamReport({ ...options, fromMs: 0, sessionId: session.id });
      const after = this.deps.facts.versions(session.id);
      if (before.activity === after.activity && before.money === after.money)
        this.deps
          .statement(
            'DELETE FROM analytics_jobs WHERE session_id=? OR session_id IN(SELECT member_id FROM session_groups WHERE group_id=?)',
          )
          .run(session.id, session.id);
    } catch (error) {
      const attempts = job.attempts + 1;
      this.deps
        .statement('UPDATE analytics_jobs SET attempts=?,retry_at_ms=?,error=? WHERE session_id=?')
        .run(
          attempts,
          Date.now() + Math.min(300000, 1000 * 2 ** Math.min(attempts, 8)),
          error instanceof Error ? error.message : 'ANALYTICS_JOB_FAILED',
          job.session_id,
        );
      throw error;
    }
    return { pending: (this.deps.statement('SELECT count(*) n FROM analytics_jobs').get() as { n: number }).n };
  }
  private warming:
    { revision: string; categories: string[]; index: number; targetRevision: string; toMs: number } | undefined;
  background = false;
  warmReport(options: AnalyticsOptions) {
    this.background = true;
    try {
      return this.deps.report(options);
    } finally {
      this.background = false;
    }
  }
  warm(options: AnalyticsOptions, bakeCategories = false) {
    if (options.rollingCore) {
      const core = this.deps.rollingMembership(options);
      if (core.preparing) return core;
      options = core.options;
    }
    // Bake the landing report, not a Cartesian product of moving windows.
    // Freeze an unfinished snapshot so moving time and live polls cannot restart it.
    const current: AnalyticsOptions = {
      ...options,
      source: 'all',
      category: '',
      fromMs: 0,
      toMs: options.toMs,
      summaryOnly: true,
      includeInsights: true,
    };
    const sessions = this.deps.sessions(current);
    const { fromMs, toMs, ...settings } = current;
    void fromMs;
    void toMs;
    const structure = JSON.stringify([
      settings,
      bakeCategories,
      sessions.map((s) => ({ ...s, revision: s.ended_at_ms === null ? 0 : s.revision })),
      this.deps.annotationsRevision(),
      this.deps.followerRevision(),
    ]);
    const revision = JSON.stringify([
      structure,
      sessions.filter((s) => s.ended_at_ms === null).map((s) => [s.id, s.revision]),
    ]);
    if (revision === this.warmedRevision) return { preparing: false, ready: 1, total: 1 };
    if (this.warming?.revision !== structure) {
      const categories = bakeCategories
        ? (this.deps
            .statement(
              "SELECT category_id AS id FROM stream_samples WHERE category_id<>'' AND category_name<>'' GROUP BY category_id ORDER BY count(*) DESC,category_id LIMIT 6",
            )
            .all() as { id: string }[])
        : [];
      this.warming = {
        revision: structure,
        toMs: current.toMs,
        categories: ['', ...categories.map((c) => c.id)],
        index: 0,
        targetRevision: revision,
      };
    }
    const job = this.warming,
      report = this.deps.warmReport({ ...current, toMs: job.toMs, category: job.categories[job.index]! });
    if (report.preparing) return { preparing: true, ready: report.ready ?? 0, total: report.total ?? 1 };
    // Advance only the unfinished report; do not reread/clone all completed
    // categories on every background slice. Yield between ready reports too.
    job.index++;
    if (job.index < job.categories.length) return { preparing: true, ready: job.index, total: job.categories.length };
    this.warmedRevision = job.targetRevision;
    this.warming = undefined;
    return { preparing: this.warmedRevision !== revision, ready: 1, total: 1 };
  }
}
