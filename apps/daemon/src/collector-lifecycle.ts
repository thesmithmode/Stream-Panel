import type { TwitchConnection } from './twitch.js';
import type { DonationAlertsConnection } from './donationalerts.js';
import type { YouTubeConnection } from './youtube.js';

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
  const all = [twitch, da, youtube, youtubeSecondary];
  for (const connection of all) void connection.start();
  const recoverable: [string, Recoverable][] = [
    ['twitch', twitch],
    ['youtube', youtube],
    ['youtubeSecondary', youtubeSecondary],
  ];
  const recovering = new Set<string>();
  const timer = setInterval(() => {
    for (const [name, connection] of recoverable) {
      if (recovering.has(name) || !connection.needsCycleRecovery()) continue;
      recovering.add(name);
      void connection
        .recoverCycle()
        .catch((error) => onError(name, error))
        .finally(() => recovering.delete(name));
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
