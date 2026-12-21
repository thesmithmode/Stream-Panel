<script lang="ts">
  import { onMount } from 'svelte';
  import { screenData } from './screen-data';
  import { getProfile, getDataRevision, getServerRevision, money } from './api';
  import Icon from './Icon.svelte';
  let { open }: { open: () => void } = $props();
  let recent = $state<Record<string, string> | null>(null),
    totals = $state<Record<string, string> | null>(null),
    failed = $state(false);
  onMount(() => {
    const controller = new AbortController();
    const version = () =>
      JSON.stringify([
        getProfile(),
        getDataRevision(getProfile()),
        getServerRevision(getProfile(), 'donations'),
        Math.floor(Date.now() / 60000),
      ]);
    let pending: string | null = null;
    let rerun = false;
    const refresh = async (event?: Event) => {
      if (pending !== null) {
        if (pending !== version()) rerun = true;
        return;
      }
      pending = version();
      const profile = getProfile();
      try {
        const result = await screenData<{ totals: Record<string, string>; totals30: Record<string, string> }>(
          'donations/totals',
          'donations',
          controller.signal,
          !!event && (!(event instanceof CustomEvent) || !event.detail?.validated || !!event.detail.force),
          (cached) => {
            if (!controller.signal.aborted) {
              if (getProfile() === profile) {
                totals = cached.totals;
                recent = cached.totals30 ?? null;
              }
            }
          },
        );
        if (!controller.signal.aborted && getProfile() === profile) {
          totals = result.totals;
          recent = result.totals30 ?? null;
          failed = false;
        }
      } catch {
        if (!controller.signal.aborted) failed = true;
      } finally {
        pending = null;
        if (rerun && !controller.signal.aborted) {
          rerun = false;
          void refresh();
        }
      }
    };
    let minute = Math.floor(Date.now() / 60000);
    const onClock = () => {
      const current = Math.floor(Date.now() / 60000);
      if (minute === current) return;
      minute = current;
      void refresh();
    };
    void refresh();
    window.addEventListener('sp:clock-refresh', onClock);
    window.addEventListener('sp:data-refresh', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('sp:clock-refresh', onClock);
      window.removeEventListener('sp:data-refresh', refresh);
    };
  });
</script>

<button class="donation-total" aria-label="Донаты за 30 дней и всё время" onclick={open}>
  <span class="donation-period"
    ><span>За 30 дней</span><strong
      >{#if recent}{Object.entries(
          Object.keys(recent).length ? recent : Object.fromEntries(Object.keys(totals ?? {}).map((c) => [c, '0'])),
        )
          .map(([c, a]) => money(a, c))
          .join(' · ') || '—'}{:else}{failed ? 'Недоступно' : '…'}{/if}</strong
    ></span
  >
  <span class="donation-period"
    ><span>За всё время</span><strong
      >{#if totals}{Object.entries(totals)
          .map(([c, a]) => money(a, c))
          .join(' · ') || '—'}{:else}{failed ? 'Недоступно' : '…'}{/if}</strong
    ></span
  ><Icon name="arrow" size={18} />
  {#if failed && totals}
    <span class="donation-cache-status" role="status">Не удалось обновить</span>
  {/if}
</button>

<style>
  .donation-cache-status {
    grid-column: 1 / -1;
    color: var(--muted);
    font-size: 12px;
  }
</style>
