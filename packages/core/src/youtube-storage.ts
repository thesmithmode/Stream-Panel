import type Database from 'better-sqlite3';
import { matchKey } from './domain.js';
import type { IdentityLinks } from './identity-links.js';
import { RecentEvents } from './recent-events.js';
import { SubscriberHistory } from './subscriber-history.js';
import { messageMetadata } from './message-storage.js';

export class YouTubeStorage {
  constructor(
    private readonly db: Database.Database,
    private readonly links: Pick<IdentityLinks, 'resolveAutoLinkPerson'>,
  ) {}

  youtubeQuota(day: string, profile: string, cost = 1, budget = 4000, sharedBudget?: number): boolean {
    if (
      !/^\d{2}\/\d{2}\/\d{4}$/.test(day) ||
      !profile ||
      !Number.isInteger(cost) ||
      cost < 1 ||
      cost > 100000 ||
      !Number.isInteger(budget) ||
      budget < 1 ||
      budget > 100000 ||
      (sharedBudget !== undefined && (!Number.isInteger(sharedBudget) || sharedBudget < 1 || sharedBudget > 100000))
    )
      throw new Error('INVALID_QUOTA');
    return this.db
      .transaction(() => {
        const row = this.db.prepare('SELECT used FROM sp_youtube_quota WHERE day=? AND profile=?').get(day, profile) as
          { used: number } | undefined;
        if ((row?.used ?? 0) + cost > budget) return false;
        if (sharedBudget !== undefined) {
          const total = this.db
            .prepare('SELECT COALESCE(SUM(used),0) AS used FROM sp_youtube_quota WHERE day=?')
            .get(day) as { used: number };
          if (total.used + cost > sharedBudget) return false;
        }
        this.db
          .prepare(
            'INSERT INTO sp_youtube_quota VALUES (?,?,?) ON CONFLICT(day,profile) DO UPDATE SET used=used+excluded.used',
          )
          .run(day, profile, cost);
        this.db.prepare('DELETE FROM sp_youtube_quota WHERE day!=?').run(day);
        return true;
      })
      .immediate();
  }

  youtubeSnapshot(account: string, key: string, payload: unknown, now = Date.now()): void {
    if (!account || !key) throw new Error('INVALID_YOUTUBE_KEY');
    if (key.startsWith('chat:') || key.startsWith('api:')) return;
    this.db
      .transaction(() => {
        this.db
          .prepare(
            'INSERT INTO youtube_snapshots VALUES (?,?,?,?) ON CONFLICT(account_id,key) DO UPDATE SET payload_json=excluded.payload_json,updated_at_ms=excluded.updated_at_ms',
          )
          .run(account, key, JSON.stringify(payload), now);
        if (key === 'channel') {
          const stats = (payload as { statistics?: { subscriberCount?: unknown; hiddenSubscriberCount?: boolean } })
            ?.statistics;
          const count = stats?.subscriberCount;
          if (
            stats?.hiddenSubscriberCount !== true &&
            typeof count === 'string' &&
            /^\d+$/.test(count) &&
            Number.isSafeInteger(Number(count))
          )
            new SubscriberHistory(this.db).count('youtube', account, Number(count), now);
        }
      })
      .immediate();
  }

  youtubeMessages(account: string, chat: string, messages: any[], videoId?: string): void {
    if (!account || !chat || messages.length > 2000) throw new Error('INVALID_YOUTUBE_MESSAGES');
    this.db
      .transaction(() => {
        const insert = this.db.prepare('INSERT OR IGNORE INTO youtube_messages VALUES (?,?,?,?,?,?)');
        for (const m of messages) {
          const time = Date.parse(m.snippet?.publishedAt ?? '');
          if (!m.id || !Number.isFinite(time)) continue;
          this.applyModeration(account, m.snippet);
          if (
            insert.run(m.id, account, chat, m.authorDetails?.channelId ?? '', time, JSON.stringify(messageMetadata(m)))
              .changes
          ) {
            this.ensureYoutubeIdentity(account, m.authorDetails, time);
            const { displayMessage, textMessageDetails, ...snippet } = m.snippet;
            new RecentEvents(this.db).save({
              source: 'youtube',
              accountId: account,
              externalId: m.id,
              type: m.snippet.type,
              actor: m.authorDetails?.channelId
                ? {
                    externalId: m.authorDetails.channelId,
                    displayName: m.authorDetails.displayName ?? m.authorDetails.channelId,
                  }
                : null,
              occurredAtMs: time,
              receivedAtMs: Date.now(),
              payload: {
                ...snippet,
                chatId: chat,
                ...(videoId ? { videoId } : {}),
                text: displayMessage ?? textMessageDetails?.messageText ?? '',
              },
            });
          }
        }
      })
      .immediate();
  }

  private applyModeration(
    account: string,
    snippet: {
      type?: string;
      messageDeletedDetails?: { deletedMessageId?: unknown };
      userBannedDetails?: { bannedUserDetails?: { channelId?: unknown } };
    },
  ) {
    if (snippet.type === 'messageDeletedEvent') {
      const deletedMessageId = snippet.messageDeletedDetails?.deletedMessageId;
      if (typeof deletedMessageId === 'string' && deletedMessageId.trim()) {
        this.db.prepare('DELETE FROM youtube_messages WHERE account_id=? AND id=?').run(account, deletedMessageId);
      }
    }
    if (snippet.type === 'userBannedEvent') {
      const bannedChannelId = snippet.userBannedDetails?.bannedUserDetails?.channelId;
      if (typeof bannedChannelId === 'string' && bannedChannelId.trim()) {
        this.db
          .prepare('DELETE FROM youtube_messages WHERE account_id=? AND author_id=?')
          .run(account, bannedChannelId);
      }
    }
  }

  ensureYoutubeIdentity(account: string, author: any, at: number): void {
    const externalId = author?.channelId;
    if (typeof externalId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(externalId)) return;
    const name =
      typeof author.displayName === 'string' && author.displayName.trim()
        ? author.displayName.trim().slice(0, 200)
        : externalId;
    let identity = this.db
      .prepare('SELECT id,person_id,display_name FROM youtube_identities WHERE account_id=? AND external_id=?')
      .get(account, externalId) as { id: string; person_id: string; display_name: string } | undefined;
    if (!identity) {
      const prior = this.db
        .prepare('SELECT person_id FROM youtube_identities WHERE external_id=? ORDER BY id LIMIT 1')
        .get(externalId) as { person_id: string } | undefined;
      const linked = this.links.resolveAutoLinkPerson('youtube', account, externalId, name);
      const personId = prior?.person_id ?? linked?.personId ?? `youtube:${externalId}`;
      this.db.prepare('INSERT OR IGNORE INTO persons VALUES (?,?,0)').run(personId, name);
      identity = { id: `youtube:${account}:${externalId}`, person_id: personId, display_name: name };
      this.db
        .prepare('INSERT INTO youtube_identities VALUES (?,?,?,?,?,?,?)')
        .run(identity.id, account, externalId, name, matchKey(name), personId, Number(author.isChatOwner === true));
      this.db.prepare('UPDATE persons SET revision=revision+1 WHERE id=?').run(personId);
    } else {
      this.db
        .prepare(
          'UPDATE persons SET display_name=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM person_names n WHERE n.person_id=persons.id) AND (display_name=? OR display_name IN(SELECT name FROM youtube_identity_aliases WHERE identity_id=?))',
        )
        .run(name, identity.person_id, identity.display_name, identity.id);
      this.db
        .prepare('UPDATE youtube_identities SET display_name=?,match_key=?,is_owner=MAX(is_owner,?) WHERE id=?')
        .run(name, matchKey(name), Number(author.isChatOwner === true), identity.id);
    }
    this.db
      .prepare(
        'INSERT INTO youtube_identity_aliases VALUES (?,?,?,?,?) ON CONFLICT(identity_id,name) DO UPDATE SET first_seen_ms=MIN(first_seen_ms,excluded.first_seen_ms),last_seen_ms=MAX(last_seen_ms,excluded.last_seen_ms)',
      )
      .run(identity.id, name, matchKey(name), at, at);
  }

  youtubeData(account: string) {
    const snapshots = this.db
      .prepare('SELECT key,payload_json,updated_at_ms FROM youtube_snapshots WHERE account_id=?')
      .all(account) as { key: string; payload_json: string; updated_at_ms: number }[];
    const messages = this.db
      .prepare(
        'SELECT id,payload_json FROM youtube_messages WHERE account_id=? ORDER BY published_at_ms DESC,id DESC LIMIT 200',
      )
      .all(account) as { id: string; payload_json: string }[];
    const subscriberCountAt =
      (
        this.db
          .prepare(
            "SELECT observed_at_ms AS at FROM subscriber_counts WHERE source='youtube' AND account_id=? ORDER BY observed_at_ms DESC LIMIT 1",
          )
          .get(account) as { at: number } | undefined
      )?.at ?? null;
    return {
      subscriberCountAt,
      snapshots: Object.fromEntries(
        snapshots.map((r) => [r.key, { data: JSON.parse(r.payload_json), updatedAt: r.updated_at_ms }]),
      ),
      messages: messages.map((r) => ({ ...JSON.parse(r.payload_json), id: r.id })),
    };
  }
}
