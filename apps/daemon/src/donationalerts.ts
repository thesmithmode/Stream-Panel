import WebSocket from 'ws';
import { parse, stringify } from 'lossless-json';
import { randomBytes } from 'node:crypto';
import type { ConfigurationPort } from './config.js';
import type { StorePort } from './store-contract.js';
type DonationalertsStore = StorePort<
  | 'activeLogicalStream'
  | 'donationImportStates'
  | 'ingest'
  | 'ingestLiveDonation'
  | 'pendingDonationImportCount'
  | 'pendingDonationImports'
  | 'removePendingDonation'
  | 'resolveDonationTimes'
  | 'saveDonationImportFailure'
>;
import { moneyToMinor, daDonorExternalId, type EventInput } from '../../../packages/core/src/domain.js';
import {
  discardResponse,
  oauthObject,
  object,
  string,
  type ConnectionStatus,
  type ProviderConnection,
  type SocketFactory,
} from './provider-values.js';

import type { ImportState } from '../../../packages/core/src/provider-storage.js';
import { parseDonationTime, DA_API_UTC_OFFSET_MINUTES } from '../../../packages/core/src/donation-time.js';
export { parseDonationTime } from '../../../packages/core/src/donation-time.js';
export function normalizeDonation(
  raw: unknown,
  accountId: string,
  transport: 'rest' | 'centrifugo',
  _legacyOffsetMinutes?: number | null,
): EventInput {
  const data = object(raw),
    id = String(data.id ?? '');
  if (!/^[0-9]+$/.test(id)) throw new Error('INVALID_DONATION_ID');
  const amount = moneyToMinor(String(data.amount ?? ''), string(data.currency));
  const name = string(data.username),
    sourceTime = string(data.created_at);
  let occurredAtMs: number | null = null;
  try {
    occurredAtMs = parseDonationTime(sourceTime, DA_API_UTC_OFFSET_MINUTES);
  } catch {
    /* Keep malformed provider dates as untimed facts instead of discarding money. */
  }
  return {
    source: 'donationalerts',
    accountId,
    externalId: id,
    type: 'donation',
    actor: name.trim() ? { externalId: daDonorExternalId(name), displayName: name } : null,
    occurredAtMs,
    receivedAtMs: Date.now(),
    sourceTime,
    timeQuality: occurredAtMs === null ? 'unknown' : 'provider',
    transport,
    payload: {
      raw: data,
      amountMinor: amount,
      currency: string(data.currency),
      text: string(data.message),
      actorName: name,
      messageType: string(data.message_type),
    },
  };
}
function donationId(raw: unknown): string {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? String((raw as Record<string, unknown>).id ?? '') : '';
}
// Published legacy frames wrap the resource in result/data. Ignore unrelated push types.
export function findDonation(value: unknown, depth = 0): unknown | null {
  if (depth > 6) return null;
  if (typeof value === 'string') {
    try {
      return findDonation(parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.id !== undefined && row.amount !== undefined && row.currency !== undefined && row.created_at !== undefined)
    return row;
  for (const key of ['result', 'data', 'publication', 'push', 'pub']) {
    const found = findDonation(row[key], depth + 1);
    if (found) return found;
  }
  return null;
}

type ImportResult = { ok: boolean; history: string; pending: number };

export class DonationAlertsConnection implements ProviderConnection {
  status: ConnectionStatus = {
    state: 'disconnected',
    detail: 'Не подключён',
    capabilities: {},
  };
  private stopped = true;
  private socket: WebSocket | null = null;
  private retry: NodeJS.Timeout | null = null;
  private history: NodeJS.Timeout | null = null;
  private scanTask: Promise<ImportResult | void> | null = null;
  private recipient = '';
  private generation = 0;
  private httpTail = Promise.resolve();
  private lastRequest = 0;
  private cancelWait?: () => void;
  private refreshPromise: Promise<void> | null = null;
  private oauthState: { value: string; expiresAt: number } | null = null;
  constructor(
    private config: ConfigurationPort,
    private db: DonationalertsStore,
    private request: typeof fetch = fetch,
    private socketFactory: SocketFactory = (url, options) => new WebSocket(url, options),
  ) {}
  authUrl(callback: string): string {
    if (!this.config.value.daClientId || !this.config.value.daClientSecret)
      throw new Error('DA_APP_CREDENTIALS_REQUIRED');
    this.oauthState = {
      value: randomBytes(32).toString('hex'),
      expiresAt: Date.now() + 600000,
    };
    const parameters = new URLSearchParams({
      client_id: this.config.value.daClientId,
      redirect_uri: callback,
      response_type: 'code',
      scope: 'oauth-user-show oauth-donation-subscribe oauth-donation-index',
      state: this.oauthState.value,
    });
    return `https://www.donationalerts.com/oauth/authorize?${parameters}`;
  }
  async finishAuth(code: string, state: string, callback: string): Promise<void> {
    if (!this.oauthState || this.oauthState.value !== state || this.oauthState.expiresAt < Date.now())
      throw new Error('INVALID_OAUTH_STATE');
    this.oauthState = null;
    const generation = this.generation;
    const response = await this.request('https://www.donationalerts.com/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.config.value.daClientId,
        client_secret: this.config.value.daClientSecret,
        redirect_uri: callback,
        code,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await oauthObject(response);
    if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
    if (!response.ok || !string(body.access_token)) throw new Error(`DA_OAUTH_HTTP_${response.status}`);
    if (!string(body.refresh_token)) throw new Error('DA_OAUTH_REFRESH_REQUIRED');
    this.config.value.daAccessToken = string(body.access_token);
    this.config.value.daRefreshToken = string(body.refresh_token);
    await this.config.save();
    if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
    await this.start();
  }
  private async refresh(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    const generation = this.generation;
    this.refreshPromise = (async () => {
      const c = this.config.value;
      if (!c.daRefreshToken || !c.daClientId || !c.daClientSecret) throw new Error('DA_LOGIN_REQUIRED');
      const response = await this.request('https://www.donationalerts.com/oauth/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: c.daRefreshToken,
          client_id: c.daClientId,
          client_secret: c.daClientSecret,
          scope: 'oauth-user-show oauth-donation-subscribe oauth-donation-index',
        }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await oauthObject(response);
      if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
      if (!response.ok)
        throw new Error(
          response.status === 400 || response.status === 401
            ? 'DA_REAUTH_REQUIRED'
            : `DA_OAUTH_HTTP_${response.status}`,
        );
      if (!string(body.access_token)) throw new Error('DA_OAUTH_INVALID_TOKEN');
      c.daAccessToken = string(body.access_token);
      if (string(body.refresh_token)) c.daRefreshToken = string(body.refresh_token);
      await this.config.save();
    })();
    try {
      await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }
  private async api(path: string, init: RequestInit = {}, retried = false): Promise<unknown> {
    const generation = this.generation;
    const task = this.httpTail.then(async () => {
      if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
      const wait = 1100 - (Date.now() - this.lastRequest);
      if (wait > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          this.cancelWait = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        delete this.cancelWait;
      }
      if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
      this.lastRequest = Date.now();
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${this.config.value.daAccessToken}`);
      return this.request(`https://www.donationalerts.com/api/v1/${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(15000),
      });
    });
    this.httpTail = task.then(
      () => {},
      () => {},
    );
    const response = await task;
    if (!response.ok || generation !== this.generation) discardResponse(response);
    if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
    if (response.status === 401 && !retried) {
      await this.refresh();
      if (generation !== this.generation) throw new Error('DA_AUTH_CANCELLED');
      return this.api(path, init, true);
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) : 60;
      this.lastRequest = Date.now() + delay * 1000;
      throw new Error('DA_RATE_LIMIT');
    }
    if (!response.ok) throw new Error(`DA_HTTP_${response.status}`);
    return parse(await response.text());
  }
  async start(): Promise<void> {
    await this.stop();
    if (!this.config.value.daAccessToken) {
      this.status = {
        state: 'disconnected',
        detail: 'Не подключён',
        capabilities: {},
      };
      return;
    }
    this.stopped = false;
    const generation = this.generation;
    this.status.state = 'connecting';
    this.status.detail = 'Подключение…';
    try {
      const profile = object(object(await this.api('user/oauth')).data);
      if (this.stopped || generation !== this.generation) return;
      this.recipient = String(profile.id);
      this.status.account = string(profile.name);
      if (!/^\d+$/.test(this.recipient)) throw new Error('DA_INVALID_RECIPIENT');
      this.connect(string(profile.socket_connection_token), generation);
      if (this.config.value.daUtcOffsetMinutes !== null)
        await this.db.call('resolveDonationTimes', DA_API_UTC_OFFSET_MINUTES);
      if (this.stopped || generation !== this.generation) return;
      // REST remains useful if realtime permission/protocol fails. State exposes each capability.
      void this.scanHistory(true).catch((error) => this.report(error));
      this.history = setInterval(() => {
        void this.scanHistory(true).catch((error) => this.report(error));
      }, 60000);
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      this.report(error);
      this.schedule();
    }
  }
  private connect(token: string, generation: number): void {
    const socket = this.socketFactory('wss://centrifugo.donationalerts.com/connection/websocket', {
      maxPayload: 1048576,
    });
    this.socket = socket;
    const deadline = setTimeout(() => {
      this.status.capabilities.realtime = 'Таймаут рукопожатия';
      socket.terminate();
    }, 20000);
    let subscribed = false;
    let lastSeen = Date.now();
    const touch = () => {
      lastSeen = Date.now();
    };
    // After subscribe, ping and reconnect if the socket goes silent.
    const liveness = setInterval(() => {
      if (this.stopped || generation !== this.generation) return;
      if (Date.now() - lastSeen > 45_000) {
        this.status.capabilities.realtime = 'тихо';
        socket.terminate();
        return;
      }
      try {
        socket.ping();
      } catch {
        /* close handler schedules reconnect */
      }
    }, 15_000);
    socket.on('open', () => socket.send(JSON.stringify({ params: { token }, id: 1 })));
    socket.on('pong', touch);
    socket.on('message', (frame) => {
      if (this.stopped || generation !== this.generation || socket !== this.socket) return;
      touch();
      void (async () => {
        for (const line of frame.toString().split('\n').filter(Boolean)) {
          const message = object(parse(line));
          if (message.error) throw new Error('DA_CENTRIFUGO_ERROR');
          const result = message.result && typeof message.result === 'object' ? object(message.result) : {};
          if (result.client && !subscribed) {
            const channel = `$alerts:donation_${this.recipient}`;
            const response = object(
              await this.api('centrifuge/subscribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  channels: [channel],
                  client: string(result.client),
                }),
              }),
            );
            if (this.stopped || generation !== this.generation) return;
            const subscriptions = Array.isArray(response.channels) ? response.channels : [];
            const selected = subscriptions.map(object).find((row) => row.channel === channel);
            if (!selected) throw new Error('DA_CHANNEL_TOKEN_MISSING');
            subscribed = true;
            socket.send(
              JSON.stringify({
                params: { channel, token: string(selected.token) },
                method: 1,
                id: 2,
              }),
            );
          } else if (
            subscribed &&
            ((result.type !== undefined && String(result.type) === '1') || String(message.id) === '2')
          ) {
            clearTimeout(deadline);
            this.status.capabilities.realtime = 'подключено';
            this.status.state = 'connected';
            this.status.detail = 'Сбор донатов включён';
          }
          const donation = findDonation(message);
          if (donation) {
            await this.importDonation(donation, 'centrifugo', generation);
          }
        }
      })().catch((error) => {
        if (!this.stopped && generation === this.generation) this.report(error);
      });
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      clearInterval(liveness);
      if (!this.stopped && generation === this.generation) {
        this.status.capabilities.realtime = 'отключено';
        this.schedule();
      }
    });
    socket.on('error', () => {
      if (this.stopped || generation !== this.generation || socket !== this.socket) return;
      this.status.capabilities.realtime = 'Ошибка WebSocket';
    });
  }
  private async importDonation(
    raw: unknown,
    transport: 'rest' | 'centrifugo',
    generation: number,
    known?: ImportState | null,
  ): Promise<{ inserted: boolean; known: boolean } | null> {
    const valid = () => !this.stopped && generation === this.generation;
    if (!valid()) return null;
    const id = donationId(raw);
    if (known === undefined) {
      const states = await this.db.call('donationImportStates', this.recipient, /^\d+$/.test(id) ? [id] : []);
      if (!valid()) return null;
      known = states.find((row) => row.id === id) ?? null;
    }
    if (known && !known.needsImport) return { inserted: false, known: true };
    try {
      const event = normalizeDonation(raw, this.recipient, transport);
      let result: { inserted: boolean } | null;
      if (transport === 'centrifugo') {
        const active = await this.db.call('activeLogicalStream');
        if (!valid()) return null;
        result =
          active && event.occurredAtMs === null
            ? await this.db.call('ingestLiveDonation', event, string(active.id), true)
            : await this.db.call('ingest', event);
      } else result = await this.db.call('ingest', event);
      if (!valid()) return null;
      if (result === null) {
        result = await this.db.call('ingest', event);
        if (!valid()) return null;
      }
      if (result?.inserted) this.status.lastEventAt = Date.now();
      return { inserted: result?.inserted ?? false, known: false };
    } catch (error) {
      if (!valid()) return null;
      const serialized = stringify(raw);
      if (serialized)
        await this.db.call(
          'saveDonationImportFailure',
          this.recipient,
          serialized,
          (error as Error).message,
          Date.now(),
        );
      if (!valid()) return null;
      throw error;
    }
  }
  async scanHistory(recent = false, waitForTurn = !recent): Promise<ImportResult | void> {
    const generation = this.generation;
    while (this.scanTask) {
      if (!waitForTurn) return;
      await this.scanTask;
    }
    if (this.stopped || generation !== this.generation) return;
    const task = this.scanHistoryNow(recent);
    this.scanTask = task;
    try {
      return await task;
    } finally {
      if (this.scanTask === task) this.scanTask = null;
    }
  }
  private async scanHistoryNow(recent: boolean): Promise<ImportResult | void> {
    if (this.stopped) return;
    const generation = this.generation;
    this.status.capabilities.history = 'Импорт…';
    try {
      if (this.stopped || generation !== this.generation) return;
      let complete = false;
      const unsupported = new Set<string>();
      const recordFailure = (error: unknown, raw: unknown) => {
        if (!(error instanceof Error) || error.message !== 'UNSUPPORTED_CURRENCY') return;
        const code = string(object(raw).currency);
        if (/^[A-Z]{3}$/.test(code)) unsupported.add(code);
      };
      let cutoff: number | null = null,
        lastProviderTime = Infinity,
        ordered = true;
      const pending = await this.db.call('pendingDonationImports', this.recipient);
      if (this.stopped || generation !== this.generation) return;
      for (const row of pending) {
        let raw: unknown;
        try {
          raw = parse(row.serialized);
          const result = await this.importDonation(raw, 'rest', generation);
          if (!result) return;
          await this.db.call('removePendingDonation', this.recipient, row.id);
          if (this.stopped || generation !== this.generation) return;
        } catch (error) {
          if (this.stopped || generation !== this.generation) return;
          recordFailure(error, raw);
        }
      }
      for (let page = 1; page <= 1000 && !this.stopped && generation === this.generation; page++) {
        const response = object(await this.api(`alerts/donations?page=${page}`));
        if (this.stopped || generation !== this.generation) return;
        if (!Array.isArray(response.data)) throw new Error('INVALID_DA_HISTORY');
        const ids = [...new Set(response.data.map(donationId).filter((id) => /^\d+$/.test(id)))];
        const states = new Map<string, ImportState>();
        for (let offset = 0; offset < ids.length; offset += 2000) {
          for (const state of await this.db.call(
            'donationImportStates',
            this.recipient,
            ids.slice(offset, offset + 2000),
          ))
            states.set(state.id, state);
          if (this.stopped || generation !== this.generation) return;
        }
        // Early stopping is safe only while the observed provider dates descend.
        for (const raw of response.data) {
          let at: number | null = null;
          try {
            at = parseDonationTime(
              raw && typeof raw === 'object' ? String((raw as Record<string, unknown>).created_at ?? '') : '',
              DA_API_UTC_OFFSET_MINUTES,
            );
          } catch {
            /* An unknown order requires a full scan. */
          }
          if (at === null || at > lastProviderTime) ordered = false;
          if (at !== null) lastProviderTime = at;
          const known = states.get(donationId(raw));
          if (recent && cutoff === null && known && !known.needsImport && known.occurredAtMs !== null)
            cutoff = Math.max(0, known.occurredAtMs - 48 * 3600000);
        }
        for (const raw of response.data) {
          try {
            const result = await this.importDonation(raw, 'rest', generation, states.get(donationId(raw)) ?? null);
            if (!result || this.stopped || generation !== this.generation) return;
          } catch (error) {
            recordFailure(error, raw);
            console.error('DA history row skipped', error instanceof Error ? error.message : error);
          }
        }
        const links = response.links ? object(response.links) : {};
        if (links.next === null) {
          complete = true;
          break;
        }
        if (!string(links.next)) throw new Error('DA_PAGINATION_UNKNOWN');
        if (recent && ordered && cutoff !== null && lastProviderTime < cutoff) {
          complete = true;
          break;
        }
      }
      const skippedRows = await this.db.call('pendingDonationImportCount', this.recipient);
      if (this.stopped || generation !== this.generation) return;
      this.status.lastSyncAt = Date.now();
      const history = complete
        ? skippedRows
          ? `Импорт неполный: пропущено записей ${skippedRows}` +
            (unsupported.size ? `. Валюта не поддерживается — ${[...unsupported].join(', ')}` : '')
          : 'Импорт доступных страниц завершён'
        : 'Импорт неполный (лимит/остановка)';
      this.status.capabilities.history = history;
      if (this.status.state !== 'connected') {
        this.status.state = 'degraded';
        this.status.detail = 'REST работает; realtime не подтверждён';
      }
      return { ok: complete && skippedRows === 0, history, pending: skippedRows };
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      this.status.capabilities.history = 'Ошибка импорта';
      throw error;
    }
  }
  private report(error: unknown): void {
    this.status.detail = error instanceof Error ? error.message : 'DA_ERROR';
    const reauth = ['DA_REAUTH_REQUIRED', 'DA_LOGIN_REQUIRED'].includes(this.status.detail);
    this.status.state = reauth ? 'error' : 'degraded';
    if (reauth) void this.stop();
  }
  private schedule(): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.start();
    }, 30000);
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.oauthState = null;
    ++this.generation;
    this.cancelWait?.();
    if (this.retry) clearTimeout(this.retry);
    if (this.history) clearInterval(this.history);
    this.retry = this.history = null;
    this.socket?.close();
    this.socket = null;
  }
  async disconnect(): Promise<void> {
    await this.stop();
    this.config.value.daAccessToken = '';
    this.config.value.daRefreshToken = '';
    await this.config.save();
    this.status = {
      state: 'disconnected',
      detail: 'Не подключён',
      capabilities: {},
    };
  }
}
