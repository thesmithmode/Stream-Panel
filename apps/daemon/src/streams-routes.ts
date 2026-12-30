import type { AnalyticsOptions } from '../../../packages/core/src/analytics.js';
import { packClockActivity } from '../../../packages/core/src/clock-activity.js';
import { calendarRange } from '../../../packages/core/src/stream-calendar.js';
import { conditionalResponse } from './conditional-response.js';
import type { FastifyInstance } from 'fastify';
import type { ConfigurationPort } from './config.js';
import type { StorePort } from './store-contract.js';
import { object, string } from './provider-values.js';
import { analyticsSettings, analyticsBotLogins } from './analytics-settings.js';
type Store = StorePort<
  | 'supplementaryParticipants'
  | 'currentChat'
  | 'matchingStream'
  | 'subscriberHistory'
  | 'recentEvents'
  | 'mergeSessions'
  | 'unmergeSessions'
  | 'analytics'
  | 'cachedStreamPreview'
  | 'viewersPreview'
  | 'clockAudience'
  | 'channelOverview'
  | 'donationPeriodTotals'
  | 'deleteSession'
  | 'events'
  | 'followerPerson'
  | 'followerChanges'
  | 'followingAnalytics'
  | 'grid'
  | 'sessions'
  | 'sessionHistoryPage'
  | 'compareSessions'
  | 'sessionCalendar'
  | 'streamMetadata'
  | 'summary'
>;
function validateStreamWindow(q: Record<string, unknown>) {
  for (const field of ['streamFrom', 'streamTo', 'streamOffset', 'streamLimit'])
    if (
      q[field] !== undefined &&
      (!Number.isSafeInteger(Number(q[field])) ||
        Number(q[field]) < 0 ||
        (field === 'streamLimit' && Number(q[field]) > 100))
    )
      throw Error('INVALID_ANALYTICS_FILTER');
}
export function registerStreamsRoutes(app: FastifyInstance, db: Store, configuration: ConfigurationPort) {
  const botsFor = (query: unknown) => analyticsBotLogins(object(query), configuration.value);
  app.post('/api/v1/followers/person', (request) => {
    const b = object(request.body);
    return db.call('followerPerson', string(b.source), string(b.account), string(b.externalId));
  });
  app.get('/api/v1/followers/changes', (request) => {
    const q = object(request.query);
    return db.call('followerChanges', Number(q.from ?? 0), Number(q.to ?? Date.now()), botsFor(q));
  });
  app.get('/api/v1/events/recent', (request) => {
    const q = object(request.query);
    return db.call('recentEvents', Number(q.offset ?? 0), Number(q.limit ?? 100), {
      ...(string(q.session) ? { session: string(q.session) } : {}),
      ...(string(q.person) ? { person: string(q.person) } : {}),
      messagesOnly: string(q.messages) === '1',
    });
  });
  for (const path of ['/api/v1/analytics/subscribers', '/api/v1/analytics/subscriber-streams'])
    app.get(path, (request) => {
      const q = object(request.query),
        source = string(q.source);
      if (source !== 'twitch' && source !== 'youtube') throw new Error('INVALID_SUBSCRIBER_WINDOW');
      const account =
        source === 'twitch'
          ? (configuration.value.twitch?.userId ?? '')
          : (configuration.value.youtube?.userId ?? configuration.value.youtubeAccountId ?? '');
      return db.call('subscriberHistory', {
        source,
        account,
        ...(request.routeOptions.url?.endsWith('/subscriber-streams') ? { streamsOnly: true } : {}),
        from: Number(q.from),
        to: Math.min(Number(q.to), Date.now()),
      });
    });
  app.get('/api/v1/donations/totals', async (request, reply) =>
    conditionalResponse(request, reply, await db.call('donationPeriodTotals', botsFor(request.query))),
  );
  app.get('/api/v1/overview', async (request, reply) =>
    conditionalResponse(request, reply, await db.call('channelOverview', botsFor(request.query))),
  );
  for (const path of [
    '/api/v1/analytics',
    '/api/v1/analytics/clock',
    '/api/v1/analytics/audience',
    '/api/v1/analytics/clock-summary',
  ])
    app.get(path, async (request, reply) => {
      const q = object(request.query);
      const panel = string(q.panel);
      if (panel && !['dynamics', 'time', 'audience'].includes(panel)) throw new Error('INVALID_ANALYTICS_PANEL');
      const sessionId = string(q.session),
        defaults = analyticsSettings(configuration.value.analyticsSettings);
      const source = string(q.source) || 'all',
        coreRule = string(q.coreRule) || defaults.coreRule;
      if (source !== 'all' && source !== 'twitch' && source !== 'youtube') throw new Error('INVALID_ANALYTICS_FILTER');
      if (coreRule !== 'either' && coreRule !== 'both' && coreRule !== 'frequency')
        throw new Error('INVALID_ANALYTICS_FILTER');
      validateStreamWindow(q);
      const now = Date.now();
      const options: AnalyticsOptions = {
        rollingCore: true,
        coreWindowDays: defaults.coreWindowDays,
        ...(q.streamFrom === undefined ? {} : { streamFrom: Number(q.streamFrom) }),
        ...(q.streamTo === undefined ? {} : { streamTo: Number(q.streamTo) }),
        ...(q.streamOffset === undefined ? {} : { streamOffset: Number(q.streamOffset) }),
        ...(q.streamLimit === undefined ? {} : { streamLimit: Number(q.streamLimit) }),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionId && !panel && string(q.streamPreview) === '1' ? { streamPreview: true } : {}),
        ...(panel ? { panel: panel as 'dynamics' | 'time' | 'audience' } : {}),
        ...(string(q.attendanceOnly) === '1' ? { attendanceOnly: true } : {}),
        ...(string(q.mode) === 'summary' ? { summaryOnly: true } : {}),
        ...(string(q.insights) === '1' ? { includeInsights: true } : {}),
        fromMs: sessionId ? 0 : Number(q.from),
        toMs: sessionId ? now : Math.min(Number(q.to), now),
        ...(sessionId || Number(q.to) > now ? { movingEnd: true } : {}),
        source,
        category: string(q.category),
        ...(q.audienceOffset === undefined ? {} : { audienceOffset: Number(q.audienceOffset) }),
        ...(q.audienceSearch === undefined ? {} : { audienceSearch: string(q.audienceSearch) }),
        ...(q.audienceSort === undefined ? {} : { audienceSort: string(q.audienceSort) }),
        ...(q.audienceCoreOnly === undefined ? {} : { audienceCoreOnly: string(q.audienceCoreOnly) === '1' }),
        ...(string(q.clockCompact) === '1' || request.routeOptions.url === '/api/v1/analytics/clock-summary'
          ? {
              clockCompact: true,
              clockDay: string(q.clockDay) || 'all',
              clockResolution: Number(q.clockResolution ?? 15),
            }
          : {}),
        ...(q.clockMinute === undefined
          ? {}
          : {
              clockMinute: Number(q.clockMinute),
              clockDay: string(q.clockDay) || 'all',
              clockResolution: Number(q.clockResolution ?? 60),
              clockOffset: Number(q.clockOffset ?? 0),
              clockBatch: string(q.clockBatch) === '1',
            }),
        regularThresholdPercent:
          q.regularThresholdPercent === undefined
            ? defaults.regularThresholdPercent
            : Number(q.regularThresholdPercent),
        minSessions: q.minSessions === undefined ? defaults.minSessions : Number(q.minSessions),
        minMinutes: q.minMinutes === undefined ? defaults.minMinutes : Number(q.minMinutes),
        minMessages: q.minMessages === undefined ? defaults.minMessages : Number(q.minMessages),
        chatWindowMinutes: q.chatWindowMinutes === undefined ? defaults.chatWindowMinutes : Number(q.chatWindowMinutes),
        coreRule,
        timezone: string(q.timezone) || defaults.timezone,
        excludedLogins: botsFor(request.query),
        ownerId: configuration.value.twitch?.userId ?? '',
        youtubeAccount: configuration.value.youtube?.userId ?? configuration.value.youtubeAccountId ?? '',
      };
      if (
        request.routeOptions.url === '/api/v1/analytics' &&
        sessionId &&
        !panel &&
        string(q.streamPreview) === 'viewers'
      )
        return conditionalResponse(request, reply, await db.call('viewersPreview', options));
      const saved =
        options.streamPreview && request.routeOptions.url === '/api/v1/analytics'
          ? await db.call('cachedStreamPreview', options)
          : undefined;
      // A cold history can take many worker slices. Group short slices into one
      // round trip, while still yielding the worker between calls. Never consume a
      // stream preview here: the client displays it before requesting the full report.
      const operation = request.routeOptions.url === '/api/v1/analytics/clock' ? 'clockAudience' : 'analytics';
      const deadline = performance.now() + 450;
      let result = saved ?? (await db.call(operation, options));
      for (let step = 1; step < 8 && result.preparing && !options.streamPreview; step++) {
        if (reply.raw.destroyed || performance.now() >= deadline) break;
        result = await db.call(operation, options);
      }
      if (
        request.routeOptions.url === '/api/v1/analytics/clock-summary' &&
        'clockBuckets' in result &&
        !result.preparing
      )
        return conditionalResponse(request, reply, {
          filters: result.filters,
          clockBuckets: result.clockBuckets,
          clockSelection: result.clockSelection,
          clockRevision: result.clockRevision,
        });
      if (request.routeOptions.url === '/api/v1/analytics/audience' && 'audience' in result && !result.preparing)
        return conditionalResponse(request, reply, {
          filters: result.filters,
          audience: result.audience,
          audiencePage: result.audiencePage,
        });
      if (request.routeOptions.url === '/api/v1/analytics' && panel === 'audience' && !result.preparing) {
        const compact = string(q.followingCompact) === '1';
        const following = sessionId
          ? await db.call('followingAnalytics', sessionId, botsFor(q), !compact)
          : await db.call('followerChanges', result.filters.fromMs, result.filters.toMs, botsFor(q), !compact);
        return conditionalResponse(request, reply, {
          ...result,
          following: compact
            ? {
                newFollowers: following.newFollowers,
                unfollowers: following.unfollowers,
                platforms: following.platforms,
              }
            : following,
        });
      }
      if (panel === 'time' && string(q.clockWire) === '1' && 'activityClock' in result && !result.preparing)
        return conditionalResponse(request, reply, {
          ...result,
          activityClock: packClockActivity(result.activityClock),
        });
      return conditionalResponse(request, reply, result);
    });
  app.get('/api/v1/sessions/match', async (request, reply) => {
    const q = object(request.query);
    return reply
      .type('application/json')
      .send(JSON.stringify(await db.call('matchingStream', Number(q.startedAt), string(q.latest) === '1')));
  });
  app.get('/api/v1/sessions/compare', async (request, reply) => {
    const ids = object(request.query).id;
    if (!Array.isArray(ids)) throw Error('INVALID_SESSION_COMPARISON');
    const { coreWindowDays, regularThresholdPercent, chatWindowMinutes, timezone } = analyticsSettings(
      configuration.value.analyticsSettings,
    );
    return conditionalResponse(
      request,
      reply,
      await db.call('compareSessions', ids, {
        coreWindowDays,
        regularThresholdPercent,
        chatWindowMinutes,
        timezone,
        excludedLogins: botsFor(request.query),
        ownerId: configuration.value.twitch?.userId ?? '',
        youtubeAccount: configuration.value.youtube?.userId ?? configuration.value.youtubeAccountId ?? '',
      }),
    );
  });
  app.get('/api/v1/sessions/calendar', (request) => {
    const range = calendarRange(string(object(request.query).month), 'month');
    if (!range) throw new Error('INVALID_CALENDAR_MONTH');
    return db.call('sessionCalendar', range.from, range.to);
  });
  app.get('/api/v1/sessions', (request) => {
    const q = object(request.query);
    const id = string(q.session) || undefined;
    const range = q.day === undefined ? undefined : calendarRange(string(q.day), 'day');
    if (q.day !== undefined && (!range || id)) throw new Error('INVALID_CALENDAR_DAY');
    const page = [Number(q.offset ?? 0), Number(q.limit ?? 100), botsFor(q)] as const;
    if (q.pageInfo === '1' && !id) return db.call('sessionHistoryPage', ...page, range ?? undefined);
    const args = [id, ...page] as const;
    return range ? db.call('sessions', ...args, range) : db.call('sessions', ...args);
  });
  app.get('/api/v1/sessions/:id/current-chat', async (request, reply) => {
    const q = object(request.query);
    if (q.includeExcluded !== undefined && !['0', '1'].includes(string(q.includeExcluded)))
      throw Error('INVALID_CHAT_FILTER');
    return conditionalResponse(
      request,
      reply,
      await db.call(
        'currentChat',
        string(object(request.params).id),
        botsFor(request.query),
        string(q.includeExcluded) === '1',
      ),
    );
  });
  app.get('/api/v1/sessions/:id/supplementary-chat', (request) =>
    db.call('supplementaryParticipants', string(object(request.params).id), botsFor(request.query)),
  );
  app.get('/api/v1/sessions/:id/followers', async (request) =>
    db.call('followingAnalytics', string(object(request.params).id), botsFor(request.query)),
  );
  app.get('/api/v1/sessions/:id/metadata', async (request) =>
    db.call('streamMetadata', string(object(request.params).id)),
  );
  app.post('/api/v1/sessions/merge', async (request) => ({
    id: await db.call('mergeSessions', object(request.body).sessionIds as string[]),
  }));
  app.post('/api/v1/sessions/:id/unmerge', async (request) => {
    await db.call('unmergeSessions', string(object(request.params).id));
    return { ok: true };
  });
  app.post('/api/v1/sessions/:id/delete', async (request) => {
    await db.call('deleteSession', string(object(request.params).id), Date.now());
    return { ok: true };
  });
  app.get('/api/v1/summary', async (request) =>
    db.call(
      'summary',
      string(object(request.query).session) || undefined,
      botsFor(request.query),
      string(object(request.query).compact) !== '1',
    ),
  );
  app.get('/api/v1/events', async (request) => {
    const q = object(request.query);
    return db.call(
      'events',
      string(q.session) || undefined,
      string(q.person) || undefined,
      q.from === undefined ? undefined : Number(q.from),
      q.to === undefined ? undefined : Number(q.to),
      string(q.type) || undefined,
      string(q.source) || undefined,
    );
  });
  app.get('/api/v1/presence', async (request) => {
    const q = object(request.query);
    return db.call('grid', string(q.session), string(q.person), Number(q.from), Number(q.to));
  });
}
