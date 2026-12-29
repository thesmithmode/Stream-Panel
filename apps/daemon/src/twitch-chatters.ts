import { collectChatters, type ChattersPage } from '../../../packages/core/src/chatters.js';
import { ChatterHealth } from './chatter-health.js';
import { object, type ConnectionStatus } from './provider-values.js';
import type { StorePort } from './store-contract.js';

export class TwitchChatters {
  private lastSuccessfulPollAt: number | null = null;
  private chatterHealth = new ChatterHealth();
  constructor(
    private readonly db: StorePort<'recordPoll' | 'updateChatterNames' | 'gap'>,
    private readonly api: (path: string, init?: RequestInit) => Promise<unknown>,
    private readonly status: () => ConnectionStatus,
    private readonly now: () => number,
  ) {}
  clear() {
    this.lastSuccessfulPollAt = null;
    this.chatterHealth = new ChatterHealth();
  }
  message(at: number) {
    this.chatterHealth.message(at);
  }
  private async poll(accountId: string, current: () => boolean, users: { user_id: string; user_name: string }[]) {
    const abort = AbortSignal.timeout(30000);
    const fetchPage = async (cursor: string | undefined, first = 1000) => {
      if (!current()) throw new Error('TWITCH_AUTH_CANCELLED');
      const page = object(
        await this.api(
          `chat/chatters?broadcaster_id=${accountId}&moderator_id=${accountId}&first=${first}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`,
          { signal: abort },
        ),
      ) as unknown as ChattersPage;
      if (Array.isArray(page.data)) users.push(...page.data);
      return page;
    };
    let poll = await collectChatters((cursor) => fetchPage(cursor), this.now);
    if (!current()) return null;
    if (poll.status === 'complete' && poll.userIds.length === 0) this.chatterHealth.empty(poll.completedAtMs);
    if (poll.userIds.length) this.chatterHealth.populated();
    if (this.chatterHealth.recover(poll.completedAtMs)) {
      // A different documented page size also checks a different cached URL.
      // One additional sweep per five minutes, under the same deadline/rate limit.
      poll = await collectChatters((cursor) => fetchPage(cursor, 100), this.now);
      if (!current()) return null;
      if (poll.userIds.length) this.chatterHealth.populated();
    }
    const suspect = poll.userIds.length === 0 && this.chatterHealth.suspect(poll.completedAtMs);
    if (suspect) {
      poll.status = 'failed';
      console.warn('TWITCH_CHATTERS_EMPTY_WITH_CHAT');
    }
    return { poll, suspect };
  }
  async collect(accountId: string, sessionId: string, current: () => boolean): Promise<void> {
    const attemptedAtMs = this.now();
    const unobservedFromMs = this.lastSuccessfulPollAt ?? attemptedAtMs;
    try {
      const users: { user_id: string; user_name: string }[] = [];
      const result = await this.poll(accountId, current, users);
      if (!result) return;
      const { poll, suspect } = result;
      // Cover the interval from the previous successful poll (not one minute bucket).
      const windowed = {
        ...poll,
        userNames: Object.fromEntries(users.map((user) => [user.user_id, user.user_name])),
        startedAtMs:
          this.lastSuccessfulPollAt !== null && poll.startedAtMs - this.lastSuccessfulPollAt <= 120000
            ? Math.min(this.lastSuccessfulPollAt, poll.startedAtMs)
            : poll.startedAtMs,
      };
      await this.db.call('recordPoll', sessionId, accountId, windowed);
      if (!current()) return;
      await this.db.call('updateChatterNames', accountId, users, Date.now());
      if (!current()) return;
      this.status().capabilities.presence = suspect
        ? 'Twitch не передаёт список участников при активном чате; время недоступно'
        : poll.status;
      if (poll.status === 'complete') this.lastSuccessfulPollAt = poll.completedAtMs;
      else {
        this.lastSuccessfulPollAt = null;
        await this.db.call(
          'gap',
          'twitch',
          suspect
            ? 'chatters_empty_with_chat'
            : poll.status === 'failed'
              ? 'chatters_poll_failed'
              : 'chatters_poll_incomplete',
          windowed.startedAtMs,
          poll.completedAtMs,
        );
      }
    } catch (error) {
      if (!current()) return;
      this.lastSuccessfulPollAt = null;
      this.status().capabilities.presence = error instanceof Error ? error.message : 'chatters_error';
      await this.db.call(
        'gap',
        'twitch',
        'chatters_poll_failed',
        unobservedFromMs,
        Math.max(attemptedAtMs, this.now()),
      );
      // Isolate from EventSub — do not rethrow into start()/reconnect.
    }
  }
}
