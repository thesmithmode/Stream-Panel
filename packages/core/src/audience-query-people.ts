import type Database from 'better-sqlite3';
import { candidateKey } from './domain.js';
import { ObservedMinuteQueries } from './observed-minute-queries.js';
import { AudienceBotExclusions } from './audience-query-bots.js';

export class AudiencePersonSearch {
  constructor(
    private readonly db: Database.Database,
    private readonly observed: ObservedMinuteQueries,
    private readonly bots: AudienceBotExclusions,
  ) {}

  personOptions(
    search = '',
    offset = 0,
    limit = 50,
    includeBots = false,
    selected = '',
    excludedBotLogins: readonly string[] | false = [],
    exclude = '',
  ) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      search.length > 256
    )
      throw Error('INVALID_PERSON_PAGE');
    this.db.function('sp_options_lower', { deterministic: true }, (v: unknown) => String(v ?? '').toLowerCase());
    const bots = this.bots.botJson(excludedBotLogins),
      term = candidateKey(search);
    const query = `WITH options AS (SELECT p.id,p.display_name,
      (SELECT group_concat(DISTINCT source) FROM (SELECT source FROM identities WHERE person_id=p.id UNION SELECT 'youtube' source FROM youtube_identities WHERE person_id=p.id)) sources,
      CASE WHEN EXISTS(SELECT 1 FROM human_people h WHERE h.person_id=p.id) OR EXISTS(SELECT 1 FROM manual_neutral_people n WHERE n.person_id=p.id) THEN 0 WHEN EXISTS(SELECT 1 FROM identities i WHERE i.person_id=p.id AND EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))) OR EXISTS(SELECT 1 FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id WHERE y.person_id=p.id AND (y.is_owner=1 OR y.external_id=y.account_id OR EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||y.person_id OR ((value=y.match_key OR value='person:'||y.person_id) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) OR (a.match_key IN(SELECT value FROM json_each(?)) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))) THEN 1 ELSE 0 END is_bot
      FROM persons p WHERE p.id NOT IN(SELECT person_id FROM service_people) AND NOT EXISTS(SELECT 1 FROM person_merges m WHERE m.source_person_id=p.id AND m.undone_at_ms IS NULL)) SELECT * FROM options WHERE (?=1 OR is_bot=0) AND id<>?`;
    const filter = ` AND (?='' OR instr(sp_options_lower(display_name),sp_options_lower(?))>0 OR EXISTS(SELECT 1 FROM identities i LEFT JOIN identity_aliases a ON a.identity_id=i.id WHERE i.person_id=options.id AND (instr(i.match_key,?)>0 OR instr(a.candidate_key,?)>0)) OR EXISTS(SELECT 1 FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id WHERE y.person_id=options.id AND (instr(y.match_key,?)>0 OR instr(a.match_key,?)>0)))`;
    const args = [bots, bots, bots, Number(includeBots), exclude, search, search, term, term, term, term];
    const items = this.db
      .prepare(query + filter + ' ORDER BY display_name,id LIMIT ? OFFSET ?')
      .all(...args, limit, offset) as { id: string; display_name: string; sources: string | null; is_bot: number }[];
    const total = (this.db.prepare('SELECT count(*) n FROM (' + query + filter + ')').get(...args) as { n: number }).n;
    const selectedItem = selected
      ? (this.db.prepare(query + ' AND id=?').get(bots, bots, bots, Number(includeBots), exclude, selected) as
          (typeof items)[number] | undefined)
      : undefined;
    return { items, total, offset, limit, selectedItem: selectedItem ?? null };
  }

  persons(search = '', excludedBotLogins: readonly string[] | false = [], fromMs = 0): Record<string, unknown>[] {
    return this.personRows(search, excludedBotLogins, fromMs, 0, 500, 'all').map(({ _total, ...person }) => person);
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
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof search !== 'string' ||
      search.length > 256
    )
      throw new Error('INVALID_PERSON_PAGE');
    if (!['default', 'messages', 'donations', 'observed_minutes'].includes(by)) throw new Error('INVALID_SORT');
    if (!/^[A-Z]{3,8}$/.test(currency)) throw new Error('INVALID_CURRENCY');
    const page = (start: number, size: number) =>
      this.personRows(search, excludedBotLogins, fromMs, start, size, botFilter, by);
    if (by === 'observed_minutes') {
      // Overlapping polls have to be unioned before sorting. Only load people with confirmed polls.
      const candidates = page(0, -1);
      const observations = this.observed.batchObserved(
        candidates.map((row) => String(row.id)),
        undefined,
        fromMs,
      );
      const ranked = candidates
        .map(({ _total, ...row }) => ({
          ...row,
          observedMinutes: [...(observations.get(String(row.id))?.values() ?? [])].reduce(
            (sum, obs) => sum + obs.minutes,
            0,
          ),
        }))
        .filter((row) => row.observedMinutes > 0)
        .sort((a, b) => b.observedMinutes - a.observedMinutes);
      return {
        items: ranked.slice(offset, offset + limit) as Record<string, unknown>[],
        total: ranked.length,
        offset,
        limit,
      };
    }
    const rows = page(offset, limit);
    const total = Number(rows[0]?._total ?? (offset ? page(0, 1)[0]?._total : 0) ?? 0);
    const items = rows.map(({ _total, amount, ...person }): Record<string, unknown> => {
      if (by === 'messages') return { ...person, messageCount: person.event_count };
      if (by === 'donations')
        return { ...person, donationCount: person.event_count, donationTotals: amount === null ? {} : { RUB: amount } };
      return person;
    });
    return { items, total, offset, limit };
  }

  private activityQuery(by: string, fromMs: number) {
    if (by === 'messages')
      return `SELECT person_id,sum(n) event_count FROM (
      SELECT i.person_id,count(*) n FROM events e JOIN identities i ON i.id=e.identity_id
      WHERE e.type='chat.message' AND coalesce(e.occurred_at_ms,e.received_at_ms)>=${fromMs}
        AND (json_extract(e.payload_json,'$.originChannelId') IS NULL OR json_extract(e.payload_json,'$.originChannelId')=e.account_id) GROUP BY i.person_id
      UNION ALL SELECT y.person_id,count(*) n FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id
      WHERE m.published_at_ms>=${fromMs} AND json_extract(m.payload_json,'$.snippet.type') IN('textMessageEvent','superChatEvent','superStickerEvent') GROUP BY y.person_id
    ) GROUP BY person_id`;
    if (by === 'donations')
      return `SELECT i.person_id,count(*) event_count,
      CASE WHEN count(e.rub_amount_minor)>0 THEN sum_donation_minor(e.rub_amount_minor) END amount
      FROM valued_events e JOIN identities i ON i.id=e.identity_id
      WHERE e.type='donation' AND ${fromMs === 0 ? '1' : `e.occurred_at_ms>=${fromMs}`}
        AND json_extract(e.payload_json,'$.currency') IS NOT NULL AND json_extract(e.payload_json,'$.amountMinor') IS NOT NULL GROUP BY i.person_id`;
    if (by === 'observed_minutes')
      return `SELECT DISTINCT i.person_id,0 event_count FROM identities i JOIN presence_identity_keys k ON k.identity_id=i.id
      WHERE k.key IN (SELECT m.identity_key FROM presence_polls p JOIN presence_poll_keys pk ON pk.poll_id=p.id
        JOIN presence_members_compact m ON m.poll_key=pk.key WHERE p.status='complete' AND p.completed_at_ms>=${fromMs})`;
    return `SELECT i.person_id,sum(counts.n) AS event_count FROM identities i JOIN (
      SELECT identity_id,count(*) AS n FROM events INDEXED BY events_identity_activity WHERE type!='donation' AND coalesce(occurred_at_ms,received_at_ms)>=${fromMs} GROUP BY identity_id
      UNION ALL SELECT identity_id,count(*) AS n FROM effective_events WHERE type='donation' AND coalesce(occurred_at_ms,received_at_ms)>=${fromMs} GROUP BY identity_id
    ) counts ON counts.identity_id=i.id GROUP BY i.person_id`;
  }

  private personRows(
    search: string,
    excludedBotLogins: readonly string[] | false,
    fromMs: number,
    offset: number,
    limit: number,
    botFilter: string,
    by = 'default',
  ): Record<string, unknown>[] {
    if (!['all', 'bots', 'humans'].includes(botFilter)) throw Error('INVALID_BOT_FILTER');
    if (!Number.isSafeInteger(fromMs) || fromMs < 0) throw new Error('INVALID_PERIOD');
    const excluded = this.bots.analyticsExclusions(excludedBotLogins);
    const botJson = JSON.stringify([...excluded]);
    this.db.function('sp_people_lower', { deterministic: true }, (value: unknown) => candidateKey(String(value ?? '')));
    const term = candidateKey(search);
    const events =
      by === 'default'
        ? `coalesce(ec.event_count, 0) + (SELECT count(*) FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id WHERE y.person_id=p.id AND m.published_at_ms>=${fromMs}) AS event_count`
        : by === 'donations'
          ? 'ec.event_count, ec.amount'
          : 'ec.event_count';
    // The aggregate returns nonnegative decimal strings, including values larger than a safe integer.
    const order = by === 'donations' ? 'length(amount) DESC, amount DESC' : 'event_count DESC';
    return this.db
      .prepare(
        `WITH people AS (SELECT p.id, p.display_name, p.revision,
          ${events},
          (SELECT group_concat(DISTINCT source) FROM (SELECT source FROM identities WHERE person_id=p.id UNION ALL SELECT 'youtube' AS source FROM youtube_identities WHERE person_id=p.id)) AS sources,
          CASE WHEN EXISTS(SELECT 1 FROM human_people h WHERE h.person_id=p.id) OR EXISTS(SELECT 1 FROM manual_neutral_people n WHERE n.person_id=p.id) THEN 0 WHEN EXISTS(
            SELECT 1 FROM identities ib
            WHERE ib.person_id=p.id AND EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||ib.person_id OR ((value=ib.match_key OR value='person:'||ib.person_id) AND ib.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))
          ) OR EXISTS(SELECT 1 FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id WHERE y.person_id=p.id AND (y.is_owner=1 OR y.external_id=y.account_id OR EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||y.person_id OR ((value=y.match_key OR value='person:'||y.person_id) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) OR (a.match_key IN(SELECT value FROM json_each(?)) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))) THEN 1 ELSE 0 END AS is_bot
        FROM persons p
        ${by === 'default' ? 'LEFT JOIN' : 'JOIN'} (${this.activityQuery(by, fromMs)}) ec ON ec.person_id = p.id
        WHERE p.id NOT IN(SELECT person_id FROM service_people) AND (EXISTS(SELECT 1 FROM identities i WHERE i.person_id=p.id) OR EXISTS(SELECT 1 FROM youtube_identities y WHERE y.person_id=p.id) OR (NOT EXISTS(SELECT 1 FROM person_merges m WHERE m.source_person_id=p.id AND m.undone_at_ms IS NULL) AND (EXISTS(SELECT 1 FROM person_notes n WHERE n.person_id=p.id) OR EXISTS(SELECT 1 FROM person_tags t WHERE t.person_id=p.id) OR EXISTS(SELECT 1 FROM person_preferences pref WHERE pref.person_id=p.id))))
          AND (
            ? = '' OR instr(sp_people_lower(p.display_name), ?) > 0
            OR EXISTS(
              SELECT 1 FROM identities i
              LEFT JOIN identity_aliases a ON a.identity_id=i.id
              WHERE i.person_id=p.id AND (instr(i.candidate_key, ?) > 0 OR instr(sp_people_lower(i.display_name), ?) > 0 OR instr(a.candidate_key, ?) > 0 OR instr(sp_people_lower(a.name), ?) > 0)
            ) OR EXISTS(SELECT 1 FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id WHERE y.person_id=p.id AND (instr(y.match_key,?)>0 OR instr(sp_people_lower(y.display_name),?)>0 OR instr(a.match_key,?)>0 OR instr(sp_people_lower(a.name),?)>0))
          )
          ${by !== 'default' || !fromMs ? '' : `AND (coalesce(ec.event_count,0)>0 OR EXISTS(SELECT 1 FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id WHERE y.person_id=p.id AND m.published_at_ms>=${fromMs}) OR EXISTS(SELECT 1 FROM presence_members m JOIN presence_polls poll ON poll.id=m.poll_id JOIN identities i ON i.id=m.identity_id WHERE i.person_id=p.id AND poll.status='complete' AND poll.completed_at_ms>=${fromMs}))`}
        ) SELECT *, count(*) OVER() AS _total FROM people WHERE (?='all' OR is_bot=CASE WHEN ?='bots' THEN 1 ELSE 0 END)
        ORDER BY ${order}, display_name, id LIMIT ? OFFSET ?`,
      )
      .all(botJson, botJson, botJson, ...Array(10).fill(term), botFilter, botFilter, limit, offset) as Record<
      string,
      unknown
    >[];
  }
}
