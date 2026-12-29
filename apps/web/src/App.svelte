<script lang="ts">
  import { screenVersion, refreshInterval, type Changes } from './refresh-policy';
  import {
    getServerRevision,
    setServerVersions,
    bumpReadRevision,
    getAuthorizationRevision,
    getDataRevision,
  } from './api';
  import { bindStreamVersion, clearAnalyticsCache } from './analytics-cache';
  import DonationTotal from './DonationTotal.svelte';
  import ComparisonPanel from './ComparisonPanel.svelte';
  import StreamHistory from './StreamHistory.svelte';
  import PeriodSelect from './PeriodSelect.svelte';
  import { onMount, tick } from 'svelte';
  import { initializeNavigation, saveNavigation, canGoBack, rememberScroll, navigationScroll } from './navigation';
  import { readRoute, routeUrl, type HistoryMode, type View } from './route';
  import { moscowDay, type CalendarDay } from '../../../packages/core/src/stream-calendar';
  import { screenData } from './screen-data';
  import { PanelCache } from './panel-cache';
  import { authorizeViewedData, readViewed, viewedStorageUnavailable } from './viewed-data';
  import { PROFILES } from '../../../packages/core/src/profiles';
  import { ConnectionError } from './request';
  import { isOutdatedRelease } from './release';
  import { viewRequests } from './view-requests';
  import Icon from './Icon.svelte';
  import Confirmation from './Confirmation.svelte';
  import { confirmAction } from './confirmation.svelte';

  import Overview from './Overview.svelte';
  import ChannelOverview from './ChannelOverview.svelte';
  import Settings from './Settings.svelte';
  import StreamDonations from './StreamDonations.svelte';
  import Analytics from './Analytics.svelte';

  import Connections from './Connections.svelte';
  let peoplePeriod = $state('');
  let routeSection = $state(''),
    returnTo = $state('');
  import People from './People.svelte';
  import { api, setCsrf, getProfile, setProfile, type Profile, type Session, type Summary } from './api';

  type AuthUser = {
    profile: Profile;
    accountProfile: Profile;
    username: string;
    displayName: string;
    allowedProfiles: Profile[];
    canManageBackups: boolean;
    canViewCredentials: boolean;
  };
  type AuthStatus = { csrf: string; profile: Profile | null; user?: AuthUser | null };

  let retryInitialization = () => {};
  let autoRefresh = $state(true),
    refreshSeconds = $state(60);
  let refreshOpen = $state(false);
  let refreshTrigger = $state<HTMLButtonElement>(),
    refreshClose = $state<HTMLButtonElement>();
  async function setRefreshOpen(open: boolean) {
    refreshOpen = open;
    await tick();
    if (refreshOpen === open) (open ? refreshClose : refreshTrigger)?.focus();
  }
  let storageUnavailable = $state(false);
  let lastSuccessfulRefresh = $state<number | null>(null);
  function toggleRefresh() {
    autoRefresh = !autoRefresh;
    if (autoRefresh) void action(async () => {});
  }
  let tab = $state('overview'),
    authorized = $state(false),
    loading = $state(true),
    error = $state(''),
    status = $state<any>(null),
    sessions = $state<Session[]>([]),
    summary = $state<Summary>({
      messages: 0,
      donations: 0,
      totals: {},
      chatters: null,
      lastPollAtMs: null,
      events: 0,
    }),
    sessionFilter = $state(''),
    personId = $state(''),
    busy = $state(false);
  let username = $state(''),
    password = $state(''),
    user = $state<AuthUser | null>(null);
  let profile = $state<Profile>(getProfile());
  const allowedProfiles = $derived<readonly Profile[]>(user?.allowedProfiles ?? PROFILES);
  $effect(() => {
    if (!authorized) {
      clearCachedScreens();
    }
  });
  let changes = $state<Changes | null>(null);
  const accessibleProfile = (next: Profile): Profile => (allowedProfiles.includes(next) ? next : allowedProfiles[0]!);
  let sessionPage = $state(0),
    historyHasMore = $state(false);
  type HistoryResult = { items: Session[]; hasMore: boolean } | Session[];
  function applySessions(value: HistoryResult) {
    // Older daemons can ignore pageInfo; continue to accept their plain array.
    sessions = Array.isArray(value) ? value : value.items;
    historyHasMore = Array.isArray(value) ? value.length >= 100 : value.hasMore;
  }
  let historyMode = $state<HistoryMode>('tiles');
  let calendarDay = $state(moscowDay(Date.now()));
  let calendarDays = $state<CalendarDay[] | null>(null);
  let historyPending = $state(false);
  let historyError = $state(false);
  let secondPageMissing = $state(false);
  let preferActiveMonthEpoch = -1;
  let calendarDayChosen = false;
  const calendarMonth = $derived(calendarDay.slice(0, 7));
  const inCalendar = () => tab === 'sessions' && historyMode === 'calendar';
  let selectedSessions = $state<Pick<Session, 'id' | 'ended_at_ms' | 'kind'>[]>([]);
  let comparison = $state<string[]>([]);
  $effect(() => {
    if (tab !== 'sessions' || comparison.length) return;
    const selection = history.state?.streamSelection;
    if (selection?.url !== location.search || selection.profile !== profile) return;
    // Back restores the pre-comparison selection. Keep that entry in sync
    // when the user then changes or cancels it.
    history.replaceState(
      { ...history.state, streamSelection: { ...selection, items: $state.snapshot(selectedSessions) } },
      '',
    );
  });
  let epoch = 0;
  let scopeReady = $state(false),
    connectionLost = $state(false),
    scopeMount = $state(0);
  let outdated = $state(false);
  let refreshTask: {
    epoch: number;
    versions: Promise<Changes>;
    task: Promise<void>;
    controller: AbortController;
  } | null = null;
  const cache = new PanelCache<AuthStatus>();
  const screenScope = () => ({
    profile,
    tab: tab as View,
    session: sessionFilter,
    page: sessionPage,
    day: inCalendar() ? calendarDay : null,
  });
  function clearCachedScreens() {
    clearAnalyticsCache();
    cache.clear();
  }
  function saveRoute(replace = false) {
    const url = routeUrl({
      view: tab as View,
      session: sessionFilter,
      person: personId,
      profile,
      section: routeSection,
      returnTo,
      period: tab === 'people' ? peoplePeriod : undefined,
      ...(tab === 'sessions' ? { historyMode, page: sessionPage, compare: comparison } : {}),
      ...(inCalendar() ? { month: calendarMonth, day: calendarDay } : {}),
    });
    saveNavigation(url, replace);
  }
  function clearScope(resetPage = true, keepHistoryMounted = false) {
    const retainedHistory = keepHistoryMounted && scopeReady;
    if (!keepHistoryMounted) scopeMount++;
    historyError = false;
    secondPageMissing = false;
    historyPending = tab === 'sessions';
    if (!keepHistoryMounted) calendarDays = null;
    changes = null;
    lastSuccessfulRefresh = null;
    if (!keepHistoryMounted) {
      selectedSessions = [];
      comparison = [];
    }
    if (resetPage) sessionPage = 0;
    sessions = [];
    historyHasMore = false;
    refreshTask?.controller.abort();
    busy = false;
    scopeReady = false;
    summary = { messages: 0, donations: 0, totals: {}, chatters: null, lastPollAtMs: null, events: 0 };
    const saved = cache.restore(screenScope(), getDataRevision(profile));
    const cachedStatus = cache.status(profile);
    status = cachedStatus?.value ?? null;
    if (saved) {
      ({ changes, sessions, summary, calendarDays, historyHasMore } = saved);
      historyPending = false;
      scopeReady = true;
    } else if (tab === 'sessions') {
      changes = cachedStatus?.changes ?? null;
      scopeReady = retainedHistory || status !== null;
    } else if (status !== null && viewRequests(tab as View, sessionFilter).length === 1) {
      // Child reads already use this profile's latest server versions. Do not
      // restart them on the first /changes response unless something changed.
      if (tab !== 'settings' && tab !== 'connections') changes = cachedStatus?.changes ?? null;
      scopeReady = true;
    }
  }
  function authorizeCache() {
    const account = user ? JSON.stringify([user.accountProfile, user.username]) : 'standalone';
    authorizeViewedData(account, user?.allowedProfiles ?? [profile]);
  }
  function historyQuery() {
    const q = new URLSearchParams();
    if (sessionPage) q.set('offset', String(sessionPage * 100));
    if (inCalendar()) q.set('day', calendarDay);
    q.set('pageInfo', '1');
    return q;
  }
  async function restoreViewedScreen(stillPending: () => boolean) {
    const current = epoch,
      requestedProfile = profile;
    if ((tab === 'sessions' && !comparison.length) || tab === 'stream') {
      const session = tab === 'sessions' ? historyQuery() : new URLSearchParams();
      if (tab === 'stream' && sessionFilter) session.set('session', sessionFilter);
      const legacy = new URLSearchParams(session);
      legacy.delete('pageInfo');
      const readSessions = async () => {
        const entry = await readViewed<HistoryResult>(
          requestedProfile,
          session.size ? 'sessions?' + session : 'sessions',
        );
        // An upgrade should not discard the last verified list while offline.
        if (entry || !session.has('pageInfo') || current !== epoch || !stillPending()) return entry;
        return readViewed<Session[]>(requestedProfile, legacy.size ? 'sessions?' + legacy : 'sessions');
      };
      const summaryQuery = new URLSearchParams(session);
      summaryQuery.set('compact', '1');
      const [savedSessions, savedSummary, savedCalendar] = await Promise.all([
        readSessions(),
        tab === 'stream' ? readViewed<Summary>(profile, 'summary?' + summaryQuery) : undefined,
        inCalendar() ? readViewed<CalendarDay[]>(profile, 'sessions/calendar?month=' + calendarMonth) : undefined,
      ]);
      if (current !== epoch || !stillPending()) return;
      if (savedSessions && (tab !== 'stream' || savedSummary) && (!inCalendar() || savedCalendar)) {
        applySessions(savedSessions.value);
        if (savedSummary) summary = savedSummary.value;
        if (savedCalendar) calendarDays = savedCalendar.value;
        // A persisted preview has no validated server revision.
        changes = null;
        historyPending = false;
        scopeReady = true;
      }
    } else scopeReady = true;
  }
  function restoreRoute() {
    const route = readRoute(location.search, getProfile()),
      selected = accessibleProfile(route.profile),
      denied = selected !== route.profile;
    epoch++;
    tab = denied && route.view === 'stream' ? 'sessions' : route.view;
    sessionFilter = denied ? '' : route.session;
    personId = denied ? '' : route.person;
    routeSection = route.section ?? '';
    if (route.view === 'analytics')
      analyticsSection = ['dynamics', 'time', 'audience'].includes(routeSection) ? routeSection : 'dynamics';
    returnTo = denied ? '' : (route.returnTo ?? '');
    peoplePeriod = route.period ?? '';
    sessionPage = route.view === 'sessions' && !denied ? (route.page ?? 0) : 0;
    historyMode = denied ? 'tiles' : (route.historyMode ?? 'tiles');
    const today = moscowDay(Date.now());
    calendarDay =
      !denied && route.month ? (route.day ?? (route.month === today.slice(0, 7) ? today : route.month + '-01')) : today;
    calendarDayChosen = !denied && !!route.day;
    preferActiveMonthEpoch =
      !denied && historyMode === 'calendar' && !calendarDayChosen && !route.compare?.length ? epoch : -1;
    setProfile(selected);
    profile = selected;
    clearScope(false);
    if (!denied && tab === 'sessions') {
      comparison = route.compare ?? [];
      const selection = history.state?.streamSelection;
      if (selection?.url === location.search && selection.profile === profile) selectedSessions = selection.items;
    }
  }
  function reportFailure(e: unknown) {
    if (e instanceof ConnectionError) {
      connectionLost = true;
      return;
    }
    connectionLost = !navigator.onLine;
    if (document.hidden || !navigator.onLine) return;
    error = authMessage((e as Error).message);
  }

  const authMessage = (code: string) =>
    ({
      INVALID_SESSION_GROUP: 'Выберите эфиры в пределах 31 дня (до 100 частей). Активным может быть только последний.',
      SESSION_ACTIVE: 'Сначала дождитесь завершения эфира.',
      SESSION_GROUP_NOT_FOUND: 'Объединение уже отменено. Обновите список.',
      INVALID_LOGIN: 'Неверный логин или пароль',
      LOGIN_RATE_LIMIT: 'Слишком много попыток. Попробуйте позже.',
      LOGIN_REQUIRED: 'Войдите в свой профиль',
      LOCAL_LOGIN_REQUIRED: 'Войдите в свой профиль',
    })[code] ?? code;
  async function login() {
    busy = true;
    error = '';
    try {
      const authorization = getAuthorizationRevision();
      const result = await api<{ csrf: string; user: AuthUser }>('auth/login', { username, password });
      if (authorization !== getAuthorizationRevision()) return;
      password = '';
      epoch++;
      setCsrf(result.csrf);
      user = result.user;
      if (result.user?.profile) {
        setProfile(result.user.profile);
        profile = result.user.profile;
      }
      authorizeCache();
      await refresh();
      if (authorization !== getAuthorizationRevision()) return;
      authorized = true;
      saveRoute(true);
    } catch (e) {
      reportFailure(e);
    } finally {
      busy = false;
      retryInitialization();
    }
  }
  function isConfirmedPlatformUrl(entry: { platform: string; url: string }): boolean {
    try {
      const url = new URL(entry.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
      if (entry.platform === 'youtube')
        return (
          (url.hostname === 'youtube.com' || url.hostname === 'www.youtube.com') &&
          url.pathname === '/watch' &&
          Boolean(url.searchParams.get('v'))
        );
      return (
        entry.platform === 'twitch' &&
        (url.hostname === 'twitch.tv' || url.hostname === 'www.twitch.tv') &&
        /^\/[A-Za-z0-9_]+(?:\/.*)?$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  }
  const titles: Record<string, string> = {
    overview: 'Итоги канала',
    stream: 'Стрим',
    sessions: 'Стримы',
    people: 'Люди',
    analytics: 'Аналитика',
    donations: 'Донаты',
    connections: 'Интеграции',
    settings: 'Настройки',
  };
  let analyticsSection = $state('dynamics');
  const nav = [
    ['overview', 'Обзор'],
    ['sessions', 'Стримы'],
    ['analytics', 'Аналитика'],
    ['people', 'Люди'],
    ['donations', 'Донаты'],
    ['connections', 'Интеграции'],
    ['settings', 'Настройки'],
  ] as const;
  let reportRevision = $state(0);
  async function waitForVersion() {
    // Navigation starts refresh in the same tick as the new screen mounts.
    await tick();
    if (refreshTask?.epoch === epoch) await refreshTask.versions;
    else if (!getServerRevision(profile, 'stream:' + sessionFilter)) await refresh();
  }
  function updateVersions(next: Changes, fresh: boolean) {
    const scope = 'stream:' + sessionFilter;
    const previous = getServerRevision(profile, scope);
    setServerVersions(profile, next);
    if (fresh && scopeReady) bumpReadRevision(profile);
    if (tab !== 'stream') return;
    if (!previous) bindStreamVersion(profile, sessionFilter);
    if (fresh || (previous && previous !== getServerRevision(profile, scope))) reportRevision++;
  }
  function readHistory(
    key: string,
    path: string,
    domain: string,
    signal: AbortSignal,
    fresh: boolean,
    current: number,
  ) {
    const target = key === 'sessions' ? `sessions?${historyQuery()}` : path;
    return screenData<HistoryResult | CalendarDay[]>(target, domain, signal, fresh, (cached) => {
      if (current !== epoch) return;
      if (key === 'calendar') calendarDays = cached as CalendarDay[];
      else {
        applySessions(cached as HistoryResult);
        historyPending = false;
      }
    }).catch(() => null);
  }
  function startHistoryRead(current: number, signal: AbortSignal) {
    if (tab !== 'sessions' || !historyPending || inCalendar() || !changes) return;
    const domain = 'stream-history:' + screenVersion('sessions', '', changes);
    const task = screenData<HistoryResult>(`sessions?${historyQuery()}`, domain, signal).catch(() => null);
    void task.then((result) => {
      if (current !== epoch || signal.aborted || !result || !historyPending) return;
      applySessions(result);
      historyPending = false;
    });
    return { domain, task };
  }
  async function refresh(fresh = false, initialStatus?: AuthStatus, affectedPeople?: string[]) {
    const current = epoch;
    if (refreshTask?.epoch === current) {
      if (!fresh) return refreshTask.task;
      // A click or completed mutation needs a read started after that action.
      await refreshTask.task.catch(() => {});
      if (current !== epoch) return;
    }
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(new ConnectionError()), 12000);
    let pending = true;
    let earlyHistory: ReturnType<typeof startHistoryRead>;
    if (
      !fresh &&
      !initialStatus &&
      authorized &&
      status &&
      !comparison.length &&
      ((tab === 'sessions' && historyPending) || (tab === 'stream' && !scopeReady))
    ) {
      earlyHistory = startHistoryRead(current, controller.signal);
      void restoreViewedScreen(() => pending && !controller.signal.aborted && (!earlyHistory || historyPending));
    }
    const query = new URLSearchParams(sessionFilter ? { session: sessionFilter } : {});
    const versions = api<Changes>(`changes?${query}`, undefined, controller.signal);
    const task = (async () => {
      const next = await versions;
      if (current !== epoch) return;
      const previous = changes,
        changed =
          !previous ||
          screenVersion(tab as View, sessionFilter, previous, peoplePeriod) !==
            screenVersion(tab as View, sessionFilter, next, peoplePeriod);
      const connectionsChanged =
        cache.needsStatus(profile, next, performance.now()) ||
        (!previous && (tab === 'settings' || tab === 'connections'));
      const subscribersChanged =
        !previous ||
        previous.versions.subscribers !== next.versions.subscribers ||
        previous.versions.follows !== next.versions.follows;
      updateVersions(next, fresh);
      const history = tab === 'sessions' && !comparison.length;
      const calendar = inCalendar();
      const requests = viewRequests(tab as View, sessionFilter, comparison.length > 0);
      if (history && calendar) requests.push(['calendar', 'sessions/calendar?month=' + calendarMonth]);
      const historyDomain = 'stream-history:' + screenVersion('sessions', '', next);
      const values = Object.fromEntries(
        await Promise.all(
          requests
            .filter(([key]) =>
              key === 'status'
                ? connectionsChanged || fresh || !!initialStatus
                : changed ||
                  fresh ||
                  !scopeReady ||
                  (history &&
                    (earlyHistory ||
                      historyPending ||
                      historyError ||
                      secondPageMissing ||
                      preferActiveMonthEpoch === current)),
            )
            .map(async ([key, path]) => {
              if (history && (key === 'sessions' || key === 'calendar')) {
                const result =
                  key === 'sessions' && earlyHistory?.domain === historyDomain
                    ? await earlyHistory.task
                    : await readHistory(key, path, historyDomain, controller.signal, fresh, current);
                return [key, result];
              }
              return [
                key,
                key === 'status' && initialStatus ? initialStatus : await api(path, undefined, controller.signal),
              ];
            }),
        ),
      );
      pending = false;
      if (current !== epoch) return;
      if (values.status) {
        status = values.status;
        setCsrf(status.csrf);
        user = status.user ?? user;
        authorizeCache();
      }
      if (status) status = { ...status, sync: next.sync, twitchIntervalTime: next.twitchIntervalTime };
      cache.updateStatus(profile, next, status, values.status ? performance.now() : undefined);
      changes = next;
      outdated = isOutdatedRelease(next.release);
      if (values.sessions) applySessions(values.sessions);
      if (calendar && values.calendar) calendarDays = values.calendar;
      if (history && values.sessions !== undefined) {
        historyPending = false;
        if (values.sessions) secondPageMissing = false;
        historyError = values.sessions === null || (calendar && values.calendar === null);
      }
      // An unscoped calendar entry or a newly chosen month asks for actual sessions. Explicit
      // day links, clicks and Back must retain the selected day even if it is empty.
      if (preferActiveMonthEpoch === current && calendar && Array.isArray(values.calendar)) {
        preferActiveMonthEpoch = -1;
        const latest = (values.calendar as CalendarDay[]).at(-1)?.day;
        if (latest && latest !== calendarDay) {
          calendarDay = latest;
          sessionPage = 0;
          loadHistoryScope(true, true);
          return;
        }
      }
      if (history && sessionPage > 0 && values.sessions && !sessions.length && !historyError) {
        // A deletion or old deep link can put the selection past the end. Jump once, not page by page.
        const emptyPage = sessionPage;
        sessionPage = 0;
        loadHistoryScope(true, true);
        // Keep the first-page preview, but never offer a page we just confirmed is empty.
        secondPageMissing = emptyPage === 1;
        return;
      }
      if (history && selectedSessions.length && values.sessions) {
        selectedSessions = selectedSessions.map((item) => {
          const session = sessions.find((s) => s.id === item.id);
          return session ? { id: session.id, ended_at_ms: session.ended_at_ms, kind: session.kind } : item;
        });
      }
      if (values.summary && (previous || !scopeReady || JSON.stringify(values.summary) !== JSON.stringify(summary)))
        summary = values.summary;
      scopeReady = true;
      connectionLost = !navigator.onLine;
      error = '';
      if (!historyError) {
        lastSuccessfulRefresh = Date.now();
        if (!comparison.length)
          cache.save(screenScope(), getDataRevision(profile), {
            changes: next,
            sessions,
            summary,
            calendarDays,
            historyHasMore,
          });
      }
      if (changed || fresh)
        window.dispatchEvent(
          new CustomEvent('sp:data-refresh', {
            detail: { validated: true, force: fresh, initial: !previous, affectedPeople },
          }),
        );
      if (!previous || previous.versions.activity !== next.versions.activity)
        window.dispatchEvent(new Event('sp:stream-bands-refresh'));
      if (subscribersChanged || fresh) window.dispatchEvent(new Event('sp:subscribers-refresh'));
      window.dispatchEvent(new Event('sp:clock-refresh'));
    })();
    refreshTask = { epoch: current, versions, task, controller };
    try {
      await task;
    } finally {
      pending = false;
      clearTimeout(deadline);
      if (refreshTask?.task === task) refreshTask = null;
    }
  }
  async function action(fn: () => Promise<void>, fresh = true) {
    const current = epoch;
    if (fresh) busy = true;
    error = '';
    try {
      await fn();
      if (current === epoch) await refresh(fresh);
    } catch (e) {
      if (current === epoch) {
        if (tab === 'sessions' && historyPending) {
          historyPending = false;
          historyError = true;
        }
        reportFailure(e);
      }
    } finally {
      if (current === epoch && fresh) busy = false;
      retryInitialization();
    }
  }
  function navigate(next: string, person = '', replace = false, section = '') {
    if (next === 'analytics') analyticsSection = 'dynamics';
    routeSection = section;
    returnTo = '';
    epoch++;
    if (next !== 'stream') sessionFilter = '';
    if (next === 'sessions') {
      historyMode = 'tiles';
      calendarDay = moscowDay(Date.now());
      calendarDayChosen = false;
    }
    tab = next;
    personId = person;
    clearScope();
    saveRoute(replace);
    window.scrollTo({ top: 0, behavior: 'instant' });
    void action(async () => {}, false);
  }
  function loadHistoryScope(keepMonth = false, replace = false) {
    epoch++;
    if (!keepMonth) calendarDays = null;
    clearScope(false, true);
    saveRoute(replace);
    void action(async () => {}, false);
  }
  function setHistoryMode(mode: HistoryMode) {
    if (mode === historyMode) return;
    const calendarChanged = inCalendar() || mode === 'calendar';
    historyMode = mode;
    if (calendarChanged) {
      sessionPage = 0;
      loadHistoryScope();
      if (mode === 'calendar' && !calendarDayChosen) preferActiveMonthEpoch = epoch;
    } else saveRoute();
  }
  function setCalendarMonth(month: string) {
    setCalendarDay(month + '-01');
    preferActiveMonthEpoch = epoch;
  }
  function setCalendarDay(day: string) {
    calendarDayChosen = true;
    preferActiveMonthEpoch = -1;
    if (day === calendarDay) return;
    const keepMonth = day.startsWith(calendarMonth + '-');
    calendarDay = day;
    sessionPage = 0;
    loadHistoryScope(keepMonth);
  }
  function openStream(id: string) {
    sessionFilter = id;
    navigate('stream');
  }
  function openPerson(id: string) {
    const origin =
      returnTo ||
      routeUrl({
        view: tab as View,
        session: sessionFilter,
        person: personId,
        profile,
        section: routeSection,
        period: tab === 'people' ? peoplePeriod : undefined,
      });
    navigate('people', id);
    returnTo = origin;
    saveRoute(true);
  }
  function goBack() {
    if (canGoBack()) {
      rememberScroll();
      history.back();
      return;
    }
    if (comparison.length) {
      comparison = [];
      loadHistoryScope(false, true);
      return;
    }
    // A direct link has no in-app predecessor. Return to its natural parent.
    if (tab === 'people' && personId) {
      personId = '';
      routeSection = '';
      returnTo = '';
      saveRoute(true);
      return;
    }
    if (tab === 'people' && returnTo) {
      saveNavigation(returnTo, true);
      restoreRoute();
      void action(async () => {}, false);
      return;
    }
    navigate(tab === 'stream' ? 'sessions' : 'overview', '', true);
  }
  function sectionChanged(section: string) {
    routeSection = section;
    saveRoute();
  }
  function compareSelected() {
    history.replaceState(
      {
        ...history.state,
        streamSelection: { url: location.search, profile, items: $state.snapshot(selectedSessions) },
      },
      '',
    );
    comparison = selectedSessions.map((s) => s.id);
    saveRoute();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  async function mergeSelected() {
    const ids = selectedSessions.map((s) => s.id),
      current = epoch;
    if (
      !(await confirmAction(
        'Объединить стримы?',
        `Выбрано: ${ids.length}. Статистика будет общей, перерывы сохранятся. Объединение можно отменить.`,
        'Объединить',
      )) ||
      current !== epoch
    )
      return;
    await api('sessions/merge', { sessionIds: ids });
    if (current === epoch) selectedSessions = [];
  }
  async function unmergeSession(id: string) {
    const current = epoch;
    if (
      !(await confirmAction('Разъединить стрим?', 'Каждая исходная часть снова появится отдельно.', 'Разъединить')) ||
      current !== epoch
    )
      return;
    await api(`sessions/${id}/unmerge`, {});
    selectedSessions = [];
  }
  async function switchProfile(next: Profile) {
    if (!allowedProfiles.includes(next) || next === profile) return;
    const current = epoch,
      selectedProfile = profile;
    const stream = tab === 'stream' ? sessions.find((s) => s.id === sessionFilter) : undefined;
    let destination: string | null = null;
    try {
      if (stream) {
        try {
          destination = await api<string | null>(
            `sessions/match-profile?${new URLSearchParams({ session: stream.id, profile: next })}`,
            undefined,
            undefined,
            profile,
          );
        } catch (e) {
          if (!['NOT_FOUND', 'HTTP_404'].includes((e as Error).message)) throw e;
          const latest = await api<string | null>('sessions/match?startedAt=0&latest=1', undefined, undefined, profile);
          destination = await api<string | null>(
            `sessions/match?${new URLSearchParams({ startedAt: String(stream.started_at_ms), latest: latest === stream.id ? '1' : '0' })}`,
            undefined,
            undefined,
            next,
          );
        }
      }
    } catch (e) {
      if (current === epoch) reportFailure(e);
      return;
    }
    if (current !== epoch || profile !== selectedProfile) return;
    routeSection = '';
    returnTo = '';
    epoch++;
    if (tab === 'stream' && !destination) tab = 'sessions';
    setProfile(next);
    profile = next;
    personId = '';
    error = '';
    sessionFilter = destination ?? '';
    clearScope();
    saveRoute();
    await action(async () => {}, false);
    if (outdated) location.reload();
  }
  onMount(() => {
    initializeNavigation();
    let alive = true,
      initializing = false,
      pendingInitialization = false,
      lastRefresh = performance.now();
    const update = () => {
      if (!alive || !autoRefresh || busy || initializing || document.hidden || !navigator.onLine) return;
      if (!authorized) {
        if (connectionLost && !username && !password) void initialize();
        return;
      }
      const current = epoch;
      void refresh().catch((e) => {
        if (current !== epoch || !alive) return;
        reportFailure(e);
      });
    };
    const timer = setInterval(() => {
      // Scheduling uses elapsed time. Human-facing timestamps still use the wall
      // clock, but resetting it must not silence collection/backup health updates.
      const now = performance.now();
      if (now - lastRefresh >= refreshInterval(refreshSeconds, tab as View, sessionFilter, changes) * 1000) {
        lastRefresh = now;
        update();
      }
    }, 1000);
    async function initialize() {
      if (initializing || busy) {
        pendingInitialization = true;
        return;
      }
      pendingInitialization = false;
      initializing = true;
      const authorization = getAuthorizationRevision();
      restoreRoute();
      loading = true;
      error = '';
      try {
        const key = new URLSearchParams(location.hash.slice(1)).get('key');
        if (key) {
          try {
            const response = await api<{ csrf: string }>('bootstrap', { key });
            setCsrf(response.csrf);
          } catch (bootstrapError) {
            try {
              await api('status');
            } catch {
              throw bootstrapError;
            }
          }
          history.replaceState(history.state, '', location.pathname + location.search);
        }
        // Establish account permissions before using a persisted or URL-selected profile.
        // Older standalone collectors may lack this route; retain their status flow.
        let initialStatus: AuthStatus | undefined;
        try {
          const identity = await api<{
            csrf?: string;
            user: AuthUser | null;
            status?: AuthStatus;
          }>('auth/me?status=1');
          user = identity.user;
          restoreRoute();
          if (identity.status?.profile === profile) initialStatus = identity.status;
        } catch (e) {
          if ((e as Error).message !== 'NOT_FOUND' && (e as Error).message !== 'HTTP_404') throw e;
        }
        const authProfile = profile,
          auth = initialStatus ?? (await api<AuthStatus>('status'));
        if (!alive || authorization !== getAuthorizationRevision()) return;
        setCsrf(auth.csrf);
        user = auth.user ?? user;
        restoreRoute();
        authorizeCache();
        if (!alive) return;
        if (profile === authProfile) {
          status = auth;
          const restoring = epoch;
          await restoreViewedScreen(() => alive);
          if (!alive || restoring !== epoch || authorization !== getAuthorizationRevision()) return;
          authorized = true;
          loading = false;
        }
        if (!alive || authorization !== getAuthorizationRevision()) return;
        const current = epoch;
        await refresh(false, profile === authProfile ? auth : undefined);
        if (!alive || current !== epoch) return;
        authorized = true;
        saveRoute(true);
      } catch (e) {
        reportFailure(e);
      } finally {
        loading = false;
        initializing = false;
        if (pendingInitialization && alive) void initialize();
      }
    }
    retryInitialization = () => {
      if (pendingInitialization && alive) void initialize();
    };
    const authorizationLost = () => {
      epoch++;
      authorized = false;
      refreshTask?.controller.abort();
      clearCachedScreens();
      user = null;
      clearScope();
    };
    const profileDenied = (event: Event) => {
      const denied = (event as CustomEvent<Profile>).detail;
      clearCachedScreens();
      if (denied !== profile) return;
      authorizationLost();
      void initialize();
    };
    const storageFailed = () => (storageUnavailable = viewedStorageUnavailable());
    window.addEventListener('sp:authorization-lost', authorizationLost);
    window.addEventListener('sp:profile-denied', profileDenied);
    window.addEventListener('sp:viewed-storage-unavailable', storageFailed);
    void initialize();
    const onHashChange = () => {
      if (new URLSearchParams(location.hash.slice(1)).has('key')) void initialize();
    };
    const back = () => {
      if (new URLSearchParams(location.hash.slice(1)).has('key')) {
        void initialize();
        return;
      }
      restoreRoute();
      const scroll = navigationScroll(),
        current = epoch;
      void action(async () => {}, false).then(async () => {
        await tick();
        if (current === epoch) window.scrollTo({ top: scroll, behavior: 'instant' });
      });
    };
    const visibility = () => {
      if (!document.hidden) update();
    };
    document.addEventListener('visibilitychange', visibility);
    const offline = () => (connectionLost = true);
    window.addEventListener('offline', offline);
    window.addEventListener('popstate', back);
    window.addEventListener('online', update);
    window.addEventListener('focus', update);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      alive = false;
      retryInitialization = () => {};
      refreshTask?.controller.abort();
      window.removeEventListener('sp:authorization-lost', authorizationLost);
      window.removeEventListener('sp:profile-denied', profileDenied);
      window.removeEventListener('sp:viewed-storage-unavailable', storageFailed);
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('offline', offline);
      window.removeEventListener('popstate', back);
      window.removeEventListener('online', update);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', visibility);
      clearInterval(timer);
    };
  });
</script>

<Confirmation />

{#snippet refreshControls()}
  <section class="refresh-settings" aria-label="Обновление данных"
    ><div class="refresh-controls">
      <button
        class="refresh-toggle"
        aria-label={`Автообновление ${autoRefresh ? 'Вкл' : 'Выкл'}`}
        aria-pressed={autoRefresh}
        onclick={toggleRefresh}
        ><span class="refresh-label">Автообновление</span><span
          class="toggle-track"
          class:enabled={autoRefresh}
          aria-hidden="true"><span></span></span
        ></button
      >
      {#if autoRefresh}<label
          >Интервал<select aria-label="Интервал автообновления" bind:value={refreshSeconds}
            ><option value={60}>1 мин</option><option value={300}>5 мин</option><option value={900}>15 мин</option
            ></select
          ></label
        >{/if}
      <button
        class="outline manual-refresh"
        aria-label={busy ? 'Обновление данных' : 'Обновить данные'}
        disabled={busy}
        onclick={() => void action(async () => {})}
        ><Icon name="refresh" size={18} /><span>{busy ? 'Обновляем…' : 'Обновить данные'}</span></button
      >
      {#if connectionLost}<p role="status">Нет связи с сервером</p>{/if}
      {#if storageUnavailable}<p role="status">Браузер не смог сохранить данные для следующего открытия.</p>{/if}
    </div></section
  >
{/snippet}

<div
  class="app-shell"
  class:highlight-bots={status?.config?.analyticsSettings?.highlightBots ?? true}
  class:highlight-humans={status?.config?.analyticsSettings?.highlightHumans ?? true}
>
  <aside
    class:analytics-context={tab === 'analytics' && scopeReady && authorized && !loading}
    class="sidebar"
    aria-label="Навигация"
  >
    <a
      class="brand"
      href="/"
      onclick={(event) => {
        if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          navigate('overview');
        }
      }}>Stream <span>Panel</span></a
    >
    <nav aria-label="Разделы">
      {#each nav as [key, label]}<button
          disabled={loading || !authorized}
          class:active={tab === key || (key === 'sessions' && tab === 'stream')}
          aria-current={tab === key || (key === 'sessions' && tab === 'stream') ? 'page' : undefined}
          onclick={() => navigate(key)}
          aria-label={label}
          title={label}
          ><Icon name={key} />{#if key === 'analytics' || key === 'connections' || key === 'settings'}<span
              class="nav-full">{label}</span
            ><span class="nav-short">{key === 'analytics' ? 'Анализ' : key === 'connections' ? 'Связи' : 'Настр.'}</span
            >{:else}<span>{label}</span>{/if}</button
        >{/each}
    </nav>
    {#if authorized}<div class="sidebar-refresh">{@render refreshControls()}</div>{/if}
  </aside>
  <main
    class:analytics-page={tab === 'analytics'}
    class:sessions-page={tab === 'sessions' && !comparison.length}
    class:stream-page={tab === 'stream'}
    class:people-page={tab === 'people'}
  >
    <div class="page-heading">
      <div class="heading-location">
        {#if authorized}<button
            class="back-link text-button"
            aria-label="Назад"
            title="Вернуться на предыдущий экран"
            disabled={tab === 'overview' && !canGoBack()}
            onclick={goBack}><Icon name="back" /><span>Назад</span></button
          >{/if}
        {#if tab !== 'stream' && !(tab === 'people' && personId)}<h1>{titles[tab]}</h1>{/if}
      </div>
      {#if authorized}<div class="heading-profile"
          ><span
            class="dot"
            class:off={connectionLost || !autoRefresh}
            title={connectionLost ? 'Нет связи' : autoRefresh ? 'Автообновление включено' : 'Автообновление выключено'}
          ></span><select
            aria-label="Профиль"
            value={profile}
            disabled={busy}
            onchange={(event) => void switchProfile(event.currentTarget.value as Profile)}
            >{#each allowedProfiles as allowed}<option value={allowed}
                >{allowed === 'ruslan' ? 'Руслан' : 'Гульназ'}</option
              >{/each}</select
          ></div
        >{/if}
      {#if authorized}<button
          class="icon-button mobile-refresh-trigger"
          aria-label="Обновление данных"
          title="Обновление данных"
          aria-expanded={refreshOpen}
          bind:this={refreshTrigger}
          onclick={() => void setRefreshOpen(true)}><Icon name="refresh" /></button
        >{/if}
    </div>
    {#if refreshOpen}<button
        class="mobile-refresh-backdrop"
        aria-label="Закрыть панель обновления"
        onclick={() => void setRefreshOpen(false)}
      ></button><dialog
        class="mobile-refresh-dialog"
        aria-label="Обновление данных"
        aria-modal="true"
        open
        onkeydown={(event) => {
          if (event.key === 'Escape') void setRefreshOpen(false);
        }}
        ><header
          ><h2>Обновление данных</h2><button
            class="icon-button"
            aria-label="Закрыть"
            bind:this={refreshClose}
            onclick={() => void setRefreshOpen(false)}>×</button
          ></header
        >{@render refreshControls()}{#if lastSuccessfulRefresh}<p class="refresh-last-success"
            >Последнее успешное обновление в {new Date(lastSuccessfulRefresh).toLocaleTimeString('ru-RU', {
              hour: '2-digit',
              minute: '2-digit',
            })}</p
          >{/if}</dialog
      >{/if}
    {#if loading}<div class="panel empty">
        <p>Загружаем профиль…</p>
      </div>{:else if !authorized && connectionLost}<section class="panel empty"
        ><p role="status">Нет связи с сервером. Ожидаем подключения…</p><button onclick={() => location.reload()}
          >Попробовать снова</button
        ></section
      >{:else if !authorized}<section class="panel empty">
        <img class="login-logo" src="/icon-192.png" width="72" height="72" alt="" />
        <h2>Вход в Stream Panel</h2>
        <form
          class="login-form"
          onsubmit={(event) => {
            event.preventDefault();
            void login();
          }}
        >
          <label>Логин<input autocomplete="username" bind:value={username} required maxlength="32" /></label>
          <label
            >Пароль<input
              type="password"
              autocomplete="current-password"
              bind:value={password}
              required
              maxlength="256"
            /></label
          >
          <button class="primary" disabled={busy}>{busy ? 'Входим…' : 'Войти'}</button>
        </form>
        {#if error}<p role="alert" class="small notice error">{error}</p>{/if}
      </section>{:else}
      {#if status?.backup && (status.backup.cloud?.state !== 'success' || status.backup.pendingUploads > 0)}<p
          role="status"
          class="notice backup-warning"
          >Облачная резервная копия {status?.backup?.cloud?.state === 'disabled'
            ? 'не настроена'
            : status?.backup?.cloud?.state === 'error'
              ? 'не загружается'
              : 'ожидает подтверждения'}. Проверьте раздел «Настройки».</p
        >{/if}
      {#if status?.storage?.freeBytes !== null && status?.storage?.freeBytes < status?.storage?.reserveBytes}<p
          class="notice"
          role="status"
          >{status.storage.freeBytes < (status.storage.minFreeBytes ?? 16777216)
            ? 'Критически мало места: запись временно остановлена, чтобы не повредить БД. Проверьте «Настройки».'
            : 'На сервере мало свободного места. Панель очищает старые копии; сбор данных продолжается. Проверьте «Настройки». '}</p
        >{/if}
      {#if outdated}<div role="status" class="notice"
          >Доступна новая версия панели для обоих профилей. <button
            class="outline small"
            onclick={() => location.reload()}>Обновить панель</button
          ></div
        >{/if}
      {#if error}<p role="alert" class="notice error">{error}</p>{/if}
      {#key `${profile}:${tab}:${sessionFilter}:${scopeMount}`}
        {#if !scopeReady && !(tab === 'stream' && sessionFilter && status && (!routeSection || routeSection === 'summary'))}<div
            class="panel empty"
            role="status">Загружаем данные…</div
          >{:else}
          {#if tab === 'people'}<div class="session-picker">
              <PeriodSelect
                label="Период аналитики"
                value={peoplePeriod ? Number(peoplePeriod) : 'all'}
                onchange={(value) => {
                  peoplePeriod = value === 'all' ? '' : String(value);
                  saveRoute();
                }}
              />
            </div>{/if}
          {#if tab === 'overview'}
            {#if changes?.activeStream}
              {@const stream = changes.activeStream}
              <div class="live-entry">
                <button
                  onclick={() => {
                    sessionFilter = stream;
                    navigate('stream');
                  }}><span class="dot"></span>Открыть эфир<Icon name="arrow" size={16} /></button
                >
                <button
                  onclick={() => {
                    sessionFilter = stream;
                    navigate('stream', '', false, 'current');
                  }}><Icon name="people" size={18} />Сейчас в чате</button
                >
              </div>
            {/if}
            <ChannelOverview
              {profile}
              checkVersion={() => refresh()}
              timezone={status.config.analyticsSettings?.timezone ?? 'Europe/Moscow'}
              connect={() => navigate('connections')}
            />
          {:else if tab === 'stream'}<Overview
              ready={scopeReady}
              {reportRevision}
              {waitForVersion}
              donationConnection={status.donationalerts?.state}
              section={routeSection}
              onSection={sectionChanged}
              onStream={openStream}
              session={sessions.find((s) => s.id === sessionFilter)}
              {summary}
              {sessionFilter}
              attendanceRevision={changes?.requestedSession === sessionFilter
                ? (changes.stream?.activityRevision ?? 0)
                : 0}
              {profile}
              twitchIntervalTime={status.twitchIntervalTime ?? status.config.twitchIntervalTime ?? 'clock'}
              connect={() => navigate('connections')}
              onPerson={openPerson}
              changed={() => refresh(true)}
            />
          {:else if tab === 'analytics'}
            <Analytics
              onSection={sectionChanged}
              bind:section={analyticsSection}
              {profile}
              defaultTimezone={status.config.analyticsSettings?.timezone ?? 'Europe/Moscow'}
              onPerson={openPerson}
              onStream={openStream}
            />
          {:else if tab === 'donations'}<StreamDonations
              onStream={openStream}
              connection={status.donationalerts?.state}
              onPerson={openPerson}
              changed={() => refresh(true)}
            />
          {:else if tab === 'settings'}<Settings
              {profile}
              {status}
              onChange={async (mode, presentationOnly) => {
                if (status) {
                  status = { ...status, twitchIntervalTime: mode };
                  const cached = cache.status(profile);
                  if (cached) cached.value = status;
                }
                if (!presentationOnly)
                  await action(async () => {
                    clearAnalyticsCache();
                  });
              }}
            />
          {:else if tab === 'connections'}<Connections {status} onChange={() => refresh(true)} />
          {:else if tab === 'people'}<People
              onStream={openStream}
              includeBots={status?.config?.analyticsSettings?.includeBots ?? false}
              period={peoplePeriod}
              initialId={personId}
              section={routeSection}
              onSection={sectionChanged}
              onSelect={(id, section = 'overview') => {
                personId = id;
                routeSection = section;
                saveRoute();
              }}
              onChange={(affected) => refresh(true, undefined, affected)}
            />
          {:else if tab === 'sessions' && comparison.length}
            <ComparisonPanel
              ids={comparison}
              onbase={(id) => {
                comparison = [id, ...comparison.filter((other) => other !== id)];
                saveRoute(true);
              }}
              onopen={(id) => {
                sessionFilter = id;
                navigate('stream');
              }}
              onclose={goBack}
            />
          {:else if tab === 'sessions'}
            <DonationTotal open={() => navigate('donations')} />
            <StreamHistory
              {sessions}
              bind:selected={selectedSessions}
              {busy}
              page={sessionPage}
              hasMore={historyHasMore && !secondPageMissing}
              mode={historyMode}
              {calendarDay}
              {calendarDays}
              pending={historyPending}
              failed={historyError}
              onmode={setHistoryMode}
              onday={setCalendarDay}
              onmonth={setCalendarMonth}
              onretry={() => void action(async () => {})}
              onpage={(page) => {
                sessionPage = page;
                loadHistoryScope(true);
              }}
              onopen={(id) => {
                sessionFilter = id;
                navigate('stream');
              }}
              oncompare={compareSelected}
              onmerge={() => action(mergeSelected)}
              onunmerge={(id) => void action(() => unmergeSession(id))}
              ondelete={(id) =>
                void action(async () => {
                  if (
                    !(await confirmAction(
                      'Удалить стрим?',
                      'Стрим исчезнет из истории и аналитики. Сохранённые события останутся.',
                      'Удалить',
                    ))
                  )
                    return;
                  await api(`sessions/${id}/delete`, {});
                  selectedSessions = selectedSessions.filter((s) => s.id !== id);
                })}
              validUrl={isConfirmedPlatformUrl}
            />
            {#if !inCalendar() && !historyPending && !historyError && !sessions.length}<button
                class="outline"
                onclick={() => navigate('connections')}>Открыть интеграции</button
              >{/if}
          {/if}
        {/if}
      {/key}
    {/if}
  </main>
</div>
