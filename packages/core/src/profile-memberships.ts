import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { matchKey, assertTimestamp } from './domain.js';
import { SharedIdentities, type SyncHint } from './shared-identities.js';
import type { PersonBots } from './person-bots.js';
import type { IdentityLinks } from './identity-links.js';
import type { PersonAnnotations } from './person-annotations.js';

export class ProfileMemberships {
  private readonly shared: SharedIdentities | null;
  private readonly sharedTouched = new Set<string>();

  constructor(
    private readonly db: Database.Database,
    profile: string | undefined,
    private readonly links: Pick<IdentityLinks, 'merge' | 'undoMerge' | 'splitIdentities' | 'undoSplit'>,
    private readonly bots: Pick<PersonBots, 'state' | 'set' | 'setHuman' | 'setClassification'>,
    private readonly annotations: Pick<PersonAnnotations, 'personRevision'>,
  ) {
    this.shared = profile === undefined ? null : new SharedIdentities(this.db, profile);
  }

  merge(sourceId: string, targetId: string, sourceRevision: number, targetRevision: number, nowMs: number) {
    return this.shareLinks({ keep: targetId }, () =>
      this.links.merge(sourceId, targetId, sourceRevision, targetRevision, nowMs),
    );
  }

  undoMerge(mergeId: string, nowMs: number) {
    const target = (
      this.db.prepare('SELECT target_person_id AS id FROM person_merges WHERE id=?').get(mergeId) as
        { id: string } | undefined
    )?.id;
    return this.shareLinks(target ? { keep: target } : {}, () => this.links.undoMerge(mergeId, nowMs));
  }

  splitIdentities(ids: string[], name: string, sourceRevision: number, nowMs: number, expectedSource?: string) {
    const source = (
      this.db
        .prepare(
          'SELECT person_id AS id FROM identities WHERE id=? UNION ALL SELECT person_id FROM youtube_identities WHERE id=?',
        )
        .get(ids[0], ids[0]) as { id: string } | undefined
    )?.id;
    return this.shareLinks(source ? { keep: source } : {}, () =>
      this.links.splitIdentities(ids, name, sourceRevision, nowMs, true, expectedSource),
    );
  }

  undoSplit(id: string, atMs: number) {
    return this.shareLinks({}, () => this.links.undoSplit(id, atMs));
  }

  /** Runs one membership change and applies it to every profile in the same transaction. */
  private shareLinks<T>(hint: SyncHint, run: () => T): T {
    if (!this.shared) return run();
    return this.db
      .transaction(() => {
        const result = run();
        this.syncShared(hint);
        return result;
      })
      .immediate();
  }

  syncShared(hint: SyncHint = {}): void {
    if (this.shared) for (const profile of this.shared.sync(hint)) this.sharedTouched.add(profile);
  }

  /** Returns the profiles whose people changed since the previous call. */
  syncSharedIdentities(): string[] {
    if (this.shared?.pending()) this.syncShared();
    const touched = [...this.sharedTouched];
    this.sharedTouched.clear();
    return touched;
  }

  donorNicknames() {
    return this.db
      .prepare(
        "SELECT match_key AS key,max(display_name) AS name,count(*) AS accounts FROM identities WHERE source='donationalerts' AND match_key!='' AND external_id!='anonymous:donor' AND account_id NOT LIKE 'manual:%' AND account_id NOT LIKE 'correction:%' GROUP BY match_key ORDER BY name",
      )
      .all() as { key: string; name: string; accounts: number }[];
  }

  donorBindings(person: string) {
    this.annotations.personRevision(person);
    return this.db
      .prepare(
        'SELECT b.name_key AS key,b.name,b.updated_at_ms AS at FROM donor_bindings b LEFT JOIN identities i ON i.id=b.identity_id WHERE coalesce(i.person_id,b.person_id)=? ORDER BY b.name',
      )
      .all(person) as { key: string; name: string; at: number }[];
  }

  bindDonorNickname(person: string, name: string, revision: number, at: number) {
    const shared = this.shared;
    if (!shared) return this.bindDonorNicknameHere(person, name, revision, at);
    return this.db
      .transaction(() => {
        // The group that loses the nickname keeps its other shared accounts.
        const previous = (
          this.db
            .prepare(
              "SELECT person_id AS id FROM identities WHERE source='donationalerts' AND match_key=? AND person_id<>? ORDER BY id LIMIT 1",
            )
            .get(matchKey(name), person) as { id: string } | undefined
        )?.id;
        const result = this.bindDonorNicknameHere(person, name, revision, at);
        this.syncShared(previous ? { keep: previous } : {});
        for (const profile of shared.shareDonorBinding(matchKey(name), name.trim(), at))
          this.sharedTouched.add(profile);
        return result;
      })
      .immediate();
  }

  private bindDonorNicknameHere(person: string, name: string, revision: number, at: number) {
    assertTimestamp(at);
    const key = matchKey(name);
    if (!key || name.length > 200 || ['аноним', 'anonymous', 'anon'].includes(key))
      throw new Error('INVALID_DONOR_NICKNAME');
    return this.db
      .transaction(() => {
        if (this.annotations.personRevision(person) !== revision) throw new Error('REVISION_CONFLICT');
        const members = this.db
          .prepare(
            "SELECT id,person_id AS personId FROM identities WHERE source='donationalerts' AND match_key=? AND account_id NOT LIKE 'manual:%' AND account_id NOT LIKE 'correction:%' UNION SELECT i.id,i.person_id FROM identities i JOIN donation_corrections c ON c.identity_id=i.id JOIN events e ON e.id=c.event_id JOIN identities original ON original.id=e.identity_id WHERE e.source='donationalerts' AND original.match_key=?",
          )
          .all(key, key) as { id: string; personId: string }[];
        const anchor = members[0]?.id ?? null;
        for (const member of members)
          this.db.prepare('UPDATE identities SET person_id=? WHERE id=?').run(person, member.id);
        const affected = JSON.stringify([...new Set([person, ...members.map((m) => m.personId)])]);
        this.db
          .prepare('UPDATE persons SET revision=revision+1 WHERE id IN(SELECT value FROM json_each(?))')
          .run(affected);
        this.db
          .prepare(
            'INSERT INTO donor_bindings VALUES (?,?,?,?,?) ON CONFLICT(name_key) DO UPDATE SET name=excluded.name,person_id=excluded.person_id,identity_id=excluded.identity_id,updated_at_ms=excluded.updated_at_ms',
          )
          .run(key, name.trim(), person, anchor, at);
        this.db
          .prepare('INSERT INTO membership_operations VALUES (?,?,?,?,?)')
          .run(randomUUID(), 'donor_bind', JSON.stringify(members), JSON.stringify({ key, personId: person }), at);
        return this.donorBindings(person);
      })
      .immediate();
  }

  setPersonBot(personId: string, bot: boolean, revision: number) {
    return this.shareClassification(personId, () => this.bots.set(personId, bot, revision));
  }

  setPersonClassification(personId: string, kind: 'bot' | 'unknown' | 'human', revision: number) {
    return this.shareClassification(personId, () => this.bots.setClassification(personId, kind, revision));
  }

  setPersonHuman(personId: string, human: boolean, revision: number) {
    return this.shareClassification(personId, () => this.bots.setHuman(personId, human, revision));
  }

  private shareClassification(person: string, run: () => ReturnType<PersonBots['state']>) {
    return this.db
      .transaction(() => {
        const result = run();
        if (!result.automaticHuman && this.shared)
          for (const profile of this.shared.shareClassification(
            person,
            result.manualHuman ? 'human' : result.manualBot ? 'bot' : 'unknown',
          ))
            this.sharedTouched.add(profile);
        return result;
      })
      .immediate();
  }

  renamePerson(id: string, name: string, revision?: number): void {
    if (!name.trim() || name.length > 200) throw new Error('INVALID_NAME');
    this.db
      .transaction(() => {
        if (revision !== undefined && this.annotations.personRevision(id) !== revision)
          throw new Error('REVISION_CONFLICT');
        if (
          !this.db.prepare('UPDATE persons SET display_name=?,revision=revision+1 WHERE id=?').run(name.trim(), id)
            .changes
        )
          throw Error('PERSON_NOT_FOUND');
        this.db.prepare('INSERT OR IGNORE INTO person_names VALUES (?)').run(id);
        if (this.shared)
          for (const profile of this.shared.renameHuman(id, name.trim())) this.sharedTouched.add(profile);
      })
      .immediate();
  }
}
