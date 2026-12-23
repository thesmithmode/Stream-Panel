<script lang="ts">
  import { api, readWithPreview, date } from './api';
  import { latestRequest } from './latest-request';
  import { onDestroy } from 'svelte';
  import Icon from './Icon.svelte';
  import { confirmAction } from './confirmation.svelte';
  let { personId }: { personId: string } = $props();
  type Note = { id: string; body: string; created_at_ms: number; updated_at_ms: number; revision: number };
  let notes = $state<Note[]>([]),
    draft = $state(''),
    editing = $state<Note | null>(null),
    editBody = $state(''),
    missing = $state(false),
    busy = $state(false),
    error = $state('');
  const listing = latestRequest();
  const deletedText = 'Заметка удалена в другом окне. Ваш текст можно сохранить отдельно.';
  let disposed = false;
  onDestroy(() => {
    disposed = true;
  });
  function load(id: string, preview = false, reportFailure = true) {
    const path = `persons/${id}/notes`;
    const apply = (rows: Note[], authoritative = false) => {
      notes = rows;
      // The first network response may remove a note already being edited from cache.
      if (authoritative && editing && !rows.some((note) => note.id === editing!.id)) {
        missing = true;
        error = deletedText;
      }
    };
    return listing.run(
      (signal) =>
        preview ? readWithPreview<Note[]>(path, (rows) => apply(rows), signal) : api<Note[]>(path, undefined, signal),
      (rows) => apply(rows, true),
      (failure) => {
        if (reportFailure) error = failure.message;
      },
    );
  }
  $effect(() => {
    void load(personId, true);
    return listing.cancel;
  });
  function closeEditor() {
    editing = null;
    missing = false;
    error = '';
  }
  async function change(action: () => Promise<unknown>, kind: 'edit' | 'delete' | 'create' = 'create') {
    const id = personId;
    const current = () => !disposed && personId === id;
    busy = true;
    error = '';
    try {
      await action();
      if (current()) await load(id);
    } catch (e) {
      if (!current()) return;
      const message = (e as Error).message;
      const conflict = message.includes('NOTE_CONFLICT');
      if (conflict) {
        error = 'Запись изменилась в другом окне. Ваш текст оставлен в поле для сравнения.';
        await load(id, false, false);
      } else if (kind !== 'create' && message.includes('NOTE_NOT_FOUND')) {
        if (kind === 'delete') closeEditor();
        else missing = true;
        error = kind === 'delete' ? 'Заметка уже удалена.' : deletedText;
        await load(id, false, false);
      } else error = message;
    } finally {
      if (current()) busy = false;
    }
  }
</script>

<section aria-label="Заметки о человеке">
  <h3>Заметки</h3>
  <label>Новая заметка<textarea bind:value={draft} disabled={busy} maxlength="10000" rows="3"></textarea></label>
  <button
    class="primary"
    disabled={busy || !draft.trim()}
    onclick={() =>
      change(async () => {
        await api(`persons/${personId}/notes`, { body: draft });
        draft = '';
      })}>Добавить заметку</button
  >
  {#if error}<p role="alert">{error}</p>{/if}
  {#if editing && missing}
    <article>
      <label
        >Текст удалённой заметки<textarea bind:value={editBody} disabled={busy} maxlength="10000" rows="3"
        ></textarea></label
      >
      <button
        class="primary"
        disabled={busy || !editBody.trim()}
        onclick={() =>
          change(async () => {
            await api(`persons/${personId}/notes`, { body: editBody });
            closeEditor();
          })}>Сохранить как новую заметку</button
      >
      <button class="outline" disabled={busy} onclick={closeEditor}>Отмена</button>
    </article>
  {/if}
  {#each notes.filter((note) => !missing || note.id !== editing?.id) as note (note.id)}
    <article>
      <div class="small muted"
        >{date(note.created_at_ms)}{#if note.revision > 0}
          · Изменено {date(note.updated_at_ms)}{/if}</div
      >
      {#if editing?.id === note.id}
        {@const changed = note.revision !== editing.revision}
        {#if changed}<p class="small muted">Актуальный текст</p><p class="note-body">{note.body}</p>{/if}
        <label
          >Текст заметки<textarea bind:value={editBody} disabled={busy} maxlength="10000" rows="3"></textarea></label
        >
        <button
          class="primary"
          disabled={busy || !editBody.trim()}
          onclick={() =>
            change(async () => {
              await api(`persons/${personId}/notes/${note.id}/update`, { body: editBody, revision: note.revision });
              closeEditor();
            }, 'edit')}>{changed ? 'Заменить актуальную моим текстом' : 'Сохранить заметку'}</button
        >
        <button class="outline" disabled={busy} onclick={closeEditor}>Отмена</button>
        <button
          class="icon-button danger-icon"
          aria-label="Удалить заметку"
          title="Удалить заметку"
          disabled={busy}
          onclick={async () => {
            const revision = note.revision;
            if (!(await confirmAction('Удалить заметку?', 'Заметка будет удалена.', 'Удалить'))) return;
            await change(async () => {
              await api(`persons/${personId}/notes/${note.id}/delete`, { revision });
              closeEditor();
            }, 'delete');
          }}><Icon name="trash" size={18} /></button
        >
      {:else}
        <p class="note-body">{note.body}</p>
        <button
          class="icon-button"
          aria-label="Редактировать заметку"
          title="Редактировать заметку"
          disabled={busy || missing || (editing !== null && editBody !== editing.body)}
          onclick={() => {
            error = '';
            missing = false;
            editing = note;
            editBody = note.body;
          }}><Icon name="pencil" size={18} /></button
        >
      {/if}
    </article>
  {/each}
</section>

<style>
  section {
    margin: 1.5rem 0;
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    background: #101319;
    color: #e8e9ef;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.7rem;
    font: inherit;
  }
  article {
    padding: 1rem 0;
    border-bottom: 1px solid var(--border);
  }
  .note-body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  button {
    margin: 0.5rem 0.5rem 0.5rem 0;
  }
</style>
