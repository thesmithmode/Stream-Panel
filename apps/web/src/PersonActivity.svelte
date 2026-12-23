<script lang="ts">
  import { latestRequest } from './latest-request';
  import { onMount } from 'svelte';
  import { date, getProfile } from './api';
  import { routeUrl } from './route';
  import Icon from './Icon.svelte';
  import { screenData } from './screen-data';
  import { formatDuration } from './duration';
  let { personId, onStream }: { personId: string; onStream: (id: string) => void } = $props();
  const pageSize = 7;
  let page = $state(0);
  let data = $state<any>(null),
    error = $state(''),
    loading = $state(false);
  const request = latestRequest();
  function refresh() {
    loading = true;
    return request.run(
      (signal) => screenData(`persons/${personId}/activity`, 'people', signal),
      (result) => {
        data = result;
        if (page !== current) selectPage(current);
        error = '';
        loading = false;
      },
      (failure) => {
        error = failure.message;
        loading = false;
      },
    );
  }
  $effect(() => {
    const stored = history.state?.viewerVisit;
    page = stored?.person === personId && stored.profile === getProfile() ? stored.page : 0;
    data = null;
    error = '';
    void refresh();
    return () => request.cancel();
  });
  onMount(() => {
    const update = () => void refresh();
    window.addEventListener('sp:data-refresh', update);
    return () => {
      request.cancel();
      window.removeEventListener('sp:data-refresh', update);
    };
  });
  const visits = $derived((data?.visits ?? []) as { session: string; at: number; minutes: number }[]);
  const lastPage = $derived(Math.max(0, Math.ceil(visits.length / pageSize) - 1));
  const current = $derived(Math.min(page, lastPage));
  const end = $derived(visits.length - current * pageSize);
  const visible = $derived(visits.slice(Math.max(0, end - pageSize), end).reverse());
  function openVisit(event: MouseEvent, id: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onStream(id);
  }
  function selectPage(next: number) {
    page = next;
    history.replaceState(
      { ...history.state, viewerVisit: { person: personId, profile: getProfile(), page: next } },
      '',
    );
  }
  const maximum = $derived(Math.max(1, ...(data?.hours ?? []).map((h: any) => h.minutes)));
</script>

{#if error}<p role="alert">{error}</p><button class="outline" disabled={loading} onclick={refresh}
    >Повторить загрузку активности</button
  >{/if}
{#if data}
  <h3>{['Обычно в чате', data.timezone === 'Europe/Moscow' ? 'МСК' : data.timezone].filter(Boolean).join(' · ')}</h3
  >{#if data.hasEstimatedActivity}<p class="small muted">Активность YouTube оценена по сообщениям.</p>{/if}
  <div class="hours" aria-label="Активность человека по часам"
    >{#each data.hours as h}<div
        class:major-hour={h.hour % 6 === 0}
        role="img"
        aria-label={`${h.hour}:00 · ${formatDuration(h.minutes)}`}
        title={`${h.hour}:00 · ${formatDuration(h.minutes)}`}
        ><i style:height={`${(h.minutes / maximum) * 90}px`}></i><small aria-hidden="true"
          >{String(h.hour).padStart(2, '0')}</small
        ></div
      >{/each}</div
  >
  <section aria-label="Посещения стримов">
    <h3>Посещения стримов</h3>
    {#if visible.length}
      <div class="visits">
        {#each visible as visit (visit.session)}
          <a
            href={routeUrl({ view: 'stream', session: visit.session, person: '', profile: getProfile() })}
            aria-label={`Открыть эфир: ${date(visit.at)} МСК, посещение ${formatDuration(visit.minutes)}`}
            onclick={(event) => openVisit(event, visit.session)}
          >
            <span>{date(visit.at)}</span><strong>{formatDuration(visit.minutes)}</strong><Icon name="arrow" size={16} />
          </a>
        {/each}
      </div>
      {#if lastPage > 0}
        <div class="visit-pages">
          <button
            class="outline"
            aria-label="Более поздние посещения"
            disabled={current === 0}
            onclick={() => selectPage(current - 1)}><Icon name="back" size={16} /></button
          >
          <span>{current * pageSize + 1}–{current * pageSize + visible.length} из {visits.length}</span>
          <button
            class="outline"
            aria-label="Более ранние посещения"
            disabled={current === lastPage}
            onclick={() => selectPage(current + 1)}><Icon name="arrow" size={16} /></button
          >
        </div>
      {/if}
    {:else}<p class="muted">Активность в стримах пока не зафиксирована.</p>{/if}
  </section>
{:else if !error}<p role="status">Загружаем активность…</p>{/if}

<style>
  .hours {
    display: flex;
    align-items: end;
    height: 120px;
    gap: 3px;
  }
  .hours > div {
    flex: 1;
    min-width: 0;
    text-align: center;
    display: flex;
    flex-direction: column;
    justify-content: end;
    height: 110px;
  }
  .hours i {
    display: block;
    background: #5fc4aa;
    border-radius: 3px 3px 0 0;
    min-height: 1px;
  }
  .hours small {
    font-size: 10px;
    margin-top: 5px;
  }
  .visits {
    display: grid;
  }
  .visits a {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 0.5rem;
    min-height: 44px;
    color: inherit;
    text-decoration: none;
    font-size: 13px;
    border-bottom: 1px solid var(--border);
    font-variant-numeric: tabular-nums;
  }
  .visits a:hover,
  .visits a:focus-visible {
    text-decoration: underline;
  }
  .visit-pages {
    display: flex;
    gap: 0.7rem;
    align-items: center;
    justify-content: center;
    margin-block: 0.45rem;
    font-size: 13px;
  }
  .visit-pages button {
    min-width: 44px;
    min-height: 44px;
    display: grid;
    place-items: center;
  }
  @media (max-width: 500px) {
    .hours small {
      visibility: hidden;
    }
    .hours .major-hour small {
      visibility: visible;
    }
  }
</style>
