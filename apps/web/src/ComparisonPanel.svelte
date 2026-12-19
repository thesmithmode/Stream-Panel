<script lang="ts">
  import { onMount } from 'svelte';
  import { analyticsReport } from './analytics-load';
  import { getProfile } from './api';
  import { screenData } from './screen-data';
  const component = import('./StreamComparison.svelte').catch(() => null);
  import type { StreamComparisonResult } from '../../../packages/core/src/stream-comparison';

  let {
    ids,
    onbase,
    onclose,
    onopen,
  }: { ids: string[]; onbase: (id: string) => void; onclose: () => void; onopen: (id: string) => void } = $props();
  // Canonical request order lets every baseline share one versioned result.
  const path = $derived('sessions/compare?' + new URLSearchParams([...ids].sort().map((id) => ['id', id])));
  let response = $state.raw<StreamComparisonResult | null>(null);
  const data = $derived.by(() => {
    if (!response) return null;
    const order = [...ids].sort();
    const base = order.indexOf(ids[0]!);
    return {
      items: ids.map((id) => {
        const row = response!.items[order.indexOf(id)]!;
        const common = row.overlap[base]!;
        return { ...row, common, absentFromBase: row.audience - common };
      }),
    };
  });
  let force = false;
  let error = $state(''),
    refresh = $state(0);
  onMount(() => {
    const update = (event: Event) => {
      force = !(event instanceof CustomEvent) || !event.detail?.validated || !!event.detail?.force;
      refresh++;
    };
    window.addEventListener('sp:data-refresh', update);
    return () => window.removeEventListener('sp:data-refresh', update);
  });
  $effect(() => {
    const controller = new AbortController(),
      profile = getProfile(),
      url = path,
      fresh = force;
    force = false;
    void refresh;
    const valid = () => !controller.signal.aborted && profile === getProfile();
    void analyticsReport((signal) => screenData(url, 'overview', signal, fresh), controller.signal)
      .then((result) => {
        if (valid()) {
          response = result;
          error = '';
        }
      })
      .catch((e) => {
        if (!valid()) return;
        if (['INVALID_SESSION_COMPARISON', 'SESSION_ACTIVE', 'SESSION_NOT_FOUND'].includes(e.message)) {
          response = null;
          error = 'Один из эфиров недоступен, ещё идёт или входит в выбранное объединение. Выберите эфиры заново.';
        } else error = 'Не удалось обновить сравнение.';
      });
    return () => controller.abort();
  });
</script>

{#if error}
  <div class="notice" role="alert"
    >{error}
    <button
      class="text-button"
      onclick={() => {
        force = true;
        refresh++;
      }}>Повторить</button
    ></div
  >
{/if}
{#if data}
  {#await component}
    <p role="status">Сравниваем эфиры…</p>
  {:then module}
    {#if module}<module.default
        {data}
        onbase={(id) => onbase(ids[data!.items.findIndex((row) => row.id === id)]!)}
        {onclose}
        {onopen}
      />
    {:else}
      <p class="notice" role="alert">Не удалось загрузить таблицу сравнения.</p>
      <button class="outline" onclick={() => location.reload()}>Перезагрузить страницу</button>
      <button class="text-button" onclick={onclose}>К истории эфиров</button>
    {/if}
  {/await}
{:else}
  {#if !error}<p class="empty-small" role="status">Сравниваем эфиры…</p>{/if}
  <button class="outline" onclick={onclose}>К истории эфиров</button>
{/if}
