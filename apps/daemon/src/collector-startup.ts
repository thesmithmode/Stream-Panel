export type CollectorStartupOptions = {
  isMaintenance(): Promise<boolean>;
  start(): Promise<Array<() => void>>;
  onStarted?: () => void;
  onError?: (error: unknown) => void;
  now?: () => number;
};

/** Run the initial backup once, whether collector startup succeeds now or later. */
export async function runInitialCollectorAttempt(
  attempt: () => Promise<void>,
  started: () => boolean,
  backup: () => void,
) {
  await attempt();
  if (!started()) backup();
}

/** Serializes collector startup, retries failures, and owns recovery cleanup. */
export function createCollectorStartup(options: CollectorStartupOptions) {
  // Retry delays measure elapsed time; platform event timestamps still use wall time.
  const now = options.now ?? (() => performance.now());
  let starting: Promise<void> | undefined;
  let stopped = false;
  let started = false;
  let failures = 0;
  let retryAt = 0;
  let recoveryStops: Array<() => void> = [];

  const attempt = (): Promise<void> => {
    if (stopped || started || starting || now() < retryAt) return starting ?? Promise.resolve();
    const operation = (async () => {
      if ((await options.isMaintenance()) || stopped) return;
      const stops = await options.start();
      if (stopped) {
        for (const stop of stops) stop();
        return;
      }
      recoveryStops = stops;
      started = true;
      failures = 0;
      retryAt = 0;
      options.onStarted?.();
    })()
      .catch((error: unknown) => {
        if (stopped) return;
        options.onError?.(error);
        retryAt = now() + Math.min(60_000, 2_000 * 2 ** Math.min(failures++, 5));
      })
      .finally(() => {
        starting = undefined;
      });
    starting = operation;
    return operation;
  };

  return {
    attempt,
    get started() {
      return started;
    },
    stop(): Promise<void> {
      if (!stopped) {
        stopped = true;
        for (const stop of recoveryStops.splice(0)) stop();
      }
      return starting ?? Promise.resolve();
    },
  };
}
