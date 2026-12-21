/** Connection-local snapshots for unfinished streams, kept separate from durable closed reports. */
export class LiveStreamReportCache<T> {
  private readonly entries = new Map<string, { revision: string; value: T }>();

  // A trusted presenter already clones its output and memoizes by snapshot identity.
  get(key: string, revision: string, present: (snapshot: T) => T = structuredClone): T | undefined {
    const entry = this.entries.get(key);
    return entry?.revision === revision ? present(entry.value) : undefined;
  }

  set(key: string, revision: string, value: T, present?: (snapshot: T) => T): T {
    this.entries.delete(key);
    while (this.entries.size >= 12) this.entries.delete(this.entries.keys().next().value!);
    const snapshot = structuredClone(value);
    this.entries.set(key, { revision, value: snapshot });
    return present ? present(snapshot) : value;
  }

  clear(): void {
    this.entries.clear();
  }
}
