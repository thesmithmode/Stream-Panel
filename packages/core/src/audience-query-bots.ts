import type Database from 'better-sqlite3';
import { botExclusionSet } from './bots.js';

export class AudienceBotExclusions {
  constructor(private readonly db: Database.Database) {}

  analyticsExclusions(excludedBotLogins: readonly string[] | false = []): ReadonlySet<string> {
    const keys = new Set(botExclusionSet(excludedBotLogins));
    const json = JSON.stringify([...keys]);
    const rows = this.db
      .prepare(
        `WITH excluded_people AS (
      SELECT i.person_id FROM identities i WHERE EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))
       OR (i.source='twitch' AND i.external_id=i.account_id)
       OR EXISTS(SELECT 1 FROM identity_aliases a WHERE a.identity_id=i.id AND ltrim(a.candidate_key,'@#') IN(SELECT value FROM json_each(?)))
      UNION
      SELECT y.person_id FROM youtube_identities y LEFT JOIN youtube_identity_aliases a ON a.identity_id=y.id
       WHERE y.is_owner=1 OR y.external_id=y.account_id OR EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||y.person_id OR ((value=y.match_key OR value='person:'||y.person_id) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))) OR (a.match_key IN(SELECT value FROM json_each(?)) AND y.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))
    ) SELECT DISTINCT match_key FROM identities WHERE person_id IN(SELECT person_id FROM excluded_people)
      UNION SELECT DISTINCT match_key FROM youtube_identities WHERE person_id IN(SELECT person_id FROM excluded_people)
      UNION SELECT 'person:'||person_id FROM manual_bot_people WHERE ?=0
      UNION SELECT 'owner:'||person_id FROM service_people
      UNION SELECT 'owner:'||person_id FROM youtube_identities WHERE is_owner=1 OR external_id=account_id
    `,
      )
      .all(json, json, json, json, Number(excludedBotLogins === false)) as { match_key: string }[];
    for (const row of rows) keys.add(row.match_key);
    return keys;
  }
  botJson(excludedBotLogins: readonly string[] | false = []): string {
    return JSON.stringify([...this.analyticsExclusions(excludedBotLogins)]);
  }
}

export function notBotClause(alias = 'i'): string {
  return `NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||${alias}.person_id OR ((value=${alias}.match_key OR value='person:'||${alias}.person_id) AND ${alias}.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people)))`;
}
