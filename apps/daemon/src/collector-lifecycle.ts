import type { TwitchConnection } from './twitch.js';
import type { DonationAlertsConnection } from './donationalerts.js';
import type { YouTubeConnection } from './youtube.js';
import type { StorePort } from './store-contract.js';

type Recoverable = {
  needsCycleRecovery(): boolean;
  recoverCycle(): Promise<void>;
};

/** Starts every configured provider and repairs only collectors that lost their next poll timer. */
export function startCollectorSet(
  twitch: TwitchConnection,
  da: DonationAlertsConnection,
  youtube: YouTubeConnection,
  youtubeSecondary: YouTubeConnection,
  onError: (provider: string, error: unknown) => void = (provider, error) =>
    console.error(`${provider} collector recovery failed`, error),
) {
  const providers = [
    ['twitch', twitch],
    ['donationalerts', da],
    ['youtube', youtube],
    ['youtubeSecondary', youtubeSecondary],
  ] as const;
  const failed = new Set<string>();
  const starting = new Set<string>();
  let stopped = false;
  const start = async (name: string, connection: (typeof providers)[number][1]) => {
    if (stopped || starting.has(name)) return;
    starting.add(name);
    try {
      await connection.start();
      failed.delete(name);
    } catch (error) {
      failed.add(name);
      onError(name, error);
    } finally {
      starting.delete(name);
    }
  };
  for (const [name, connection] of providers) void start(name, connection);
  const recoverable: [string, Recoverable][] = [
    ['twitch', twitch],
    ['youtube', youtube],
    ['youtubeSecondary', youtubeSecondary],
  ];
  const recovering = new Set<string>();
  const timer = setInterval(() => {
    for (const [name, connection] of providers) {
      if (failed.has(name)) void start(name, connection);
    }
    for (const [name, connection] of recoverable) {
      if (starting.has(name) || failed.has(name) || recovering.has(name) || !connection.needsCycleRecovery()) continue;
      recovering.add(name);
      void connection
        .recoverCycle()
        .catch((error) => onError(name, error))
        .finally(() => recovering.delete(name));
    }
  }, 60_000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

type Runtime = {
  db: StorePort<'collectionLifecycle'>;
  twitch: TwitchConnection;
  da: DonationAlertsConnection;
  youtube: YouTubeConnection;
  youtubeSecondary: YouTubeConnection;
};

/** Mark lifecycle rows before starting providers; roll back partial starts so callers can retry. */
export async function startCollectorRuntimes(runtimes: Iterable<Runtime>, stopping: () => boolean = () => false) {
  const active = [...runtimes],
    at = Date.now();
  const lifecycle = await Promise.allSettled(
    active.map((runtime) => runtime.db.call('collectionLifecycle', 'start', at)),
  );
  const failed = lifecycle.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') {
    await Promise.allSettled(active.map((runtime) => runtime.db.call('collectionLifecycle', 'stop', Date.now())));
    throw failed.reason;
  }
  if (stopping()) {
    await Promise.allSettled(active.map((runtime) => runtime.db.call('collectionLifecycle', 'stop', Date.now())));
    return [];
  }
  return active.map((runtime) =>
    startCollectorSet(runtime.twitch, runtime.da, runtime.youtube, runtime.youtubeSecondary),
  );
}
