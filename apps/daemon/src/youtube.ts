import { youtubeSubscriberCountInterval } from './subscriber-cadence.js';
import { YouTubeMetadataCollector } from './youtube-metadata.js';
import { recordYouTubeViewers } from './youtube-viewers.js';
import { YouTubeBackgroundCollector } from './youtube-background.js';
import { YouTubeChatCollector } from './youtube-chat.js';
import { YouTubeBroadcastDiscovery, YOUTUBE_IDLE_DISCOVERY_MS } from './youtube-broadcasts.js';
export { YOUTUBE_IDLE_DISCOVERY_MS, YOUTUBE_LIVE_DISCOVERY_MS } from './youtube-broadcasts.js';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import type { ConfigurationPort, Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
type YoutubeStore = StorePort<
  | 'youtubePublications'
  | 'followingSnapshot'
  | 'gap'
  | 'observePlatformStream'
  | 'platformMissing'
  | 'youtubeData'
  | 'youtubeMessages'
  | 'youtubeQuota'
  | 'youtubeSnapshot'
  | 'youtubeViewers'
>;
import { object, string, type ProviderConnection } from './provider-values.js';
const scopes = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];
/** Google quota units per Data API read (https://developers.google.com/youtube/v3/determine_quota_cost): every list used here costs 1, a live chat read costs 5. */
export const youtubeUnitCost = (resource: string) => (resource === 'liveChat/messages' ? 5 : 1);
/** Local daily budgets in Google units (default project quota: 10 000 units/day, reset at midnight Pacific Time). */
export const YOUTUBE_DAILY_UNITS = { primary: 9000, secondary: 3000 } as const;
// Until every OAuth client is mapped to a verified Cloud project, use one conservative
// ceiling across both profiles and channels. The shared SQLite transaction enforces it.
export const YOUTUBE_SHARED_DAILY_UNITS = 9000;
const quotaDay = (at: number) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
export function youtubeNextQuotaReset(at: number) {
  const day = quotaDay(at);
  let low = at,
    high = at + 26 * 60 * 60_000;
  while (high - low > 1000) {
    const middle = Math.floor((low + high) / 2);
    if (quotaDay(middle) === day) low = middle;
    else high = middle;
  }
  return high + 1000;
}
const terminalAuth = new Set(['YOUTUBE_REFRESH_REJECTED', 'YOUTUBE_CLIENT_REJECTED', 'YOUTUBE_AUTH_REQUIRED']);
export { YOUTUBE_CHAT_PACE } from './youtube-chat.js';
type BackgroundRead = 'subscriberCount' | 'subscribers' | 'publications' | 'archivedVideos';
type Snapshots = Record<string, { data: unknown; updatedAt: number }>;
export class YouTubeConnection implements ProviderConnection {
  status: { state: string; account: string; detail: string; lastSyncAt?: number; lastFollowersAt?: number } = {
    state: 'disconnected',
    account: '',
    detail: '',
  };
  private pending: { state: string; verifier: string; expires: number; clientId: string; secret: string } | undefined;
  private generation = 0;
  private authAttempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeIdle: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private requests = new Set<AbortController>();
  private refreshing: Promise<void> | undefined;
  private retryUntil = 0;
  private retryReason = '';
  private rateFailures = 0;
  private failures = 0;
  private initialCountChecked = false;
  private readonly broadcastDiscovery: YouTubeBroadcastDiscovery;
  private readonly chatCollector: YouTubeChatCollector;
  private readonly backgroundCollector: YouTubeBackgroundCollector;
  private readonly metadataCollector: YouTubeMetadataCollector;
  private readonly backgroundAttempts = new Map<BackgroundRead, number>();
  constructor(
    private config: ConfigurationPort,
    private db: YoutubeStore,
    private redirect: string,
    private profile: string,
    private request: typeof fetch = fetch,
    private now = Date.now,
    private mode: { chatOnly?: boolean; otherAccount?: () => string | undefined } = {},
  ) {
    this.metadataCollector = new YouTubeMetadataCollector(
      this.db,
      (resource, params, tokens) => this.api(resource, params, tokens),
      (url, tokens) => this.authorizedJson(url, tokens),
      this.now,
      this.backgroundAttempts,
      () => {
        this.initialCountChecked = true;
      },
    );
    this.backgroundCollector = new YouTubeBackgroundCollector(
      this.db,
      (resource, params, tokens) => this.api(resource, params, tokens),
      this.backgroundAttempts,
      (at) => {
        this.status.lastFollowersAt = at;
      },
    );
    this.chatCollector = new YouTubeChatCollector(
      this.db,
      (resource, params, tokens) => this.api(resource, params, tokens),
      (tokens, valid) => this.discoverBroadcasts(tokens, valid),
      () => this.broadcastDiscovery.clear(),
      this.now,
      () => !!this.mode.chatOnly,
    );
    this.broadcastDiscovery = new YouTubeBroadcastDiscovery(
      (resource, params, tokens) => this.api(resource, params, tokens),
      this.now,
    );
  }
  acceptsState(state: string) {
    return !!this.pending && this.pending.state === state;
  }
  private requiredScopes() {
    return this.mode.chatOnly ? scopes.slice(0, 1) : scopes;
  }
  private ensureAvailable(tokens: Tokens) {
    if (tokens.youtubeAuthBlocked) throw new Error(tokens.youtubeAuthBlocked);
    if (this.retryUntil > this.now()) throw new Error(this.retryReason);
  }
  private async blockAuthorization(tokens: Tokens, error: unknown) {
    if (!(error instanceof Error) || !terminalAuth.has(error.message) || this.config.value.youtube !== tokens) return;
    if (!tokens.youtubeAuthBlocked) {
      tokens.youtubeAuthBlocked = error.message;
      await this.config.save();
    }
  }
  private pause(reason: string, until: number) {
    if (until >= this.retryUntil) {
      this.retryUntil = until;
      this.retryReason = reason;
    }
  }
  private async json(url: string, init: RequestInit = {}) {
    const controller = new AbortController();
    this.requests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await this.request(url, { ...init, signal: controller.signal });
      let data: Record<string, any>;
      try {
        data = object(await response.json());
      } catch (error) {
        if (response.ok) throw error;
        data = {};
      }
      if (!response.ok && url === 'https://oauth2.googleapis.com/token' && response.status < 500) {
        if (data.error === 'invalid_grant') throw new Error('YOUTUBE_REFRESH_REJECTED');
        if (data.error === 'invalid_client' || data.error === 'unauthorized_client')
          throw new Error('YOUTUBE_CLIENT_REJECTED');
      }
      if (!response.ok) {
        const reasons: string[] = Array.isArray(data.error?.errors)
          ? data.error.errors.map((item: any) => string(item?.reason))
          : [];
        if (reasons.some((reason) => reason === 'quotaExceeded' || reason === 'dailyLimitExceeded')) {
          this.pause('YOUTUBE_GOOGLE_DAILY_QUOTA', youtubeNextQuotaReset(this.now()));
          throw new Error('YOUTUBE_GOOGLE_DAILY_QUOTA');
        }
        if (
          response.status === 429 ||
          reasons.some((reason) =>
            ['rateLimitExceeded', 'userRateLimitExceeded', 'userRequestsExceedRateLimit'].includes(reason),
          )
        ) {
          const header = response.headers.get('retry-after');
          const seconds = header === null ? NaN : Number(header);
          const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header ?? '') - this.now();
          const delay = Math.min(60 * 60_000, 300_000 * 2 ** Math.min(this.rateFailures++, 4));
          this.pause('YOUTUBE_RATE_LIMIT', this.now() + Math.max(delay, Number.isFinite(requested) ? requested : 0));
          throw new Error('YOUTUBE_RATE_LIMIT');
        }
        throw new Error(
          response.status === 401
            ? 'YOUTUBE_AUTH_REQUIRED'
            : response.status === 403
              ? 'YOUTUBE_ACCESS_OR_QUOTA'
              : 'YOUTUBE_REQUEST_FAILED',
        );
      }
      return data;
    } finally {
      clearTimeout(timeout);
      this.requests.delete(controller);
    }
  }
  private token(
    body: Record<string, string>,
    clientId = this.config.value.youtubeClientId ?? '',
    secret = this.config.value.youtubeClientSecret ?? '',
  ) {
    return this.json('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...body, client_id: clientId, client_secret: secret }),
    });
  }
  private async refresh(tokens: Tokens) {
    this.ensureAvailable(tokens);
    if (this.refreshing) return this.refreshing;
    const generation = this.generation;
    const operation = (async () => {
      const data = await this.token({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
      if (generation !== this.generation || this.config.value.youtube !== tokens) return;
      if (!string(data.access_token) || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 0)
        throw new Error('YOUTUBE_INVALID_TOKEN');
      tokens.access = string(data.access_token);
      tokens.refresh = string(data.refresh_token) || tokens.refresh;
      tokens.expiresAt = this.now() + Number(data.expires_in) * 1000;
      await this.config.save();
    })().catch(async (error: unknown) => {
      if (generation === this.generation) await this.blockAuthorization(tokens, error);
      throw error;
    });
    this.refreshing = operation;
    try {
      await operation;
    } finally {
      if (this.refreshing === operation) this.refreshing = undefined;
    }
  }
  private async authorizedJson(url: string, tokens: Tokens, reserveRetry?: () => Promise<void>) {
    this.ensureAvailable(tokens);
    const generation = this.generation,
      access = tokens.access;
    try {
      return await this.json(url, { headers: { Authorization: `Bearer ${access}` } });
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== 'YOUTUBE_AUTH_REQUIRED' ||
        generation !== this.generation ||
        this.config.value.youtube !== tokens
      )
        throw error;
      // Google can invalidate an access token before its advertised expiry.
      // Share refreshes and retry the failed request once, without replaying writes.
      if (tokens.access === access) await this.refresh(tokens);
      if (generation !== this.generation || this.config.value.youtube !== tokens) return {};
      this.ensureAvailable(tokens);
      if (reserveRetry) await reserveRetry();
      if (generation !== this.generation || this.config.value.youtube !== tokens) return {};
      this.ensureAvailable(tokens);
      try {
        return await this.json(url, { headers: { Authorization: `Bearer ${tokens.access}` } });
      } catch (retryError) {
        if (generation === this.generation) await this.blockAuthorization(tokens, retryError);
        throw retryError;
      }
    }
  }
  async beginAuth(clientId: string, secret: string) {
    if (!clientId || clientId.length > 256 || secret.length > 256) throw new Error('INVALID_YOUTUBE_CLIENT');
    if (!secret && !this.config.value.youtubeClientSecret) throw new Error('MISSING_YOUTUBE_SECRET');
    if (!secret && this.config.value.youtubeClientId && clientId !== this.config.value.youtubeClientId)
      throw new Error('MISSING_YOUTUBE_SECRET');
    this.authAttempt++;
    const state = randomBytes(32).toString('hex'),
      verifier = randomBytes(32).toString('base64url');
    this.pending = {
      state,
      verifier,
      expires: this.now() + 600000,
      clientId,
      secret: secret || this.config.value.youtubeClientSecret!,
    };
    this.status = { state: 'authorizing', account: '', detail: 'Завершите вход в Google' };
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirect,
      response_type: 'code',
      scope: this.requiredScopes().join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?${query}` };
  }
  async finishAuth(code: string, state: string) {
    const pending = this.pending;
    this.pending = undefined;
    if (
      !pending ||
      !code ||
      this.now() > pending.expires ||
      state.length !== pending.state.length ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))
    )
      throw new Error('INVALID_YOUTUBE_STATE');
    const generation = this.generation,
      attempt = this.authAttempt;
    const data = await this.token(
      { grant_type: 'authorization_code', code, redirect_uri: this.redirect, code_verifier: pending.verifier },
      pending.clientId,
      pending.secret,
    );
    if (generation !== this.generation || attempt !== this.authAttempt) return;
    const granted = string(data.scope).split(' ');
    if (
      !this.requiredScopes().every((s) => granted.includes(s)) ||
      !string(data.access_token) ||
      !string(data.refresh_token)
    )
      throw new Error('YOUTUBE_SCOPES_REQUIRED');
    const tokens: Tokens = {
      access: string(data.access_token),
      refresh: string(data.refresh_token),
      expiresAt: this.now() + Number(data.expires_in) * 1000,
      userId: '',
      scopes: granted,
    };
    if (!Number.isFinite(tokens.expiresAt) || tokens.expiresAt <= this.now()) throw new Error('YOUTUBE_INVALID_TOKEN');
    const channels = await this.api(
      'channels',
      { part: 'snippet,statistics,brandingSettings,contentDetails,topicDetails', mine: 'true', maxResults: '50' },
      tokens,
    );
    if (generation !== this.generation || attempt !== this.authAttempt) return;
    const items = Array.isArray(channels.items) ? channels.items : [];
    if (items.length !== 1 || channels.nextPageToken || !string(object(items[0]).id))
      throw new Error('YOUTUBE_SELECT_ONE_CHANNEL');
    tokens.userId = string(object(items[0]).id);
    if (tokens.userId === this.mode.otherAccount?.()) throw new Error('YOUTUBE_ACCOUNT_ALREADY_CONNECTED');
    await this.stop();
    if (this.generation !== generation + 1 || this.authAttempt !== attempt + 1) return;
    this.config.value.youtubeClientId = pending.clientId;
    this.config.value.youtubeClientSecret = pending.secret;
    this.config.value.youtube = tokens;
    this.config.value.youtubeAccountId = tokens.userId;
    await this.db.call(
      'youtubeSnapshot',
      tokens.userId,
      this.mode.chatOnly ? 'chatChannel' : 'channel',
      items[0],
      this.now(),
    );
    await this.db.call(
      'youtubeSnapshot',
      tokens.userId,
      'collectionRole',
      this.mode.chatOnly ? 'secondary' : 'primary',
      this.now(),
    );
    await this.config.save();
    void this.start();
  }
  private async api(resource: string, params: Record<string, string>, tokens: Tokens) {
    const generation = this.generation;
    this.ensureAvailable(tokens);
    const reserve = async () => {
      const day = quotaDay(this.now());
      if (
        !(await this.db.call(
          'youtubeQuota',
          day,
          this.mode.chatOnly ? `${this.profile}:secondary` : this.profile,
          youtubeUnitCost(resource),
          this.mode.chatOnly ? YOUTUBE_DAILY_UNITS.secondary : YOUTUBE_DAILY_UNITS.primary,
          YOUTUBE_SHARED_DAILY_UNITS,
        ))
      ) {
        this.pause('YOUTUBE_DAILY_BUDGET', youtubeNextQuotaReset(this.now()));
        throw new Error('YOUTUBE_DAILY_BUDGET');
      }
    };
    await reserve();
    let data: Record<string, any>;
    try {
      data = await this.authorizedJson(
        `https://www.googleapis.com/youtube/v3/${resource}?${new URLSearchParams(params)}`,
        tokens,
        reserve,
      );
    } catch (error) {
      // A real Google daily-quota refusal blocks further Data API calls from both
      // profiles until midnight Pacific, including after a service restart.
      if (error instanceof Error && error.message === 'YOUTUBE_GOOGLE_DAILY_QUOTA')
        await this.db.call(
          'youtubeQuota',
          quotaDay(this.now()),
          'google:daily-block',
          YOUTUBE_SHARED_DAILY_UNITS,
          YOUTUBE_SHARED_DAILY_UNITS,
        );
      throw error;
    }
    if (generation !== this.generation) return {};

    return data;
  }
  private activeBroadcasts(tokens: Tokens, valid: () => boolean) {
    return this.broadcastDiscovery.activeBroadcasts(tokens, valid);
  }
  private async discoverBroadcasts(tokens: Tokens, valid: () => boolean) {
    const broadcasts = await this.activeBroadcasts(tokens, valid);
    this.broadcastDiscovery.cacheBroadcasts(broadcasts, valid);
    return broadcasts;
  }
  async collectOnce(): Promise<number> {
    const generation = this.generation,
      tokens = this.config.value.youtube;
    if (!tokens) return 300000;
    this.ensureAvailable(tokens);
    const valid = () => generation === this.generation && this.config.value.youtube === tokens;
    if (tokens.expiresAt <= this.now() + 60000) {
      await this.refresh(tokens);
      if (!valid()) return 300000;
    }
    const previous = await this.db.call('youtubeData', tokens.userId);
    if (!valid()) return 300000;
    if (this.mode.chatOnly) return this.collectChatOnly(tokens, previous, generation);
    const { snapshots } = previous;
    const metadata = await this.metadataCollector.channelMetadata(tokens, snapshots, valid);
    if (!metadata) return 300000;
    let channelSnapshot = metadata.snapshot;
    // Finish and validate every discovery page before changing session or snapshot state.
    const live = await this.broadcastDiscovery.liveState(tokens, valid);
    if (!live || !valid()) return 300000;
    const { broadcasts, reused } = live;
    const countInterval = youtubeSubscriberCountInterval(broadcasts.length > 0);
    if (!(await this.chatCollector.collectEndedChats(tokens, broadcasts, snapshots, valid))) return 300000;
    // Legacy channel metadata is not a subscriber-history observation. Start the
    // history with a fresh API value instead of waiting on the old metadata age.
    if (
      !channelSnapshot &&
      this.now() - (this.backgroundAttempts.get('subscriberCount') ?? -Infinity) >= countInterval &&
      ((previous.subscriberCountAt === null && !this.initialCountChecked) ||
        this.now() - (snapshots.channel?.updatedAt ?? 0) >= countInterval)
    ) {
      const counted = await this.subscriberCount(tokens, snapshots, valid);
      if (counted === null) return 300000;
      channelSnapshot = counted;
    }
    const videoIds = broadcasts.map((broadcast) => string(broadcast.id));
    const archive = await this.metadataCollector.archiveCursor(tokens, snapshots, videoIds, valid);
    if (!archive) return 300000;
    const observedAt = await this.metadataCollector.saveDiscovery(
      tokens,
      snapshots,
      channelSnapshot,
      metadata.refreshed,
      live,
      valid,
    );
    if (observedAt === null) return 300000;
    if (!(await recordYouTubeViewers(this.db, tokens, live, videoIds, observedAt, valid))) return 300000;
    // Only a freshly discovered active list proves absence. Per-minute checks of
    // the remaining cached IDs cannot independently confirm a missing broadcast.
    const pendingEnd =
      !reused && (await this.db.call('platformMissing', 'youtube', tokens.userId, videoIds, observedAt));
    if (!valid()) return 300000;
    const interval = await this.chatCollector.collectChats(tokens, broadcasts, snapshots, valid, reused);
    if (interval === null || !valid()) return 300000;
    if (!(await this.metadataCollector.collectReport(tokens, snapshots, valid))) return 300000;
    await this.backgroundCollector.collectSubscribers(tokens, valid, this.now(), broadcasts.length > 0);
    if (!valid()) return 300000;
    const { cursor, removed, archivedIds } = archive;
    const checkedAt = Number(cursor.checkedAt);
    const lastArchiveCheck = Math.max(
      Number.isFinite(checkedAt) ? checkedAt : 0,
      this.backgroundAttempts.get('archivedVideos') ?? 0,
    );
    if (archivedIds.length && (removed.length || this.now() - lastArchiveCheck >= 21600000))
      await this.backgroundCollector.collectArchivedVideos(tokens, archivedIds, valid, this.now());
    if (!valid()) return 300000;
    await this.metadataCollector.collectPublications(tokens, snapshots, channelSnapshot, valid, broadcasts.length > 0);
    if (!valid()) return 300000;
    this.status = {
      ...this.status,
      lastSyncAt: this.now(),
      state: 'connected',
      account: tokens.userId,
      detail: broadcasts.length ? 'Чат активных эфиров собирается' : 'Канал подключён; активных эфиров нет',
    };
    // Confirm an absent broadcast promptly before entering the idle discovery cadence.
    return Math.min(interval, pendingEnd && !broadcasts.length ? 180000 : 3600000);
  }
  /** A fresh subscriber count merged into the saved channel; `undefined` after a recorded gap, `null` when the connection changed. */
  private async subscriberCount(
    tokens: Tokens,
    snapshots: Snapshots,
    valid: () => boolean,
  ): Promise<Record<string, unknown> | undefined | null> {
    this.initialCountChecked = true;
    this.backgroundAttempts.set('subscriberCount', this.now());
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
  /** Supplementary chat never creates sessions, viewer samples or analytical reports. */
  private async collectChatOnly(
    tokens: Tokens,
    previous: { snapshots: Record<string, { data: unknown; updatedAt: number }> },
    generation: number,
  ): Promise<number> {
    const valid = () => generation === this.generation && this.config.value.youtube === tokens;
    // The supplementary collector has no per-minute video read: a chat reporting offlineAt or a failed read triggers rediscovery.
    const cached = this.broadcastDiscovery.cachedBroadcasts(),
      reused = !!cached;
    const broadcasts = cached ?? (await this.discoverBroadcasts(tokens, valid));
    if (!broadcasts || !valid()) return 300000;
    if (!(await this.chatCollector.collectEndedChats(tokens, broadcasts, previous.snapshots, valid))) return 300000;
    await this.db.call('youtubeSnapshot', tokens.userId, 'collectionRole', 'secondary', this.now());
    if (!valid()) return 300000;
    await this.db.call('youtubeSnapshot', tokens.userId, 'broadcasts', broadcasts, this.now());
    if (!valid()) return 300000;
    const interval = await this.chatCollector.collectChats(tokens, broadcasts, previous.snapshots, valid, reused);
    if (interval === null || !valid()) return 300000;
    this.status = {
      ...this.status,
      state: 'connected',
      account: tokens.userId,
      detail: 'Дополнительный чат подключён',
      lastSyncAt: this.now(),
    };
    return Math.min(interval, 3600000);
  }
  /** A confirmed Twitch go-live can shorten only a healthy, scheduled idle wait. */
  notifyTwitchLive() {
    this.wakeIdle?.();
  }
  async start() {
    if (this.running || this.timer || !this.config.value.youtube) return;
    const blocked = this.config.value.youtube.youtubeAuthBlocked;
    if (blocked) {
      this.status = { state: 'error', account: this.config.value.youtube.userId, detail: blocked };
      return;
    }
    const generation = this.generation;
    this.status = {
      state: 'connecting',
      account: this.config.value.youtube.userId,
      detail: 'Проверяем подключение YouTube',
    };
    const tick = async () => {
      let delay = 300000;
      this.timer = undefined;
      this.wakeIdle = undefined;
      this.running = this.collectOnce()
        .then((n) => {
          delay = n;
          this.failures = 0;
          if (this.retryUntil <= this.now()) this.rateFailures = 0;
        })
        .catch((error) => {
          delay = Math.min(60 * 60_000, 300_000 * 2 ** Math.min(this.failures++, 4));
          if (generation === this.generation)
            this.status = {
              state: 'error',
              account: this.config.value.youtube?.userId ?? '',
              detail: /^[A-Z_]+$/.test(error.message) ? error.message : 'YOUTUBE_CONNECTION_FAILED',
            };
        });
      await this.running;
      this.running = undefined;
      if (generation !== this.generation) return;
      const blocked = this.config.value.youtube?.youtubeAuthBlocked;
      if (blocked || this.retryUntil > this.now()) {
        this.status = {
          state: 'error',
          account: this.config.value.youtube?.userId ?? '',
          detail: blocked ?? this.retryReason,
        };
      }
      if (blocked) return;
      delay = Math.max(delay, this.retryUntil - this.now());
      this.timer = setTimeout(() => void tick(), Math.min(delay, 2_147_483_647));
      if (
        delay === YOUTUBE_IDLE_DISCOVERY_MS &&
        this.status.state === 'connected' &&
        !this.broadcastDiscovery.hasBroadcastCache()
      ) {
        this.wakeIdle = () => {
          if (generation !== this.generation || this.running || !this.timer || this.retryUntil > this.now()) return;
          clearTimeout(this.timer);
          void tick();
        };
      }
    };
    await tick();
  }
  async stop() {
    this.generation++;
    this.authAttempt++;
    this.pending = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeIdle = undefined;
    for (const controller of this.requests) controller.abort();
    await this.running;
    this.running = undefined;
    this.initialCountChecked = false;
    this.retryUntil = 0;
    this.retryReason = '';
    this.rateFailures = 0;
    this.failures = 0;
    this.broadcastDiscovery.clear();
    this.chatCollector.clear();
    this.backgroundAttempts.clear();
    this.status = { state: 'disconnected', account: '', detail: '' };
  }
  /** True only when a connected, authorized client has neither a running poll nor its next poll timer. */
  needsCycleRecovery(): boolean {
    return (
      !!this.config.value.youtube &&
      !this.config.value.youtube.youtubeAuthBlocked &&
      !this.pending &&
      this.status.state === 'connected' &&
      !this.timer &&
      !this.running &&
      this.retryUntil <= this.now()
    );
  }
  /** Start only the missing poll; preserve normal timers, OAuth, quotas, and backoff. */
  async recoverCycle() {
    if (!this.needsCycleRecovery()) return;
    await this.start();
  }
  async disconnect() {
    await this.stop();
    delete this.config.value.youtube;
    await this.config.save();
  }
}
