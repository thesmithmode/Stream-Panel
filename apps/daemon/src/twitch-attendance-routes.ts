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
    const account = config.value.twitch?.userId;
    if (!account) return [];
    const parts = await db.call('twitchAttendanceParts', id, account);
    if (!parts.some(({ end }) => end !== null && end + EVENT_RETENTION_MS > Date.now())) return [];
    const archives = await fetchTwitchArchives(twitch, account, true);
    if (config.value.twitch?.userId !== account) return [];
    const now = Date.now();
    return parts.flatMap(({ streamId, start, end }) => {
      const videoId = archives.get(streamId);
      return end !== null && end <= now && end + EVENT_RETENTION_MS > now && videoId
        ? [{ streamId, videoId, start, end, expires: end + EVENT_RETENTION_MS }]
        : [];
    });
  });
}
