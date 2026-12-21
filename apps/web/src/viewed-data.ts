import { peopleWindowTick } from './refresh-policy';
type Scope = { account: string; profiles: ReadonlySet<string> };
type Entry = { value: unknown; savedAt: number; expiresAt?: number };
type CacheKey = [string, string, string];

const store = 'responses';
const retention = 7 * 86400000;
let database: Promise<IDBDatabase | undefined> | undefined;
let scope: Scope | undefined;
const pending = new Map<string, symbol>();
const revisions = new Map<string, number>();
const revision = (profile: string) => revisions.get(profile) ?? 0;
let storageFailed = false;
export const viewedProfileChanged = () => pending.clear();
export const viewedStorageUnavailable = () => storageFailed;
function storageFailure() {
  storageFailed = true;
  window.dispatchEvent(new Event('sp:viewed-storage-unavailable'));
}

export function cacheableRead(path: string): boolean {
  const name = path.split('?')[0]!;
  return /^(overview|summary|analytics(?:\/(?:subscribers|audience|clock(?:-summary)?))?|sessions(?:\/(?:compare|calendar|[^/]+\/(?:metadata|followers|supplementary-chat)))?|persons(?:\/[^/]+(?:\/(?:stats|notes|metadata|activity|platform-links|following|bot|donor-bindings|candidates))?)?|donations(?:\/(?:totals|[^/]+(?:\/(?:audit|candidates))?))?|followers\/changes|events\/recent|donor-nicknames|splits|merges|insights)$/.test(
    name,
  );
}

function openDatabase() {
  return (database ??= new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      const request = indexedDB.open('stream-panel-viewed-data', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(store).createIndex('expiresAt', 'expiresAt');
      request.onerror = request.onblocked = () => {
        storageFailure();
        resolve(undefined);
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = undefined;
        };
        resolve(request.result);
      };
    } catch {
      storageFailure();
      resolve(undefined);
    }
  }));
}

async function transaction<T>(
  mode: IDBTransactionMode,
  action: (records: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openDatabase();
  if (!db) return;
  return new Promise((resolve) => {
    const fail = () => {
      storageFailure();
      resolve(undefined);
    };
    try {
      const tx = db.transaction(store, mode);
      const request = action(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = fail;
    } catch {
      fail();
    }
  });
}

function clearRange(range?: IDBKeyRange) {
  return transaction('readwrite', (records) => (range ? records.delete(range) : records.clear()));
}

function rangeFor(account: string, profile?: string) {
  return profile === undefined
    ? IDBKeyRange.bound([account], [account, []], false, true)
    : IDBKeyRange.bound([account, profile], [account, profile, []], false, true);
}

export function authorizeViewedData(account: string, profiles: readonly string[]) {
  if (
    scope?.account === account &&
    scope.profiles.size === new Set(profiles).size &&
    profiles.every((profile) => scope?.profiles.has(profile))
  )
    return;
  const previous = scope;
  pending.clear();
  revisions.clear();
  scope = { account, profiles: new Set(profiles) };
  if (previous && previous.account !== account) void clearRange(rangeFor(previous.account));
  const allowed = scope.profiles;
  void transaction('readwrite', (records) => {
    const request = records.openKeyCursor(rangeFor(account));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (!allowed.has((cursor.primaryKey as CacheKey)[1])) records.delete(cursor.primaryKey);
      cursor.continue();
    };
    return request;
  });
  void purgeExpiredViewedEvents();
}

export function clearViewedData() {
  scope = undefined;
  pending.clear();
  revisions.clear();
  void clearRange();
}

export function revokeViewedProfile(profile: string) {
  if (scope?.profiles.has(profile))
    authorizeViewedData(
      scope.account,
      [...scope.profiles].filter((allowed) => allowed !== profile),
    );
}

export function invalidateViewedData(profile: string, affected: (path: string) => boolean = () => true) {
  const current = scope;
  if (!current?.profiles.has(profile)) return;
  revisions.set(profile, revision(profile) + 1);
  for (const key of pending.keys()) {
    const [, storedProfile, path] = JSON.parse(key) as CacheKey;
    if (storedProfile === profile && affected(path)) pending.delete(key);
  }
  void transaction('readwrite', (records) => {
    const request = records.openKeyCursor(rangeFor(current.account, profile));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (affected((cursor.primaryKey as CacheKey)[2])) records.delete(cursor.primaryKey);
      cursor.continue();
    };
    return request;
  });
}

function forCurrent(profile: string, path: string): CacheKey | undefined {
  return scope?.profiles.has(profile) ? [scope.account, profile, path] : undefined;
}

export function isRecentEvent(row: { at_ms: number }, now = Date.now()) {
  return Number.isFinite(row?.at_ms) && row.at_ms + retention > now;
}

function validEntry(entry: Entry, path: string): Entry | undefined {
  if (!entry || !Number.isFinite(entry.savedAt) || !('value' in entry)) return;
  if (peopleWindowTick(path, entry.savedAt) !== peopleWindowTick(path)) return;
  if (!path.startsWith('events/recent?')) return entry;
  if (!Array.isArray(entry.value)) return;
  const now = Date.now();
  const value = entry.value.filter((row) => isRecentEvent(row, now));
  const result = { savedAt: entry.savedAt, value };
  return value.length ? { ...result, expiresAt: Math.min(...value.map((row) => row.at_ms + retention)) } : result;
}

export function purgeExpiredViewedEvents() {
  return transaction('readwrite', (records) => {
    const request = records.index('expiresAt').openCursor(IDBKeyRange.upperBound(Date.now()));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const key = cursor.primaryKey as CacheKey;
      const entry = validEntry(cursor.value, key[2]);
      if (entry) cursor.update(entry);
      else cursor.delete();
      cursor.continue();
    };
    return request;
  });
}

export async function readViewed<T>(profile: string, path: string): Promise<{ value: T; savedAt: number } | undefined> {
  const current = scope,
    before = revision(profile);
  const key = forCurrent(profile, path);
  if (!key) return;
  const entry = await transaction<Entry | undefined>('readonly', (records) => records.get(key));
  if (current !== scope || before !== revision(profile) || !entry) return;
  return validEntry(entry, path) as { value: T; savedAt: number } | undefined;
}

export function viewedWrite(profile: string, path: string) {
  const current = scope;
  const key = forCurrent(profile, path);
  if (!key) return;
  const id = JSON.stringify(key);
  const marker = Symbol();
  pending.set(id, marker);
  return (value?: unknown, retain = true) => {
    if (pending.get(id) !== marker || current !== scope) return;
    pending.delete(id);
    if (!retain) return;
    const entry = validEntry({ value, savedAt: Date.now() }, path);
    if (entry) void transaction('readwrite', (records) => records.put(entry, key));
  };
}
