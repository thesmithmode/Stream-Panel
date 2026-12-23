import test from 'node:test';
import assert from 'node:assert/strict';
import { createCollectorStartup, runInitialCollectorAttempt } from '../src/collector-startup.js';

test('initial attempt runs backup exactly once whether startup succeeds or is deferred', async () => {
  let started = false;
  let backups = 0;
  await runInitialCollectorAttempt(
    async () => {
      started = true;
      backups++;
    },
    () => started,
    () => backups++,
  );
  assert.equal(backups, 1);
  started = false;
  await runInitialCollectorAttempt(
    async () => undefined,
    () => started,
    () => backups++,
  );
  assert.equal(backups, 2);
});

test('maintenance keeps collectors stopped until the next attempt', async () => {
  let maintenance = true;
  let starts = 0;
  const controller = createCollectorStartup({
    isMaintenance: async () => maintenance,
    start: async () => {
      starts++;
      return [() => undefined];
    },
  });
  await controller.attempt();
  assert.equal(starts, 0);
  maintenance = false;
  await controller.attempt();
  assert.equal(starts, 1);
  assert.equal(controller.started, true);
  controller.stop();
});

test('failed start is reported and retried after backoff', async () => {
  let now = 100;
  let calls = 0;
  let startedCallbacks = 0;
  const errors: unknown[] = [];
  const controller = createCollectorStartup({
    isMaintenance: async () => false,
    start: async () => {
      calls++;
      if (calls === 1) throw new Error('temporary');
      return [() => undefined];
    },
    onError: (error: unknown) => errors.push(error),
    onStarted: () => startedCallbacks++,
    now: () => now,
  });
  await controller.attempt();
  await controller.attempt();
  assert.equal(calls, 1);
  now += 2_000;
  await controller.attempt();
  assert.equal(calls, 2);
  assert.equal(controller.started, true);
  assert.equal(errors.length, 1);
  assert.equal(startedCallbacks, 1);
  controller.stop();
});

test('clock corrections neither postpone nor skip collector startup backoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22, 12) });
  let elapsed = 500,
    calls = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const controller = createCollectorStartup({
    isMaintenance: async () => false,
    start: async () => {
      if (++calls < 3) throw Error('temporary storage outage');
      return [];
    },
  });
  await controller.attempt();
  t.mock.timers.setTime(Date.now() + 3_600_000);
  elapsed += 1_999;
  await controller.attempt();
  assert.equal(calls, 1, 'forward correction does not prematurely hammer a failing store');
  elapsed++;
  await controller.attempt();
  assert.equal(calls, 2);
  t.mock.timers.setTime(Date.now() - 7_200_000);
  elapsed += 4_000;
  await controller.attempt();
  assert.equal(controller.started, true, 'a corrected server clock does not leave all providers offline for hours');
  await controller.stop();
});

test('shutdown during startup stops recovery handles and blocks future starts', async () => {
  let release!: (stops: Array<() => void>) => void;
  let starts = 0;
  let stopped = 0;
  const controller = createCollectorStartup({
    isMaintenance: async () => false,
    start: () => {
      starts++;
      return new Promise<Array<() => void>>((resolve) => {
        release = resolve;
      });
    },
  });
  const pending = controller.attempt();
  await Promise.resolve();
  let stopFinished = false;
  const stopping = controller.stop().then(() => {
    stopFinished = true;
  });
  await Promise.resolve();
  assert.equal(stopFinished, false, 'shutdown waits for the in-flight startup to drain');
  release([() => stopped++]);
  await Promise.all([pending, stopping]);
  await controller.attempt();
  assert.equal(starts, 1);
  assert.equal(stopped, 1);
  assert.equal(controller.started, false);
});

test('concurrent attempts share one startup', async () => {
  let release!: (stops: Array<() => void>) => void;
  let starts = 0;
  const controller = createCollectorStartup({
    isMaintenance: async () => false,
    start: () => {
      starts++;
      return new Promise<Array<() => void>>((resolve) => {
        release = resolve;
      });
    },
  });
  const first = controller.attempt();
  const second = controller.attempt();
  await Promise.resolve();
  release([() => undefined]);
  await Promise.all([first, second]);
  assert.equal(starts, 1);
  controller.stop();
});

test('startup rejection after shutdown is ignored', async () => {
  let rejectStart!: (error: Error) => void;
  const errors: unknown[] = [];
  const controller = createCollectorStartup({
    isMaintenance: async () => false,
    start: () =>
      new Promise<Array<() => void>>((_resolve, reject) => {
        rejectStart = reject;
      }),
    onError: (error: unknown) => errors.push(error),
  });
  const pending = controller.attempt();
  await Promise.resolve();
  const stopping = controller.stop();
  rejectStart(new Error('shutdown'));
  await Promise.all([pending, stopping]);
  assert.deepEqual(errors, []);
});
