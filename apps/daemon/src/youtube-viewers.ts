import type { Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
import { string } from './provider-values.js';
import type { LiveState } from './youtube-broadcasts.js';

export async function recordYouTubeViewers(
  db: StorePort<'observePlatformStream' | 'youtubeViewers'>,
  tokens: Tokens,
  { broadcasts, videoDetails }: LiveState,
  videoIds: string[],
  observedAt: number,
  valid: () => boolean,
): Promise<boolean> {
  const logicalViewers = new Map<string, string[]>();
  for (const broadcast of broadcasts) {
    const actualStartTime = videoDetails.get(broadcast.id)?.liveStreamingDetails?.actualStartTime;
    if (
      typeof actualStartTime !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(actualStartTime)
    )
      continue;
    const startedAt = Date.parse(actualStartTime);
    if (!Number.isSafeInteger(startedAt) || startedAt < 0 || startedAt > observedAt) continue;
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(broadcast.id)}`;
    const sessionId = await db.call(
      'observePlatformStream',
      'youtube',
      tokens.userId,
      broadcast.id,
      startedAt,
      observedAt,
      url,
      string(broadcast.snippet?.title),
      videoIds,
    );
    if (sessionId) logicalViewers.set(sessionId, [...(logicalViewers.get(sessionId) ?? []), broadcast.id]);
    if (!valid()) return false;
  }
  const counts = (ids: string[]): number | null => {
    const numbers = ids.map((id) => videoDetails.get(id)?.liveStreamingDetails?.concurrentViewers);
    const complete = ids.length > 0 && ids.every((id) => videoDetails.has(id));
    const validCounts = numbers.every((value) => /^[0-9]+$/.test(String(value)) && Number.isSafeInteger(Number(value)));
    const sum = numbers.reduce((total: number, value: any) => total + Number(value), 0);
    return complete && validCounts && Number.isSafeInteger(sum) ? sum : null;
  };
  for (const [sessionId, ids] of logicalViewers) {
    await db.call('youtubeViewers', observedAt, counts(ids), sessionId);
    if (!valid()) return false;
  }
  if (broadcasts.length && !logicalViewers.size) {
    await db.call('youtubeViewers', observedAt, counts(videoIds), null);
    if (!valid()) return false;
  }
  return true;
}
