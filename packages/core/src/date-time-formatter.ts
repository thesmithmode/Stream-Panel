const formatters = new Map<string, Intl.DateTimeFormat>();
/** ICU formatters own native memory outside the JS heap; share a bounded set. */
export function dateTimeFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, Object.entries(options).sort(([a], [b]) => a.localeCompare(b))]);
  let formatter = formatters.get(key);
  if (formatter) {
    formatters.delete(key);
    formatters.set(key, formatter);
    return formatter;
  }
  formatter = new Intl.DateTimeFormat(locale, options);
  while (formatters.size >= 32) formatters.delete(formatters.keys().next().value!);
  formatters.set(key, formatter);
  return formatter;
}

/** End this bucket at the next wall-clock boundary or the first minute of an
 * intervening timezone transition (e.g. Chatham changes at 02:45/03:45).
 * Ordinarily this needs at most one extra lookup, none for one-minute buckets. */
export function localBucketEnd(
  at: number,
  to: number,
  minute: number,
  width: number,
  readMinute: (at: number) => number,
) {
  const first = Math.floor(at / 60000);
  const next = Math.min(to, (first + width - (minute % width)) * 60000);
  const last = Math.ceil(next / 60000) - 1;
  const uninterrupted = (i: number) => readMinute(i * 60000) === minute + i - first;
  if (last === first || uninterrupted(last)) return next;
  let lo = first + 1,
    hi = last;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (uninterrupted(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo * 60000;
}
