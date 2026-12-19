import type { View } from './route';
/** Fetch only data rendered by this screen. Profile scope remains in API headers. */
export function viewRequests(view: View, session: string, comparing = false): [string, string][] {
  const query = session ? `?session=${encodeURIComponent(session)}` : '';
  const reads: Record<View, string[]> = {
    overview: [],
    stream: ['sessions', 'summary'],
    people: [],
    sessions: comparing ? [] : ['sessions'],
    analytics: [],
    donations: [],
    connections: [],
    settings: [],
  };
  return ['status', ...reads[view]].map((key) => [
    key,
    key +
      ((key === 'sessions' || key === 'summary') && view === 'stream' ? query : '') +
      (key === 'summary' ? `${query ? '&' : '?'}compact=1` : ''),
  ]);
}
