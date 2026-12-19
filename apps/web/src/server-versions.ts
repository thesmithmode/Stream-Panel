import { screenVersion, type Changes } from './refresh-policy.ts';

type Versions = {
  config: string;
  domains: Record<string, string>;
  streams: Map<string, { report: string; facts: string }>;
};

/** Match the invalidation policy of each mounted view without ageing fixed historical windows. */
export class ServerVersions {
  private readonly profiles = new Map<string, Versions>();

  get(profile: string, domain: string) {
    const versions = this.profiles.get(profile);
    if (!versions) return '';
    if (domain.startsWith('stream:')) return versions.streams.get(domain.slice(7))?.report ?? '';
    if (domain.startsWith('streamFacts:')) return versions.streams.get(domain.slice(12))?.facts ?? '';
    return versions.domains[domain] ?? '';
  }

  update(profile: string, change: Changes) {
    const config = JSON.stringify([change.configRevision, change.dataEpoch]);
    const prior = this.profiles.get(profile);
    const streams: Versions['streams'] = prior?.config === config ? prior.streams : new Map();
    const stable = change.activeStream ? { ...change, activeStream: null } : change;
    const v = change.versions;
    const domains = {
      report: screenVersion('analytics', '', stable),
      liveReport: screenVersion('analytics', '', change),
      overview: screenVersion('overview', '', stable),
      subscribers: JSON.stringify([v.subscribers, v.follows, config]),
      bands: JSON.stringify([v.activity, config]),
      people: screenVersion('people', '', stable),
      classifications: screenVersion('donations', '', stable),
      donations: screenVersion('donations', '', stable),
    };
    if (change.stream || change.requestedSession) {
      const version = {
        report: screenVersion('stream', '', change),
        facts: screenVersion('stream', '', stable),
      };
      for (const id of new Set([change.stream?.id, change.requestedSession])) {
        if (!id) continue;
        streams.delete(id);
        streams.set(id, version);
      }
      // A retained screen may address the same stream by group ID and original member ID.
      while (streams.size > 48) streams.delete(streams.keys().next().value!);
    }
    this.profiles.set(profile, { config, domains, streams });
  }

  delete(profile: string) {
    this.profiles.delete(profile);
  }

  clear() {
    this.profiles.clear();
  }
}
