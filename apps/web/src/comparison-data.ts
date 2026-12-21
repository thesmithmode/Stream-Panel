import type { StreamComparisonResult } from '../../../packages/core/src/stream-comparison.js';

/** Pairwise indexes follow request order, even when the server resolves session aliases. */
export function comparisonData(
  response: StreamComparisonResult,
  requested: string[],
  ids: string[],
): StreamComparisonResult | null {
  if (
    !Array.isArray(response?.items) ||
    response.items.length !== requested.length ||
    requested.length !== ids.length ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !requested.includes(id))
  )
    return null;
  const base = requested.indexOf(ids[0]!);
  if (base < 0) return null;
  return {
    items: ids.map((id) => {
      const row = response.items[requested.indexOf(id)]!;
      const common = row.overlap[base]!;
      return { ...row, common, absentFromBase: row.audience - common };
    }),
  };
}
