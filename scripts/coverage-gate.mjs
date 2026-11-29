import lib from 'istanbul-lib-coverage';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { failures, formatCoverageDiff, metrics, warnings } from './coverage-policy.mjs';
const expected = [];
async function inventory(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await inventory(path);
    else if (/\.(ts|svelte)$/.test(path) && !path.endsWith('.d.ts') && !path.endsWith('.test.ts'))
      expected.push(resolve(path));
  }
}
for (const dir of ['packages/core/src', 'apps/daemon/src', 'apps/web/src']) await inventory(dir);
const map = lib.createCoverageMap({});
const inputErrors = [];
let reportCount = 0;
async function collect(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Missing coverage input: ${directory}`);
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collect(path);
    else if (entry.name === 'coverage-final.json' || (directory.endsWith('browser') && entry.name.endsWith('.json'))) {
      let raw;
      try {
        raw = JSON.parse(await readFile(path, 'utf8'));
      } catch (error) {
        throw new Error(`Invalid coverage report ${path}: ${error.message}`);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(`Invalid coverage report ${path}: expected an object of source coverage`);
      reportCount++;
      for (const [source, data] of Object.entries(raw)) {
        if (!expected.includes(resolve(source))) continue;
        try {
          map.addFileCoverage({ ...data, path: resolve(source) });
        } catch (error) {
          throw new Error(`Invalid coverage data for ${source} in ${path}: ${error.message}`);
        }
      }
    }
  }
}
try {
  if (process.argv[2] === 'segments') await collect('coverage/segments');
  else {
    const root = process.argv[2] ?? 'coverage';
    await collect(join(root, 'node'));
    try {
      await collect(join(root, 'browser'));
    } catch (error) {
      if (!error.message.startsWith('Missing coverage input:')) throw error;
    }
  }
} catch (error) {
  inputErrors.push(error.message);
}
function baselineMap(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
    throw new Error('expected a snapshot object');
  if (
    typeof snapshot.sourceSha !== 'string' ||
    !snapshot.sourceSha ||
    !snapshot.total ||
    typeof snapshot.total !== 'object' ||
    !snapshot.files ||
    typeof snapshot.files !== 'object' ||
    Array.isArray(snapshot.total) ||
    Array.isArray(snapshot.files)
  )
    throw new Error('expected sourceSha, total metrics and a per-file files object');
  const validateSummary = (summary, label) => {
    for (const metric of metrics) {
      const value = summary?.[metric];
      if (
        !value ||
        !Number.isFinite(value.covered) ||
        !Number.isFinite(value.total) ||
        !Number.isFinite(value.pct) ||
        value.pct < 0 ||
        value.pct > 100
      )
        throw new Error(`invalid ${metric} baseline summary for ${label}`);
    }
  };
  for (const metric of metrics) validateSummary({ [metric]: snapshot.total[metric] }, 'total');
  const entries = Object.entries(snapshot.files);
  for (const [path, summary] of entries) {
    if (!path) throw new Error('invalid empty source path in baseline');
    validateSummary(summary, path);
  }
  const files = Object.fromEntries(entries.map(([path, summary]) => [resolve(path), summary]));
  return {
    sourceSha: snapshot.sourceSha,
    files: () => Object.keys(files),
    fileCoverageFor: (path) => {
      if (!files[path]) throw new Error(`baseline entry not found for ${path}`);
      return { toSummary: () => ({ data: files[path] }) };
    },
  };
}

let baseline = null;
const baselinePath = process.env.STREAM_PANEL_COVERAGE_BASELINE
  ? resolve(process.env.STREAM_PANEL_COVERAGE_BASELINE)
  : new URL('./coverage-baseline.json', import.meta.url);
try {
  try {
    const snapshot = JSON.parse(await readFile(baselinePath, 'utf8'));
    baseline = baselineMap(snapshot);
  } catch (error) {
    const label = baselinePath instanceof URL ? baselinePath.pathname : baselinePath;
    throw new Error(`Invalid per-file coverage baseline ${label}: ${error.message}`);
  }
} catch (error) {
  inputErrors.push(error.message);
}
const violations = failures(map, expected, baseline);
let totalSummary = {};
try {
  const summary = map.getCoverageSummary()?.data;
  if (!summary || typeof summary !== 'object') throw new Error('expected metric summary object');
  totalSummary = summary;
} catch (error) {
  inputErrors.push(`Invalid combined coverage summary: ${error.message}`);
}
const diff = formatCoverageDiff(map, expected, baseline);
console.log(diff);
if (!baseline)
  console.warn(
    'Per-file branch/function coverage is advisory until the measured baseline snapshot is restored.',
  );
for (const warning of warnings(map, baseline)) console.warn(`Coverage warning: ${warning}`);
console.log('Combined Node + browser coverage:', totalSummary);
let coveredPaths = [];
try {
  coveredPaths = map.files();
} catch (error) {
  inputErrors.push(`Invalid combined coverage file list: ${error.message}`);
}
const perFile = {};
for (const path of coveredPaths) {
  try {
    perFile[path] = map.fileCoverageFor(path).toSummary().data;
  } catch (error) {
    perFile[path] = {};
    inputErrors.push(`Invalid per-file coverage summary for ${path}: ${error.message}`);
  }
}
await mkdir('coverage', { recursive: true });
let serializedCoverage = {};
try {
  serializedCoverage = map.toJSON();
} catch (error) {
  inputErrors.push(`Invalid combined coverage data: ${error.message}`);
}
await writeFile('coverage/coverage-final.json', JSON.stringify(serializedCoverage));
await writeFile(
  'coverage/coverage-summary.json',
  JSON.stringify({ total: totalSummary, ...perFile }, null, 2),
);
await writeFile('coverage/coverage-diff.txt', `${diff}\n`);
const candidateFiles = Object.fromEntries(
  Object.entries(perFile).map(([path, summary]) => [
    relative(process.cwd(), path),
    Object.fromEntries(['lines', 'branches', 'functions'].map((metric) => [metric, summary[metric]])),
  ]),
);
const candidate = {
  sourceSha: process.env.GITHUB_SHA ?? 'local',
  workflowRunId: process.env.GITHUB_RUN_ID ?? null,
  capturedAt: new Date().toISOString(),
  total: Object.fromEntries(['lines', 'branches', 'functions'].map((metric) => [metric, totalSummary[metric]])),
  files: candidateFiles,
};
await writeFile('coverage/coverage-baseline-candidate.json', `${JSON.stringify(candidate, null, 2)}\n`);
const allViolations = [...inputErrors, ...violations];
if (!reportCount) allViolations.push('No coverage reports were read');
if (allViolations.length) {
  console.error(allViolations.join('\n'));
  process.exitCode = 1;
}
