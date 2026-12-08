import type { FastifyInstance } from 'fastify';
import { EVENT_RETENTION_MS } from '../../../packages/core/src/recent-events.js';
import { fetchTwitchArchives } from './clip-routes.js';
import type { ConfigurationPort } from './config.js';
import type { StorePort } from './store-contract.js';
import type { TwitchConnection } from './twitch.js';

export function registerTwitchAttendanceRoutes(
  app: FastifyInstance,
  db: StorePort<'twitchAttendanceParts' | 'twitchAttendanceRuns'>,
  config: ConfigurationPort,
  twitch: Pick<TwitchConnection, 'api'>,
) {
  app.get<{ Params: { id: string; person: string } }>(
    '/api/v1/sessions/:id/attendance-timing/:person',
    ({ params: { id, person } }) => db.call('twitchAttendanceRuns', id, person),
  );

  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id/attendance-recordings', async ({ params: { id } }) => {
    const none = { status: 'none', recordings: [] };
    const account = config.value.twitch?.userId;
    if (!account) return none;
    const parts = await db.call('twitchAttendanceParts', id, account);
    const eligible = (at: number) =>
      parts.filter(({ end }) => end !== null && end <= at && end + EVENT_RETENTION_MS > at);
    if (eligible(Date.now()).length === 0) return none;
    try {
      const archives = await fetchTwitchArchives(twitch, account, true);
      if (config.value.twitch?.userId !== account) return none;
      const recent = eligible(Date.now());
      const recordings = recent.flatMap(({ streamId, start, end }) => {
        const videoId = archives.get(streamId);
        return videoId && end !== null ? [{ streamId, videoId, start, end, expires: end + EVENT_RETENTION_MS }] : [];
      });
      return { status: recordings.length < recent.length ? 'pending' : 'ready', recordings };
    } catch {
      return { status: 'unavailable', recordings: [] };
    }
  });
}
