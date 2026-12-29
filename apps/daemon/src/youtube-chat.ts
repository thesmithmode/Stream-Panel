import type { Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
import { string } from './provider-values.js';
import { YOUTUBE_IDLE_DISCOVERY_MS } from './youtube-broadcasts.js';

type Snapshots = Record<string, { data: unknown; updatedAt: number }>;
type Api = (resource: string, params: Record<string, string>, tokens: Tokens) => Promise<Record<string, any>>;
/** Chat pacing: 60 s while messages arrive, 120 s while quiet, never faster than a 90 s long-run average (small burst allowance). */
export const YOUTUBE_CHAT_PACE = {
  activeMs: 60_000,
  quietMs: 120_000,
  averageMs: 90_000,
  burst: 4,
  toleranceMs: 5_000,
} as const;
type ChatPace = { at: number; credits: number; quiet: boolean; floor: number };
export class YouTubeChatCollector {
  private readonly chatPace = new Map<string, ChatPace>();
  private readonly endedChatAttempts = new Set<string>();
  constructor(
    private readonly db: StorePort<'youtubeSnapshot' | 'youtubeMessages'>,
    private readonly api: Api,
    private readonly discoverBroadcasts: (
      tokens: Tokens,
      valid: () => boolean,
    ) => Promise<Record<string, any>[] | null>,
    private readonly clearBroadcasts: () => void,
    private readonly now: () => number,
    private readonly chatOnly: () => boolean,
  ) {}
  clear() {
    this.chatPace.clear();
    this.endedChatAttempts.clear();
  }
  private chatNotBefore(chat: string, snapshots: Snapshots): number {
    const pace = this.chatPace.get(chat),
      saved = snapshots[`chatPoll:${chat}`];
    return Math.max(
      pace ? pace.at + pace.floor : 0,
      saved && typeof saved.data === 'number' && Number.isFinite(saved.data) ? saved.updatedAt + saved.data : 0,
    );
  }
  private chatDue(chat: string, snapshots: Snapshots): boolean {
    if (this.now() < this.chatNotBefore(chat, snapshots)) return false;
    const pace = this.chatPace.get(chat);
    if (!pace) return true;
    const elapsed = this.now() - pace.at,
      credits = Math.min(YOUTUBE_CHAT_PACE.burst, pace.credits + elapsed / YOUTUBE_CHAT_PACE.averageMs);
    return (
      credits >= 1 &&
      elapsed >= (pace.quiet ? YOUTUBE_CHAT_PACE.quietMs : YOUTUBE_CHAT_PACE.activeMs) - YOUTUBE_CHAT_PACE.toleranceMs
    );
  }
  private chatPolled(chat: string, messages: number, floor: number) {
    const now = this.now(),
      pace = this.chatPace.get(chat);
    const credits = pace
      ? Math.min(YOUTUBE_CHAT_PACE.burst, pace.credits + (now - pace.at) / YOUTUBE_CHAT_PACE.averageMs)
      : YOUTUBE_CHAT_PACE.burst;
    this.chatPace.set(chat, { at: now, credits: credits - 1, quiet: messages === 0, floor });
    return now;
  }
  private readChat(tokens: Tokens, chat: string, cursor: string) {
    return this.api(
      'liveChat/messages',
      {
        part: 'id,snippet,authorDetails',
        liveChatId: chat,
        maxResults: '2000',
        ...(cursor ? { pageToken: cursor } : {}),
      },
      tokens,
    );
  }
  private async saveChat(
    tokens: Tokens,
    chat: string,
    broadcastId: string,
    response: Record<string, any>,
    valid: () => boolean,
  ) {
    const items = Array.isArray(response.items) ? response.items : [],
      requestedFloor = Number(response.pollingIntervalMillis),
      floor = Number.isFinite(requestedFloor) && requestedFloor > 0 ? requestedFloor : YOUTUBE_CHAT_PACE.activeMs;
    const at = this.chatPolled(chat, items.length, floor);
    // Keep the server's deadline independently of the cursor, which advances only after the messages are saved.
    await this.db.call('youtubeSnapshot', tokens.userId, `chatPoll:${chat}`, floor, at);
    if (!valid()) return null;
    await this.db.call('youtubeMessages', tokens.userId, chat, items, broadcastId);
    if (!valid()) return null;
    await this.db.call('youtubeSnapshot', tokens.userId, `cursor:${chat}`, string(response.nextPageToken), this.now());
    return valid() ? floor : null;
  }
  /** Try the saved cursor once when a previously active chat disappears. YouTube may already have closed it. */
  async collectEndedChats(
    tokens: Tokens,
    broadcasts: Record<string, any>[],
    snapshots: Snapshots,
    valid: () => boolean,
  ): Promise<boolean> {
    const previous = snapshots.broadcasts?.data;
    if (!Array.isArray(previous)) return true;
    const activeChats = new Set(broadcasts.map((broadcast) => string(broadcast.snippet?.liveChatId)));
    for (const broadcast of previous) {
      const id = string(broadcast?.id),
        chat = string(broadcast?.snippet?.liveChatId);
      if (!id || !chat || activeChats.has(chat)) continue;
      activeChats.add(chat);
      if (this.endedChatAttempts.delete(chat)) continue;
      const cursor = string(snapshots[`cursor:${chat}`]?.data);
      if (!cursor || this.now() < this.chatNotBefore(chat, snapshots)) continue;
      const response = await this.readChat(tokens, chat, cursor).catch(() => undefined);
      if (!valid()) return false;
      if (response && (await this.saveChat(tokens, chat, id, response, valid)) === null) return false;
    }
    return true;
  }
  private async collectActiveChat(
    tokens: Tokens,
    chat: string,
    broadcastId: string,
    snapshots: Snapshots,
    valid: () => boolean,
    reused: boolean,
  ): Promise<{ floor: number } | { ended: boolean } | null> {
    const cursor = string(snapshots[`cursor:${chat}`]?.data);
    let response: Record<string, any>;
    try {
      response = await this.readChat(tokens, chat, cursor);
    } catch (error) {
      // A reused list may name a broadcast that just ended: confirm before reporting a failure.
      if (!reused || !valid()) throw error;
      const fresh = await this.discoverBroadcasts(tokens, valid);
      if (!fresh || !valid()) return null;
      if (fresh.some((item) => string(item.snippet?.liveChatId) === chat)) throw error;
      this.endedChatAttempts.add(chat);
      return { ended: !fresh.length };
    }
    if (!valid()) return null;
    const floor = await this.saveChat(tokens, chat, broadcastId, response, valid);
    if (floor === null) return null;
    if (response.offlineAt) this.clearBroadcasts();
    return { floor };
  }
  /**
   * Reads every due chat from its saved cursor (skipped polls lose nothing) and returns the
   * loop interval: 60 s while live, raised to YouTube's pollingIntervalMillis like before.
   */
  async collectChats(
    tokens: Tokens,
    broadcasts: Record<string, any>[],
    snapshots: Snapshots,
    valid: () => boolean,
    reused: boolean,
  ): Promise<number | null> {
    let interval = broadcasts.length ? 60000 : YOUTUBE_IDLE_DISCOVERY_MS,
      ended = false;
    const chats = new Set<string>();
    for (const broadcast of broadcasts) {
      const chat = string(broadcast.snippet?.liveChatId);
      if (!chat) continue;
      chats.add(chat);
      if (!this.chatDue(chat, snapshots)) {
        interval = Math.max(
          interval,
          this.chatPace.get(chat)?.floor ?? 0,
          this.chatNotBefore(chat, snapshots) - this.now(),
        );
        continue;
      }
      const result = await this.collectActiveChat(tokens, chat, broadcast.id, snapshots, valid, reused);
      if (!result) return null;
      if ('ended' in result) {
        if (result.ended) ended = true;
        continue;
      }
      const { floor } = result;
      interval = Math.max(interval, floor);
    }
    for (const chat of this.chatPace.keys()) if (!chats.has(chat)) this.chatPace.delete(chat);
    // Only the primary collector needs prompt confirmation of an ended logical stream.
    return ended ? (this.chatOnly() ? YOUTUBE_IDLE_DISCOVERY_MS : 180000) : interval;
  }
}
