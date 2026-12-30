import type { Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
import { object, string } from './provider-values.js';
import type { LiveState } from './youtube-broadcasts.js';
import { collectYouTubePublications, YOUTUBE_PUBLICATION_INTERVAL_MS } from './youtube-publications.js';
import { youtubeOfflineBackgroundInterval, youtubeSubscriberCountInterval } from './subscriber-cadence.js';

type Snapshots = Record<string, { data: unknown; updatedAt: number }>;
type Api = (resource: string, params: Record<string, string>, tokens: Tokens) => Promise<Record<string, any>>;

export class YouTubeMetadataCollector {
  private initialCountChecked = false;
  private lastCountAttempt = -Infinity;
  private lastPublicationFailure = -Infinity;

  constructor(
    private readonly db: StorePort<'youtubeSnapshot' | 'youtubePublications' | 'gap'>,
    private readonly api: Api,
    private readonly authorizedJson: (url: string, tokens: Tokens) => Promise<Record<string, any>>,
    private readonly now: () => number,
  ) {}

  clear() {
    this.initialCountChecked = false;
    this.lastCountAttempt = -Infinity;
    this.lastPublicationFailure = -Infinity;
  }

  /** Legacy channel metadata alone does not establish a subscriber-history observation. */
  shouldReadSubscriberCount(previous: { subscriberCountAt: number | null; snapshots: Snapshots }, live: boolean) {
    const interval = youtubeSubscriberCountInterval(live);
    return (
      this.now() - this.lastCountAttempt >= interval &&
      ((previous.subscriberCountAt === null && !this.initialCountChecked) ||
        this.now() - (previous.snapshots.channel?.updatedAt ?? 0) >= interval)
    );
  }

  /** A fresh subscriber count merged into the saved channel; `undefined` after a recorded gap, `null` when the connection changed. */
  async subscriberCount(
    tokens: Tokens,
    snapshots: Snapshots,
    valid: () => boolean,
  ): Promise<Record<string, unknown> | undefined | null> {
    this.initialCountChecked = true;
    this.lastCountAttempt = this.now();
    try {
      const response = await this.api('channels', { part: 'statistics', id: tokens.userId }, tokens);
      if (!valid()) return null;
      const own = (Array.isArray(response.items) ? response.items : []).find((item: any) => item.id === tokens.userId);
      if (!own || !own.statistics) throw new Error('INVALID_CHANNEL_COUNT');
      return { ...object(snapshots.channel?.data ?? {}), ...own };
    } catch {
      if (valid()) await this.db.call('gap', 'youtube', 'subscriber_count_unavailable', this.now(), this.now());
    }
    return undefined;
  }

  /** Full channel metadata, read again every six hours. `null`: the connection changed meanwhile. */
  async channelMetadata(
    tokens: Tokens,
    snapshots: Snapshots,
    valid: () => boolean,
  ): Promise<{ snapshot: Record<string, unknown> | undefined; refreshed: boolean } | null> {
    if (
      this.now() - (snapshots['cursor:channelMetadata']?.updatedAt ?? snapshots.channel?.updatedAt ?? 0) >=
      21600000
    ) {
      const channel = await this.api(
        'channels',
        { part: 'snippet,statistics,brandingSettings,contentDetails,topicDetails', mine: 'true', maxResults: '50' },
        tokens,
      );
      if (!valid()) return null;
      const own = (Array.isArray(channel.items) ? channel.items : []).find((x: any) => x.id === tokens.userId);
      if (!own) throw new Error('YOUTUBE_CHANNEL_CHANGED');
      return { snapshot: own, refreshed: true };
    }
    return { snapshot: undefined, refreshed: false };
  }
  /** Broadcasts that left the live list join the archived-video cursor (at most 200 ids). */
  async archiveCursor(tokens: Tokens, snapshots: Snapshots, videoIds: string[], valid: () => boolean) {
    const savedCursor = snapshots['cursor:archivedVideos']?.data;
    const cursor =
      savedCursor && typeof savedCursor === 'object' && !Array.isArray(savedCursor)
        ? (savedCursor as Record<string, unknown>)
        : {};
    const oldBroadcasts = snapshots.broadcasts?.data;
    const removed = (Array.isArray(oldBroadcasts) ? oldBroadcasts : [])
      .map((b: unknown) =>
        b && typeof b === 'object' && !Array.isArray(b) ? string((b as Record<string, unknown>).id) : '',
      )
      .filter((id: string) => id && !videoIds.includes(id));
    const archivedIds = [...new Set([...removed, ...(Array.isArray(cursor.ids) ? cursor.ids : [])])]
      .filter(
        (id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !videoIds.includes(id),
      )
      .slice(0, 200);
    if (removed.length) {
      await this.db.call(
        'youtubeSnapshot',
        tokens.userId,
        'cursor:archivedVideos',
        { ids: archivedIds, checkedAt: 0 },
        this.now(),
      );
      if (!valid()) return null;
    }
    return { cursor, removed, archivedIds };
  }
  /** Saves the channel and discovery snapshots; returns their observation time, `null` when the connection changed. */
  async saveDiscovery(
    tokens: Tokens,
    snapshots: Snapshots,
    channelSnapshot: Record<string, unknown> | undefined,
    refreshedMetadata: boolean,
    { broadcasts, videoDetails }: LiveState,
    valid: () => boolean,
  ): Promise<number | null> {
    const observedAt = this.now();
    if (channelSnapshot) {
      this.initialCountChecked = true;
      await this.db.call('youtubeSnapshot', tokens.userId, 'channel', channelSnapshot, observedAt);
    }
    if (valid() && (refreshedMetadata || !snapshots['cursor:channelMetadata']))
      await this.db.call(
        'youtubeSnapshot',
        tokens.userId,
        'cursor:channelMetadata',
        true,
        refreshedMetadata ? observedAt : (snapshots.channel?.updatedAt ?? observedAt),
      );
    if (!valid()) return null;
    await this.db.call('youtubeSnapshot', tokens.userId, 'broadcasts', broadcasts, observedAt);
    if (!valid()) return null;
    await this.db.call(
      'youtubeSnapshot',
      tokens.userId,
      'liveVideoDetails',
      Object.fromEntries(videoDetails),
      observedAt,
    );
    if (!valid()) return null;
    return observedAt;
  }
  /** The 28-day YouTube Analytics report, refreshed every six hours; `false` when the connection changed. */
  async collectReport(tokens: Tokens, snapshots: Snapshots, valid: () => boolean): Promise<boolean> {
    if (this.now() - (snapshots.report?.updatedAt ?? 0) >= 21600000) {
      const end = new Date(this.now() - 86400000).toISOString().slice(0, 10),
        start = new Date(this.now() - 28 * 86400000).toISOString().slice(0, 10);
      const report = await this.authorizedJson(
        `https://youtubeanalytics.googleapis.com/v2/reports?${new URLSearchParams({ ids: `channel==${tokens.userId}`, startDate: start, endDate: end, metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost', dimensions: 'day', sort: 'day' })}`,
        tokens,
      );
      if (!valid()) return false;
      await this.db.call('youtubeSnapshot', tokens.userId, 'report', { start, end, ...report }, this.now());
      if (!valid()) return false;
    }
    return true;
  }
  /** Publication metadata; a failure is recorded as a gap and never fails the collection. */
  async collectPublications(
    tokens: Tokens,
    snapshots: Snapshots,
    channelSnapshot: Record<string, unknown> | undefined,
    valid: () => boolean,
    live: boolean,
  ) {
    try {
      await collectYouTubePublications({
        account: tokens.userId,
        at: this.now(),
        valid,
        channel: channelSnapshot ?? object(snapshots.channel?.data ?? {}),
        snapshots,
        lastAttemptAt: this.lastPublicationFailure,
        intervalMs: live ? YOUTUBE_PUBLICATION_INTERVAL_MS : youtubeOfflineBackgroundInterval,
        api: (resource, params) => this.api(resource, params, tokens),
        types: (params) =>
          this.authorizedJson(
            `https://youtubeanalytics.googleapis.com/v2/reports?${new URLSearchParams(params)}`,
            tokens,
          ),
        save: (items, at) => this.db.call('youtubePublications', tokens.userId, items, at),
        cursor: (key, data) => this.db.call('youtubeSnapshot', tokens.userId, key, data, this.now()),
      });
    } catch {
      this.lastPublicationFailure = this.now();
      if (valid()) await this.db.call('gap', 'youtube', 'publications_unavailable', this.now(), this.now());
    }
  }
}
