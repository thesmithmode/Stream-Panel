import { readViewed, viewedWrite } from './viewed-data';
import { clearScreenData } from './screen-data';
import { api, getDataRevision, getServerRevision, trackServerRevision } from './api';
import { analyticsReport, useReport, type SharedReport } from './analytics-load';
import { clearSubscriberCache } from './subscriber-cache';
import type { StreamStore } from '../../../packages/core/src/store';
// Shared across mounts. A profile is always part of the key and the request header.
const snapshots = new Map<string, { value: any; revision: number }>();
const snapshotWriters = new Map<string, symbol>();
const reports = new Map<
  string,
  { value?: any; until: number; pending: boolean; task: Promise<any>; controller: AbortController; users: number }
>();
export interface OverviewTotals {
  maximumDonation?: { id: string; amount: string; at: number | null; name: string | null } | null;
  pendingExchangeDonations?: number;
  records?: {
    online: { value: number; at: number } | null;
    messages: { value: number; at: number } | null;
    peakOnline?: { value: number; at: number } | null;
    peakChat?: { value: number; at: number } | null;
  };
  streams: number;
  durationMinutes: number;
  attendees: number;
  messages: number;
  donations: number;
  totals: Record<string, string>;
}
// Returning to Overview reuses its compact snapshot. Explicit/timed refresh still reads fresh data.
const overviews = new Map<
  string,
  { value?: OverviewTotals; until: number; pending: boolean; task: Promise<OverviewTotals> }
>();
const overviewSnapshots = new Map<string, OverviewTotals>();
export function cachedOverview(profile: string) {
  const id = JSON.stringify([profile, getDataRevision(profile), getServerRevision(profile, 'overview')]);
  return overviews.get(id)?.value ?? overviewSnapshots.get(JSON.stringify([profile, getDataRevision(profile)]));
}
export function loadOverview(profile: string, force = false) {
  const id = JSON.stringify([profile, getDataRevision(profile), getServerRevision(profile, 'overview')]),
    prior = overviews.get(id);
  if (prior && (prior.pending || (!force && prior.until > Date.now()))) return prior.task;
  const entry: { value?: OverviewTotals; until: number; pending: boolean; task: Promise<OverviewTotals> } = {
    ...(prior?.value ? { value: prior.value } : {}),
    until: 0,
    pending: true,
    task: undefined as unknown as Promise<OverviewTotals>,
  };
  const snapshot = JSON.stringify([profile, getDataRevision(profile)]);
  entry.task = api<OverviewTotals>('overview', undefined, undefined, profile)
    .then((value) => {
      entry.value = value;
      entry.pending = false;
      if (
        overviews.get(id) === entry &&
        id === JSON.stringify([profile, getDataRevision(profile), getServerRevision(profile, 'overview')])
      ) {
        overviewSnapshots.delete(snapshot);
        overviewSnapshots.set(snapshot, value);
        while (overviewSnapshots.size > 8) overviewSnapshots.delete(overviewSnapshots.keys().next().value!);
      }
      entry.until = getServerRevision(profile, 'overview') ? Infinity : Date.now() + 60000;
      return value;
    })
    .catch((error) => {
      if (overviews.get(id) === entry) overviews.delete(id);
      throw error;
    });
  overviews.delete(id);
  overviews.set(id, entry);
  while (overviews.size > 8) overviews.delete(overviews.keys().next().value!);
  return entry.task;
}
function snapshotKey(profile: string, q: URLSearchParams) {
  const params = new URLSearchParams(q);
  // The landing report moves with the clock, while its historical facts stay the same.
  if (params.has('_period')) {
    const period = params.get('_period');
    params.delete('_period');
    if (period === 'all') params.delete('to');
    else if (period === '7' || period === '30') {
      params.delete('from');
      params.delete('to');
      params.set('period', period);
    }
  }
  params.sort();
  return JSON.stringify([profile, params.toString()]);
}
function reportScope(q: URLSearchParams) {
  const session = q.get('session');
  return session ? 'stream:' + session : q.get('_period') === 'all' ? 'liveReport' : 'report';
}
export function streamQuery(session: string) {
  return new URLSearchParams({ session, source: 'all', category: '', timezone: 'Europe/Moscow' });
}
// The first chart read can start before /changes supplies the stream's initial version.
export function bindStreamVersion(profile: string, session: string) {
  const q = streamQuery(session);
  const old = key(profile, q, '');
  const id = key(profile, q);
  const entry = reports.get(old);
  if (!entry || old === id || reports.has(id)) return;
  reports.delete(old);
  reports.set(id, entry);
}
function key(profile: string, q: URLSearchParams, server = getServerRevision(profile, reportScope(q))) {
  return JSON.stringify([
    snapshotKey(profile, q),
    ['7', '30'].includes(q.get('_period') ?? '') ? [q.get('from'), q.get('to')] : null,
    getDataRevision(profile),
    server,
  ]);
}
export function cachedAnalytics(profile: string, q: URLSearchParams) {
  const snapshot = snapshots.get(snapshotKey(profile, q));
  return (
    reports.get(key(profile, q))?.value ??
    (snapshot?.revision === getDataRevision(profile) ? snapshot.value : undefined)
  );
}
export function readAnalyticsSnapshot(profile: string, q: URLSearchParams) {
  return readViewed<any>(profile, 'report:' + snapshotKey(profile, q));
}
export function clearAnalyticsCache() {
  clearScreenData();
  for (const entry of reports.values()) entry.controller.abort();
  reports.clear();
  snapshots.clear();
  snapshotWriters.clear();
  overviews.clear();
  overviewSnapshots.clear();
  clearSubscriberCache();
}
type StreamLoad = { preview: ((value: any) => void) | undefined; waitForVersion: () => Promise<void> };
async function fetchAnalyticsReport(profile: string, q: URLSearchParams, signal: AbortSignal, stream?: StreamLoad) {
  const request = new URLSearchParams(q);
  request.delete('_period');
  if (request.get('panel') === 'time') request.set('clockWire', '1');
  if (request.get('panel') === 'audience') request.set('followingCompact', '1');
  const checkFilters = (value: any) => {
    if (value.filters && ['category', 'source', 'timezone'].some((field) => value.filters[field] !== q.get(field)))
      throw new Error('Сервер вернул данные для других фильтров. Повторите обновление.');
  };
  let waitForVersion = stream?.waitForVersion;
  let preview = stream?.preview && q.has('session') && !cachedAnalytics(profile, q);
  const result = await analyticsReport(async (signal) => {
    if (preview) request.set('streamPreview', 'viewers');
    else if (waitForVersion) {
      // Only the preview may predate the version used to cache the full report.
      await waitForVersion();
      waitForVersion = undefined;
      signal.throwIfAborted();
    }
    const value = await api<ReturnType<StreamStore['analytics']>>(`analytics?${request}`, undefined, signal, profile);
    if (preview) {
      preview = false;
      request.delete('streamPreview');
      if (value.streamPreview === true) {
        checkFilters(value);
        stream?.preview?.(value);
      }
    }
    return value;
  }, signal);
  checkFilters(result);
  return result;
}
export function loadAnalytics(
  profile: string,
  q: URLSearchParams,
  force = false,
  signal?: AbortSignal,
  stream?: StreamLoad,
) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const id = key(profile, q),
    prior = reports.get(id);
  if (prior && !prior.controller.signal.aborted && (prior.pending || (!force && prior.until > Date.now())))
    return useReport(prior, signal);
  const entry: SharedReport<any> & { value?: any; until: number } = {
    value: prior?.value,
    until: 0,
    pending: true,
    users: 0,
    controller: new AbortController(),
    task: undefined as unknown as Promise<any>,
  };
  const snapshot = snapshotKey(profile, q);
  const revision = getDataRevision(profile);
  const version = trackServerRevision(profile, reportScope(q));
  // Moving windows have distinct requests but share one navigation preview.
  const writer = Symbol();
  snapshotWriters.set(snapshot, writer);
  const persist = viewedWrite(profile, 'report:' + snapshot);
  entry.task = (async () => {
    const result = await fetchAnalyticsReport(profile, q, entry.controller.signal, stream);
    entry.pending = false;
    entry.value = result;
    const current =
      snapshotWriters.get(snapshot) === writer &&
      !entry.controller.signal.aborted &&
      getDataRevision(profile) === revision &&
      version.current();
    persist?.(result, current);
    if (current) {
      snapshots.delete(snapshot);
      snapshots.set(snapshot, { value: result, revision });
      while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
    }
    entry.until = getServerRevision(profile, reportScope(q)) ? Infinity : Date.now() + 60000;
    return result;
  })()
    .catch((error) => {
      persist?.(undefined, false);
      for (const [k, item] of reports) if (item === entry) reports.delete(k);
      throw error;
    })
    .finally(() => {
      version.release();
      if (snapshotWriters.get(snapshot) === writer) snapshotWriters.delete(snapshot);
    });
  reports.delete(id);
  reports.set(id, entry);
  while (reports.size > 8) {
    const oldest = reports.keys().next().value!;
    reports.get(oldest)!.controller.abort();
    reports.delete(oldest);
  }
  return useReport(entry, signal);
}
export function summaryQuery(
  from: number,
  to: number,
  source: string,
  category: string,
  timezone: string,
  resolution: number,
  sort: string,
) {
  return new URLSearchParams({
    from: String(from),
    to: String(to),
    source,
    category,
    timezone,
    mode: 'summary',
    insights: '1',
    clockCompact: '1',
    clockDay: 'all',
    clockResolution: String(resolution),
    audienceOffset: '0',
    audienceSearch: '',
    audienceSort: sort,
    audienceCoreOnly: '0',
  });
}
