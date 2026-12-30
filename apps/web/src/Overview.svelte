<script lang="ts">
  import { durationLabel, withSupplementaryChat } from './audience-ranking';
  import CurrentChatParticipants from './CurrentChatParticipants.svelte';
  import { dateTime } from './format';
  import { missingTwitchPresence } from './presence-quality';
  import ActionMenu from './ActionMenu.svelte';
  import SectionTabs from './SectionTabs.svelte';
  import { untrack } from 'svelte';
  import { screenData } from './screen-data';
  import { cachedAnalytics, loadAnalytics, readAnalyticsSnapshot, streamQuery } from './analytics-cache';
  import { ConnectionError } from './request';
  import StreamDonations from './StreamDonations.svelte';
  import RecentEvents from './RecentEvents.svelte';
  import Insights from './Insights.svelte';
  import Following from './Following.svelte';
  import Help from './Help.svelte';
  import { chartMetrics, type ChartMetric } from './chart-series';
  import AudienceChart from './AudienceChart.svelte';
  import AudienceRanking from './AudienceRanking.svelte';
  import { compactStreamRange as streamRange } from './stream-time';
  import type { Session } from './api';
  import { api, getProfile, money, type Summary } from './api';
  let {
    donationConnection,
    section = '',
    profile,
    twitchIntervalTime = 'clock',
    attendanceRevision = 0,
    ready,
    reportRevision,
    waitForVersion,
    onSection,
    summary,
    sessionFilter = '',
    onPerson,
    session,
    changed,
    onStream,
  }: {
    donationConnection: string;
    section?: string;
    profile: string;
    twitchIntervalTime?: 'clock' | 'elapsed';
    attendanceRevision?: number;
    ready: boolean;
    reportRevision: number;
    waitForVersion: () => Promise<void>;
    onSection: (section: string) => void;
    summary: Summary;
    sessionFilter?: string;
    connect: () => void;
    onPerson: (id: string) => void;
    session?: Session | undefined;
    changed: () => Promise<void>;
    onStream: (id: string) => void;
  } = $props();
  let audienceData = $state.raw<any>(null),
    audienceError = $state(''),
    audienceBusy = $state(false);
  let retry = $state(0);
  let audienceMetric = $state<ChartMetric>('viewers');
  const viewersOnly = $derived(!!audienceData?.viewersOnly);
  const chartReady = $derived(
    audienceData && (!viewersOnly || ['viewers', 'twitchViewers', 'youtubeViewers'].includes(audienceMetric)),
  );
  const viewerMetrics = $derived(audienceData?.streamComparison?.[0]?.viewers);
  const viewers = $derived(
    viewerMetrics
      ? {
          mean: viewerMetrics.known?.mean ?? viewerMetrics.all.mean,
          peak: viewerMetrics.known?.peak ?? viewerMetrics.all.peak,
        }
      : session
        ? { mean: session.viewerKnownMean ?? session.viewerMean, peak: session.viewerKnownPeak ?? session.viewerPeak }
        : undefined,
  );
  const missingPresence = $derived(missingTwitchPresence(audienceData?.timeline ?? []));
  function loadResolution() {
    try {
      const saved = Number(localStorage.getItem(`sp-stream-resolution-${getProfile()}`));
      return [1, 5, 15].includes(saved) ? saved : 5;
    } catch {
      return 5;
    }
  }
  let resolution = $state(loadResolution());
  function setResolution(value: number) {
    resolution = value;
    try {
      localStorage.setItem(`sp-stream-resolution-${getProfile()}`, String(value));
    } catch {
      /* Preferences are optional. */
    }
  }
  let supplemental = $state<Array<{ id: string; name: string; accountName: string; messages: number }>>([]);
  const participants = $derived(withSupplementaryChat(audienceData?.audience ?? [], supplemental));
  const live = $derived(session?.ended_at_ms === null);
  const streamDurationMs = $derived(
    session?.durationMs ?? (session ? (session.ended_at_ms ?? Date.now()) - session.started_at_ms : 0),
  );
  type Clip = { id: string; positionSeconds: number; seconds: number; url: string | null };
  type ClipState = { activeStreamId: string | null; clips: Clip[] };
  let clipState = $state<ClipState>({ activeStreamId: null, clips: [] });
  let clipBusy = $state(false),
    clipMessage = $state(''),
    clipError = $state(false);
  let clipRequest: { id: string; streamId: string } | undefined;
  let refreshClips: (() => Promise<void>) | undefined;
  const canClip = $derived(live && clipState.activeStreamId !== null);
  const hasClips = $derived(canClip || clipState.clips.length > 0);
  function clipTime(seconds: number) {
    return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
  }
  $effect(() => {
    const id = sessionFilter,
      profile = getProfile(),
      isLive = live;
    if (!id || !ready) return;
    const controller = new AbortController();
    let sequence = 0;
    const poll = async () => {
      const current = ++sequence;
      try {
        const next = await api<ClipState>(
          `sessions/${encodeURIComponent(id)}/clips`,
          undefined,
          controller.signal,
          profile,
        );
        if (!controller.signal.aborted && current === sequence) clipState = next;
      } catch {
        /* Keep the last successful read during a temporary outage. */
      }
    };
    refreshClips = poll;
    void poll();
    const timer = setInterval(
      () => {
        if (!document.hidden) void poll();
      },
      isLive ? 15_000 : 30_000,
    );
    return () => {
      controller.abort();
      clearInterval(timer);
      refreshClips = undefined;
    };
  });
  async function saveClip() {
    const streamId = clipState.activeStreamId;
    if (clipBusy || !canClip || !streamId) return;
    clipBusy = true;
    clipMessage = '';
    clipError = false;
    const id = sessionFilter,
      profile = getProfile();
    try {
      const result = await api<{ positionSeconds: number }>(
        `sessions/${encodeURIComponent(id)}/clips`,
        clipRequest?.streamId === streamId ? clipRequest : (clipRequest = { id: crypto.randomUUID(), streamId }),
        undefined,
        profile,
      );
      clipRequest = undefined;
      clipMessage = `Сохранено · ${clipTime(result.positionSeconds)}`;
      void refreshClips?.();
    } catch (error) {
      clipError = true;
      if ((error as Error).message === 'TWITCH_STREAM_OFFLINE') {
        clipState = { ...clipState, activeStreamId: null };
        clipRequest = undefined;
        clipMessage = 'Эфир Twitch завершён.';
      } else clipMessage = 'Не удалось подтвердить сохранение. Нажмите «Клип» ещё раз, чтобы повторить.';
    } finally {
      clipBusy = false;
    }
  }
  const tabs = $derived([
    ['summary', 'Итоги'],
    ['people', 'Участники'],
    ...(live ? [['current', 'Текущие зрители']] : []),
    ['events', 'События'],
    ...(hasClips ? [['clips', 'Клипы']] : []),
  ] as [string, string][]);
  let activeTab = $state('summary');
  $effect(() => {
    activeTab = tabs.some(([id]) => id === section) ? section : 'summary';
  });
  const decimal = (n: number) => n.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  let metadata = $state<Array<{ at: number; title: string; categoryName: string }>>([]);
  function loadMetadata(current: string, id: number, signal: AbortSignal) {
    type TitleHistory = Array<{ at: number; title: string; categoryName: string }>;
    const applyMetadata = (history: TitleHistory) => {
      if (id === audienceRequest)
        metadata = history.filter(
          (row, i) => !i || row.title !== history[i - 1]!.title || row.categoryName !== history[i - 1]!.categoryName,
        );
    };
    void screenData<TitleHistory>(
      `sessions/${current}/metadata`,
      'streamFacts:' + current,
      signal,
      false,
      applyMetadata,
    )
      .then(applyMetadata)
      .catch(() => {});
  }
  const needsAudience = $derived(activeTab === 'summary' || activeTab === 'people');
  let audienceRequest = 0,
    lastAudienceSession = '';
  $effect(() => {
    const current = sessionFilter,
      loadAudience = needsAudience;
    void reportRevision;
    void retry;
    return untrack(() => {
      if (current === lastAudienceSession && (document.hidden || !navigator.onLine)) return;
      const id = ++audienceRequest;
      audienceBusy = audienceData === null;
      audienceError = '';
      if (current !== lastAudienceSession) {
        audienceData = null;
        metadata = [];
        supplemental = [];
        lastAudienceSession = current;
      }
      if (!current) {
        audienceData = null;
        audienceBusy = false;
        return;
      }
      if (!loadAudience) {
        audienceBusy = false;
        return;
      }
      const query = streamQuery(current);
      audienceData = cachedAnalytics(getProfile(), query) ?? audienceData;
      audienceBusy = audienceData === null;
      const controller = new AbortController();
      const profile = getProfile();
      let fresh = false;
      void readAnalyticsSnapshot(profile, query).then((entry) => {
        if (id === audienceRequest && !fresh && entry && audienceData === null) {
          audienceData = entry.value;
          audienceBusy = false;
        }
      });
      const showPreview = (preview: any) => {
        if (id === audienceRequest && audienceData === null) {
          audienceData = preview;
          audienceBusy = false;
        }
      };
      void loadAnalytics(profile, query, false, controller.signal, {
        preview: audienceData ? undefined : showPreview,
        waitForVersion,
      })
        .then((result) => {
          fresh = true;
          if (id === audienceRequest) audienceData = result;
        })
        .catch((error) => {
          if (id === audienceRequest && (!audienceData || viewersOnly))
            audienceError =
              error instanceof ConnectionError
                ? 'Не удалось загрузить участников и график. Проверьте соединение и повторите обновление.'
                : (error as Error).message;
        })
        .finally(() => {
          if (id === audienceRequest) audienceBusy = false;
        });
      loadMetadata(current, id, controller.signal);
      return () => {
        audienceRequest++;
        controller.abort();
      };
    });
  });
  $effect(() => {
    const current = sessionFilter;
    void summary;
    if (!current || activeTab !== 'people' || document.hidden) return;
    const controller = new AbortController();
    type Supplement = Array<{ id: string; name: string; accountName: string; messages: number }>;
    const applySupplement = (extra: Supplement) => {
      if (!controller.signal.aborted) supplemental = extra;
    };
    void screenData<Supplement>(
      `sessions/${encodeURIComponent(current)}/supplementary-chat`,
      'streamFacts:' + current,
      controller.signal,
      false,
      applySupplement,
    )
      .then(applySupplement)
      .catch(() => {});
    return () => controller.abort();
  });
</script>

{#if session}<section class="stream-facts">
    <div class="stream-title-row"
      ><h1>{session.primaryTitle || 'Без названия'}</h1><ActionMenu
        variant="metadata-menu"
        label="История названий и категорий"
        >{#snippet children()}
          {#each session.breaks ?? [] as pause}<p class="small">Перерыв: {streamRange(pause.from, pause.to)} МСК</p
            >{/each}
          {#each [...metadata].sort((a, b) => b.at - a.at) as row}<p class="small"
              >{dateTime(row.at)}{row.categoryName && row.categoryName !== 'Категория неизвестна'
                ? ` · ${row.categoryName}`
                : ''} · {row.title || 'Без названия'}</p
            >{:else}<p class="small muted">Нет сохранённых метаданных.</p>{/each}
        {/snippet}</ActionMenu
      ></div
    >
    <p class="stream-meta"
      >{[
        `${streamRange(session.started_at_ms, session.ended_at_ms)} МСК`,
        [
          ...new Set(metadata.map((row) => row.categoryName).filter((name) => name && name !== 'Категория неизвестна')),
        ].join(' · '),
        session.platforms?.map((p) => (p === 'twitch' ? 'Twitch' : 'YouTube')).join(' + '),
      ]
        .filter(Boolean)
        .join(' · ')}</p
    >
  </section>{/if}
{#if ready}<section class="stream-kpis" class:secondary-view={activeTab !== 'summary'} aria-label="Итоги эфира">
    {#if session}<div><span>Длительность</span><strong>{durationLabel(streamDurationMs / 60000)}</strong></div>{/if}
    <div
      ><span>Средние зрители</span><strong
        ><span class="kpi-number">{viewers?.mean != null ? decimal(viewers.mean) : audienceBusy ? '…' : '—'}</span
        ></strong
      ></div
    >
    <div
      ><span>Пик зрителей</span><strong>{viewers?.peak != null ? viewers.peak : audienceBusy ? '…' : '—'}</strong></div
    >
    {#if summary.donations > 0}<div
        ><span>Донаты</span><strong
          >{Object.keys(summary.totals).length
            ? Object.entries(summary.totals)
                .map(([c, a]) => money(a, c))
                .join(' · ')
            : '—'}</strong
        ></div
      >{/if}
    <div><span>Сообщения</span><strong>{summary.messages.toLocaleString('ru-RU')}</strong></div>
    {#if canClip}<button type="button" class="outline clip-button" disabled={clipBusy} onclick={saveClip}
        >{clipBusy ? 'Сохраняем…' : 'Клип'}</button
      >{/if}
  </section>
  {#if clipMessage}<p class="small clip-message" class:clip-error={clipError} role="status">{clipMessage}</p>{/if}
  <SectionTabs
    items={tabs}
    compact={{ current: 'В чате' }}
    bind:value={activeTab}
    onchange={() => onSection(activeTab)}
    label="Разделы эфира"
    panelId="stream-tabpanel"
  />{/if}
<div
  id="stream-tabpanel"
  role="tabpanel"
  aria-label={activeTab === 'summary'
    ? 'Итоги'
    : activeTab === 'people'
      ? 'Участники'
      : activeTab === 'current'
        ? 'Текущие зрители'
        : activeTab === 'clips'
          ? 'Клипы'
          : 'События'}
>
  {#if activeTab === 'summary'}
    <section class="panel series-panel">
      <header
        ><h2
          >Зрители и чат <Help
            id="stream-presence"
            label="Об аудитории стрима"
            text="Счётчик зрителей поступает от площадки и включает зрителей без сообщений. Ники в чате — не подтверждение просмотра видео. Список составляется по опросам Twitch и сообщениям YouTube. Нажмите столбец для детализации; пропуски замеров не заменяются нулём."
          /></h2
        ></header
      >
      <div class="stream-chart-toolbar">
        <select aria-label="Показатель графика стрима" bind:value={audienceMetric}
          >{#each chartMetrics as choice}<option value={choice.value}>{choice.label}</option>{/each}</select
        >
        <div class="period-chips" role="group" aria-label="Детализация графика"
          >{#each [1, 5, 15] as step}<button
              class:active={resolution === step}
              aria-pressed={resolution === step}
              onclick={() => setResolution(step)}>{step} мин</button
            >{/each}</div
        >
      </div>
      {#if audienceError}<p class="notice error" role="alert"
          >{audienceError} <button class="outline small" onclick={() => retry++}>Повторить</button></p
        >{/if}
      {#if chartReady}
        <AudienceChart
          points={audienceData.timeline}
          audience={audienceData.audience ?? []}
          participantStatus={viewersOnly ? (audienceError ? 'Участники недоступны' : 'Загружаем участников…') : ''}
          metric={audienceMetric}
          {resolution}
          showResolution={false}
          showRegulars={true}
          {onPerson}
        />
      {:else if !audienceError}<p class="empty-small" role="status"
          >{audienceBusy || viewersOnly ? 'Загружаем график…' : 'Выберите стрим'}</p
        >{/if}
    </section>

    {#if ready}<Insights sessionId={sessionFilter} refreshToken={summary} {onPerson} {onStream} />
      {#if sessionFilter}<StreamDonations
          {onStream}
          connection={donationConnection}
          sessionId={sessionFilter}
          {onPerson}
          {changed}
        /><Following hideEmpty sessionId={sessionFilter} {onPerson} />{/if}{/if}
  {:else if activeTab === 'current' && live}
    <CurrentChatParticipants sessionId={sessionFilter} {onPerson} />
  {:else if activeTab === 'people'}
    {#if audienceError}<p class="notice error" role="alert">{audienceError}</p>{:else if audienceBusy || viewersOnly}<p
        role="status">Загружаем участников…</p
      >{:else}
      {#if missingPresence}<p class="notice" role="status"
          >Сообщения Twitch сохранены, но данных о присутствии участников нет. Время в чате недоступно: прочерк не
          означает отсутствие человека.</p
        >{/if}
      {#key twitchIntervalTime === 'elapsed' && session ? JSON.stringify([profile, session.id]) : 'clock'}
        <AudienceRanking
          people={participants}
          timing={twitchIntervalTime === 'elapsed' && session
            ? { profile, sessionId: session.id, live, revision: attendanceRevision }
            : undefined}
          {onPerson}
          onClassificationChange={changed}
          showIntervals
          {missingPresence}
          streamStart={session?.started_at_ms ?? 0}
          streamEnd={session?.ended_at_ms ?? Date.now()}
          {streamDurationMs}
        />
      {/key}
    {/if}
  {:else if activeTab === 'clips'}
    <section aria-label="Клипы">
      <ul class="clip-list">
        {#each clipState.clips as clip (clip.id)}
          <li
            ><span>{clipTime(clip.positionSeconds)}</span>
            {#if clip.url}<a
                href={clip.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Открыть запись с ${clipTime(clip.seconds)}`}>С {clipTime(clip.seconds)} ↗</a
              >
            {:else}<small class="muted">Запись пока недоступна</small>{/if}
          </li>
        {:else}<li class="muted">Клипов пока нет</li>{/each}
      </ul>
      <p class="small muted">Метки хранятся до 7 дней</p>
    </section>
  {:else if sessionFilter}<section class="panel"
      ><header><h2>События стрима · 7 дней</h2></header><div class="settings-body"
        ><RecentEvents sessionId={sessionFilter} {onPerson} /></div
      ></section
    >{/if}
</div>

<style>
  @media (max-width: 720px) {
    :global(.stream-page) .stream-kpis.secondary-view > div {
      display: none;
    }
    :global(.stream-page) .stream-kpis.secondary-view:has(.clip-button) {
      display: block;
    }
    :global(.stream-page) .stream-kpis.secondary-view .clip-button {
      width: 100%;
    }
    :global(.stream-page) .stream-kpis strong {
      font-size: clamp(18px, 5.6vw, 23px);
    }
  }
  .clip-button {
    align-self: center;
    justify-self: start;
    min-height: 44px;
    padding: 0 18px;
    color: var(--accent);
    border-color: var(--accent);
  }
  .clip-message {
    margin: 0;
    color: var(--teal);
  }
  .clip-error {
    color: var(--text);
  }
  .clip-list {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
    font-variant-numeric: tabular-nums;
  }
  .clip-list li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    border-bottom: 1px solid var(--border);
  }
  .clip-list a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
  }

  .stream-title-row {
    display: flex;
    gap: 16px;
    align-items: start;
  }
  .stream-title-row h1 {
    flex: 1;
    min-width: 0;
    font-size: 26px;
    line-height: 1.3;
    margin: 0 0 12px;
    overflow-wrap: anywhere;
  }
  .stream-meta {
    color: var(--muted);
    margin: 0 0 6px;
    font-size: 14px;
  }
  .series-panel > header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  @media (min-width: 1000px) {
    .stream-title-row h1 {
      font-size: 30px;
    }
  }
</style>
