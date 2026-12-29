import type Database from 'better-sqlite3';
import type { AudienceQueries } from './audience-queries.js';
import type { PersonBots } from './person-bots.js';
import type { SessionGroups } from './session-groups.js';
import { CurrentChatQueries } from './current-chat.js';
import { SupplementaryChat } from './supplementary-chat.js';
import { RecentEvents, type RecentFilter } from './recent-events.js';
import { randomUUID } from 'node:crypto';

export class AudienceDirectory {
  private readonly currentChatQueries: CurrentChatQueries;
  private readonly supplementary: SupplementaryChat;
  constructor(
    private readonly db: Database.Database,
    reads: Database.Database,
    private readonly groups: Pick<SessionGroups, 'root'>,
    private readonly queries: Pick<
      AudienceQueries,
      'botJson' | 'notBotClause' | 'personsPage' | 'person' | 'events' | 'personStats' | 'personsTop'
    >,
    private readonly bots: Pick<PersonBots, 'decorate'>,
    private readonly changeStamp: () => number,
  ) {
    this.currentChatQueries = new CurrentChatQueries(reads, queries);
    this.supplementary = new SupplementaryChat(db);
  }

  currentChat(sessionId: string, excluded: readonly string[] | false = [], includeExcluded = false, now = Date.now()) {
    const id = this.groups.root(sessionId);
    const result = this.currentChatQueries.read(id, excluded, includeExcluded, now, this.changeStamp());
    const people = result.people.map((p) => ({ ...p, accounts: p.accounts?.map((a) => ({ ...a, secondary: false })) }));
    if (result.live)
      for (const row of this.supplementary.participants(
        id,
        this.queries.botJson(excluded),
        now,
        true,
        includeExcluded,
      )) {
        const account = { source: 'youtube' as const, name: row.accountName, secondary: true },
          existing = people.find((p) => p.personId === row.id);
        if (existing) {
          existing.messages += row.messages;
          existing.lastMessageAt = Math.max(existing.lastMessageAt ?? 0, row.lastMessageAt);
          existing.accounts?.push(account);
        } else
          people.push({
            key: `youtube:${row.accountId}:${row.id}`,
            personId: row.id,
            name: row.name,
            accountName: row.accountName,
            source: 'youtube',
            minutes: null,
            messages: row.messages,
            lastMessageAt: row.lastMessageAt,
            accounts: [account],
          });
      }
    return {
      ...result,
      people: this.supplementary.decorate(
        this.bots.decorate(people, (p) => p.personId),
        (p) => p.personId,
      ),
    };
  }

  supplementaryParticipants(session: string, excluded: readonly string[] | false = [], now = Date.now()) {
    return this.bots.decorate(
      this.supplementary.participants(this.groups.root(session), this.queries.botJson(excluded), now),
      (p) => p.id,
    );
  }

  personsPage(
    search = '',
    excludedBotLogins: readonly string[] | false = [],
    fromMs = 0,
    offset = 0,
    limit = 50,
    botFilter = 'humans',
    by = 'default',
    currency = 'RUB',
  ) {
    const page = this.queries.personsPage(search, excludedBotLogins, fromMs, offset, limit, botFilter, by, currency);
    return {
      ...page,
      items: this.supplementary.decorate(
        this.bots.decorate(page.items, (p) => String(p.id), excludedBotLogins === false ? [] : excludedBotLogins),
        (p) => String(p.id),
      ),
    };
  }

  person(id: string, includeEvents = true) {
    const person = this.queries.person(id, includeEvents);
    return {
      ...person,
      ...this.supplementary.decorate(
        this.bots.decorate([person], (p) => String(p.id), [], false),
        (p) => String(p.id),
      )[0],
    };
  }

  createPerson(name: string): Record<string, unknown> {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new Error('INVALID_NAME');
    return this.db
      .transaction(() => {
        const id = randomUUID();
        this.db.prepare('INSERT INTO persons(id,display_name) VALUES (?,?)').run(id, name.trim());
        // An explicit card remains visible before its first identity/event arrives.
        // Null keeps the normal automatic core criteria; no viewing fact is invented.
        this.db.prepare('INSERT INTO person_preferences(person_id,manual_core) VALUES (?,NULL)').run(id);
        return this.person(id);
      })
      .immediate();
  }

  events(sessionId?: string, personId?: string, fromMs?: number, toMs?: number, type?: string, source?: string) {
    return this.bots.decorate(
      this.queries.events(sessionId ? this.groups.root(sessionId) : undefined, personId, fromMs, toMs, type, source),
      (p) => p.person_id as string | null,
    );
  }

  recentEvents(offset = 0, limit = 100, filter: RecentFilter = {}) {
    return this.bots.decorate(
      new RecentEvents(this.db).list(offset, limit, Date.now(), {
        ...filter,
        ...(filter.session ? { session: this.groups.root(filter.session) } : {}),
      }),
      (p) => p.person_id,
    );
  }

  personStats(
    personId: string,
    sessionId?: string,
    excludedBotLogins: readonly string[] | false = [],
    chatWindowMinutes = 5,
    fromMs = 0,
  ) {
    return this.queries.personStats(
      personId,
      sessionId ? this.groups.root(sessionId) : undefined,
      excludedBotLogins,
      chatWindowMinutes,
      fromMs,
    );
  }

  personsTop(
    sortBy: 'messages' | 'donations' | 'observed_minutes' = 'messages',
    sessionId?: string,
    excludedBotLogins: readonly string[] | false = [],
    limit = 50,
    fromMs = 0,
    toMs?: number,
    currency = 'RUB',
  ) {
    return this.bots.decorate(
      this.queries.personsTop(
        sortBy,
        sessionId ? this.groups.root(sessionId) : undefined,
        excludedBotLogins,
        limit,
        fromMs,
        toMs,
        currency,
      ),
      (p) => String(p.id),
    );
  }
}
