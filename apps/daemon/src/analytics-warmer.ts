import { analyticsSettings, analyticsCalculationSettings } from './analytics-settings.js';
import type { ConfigurationPort } from './config.js';
import type { StorePort } from './store-contract.js';
type Runtime = {
  configuration: ConfigurationPort;
  db: StorePort<'warmAnalytics' | 'changes' | 'advanceAnalytics' | 'analytics'> & {
    queueStatus?: () => { pending: number };
    onChange?: (listener: () => void) => () => void;
  };
};
type WarmStatus = { state: 'idle' | 'live' | 'preparing' | 'ready' | 'error'; readyAt: number; errors: number };
const status = new WeakMap<object, WarmStatus>();
export function analyticsWarmStatus(db: object): WarmStatus {
  return status.get(db) ?? { state: 'idle', readyAt: 0, errors: 0 };
}
/** Serial background catch-up: bounded SQLite chunks, then idle checks once a minute. */
export function startAnalyticsWarmer(
  runtimes: () => Iterable<Runtime>,
  enabled: () => boolean,
  onError: (operation: string, code: string) => void,
) {
  const versions = new WeakMap<object, string>();
  const windows = new WeakMap<object, { signature: string; toMs: number; index: number }>();
  let stopped = false,
    running = false,
    dirty = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const subscriptions = new Map<Runtime, () => void>();
  const schedule = (delay: number) => {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(() => void run(), delay);
  };
  const wake = () => {
    if (stopped || dirty) return;
    dirty = true;
    if (!running) schedule(250);
  };
  const run = async () => {
    if (stopped || running) return;
    running = true;
    dirty = false;
    let preparing = false;
    const active = new Set(runtimes());
    for (const [runtime, unsubscribe] of subscriptions)
      if (!active.has(runtime)) {
        unsubscribe();
        subscriptions.delete(runtime);
      }
    for (const runtime of active)
      if (!subscriptions.has(runtime) && runtime.db.onChange) subscriptions.set(runtime, runtime.db.onChange(wake));
    if (enabled())
      for (const runtime of active) {
        if (stopped) break;

        if ((runtime.db.queueStatus?.().pending ?? 0) > 0) {
          preparing = true;
          continue;
        }
        let operation = 'changes';
        try {
          const cfg = runtime.configuration.value;
          const change = await runtime.db.call('changes');
          if (stopped) break;
          // Live reports have their own on-demand path. Keep historical jobs durable
          // and drain them when the logical stream closes, rather than rebuilding
          // all history and moving windows for each incoming message or sample.
          if (change.activeStream != null) {
            versions.delete(runtime.db);
            windows.delete(runtime.db);
            status.set(runtime.db, { ...analyticsWarmStatus(runtime.db), state: 'live' });
            continue;
          }
          const rules = analyticsCalculationSettings(cfg.analyticsSettings),
            includeBots = analyticsSettings(cfg.analyticsSettings).includeBots;
          const signature = JSON.stringify([
            change.versions.activity,
            change.versions.people,
            change.versions.donations,
            change.versions.follows,
            rules,
            includeBots,
            cfg.excludedBotLogins,
            cfg.twitch?.userId,
            cfg.youtube?.userId ?? cfg.youtubeAccountId,
          ]);
          // Following queries use the exact requested period. Speculative moving
          // windows would enqueue expensive reads even when the facts are unchanged.
          if (versions.get(runtime.db) === signature) continue;
          const options = {
            ...rules,
            rollingCore: true,
            fromMs: 0,
            toMs: Date.now(),
            excludedLogins: includeBots ? (false as const) : cfg.excludedBotLogins,
            ownerId: cfg.twitch?.userId ?? '',
            youtubeAccount: cfg.youtube?.userId ?? cfg.youtubeAccountId ?? '',
          };
          status.set(runtime.db, { ...analyticsWarmStatus(runtime.db), state: 'preparing' });
          operation = 'advanceAnalytics';
          const queued = await runtime.db.call('advanceAnalytics', options);
          if (stopped) break;
          if (queued.pending) {
            preparing = true;
            continue;
          }
          operation = 'warmAnalytics';
          const result =
            windows.get(runtime.db)?.signature === signature
              ? { preparing: false }
              : await runtime.db.call('warmAnalytics', options, false);
          if (stopped) break;
          preparing ||= result.preparing;
          if (!result.preparing) {
            // Keep a fixed end while a multi-slice report is being prepared. Moving
            // bounds would create a fresh job on every tick and never finish it.
            let job = windows.get(runtime.db);
            if (!job || job.signature !== signature) {
              job = { signature, toMs: Math.floor(Date.now() / 60000) * 60000, index: 0 };
              windows.set(runtime.db, job);
            }
            if (job.index < 2) {
              if ((runtime.db.queueStatus?.().pending ?? 0) > 0) {
                preparing = true;
                continue;
              }
              const days = [7, 30][job.index]!;
              operation = 'analytics';
              const report = await runtime.db.call('analytics', {
                ...options,
                fromMs: job.toMs - days * 86400000,
                toMs: job.toMs,
                source: 'all',
                category: '',
                summaryOnly: true,
                includeInsights: true,
              });
              if (stopped) break;
              if (!report.preparing) job.index++;
            }
            if (job.index === 2) {
              versions.set(runtime.db, signature);
              status.set(runtime.db, { ...analyticsWarmStatus(runtime.db), state: 'ready', readyAt: Date.now() });
              windows.delete(runtime.db);
            } else preparing = true;
          }
        } catch (error) {
          if (!stopped) {
            const prior = analyticsWarmStatus(runtime.db);
            status.set(runtime.db, { ...prior, state: 'error', errors: prior.errors + 1 });
            const message = error instanceof Error ? error.message : '';
            onError(operation, /^[A-Z][A-Z_0-9]{0,63}$/.test(message) ? message : 'ANALYTICS_ERROR');
          }
        }
      }
    running = false;
    schedule(preparing || dirty ? 250 : 60000);
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  };
}
