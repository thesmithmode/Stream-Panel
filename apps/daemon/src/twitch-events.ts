import type { EventInput } from '../../../packages/core/src/domain.js';
import { object, string } from './provider-values.js';

/** Convert Twitch message payloads to the provider-neutral event shape. */
export function messageText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value))
    return string((value as Record<string, unknown>).text);
  return '';
}

export function normalizeTwitch(envelope: unknown, accountId: string): EventInput | null {
  const root = object(envelope),
    metadata = object(root.metadata),
    payload = object(root.payload);
  if (metadata.message_type !== 'notification') return null;
  const event = object(payload.event),
    subscription = object(payload.subscription),
    type = string(subscription.type);
  const mappings: Record<string, string> = {
    'channel.chat.message': 'chat.message',
    'channel.cheer': 'bits',
    'channel.follow': 'follow',
    'channel.update': 'channel.update',
    'channel.subscribe': 'subscription',
    'channel.subscription.gift': 'subscription.gift',
    'channel.subscription.message': 'subscription.message',
    'channel.raid': 'raid',
    'stream.online': 'stream.online',
    'stream.offline': 'stream.offline',
    'channel.chat.message_delete': 'chat.message_delete',
    'channel.chat.clear': 'chat.clear',
    'channel.chat.clear_user_messages': 'chat.clear_user_messages',
  };
  const mapped = mappings[type];
  if (!mapped) return null;
  const userId = string(event.chatter_user_id) || string(event.user_id) || string(event.from_broadcaster_user_id);
  const label = string(event.chatter_user_name) || string(event.user_name) || string(event.from_broadcaster_user_name);
  const time = string(event.followed_at) || string(event.started_at) || string(metadata.message_timestamp);
  const at = Date.parse(time);
  if (!Number.isFinite(at)) throw new Error('INVALID_PROVIDER_TIME');
  const chat = mapped === 'chat.message';
  const id = chat ? string(event.message_id) : string(metadata.message_id);
  if (!id) throw new Error('MISSING_PROVIDER_EVENT_ID');
  return {
    source: 'twitch',
    accountId,
    externalId: id,
    type: mapped,
    actor:
      userId && !event.is_anonymous && (!mapped.startsWith('chat.') || chat)
        ? { externalId: userId, displayName: label || userId }
        : null,
    occurredAtMs: at,
    receivedAtMs: Date.now(),
    sourceTime: time,
    timeQuality: 'provider',
    transport: 'eventsub',
    payload: {
      raw: root,
      text: messageText(event.message) || string(event.user_input),
      reward: event.reward ?? null,
      actorName: label,
      originChannelId: string(event.source_broadcaster_user_id) || accountId,
      bits: event.bits ?? null,
      subscriptionType: type,
      ...(mapped === 'channel.update'
        ? {
            categoryId: string(event.category_id),
            categoryName: string(event.category_name),
            title: string(event.title),
          }
        : {}),
      targetMessageId: string(event.message_id),
      targetUserId: string(event.target_user_id),
      timeBasis: event.followed_at || event.started_at ? 'event' : 'publication',
    },
  };
}

/** Clear tokens only on definitive OAuth failure (400/401 or invalid_grant). */
export function isDefinitiveTwitchAuthFailure(status: number, body: Record<string, unknown>): boolean {
  if (status === 400 || status === 401) return true;
  const error = string(body.error).toLowerCase();
  if (error === 'invalid_grant' || error === 'unauthorized' || error === 'invalid_token') return true;
  const message = string(body.message).toLowerCase();
  return (
    message.includes('invalid refresh token') || message.includes('invalid_grant') || message.includes('unauthorized')
  );
}
