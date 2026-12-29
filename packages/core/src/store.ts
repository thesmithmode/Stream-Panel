import Database from 'better-sqlite3';
import { DonationFx, type CbrRate } from './donation-fx.js';
import { ChannelRecords } from './channel-records.js';
import { SubscriberHistory, type SubscriberQuery, type PublicationInput } from './subscriber-history.js';
import { SessionGroups, logicalReadDatabase } from './session-groups.js';
import { AnalyticsHistory } from './analytics-history.js';
import { EventIngestion } from './event-ingestion.js';
import { RecentEvents } from './recent-events.js';
import { twitchAttendanceParts, twitchAttendanceRuns } from './twitch-attendance.js';
import { StreamClips } from './stream-clips.js';
import { StreamSessions } from './stream-sessions.js';
import { IdentityLinks } from './identity-links.js';
import { AudienceQueries } from './audience-queries.js';
import { ProviderStorage } from './provider-storage.js';
import { registerDonationSum } from './donation-statistics.js';
import { personActivity } from './person-activity.js';
import { DonationLedger, type DonationInput } from './donations.js';
import type { AnalyticsOptions } from './analytics.js';
import { openProfileDatabase } from './profile-db.js';
import type { EventInput } from './domain.js';
import { migrateDatabase } from './database-migrations.js';
import { CURRENT_SCHEMA_VERSION } from './schema.js';
import { PersonAnnotations } from './person-annotations.js';
import { personFollowing, followingAnalytics } from './following.js';
import { PersonBots } from './person-bots.js';
import { ProfileChanges } from './profile-changes.js';
import { ProfileMemberships } from './profile-memberships.js';
import { CollectionLog } from './collection-log.js';
import { ChannelOverview } from './channel-overview.js';
import { AudienceDirectory } from './audience-directory.js';
import { StreamReports } from './stream-reports.js';
import { StreamObservations } from './stream-observations.js';
import { FollowerStorage } from './follower-storage.js';
import { YoutubeStorage } from './youtube-storage.js';

export { priorModerationQuery } from './event-ingestion.js';

/** Stable worker API. Every operation shares the profile connection or its logical read view. */
export class StreamStore {
  private readonly db: Database.Database;
  private readonly reads: Database.Database;
  private readonly groups: SessionGroups;
  private readonly streams: StreamSessions;
  private readonly clips: StreamClips;
  private readonly links: IdentityLinks;
  private readonly annotations: PersonAnnotations;
  private readonly bots: PersonBots;
  private readonly eventIngestion: EventIngestion;
  private readonly queries: AudienceQueries;
  private readonly history: AnalyticsHistory;
  private readonly changesReader: ProfileChanges;
  private readonly memberships: ProfileMemberships;
  private readonly collection: CollectionLog;
  private readonly observations: StreamObservations;
  private readonly overview: ChannelOverview;
  private readonly directory: AudienceDirectory;
  private readonly reports: StreamReports;
  private readonly youtube: YoutubeStorage;
  private readonly providers: ProviderStorage;
  private readonly followers: FollowerStorage;
  private readonly ledger: DonationLedger;

  constructor(
    path: string,
    private readonly profile?: string,
  ) {
    this.db = openProfileDatabase(path, profile);
    this.reads = logicalReadDatabase(this.db);
    this.groups = new SessionGroups(this.db);
    this.annotations = new PersonAnnotations(this.db);
    this.bots = new PersonBots(this.reads);
    this.clips = new StreamClips(this.db);
    this.streams = new StreamSessions(this.db, this.reads);
    this.links = new IdentityLinks(this.db, (id) => this.annotations.personRevision(id));
    this.queries = new AudienceQueries(this.reads);
    this.eventIngestion = new EventIngestion(this.db, this.links, this.streams);
    this.memberships = new ProfileMemberships(this.db, profile, this.links, this.bots, this.annotations);
    this.changesReader = new ProfileChanges(this.db, this.reads, this.groups);
    this.collection = new CollectionLog(this.db);
    this.observations = new StreamObservations(this.db, this.links);
    this.youtube = new YoutubeStorage(this.db, this.links);
    this.providers = new ProviderStorage(this.db);
    this.followers = new FollowerStorage(this.db, this.providers, this.links, this.youtube);
    this.directory = new AudienceDirectory(this.db, this.reads, this.groups, this.queries, this.bots, () =>
      this.changeStamp(),
    );
    this.ledger = new DonationLedger(this.db);
    registerDonationSum(this.db);
    try {
      migrateDatabase(this.db);
      this.history = new AnalyticsHistory(this.reads);
      const records = new ChannelRecords(this.reads, (id, bots, includeBots) => ({
        ...this.streams.sessions(id, 0, 1, bots)[0],
        ...this.history.recordMetrics(id, includeBots ? false : (JSON.parse(bots) as string[])),
      }));
      this.overview = new ChannelOverview(this.reads, this.queries, records, (...args) => this.summary(...args));
      this.reports = new StreamReports(this.reads, this.groups, this.streams, this.queries, this.history, this.bots);
      // Person = link umbrella. Collapse historical per-tip DA identity dupes.
      this.db
        .transaction(() => {
          this.collapseDuplicateDaDonors();
          this.links.reconcileNicknameLinks();
        })
        .immediate();
      // Account groups are shared by all profiles: join them and apply the others' changes.
      this.memberships.syncShared();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  startSession(accountId: string, streamId: string, startedAtMs: number, kind: 'platform' | 'manual', nowMs: number) {
    return this.streams.startSession(accountId, streamId, startedAtMs, kind, nowMs);
  }
  endSession(id: string, atMs: number, quality = 'observed') {
    return this.streams.endSession(id, atMs, quality);
  }
  deleteSession(id: string, atMs: number) {
    return this.streams.deleteSession(this.groups.root(id), atMs);
  }
  deleteManualSession(id: string, atMs: number) {
    return this.streams.deleteManualSession(id, atMs);
  }
  sessionCalendar(from: number, to: number) {
    return this.streams.sessionCalendar(from, to);
  }
  sessions(...args: Parameters<StreamReports['sessions']>) {
    return this.reports.sessions(...args);
  }
  sessionHistoryPage(...args: Parameters<StreamReports['sessionHistoryPage']>) {
    return this.reports.sessionHistoryPage(...args);
  }
  compareSessions(...args: Parameters<StreamReports['compareSessions']>) {
    return this.reports.compareSessions(...args);
  }
  mergeSessions(ids: string[]) {
    return this.groups.merge(ids);
  }
  unmergeSessions(id: string) {
    this.groups.unmerge(id);
  }
  platformStreams(sessionId: string) {
    return this.streams.platformStreams(sessionId);
  }
  platformMissing(platform: 'twitch' | 'youtube', accountId: string, presentIds: string[], observedAtMs: number) {
    return this.streams.platformMissing(platform, accountId, presentIds, observedAtMs);
  }
  attachPlatformStream(...args: Parameters<StreamSessions['attachPlatformStream']>) {
    return this.streams.attachPlatformStream(...args);
  }
  observePlatformStream(...args: Parameters<StreamSessions['observePlatformStream']>) {
    return this.streams.observePlatformStream(...args);
  }
  activeLogicalStream() {
    return this.streams.activeLogicalStream();
  }
  currentChat(...args: Parameters<AudienceDirectory['currentChat']>) {
    return this.directory.currentChat(...args);
  }
  supplementaryParticipants(...args: Parameters<AudienceDirectory['supplementaryParticipants']>) {
    return this.directory.supplementaryParticipants(...args);
  }
  changeStamp(...args: Parameters<ProfileChanges['changeStamp']>) {
    return this.changesReader.changeStamp(...args);
  }
  cacheRevisions(...args: Parameters<ProfileChanges['cacheRevisions']>) {
    return this.changesReader.cacheRevisions(...args);
  }
  streamMatchContext(...args: Parameters<ProfileChanges['streamMatchContext']>) {
    return this.changesReader.streamMatchContext(...args);
  }
  matchingStream(...args: Parameters<ProfileChanges['matchingStream']>) {
    return this.changesReader.matchingStream(...args);
  }
  changes(...args: Parameters<ProfileChanges['changes']>) {
    return this.changesReader.changes(...args);
  }
  merge(...args: Parameters<ProfileMemberships['merge']>) {
    return this.memberships.merge(...args);
  }
  undoMerge(...args: Parameters<ProfileMemberships['undoMerge']>) {
    return this.memberships.undoMerge(...args);
  }
  syncSharedIdentities(...args: Parameters<ProfileMemberships['syncSharedIdentities']>) {
    return this.memberships.syncSharedIdentities(...args);
  }
  collapseDuplicateDaDonors() {
    return this.links.collapseDuplicateDaDonors();
  }
  ensureOwnerIdentity(accountId: string, userId: string, displayName: string, atMs: number, channelLogin?: string) {
    return this.db
      .transaction(() => {
        const person = this.links.ensureOwnerIdentity(accountId, userId, displayName, atMs);
        if (channelLogin && accountId === userId) this.streams.refreshTwitchChannelLinks(accountId, channelLogin);
        return person;
      })
      .immediate();
  }
  candidatePersons(name: string) {
    return this.links.candidatePersons(name);
  }
  personMatches(personId: string) {
    return this.links.personMatches(personId);
  }
  eventCount(personId?: string) {
    return this.links.eventCount(personId);
  }
  splitIdentities(...args: Parameters<ProfileMemberships['splitIdentities']>) {
    return this.memberships.splitIdentities(...args);
  }
  splits() {
    return this.links.splits();
  }
  undoSplit(...args: Parameters<ProfileMemberships['undoSplit']>) {
    return this.memberships.undoSplit(...args);
  }
  merges() {
    return this.links.merges();
  }
  persons(search = '', excludedBotLogins: readonly string[] | false = [], fromMs = 0) {
    return this.queries.persons(search, excludedBotLogins, fromMs);
  }
  personsPage(...args: Parameters<AudienceDirectory['personsPage']>) {
    return this.directory.personsPage(...args);
  }
  person(...args: Parameters<AudienceDirectory['person']>) {
    return this.directory.person(...args);
  }
  events(...args: Parameters<AudienceDirectory['events']>) {
    return this.directory.events(...args);
  }
  recentEvents(...args: Parameters<AudienceDirectory['recentEvents']>) {
    return this.directory.recentEvents(...args);
  }
  twitchAttendanceParts(session: string, account: string) {
    return twitchAttendanceParts(this.db, this.groups.root(session), account);
  }
  twitchAttendanceRuns(session: string, person: string) {
    return twitchAttendanceRuns(this.db, this.groups.root(session), person);
  }
  streamClips(session: string, account: string) {
    return this.clips.list(session, account);
  }
  saveStreamClip(session: string, account: string, stream: string, id: string, at: number, position: number) {
    return this.clips.save(session, account, stream, id, at, position);
  }
  purgeRecentEvents() {
    const now = Date.now();
    this.clips.purge(now);
    return new RecentEvents(this.db).purge(now);
  }
  summary(sessionId?: string, excludedBotLogins: readonly string[] | false = [], details = true) {
    return this.queries.summary(sessionId ? this.groups.root(sessionId) : undefined, excludedBotLogins, details);
  }
  grid(sessionId: string, personId: string, fromMs: number, toMs: number) {
    return this.queries.grid(this.groups.root(sessionId), personId, fromMs, toMs);
  }
  personStats(...args: Parameters<AudienceDirectory['personStats']>) {
    return this.directory.personStats(...args);
  }
  personsTop(...args: Parameters<AudienceDirectory['personsTop']>) {
    return this.directory.personsTop(...args);
  }
  insights(...args: Parameters<StreamReports['insights']>) {
    return this.reports.insights(...args);
  }
  close(): void {
    this.history.close();
    this.db.close();
  }
  collectionLifecycle(...args: Parameters<CollectionLog['collectionLifecycle']>) {
    return this.collection.collectionLifecycle(...args);
  }
  donorNicknames(...args: Parameters<ProfileMemberships['donorNicknames']>) {
    return this.memberships.donorNicknames(...args);
  }
  donorBindings(...args: Parameters<ProfileMemberships['donorBindings']>) {
    return this.memberships.donorBindings(...args);
  }
  bindDonorNickname(...args: Parameters<ProfileMemberships['bindDonorNickname']>) {
    return this.memberships.bindDonorNickname(...args);
  }
  personActivity(id: string, chatWindowMinutes = 5, timezone = 'Europe/Moscow') {
    return personActivity(this.reads, id, chatWindowMinutes, timezone);
  }
  pendingExchangeDates(now: number) {
    return new DonationFx(this.db).pendingDates(now);
  }
  deferExchangeDate(day: string, now: number) {
    return new DonationFx(this.db).defer(day, now);
  }
  saveExchangeRates(day: string, effectiveDay: string, rates: CbrRate[], now: number) {
    return new DonationFx(this.db).save(day, effectiveDay, rates, now);
  }
  donation(id: string) {
    return this.ledger.donation(id);
  }
  donations(personId?: string, offset = 0, limit = 50, includeDeleted = false, sessionId?: string) {
    return new DonationLedger(this.reads).list(
      personId,
      offset,
      limit,
      includeDeleted,
      sessionId ? this.groups.root(sessionId) : undefined,
    );
  }
  resolveDonationTimes(offset: number) {
    return this.ledger.resolveDonationTimes(offset, this.streams);
  }
  createDonation(input: DonationInput, atMs: number) {
    return this.ledger.create(input, atMs);
  }
  updateDonation(id: string, input: DonationInput, revision: number, atMs: number) {
    return this.ledger.update(id, input, revision, atMs);
  }
  deleteDonation(id: string, revision: number, atMs: number): void {
    this.ledger.remove(id, revision, atMs);
  }
  restoreDonation(id: string, revision: number, atMs: number) {
    return this.ledger.restore(id, revision, atMs);
  }
  reassignDonation(id: string, personId: string | null, revision: number, atMs: number) {
    return this.ledger.reassign(id, personId, revision, atMs);
  }
  donationAudit(id: string) {
    return this.ledger.auditHistory(id);
  }
  streamSample(...args: Parameters<StreamObservations['streamSample']>) {
    return this.observations.streamSample(...args);
  }
  youtubeViewers(...args: Parameters<StreamObservations['youtubeViewers']>) {
    return this.observations.youtubeViewers(...args);
  }
  donationPeriodTotals(...args: Parameters<ChannelOverview['donationPeriodTotals']>) {
    return this.overview.donationPeriodTotals(...args);
  }
  channelOverview(...args: Parameters<ChannelOverview['channelOverview']>) {
    return this.overview.channelOverview(...args);
  }
  personOptions(...args: Parameters<AudienceQueries['personOptions']>) {
    return this.queries.personOptions(...args);
  }
  analytics(...args: Parameters<StreamReports['analytics']>) {
    return this.reports.analytics(...args);
  }
  viewersPreview(...args: Parameters<StreamReports['viewersPreview']>) {
    return this.reports.viewersPreview(...args);
  }
  cachedStreamPreview(...args: Parameters<StreamReports['cachedStreamPreview']>) {
    return this.reports.cachedStreamPreview(...args);
  }
  clockAudience(options: AnalyticsOptions) {
    return this.history.clockAudience(options);
  }
  advanceAnalytics(options: AnalyticsOptions) {
    return this.history.advance(options);
  }
  warmAnalytics(options: AnalyticsOptions, bakeCategories = false) {
    const result = this.history.warm(options, bakeCategories);
    if (!result.preparing) this.channelOverview(options.excludedLogins);
    return result;
  }
  youtubeQuota(...args: Parameters<YoutubeStorage['youtubeQuota']>) {
    return this.youtube.youtubeQuota(...args);
  }
  youtubeSnapshot(...args: Parameters<YoutubeStorage['youtubeSnapshot']>) {
    return this.youtube.youtubeSnapshot(...args);
  }
  providerSnapshot(...args: Parameters<FollowerStorage['providerSnapshot']>) {
    return this.followers.providerSnapshot(...args);
  }
  donationImportStates(account: string, ids: string[]) {
    return this.providers.donationStates(account, ids);
  }
  pendingDonationImportCount(account: string) {
    return this.providers.pendingCount(account);
  }
  pendingDonationImports(account: string) {
    return this.providers.pending(account);
  }
  saveDonationImportFailure(account: string, serialized: string, error: string, at: number) {
    this.providers.saveFailure(account, serialized, error, at);
  }
  removePendingDonation(account: string, id: string) {
    this.providers.removePending(account, id);
  }
  followingSnapshot(...args: Parameters<FollowerStorage['followingSnapshot']>) {
    return this.followers.followingSnapshot(...args);
  }
  followerPerson(...args: Parameters<FollowerStorage['followerPerson']>) {
    return this.followers.followerPerson(...args);
  }
  subscriberHistory(query: SubscriberQuery) {
    return new SubscriberHistory(this.db).query(query);
  }
  youtubePublications(account: string, items: PublicationInput[], at: number) {
    new SubscriberHistory(this.db).publications(account, items, at);
  }
  personFollowing(personId: string, sessionId = '') {
    sessionId = sessionId ? this.groups.root(sessionId) : '';
    if (!this.db.prepare('SELECT 1 FROM persons WHERE id=?').get(personId)) throw new Error('PERSON_NOT_FOUND');
    if (sessionId) this.queries.sessionRow(sessionId);
    return personFollowing(this.reads, personId, sessionId);
  }
  followerChanges(fromMs: number, toMs: number, excluded: readonly string[] | false = [], includePolls = true) {
    if (
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      fromMs < 0 ||
      toMs <= fromMs ||
      toMs > 8640000000000000
    )
      throw Error('INVALID_PERIOD');
    return followingAnalytics(this.reads, '', { fromMs, toMs }, excluded, includePolls);
  }
  followingAnalytics(sessionId: string, excluded: readonly string[] | false = [], includePolls = true) {
    sessionId = this.groups.root(sessionId);
    this.queries.sessionRow(sessionId);
    return followingAnalytics(this.reads, sessionId, undefined, excluded, includePolls);
  }
  streamMetadata(...args: Parameters<StreamReports['streamMetadata']>) {
    return this.reports.streamMetadata(...args);
  }
  youtubeMessages(...args: Parameters<YoutubeStorage['youtubeMessages']>) {
    return this.youtube.youtubeMessages(...args);
  }
  youtubeData(...args: Parameters<YoutubeStorage['youtubeData']>) {
    return this.youtube.youtubeData(...args);
  }
  ingest(event: EventInput) {
    return this.eventIngestion.ingest(event);
  }
  createPerson(...args: Parameters<AudienceDirectory['createPerson']>) {
    return this.directory.createPerson(...args);
  }
  personBot(personId: string, extra: readonly string[] = []) {
    return this.bots.state(personId, extra);
  }
  personBots(ids: readonly string[], extra: readonly string[] = []) {
    return this.bots.states(ids, extra);
  }
  setPersonBot(...args: Parameters<ProfileMemberships['setPersonBot']>) {
    return this.memberships.setPersonBot(...args);
  }
  setPersonClassification(...args: Parameters<ProfileMemberships['setPersonClassification']>) {
    return this.memberships.setPersonClassification(...args);
  }
  setPersonHuman(...args: Parameters<ProfileMemberships['setPersonHuman']>) {
    return this.memberships.setPersonHuman(...args);
  }
  personMetadata(personId: string) {
    return this.annotations.personMetadata(personId);
  }
  setPersonMetadata(personId: string, tags: string[], manualCore: boolean | null, revision: number) {
    return this.annotations.setPersonMetadata(personId, tags, manualCore, revision);
  }
  personNotes(personId: string) {
    return this.annotations.personNotes(personId);
  }
  createPersonNote(personId: string, body: string, nowMs = Date.now()) {
    return this.annotations.createPersonNote(personId, body, nowMs);
  }
  updatePersonNote(personId: string, id: string, body: string, revision: number, nowMs = Date.now()) {
    return this.annotations.updatePersonNote(personId, id, body, revision, nowMs);
  }
  deletePersonNote(personId: string, id: string, revision: number): void {
    this.annotations.deletePersonNote(personId, id, revision);
  }
  personRevision(id: string): number {
    return this.annotations.personRevision(id);
  }
  ingestLiveDonation(event: EventInput, expectedSessionId: string, allowUnknownTime = false) {
    return this.eventIngestion.ingestLiveDonation(event, expectedSessionId, allowUnknownTime);
  }
  donationCandidates(id: string, excludedBotLogins: readonly string[] | false = []) {
    return this.ledger.donationCandidates(id, this.queries, excludedBotLogins);
  }
  recordPoll(...args: Parameters<StreamObservations['recordPoll']>) {
    return this.observations.recordPoll(...args);
  }
  updateChatterNames(...args: Parameters<StreamObservations['updateChatterNames']>) {
    return this.observations.updateChatterNames(...args);
  }
  renamePerson(...args: Parameters<ProfileMemberships['renamePerson']>) {
    return this.memberships.renamePerson(...args);
  }
  gap(...args: Parameters<CollectionLog['gap']>) {
    return this.collection.gap(...args);
  }
  gaps(...args: Parameters<CollectionLog['gaps']>) {
    return this.collection.gaps(...args);
  }
  // SQLite online backup API, not copying a live WAL database file.
  async backup(path: string): Promise<void> {
    await this.db.backup(path);
    const snapshot = new Database(path, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      if (
        snapshot.pragma('integrity_check', { simple: true }) !== 'ok' ||
        (snapshot.pragma('foreign_key_check') as unknown[]).length ||
        (this.profile
          ? (
              snapshot.prepare('SELECT version FROM sp_profile_schema WHERE profile=?').get(this.profile) as
                { version: number } | undefined
            )?.version
          : snapshot.pragma('user_version', { simple: true })) !== CURRENT_SCHEMA_VERSION
      )
        throw new Error('BACKUP_VALIDATION_FAILED');
    } finally {
      snapshot.close();
    }
  }
}
