<script lang="ts">
  import { latestRequest } from './latest-request';
  import { onMount } from 'svelte';
  import { date } from './api';
  import { screenData } from './screen-data';
  import { formatDuration } from './duration';
  let { personId }: { personId: string } = $props();
  let data = $state<any>(null),
    error = $state('');
  const request = latestRequest();
  const refresh = () =>
    request.run(
      (signal) => screenData(`persons/${personId}/activity`, 'people', signal),
      (result) => {
        data = result;
        error = '';
      },
      (failure) => {
        error = failure.message;
      },
    );
  $effect(() => {
    personId;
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
  const maximum = $derived(Math.max(1, ...(data?.hours ?? []).map((h: any) => h.minutes)));
</script>

{#if error}<p role="alert">{error}</p>{:else if data}
  <h3>Обычно в чате · МСК</h3>{#if data.hasEstimatedActivity}<p class="small muted"
      >Активность YouTube оценена по сообщениям.</p
    >{/if}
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
  <h3>Посещения стримов</h3>
  {#if data.visits.length}<div class="visits"
      >{#each data.visits.slice(-30).reverse() as visit}<div
          ><span>{date(visit.at)}</span><strong>{formatDuration(visit.minutes)}</strong></div
        >{/each}</div
    >{:else}<p class="muted">Активность в стримах пока не зафиксирована.</p>{/if}
{:else}<p role="status">Загружаем активность…</p>{/if}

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
    gap: 8px;
    max-height: 180px;
    overflow: auto;
  }
  .visits > div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: 13px;
  }
  @media (max-width: 500px) {
    .hours small {
      visibility: hidden;
    }
    .hours .major-hour small {
      visibility: visible;
    }
    .visits {
      max-height: none;
      overflow: visible;
    }
  }
</style>
