import type { Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
import { object, string } from './provider-values.js';
import { youtubeOfflineBackgroundInterval, youtubeSubscriberListInterval } from './subscriber-cadence.js';
import { YOUTUBE_VIDEO_PARTS } from './youtube-broadcasts.js';

type Api = (resource: string, params: Record<string, string>, tokens: Tokens) => Promise<Record<string, any>>;
function subscriberTotal(data: unknown) {
  const channelStats = object(object(data ?? {}).statistics ?? {}),
    count = Number(channelStats.subscriberCount);
  return channelStats.hiddenSubscriberCount === true || !Number.isSafeInteger(count) || count < 0 ? null : count;
}

export class YouTubeBackgroundCollector {
  private lastArchiveAttempt = 0;
  private lastSubscribersAttempt = -Infinity;

  constructor(
    private readonly db: StorePort<'youtubeData' | 'youtubeSnapshot' | 'followingSnapshot' | 'gap'>,
    private readonly api: Api,
    private readonly now: () => number,
    private readonly followersAt: (at: number) => void,
  ) {}
  clear() {
    this.lastArchiveAttempt = 0;
    this.lastSubscribersAttempt = -Infinity;
  }

  shouldReadArchivedVideos({
    cursor,
    removed,
    archivedIds,
  }: {
    cursor: Record<string, unknown>;
    removed: string[];
    archivedIds: string[];
  }) {
    const checkedAt = Number(cursor.checkedAt);
    const lastCheck = Math.max(Number.isFinite(checkedAt) ? checkedAt : 0, this.lastArchiveAttempt);
    return archivedIds.length > 0 && (removed.length > 0 || this.now() - lastCheck >= 21600000);
  }

  async collectArchivedVideos(tokens: Tokens, ids: string[], valid: () => boolean, at: number) {
    this.lastArchiveAttempt = at;
    try {
      const videos: unknown[] = [];
      for (let offset = 0; offset < ids.length; offset += 50) {
        const response = await this.api(
          'videos',
          { part: YOUTUBE_VIDEO_PARTS, id: ids.slice(offset, offset + 50).join(',') },
          tokens,
        );
        if (!valid()) return;
        if (!Array.isArray(response.items)) throw new Error('INVALID_ARCHIVED_VIDEOS');
        videos.push(...response.items);
      }
      await this.db.call('youtubeSnapshot', tokens.userId, 'archivedVideoDetails', videos, at);
      if (!valid()) return;
      await this.db.call('youtubeSnapshot', tokens.userId, 'cursor:archivedVideos', { ids, checkedAt: at }, at);
    } catch {
      if (valid()) await this.db.call('gap', 'youtube', 'archived_video_metadata_unavailable', at, at);
    }
  }
  private async readSubscribers(tokens: Tokens, valid: () => boolean) {
    let page = '',
      complete = false;
    const seen = new Set<string>(),
      followers: { id: string; name: string; followedAtMs: number | null; raw: unknown }[] = [];
    for (let n = 0; n < 25; n++) {
      const result = await this.api(
        'subscriptions',
        {
          part: 'snippet,subscriberSnippet',
          mySubscribers: 'true',
          maxResults: '50',
          ...(page ? { pageToken: page } : {}),
        },
        tokens,
      );
      if (!valid()) return null;
      if (!Array.isArray(result.items)) throw new Error('INVALID_SUBSCRIBERS');
      for (const raw of result.items) {
        const f = object(raw),
          subscriber = object(f.subscriberSnippet),
          id = string(subscriber.channelId);
        if (!id) throw new Error('INVALID_SUBSCRIBERS');
        const date = Date.parse(string(object(f.snippet).publishedAt));
        followers.push({
          id,
          name: string(subscriber.title) || id,
          followedAtMs: Number.isFinite(date) && date >= 0 ? date : null,
          raw,
        });
      }
      page = string(result.nextPageToken);
      if (!page) {
        complete = true;
        break;
      }
      if (seen.has(page)) throw new Error('SUBSCRIBERS_PAGINATION_LOOP');
      seen.add(page);
    }
    return { followers, complete };
  }
  async collectSubscribers(tokens: Tokens, valid: () => boolean, at: number, live: boolean) {
    const previous = await this.db.call('youtubeData', tokens.userId);
    const lastCheck = Math.max(
      previous.snapshots['cursor:followers']?.updatedAt ?? -Infinity,
      this.lastSubscribersAttempt,
    );
    if (!valid() || at - lastCheck < (live ? youtubeSubscriberListInterval : youtubeOfflineBackgroundInterval)) return;
    this.lastSubscribersAttempt = at;
    try {
      const total = subscriberTotal(previous.snapshots.channel?.data);
      const result = await this.readSubscribers(tokens, valid);
      if (!result) return;
      const { followers, complete } = result;
      if (!valid()) return;
      await this.db.call('followingSnapshot', 'youtube', tokens.userId, followers, complete, at, total);
      if (!valid()) return;
      await this.db.call('youtubeSnapshot', tokens.userId, 'cursor:followers', true, at);
      if (valid()) this.followersAt(at);
      // A private or API-limited YouTube subscription remains unknown, even after full pagination.
    } catch {
      if (valid()) await this.db.call('gap', 'youtube', 'subscribers_unavailable', at, at);
    }
  }
}
