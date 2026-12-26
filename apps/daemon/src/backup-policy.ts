const filename = /^stream-panel-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[a-f0-9]{8}\.spbk$/;
export const BACKUP_INTERVAL_MS = 24 * 3600000;
// One scheduled interval plus room for the bounded hourly cloud retry and upload.
export const BACKUP_MAX_AGE_MS = BACKUP_INTERVAL_MS + 2 * 3600000;
export function backupFresh(at: number, now = Date.now()): boolean {
  return Number.isFinite(at) && at > 0 && at <= now && now - at <= BACKUP_MAX_AGE_MS;
}
export function backupTimestamp(name: string): number | null {
  const match = filename.exec(name);
  if (!match) return null;
  const at = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(at) ? at : null;
}
export function backupDue(last: number, now = Date.now()) {
  // 04:00 Moscow = 01:00 UTC. Missing a scheduled window catches up on the next tick.
  const slot = (at: number) => Math.floor((at - 3600000) / BACKUP_INTERVAL_MS);
  return !last || now < last || slot(last) < slot(now);
}
function retentionWindow(at: number, now: number) {
  const today = Math.floor((now + 3 * 3600000) / 86400000);
  const age = today - Math.floor((at + 3 * 3600000) / 86400000);
  if (age < 0) return 'future';
  if (age >= 30) return 'expired';
  return age < 7 ? age : age < 14 ? 7 : age < 21 ? 8 : 9;
}
/** Seven daily points including today, then three older weekly windows within 30 days. */
export function backupRetention(names: string[], now: number, preferred: string) {
  const selected = new Map<number, { name: string; at: number }>(),
    keep = new Set<string>();
  for (const name of names) {
    const at = backupTimestamp(name);
    if (at === null) continue;
    const group = retentionWindow(at, now);
    if (group === 'future') keep.add(name);
    if (typeof group !== 'number') continue;
    const previous = selected.get(group);
    if (
      !previous ||
      at > previous.at ||
      (at === previous.at && (name === preferred || (previous.name !== preferred && name > previous.name)))
    )
      selected.set(group, { name, at });
  }
  for (const point of selected.values()) keep.add(point.name);
  return {
    keep,
    replacementFor(name: string) {
      const at = backupTimestamp(name);
      const group = at === null ? undefined : retentionWindow(at, now);
      return typeof group === 'number' ? selected.get(group)?.name : undefined;
    },
  };
}

export function retainedBackups(names: string[], now = Date.now(), preferred = ''): Set<string> {
  return backupRetention(names, now, preferred).keep;
}
