<script lang="ts">
  import { api, date } from './api';
  import { latestRequest } from './latest-request';
  import BackupRestore from './BackupRestore.svelte';
  let { status, revision }: { status: any; revision: number } = $props();
  type File = { filename: string; size: number; createdAt: number };
  let directory = $state(''),
    files = $state<File[]>([]),
    busy = $state(false),
    error = $state(''),
    configured = $state(true);
  const channelLabel = (value: any) =>
    value?.state === 'success'
      ? 'Сохранена'
      : value?.state === 'error'
        ? 'Ошибка'
        : value?.state === 'disabled'
          ? 'Не настроено'
          : 'Пока нет подтверждённой копии';
  const listing = latestRequest();
  const channelVersion = $derived(JSON.stringify([status.local?.lastSuccessAt, status.cloud?.state, revision]));
  $effect(() => {
    channelVersion;
    void refresh();
    return listing.cancel;
  });
  async function refresh() {
    busy = true;
    error = '';
    await listing.run(
      (signal) => api<{ directory: string; files: File[]; configured?: boolean }>('backups', undefined, signal),
      (data) => {
        configured = data.configured !== false;
        directory = data.directory;
        files = data.files;
        busy = false;
      },
      (failure) => {
        error =
          failure.message === 'BACKUP_NOT_CONFIGURED'
            ? 'Резервное копирование на сервере не настроено'
            : failure.message;
        busy = false;
      },
    );
  }
</script>

<div aria-label="Файлы резервных копий">
  <div class="channels">
    <div
      ><strong>Локальная копия</strong><span>{channelLabel(status.local)}</span>{#if status.local?.lastSuccessAt}<small
          >{date(status.local.lastSuccessAt)}</small
        >{/if}</div
    >
    <div
      ><strong>Облачная копия</strong><span>{channelLabel(status.cloud)}</span>{#if status.cloud?.lastSuccessAt}<small
          >{date(status.cloud.lastSuccessAt)}</small
        >{/if}</div
    >
  </div>
  <p class="small muted">Ежедневная копия в 04:00 МСК. Храним 7 дневных и 3 более старые недельные точки за 30 дней.</p>
  {#if status.pendingUploads}<p class="small notice"
      >Ожидают загрузки: {status.pendingUploads}.{#if status.nextRetryAt}
        Следующая попытка: {date(status.nextRetryAt)}.{/if} Копии сохраняются по правилам хранения.</p
    >{/if}
  {#if directory}<div>Каталог на сервере<code>{directory}</code></div>{/if}
  <button class="outline" disabled={busy} onclick={refresh}>Обновить список копий</button>
  {#if error}<p role="alert">{error}</p>{/if}
  {#each files as file}
    <article
      ><div
        ><strong>{date(file.createdAt)}</strong><small>{file.filename}</small><small
          >{(file.size / 1024).toFixed(1)} КБ</small
        ></div
      ><a class="outline" href={`/api/v1/backups/${encodeURIComponent(file.filename)}`} download={file.filename}
        >Скачать копию</a
      ></article
    >
  {/each}
  {#if !busy && !error && !files.length}<p class="small muted"
      >{configured ? 'Сохранённых файлов пока нет' : 'Резервное копирование не настроено'}</p
    >{/if}
  <BackupRestore available={status.restoreAvailable ?? false} />
</div>

<style>
  .channels {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 1rem;
    margin: 1rem 0;
  }
  .channels div,
  article div {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  code,
  small {
    overflow-wrap: anywhere;
    white-space: normal;
  }
  code {
    display: block;
    margin: 0.5rem 0;
  }
  article {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem 0;
    border-bottom: 1px solid var(--border);
  }
  article div {
    min-width: 0;
    flex: 1 1 200px;
  }
  a {
    white-space: nowrap;
  }
</style>
