import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp, candidateKey, matchKey } from './domain.js';
import type { PresencePoll } from './presence.js';
import type { IdentityLinks } from './identity-links.js';

export class StreamObservations {
  constructor(
    private readonly db: Database.Database,
    private readonly links: Pick<
      IdentityLinks,
      'resolveAutoLinkPerson' | 'sharedLinkPerson' | 'rememberAlias' | 'reconcileNicknameLinks'
    >,
  ) {}

  streamSample(
    sessionId: string,
    at: number,
    categoryId: string,
    categoryName: string,
    title: string,
    twitchViewers: number | null,
  ): void {
    assertTimestamp(at);
    if (
      [categoryId, categoryName, title].some((s) => s.length > 1000) ||
      (twitchViewers !== null && (!Number.isSafeInteger(twitchViewers) || twitchViewers < 0))
    )
      throw new Error('INVALID_STREAM_SAMPLE');
    this.db
      .prepare(
        'INSERT INTO stream_samples VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(session_id,observed_at_ms) DO UPDATE SET category_id=excluded.category_id,category_name=excluded.category_name,title=excluded.title,twitch_viewers=excluded.twitch_viewers',
      )
      .run(sessionId, at, categoryId, categoryName, title, twitchViewers);
  }

  youtubeViewers(at: number, viewers: number | null, sessionId?: string | null): void {
    assertTimestamp(at);
    if (viewers !== null && (!Number.isSafeInteger(viewers) || viewers < 0)) throw new Error('INVALID_VIEWER_COUNT');
    if (sessionId === null) return; // Unknown start time: preserve raw details without attributing another stream.
    if (sessionId !== undefined) {
      const session = this.db
        .prepare(
          "SELECT id FROM sessions WHERE id=? AND ended_at_ms IS NULL AND EXISTS(SELECT 1 FROM platform_streams WHERE session_id=sessions.id AND platform='youtube' AND ended_at_ms IS NULL)",
        )
        .get(sessionId);
      if (!session) throw new Error('INVALID_YOUTUBE_SESSION');
      this.db
        .prepare(
          "INSERT INTO stream_samples(session_id,observed_at_ms,category_id,category_name,title,twitch_viewers,youtube_viewers) VALUES (?,?,'','','',NULL,?) ON CONFLICT(session_id,observed_at_ms) DO UPDATE SET youtube_viewers=excluded.youtube_viewers",
        )
        .run(sessionId, at, viewers);
      return;
    }
    // Join only the latest contemporaneous Twitch sample; never borrow an old category.
    this.db
      .prepare(
        'INSERT INTO stream_samples SELECT x.session_id,?,x.category_id,x.category_name,x.title,NULL,? FROM stream_samples x JOIN sessions s ON s.id=x.session_id WHERE s.ended_at_ms IS NULL AND x.twitch_viewers IS NOT NULL AND x.observed_at_ms<=? AND x.observed_at_ms>=? ORDER BY x.observed_at_ms DESC LIMIT 1 ON CONFLICT(session_id,observed_at_ms) DO UPDATE SET youtube_viewers=excluded.youtube_viewers',
      )
      .run(at, viewers, at, at - 180000);
  }

  recordPoll(sessionId: string, accountId: string, poll: PresencePoll): void {
    assertTimestamp(poll.startedAtMs);
    assertTimestamp(poll.completedAtMs);
    if (poll.completedAtMs < poll.startedAtMs) throw new Error('INVALID_POLL_WINDOW');
    this.db
      .transaction(() => {
        const id = randomUUID();
        this.db
          .prepare('INSERT INTO presence_polls VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, sessionId, accountId, poll.startedAtMs, poll.completedAtMs, poll.status);
        const lookup = this.db.prepare(
          "SELECT id FROM identities WHERE source='twitch' AND account_id=? AND external_id=?",
        );
        const insertPerson = this.db.prepare('INSERT INTO persons VALUES (?, ?, 1)');
        const insertIdentity = this.db.prepare(
          "INSERT INTO identities(id, source, account_id, external_id, display_name, candidate_key, person_id, match_key) VALUES (?, 'twitch', ?, ?, ?, ?, ?, ?)",
        );
        const insertMember = this.db.prepare('INSERT INTO presence_members VALUES (?, ?)');
        for (const userId of new Set(poll.userIds)) {
          let identity = lookup.get(accountId, userId) as { id: string } | undefined;
          if (!identity) {
            const name = poll.userNames?.[userId] || userId;
            const linked = poll.userNames?.[userId]
              ? this.links.resolveAutoLinkPerson('twitch', accountId, userId, name)
              : this.links.sharedLinkPerson('twitch', userId, '');
            const personId = linked?.personId ?? randomUUID();
            identity = { id: randomUUID() };
            if (!linked) insertPerson.run(personId, name);
            else this.db.prepare('UPDATE persons SET revision=revision+1 WHERE id=?').run(personId);
            insertIdentity.run(identity.id, accountId, userId, name, candidateKey(name), personId, matchKey(name));
          }
          insertMember.run(id, identity.id);
        }
        if (poll.userNames)
          this.updateChatterNames(
            accountId,
            Object.entries(poll.userNames).map(([user_id, user_name]) => ({ user_id, user_name })),
            poll.completedAtMs,
          );
      })
      .immediate();
  }

  updateChatterNames(accountId: string, users: { user_id: string; user_name: string }[], atMs: number): void {
    this.db
      .transaction(() => {
        for (const user of users) {
          const identity = this.db
            .prepare(
              "SELECT id, person_id, display_name FROM identities WHERE source='twitch' AND account_id=? AND external_id=?",
            )
            .get(accountId, user.user_id) as { id: string; person_id: string; display_name: string } | undefined;
          if (!identity) continue;
          this.db
            .prepare('UPDATE identities SET display_name=?, candidate_key=?, match_key=? WHERE id=?')
            .run(user.user_name, candidateKey(user.user_name), matchKey(user.user_name), identity.id);
          this.db
            .prepare(
              'UPDATE persons SET display_name=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM person_names n WHERE n.person_id=persons.id) AND display_name=?',
            )
            .run(user.user_name, identity.person_id, identity.display_name);
          this.links.rememberAlias(identity.id, user.user_name, atMs);
          this.links.reconcileNicknameLinks(matchKey(user.user_name));
        }
      })
      .immediate();
  }
}
