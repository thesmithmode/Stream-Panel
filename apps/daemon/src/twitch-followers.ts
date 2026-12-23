import { subscriberInterval } from './subscriber-cadence.js';
import type { Tokens } from './config.js';
import type { StorePort } from './store-contract.js';
import { object, string, type ConnectionStatus } from './provider-values.js';

type TwitchFollowerStore = StorePort<'followingSnapshot'>;

type CollectTwitchFollowersOptions = {
  account: string;
  api: (path: string) => Promise<unknown>;
  at: number;
  current: () => boolean;
  db: TwitchFollowerStore;
  lastPollAt: number | null;
  platformLive: boolean;
  status: ConnectionStatus;
  token: Tokens;
};

/** Collect one complete or explicitly partial Twitch follower snapshot. */
export async function collectTwitchFollowers({
  account,
  api,
  at,
  current,
  db,
  lastPollAt,
  platformLive,
  status,
  token,
}: CollectTwitchFollowersOptions): Promise<number | null> {
  if (!token.scopes.includes('moderator:read:followers')) {
    status.capabilities.followers =
      'Для проверки подписок нужен повторный вход в Twitch с разрешением читать подписчиков';
    return lastPollAt;
  }
  if (lastPollAt !== null && at - lastPollAt < subscriberInterval(platformLive)) return lastPollAt;
  try {
    const followers: { id: string; name: string; followedAtMs: number | null; raw: unknown }[] = [],
      seen = new Set<string>();
    let cursor = '',
      complete = false,
      total: number | null = null;
    for (let page = 0; page < 25; page++) {
      const result = object(
        await api(
          `channels/followers?${new URLSearchParams({ broadcaster_id: account, first: '100', ...(cursor ? { after: cursor } : {}) })}`,
        ),
      );
      if (!current()) return lastPollAt;
      if (!Array.isArray(result.data)) throw new Error('INVALID_FOLLOWERS');
      if (Number.isSafeInteger(result.total) && Number(result.total) >= 0) total = Number(result.total);
      for (const raw of result.data) {
        const f = object(raw),
          id = string(f.user_id);
        if (!id) throw new Error('INVALID_FOLLOWERS');
        const date = Date.parse(string(f.followed_at));
        followers.push({
          id,
          name: string(f.user_name) || string(f.user_login) || id,
          followedAtMs: Number.isFinite(date) && date >= 0 ? date : null,
          raw,
        });
      }
      cursor = string(object(result.pagination).cursor);
      if (!cursor) {
        complete = total === null || new Set(followers.map((f) => f.id)).size === total;
        break;
      }
      if (seen.has(cursor)) throw new Error('FOLLOWERS_PAGINATION_LOOP');
      seen.add(cursor);
    }
    if (!current()) return lastPollAt;
    await db.call('followingSnapshot', 'twitch', account, followers, complete, at, total);
    if (!current()) return lastPollAt;
    status.lastFollowersAt = at;
    status.capabilities.followers = complete
      ? 'Подписки проверены'
      : 'Получена часть подписок; отсутствие не считается отпиской';
    return at;
  } catch {
    if (current()) status.capabilities.followers = 'Не удалось проверить подписки; чат продолжает собираться';
    return lastPollAt;
  }
}
