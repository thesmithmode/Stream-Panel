import type Database from 'better-sqlite3';
import type { StreamFacts } from './stream-facts.js';
import type { Report } from './analytics-history-presentation.js';
export function recordMetrics(
  statement: (sql: string) => Database.Statement,
  facts: StreamFacts,
  id: string,
  excludedLogins: string[] | false,
) {
  const session = statement('SELECT account_id,started_at_ms,ended_at_ms FROM sessions WHERE id=?').get(id) as {
    account_id: string;
    started_at_ms: number;
    ended_at_ms: number | null;
  };
  const youtube = statement(
    "SELECT account_id FROM platform_streams WHERE session_id=? AND platform='youtube' ORDER BY started_at_ms,account_id LIMIT 1",
  ).get(id) as { account_id: string } | undefined;
  const report = facts.activity(
    {
      fromMs: 0,
      toMs: session.ended_at_ms ?? Date.now(),
      sessionId: id,
      excludedLogins,
      ownerId: session.account_id,
      youtubeAccount: youtube?.account_id ?? '',
    },
    id,
    session.started_at_ms,
    session.ended_at_ms,
  );
  let peakChat: number | null = null,
    peakChatAt = session.started_at_ms;
  for (const p of report.timeline)
    if (!p.isBreak && (p.presenceKnown || p.estimated > 0) && (peakChat === null || p.participants > peakChat)) {
      peakChat = p.participants;
      peakChatAt = Math.max(session.started_at_ms, p.at);
    }
  return {
    peakChat,
    peakChatAt,
    viewerPeakAt: Math.max(
      session.started_at_ms,
      report.timeline.reduce(
        (best, p) => (!p.isBreak && p.viewers !== null && (best === null || p.viewers > best.viewers!) ? p : best),
        null as Report['timeline'][number] | null,
      )?.at ?? session.started_at_ms,
    ),
  };
}
