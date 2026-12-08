<script lang="ts">
  import {
    attendanceIntervals,
    elapsedTime,
    recordingLink,
    type TwitchAttendanceRun,
    type TwitchRecording,
    type TwitchRecordingLookup,
  } from './twitch-attendance';
  import { onDestroy, untrack } from 'svelte';
  import Help from './Help.svelte';
  import PersonBot from './PersonBot.svelte';
  import { loadClassifications, type ClassificationState } from './classification';
  import { getProfile, getDataRevision, getServerRevision } from './api';
  import { classificationScope } from './classification-scope';
  import Icon from './Icon.svelte';
  import { platformClass } from './period';
  import {
    type RankPerson,
    presenceMinutes,
    rankTable,
    intervalRows,
    durationLabel,
    durationPercent,
    platformNicknames,
    intervalSource,
  } from './audience-ranking';
  import { intervalRange } from './stream-time';
  import { api, money } from './api';
  let {
    people,
    onPerson,
    showIntervals = false,
    missingPresence = false,
    streamStart = 0,
    streamEnd = 0,
    streamDurationMs = 0,
    timing,
    onClassificationChange,
  }: {
    onClassificationChange?: () => Promise<void>;
    people: RankPerson[];
    onPerson: (id: string) => void;
    showIntervals?: boolean;
    missingPresence?: boolean;
    streamStart?: number;
    streamEnd?: number;
    streamDurationMs?: number;
    timing?: { profile: string; sessionId: string; live: boolean; revision: string } | undefined;
  } = $props();
  const id = $props.id();
  let classificationProfile = '';
  let classificationStates = $state<Record<string, ClassificationState>>({}),
    classificationError = $state(''),
    classificationRefresh = $state(0);
  $effect(() => {
    const [profile, , , rows] = JSON.parse(classificationRequest) as [
      string,
      number,
      string,
      [string, boolean, boolean, boolean][],
    ];
    const ids = rows.map((row) => row[0]);
    void classificationRefresh;
    if (!onClassificationChange) return;
    if (classificationProfile !== profile) {
      classificationStates = {};
      classificationProfile = profile;
    }
    const controller = new AbortController();
    classificationError = '';
    void loadClassifications(ids, controller.signal, profile)
      .then((states) => {
        if (!controller.signal.aborted) {
          const next = { ...states };
          for (const [id, state] of Object.entries(classificationStates))
            if (next[id] && (state.pending || state.revision > next[id]!.revision)) next[id] = state;
          classificationStates = next;
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) classificationError = (error as Error).message;
      });
    return () => controller.abort();
  });
  async function classificationChanged() {
    await onClassificationChange?.();
  }
  let metric = $state('presence'),
    descending = $state(true),
    limit = $state(50),
    expanded = $state(new Set<string>()),
    viewport = $state(1024);
  const currencies = $derived([...new Set(people.flatMap((p) => Object.keys(p.donations ?? {})))].sort());
  const ranked = $derived(rankTable(people, metric, descending));
  const classificationRequest = $derived(
    classificationScope(
      getProfile(),
      getDataRevision(getProfile()),
      getServerRevision(getProfile(), 'classifications'),
      ranked.slice(0, limit),
    ),
  );
  const currencyColumns = $derived(viewport <= 720 ? [] : currencies);
  $effect(() => {
    void metric;
    limit = 50;
  });
  $effect(() => {
    void streamStart;
    limit = 50;
    expanded = new Set();
  });
  function sort(key: string) {
    if (metric === key) descending = !descending;
    else {
      metric = key;
      descending = true;
    }
  }
  const timingController = new AbortController();
  const timingRequests = new Map<string, { revision: string; live: boolean }>();
  let timingRuns = $state.raw<Record<string, TwitchAttendanceRun[]>>({});
  let recordings = $state.raw<TwitchRecording[]>([]);
  let timeNow = $state(Date.now());
  let recordingState:
    | {
        live: boolean;
        attempts: number;
        retryAt: number;
        status: TwitchRecordingLookup['status'] | 'loading';
      }
    | undefined;

  function loadRecordings() {
    if (!timing) return;
    const previous = recordingState?.live === timing.live ? recordingState : undefined;
    if (
      previous &&
      (!['pending', 'unavailable'].includes(previous.status) || previous.attempts >= 3 || Date.now() < previous.retryAt)
    )
      return;
    const request = {
      live: timing.live,
      attempts: (previous?.attempts ?? 0) + 1,
      retryAt: 0,
      status: 'loading',
    } as NonNullable<typeof recordingState>;
    recordingState = request;
    const finish = (value: TwitchRecordingLookup) => {
      if (timingController.signal.aborted || recordingState !== request) return;
      request.status = value.status;
      request.retryAt = Date.now() + 15_000;
      if (value.status !== 'unavailable') {
        timeNow = Date.now();
        recordings = value.recordings.filter(({ expires }) => expires > timeNow);
      }
    };
    void api<TwitchRecordingLookup>(
      `sessions/${encodeURIComponent(timing.sessionId)}/attendance-recordings`,
      undefined,
      timingController.signal,
      timing.profile,
    )
      .then(finish)
      .catch(() => finish({ status: 'unavailable', recordings: [] }));
  }

  function loadTiming(personId: string, scope: NonNullable<typeof timing>) {
    const prior = timingRequests.get(personId);
    if (prior?.revision === scope.revision && prior.live === scope.live) return;
    const request = { revision: scope.revision, live: scope.live };
    timingRequests.set(personId, request);
    // Don't present an earlier poll as the final/latest sighting while refreshing.
    if (timingRuns[personId]) {
      const next = { ...timingRuns };
      delete next[personId];
      timingRuns = next;
    }
    void api<TwitchAttendanceRun[]>(
      `sessions/${encodeURIComponent(scope.sessionId)}/attendance-timing/${encodeURIComponent(personId)}`,
      undefined,
      timingController.signal,
      scope.profile,
    )
      .then((runs) => {
        if (!timingController.signal.aborted && timingRequests.get(personId) === request)
          timingRuns = { ...timingRuns, [personId]: runs };
      })
      .catch(() => {
        if (timingRequests.get(personId) === request) timingRequests.delete(personId);
      });
  }

  $effect(() => {
    if (!timing || !expanded.size) return;
    const scope = { ...timing };
    const visible = ranked
      .slice(0, limit)
      .filter((person) => expanded.has(person.id) && person.intervals?.some(({ kind }) => kind === 'observed'));
    untrack(() => {
      for (const person of visible) loadTiming(person.id, scope);
      if (visible.length && recordingState?.live && !scope.live) loadRecordings();
    });
  });

  function checkRecordingTime() {
    timeNow = Date.now();
    if (recordings.some(({ expires }) => expires <= timeNow))
      recordings = recordings.filter(({ expires }) => expires > timeNow);
  }
  $effect(() => {
    const next = Math.min(...recordings.map(({ expires }) => expires).filter((at) => at > timeNow));
    if (!Number.isFinite(next)) return;
    const timeout = setTimeout(checkRecordingTime, Math.max(0, next - Date.now()));
    return () => clearTimeout(timeout);
  });
  onDestroy(() => timingController.abort());

  function toggle(person: RankPerson) {
    const next = new Set(expanded);
    if (next.has(person.id)) next.delete(person.id);
    else {
      next.add(person.id);
      if (timing && person.intervals?.some(({ kind }) => kind === 'observed')) loadRecordings();
    }
    expanded = next;
  }
  const arrow = (key: string) => (metric === key ? (descending ? ' ↓' : ' ↑') : '');
  const groups = (person: RankPerson) => {
    const rows = intervalRows(person.intervals ?? []);
    return [...new Set(rows.map((span) => span.kind))].map((kind) => rows.filter((span) => span.kind === kind));
  };
  const source = (kind: string, person: RankPerson) => {
    const label = intervalSource(kind, person.accounts);
    return [label.platform, label.nick, label.estimate ? 'оценка' : ''].filter(Boolean).join(' · ');
  };
</script>

<svelte:window bind:innerWidth={viewport} onfocus={checkRecordingTime} />
<section class="panel audience-ranking" aria-label="Рейтинг участников">
  <header
    ><h2>Участники чата</h2><Help
      id={`${id}-help`}
      label="О времени участников"
      text="Время в эфире объединяет интервалы Twitch и YouTube без двойного подсчёта пересечений. Twitch — наблюдаемое присутствие в чате, YouTube — оценка по сообщениям. Площадки не раскрывают персональное время просмотра видео. Нажмите время или стрелку рядом, чтобы раскрыть интервалы. Пауза означает отсутствие сохранённых сигналов площадки, а не подтверждённый уход зрителя. Среднее число участников считается по всей длительности эфира; пропуски наблюдений могут его занижать."
    /></header
  >
  {#if timing}
    <p class="timing-note"
      >Время Twitch — по проверкам чата. Начало приблизительное, конец — последнее обнаружение, не точный уход. ≈ —
      только округлённая граница интервала.</p
    >
  {/if}
  {#if currencies.length}<div class="phone-donation-sort" aria-label="Сортировка по донатам"
      >{#each currencies as currency}<button
          class="text-button"
          aria-label={`Донаты, ${currency}${arrow(`donation:${currency}`)}`}
          aria-pressed={metric === `donation:${currency}`}
          onclick={() => sort(`donation:${currency}`)}>Донаты · {currency}{arrow(`donation:${currency}`)}</button
        >{/each}</div
    >{/if}
  {#if classificationError}<p class="notice error" role="alert"
      >{classificationError} <button class="text-button" onclick={() => classificationRefresh++}>Повторить</button></p
    >{/if}
  <div class="table-scroll"
    ><table>
      <thead
        ><tr>
          <th scope="col" aria-sort={metric === 'name' ? (descending ? 'descending' : 'ascending') : 'none'}
            ><button onclick={() => sort('name')}>Участник{arrow('name')}</button></th
          >
          <th
            scope="col"
            class:with-disclosure={showIntervals}
            aria-sort={metric === 'presence' ? (descending ? 'descending' : 'ascending') : 'none'}
            ><button aria-label={`Время в чате${arrow('presence')}`} onclick={() => sort('presence')}
              ><span class="desktop-label">Время в чате</span><span class="phone-label">В чате</span>{arrow(
                'presence',
              )}</button
            ></th
          >
          <th scope="col" aria-sort={metric === 'messages' ? (descending ? 'descending' : 'ascending') : 'none'}
            ><button aria-label={`Сообщения${arrow('messages')}`} onclick={() => sort('messages')}
              ><span class="desktop-label">Сообщения</span><span class="phone-label">Сообщ.</span>{arrow(
                'messages',
              )}</button
            ></th
          >
          {#each currencyColumns as currency}<th
              scope="col"
              class="donation-column"
              aria-sort={metric === `donation:${currency}` ? (descending ? 'descending' : 'ascending') : 'none'}
              ><button onclick={() => sort(`donation:${currency}`)}
                >Донаты, {currency}{arrow(`donation:${currency}`)}</button
              ></th
            >{/each}
        </tr></thead
      >
      <tbody
        >{#each ranked.slice(0, limit) as person (person.id)}
          {@const regionId = `${id}-intervals-${person.id}`}
          {@const hasIntervals = showIntervals && !!person.intervals?.length}
          {@const minutes = presenceMinutes(person)}
          {@const timeUnknown =
            person.youtubeSecondary ||
            (missingPresence && person.accounts?.some((a) => a.source === 'twitch') && minutes === 0)}
          {@const percent = timeUnknown ? null : durationPercent(minutes, streamDurationMs / 60000)}
          <tr
            class="participant-row"
            class:expanded={expanded.has(person.id) && hasIntervals}
            class:bot-person={classificationStates[person.id]
              ? classificationStates[person.id]!.manualBot || classificationStates[person.id]!.knownBot
              : person.is_bot}
            class:human-person={classificationStates[person.id]
              ? classificationStates[person.id]!.manualHuman || classificationStates[person.id]!.automaticHuman
              : person.is_human}
          >
            <td
              ><div class="participant-name-line"
                ><button
                  class={`text-button person-name ${platformClass(person.accounts?.map((a) => a.source))}`}
                  class:youtube-secondary={person.youtubeSecondary}
                  class:with-nicks={platformNicknames(person).length > 0}
                  title={person.name}
                  onclick={() => onPerson(person.id)}>{person.name}</button
                >
                {#if onClassificationChange}<PersonBot
                    personId={person.id}
                    personName={person.name}
                    revision={classificationStates[person.id]?.revision ?? 0}
                    state={classificationStates[person.id] ?? null}
                    compact
                    onState={(state) => (classificationStates = { ...classificationStates, [person.id]: state })}
                    onChange={classificationChanged}
                  />{/if}</div
              >
              {#if platformNicknames(person).length}<div class="platform-nicks"
                  >{#each platformNicknames(person) as account}<span
                      class:twitch={account.source === 'twitch'}
                      class:youtube={account.source === 'youtube'}
                      class:youtube-secondary={account.secondary}
                      title={`${account.source === 'twitch' ? 'Twitch' : 'YouTube'} · ${account.name}`}
                      >{account.name}</span
                    >{/each}</div
                >{/if}
              {#if currencies.some((c) => BigInt(person.donations?.[c] ?? '0') !== 0n)}<div class="phone-donations"
                  >{#each currencies as c}{#if BigInt(person.donations?.[c] ?? '0') !== 0n}<span
                        >{money(person.donations![c]!, c)}</span
                      >{/if}{/each}</div
                >{/if}
            </td>
            <td class:with-disclosure={showIntervals}
              >{#if hasIntervals}<button
                  class="interval-toggle"
                  aria-label={`Интервалы ${person.name}`}
                  aria-expanded={expanded.has(person.id)}
                  aria-controls={expanded.has(person.id) ? regionId : undefined}
                  onclick={() => toggle(person)}
                  ><strong
                    >{timeUnknown ? '—' : durationLabel(minutes)}{#if percent !== null}<span class="duration-share">
                        {' '}({percent}%)</span
                      >{/if}</strong
                  ><Icon name="arrow" size={14} /></button
                >{:else}<strong class="plain-duration"
                  >{timeUnknown ? '—' : durationLabel(minutes)}{#if percent !== null}<span class="duration-share">
                      {' '}({percent}%)</span
                    >{/if}</strong
                >{/if}</td
            >
            <td class="message-count">{person.messages ?? 0}</td>
            {#each currencyColumns as currency}<td class="donation-column"
                >{BigInt(person.donations?.[currency] ?? '0') === 0n
                  ? '—'
                  : money(person.donations![currency]!, currency)}</td
              >{/each}
          </tr>
          {#if hasIntervals && expanded.has(person.id)}<tr class="interval-detail"
              ><td colspan={3 + currencyColumns.length}>
                <div id={regionId} role="region" aria-label={`Интервалы ${person.name}`} class="interval-list">
                  {#each groups(person) as spans}
                    <ul class="platform-intervals">
                      {#each spans as span, index}
                        {@const label = intervalSource(span.kind, person.accounts)}
                        <li class="interval-row">
                          <small
                            class="interval-source"
                            class:twitch={span.kind === 'observed'}
                            class:youtube={span.kind !== 'observed'}
                            class:repeated={index > 0}
                            title={source(span.kind, person)}
                            ><span class="desktop-label">{source(span.kind, person)}</span><span class="phone-label"
                              >{label.platform === 'Twitch' ? 'Twitch' : 'YT'}{label.estimate
                                ? ' · оценка'
                                : ''}{#if label.nick}<span class="phone-nick">{label.nick}</span>{/if}</span
                            ></small
                          >
                          {#if timing && span.kind === 'observed'}
                            <span class="elapsed-intervals">
                              {#each attendanceIntervals(span.from, span.to, timingRuns[person.id] ?? []) as points}
                                <span class="interval-range elapsed-range">
                                  {#each points as point, index}
                                    {@const label = elapsedTime(point.at, streamStart)}
                                    {@const link = recordingLink(point, recordings, timeNow)}
                                    {#if index > 0}<span aria-hidden="true"> — </span>{/if}
                                    {#if link}
                                      <a
                                        href={link.href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        aria-label={`${index === 0 ? 'Начало интервала' : 'Последнее обнаружение'}, ${label}, открыть запись Twitch`}
                                        onclick={(event) => {
                                          if (Date.now() >= link.expires) {
                                            event.preventDefault();
                                            checkRecordingTime();
                                          }
                                        }}>{label}</a
                                      >
                                    {:else if point.streamId}<span>{label}</span>
                                    {:else}<span aria-label={`Округлённая граница интервала, ${label}`}>≈{label}</span
                                      >{/if}
                                  {/each}
                                </span>
                              {/each}
                            </span>
                          {:else}
                            <span class="interval-range"
                              >{intervalRange(span.from, span.to, streamStart, streamEnd)}</span
                            >
                          {/if}
                          <strong
                            >{durationLabel((span.to - span.from) / 60000)}{#if span.gap > 0}<span
                                class="phone-gap"
                                title={`Пауза ${source(span.kind, person)} · ${durationLabel(span.gap / 60000)}`}
                              >
                                · пауза {durationLabel(span.gap / 60000)
                                  .replaceAll(' мин', 'м')
                                  .replaceAll(' ч', 'ч')}</span
                              >{/if}</strong
                          >
                          {#if span.gap > 0}<span
                              class="interval-gap"
                              title="Промежуток без сохранённых сигналов площадки"
                              >Пауза {span.kind === 'observed' ? 'Twitch' : 'YouTube'} · {durationLabel(
                                span.gap / 60000,
                              )}</span
                            >{/if}
                        </li>
                      {/each}
                    </ul>
                  {/each}
                </div>
              </td></tr
            >{/if}
        {:else}<tr
            ><td colspan={3 + currencyColumns.length} class="muted empty-ranking"
              >Нет сохранённых данных об участниках</td
            ></tr
          >{/each}</tbody
      >
    </table></div
  >
  {#if ranked.length > limit}<button class="outline small more" onclick={() => (limit += 50)}
      >Показать ещё ({ranked.length - limit})</button
    >{/if}
</section>

<style>
  header {
    gap: 12px;
  }
  h2 {
    margin-right: auto;
  }
  .table-scroll {
    overflow-x: auto;
    max-width: 100%;
  }
  table {
    width: 100%;
    border-collapse: collapse;
  }
  th,
  td {
    padding: 4px 12px;
    border-bottom: 1px solid var(--border);
    text-align: right;
    vertical-align: middle;
  }
  th:first-child,
  td:first-child {
    text-align: left;
  }
  th:first-child {
    width: 46%;
  }
  th {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
    font-weight: 400;
  }
  th button {
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    cursor: pointer;
    padding: 0;
    min-height: 44px;
  }
  td {
    font-size: 13px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .participant-name-line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .participant-name-line .person-name {
    flex: 1;
    min-width: 0;
  }
  .person-name {
    display: block;
    max-width: 100%;
    min-height: 44px;
    font-size: 14px;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .person-name.with-nicks {
    min-height: 30px;
    padding-top: 6px;
  }
  .platform-nicks {
    display: flex;
    flex-wrap: wrap;
    gap: 0 8px;
    padding-bottom: 6px;
    font-size: 11px;
    line-height: 14px;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .phone-nick {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .twitch {
    color: var(--twitch, #a970ff) !important;
  }
  .youtube {
    color: var(--youtube, #ff5959) !important;
  }
  .interval-toggle {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    min-height: 44px;
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: var(--text);
    white-space: nowrap;
  }
  .interval-toggle :global(svg) {
    transform: rotate(90deg);
    color: var(--muted);
    flex-shrink: 0;
  }
  .interval-toggle[aria-expanded='true'] :global(svg) {
    transform: rotate(-90deg);
    color: var(--accent);
  }
  .plain-duration {
    display: block;
    padding-block: 12px;
  }
  .duration-share {
    color: var(--muted);
    font-size: 0.85em;
    font-weight: 400;
  }
  .expanded > td {
    border-bottom: 0;
  }
  .interval-detail > td {
    padding: 0 12px 8px;
    white-space: normal;
  }
  th.with-disclosure button {
    margin-right: 22px;
  }
  td.with-disclosure .plain-duration {
    padding-right: 22px;
  }
  .interval-list {
    padding: 2px 0;
    display: grid;
    gap: 2px;
  }
  .platform-intervals {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 16px;
  }
  .interval-row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-height: 26px;
    font-size: 12px;
  }
  .interval-source {
    min-width: 116px;
    max-width: 280px;
    flex: none;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .interval-source.repeated {
    display: none;
  }
  .timing-note {
    margin: 0;
    padding: 0 12px 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .elapsed-intervals {
    display: grid;
    min-width: 0;
  }
  .elapsed-range > span {
    display: inline-block;
  }
  .elapsed-range a {
    display: inline-flex;
    align-items: center;
    min-height: 28px;
    padding: 0 3px;
    white-space: nowrap;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  @media (pointer: coarse) {
    .elapsed-range a {
      min-height: 44px;
    }
  }
  .interval-range,
  .interval-row > strong {
    white-space: nowrap;
  }
  .interval-row > strong {
    font-size: 12px;
    font-weight: 500;
  }
  .phone-gap {
    display: none;
  }
  .interval-gap {
    color: var(--muted);
    font-size: 10px;
    white-space: nowrap;
  }
  @media (min-width: 721px) {
    .interval-row:has(.interval-gap) .interval-gap {
      order: -1;
    }
    .interval-row:has(.interval-gap) .interval-source {
      order: -2;
    }
  }
  .more {
    margin: 12px;
  }
  .empty-ranking {
    padding: 16px;
    white-space: normal;
  }
  .phone-label,
  .phone-donations,
  .phone-donation-sort {
    display: none;
  }
  @media (max-width: 720px) {
    table {
      table-layout: fixed;
    }
    .desktop-label,
    .donation-column {
      display: none;
    }
    .phone-label {
      display: inline;
    }
    th,
    td {
      padding: 4px 8px;
    }
    th:first-child {
      width: auto;
    }
    th:nth-child(2) {
      width: 130px;
    }
    th:nth-child(3) {
      width: 62px;
    }
    .person-name {
      font-size: 13px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .platform-nicks {
      flex-wrap: nowrap;
      overflow: hidden;
    }
    .platform-nicks > span {
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .interval-toggle {
      gap: 5px;
      font-size: 12px;
    }
    .interval-toggle strong,
    .plain-duration {
      font-weight: 500;
      font-size: 12px;
    }
    .message-count {
      font-size: 13px;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .phone-donations {
      display: flex;
      gap: 4px 8px;
      flex-wrap: wrap;
      color: var(--muted);
      font-size: 11px;
      padding-bottom: 4px;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .phone-donation-sort {
      display: flex;
      gap: 4px 12px;
      flex-wrap: wrap;
      padding: 0 12px 4px;
    }
    .phone-donation-sort button {
      min-height: 36px;
      font-size: 12px;
    }
    .phone-donation-sort button[aria-pressed='true'] {
      color: var(--accent);
    }
    .interval-detail > td {
      padding: 0 8px 6px;
    }
    th.with-disclosure button {
      margin-right: 19px;
    }
    td.with-disclosure .plain-duration {
      padding-right: 19px;
    }
    .platform-intervals {
      display: grid;
      gap: 0;
    }
    .interval-row {
      display: grid;
      grid-template-columns: 76px minmax(0, 1fr) auto;
      gap: 2px 7px;
      min-height: 28px;
      font-size: 11px;
      align-items: baseline;
    }
    .interval-source {
      width: auto;
      min-width: 0;
      max-width: none;
      font-size: 10px;
    }
    .interval-source.repeated {
      display: block;
    }
    .interval-source.repeated .phone-nick {
      display: none;
    }
    .phone-nick {
      line-height: 11px;
    }
    .interval-row > strong {
      font-size: 11px;
      text-align: right;
    }
    .interval-range {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .interval-gap {
      display: none;
    }
    .phone-gap {
      display: inline;
      color: var(--muted);
      font-size: 9px;
      font-weight: 400;
    }
  }
</style>
