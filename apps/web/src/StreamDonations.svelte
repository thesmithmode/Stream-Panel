<script lang="ts">
  import PersonPicker from './PersonPicker.svelte';
  import { screenData } from './screen-data';
  import AudioDonation from './AudioDonation.svelte';
  import { isAudioDonation } from './labels';
  import { onMount, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { api, date, donationMoney, getProfile, rescanDonations } from './api';
  import { routeUrl } from './route';
  type Donation = {
    id: string;
    personId: string | null;
    personName: string | null;
    amountMinor: string;
    currency: string;
    rubAmountMinor?: string | null;
    exchangeRateDate?: string | null;
    occurredAtMs: number | null;
    sourceTime?: string | null;
    sessionIds?: string[];
    message: string;
    originalActorName: string;
    revision: number;
  };
  type Candidate = { id: string; name: string; messages: number };
  let {
    connection,
    sessionId,
    onPerson,
    onStream,
    changed,
  }: {
    connection: string;
    sessionId?: string;
    onPerson: (id: string) => void;
    onStream: (id: string) => void;
    changed: () => Promise<void>;
  } = $props();
  const origin = history.state?.donationsOrigin;
  const savedOffset =
    !untrack(() => sessionId) &&
    origin?.profile === getProfile() &&
    Number.isSafeInteger(origin?.offset) &&
    origin.offset >= 0
      ? origin.offset
      : 0;
  let loaded = $state(false);
  let rows = $state<Donation[]>([]),
    total = $state<number | null>(null),
    statisticsCount = $state<number | null>(null),
    offset = $state<number>(savedOffset),
    displayedOffset = $state(0),
    loading = $state(false),
    busy = $state(false),
    error = $state(''),
    cachedAt = $state<number | null>(null);
  let editing = $state<Donation | null>(null),
    candidates = $state<Candidate[]>([]),
    recipient = $state(''),
    finding = $state(false),
    editorError = $state(''),
    editorConflict = $state(false);
  const value = (row: Donation) => (/^\d+$/.test(row.amountMinor) ? donationMoney(row) : 'Сумма неизвестна');
  let generation = 0,
    editorGeneration = 0;

  let importError = $state('');
  const showAll = $derived(!sessionId);
  function openStream(event: MouseEvent, id: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.replaceState({ ...history.state, donationsOrigin: { profile: getProfile(), offset: displayedOffset } }, '');
    onStream(id);
  }
  async function refresh(force = false) {
    const ticket = ++generation;
    const requestedOffset = offset;
    loading = true;
    type Page = { items: Donation[]; total: number; statisticsCount?: number };
    const apply = (result: Page, savedAt?: number) => {
      if (ticket !== generation || !Array.isArray(result?.items) || !Number.isFinite(result.total)) return;
      cachedAt = savedAt ?? null;
      rows = result.items;
      total = result.total;
      displayedOffset = requestedOffset;
      loaded = true;
      statisticsCount = result.statisticsCount ?? result.total;
    };
    try {
      const result = await screenData<Page>(
        `donations?${showAll ? '' : `session=${encodeURIComponent(sessionId!)}&`}offset=${offset}&limit=10`,
        'donations',
        undefined,
        force,
        apply,
      );
      if (ticket === generation && requestedOffset > 0 && requestedOffset >= result.total) {
        offset = Math.max(0, Math.floor((result.total - 1) / 10) * 10);
      } else apply(result);
      if (ticket === generation) error = '';
    } catch (e) {
      if (ticket === generation) {
        error = (e as Error).message;
      }
    } finally {
      if (ticket === generation) loading = false;
    }
  }
  $effect(() => {
    sessionId;
    offset;
    showAll;
    untrack(() => void refresh());
    return () => {
      generation++;
    };
  });
  onMount(() => {
    const update = (event: Event) =>
      void refresh(!(event instanceof CustomEvent) || !event.detail?.validated || !!event.detail.force);
    window.addEventListener('sp:data-refresh', update);
    return () => {
      editorGeneration++;
      window.removeEventListener('sp:data-refresh', update);
    };
  });
  async function edit(row: Donation) {
    const ticket = ++editorGeneration;
    editing = row;
    recipient = row.personId ?? '';
    candidates = [];
    finding = true;
    editorError = '';
    editorConflict = false;
    try {
      const suggested = await api<Candidate[]>(`donations/${encodeURIComponent(row.id)}/candidates`);
      if (ticket === editorGeneration) candidates = suggested;
    } catch (e) {
      if (ticket === editorGeneration) editorError = (e as Error).message;
    } finally {
      if (ticket === editorGeneration) finding = false;
    }
  }
  async function assign() {
    if (!editing || !recipient || busy || editorConflict) return;
    busy = true;
    editorError = '';
    try {
      await api(`donations/${encodeURIComponent(editing.id)}/assign`, {
        personId: recipient,
        revision: editing.revision,
      });
      editing = null;
      editorGeneration++;
      await changed().catch(() => (error = 'Привязка сохранена, но список не обновился.'));
    } catch (e) {
      editorConflict = (e as Error).message.includes('DONATION_CONFLICT');
      editorError = editorConflict
        ? 'Привязка уже изменилась. Закройте форму и откройте донат снова.'
        : (e as Error).message;
      await refresh(true);
    } finally {
      busy = false;
    }
  }
  async function rescan() {
    busy = true;
    error = '';
    try {
      importError = await rescanDonations();
      await changed();
    } catch (e) {
      importError = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

{#if showAll || (total ?? 0) > 0 || error || importError}
  <section class="panel stream-donations" aria-label={sessionId ? 'Донаты стрима' : 'Все донаты'} aria-busy={loading}>
    <header
      ><h2
        >{sessionId ? 'Донаты стрима' : 'Все донаты'}
        {#if statisticsCount !== null}<span class="small muted">{statisticsCount}</span>{/if}</h2
      ><button class="icon-button" aria-label="Обновить донаты" disabled={busy || loading} onclick={rescan}
        ><Icon name="refresh" size={18} /></button
      ></header
    >
    <div class="donation-list">
      {#if cachedAt !== null}<p class="small muted">Сохранено {date(cachedAt)}</p>{/if}
      {#if total !== null && statisticsCount !== null && total !== statisticsCount}<p class="small muted"
          >В статистике: {statisticsCount} · Всего записей: {total}. Донаты исключённых аккаунтов сохранены в журнале.</p
        >{/if}
      {#if connection === 'disconnected' || connection === 'error'}<p class="small muted"
          >DonationAlerts не подключён. Проверьте «Интеграции».</p
        >{/if}
      {#if importError}<p class="notice error" role="alert">{importError}</p>{/if}
      {#if error}<p class="notice error" role="alert">{error}</p>{/if}
      {#if error}<button class="outline small" disabled={loading} onclick={() => void refresh(true)}
          >Повторить загрузку</button
        >{/if}
      {#each rows as row (row.id)}<article data-donation-id={row.id}>
          <div class="donation-summary"
            ><div class="donation-owner"
              >{#if row.personId}<button
                  class="text-button"
                  aria-label={`Связан: ${row.personName}`}
                  onclick={() => onPerson(row.personId!)}>{row.personName}</button
                >{#if row.originalActorName && row.originalActorName !== row.personName}<small class="muted"
                    >{row.originalActorName}</small
                  >{/if}{:else}<span>{row.originalActorName || 'Аноним'}</span>{/if}</div
            ><strong>{value(row)}</strong><button
              class="icon-button"
              aria-label="Привязать к человеку"
              title={row.personId ? 'Изменить привязку' : 'Привязать к человеку'}
              disabled={busy}
              onclick={() => void edit(row)}><Icon name={row.personId ? 'pencil' : 'connections'} size={18} /></button
            ></div
          >
          <time class="small muted"
            >{row.occurredAtMs === null && row.sourceTime
              ? `${row.sourceTime} · время DA`
              : date(row.occurredAtMs)}</time
          >
          {#if showAll && row.sessionIds?.length}
            {@const linked = [...new Set(row.sessionIds)]}
            {#each linked as id, index (id)}<a
                class="donation-stream small"
                href={routeUrl({ view: 'stream', session: id, person: '', profile: getProfile() })}
                aria-label={linked.length === 1
                  ? 'Открыть эфир доната'
                  : `Открыть эфир доната ${index + 1} из ${linked.length}`}
                onclick={(event) => openStream(event, id)}
                >{linked.length === 1 ? 'К эфиру' : `Эфир ${index + 1}`}<Icon name="arrow" size={14} /></a
              >{/each}
          {:else if showAll}<span class="small muted">Без привязки к эфиру</span>{/if}
          {#if row.message}<p class="donation-message"
              >{#if isAudioDonation({ text: row.message })}<AudioDonation
                  text={row.message}
                />{:else}{row.message}{/if}</p
            >{/if}
          {#if editing?.id === row.id}<form
              class="donation-editor"
              onsubmit={(e) => {
                e.preventDefault();
                void assign();
              }}
            >
              {#if finding}<p class="small muted" role="status">Ищем участников…</p>{:else if candidates.length}<p
                  class="small muted">Писали в чат за 2 минуты до и после доната — выберите, если узнаёте человека.</p
                ><div class="candidate-list"
                  >{#each candidates as candidate}<button
                      type="button"
                      class="outline small"
                      class:active={recipient === candidate.id}
                      onclick={() => (recipient = candidate.id)}
                      >{candidate.name}<span class="muted">{candidate.messages} сообщ.</span></button
                    >{/each}</div
                >{:else}<p class="small muted"
                  >{row.occurredAtMs === null
                    ? 'Время доната неизвестно: подсказки по чату недоступны.'
                    : 'В этом интервале сообщений нет. Найдите человека по имени.'}</p
                >{/if}
              {#if editorError}<p role="alert" class="notice error">{editorError}</p>{/if}
              <PersonPicker label="Получатель привязки доната" bind:value={recipient} disabled={busy || finding} />
              <div class="actions"
                ><button class="primary small" disabled={busy || finding || editorConflict || !recipient}
                  >Сохранить привязку</button
                ><button
                  type="button"
                  class="outline small"
                  onclick={() => {
                    editing = null;
                    editorGeneration++;
                  }}>Отмена</button
                ></div
              >
            </form>{/if}
        </article>{/each}
      {#if loading && !loaded}<p class="muted" role="status">Загружаем донаты…</p>{:else if loaded && !rows.length}<p
          class="muted">{showAll ? 'Сохранённых донатов пока нет.' : 'Донатов в этом стриме пока нет.'}</p
        >{/if}
      {#if total !== null && total > 10}<div class="actions"
          ><button
            class="outline small"
            disabled={loading || displayedOffset === 0}
            onclick={() => (offset = Math.max(0, displayedOffset - 10))}>Предыдущие</button
          ><span class="small muted">{displayedOffset + 1}–{Math.min(displayedOffset + 10, total)} из {total}</span
          ><button
            class="outline small"
            disabled={loading || displayedOffset + 10 >= total}
            onclick={() => (offset = displayedOffset + 10)}>Следующие</button
          ></div
        >{/if}
    </div>
  </section>
{/if}

<style>
  header {
    gap: 12px;
    flex-wrap: wrap;
  }
  h2 {
    display: flex;
    align-items: baseline;
    gap: 10px;
  }
  .donation-stream {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    min-width: 44px;
    margin-inline-start: 8px;
    gap: 3px;
    color: var(--accent);
  }
  .donation-list {
    padding: 0 18px 12px;
  }
  article {
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
  }
  article:last-child {
    border-bottom: 0;
  }
  .donation-summary,
  .donation-owner {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .donation-summary {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto 44px;
    gap: 8px;
    margin-bottom: 0;
  }
  .donation-owner {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .donation-owner > span,
  .donation-owner > small,
  .donation-owner > button {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .donation-owner .text-button {
    text-align: left;
    white-space: normal;
    min-height: 44px;
    overflow-wrap: anywhere;
    padding-block: 8px;
  }
  .donation-summary strong {
    color: var(--text);
    font-size: 17px;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .donation-message {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin: 4px 0;
    color: var(--text);
  }
  .donation-editor {
    display: grid;
    gap: 10px;
    padding: 14px;
    border-radius: 8px;
    background: var(--bg);
    margin-top: 12px;
  }
  .candidate-list {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .candidate-list button {
    display: flex;
    gap: 8px;
    min-height: 44px;
  }
  .stream-donations > header > button {
    min-width: 44px;
    min-height: 44px;
  }
  .candidate-list button.active {
    border-color: var(--accent);
  }
  .donation-list > .actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 8px;
    margin-block: 12px 4px;
  }
  .donation-list > .actions > :last-child {
    justify-self: end;
  }
  .donation-list > .actions > button {
    min-width: 44px;
    min-height: 44px;
  }
  .donation-list > .actions > span {
    text-align: center;
    white-space: nowrap;
  }
  @media (max-width: 600px) {
    .donation-summary {
      grid-template-columns: minmax(36%, 1fr) minmax(0, auto) 44px;
      column-gap: 6px;
    }
    .donation-owner {
      grid-column: 1;
    }
    .donation-summary > strong {
      grid-column: 2;
      grid-row: 1;
      font-size: 15px;
      overflow-wrap: anywhere;
      text-align: right;
      max-width: 100%;
      min-width: 0;
    }
    .donation-summary > .icon-button {
      grid-column: 3;
      grid-row: 1;
      min-width: 44px;
      min-height: 44px;
    }
    .donation-stream {
      display: inline-flex;
      align-items: center;
      min-height: 44px;
      min-width: 44px;
      margin-inline-start: 8px;
      gap: 3px;
      color: var(--accent);
    }
    .donation-list {
      padding: 0 12px 12px;
    }
    .donation-list article > time {
      font-size: 11px;
    }
    .donation-list > .actions {
      gap: 6px;
    }
    .donation-list > .actions > button {
      padding-inline: 8px;
      white-space: normal;
    }
  }
</style>
