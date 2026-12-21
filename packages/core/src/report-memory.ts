import { serialize } from 'node:v8';

type Metadata<W> = { workspace?: W; liveRevision?: string; savedKey?: string };
type Entry<T, W> = Metadata<W> & { value: T; bytes: number };

/** Owns bounded analytics snapshots and the temporary SQLite workspaces behind their pages.
 * Only internal projection code may read entries directly. Clone results at the API boundary. */
export class ReportMemory<T, W extends { dispose(): void } = never> {
  private readonly entries = new Map<string, Entry<T, W>>();
  private used = 0;
  constructor(
    private readonly capacity: number,
    private readonly budget: number,
    private readonly maxItem = budget,
  ) {}

  get size() {
    return this.entries.size;
  }
  get bytes() {
    return this.used;
  }
  get(key: string) {
    return this.entries.get(key);
  }
  values() {
    return this.entries.values();
  }

  touch(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
  }

  set(key: string, value: T, metadata: Metadata<W> = {}) {
    const bytes = serialize(value).byteLength;
    if (this.capacity <= 0 || bytes > Math.min(this.maxItem, this.budget)) {
      metadata.workspace?.dispose();
      return;
    }
    const snapshot = structuredClone(value);
    this.remove(key);
    while (this.size >= this.capacity || this.used + bytes > this.budget)
      this.remove(this.entries.keys().next().value!);
    this.entries.set(key, { ...metadata, value: snapshot, bytes });
    this.used += bytes;
  }

  private remove(key: string) {
    const previous = this.entries.get(key);
    if (!previous) return;
    this.entries.delete(key);
    this.used -= previous.bytes;
    previous.workspace?.dispose();
  }

  releaseWorkspace() {
    for (const [key, entry] of this.entries)
      if (entry.workspace) {
        this.remove(key);
        return true;
      }
    return false;
  }

  clear() {
    for (const key of this.entries.keys()) this.remove(key);
  }
}
