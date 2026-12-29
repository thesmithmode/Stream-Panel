import type { StreamSessions } from './stream-sessions.js';
import type { AudienceQueries } from './audience-queries.js';
import { parseDonationTime } from './donation-time.js';
import { donationValuation } from './donation-fx.js';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { assertTimestamp, moneyToMinor, eventKey } from './domain.js';
export interface DonationInput {
  personId: string;
  amount: string;
  currency: string;
  occurredAtMs: number | null;
  message: string;
  sourceName: string;
}
type Raw = {
  id: string;
  source: string;
  account_id: string;
  external_id: string;
  identity_id: string | null;
  occurred_at_ms: number | null;
  source_time: string | null;
  received_at_ms: number;
  stream_ids: string;
  payload_json: string;
  original_payload: string;
  revision: number;
  deleted: number;
  person_id: string | null;
  display_name: string | null;
};
export class DonationLedger {
  constructor(private db: Database.Database) {}
  ensureAnonymous(account: string): void {
    if (this.db.prepare('SELECT 1 FROM anonymous_donors WHERE account_id=?').get(account)) return;
    const person = `anonymous:person:${account}`,
      identity = `anonymous:identity:${account}`;
    this.db.prepare("INSERT OR IGNORE INTO persons VALUES (?,'Аноним',1)").run(person);
    this.db
      .prepare("INSERT OR IGNORE INTO identities VALUES (?,'donationalerts',?,'anonymous:donor','Аноним','',?,?)")
      .run(identity, account, person, `anonymous:${account}`);
    this.db.prepare('INSERT INTO anonymous_donors VALUES (?,?)').run(account, identity);
  }
  private selection = `SELECT e.id,e.source,e.account_id,e.external_id,e.source_time,e.received_at_ms,
    (SELECT json_group_array(es.session_id) FROM event_sessions es WHERE es.event_id=e.id) AS stream_ids,coalesce(c.identity_id,e.identity_id,a.identity_id) AS identity_id,
    CASE WHEN c.event_id IS NULL THEN e.occurred_at_ms ELSE c.occurred_at_ms END AS occurred_at_ms,
    coalesce(c.payload_json,e.payload_json) AS payload_json,e.payload_json AS original_payload,
    coalesce(c.revision,0) AS revision,coalesce(c.deleted,0) AS deleted,i.person_id,p.display_name
    FROM events e LEFT JOIN donation_corrections c ON c.event_id=e.id LEFT JOIN anonymous_donors a ON a.account_id=e.account_id AND e.source='donationalerts' AND e.type='donation'
    LEFT JOIN identities i ON i.id=coalesce(c.identity_id,e.identity_id,a.identity_id) LEFT JOIN persons p ON p.id=i.person_id
    WHERE e.type='donation'`;
  private raw(id: string): Raw {
    const row = this.db.prepare(this.selection + ' AND e.id=?').get(id) as Raw | undefined;
    if (!row) throw new Error('DONATION_NOT_FOUND');
    return row;
  }
  donation(id: string) {
    return this.present(this.raw(id));
  }
  private present(row: Raw) {
    const payload = JSON.parse(row.payload_json),
      original = JSON.parse(row.original_payload);
    return {
      ...donationValuation(this.db, payload, row.occurred_at_ms),
      id: row.id,
      sourceTime: row.source_time,
      receivedAtMs: row.received_at_ms,
      sessionIds: JSON.parse(row.stream_ids),
      personId: row.person_id,
      personName: row.display_name,
      amountMinor: String(payload.amountMinor ?? ''),
      currency: String(payload.currency ?? ''),
      occurredAtMs: row.occurred_at_ms,
      message: String(payload.text ?? ''),
      sourceName: String(payload.sourceName ?? (row.account_id === 'manual' ? 'Manual' : 'DonationAlerts')),
      originalActorName: String(original.actorName ?? ''),
      provider: row.source,
      providerAccount: row.account_id,
      providerId: row.external_id,
      revision: row.revision,
      deleted: row.deleted === 1,
    };
  }
  list(personId?: string, offset = 0, limit = 50, includeDeleted = false, sessionId?: string) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof includeDeleted !== 'boolean'
    )
      throw new Error('INVALID_DONATION_PAGE');
    const scope = ` AND (? IS NULL OR i.person_id=?) AND (?=1 OR coalesce(c.deleted,0)=0) AND (? IS NULL OR EXISTS(SELECT 1 FROM event_sessions es WHERE es.event_id=e.id AND es.session_id=?))`;
    const args = [
      personId ?? null,
      personId ?? null,
      Number(includeDeleted),
      sessionId ?? null,
      sessionId ?? null,
    ] as const;
    const rows = this.db
      .prepare(
        this.selection +
          scope +
          ` ORDER BY CASE WHEN c.event_id IS NULL THEN e.occurred_at_ms ELSE c.occurred_at_ms END DESC,e.source_time DESC,e.received_at_ms DESC,e.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Raw[];
    const total = (
      this.db.prepare('SELECT count(*) AS n FROM (' + this.selection + scope + ')').get(...args) as { n: number }
    ).n;
    return { items: rows.map((row) => this.present(row)), total, offset, limit };
  }
  private validate(input: DonationInput, manual = false): string {
    if (
      typeof input.personId !== 'string' ||
      typeof input.amount !== 'string' ||
      input.amount.length > 50 ||
      typeof input.currency !== 'string' ||
      typeof input.message !== 'string' ||
      input.message.length > 10000 ||
      typeof input.sourceName !== 'string' ||
      !input.sourceName.trim() ||
      input.sourceName.length > 200
    )
      throw new Error('INVALID_DONATION');
    if (input.occurredAtMs !== null) assertTimestamp(input.occurredAtMs);
    else if (manual) throw new Error('INVALID_DONATION_TIME');
    if (!this.db.prepare('SELECT 1 FROM persons WHERE id=?').get(input.personId)) throw new Error('PERSON_NOT_FOUND');
    return moneyToMinor(input.amount, input.currency);
  }
  private identity(personId: string, eventId: string, kind: 'manual' | 'correction', at: number): string {
    const person = this.db.prepare('SELECT display_name FROM persons WHERE id=?').get(personId) as {
      display_name: string;
    };
    const account = `${kind}:${eventId}`;
    const existing = this.db
      .prepare(
        "SELECT id,person_id FROM identities WHERE source='donationalerts' AND account_id=? AND external_id='donation'",
      )
      .get(account) as { id: string; person_id: string } | undefined;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      this.db
        .prepare('UPDATE identities SET person_id=?,display_name=?,match_key=? WHERE id=?')
        .run(personId, person.display_name, `manual:${personId}`, id);
      if (existing.person_id !== personId)
        this.db.prepare('UPDATE persons SET revision=revision+1 WHERE id IN(?,?)').run(existing.person_id, personId);
    } else {
      this.db
        .prepare("INSERT INTO identities VALUES (?,'donationalerts',?,'donation',?,'',?,?)")
        .run(id, account, person.display_name, personId, `manual:${personId}`);
      this.db.prepare('UPDATE persons SET revision=revision+1 WHERE id=?').run(personId);
    }
    if (kind === 'manual')
      this.db
        .prepare('INSERT INTO membership_operations VALUES (?,?,?,?,?)')
        .run(
          randomUUID(),
          'manual_donation',
          JSON.stringify(existing ? [{ id, personId: existing.person_id }] : []),
          JSON.stringify([{ id, personId }]),
          at,
        );
    return id;
  }
  private assign(id: string, time: number | null): void {
    this.db.prepare('DELETE FROM event_sessions WHERE event_id=?').run(id);
    if (time === null) return;
    const sessions = this.db
      .prepare(
        `SELECT DISTINCT s.id FROM sessions s JOIN platform_streams p ON p.session_id=s.id
   WHERE s.kind='platform' AND p.started_at_ms<=? AND (p.ended_at_ms IS NULL OR p.ended_at_ms>?) AND (s.ended_at_ms IS NULL OR s.ended_at_ms>?) LIMIT 2`,
      )
      .all(time, time, time) as { id: string }[];
    if (sessions.length === 1) this.db.prepare('INSERT INTO event_sessions VALUES (?,?)').run(id, sessions[0]!.id);
  }
  private audit(id: string, revision: number, kind: string, before: unknown, after: unknown, at: number): void {
    this.db
      .prepare('INSERT INTO donation_audit VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(), id, revision, kind, JSON.stringify(before), JSON.stringify(after), at);
  }
  create(input: DonationInput, at: number) {
    assertTimestamp(at);
    const amount = this.validate(input, true);
    return this.db
      .transaction(() => {
        const externalId = randomUUID(),
          key = eventKey({ source: 'donationalerts', accountId: 'manual', type: 'donation', externalId });
        const identity = this.identity(input.personId, key, 'manual', at);
        const person = this.db.prepare('SELECT display_name FROM persons WHERE id=?').get(input.personId) as {
          display_name: string;
        };
        const payload = {
          amountMinor: amount,
          currency: input.currency,
          text: input.message,
          sourceName: input.sourceName.trim(),
          actorName: person.display_name,
          manual: true,
        };
        this.db
          .prepare("INSERT INTO events VALUES (?,'donationalerts','manual',?,'donation',?,?,?,?,'configured','rest',?)")
          .run(
            key,
            externalId,
            identity,
            input.occurredAtMs,
            at,
            new Date(input.occurredAtMs!).toISOString(),
            JSON.stringify(payload),
          );
        this.assign(key, input.occurredAtMs);
        const result = this.donation(key);
        this.audit(key, 0, 'create', null, result, at);
        return result;
      })
      .immediate();
  }
  update(id: string, input: DonationInput, revision: number, at: number) {
    assertTimestamp(at);
    const amount = this.validate(input);
    this.validRevision(revision);
    return this.db
      .transaction(() => {
        const row = this.raw(id);
        if (row.revision !== revision) throw new Error('DONATION_CONFLICT');
        if (row.deleted) throw new Error('INVALID_DELETED_DONATION');
        const before = this.donation(id),
          identity = this.identity(input.personId, id, 'correction', at);
        const person = this.db.prepare('SELECT display_name FROM persons WHERE id=?').get(input.personId) as {
          display_name: string;
        };
        const payload = {
          ...JSON.parse(row.original_payload),
          amountMinor: amount,
          currency: input.currency,
          text: input.message,
          sourceName: input.sourceName.trim(),
          actorName: person.display_name,
          corrected: true,
        };
        this.db
          .prepare(
            `INSERT INTO donation_corrections VALUES (?,?,?,?,0,?,?) ON CONFLICT(event_id) DO UPDATE SET identity_id=excluded.identity_id,occurred_at_ms=excluded.occurred_at_ms,payload_json=excluded.payload_json,revision=excluded.revision,updated_at_ms=MAX(updated_at_ms,excluded.updated_at_ms)`,
          )
          .run(id, identity, input.occurredAtMs, JSON.stringify(payload), revision + 1, at);
        this.assign(id, input.occurredAtMs);
        const result = this.donation(id);
        this.audit(id, revision + 1, 'update', before, result, at);
        return result;
      })
      .immediate();
  }
  reassign(id: string, personId: string | null, revision: number, at: number) {
    assertTimestamp(at);
    this.validRevision(revision);
    return this.db
      .transaction(() => {
        const row = this.raw(id);
        if (row.revision !== revision) throw new Error('DONATION_CONFLICT');
        if (
          personId !== null &&
          (typeof personId !== 'string' || !this.db.prepare('SELECT 1 FROM persons WHERE id=?').get(personId))
        )
          throw new Error('PERSON_NOT_FOUND');
        if (personId === null) this.ensureAnonymous(row.account_id);
        const target =
          personId ??
          (
            this.db
              .prepare(
                'SELECT i.person_id FROM anonymous_donors a JOIN identities i ON i.id=a.identity_id WHERE a.account_id=?',
              )
              .get(row.account_id) as { person_id: string }
          ).person_id;
        if (!row.deleted && row.person_id === target) return this.donation(id);
        const identity = this.identity(target, id, 'correction', at);
        this.db
          .prepare(
            `INSERT INTO donation_corrections VALUES (?,?,?,?,0,?,?) ON CONFLICT(event_id) DO UPDATE SET identity_id=excluded.identity_id,deleted=0,revision=excluded.revision,updated_at_ms=MAX(updated_at_ms,excluded.updated_at_ms)`,
          )
          .run(id, identity, row.occurred_at_ms, row.payload_json, revision + 1, at);
        // Changing the person does not change stream membership, including untimed realtime alerts.
        if (row.deleted) this.assign(id, row.occurred_at_ms);
        return this.donation(id);
      })
      .immediate();
  }
  private validRevision(revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('INVALID_DONATION_REVISION');
  }
  remove(id: string, revision: number, at: number): void {
    this.setDeleted(id, revision, at, true);
  }
  restore(id: string, revision: number, at: number) {
    this.setDeleted(id, revision, at, false);
    return this.donation(id);
  }
  private setDeleted(id: string, revision: number, at: number, deleted: boolean): void {
    assertTimestamp(at);
    this.validRevision(revision);
    this.db
      .transaction(() => {
        const row = this.raw(id);
        if (row.revision !== revision) throw new Error('DONATION_CONFLICT');
        if (Boolean(row.deleted) === deleted)
          throw new Error(deleted ? 'INVALID_DELETED_DONATION' : 'INVALID_ACTIVE_DONATION');
        const before = this.donation(id);
        this.db
          .prepare(
            `INSERT INTO donation_corrections VALUES (?,?,?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET deleted=excluded.deleted,revision=excluded.revision,updated_at_ms=MAX(updated_at_ms,excluded.updated_at_ms)`,
          )
          .run(id, row.identity_id, row.occurred_at_ms, row.payload_json, Number(deleted), revision + 1, at);
        this.assign(id, deleted ? null : row.occurred_at_ms);
        this.audit(id, revision + 1, deleted ? 'delete' : 'restore', before, this.donation(id), at);
      })
      .immediate();
  }
  auditHistory(id: string) {
    this.raw(id);
    return this.db
      .prepare(
        'SELECT id,revision,kind,before_json,after_json,created_at_ms FROM donation_audit WHERE event_id=? ORDER BY revision DESC',
      )
      .all(id) as Record<string, unknown>[];
  }

  resolveDonationTimes(offset: number, streams: Pick<StreamSessions, 'assignEvent'>) {
    if (!Number.isInteger(offset) || Math.abs(offset) > 840) throw new Error('INVALID_UTC_OFFSET');
    return this.db
      .transaction(() => {
        const rows = this.db
          .prepare(
            "SELECT id,account_id,source_time,occurred_at_ms FROM events WHERE source='donationalerts' AND type='donation' AND account_id!='manual' AND source_time IS NOT NULL",
          )
          .all() as { id: string; account_id: string; source_time: string; occurred_at_ms: number | null }[];
        // Compile once per call: profile tables rewrite SQL on every prepare().
        const updateEvent = this.db.prepare("UPDATE events SET occurred_at_ms=?,time_quality='configured' WHERE id=?");
        // A text/amount edit can carry forward an unknown date. Preserve only actual time edits.
        const updateCorrection = this.db
          .prepare(`UPDATE donation_corrections SET occurred_at_ms=? WHERE event_id=? AND occurred_at_ms IS NOT ? AND (
          coalesce(json_extract(payload_json,'$.corrected'),0)=0 OR (
            EXISTS(SELECT 1 FROM donation_audit a WHERE a.event_id=donation_corrections.event_id AND a.kind='update') AND
            NOT EXISTS(SELECT 1 FROM donation_audit a WHERE a.event_id=donation_corrections.event_id AND a.kind='update' AND (
              json_type(a.before_json,'$.occurredAtMs') IS NULL OR json_type(a.after_json,'$.occurredAtMs') IS NULL OR
              json_extract(a.before_json,'$.occurredAtMs') IS NOT json_extract(a.after_json,'$.occurredAtMs')
            ))
          ))`);
        const readEffective = this.db.prepare('SELECT occurred_at_ms FROM effective_events WHERE id=?');
        const deleteSessions = this.db.prepare('DELETE FROM event_sessions WHERE event_id=?');
        let resolved = 0,
          invalid = 0;
        for (const row of rows) {
          let at: number | null;
          try {
            at = parseDonationTime(row.source_time, offset);
          } catch {
            invalid++;
            continue;
          }
          if (at === null) continue;
          const originalChanged = at !== row.occurred_at_ms;
          if (originalChanged) updateEvent.run(at, row.id);
          const correctionChanged = updateCorrection.run(at, row.id, at).changes > 0;
          if (!originalChanged && !correctionChanged) continue;
          const effective = readEffective.get(row.id) as { occurred_at_ms: number | null } | undefined;
          if (effective?.occurred_at_ms != null) {
            deleteSessions.run(row.id);
            streams.assignEvent(row.id, row.account_id, effective.occurred_at_ms);
          }
          resolved++;
        }
        return { resolved, invalid };
      })
      .immediate();
  }

  donationCandidates(
    id: string,
    queries: Pick<AudienceQueries, 'botJson' | 'notBotClause'>,
    excludedBotLogins: readonly string[] | false = [],
  ): { id: string; name: string; messages: number; lastMessageAt: number }[] {
    const donation = this.donation(id);
    // Unknown timestamps cannot establish a reliable ±2 minute window.
    if (donation.occurredAtMs === null) return [];
    const at = donation.occurredAtMs,
      botJson = queries.botJson(excludedBotLogins);
    return this.db
      .prepare(
        `WITH nearby AS (
      SELECT i.person_id AS id,p.display_name AS name,e.occurred_at_ms AS at
      FROM effective_events e JOIN identities i ON i.id=e.identity_id JOIN persons p ON p.id=i.person_id
      WHERE e.type='chat.message' AND e.occurred_at_ms BETWEEN ? AND ? AND ${queries.notBotClause('i')}
        AND (json_extract(e.payload_json,'$.originChannelId') IS NULL OR json_extract(e.payload_json,'$.originChannelId')=e.account_id)
        AND EXISTS(SELECT 1 FROM event_sessions chat JOIN event_sessions tip ON tip.session_id=chat.session_id WHERE chat.event_id=e.id AND tip.event_id=?)
      UNION ALL
      SELECT y.person_id,p.display_name,m.published_at_ms
      FROM youtube_messages m JOIN youtube_identities y ON y.account_id=m.account_id AND y.external_id=m.author_id JOIN persons p ON p.id=y.person_id
      WHERE m.published_at_ms BETWEEN ? AND ? AND json_extract(m.payload_json,'$.snippet.type')='textMessageEvent'
        AND NOT EXISTS(SELECT 1 FROM youtube_identities z LEFT JOIN youtube_identity_aliases a ON a.identity_id=z.id WHERE z.person_id=y.person_id AND (z.is_owner=1 OR z.external_id=z.account_id OR z.match_key IN(SELECT value FROM json_each(?)) OR a.match_key IN(SELECT value FROM json_each(?))))
        AND EXISTS(SELECT 1 FROM platform_streams ps JOIN event_sessions tip ON tip.session_id=ps.session_id WHERE tip.event_id=? AND ps.platform='youtube' AND ps.account_id=m.account_id AND ps.started_at_ms<=m.published_at_ms AND (ps.ended_at_ms IS NULL OR ps.ended_at_ms>m.published_at_ms))
    ) SELECT id,name,count(*) AS messages,max(at) AS lastMessageAt FROM nearby GROUP BY id ORDER BY min(abs(at-?)),messages DESC,id LIMIT 100`,
      )
      .all(at - 120000, at + 120000, botJson, id, at - 120000, at + 120000, botJson, botJson, id, at) as {
      id: string;
      name: string;
      messages: number;
      lastMessageAt: number;
    }[];
  }
}
