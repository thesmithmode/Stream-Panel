<script lang="ts">
  import { onMount } from 'svelte';
  import { analyticsReport } from './analytics-load';
  import { api, getProfile } from './api';
  import StreamComparison from './StreamComparison.svelte';
  import type { StreamComparisonResult } from '../../../packages/core/src/stream-comparison';

  let {
    ids,
    onbase,
    onclose,
    onopen,
  }: { ids: string[]; onbase: (id: string) => void; onclose: () => void; onopen: (id: string) => void } = $props();
  let data = $state<StreamComparisonResult | null>(null),
    error = $state(''),
    refresh = $state(0);
  onMount(() => {
    const update = () => refresh++;
    window.addEventListener('sp:data-refresh', update);
    return () => window.removeEventListener('sp:data-refresh', update);
  });
  $effect(() => {
    const controller = new AbortController(),
      profile = getProfile(),
      params = new URLSearchParams();
    for (const id of ids) params.append('id', id);
    void refresh;
    const valid = () => !controller.signal.aborted && profile === getProfile();
    void analyticsReport((signal) => api('sessions/compare?' + params, undefined, signal, profile), controller.signal)
      .then((result) => {
        if (valid()) {
          data = result;
          error = '';
        }
      })
      .catch((e) => {
        if (!valid()) return;
        if (['INVALID_SESSION_COMPARISON', 'SESSION_ACTIVE', 'SESSION_NOT_FOUND'].includes(e.message)) {
          data = null;
          error = 'Один из эфиров недоступен, ещё идёт или входит в выбранное объединение. Выберите эфиры заново.';
        } else error = 'Не удалось обновить сравнение.';
      });
    return () => controller.abort();
  });
</script>

{#if error}
  <div class="notice" role="alert">{error} <button class="text-button" onclick={() => refresh++}>Повторить</button></div
  >
{/if}
{#if data}
  <StreamComparison {data} {onbase} {onclose} {onopen} />
{:else}
  {#if !error}<p class="empty-small" role="status">Сравниваем эфиры…</p>{/if}
  <button class="outline" onclick={onclose}>К истории эфиров</button>
{/if}
