<script lang="ts">
  import { onMount } from 'svelte';
  import { analyticsReport } from './analytics-load';
  import { getAuthorizationRevision, getProfile } from './api';
  import { screenData } from './screen-data';
  import { comparisonData } from './comparison-data';
  const component = import('./StreamComparison.svelte').catch(() => null);
  import type { StreamComparisonResult } from '../../../packages/core/src/stream-comparison';

  let {
    ids,
    onbase,
    onclose,
    onopen,
  }: { ids: string[]; onbase: (id: string) => void; onclose: () => void; onopen: (id: string) => void } = $props();
  // Canonical request order lets every baseline share one versioned result.
  const requested = $derived([...ids].sort());
  const path = $derived('sessions/compare?' + new URLSearchParams(requested.map((id) => ['id', id])));
  let response = $state.raw<{ value: StreamComparisonResult; requested: string[] } | null>(null);
  const data = $derived(response ? comparisonData(response.value, response.requested, ids) : null);
  let savedAt = $state<number | null>(null);
  let responseScope = '';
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
      authorization = getAuthorizationRevision(),
      url = path,
      order = requested,
      fresh = force;
    force = false;
    void refresh;
    const valid = () =>
      !controller.signal.aborted && profile === getProfile() && authorization === getAuthorizationRevision();
    const scope = JSON.stringify([profile, authorization]);
    if (responseScope !== scope) {
      response = null;
      savedAt = null;
      responseScope = scope;
    }
    error = '';
    void analyticsReport(
      (signal) =>
        screenData<StreamComparisonResult>(url, 'overview', signal, fresh, (value, at) => {
          if (valid() && comparisonData(value, order, ids)) {
            response = { value, requested: order };
            savedAt = at;
          }
        }),
      controller.signal,
    )
      .then((result) => {
        if (valid()) {
          response = { value: result, requested: order };
          savedAt = null;
          error = '';
        }
      })
      .catch((e) => {
        if (!valid()) return;
        if (['INVALID_SESSION_COMPARISON', 'SESSION_ACTIVE', 'SESSION_NOT_FOUND'].includes(e.message)) {
          response = null;
          savedAt = null;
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
  {#if savedAt !== null}<p class="muted small" role="status"
      >{error ? 'Показаны сохранённые данные.' : 'Показаны сохранённые данные. Обновляем сравнение…'}</p
    >{/if}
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
