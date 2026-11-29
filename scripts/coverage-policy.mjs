import { resolve } from 'node:path';

export const metrics = ['lines', 'branches', 'functions'];

// Keep the established aggregate and per-file line gates. Per-file
// branch/function floors use the measured snapshot below; warning mode is the
// fallback when no baseline is available. The old policy never gated them per file.
export const totalThreshold = 95;
export const fileLinesThreshold = 95;
export const fileMetricWarningThreshold = 90;
export const fileMetricRegressionTolerance = 5;

function validateBaselineSummary(summary, label) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary))
    throw new Error(`invalid baseline summary for ${label}`);
  for (const metric of metrics) {
    const value = summary[metric];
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
}

/** Convert and validate the checked-in percentage snapshot into a coverage-map interface. */
export function createBaselineMap(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
    throw new Error('expected a snapshot object');
  if (
    typeof snapshot.sourceSha !== 'string' ||
    !snapshot.sourceSha ||
    !snapshot.total ||
    typeof snapshot.total !== 'object' ||
    Array.isArray(snapshot.total) ||
    !snapshot.files ||
    typeof snapshot.files !== 'object' ||
    Array.isArray(snapshot.files)
  )
    throw new Error('expected sourceSha, total metrics and a per-file files object');

  validateBaselineSummary(snapshot.total, 'total');
  const entries = Object.entries(snapshot.files);
  for (const [path, summary] of entries) {
    if (!path) throw new Error('invalid empty source path in baseline');
    validateBaselineSummary(summary, path);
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

function summaryFor(map, path) {
  try {
    const summary = map.fileCoverageFor(path).toSummary().data;
    return summary && typeof summary === 'object' ? summary : null;
  } catch {
    return null;
  }
}

function pctFor(summary, metric) {
  const pct = summary?.[metric]?.pct;
  return typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
}

function pathsFor(map) {
  try {
    const paths = map.files();
    return Array.isArray(paths) && paths.every((path) => typeof path === 'string') ? paths : null;
  } catch {
    return null;
  }
}

function totalSummaryFor(map) {
  try {
    const summary = map.getCoverageSummary().data;
    return summary && typeof summary === 'object' ? summary : null;
  } catch {
    return null;
  }
}

function displayPct(pct) {
  return pct === null ? 'invalid' : `${pct.toFixed(2)}%`;
}

function summaryCounts(summary, metric) {
  const value = summary?.[metric];
  if (!value || !Number.isFinite(value.covered) || !Number.isFinite(value.total)) return '';
  return ` (${value.covered}/${value.total})`;
}

function difference(current, previous) {
  if (current === null) return 'invalid';
  if (previous === null) return 'new';
  const delta = current - previous;
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(2)}pp`;
}

/**
 * Hard failures retain the existing 95% aggregate and per-file line gates.
 * Every source must be present, and malformed/missing percentages fail closed.
 */
export function failures(map, expected, baseline = null) {
  if (!Array.isArray(expected) || expected.some((path) => typeof path !== 'string'))
    return ['Invalid expected source inventory'];

  const paths = pathsFor(map);
  if (!paths) return ['Invalid coverage map: files() did not return source paths'];
  const baselinePaths = baseline === null ? null : pathsFor(baseline);
  if (baseline !== null && !baselinePaths)
    return ['Invalid per-file coverage baseline: files() did not return source paths'];

  const result = [];
  const covered = new Set(paths);
  const baselineCovered = baselinePaths === null ? null : new Set(baselinePaths);
  for (const path of new Set(expected)) if (!covered.has(path)) result.push(`Missing source coverage: ${path}`);
  if (paths.length === 0) result.push('No source coverage collected');

  const total = totalSummaryFor(map);
  for (const metric of metrics) {
    const pct = pctFor(total, metric);
    if (pct === null) result.push(`Invalid total ${metric} coverage: expected a finite percentage`);
    else if (pct < totalThreshold) result.push(`Total ${metric}: ${displayPct(pct)} <${totalThreshold}%`);
  }

  for (const path of paths) {
    const summary = summaryFor(map, path);
    if (baselineCovered && !baselineCovered.has(path))
      result.push(`Missing per-file coverage baseline for ${path}: add the measured record from the CI candidate`);
    for (const metric of metrics) {
      const pct = pctFor(summary, metric);
      if (pct === null) result.push(`Invalid ${metric} coverage for ${path}: expected a finite percentage`);
      else if (metric === 'lines' && pct < fileLinesThreshold)
        result.push(`${path}: lines ${displayPct(pct)} <${fileLinesThreshold}%`);
      else if (baselineCovered && metric !== 'lines') {
        if (!baselineCovered.has(path)) continue;
        const baselinePct = pctFor(summaryFor(baseline, path), metric);
        if (baselinePct === null) {
          result.push(`Invalid baseline ${metric} coverage for ${path}: expected a finite percentage`);
          continue;
        }
        const floor = Math.max(0, baselinePct - fileMetricRegressionTolerance);
        const thresholdText = `baseline ${displayPct(baselinePct)} - ${fileMetricRegressionTolerance}pp`;
        if (pct < floor) result.push(`${path}: ${metric} ${displayPct(pct)} < ${thresholdText} (${displayPct(floor)})`);
      }
    }
  }
  return result;
}

/** Return advisory branch/function gaps until per-file baseline data exists. */
export function warnings(map, baseline = null) {
  const paths = pathsFor(map);
  if (!paths) return [];
  const baselinePaths = baseline === null ? null : pathsFor(baseline);
  const baselineCovered = baselinePaths === null ? null : new Set(baselinePaths);
  const result = [];
  for (const path of paths) {
    const summary = summaryFor(map, path);
    if (baselineCovered && !baselineCovered.has(path)) {
      result.push(`${path}: no baseline entry yet; CI candidate report contains the measured branch/function metrics`);
      continue;
    }
    if (baseline === null) {
      for (const metric of ['branches', 'functions']) {
        const pct = pctFor(summary, metric);
        if (pct !== null && pct < fileMetricWarningThreshold)
          result.push(`${path}: ${metric} ${displayPct(pct)} below ${fileMetricWarningThreshold}% advisory level`);
      }
    }
  }
  return result;
}

/**
 * Render a readable source-file coverage diff. With a baseline map, rows show
 * percentage-point changes. Without one, the same file matrix records the
 * initial per-file baseline instead of inventing deltas.
 */
export function formatCoverageDiff(map, expected, baseline = null) {
  const paths = pathsFor(map);
  if (!paths) return 'Invalid coverage map: files() did not return source paths';
  const expectedPaths = Array.isArray(expected) ? expected : [];
  const baselinePaths = baseline ? (pathsFor(baseline) ?? []) : [];
  const currentSet = new Set(paths);
  const expectedSet = new Set(expectedPaths);
  const baselineSet = new Set(baselinePaths);
  const allPaths = [...new Set([...expectedPaths, ...baselinePaths, ...paths])].sort();
  const hasBaseline = baseline !== null;

  const rows = allPaths.map((path) => {
    const currentSummary = currentSet.has(path) ? summaryFor(map, path) : null;
    const baselineSummary = baselineSet.has(path) ? summaryFor(baseline, path) : null;
    const current = Object.fromEntries(metrics.map((metric) => [metric, pctFor(currentSummary, metric)]));
    const previous = Object.fromEntries(metrics.map((metric) => [metric, pctFor(baselineSummary, metric)]));
    const marker = !currentSet.has(path)
      ? expectedSet.has(path)
        ? '!'
        : '-'
      : !baselineSet.has(path) && hasBaseline
        ? '+'
        : '~';
    const label = !currentSet.has(path)
      ? expectedSet.has(path)
        ? 'missing coverage'
        : 'removed from source inventory'
      : marker === '+'
        ? 'new source'
        : expectedSet.has(path)
          ? 'covered'
          : 'unexpected source';
    const metricsText = metrics
      .map((metric) => {
        const pct = current[metric];
        const counts = currentSummary ? summaryCounts(currentSummary, metric) : '';
        const delta = hasBaseline ? ` ${difference(pct, previous[metric])}` : '';
        const baselinePct = previous[metric];
        const floor =
          baselinePct === null || !['branches', 'functions'].includes(metric)
            ? null
            : Math.max(0, baselinePct - fileMetricRegressionTolerance);
        const mark =
          hasBaseline && ['branches', 'functions'].includes(metric) && pct !== null && floor !== null && pct < floor
            ? ` FAIL (<${displayPct(floor)})`
            : hasBaseline && !baselineSet.has(path) && pct !== null
              ? ' NO BASELINE'
              : !hasBaseline &&
                  ['branches', 'functions'].includes(metric) &&
                  pct !== null &&
                  pct < fileMetricWarningThreshold
                ? ' WARN'
                : '';
        const threshold = floor === null ? '' : ` [floor ${displayPct(floor)}]`;
        return `${metric} ${displayPct(pct)}${counts}${delta}${threshold}${mark}`;
      })
      .join(' | ');
    return `${marker} ${path} — ${label}${currentSummary ? ` | ${metricsText}` : ''}`;
  });

  const baselineId = baseline?.sourceSha ? ` ${baseline.sourceSha}` : '';
  const heading = hasBaseline
    ? `Coverage diff by source file (current vs baseline${baselineId}; deltas in percentage points):`
    : 'Coverage by source file (no prior per-file baseline; deltas unavailable):';
  return [heading, ...rows].join('\n');
}
