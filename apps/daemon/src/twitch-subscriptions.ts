import type { Tokens } from './config.js';
import type { ConnectionStatus } from './provider-values.js';

export async function subscribeTwitchEvents(
  sessionId: string,
  token: () => Tokens,
  status: () => ConnectionStatus,
  api: (path: string, init?: RequestInit) => Promise<unknown>,
): Promise<void> {
  const id = token().userId;
  const definitions: [string, string, Record<string, string>, string | null][] = [
    ['channel.chat.message', '1', { broadcaster_user_id: id, user_id: id }, 'user:read:chat'],
    ...['channel.chat.message_delete', 'channel.chat.clear', 'channel.chat.clear_user_messages'].map(
      (type) =>
        [type, '1', { broadcaster_user_id: id, user_id: id }, 'user:read:chat'] as [
          string,
          string,
          Record<string, string>,
          string,
        ],
    ),
    ['channel.update', '2', { broadcaster_user_id: id }, null],
    ['stream.online', '1', { broadcaster_user_id: id }, null],
    ['stream.offline', '1', { broadcaster_user_id: id }, null],
    ['channel.raid', '1', { to_broadcaster_user_id: id }, null],
    ['channel.follow', '2', { broadcaster_user_id: id, moderator_user_id: id }, 'moderator:read:followers'],
    ...['channel.subscribe', 'channel.subscription.gift', 'channel.subscription.message'].map(
      (type) =>
        [type, '1', { broadcaster_user_id: id }, 'channel:read:subscriptions'] as [
          string,
          string,
          Record<string, string>,
          string,
        ],
    ),
    ['channel.cheer', '1', { broadcaster_user_id: id }, 'bits:read'],
  ];
  for (const [type, version, condition, scope] of definitions) {
    if (scope && !token().scopes.includes(scope)) {
      status().capabilities[type] = 'Нет разрешения';
      continue;
    }
    try {
      await api('eventsub/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type,
          version,
          condition,
          transport: { method: 'websocket', session_id: sessionId },
        }),
      });
      status().capabilities[type] = 'включено';
    } catch (error) {
      status().capabilities[type] = error instanceof Error ? error.message : 'error';
      if (type === 'channel.chat.message') throw error;
    }
  }
}
