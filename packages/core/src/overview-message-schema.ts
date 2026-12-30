import { localTwitchMessage, youtubeChatMessage } from './message-filters.js';

// Only immutable message facts belong here. Resolve person links, channel roles
// and bot classifications at read time so edits never need a historical rebuild.
function counts(table: string, platform: string, actor: (row: string) => string, matches: (row: string) => string) {
  const key = `platform='${platform}' AND account_id=OLD.account_id AND actor=${actor('OLD')}`;
  const remove = `UPDATE overview_message_counts SET n=n-1 WHERE ${key} AND (${matches('OLD')});
    DELETE FROM overview_message_counts WHERE ${key} AND n=0;`;
  const add = `INSERT INTO overview_message_counts
    SELECT '${platform}',NEW.account_id,${actor('NEW')},1 WHERE ${matches('NEW')}
    ON CONFLICT(platform,account_id,actor) DO UPDATE SET n=n+1;`;
  return `
    INSERT INTO overview_message_counts
      SELECT '${platform}',m.account_id,${actor('m')},count(*) FROM ${table} m
      WHERE ${matches('m')} GROUP BY m.account_id,${actor('m')};
    CREATE TRIGGER IF NOT EXISTS count_${table}_insert AFTER INSERT ON ${table} BEGIN ${add} END;
    CREATE TRIGGER IF NOT EXISTS count_${table}_update AFTER UPDATE ON ${table}
      WHEN (${matches('OLD')}) OR (${matches('NEW')}) BEGIN ${remove} ${add} END;
    CREATE TRIGGER IF NOT EXISTS count_${table}_delete AFTER DELETE ON ${table}
      WHEN ${matches('OLD')} BEGIN ${remove} END;`;
}

const roleChanged = `UPDATE ui_revisions SET revision=revision+1 WHERE domain IN('activity','analyticsActivity','overviewAttendance');
 UPDATE analytics_fact_versions SET activity=activity+1 WHERE session_id IN
 (SELECT session_id FROM platform_streams WHERE platform='youtube' AND account_id=NEW.account_id);`;

export const overviewMessageSchema = `
CREATE TABLE IF NOT EXISTS overview_message_counts (
 platform TEXT NOT NULL, account_id TEXT NOT NULL, actor TEXT NOT NULL, n INTEGER NOT NULL,
 PRIMARY KEY(platform,account_id,actor)
) WITHOUT ROWID;
DELETE FROM overview_message_counts;
${counts('events', 'twitch', (row) => `coalesce(${row}.identity_id,'')`, localTwitchMessage)}
${counts('youtube_messages', 'youtube', (row) => `${row}.author_id`, youtubeChatMessage)}
CREATE TRIGGER IF NOT EXISTS overview_role_insert AFTER INSERT ON youtube_snapshots
 WHEN NEW.key='collectionRole' BEGIN ${roleChanged} END;
CREATE TRIGGER IF NOT EXISTS overview_role_update AFTER UPDATE ON youtube_snapshots
 WHEN NEW.key='collectionRole' AND OLD.payload_json IS NOT NEW.payload_json BEGIN ${roleChanged} END;
CREATE TRIGGER IF NOT EXISTS overview_role_delete AFTER DELETE ON youtube_snapshots
 WHEN OLD.key='collectionRole' BEGIN ${roleChanged.replace('NEW.account_id', 'OLD.account_id')} END;
PRAGMA user_version=42;`;
