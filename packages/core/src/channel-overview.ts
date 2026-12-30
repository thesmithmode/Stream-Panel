import type Database from 'better-sqlite3';
import { OverviewActivity } from './overview-activity.js';
import type { AudienceQueries } from './audience-queries.js';
import type { ChannelRecords } from './channel-records.js';
import { DonationFx } from './donation-fx.js';
import { donationTotals, maximumDonation } from './donation-statistics.js';
import { windowsFromLinks } from './session-windows.js';

export class ChannelOverview {
  private readonly overviewActivity: OverviewActivity;

  constructor(
    private readonly reads: Database.Database,
    private readonly queries: Pick<AudienceQueries, 'botJson'>,
    private readonly records: Pick<ChannelRecords, 'read'>,
  ) {
    this.overviewActivity = new OverviewActivity(reads);
  }

  donationPeriodTotals(excludedBotLogins: readonly string[] | false = []) {
    return this.totals(this.queries.botJson(excludedBotLogins));
  }

  private totals(excluded: string) {
    const now = Date.now();
    return {
      totals30: donationTotals(this.reads, now - 30 * 86400000, now, excluded),
      totals: donationTotals(this.reads, undefined, undefined, excluded),
    };
  }

  channelOverview(excludedBotLogins: readonly string[] | false = []) {
    const sessions = this.reads
      .prepare(
        'SELECT id,started_at_ms AS start,ended_at_ms AS end FROM sessions s WHERE NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE t.session_id=s.id)',
      )
      .all() as { id: string; start: number; end: number | null }[];
    const excluded = this.queries.botJson(excludedBotLogins);
    const activity = this.overviewActivity.read(excluded);
    const donations = (
      this.reads
        .prepare(
          "SELECT count(*) n FROM effective_events e LEFT JOIN identities i ON i.id=e.identity_id WHERE e.type='donation' AND (i.id IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(?) WHERE value='owner:'||i.person_id OR ((value=i.match_key OR value='person:'||i.person_id) AND i.person_id NOT IN(SELECT person_id FROM human_people UNION SELECT person_id FROM manual_neutral_people))))",
        )
        .get(excluded) as { n: number }
    ).n;
    const links = this.reads.prepare('SELECT session_id,started_at_ms,ended_at_ms FROM platform_streams').all() as {
      session_id: string;
      started_at_ms: number;
      ended_at_ms: number | null;
    }[];
    const windowsBySession = new Map<string, typeof links>();
    for (const link of links) {
      const list = windowsBySession.get(link.session_id) ?? [];
      list.push(link);
      windowsBySession.set(link.session_id, list);
    }
    return {
      ...this.totals(excluded),
      maximumDonation: maximumDonation(this.reads, excluded),
      pendingExchangeDonations: new DonationFx(this.reads).pendingCount(excluded),
      records: this.records.read(excluded, excludedBotLogins === false),
      streams: sessions.length,
      durationMinutes: sessions.reduce(
        (n, s) =>
          n +
          windowsFromLinks(windowsBySession.get(s.id) ?? [], s.start, s.end ?? Date.now()).reduce(
            (m, w) => m + (w.to - w.from) / 60000,
            0,
          ),
        0,
      ),
      attendees: activity.attendees,
      messages: activity.messages,
      donations,
    };
  }
}
