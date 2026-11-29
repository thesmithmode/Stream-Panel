import type { Tokens } from './config.js';
import { object, string } from './provider-values.js';

export const YOUTUBE_VIDEO_PARTS =
  'snippet,statistics,contentDetails,liveStreamingDetails,status,recordingDetails,topicDetails,localizations,paidProductPlacementDetails';

/** While live, the active broadcast list is rediscovered at most this often. */
export const YOUTUBE_LIVE_DISCOVERY_MS = 5 * 60_000;
export const YOUTUBE_IDLE_DISCOVERY_MS = 15 * 60_000;

export type LiveState = {
  broadcasts: Record<string, any>[];
  videoDetails: Map<string, Record<string, any>>;
  reused: boolean;
};

type Api = (resource: string, params: Record<string, string>, tokens: Tokens) => Promise<Record<string, any>>;

// A reused broadcast list stays valid only while the per-minute video read still says live:
// snippet.liveBroadcastContent leaves 'live' and actualEndTime appears when a stream ends,
// and either signal alone triggers rediscovery (whichever YouTube updates first).
const stillLive = (video: Record<string, any> | undefined) =>
  !!video &&
  !!video.liveStreamingDetails &&
  typeof video.liveStreamingDetails === 'object' &&
  !video.liveStreamingDetails.actualEndTime &&
  video.snippet?.liveBroadcastContent === 'live';

/** Owns active broadcast discovery and its short-lived cache for one YouTube connection. */
export class YouTubeBroadcastDiscovery {
  private broadcastCache: { at: number; items: Record<string, any>[] } | undefined;

  constructor(
    private readonly api: Api,
    private readonly now: () => number,
  ) {}

  hasBroadcastCache() {
    return !!this.broadcastCache;
  }

  cachedBroadcasts() {
    const cached = this.broadcastCache;
    return cached && this.now() - cached.at < YOUTUBE_LIVE_DISCOVERY_MS ? cached.items : undefined;
  }

  clear() {
    this.broadcastCache = undefined;
  }

  async activeBroadcasts(tokens: Tokens, valid: () => boolean) {
    let page = '';
    const seenPages = new Set<string>(),
      seenIds = new Set<string>(),
      broadcasts: Record<string, any>[] = [];
    for (let n = 0; n < 5; n++) {
      const response = await this.api(
        'liveBroadcasts',
        {
          part: 'snippet,status,contentDetails,monetizationDetails',
          broadcastStatus: 'active',
          maxResults: '50',
          ...(page ? { pageToken: page } : {}),
        },
        tokens,
      );
      if (!valid()) return null;
      if (!Array.isArray(response.items) || response.items.length > 50) throw new Error('YOUTUBE_INVALID_BROADCASTS');
      for (const value of response.items) {
        let item: Record<string, unknown>, snippet: Record<string, unknown>;
        try {
          item = object(value);
          snippet = object(item.snippet);
        } catch {
          throw new Error('YOUTUBE_INVALID_BROADCASTS');
        }
        const id = string(item.id),
          channelId = string(snippet.channelId);
        if (
          !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
          !channelId ||
          seenIds.has(id) ||
          (snippet.liveChatId !== undefined && typeof snippet.liveChatId !== 'string') ||
          (snippet.title !== undefined && typeof snippet.title !== 'string')
        )
          throw new Error('YOUTUBE_INVALID_BROADCASTS');
        seenIds.add(id);
        if (channelId === tokens.userId) broadcasts.push({ ...item, id, snippet });
      }
      const next = response.nextPageToken;
      if (next !== undefined && (typeof next !== 'string' || next.length > 512))
        throw new Error('YOUTUBE_INVALID_BROADCASTS');
      if (!next) return broadcasts;
      if (seenPages.has(next)) throw new Error('YOUTUBE_INVALID_BROADCASTS');
      if (n === 4) throw new Error('YOUTUBE_BROADCAST_PAGINATION_LIMIT');
      seenPages.add(next);
      page = next;
    }
    throw new Error('YOUTUBE_BROADCAST_PAGINATION_LIMIT');
  }

  async discoverBroadcasts(tokens: Tokens, valid: () => boolean) {
    const broadcasts = await this.activeBroadcasts(tokens, valid);
    this.cacheBroadcasts(broadcasts, valid);
    return broadcasts;
  }

  cacheBroadcasts(broadcasts: Record<string, any>[] | null, valid: () => boolean) {
    if (broadcasts && valid())
      this.broadcastCache = broadcasts.length ? { at: this.now(), items: broadcasts } : undefined;
  }

  /** Validated video details by ID; a malformed batch is left out. */
  async videoDetails(ids: string[], tokens: Tokens, valid: () => boolean) {
    const videoDetails = new Map<string, Record<string, any>>();
    for (let offset = 0; offset < ids.length; offset += 50) {
      const batchIds = ids.slice(offset, offset + 50);
      const response = await this.api('videos', { part: YOUTUBE_VIDEO_PARTS, id: batchIds.join(',') }, tokens);
      if (!valid()) return null;
      if (!Array.isArray(response.items)) continue;
      const batch = new Map<string, Record<string, any>>();
      let malformed = false;
      for (const value of response.items) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          malformed = true;
          break;
        }
        const item = value as Record<string, any>,
          id = string(item.id);
        if (!batchIds.includes(id) || batch.has(id)) {
          malformed = true;
          break;
        }
        batch.set(id, item);
      }
      if (malformed || batch.size !== batchIds.length || batchIds.some((id) => !batch.has(id))) continue;
      for (const [id, item] of batch) videoDetails.set(id, item);
    }
    return videoDetails;
  }

  /**
   * Active broadcasts with their video details. While live, a recent broadcast list is reused
   * when the per-minute video read confirms every known broadcast is still live; otherwise
   * (ended, missing or unconfirmed) the list is rediscovered at once.
   */
  async liveState(tokens: Tokens, valid: () => boolean): Promise<LiveState | null> {
    const cached = this.broadcastCache;
    let known: Map<string, Record<string, any>> | undefined,
      knownIds: string[] = [];
    if (cached && this.now() - cached.at < YOUTUBE_LIVE_DISCOVERY_MS) {
      knownIds = cached.items.map((broadcast) => string(broadcast.id));
      const details = await this.videoDetails(knownIds, tokens, valid);
      if (!details) return null;
      if (knownIds.every((id) => stillLive(details.get(id))))
        return { broadcasts: cached.items, videoDetails: details, reused: true };
      known = details;
    }
    const broadcasts = await this.discoverBroadcasts(tokens, valid);
    if (!broadcasts || !valid()) return null;
    const ids = broadcasts.map((broadcast) => string(broadcast.id));
    if (known && ids.length === knownIds.length && ids.every((id, index) => id === knownIds[index]))
      return { broadcasts, videoDetails: known, reused: false };
    const videoDetails = await this.videoDetails(ids, tokens, valid);
    if (!videoDetails) return null;
    return { broadcasts, videoDetails, reused: false };
  }
}
