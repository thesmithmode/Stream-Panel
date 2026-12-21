import { peopleWindowTick } from './refresh-policy';
import { api, getProfile, getDataRevision, getServerRevision, readWithPreview } from './api';
const entries = new Map<string, { value: any; bytes: number }>();
let bytes = 0,
  generation = 0;
export function clearScreenData() {
  generation++;
  entries.clear();
  bytes = 0;
}
function screenKey(path: string, domain: string) {
  const profile = getProfile(),
    revision = getDataRevision(profile),
    server = getServerRevision(profile, domain),
    key = JSON.stringify([
      profile,
      domain,
      path,
      revision,
      server,
      path === 'donations/totals' ? Math.floor(Date.now() / 60000) : peopleWindowTick(path),
    ]);
  return { profile, revision, server, key };
}
export function cachedScreenData(path: string, domain: string) {
  return entries.get(screenKey(path, domain).key)?.value;
}
export function screenData<T = unknown>(
  path: string,
  domain: string,
  signal?: AbortSignal,
  force = false,
  preview?: (value: T, savedAt: number) => void,
): Promise<T> {
  const epoch = generation;
  const { profile, revision, server, key } = screenKey(path, domain);
  const prior = entries.get(key);
  if (prior && !force) return Promise.resolve(prior.value);
  const task =
    preview && !force && !prior
      ? readWithPreview<T>(path, preview, signal, profile)
      : api<T>(path, undefined, signal, profile);
  return task.then((value) => {
    // A legacy total without its rolling window can serve as a preview only.
    if (path === 'donations/totals' && !(value && typeof value === 'object' && 'totals30' in value && value.totals30))
      return value;
    if (
      (value && typeof value === 'object' && 'preparing' in value && value.preparing === true) ||
      signal?.aborted ||
      epoch !== generation ||
      revision !== getDataRevision(profile) ||
      server !== getServerRevision(profile, domain)
    )
      return value;
    const size = JSON.stringify(value).length * 2;
    if (size > 1048576) return value;
    bytes -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
    while (entries.size >= 32 || bytes + size > 4194304) {
      const first = entries.keys().next().value!;
      bytes -= entries.get(first)!.bytes;
      entries.delete(first);
    }
    entries.set(key, { value, bytes: size });
    bytes += size;
    return value;
  });
}
