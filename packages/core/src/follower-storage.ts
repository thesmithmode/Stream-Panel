import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp, candidateKey, matchKey } from './domain.js';
import type { IdentityLinks } from './identity-links.js';
import type { YoutubeStorage } from './youtube-storage.js';
import type { ProviderStorage } from './provider-storage.js';
import { SubscriberHistory } from './subscriber-history.js';
import type { Follower } from './following.js';

export class FollowerStorage {
  constructor(
    private readonly db: Database.Database,
    private readonly providers: Pick<ProviderStorage, 'saveFollowers'>,
    private readonly links: Pick<IdentityLinks, 'resolveAutoLinkPerson' | 'rememberAlias'>,
    private readonly youtube: Pick<YoutubeStorage, 'ensureYoutubeIdentity'>,
  ) {}

  providerSnapshot(
    source: string,
    account: string,
    key: string,
    payload: unknown,
    at: number,
    sessionId: string | null = null,
  ): void {
    assertTimestamp(at);
    if (!['twitch', 'youtube', 'donationalerts'].includes(source) || !account || !key)
      throw new Error('INVALID_PROVIDER_SNAPSHOT');
    if (key !== 'followers') return;
    const data = payload as { followers: Follower[]; complete: boolean; total: number | null };
    this.providers.saveFollowers(source, account, data, at, sessionId);
  }

  followingSnapshot(
    source: 'twitch' | 'youtube',
    account: string,
    followers: Follower[],
    complete: boolean,
    at: number,
    total: number | null = null,
  ): void {
    if (
      !['twitch', 'youtube'].includes(source) ||
      !account ||
      typeof complete !== 'boolean' ||
      followers.length > 25000 ||
      (total !== null && (!Number.isSafeInteger(total) || total < 0))
    )
      throw new Error('INVALID_FOLLOWERS');
    for (const follower of followers) {
      if (!follower.id || typeof follower.name !== 'string') throw new Error('INVALID_FOLLOWERS');
      if (follower.followedAtMs !== null) assertTimestamp(follower.followedAtMs);
    }
    this.db
      .transaction(() => {
        this.providerSnapshot(
          source,
          account,
          'followers',
          { followers: [...new Map(followers.map((f) => [f.id, f])).values()], complete, total },
          at,
        );
        if (source === 'twitch' && total !== null) new SubscriberHistory(this.db).count(source, account, total, at);
      })
      .immediate();
  }

  followerPerson(source: string, account: string, externalId: string): { personId: string } {
    if (!['twitch', 'youtube'].includes(source) || !account || !externalId) throw Error('INVALID_FOLLOWER');
    return this.db
      .transaction(() => {
        const table = source === 'youtube' ? 'youtube_identities' : 'identities';
        const existing = this.db
          .prepare(
            `SELECT person_id AS personId FROM ${table} WHERE account_id=? AND external_id=?${source === 'twitch' ? " AND source='twitch'" : ''}`,
          )
          .get(account, externalId) as { personId: string } | undefined;
        if (existing) return existing;
        // Resolve only identities evidenced in this profile's stored follower history.
        const follower = this.db
          .prepare(
            `SELECT json_extract(f.value,'$.name') AS name,p.observed_at_ms AS at FROM provider_snapshots p,json_each(p.payload_json,'$.followers') f WHERE p.source=? AND p.account_id=? AND p.key='followers' AND json_extract(f.value,'$.id')=? ORDER BY p.observed_at_ms DESC LIMIT 1`,
          )
          .get(source, account, externalId) as { name: string; at: number } | undefined;
        if (!follower) throw Error('FOLLOWER_NOT_FOUND');
        if (source === 'youtube') {
          this.youtube.ensureYoutubeIdentity(
            account,
            { channelId: externalId, displayName: follower.name },
            follower.at,
          );
        } else {
          const linked = this.links.resolveAutoLinkPerson('twitch', account, externalId, follower.name),
            personId = linked?.personId ?? randomUUID(),
            identityId = randomUUID();
          if (!linked) this.db.prepare('INSERT INTO persons VALUES (?,?,1)').run(personId, follower.name);
          else this.db.prepare('UPDATE persons SET revision=revision+1 WHERE id=?').run(personId);
          this.db
            .prepare(
              "INSERT INTO identities(id,source,account_id,external_id,display_name,candidate_key,person_id,match_key) VALUES (?,'twitch',?,?,?,?,?,?)",
            )
            .run(
              identityId,
              account,
              externalId,
              follower.name,
              candidateKey(follower.name),
              personId,
              matchKey(follower.name),
            );
          this.links.rememberAlias(identityId, follower.name, follower.at);
        }
        const result = this.db
          .prepare(
            `SELECT person_id AS personId FROM ${table} WHERE account_id=? AND external_id=?${source === 'twitch' ? " AND source='twitch'" : ''}`,
          )
          .get(account, externalId) as { personId: string } | undefined;
        if (!result) throw Error('INVALID_FOLLOWER');
        return result;
      })
      .immediate();
  }
}
