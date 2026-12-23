<script lang="ts">
  import { api, readWithPreview } from './api';
  import Help from './Help.svelte';
  import Icon from './Icon.svelte';
  let { personId, onChange }: { personId: string; onChange: () => Promise<void> } = $props();
  type Metadata = { revision: number; tags: string[]; manualCore: boolean | null };
  let metadata = $state<Metadata | null>(null),
    tags = $state<string[]>([]),
    tag = $state(''),
    core = $state('auto'),
    busy = $state(false),
    error = $state('');
  const conflictText =
    'Карточка изменилась в другом окне. Ваши настройки сохранены в форме. Загрузите актуальные перед повторным сохранением.';
  const mode = (value: Metadata) => (value.manualCore === null ? 'auto' : value.manualCore ? 'include' : 'exclude');
  function show(value: Metadata) {
    metadata = value;
    tags = value.tags;
    core = mode(value);
  }
  $effect(() => {
    const id = personId;
    const request = new AbortController();
    metadata = null;
    tags = [];
    core = 'auto';
    tag = '';
    error = '';
    const receive = (value: Metadata) => {
      if (request.signal.aborted || busy || (metadata && value.revision < metadata.revision)) return;
      if (
        metadata &&
        (tag.trim() ||
          core !== mode(metadata) ||
          tags.length !== metadata.tags.length ||
          tags.some((t, i) => t !== metadata!.tags[i]))
      ) {
        // A dirty form must keep both its contents and the original optimistic revision.
        if (value.revision !== metadata.revision) error = conflictText;
        return;
      }
      show(value);
    };
    void readWithPreview<Metadata>(`persons/${id}/metadata`, receive, request.signal)
      .then(receive)
      .catch((e) => {
        if (!request.signal.aborted) error = e.message;
      });
    return () => request.abort();
  });
  function addTag() {
    const value = tag.trim();
    if (value && !tags.includes(value) && tags.length < 50) tags = [...tags, value];
    tag = '';
  }
  async function save() {
    if (!metadata) return;
    busy = true;
    error = '';
    try {
      addTag();
      metadata = await api(`persons/${personId}/metadata`, {
        tags,
        manualCore: core === 'auto' ? null : core === 'include',
        revision: metadata.revision,
      });
      tags = metadata!.tags;
      await onChange();
    } catch (e) {
      error = (e as Error).message.includes('REVISION_CONFLICT') ? conflictText : (e as Error).message;
    } finally {
      busy = false;
    }
  }
  async function reload() {
    busy = true;
    error = '';
    try {
      show(await api<Metadata>(`persons/${personId}/metadata`));
      tag = '';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<section aria-label="Метки человека">
  <h3
    >Метки <Help
      id="person-core-help"
      label="Как определяется ядро"
      text="Ядро определяется за период из настроек профиля независимо от периода отчёта, при наличии минимум 12 эфиров. Для автоматического ядра эфир засчитывается при суммарной активности не менее 20% его длительности. Активность связанных площадок объединяется; применяется настроенный порог доли таких эфиров. Ручная отметка действует во всех отчётах профиля. Владельцы и боты исключаются независимо от отметки."
    /></h3
  >
  <label
    >Ядро аудитории<select aria-label="Ядро аудитории" bind:value={core} disabled={busy || !metadata}
      ><option value="auto">Определять автоматически</option><option value="include">Включить в ядро</option><option
        value="exclude">Исключить из ядра</option
      ></select
    ></label
  >
  <label
    >Новый тег<div class="inline"
      ><input
        bind:value={tag}
        maxlength="64"
        disabled={busy || !metadata}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            addTag();
          }
        }}
      /><button class="outline" disabled={busy || !metadata || !tag.trim() || tags.length >= 50} onclick={addTag}
        >Добавить тег</button
      ></div
    ></label
  >
  <div class="tags"
    >{#each tags as label}<span
        >{label}<button
          class="text-button"
          aria-label={`Удалить тег ${label}`}
          disabled={busy}
          onclick={() => (tags = tags.filter((t) => t !== label))}><Icon name="trash" size={14} /></button
        ></span
      >{/each}</div
  >
  <button class="primary" disabled={busy || !metadata} onclick={save}>Сохранить метки</button>
  {#if error}<p role="alert">{error}</p><button class="outline" disabled={busy} onclick={reload}
      >Загрузить актуальные метки</button
    >{/if}
</section>

<style>
  section {
    margin: 1.5rem 0;
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0.75rem 0;
  }
  .tags span {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.3rem 0.6rem;
    overflow-wrap: anywhere;
    max-width: 100%;
  }
</style>
