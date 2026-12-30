import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createBaselineMap, failures, formatCoverageDiff, warnings } from '../../scripts/coverage-policy.mjs';

const metrics = ['lines', 'branches', 'functions'];

function fileCoverage(counts) {
  const data = Object.fromEntries(
    metrics.map((metric) => {
      const { covered, total } = counts[metric];
      return [metric, { covered, total, skipped: 0, pct: total === 0 ? 100 : (covered / total) * 100 }];
    }),
  );
  return { toSummary: () => ({ data }) };
}

function coverageMap(files) {
  const names = Object.keys(files);
  const total = Object.fromEntries(
    metrics.map((metric) => {
      const covered = names.reduce((sum, path) => sum + files[path][metric].covered, 0);
      const count = names.reduce((sum, path) => sum + files[path][metric].total, 0);
      return [metric, { covered, total: count, skipped: 0, pct: count === 0 ? 100 : (covered / count) * 100 }];
    }),
  );
  return {
    files: () => names,
    fileCoverageFor: (path) => fileCoverage(files[path]),
    getCoverageSummary: () => ({ data: total }),
  };
}

const full = { covered: 1000, total: 1000 };
const low = { covered: 5, total: 10 };
const allCovered = { lines: full, branches: full, functions: full };

test('the hard gate keeps the 95 percent aggregate and per-file line floors', () => {
  const healthyAtFloor = coverageMap({
    '/runtime.ts': {
      lines: { covered: 19, total: 20 },
      branches: { covered: 19, total: 20 },
      functions: { covered: 19, total: 20 },
    },
  });
  assert.deepEqual(failures(healthyAtFloor, ['/runtime.ts']), []);

  const lowCoverage = coverageMap({
    '/runtime.ts': {
      lines: { covered: 18, total: 20 },
      branches: { covered: 18, total: 20 },
      functions: { covered: 18, total: 20 },
    },
  });
  const violations = failures(lowCoverage, ['/runtime.ts']);
  assert.ok(violations.some((entry) => entry.startsWith('Total lines:')));
  assert.ok(violations.some((entry) => entry.startsWith('/runtime.ts: lines')));
});

test('per-file branches and functions are reported as warnings while no baseline exists', () => {
  const map = coverageMap({
    '/well-covered.ts': allCovered,
    '/thin.ts': {
      lines: full,
      branches: low,
      functions: low,
    },
  });
  assert.deepEqual(failures(map, ['/well-covered.ts', '/thin.ts']), []);
  assert.deepEqual(warnings(map), [
    '/thin.ts: branches 50.00% below 90% advisory level',
    '/thin.ts: functions 50.00% below 90% advisory level',
  ]);
});

test('per-file branch/function floors ratchet from the measured baseline with five percentage points of room', () => {
  const baseline = coverageMap({
    '/runtime.ts': {
      lines: full,
      branches: { covered: 100, total: 100 },
      functions: { covered: 80, total: 100 },
    },
    '/other.ts': allCovered,
  });
  const withinTolerance = coverageMap({
    '/runtime.ts': {
      lines: full,
      branches: { covered: 95, total: 100 },
      functions: { covered: 75, total: 100 },
    },
    '/other.ts': allCovered,
  });
  assert.deepEqual(failures(withinTolerance, ['/runtime.ts', '/other.ts'], baseline), []);

  const regression = coverageMap({
    '/runtime.ts': {
      lines: full,
      branches: { covered: 94, total: 100 },
      functions: { covered: 74, total: 100 },
    },
    '/other.ts': allCovered,
  });
  const violations = failures(regression, ['/runtime.ts', '/other.ts'], baseline).join('\n');
  assert.match(violations, /branches 94\.00% < baseline 100\.00% - 5pp \(95\.00%\)/);
  assert.match(violations, /functions 74\.00% < baseline 80\.00% - 5pp \(75\.00%\)/);
});

test('a source file without a baseline record fails with a candidate update instruction', () => {
  const baseline = coverageMap({
    '/runtime.ts': { lines: full, branches: full, functions: full },
  });
  const current = coverageMap({
    '/runtime.ts': { lines: full, branches: full, functions: full },
    '/new-file.ts': { lines: full, branches: full, functions: full },
  });
  assert.match(
    failures(current, ['/runtime.ts', '/new-file.ts'], baseline).join('\n'),
    /Missing per-file coverage baseline for \/new-file.ts: add the measured record from the CI candidate/,
  );
});

test('invalid baseline percentages fail closed', () => {
  const baseline = {
    files: () => ['/runtime.ts'],
    fileCoverageFor: () => ({
      toSummary: () => ({
        data: {
          branches: { pct: Number.NaN },
          functions: { pct: 100 },
        },
      }),
    }),
  };
  const current = coverageMap({
    '/runtime.ts': { lines: full, branches: full, functions: full },
  });
  assert.match(
    failures(current, ['/runtime.ts'], baseline).join('\n'),
    /Invalid baseline branches coverage for \/runtime.ts/,
  );
});

// Combined coverage from workflow 52606582709, artifact 18180577898.
const extractedModules = [
  'apps/daemon/src/twitch-chatters.ts',
  'apps/daemon/src/twitch-subscriptions.ts',
  'apps/daemon/src/youtube-background.ts',
  'apps/daemon/src/youtube-chat.ts',
  'apps/daemon/src/youtube-metadata.ts',
  'apps/daemon/src/youtube-viewers.ts',
  'packages/core/src/analytics-history-address.ts',
  'packages/core/src/analytics-history-aggregate-result.ts',
  'packages/core/src/analytics-history-background.ts',
  'packages/core/src/analytics-history-cached.ts',
  'packages/core/src/analytics-history-clock.ts',
  'packages/core/src/analytics-history-finalize-people.ts',
  'packages/core/src/analytics-history-legacy-merge.ts',
  'packages/core/src/analytics-history-membership.ts',
  'packages/core/src/analytics-history-prepare.ts',
  'packages/core/src/analytics-history-presentation.ts',
  'packages/core/src/analytics-history-projection-cache.ts',
  'packages/core/src/analytics-history-record-metrics.ts',
  'packages/core/src/analytics-history-session-report.ts',
  'packages/core/src/analytics-history-stream-cache.ts',
  'packages/core/src/analytics-history-tree-fold.ts',
  'packages/core/src/audience-directory.ts',
  'packages/core/src/audience-query-bots.ts',
  'packages/core/src/audience-query-events.ts',
  'packages/core/src/audience-query-people.ts',
  'packages/core/src/audience-query-presence.ts',
  'packages/core/src/audience-query-summary.ts',
  'packages/core/src/audience-query-youtube.ts',
  'packages/core/src/channel-overview.ts',
  'packages/core/src/collection-log.ts',
  'packages/core/src/follower-storage.ts',
  'packages/core/src/insight-cards.ts',
  'packages/core/src/insight-helpers.ts',
  'packages/core/src/profile-changes.ts',
  'packages/core/src/profile-memberships.ts',
  'packages/core/src/stream-observations.ts',
  'packages/core/src/stream-reports.ts',
  'packages/core/src/stream-session-lifecycle.ts',
  'packages/core/src/stream-session-platform-links.ts',
  'packages/core/src/youtube-storage.ts',
].map((path) => [path, '2f7cbe4354828f4e517c2f189bbdd57bd5b28048']);

// Only line counts were refreshed for the two unchanged modules after adding retry and warm-up tests.
// The branch and function floors still come from the original combined report.
test('history line measurements retain the original branch and function baselines', async () => {
  const { files } = JSON.parse(
    await readFile(new URL('../../scripts/coverage-baseline.json', import.meta.url), 'utf8'),
  );
  const lineUpdates = Object.entries(files).filter(([, entry]) => entry.linesSourceSha);
  assert.deepEqual(
    lineUpdates.map(([path, entry]) => [
      path,
      entry.linesSourceSha,
      entry.lines.covered,
      entry.lines.total,
      entry.branches.pct,
      entry.functions.pct,
    ]),
    [
      [
        'packages/core/src/analytics-history-background.ts',
        'b66a1739e68d0e9eced7544989da25e385f4099b',
        142,
        142,
        94.44,
        100,
      ],
      [
        'packages/core/src/analytics-history-prepare.ts',
        'b66a1739e68d0e9eced7544989da25e385f4099b',
        54,
        54,
        85.71,
        100,
      ],
    ],
  );
});

test('the measured snapshot and separately measured files pass the no-regression gate', async () => {
  const baseline = JSON.parse(await readFile(new URL('../../scripts/coverage-baseline.json', import.meta.url), 'utf8'));
  assert.equal(baseline.sourceSha, 'b32c6ba47ddf51d1eb4d20384a3eaf745858fbda');
  assert.equal(baseline.workflowRunId, 46248401823);
  assert.equal(baseline.artifactId, 15304328882);
  assert.equal(baseline.total.branches.pct, 95.58);
  assert.equal(baseline.total.functions.pct, 96.34);
  assert.throws(
    () =>
      createBaselineMap({
        ...baseline,
        total: { ...baseline.total, branches: { ...baseline.total.branches, pct: 101 } },
      }),
    /invalid branches baseline summary for total/,
  );
  const baselineMap = createBaselineMap(baseline);
  const files = Object.fromEntries(
    Object.entries(baseline.files).map(([path, summary]) => [
      path,
      Object.fromEntries(
        metrics.map((metric) => [metric, { covered: summary[metric].covered, total: summary[metric].total }]),
      ),
    ]),
  );
  const map = coverageMap(Object.fromEntries(Object.entries(files).map(([path, summary]) => [resolve(path), summary])));
  const supplemental = Object.entries(baseline.files).filter(([, summary]) => summary.sourceSha);
  assert.deepEqual(
    supplemental.map(([path, summary]) => [path, summary.sourceSha]),
    [
      ['apps/web/src/viewed-data.ts', '9bc797f1314a92d61527f85ca7904bfd1c2596e4'],
      // Combined coverage from workflow 50527250117, artifact 17326140332.
      ['apps/daemon/src/collector-lifecycle.ts', '4a44054421fe89fedb0fa5dfc0026c8c5a0fccff'],
      ['apps/web/src/ComparisonPanel.svelte', '4a44054421fe89fedb0fa5dfc0026c8c5a0fccff'],
      ['apps/web/src/StreamComparison.svelte', '4a44054421fe89fedb0fa5dfc0026c8c5a0fccff'],
      ['packages/core/src/stream-comparison.ts', '4a44054421fe89fedb0fa5dfc0026c8c5a0fccff'],
      // Measured locally with Node and Chromium on the same source revision.
      ['apps/daemon/src/collector-startup.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['apps/web/src/panel-cache.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['apps/web/src/person-selection.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['apps/web/src/server-versions.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['packages/core/src/live-stream-report-cache.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['packages/core/src/observed-minute-queries.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['packages/core/src/report-memory.ts', '6e89f3f15f30018e97552c392be47967a408a9e2'],
      ['apps/web/src/comparison-data.ts', '656fffe2bc5236b7bfb77584a265d5d33700e488'],
      // Combined coverage from workflow 51142787681, artifact 17582158737 (40/40, 17/17, 5/5).
      ['apps/web/src/EmptyCalendarMonth.svelte', '86ad5638f9234ebb46c547f60997c7990f0d2a21'],
      // Combined coverage from workflow 51169170997, artifact 17594451923 (49/49, 39/40, 2/2).
      ['apps/web/src/person-option-labels.ts', '97e68000dec2723413d5e8242a1fef8ef858cb26'],
      ...extractedModules,
      ['packages/core/src/overview-activity.ts', '635aa2967e0ceb08fed678ade43e8a7783dd33b6'],
      ['packages/core/src/overview-message-schema.ts', '635aa2967e0ceb08fed678ade43e8a7783dd33b6'],
    ],
  );
  assert.equal(baselineMap.files().length - supplemental.length, 200);
  assert.deepEqual(
    failures(
      map,
      Object.keys(files).map((path) => resolve(path)),
      baselineMap,
    ),
    [],
  );
});

test('missing expected files and an empty report fail closed', () => {
  const map = coverageMap({
    '/runtime.ts': { lines: full, branches: full, functions: full },
  });
  assert.match(failures(map, ['/runtime.ts', '/new-file.ts']).join('\n'), /Missing source coverage: \/new-file.ts/);
  assert.match(failures(coverageMap({}), ['/runtime.ts']).join('\n'), /No source coverage collected/);
});

test('non-finite and out-of-range percentages are invalid instead of silently passing', () => {
  const map = {
    files: () => ['/runtime.ts'],
    fileCoverageFor: () => ({
      toSummary: () => ({
        data: {
          lines: { pct: Number.NaN },
          branches: { pct: 101 },
          functions: { pct: 100 },
        },
      }),
    }),
    getCoverageSummary: () => ({
      data: {
        lines: { pct: Number.NaN },
        branches: { pct: 100 },
        functions: { pct: 100 },
      },
    }),
  };
  const violations = failures(map, ['/runtime.ts']).join('\n');
  assert.match(violations, /Invalid total lines coverage/);
  assert.match(violations, /Invalid lines coverage for \/runtime.ts/);
  assert.match(violations, /Invalid branches coverage for \/runtime.ts/);
});

test('file coverage diff shows additions, missing sources, counts and baseline deltas', () => {
  const baseline = coverageMap({
    '/runtime.ts': {
      lines: { covered: 90, total: 100 },
      branches: { covered: 90, total: 100 },
      functions: { covered: 90, total: 100 },
    },
    '/removed.ts': { lines: full, branches: full, functions: full },
  });
  const current = coverageMap({
    '/runtime.ts': {
      lines: { covered: 95, total: 100 },
      branches: { covered: 85, total: 100 },
      functions: { covered: 90, total: 100 },
    },
    '/added.ts': { lines: full, branches: full, functions: full },
  });
  const diff = formatCoverageDiff(current, ['/runtime.ts', '/missing.ts'], baseline);
  assert.match(diff, /Coverage diff by source file/);
  assert.match(diff, /~ \/runtime.ts — covered \| lines 95\.00% \(95\/100\) \+5\.00pp/);
  assert.match(diff, /branches 85\.00% \(85\/100\) -5\.00pp \[floor 85\.00%\]/);
  assert.match(diff, /\+ \/added.ts — new source/);
  assert.match(diff, /! \/missing.ts — missing coverage/);
  assert.match(diff, /- \/removed.ts — removed from source inventory/);
});

test('first-run file matrix makes the missing baseline explicit', () => {
  const map = coverageMap({
    '/runtime.ts': { lines: full, branches: low, functions: full },
  });
  const report = formatCoverageDiff(map, ['/runtime.ts']);
  assert.match(report, /no prior per-file baseline; deltas unavailable/);
  assert.match(report, /branches 50\.00% \(5\/10\) WARN/);
});
