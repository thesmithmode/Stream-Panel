<script lang="ts">
  import { onMount } from 'svelte';
  import { api, getProfile } from './api';
  import { routeUrl } from './route';
  import { personOptionLabels, type PersonOption } from './person-option-labels';
  let {
    value = $bindable(''),
    label,
    searchLabel = 'Поиск человека',
    includeBots = false,
    nullable = false,
    excludeId = '',
    suggestedIds = [],
    disabled = false,
  }: {
    value?: string;
    label: string;
    searchLabel?: string;
    includeBots?: boolean;
    nullable?: boolean;
    excludeId?: string;
    suggestedIds?: string[];
    disabled?: boolean;
  } = $props();
  type Option = PersonOption;
  let revision = $state(0);
  onMount(() => {
    const update = () => revision++;
    window.addEventListener('sp:data-refresh', update);
    return () => window.removeEventListener('sp:data-refresh', update);
  });
  let search = $state(''),
    offset = $state(0),
    items = $state<Option[]>([]),
    chosen = $state<Option | null>(null),
    total = $state(0),
    displayedOffset = $state(0),
    loadedChoices = $state(''),
    busy = $state(false),
    error = $state('');
  const requestedChoices = $derived(JSON.stringify([search, offset, includeBots, excludeId]));
  $effect(() => {
    void search;
    offset = 0;
  });
  $effect(() => {
    const selected = value,
      term = search,
      page = offset,
      query = requestedChoices,
      profile = getProfile();
    void revision;
    const controller = new AbortController();
    busy = true;
    error = '';
    const timer = setTimeout(
      () => {
        void api<{ items: Option[]; selectedItem: Option | null; total: number }>(
          `persons/options?${new URLSearchParams({ search: term, offset: String(page), limit: '50', includeBots: includeBots ? '1' : '0', selected, exclude: excludeId })}`,
          undefined,
          controller.signal,
          profile,
        )
          .then((r) => {
            if (!controller.signal.aborted) {
              if (page > 0 && page >= r.total) {
                offset = Math.max(0, Math.floor((Math.max(1, r.total) - 1) / 50) * 50);
                return;
              }
              items = r.items;
              loadedChoices = query;
              displayedOffset = page;
              chosen = r.selectedItem;
              total = r.total;
            }
          })
          .catch((e) => {
            if (!controller.signal.aborted) error = e.message;
          })
          .finally(() => {
            if (!controller.signal.aborted) busy = false;
          });
      },
      term ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });
  const options = $derived([
    ...new Map(
      [...(chosen ? [chosen] : []), ...items].filter((p) => p.id !== excludeId).map((p) => [p.id, p]),
    ).values(),
  ]);
  const labels = $derived(personOptionLabels(options));
  const selectedOption = $derived(options.find((person) => person.id === value));
</script>

<div class="person-picker">
  <label>{searchLabel}<input {disabled} bind:value={search} placeholder="Имя или ник" /></label>
  <label
    >{label}<select aria-label={label} disabled={disabled || loadedChoices !== requestedChoices} bind:value
      ><option value="">{nullable ? 'Без привязки' : 'Выберите человека'}</option>{#each options as p (p.id)}<option
          value={p.id}>{labels.get(p.id)}{suggestedIds.includes(p.id) ? ' · совпадает имя' : ''}</option
        >{/each}</select
    ></label
  >
  {#if selectedOption}<a
      class="verify-card"
      href={routeUrl({ view: 'people', profile: getProfile(), person: selectedOption.id, session: '' })}
      target="_blank"
      rel="noopener noreferrer">Проверить выбранную карточку</a
    >{/if}
  {#if error}<div role="alert"
      >{error}
      <button type="button" class="outline small" {disabled} onclick={() => revision++}>Повторить поиск человека</button
      ></div
    >
  {:else if busy && loadedChoices !== requestedChoices}<p class="small muted" role="status">Загружаем варианты…</p>
  {:else if !busy && loadedChoices === requestedChoices && search.trim() && !total}<p class="small muted" role="status"
      >По запросу нет совпадений.</p
    >{/if}
  {#if total > 50}<div class="actions"
      ><button
        type="button"
        disabled={disabled || busy || offset === 0}
        onclick={() => (offset = Math.max(0, offset - 50))}>Предыдущие варианты</button
      ><span>{displayedOffset + 1}–{displayedOffset + items.length} из {total}</span><button
        type="button"
        disabled={disabled || busy || !!error || offset + 50 >= total}
        onclick={() => (offset += 50)}>Следующие варианты</button
      ></div
    >{/if}
</div>

<style>
  .person-picker,
  label {
    display: grid;
    gap: 6px;
    min-width: 0;
  }
  .verify-card {
    font-size: 12px;
    width: fit-content;
    max-width: 100%;
    display: inline-flex;
    align-items: center;
    min-height: 32px;
  }
  @media (pointer: coarse) {
    .verify-card {
      min-height: 44px;
    }
  }
  input,
  select {
    width: 100%;
    min-width: 0;
  }
</style>
