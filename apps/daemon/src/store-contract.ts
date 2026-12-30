import type { StreamStore } from '../../../packages/core/src/store.js';

/** One allowlist defines worker operations, client types and cache policy. */
export const storeOperations = {
  pendingExchangeDates: 'read',
  saveExchangeRates: 'write',
  deferExchangeDate: 'maintenance',
  currentChat: 'read',
  supplementaryParticipants: 'read',
  subscriberHistory: 'cached',
  changes: 'read',
  youtubePublications: 'write',
  channelOverview: 'cached',
  donationPeriodTotals: 'cached',
  analytics: 'cached',
  cachedStreamPreview: 'read',
  viewersPreview: 'read',
  clockAudience: 'cached',
  warmAnalytics: 'maintenance',
  advanceAnalytics: 'maintenance',
  streamSample: 'write',
  youtubeViewers: 'write',
  followingSnapshot: 'write',
  personFollowing: 'cached',
  followingAnalytics: 'cached',
  followerChanges: 'cached',
  followerPerson: 'write',
  youtubeQuota: 'maintenance',
  youtubeSnapshot: 'write',
  providerSnapshot: 'write',
  collectionLifecycle: 'write',
  streamMetadata: 'cached',
  youtubeMessages: 'write',
  youtubeData: 'read',
  ingest: 'write',
  donationImportStates: 'read',
  pendingDonationImports: 'read',
  pendingDonationImportCount: 'read',
  saveDonationImportFailure: 'maintenance',
  removePendingDonation: 'maintenance',
  ingestLiveDonation: 'write',
  sessions: 'cached',
  sessionHistoryPage: 'cached',
  compareSessions: 'cached',
  sessionCalendar: 'cached',
  matchingStream: 'read',
  streamMatchContext: 'read',
  mergeSessions: 'write',
  unmergeSessions: 'write',
  platformStreams: 'read',
  platformMissing: 'write',
  attachPlatformStream: 'write',
  observePlatformStream: 'write',
  activeLogicalStream: 'read',
  startSession: 'write',
  endSession: 'write',
  deleteManualSession: 'write',
  deleteSession: 'write',
  recordPoll: 'write',
  updateChatterNames: 'write',
  persons: 'cached',
  personsPage: 'cached',
  personOptions: 'cached',
  createPerson: 'write',
  donorNicknames: 'cached',
  donorBindings: 'cached',
  bindDonorNickname: 'write',
  person: 'cached',
  personNotes: 'cached',
  createPersonNote: 'write',
  updatePersonNote: 'write',
  deletePersonNote: 'write',
  personBot: 'cached',
  personBots: 'read',
  setPersonBot: 'write',
  setPersonHuman: 'write',
  setPersonClassification: 'write',
  personMetadata: 'cached',
  setPersonMetadata: 'write',
  resolveDonationTimes: 'write',
  reassignDonation: 'write',
  donation: 'cached',
  donations: 'cached',
  createDonation: 'write',
  restoreDonation: 'write',
  donationAudit: 'cached',
  donationCandidates: 'cached',
  events: 'cached',
  recentEvents: 'read',
  streamClips: 'read',
  twitchAttendanceParts: 'read',
  twitchAttendanceRuns: 'read',
  saveStreamClip: 'write',
  purgeRecentEvents: 'maintenance',
  summary: 'cached',
  grid: 'read',
  renamePerson: 'write',
  splitIdentities: 'write',
  splits: 'cached',
  undoSplit: 'write',
  merges: 'cached',
  merge: 'write',
  undoMerge: 'write',
  gap: 'write',
  gaps: 'read',
  backup: 'maintenance',
  close: 'write',
  candidatePersons: 'cached',
  personMatches: 'cached',
  insights: 'cached',
  personsTop: 'cached',
  personStats: 'cached',
  personActivity: 'cached',
  ensureOwnerIdentity: 'write',
} as const satisfies Partial<Record<keyof StreamStore, 'cached' | 'read' | 'write' | 'maintenance'>>;
export type StoreMethod = keyof typeof storeOperations;
export type StoreRequest = {
  [Method in StoreMethod]: [method: Method, ...args: Parameters<StreamStore[Method]>];
}[StoreMethod];
export type StoreResult<Method extends StoreMethod> = Awaited<ReturnType<StreamStore[Method]>>;
/** Consumers depend on their required operations, not the worker implementation. */
export type StorePort<Method extends StoreMethod> = {
  call<Request extends Extract<StoreRequest, [Method, ...unknown[]]>>(
    ...request: Request
  ): Promise<StoreResult<Request[0]>>;
};
export function isStoreMethod(value: string): value is StoreMethod {
  return Object.hasOwn(storeOperations, value);
}
export function operationsWithPolicy(policy: 'cached' | 'read' | 'write' | 'maintenance'): Set<string> {
  return new Set(
    Object.entries(storeOperations)
      .filter(([, value]) => value === policy)
      .map(([name]) => name),
  );
}

/** Operational heartbeats and maintenance do not change analytical facts. */
export function invalidatesCachedReads(method: StoreMethod, args: readonly unknown[]): boolean {
  if (method === 'youtubeSnapshot' && typeof args[1] === 'string' && args[1].startsWith('cursor:')) return false;
  if (method === 'youtubeMessages' && Array.isArray(args[2]) && args[2].length === 0) return false;
  return (
    storeOperations[method] === 'write' &&
    method !== 'close' &&
    !(method === 'collectionLifecycle' && args[0] === 'heartbeat')
  );
}

/** Keep a bounded shared cache, but invalidate independent families of reads separately.
 * All other operations remain conservative: any factual change invalidates their results. */
const scopedReads: Partial<Record<StoreMethod, string>> = {
  personNotes: 'annotations',
  personMetadata: 'annotations',
  donorNicknames: 'annotations',
  donorBindings: 'annotations',
  personOptions: 'directory',
  candidatePersons: 'directory',
  personMatches: 'directory',
  personBot: 'directory',
  donation: 'money',
  donations: 'money',
  donationAudit: 'money',
  donationPeriodTotals: 'money',
  personFollowing: 'following',
  followerChanges: 'following',
  followingAnalytics: 'following',
  sessionCalendar: 'calendar',
  subscriberHistory: 'subscribers',
  streamMetadata: 'streamMetadata',
};
const cacheDependencies: Record<string, readonly string[]> = {
  annotations: ['people', 'analyticsPresentation'],
  directory: ['people', 'donations', 'analyticsPresentation'],
  money: ['donations', 'people', 'analyticsPresentation', 'cacheTimeline', 'cacheDonationLinks'],
  following: ['follows', 'people', 'donations', 'analyticsPresentation', 'cacheTimeline', 'cacheFollowing'],
  calendar: ['cacheTimeline'],
  subscribers: ['subscribers', 'cacheTimeline'],
  streamMetadata: ['cacheTimeline', 'cacheStreamMetadata'],
};
const knownCacheDomains = new Set([
  'activity',
  'analyticsActivity',
  'analyticsPresentation',
  'overviewAttendance',
  'people',
  'donations',
  'follows',
  'subscribers',
  'cacheTimeline',
  'cacheFollowing',
  'cacheDonationLinks',
  'cacheStreamMetadata',
]);
export function cacheReadScope(method: StoreMethod, args: readonly unknown[] = []): string {
  // Subscriber chart stream bands contain no subscriber observations.
  if (method === 'subscriberHistory' && (args[0] as { streamsOnly?: boolean } | undefined)?.streamsOnly === true)
    return 'calendar';
  return scopedReads[method] ?? 'all';
}
export function cacheInvalidationScopes(domains: string[] | undefined): string[] | undefined {
  if (!domains || domains.some((domain) => !knownCacheDomains.has(domain))) return undefined;
  return [
    ...(domains.some((domain) => domain !== 'cacheFollowing') ? ['all'] : []),
    ...Object.entries(cacheDependencies)
      .filter(([, dependencies]) => domains.some((domain) => dependencies.includes(domain)))
      .map(([scope]) => scope),
  ];
}
