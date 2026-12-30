import { dateTimeFormatter } from './date-time-formatter.js';
import type { audienceAnalytics, AnalyticsOptions } from './analytics.js';
import { timeAudience, matchesActivityDay } from './time-audience.js';
import type { ClockBucket } from './analytics-history-presentation.js';
const days = ['all', 'weekdays', 'weekends', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
const resolutions = [1, 5, 15, 30, 60];
export function clockBuckets(report: ReturnType<typeof audienceAnalytics>, options: AnalyticsOptions) {
  // Each cached report represents one logical stream; attendance is deduplicated
  // within that report before counts from different streams are added.
  const clockBuckets: ClockBucket[] = [];
  const clock = dateTimeFormatter('ru-RU', { timeZone: options.timezone ?? 'Europe/Moscow', weekday: 'short' }),
    presentDays = new Set<string>();
  for (const span of report.activityWindows) {
    presentDays.add(clock.format(span.to - 1));
    for (let at = span.from; at < span.to; at = Math.min(span.to, (Math.floor(at / 3600000) + 1) * 3600000))
      presentDays.add(clock.format(at));
  }
  const common =
    presentDays.size === 1
      ? new Map(
          resolutions.map((resolution) => [
            resolution,
            timeAudience(
              report.activityWindows,
              report.audience,
              options.timezone ?? 'Europe/Moscow',
              resolution,
              'all',
            ),
          ]),
        )
      : null;
  for (const day of days) {
    if (![...presentDays].some((d) => matchesActivityDay(day, d))) continue;
    for (const resolution of resolutions)
      for (const bucket of common?.get(resolution) ??
        timeAudience(report.activityWindows, report.audience, options.timezone ?? 'Europe/Moscow', resolution, day)) {
        if (!bucket.streams.size) continue;
        clockBuckets.push({
          day,
          resolution,
          minute: bucket.minute,
          streams: bucket.streams.size,
          airtimeMs: bucket.airtimeMs,
          personTimeMs: bucket.personTimeMs,
          averageAudience: bucket.averageAudience,
          people: [...bucket.people].map(([id, streams]) => ({ id, visits: streams.size })),
        });
      }
  }
  return clockBuckets;
}
