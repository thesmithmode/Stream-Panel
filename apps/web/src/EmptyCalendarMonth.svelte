<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api } from './api';
  import { latestRequest } from './latest-request';
  let { onopen }: { onopen: (id: string) => void } = $props();
  let state = $state<'idle' | 'pending' | 'empty' | 'error'>('idle');
  const lookup = latestRequest();
  onDestroy(lookup.cancel);
  async function openLast() {
    state = 'pending';
    // The existing lookup returns only a real, non-deleted session ID. Never preload a whole
    // history page (or try months one at a time) just to support the empty-month action.
    await lookup.run(
      (signal) => api<string | null>('sessions/match?startedAt=0&latest=1', undefined, signal),
      (id) => {
        if (id) onopen(id);
        else state = 'empty';
      },
      () => {
        state = 'error';
      },
    );
  }
</script>

{#if state === 'empty'}
  <span role="status">В истории пока нет эфиров</span>
{:else}
  <span>В этом месяце эфиров не было</span>
  <button class="text-button" disabled={state === 'pending'} onclick={openLast}
    >{state === 'pending' ? 'Ищем эфир…' : 'Открыть последний эфир'}</button
  >
  {#if state === 'error'}<span role="alert">Не удалось найти последний эфир. Попробуйте ещё раз.</span>{/if}
{/if}

<style>
  button {
    min-height: 44px;
  }
</style>
