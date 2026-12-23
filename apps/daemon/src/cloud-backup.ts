import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import { backupTimestamp, retainedBackups } from './backup-policy.js';
import { BACKUP_STREAM_MAX_SIZE } from './backup-stream.js';
export const CLOUD_PART_SIZE = 16 * 1024 * 1024;
const singleLimit = 48 * 1024 * 1024;
const manifestLimit = 1024 * 1024;
const partName = (filename: string, index: number) => `${filename}.parts/${String(index).padStart(4, '0')}.part`;
const validName = /^stream-panel-[\dTZ-]+-[a-f0-9]{8}\.spbk$/;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
type Part = { name: string; size: number; sha256: string };
type Manifest = { format: 'stream-panel-chunks-v1'; filename: string; size: number; sha256: string; parts: Part[] };
/** Immutable encrypted objects; publish the manifest only after every part verifies. */
export class CloudBackup {
  private base: string;
  private bucket: string;
  private prefix: string;
  private secret = '';
  constructor(
    private options: {
      url: string;
      serviceKeyFile?: string | undefined;
      bucket?: string | undefined;
      prefix?: string | undefined;
      budgetBytes?: number | undefined;
      pending?: () => readonly string[];
    },
    private request: typeof fetch = fetch,
  ) {
    if (options.budgetBytes !== undefined && (!Number.isSafeInteger(options.budgetBytes) || options.budgetBytes < 1))
      throw new Error('INVALID_BACKUP_BUDGET');
    const url = new URL(options.url);
    this.base = url.origin;
    this.bucket = options.bucket ?? 'stream-panel-backups';
    this.prefix = options.prefix ?? 'stream-panel';
    if (!/^stream-panel(?:\/[a-f0-9]{32})?$/.test(this.prefix)) throw new Error('INVALID_BACKUP_PREFIX');
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.supabase.co') ||
      url.origin !== options.url ||
      !options.serviceKeyFile
    )
      throw new Error('INVALID_BACKUP_REMOTE');
    if (!/^[a-z0-9-]{1,63}$/.test(this.bucket)) throw new Error('INVALID_BACKUP_BUCKET');
  }
  private async call(
    path: string,
    method = 'GET',
    body?: BodyInit,
    type = 'application/json',
    missing = false,
    conflict = false,
  ) {
    const response = await this.request(`${this.base}/storage/v1/${path}`, {
      method,
      redirect: 'error',
      headers: { Authorization: `Bearer ${this.secret}`, apikey: this.secret, 'Content-Type': type },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(60000),
    });
    if ((missing && response.status === 404) || (conflict && response.status === 409)) {
      await this.discard(response);
      return null;
    }
    // Legacy Storage endpoints can report a missing object with HTTP 400.
    // Only an explicit missing-object code permits trying the chunk manifest.
    if ((missing || conflict) && response.status === 400) {
      const body = await this.bytes(response, 16 * 1024);
      let problem;
      try {
        problem = JSON.parse(body.toString());
      } catch {
        throw new Error('BACKUP_UPLOAD_FAILED');
      }
      if (missing && (problem?.code === 'NoSuchKey' || problem?.code === 'not_found' || problem?.error === 'not_found'))
        return null;
      // Standard uploads can wrap a 409 duplicate in HTTP 400. The caller still
      // verifies the immutable object's exact bytes and must not own its cleanup.
      if (conflict && String(problem?.statusCode) === '409' && problem.message === 'The resource already exists')
        return null;
    }
    if (!response.ok) {
      await this.discard(response);
      throw new Error('BACKUP_UPLOAD_FAILED');
    }
    return response;
  }
  // Node's fetch does not release unused response streams on a predictable schedule.
  // Cleanup must not alter a completed operation or hide its original error.
  private async discard(response: Response | null) {
    await response?.body?.cancel().catch(() => {});
  }
  private async bytes(response: Response, limit: number) {
    const size = Number(response.headers.get('content-length'));
    if (Number.isFinite(size) && size > limit) {
      await this.discard(response);
      throw new Error('BACKUP_SIZE_LIMIT');
    }
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let n = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        n += next.value.length;
        if (n > limit) throw new Error('BACKUP_SIZE_LIMIT');
        chunks.push(next.value);
      }
      return Buffer.concat(chunks, n);
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
  private async ready() {
    this.secret = (await readFile(this.options.serviceKeyFile!, 'utf8')).trim();
    if (!this.secret) throw new Error('MISSING_BACKUP_SERVICE_KEY');
    const info = JSON.parse((await this.bytes((await this.call(`bucket/${this.bucket}`))!, 1024 * 1024)).toString());
    if (info.public !== false) throw new Error('BACKUP_BUCKET_MUST_BE_PRIVATE');
  }
  private async put(name: string, bytes: Buffer, stored?: string[]) {
    const response = await this.call(
      `object/${this.bucket}/${this.prefix}/${name}`,
      'POST',
      new Uint8Array(bytes),
      'application/octet-stream',
      false,
      true,
    );
    if (response) {
      stored?.push(`${this.prefix}/${name}`);
      await this.discard(response);
    }
    const remote = await this.bytes(
      (await this.call(`object/authenticated/${this.bucket}/${this.prefix}/${name}`))!,
      bytes.length,
    );
    if (hash(remote) !== hash(bytes)) throw new Error('BACKUP_UPLOAD_VERIFY_FAILED');
  }
  async uploadFile(filename: string, path: string, blob?: Buffer) {
    if (!validName.test(filename)) throw new Error('BACKUP_NOT_FOUND');
    await this.ready();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
      stored: string[] = [];
    try {
      const size = (await file.stat()).size;
      if (size > BACKUP_STREAM_MAX_SIZE) throw new Error('BACKUP_SIZE_LIMIT');
      await this.checkBudget(filename, size);
      if (size <= singleLimit) await this.put(filename, blob ?? (await file.readFile()), stored);
      else {
        const manifest: Manifest = { format: 'stream-panel-chunks-v1', filename, size, sha256: '', parts: [] },
          digest = createHash('sha256');
        for (let offset = 0; offset < size;) {
          const bytes = Buffer.alloc(Math.min(CLOUD_PART_SIZE, size - offset));
          let read = 0;
          while (read < bytes.length) {
            const result = await file.read(bytes, read, bytes.length - read, offset + read);
            if (!result.bytesRead) throw new Error('BACKUP_INVALID');
            read += result.bytesRead;
          }
          digest.update(bytes);
          const name = partName(filename, manifest.parts.length);
          await this.put(name, bytes, stored);
          manifest.parts.push({ name, size: bytes.length, sha256: hash(bytes) });
          offset += bytes.length;
        }
        manifest.sha256 = digest.digest('hex');
        // Once publication starts a lost response may hide a committed manifest.
        // Leave its verified parts available for both recovery and immutable retry.
        stored.length = 0;
        await this.put(`${filename}.manifest.json`, Buffer.from(JSON.stringify(manifest)));
      }
    } catch (error) {
      // Only objects whose immutable POST succeeded belong to this attempt.
      await this.removeObjects(stored).catch(() => {});
      throw error;
    } finally {
      await file.close();
    }
    await this.rotate(filename);
  }
  private async removeObjects(keys: string[]) {
    // Storage accepts at most 1000 keys per call. Keep upload/manifest order
    // so interrupted retention retries can still discover the remaining parts.
    for (let i = 0; i < keys.length; i += 1000)
      await this.discard(
        await this.call(`object/${this.bucket}`, 'DELETE', JSON.stringify({ prefixes: keys.slice(i, i + 1000) })),
      );
  }
  private async list(prefix: string) {
    const all: { name: string; metadata?: { size?: number | string } | null }[] = [];
    for (let offset = 0; offset < 100000; offset += 1000) {
      const rows = JSON.parse(
        (
          await this.bytes(
            (await this.call(
              `object/list/${this.bucket}`,
              'POST',
              JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'desc' } }),
            ))!,
            4 * 1024 * 1024,
          )
        ).toString(),
      );
      if (!Array.isArray(rows)) throw new Error('BACKUP_INVALID_LIST');
      all.push(...rows);
      if (rows.length < 1000) return all;
    }
    throw new Error('BACKUP_LIST_LIMIT');
  }
  /** The installation allocation is separate from the organization/project quota. */
  private async checkBudget(filename: string, size: number) {
    const budget = this.options.budgetBytes;
    if (budget === undefined) return;
    // Reclaim only points already superseded by existing archives. The proposed
    // upload must never cause a recovery point to disappear before it verifies.
    await this.rotate(filename, true);
    const listed = await this.list(this.prefix);
    // Reserve each immutable key once, including when a previous attempt left only some parts.
    const pending = new Map<string, number>();
    const manifest = filename + '.manifest.json';
    if (size <= singleLimit) pending.set(filename, size);
    else {
      pending.set(manifest, manifestLimit);
      for (let offset = 0; offset < size; offset += CLOUD_PART_SIZE)
        pending.set(partName(filename, offset / CLOUD_PART_SIZE), Math.min(CLOUD_PART_SIZE, size - offset));
    }
    let used = 0;
    const count = (name: string, raw: unknown) => {
      const bytes = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
      if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0)
        throw new Error('BACKUP_STORAGE_USAGE_UNAVAILABLE');
      used += bytes;
      const expected = pending.get(name);
      if (expected !== undefined) {
        if (name === manifest ? bytes > manifestLimit : bytes !== expected)
          throw new Error('BACKUP_UPLOAD_VERIFY_FAILED');
        pending.delete(name);
      }
    };
    for (const row of listed) {
      if (typeof row.name !== 'string') continue;
      if (validName.test(row.name) || (row.name.endsWith('.manifest.json') && validName.test(row.name.slice(0, -14)))) {
        // A direct object would shadow the chunked archive on restore.
        if (row.name === (size <= singleLimit ? manifest : filename)) throw new Error('BACKUP_UPLOAD_VERIFY_FAILED');
        count(row.name, row.metadata?.size);
      } else if (row.name.endsWith('.parts') && validName.test(row.name.slice(0, -6)))
        for (const part of await this.list(this.prefix + '/' + row.name))
          if (/^\d{4}\.part$/.test(part.name)) count(row.name + '/' + part.name, part.metadata?.size);
    }
    for (const bytes of pending.values()) used += bytes;
    if (used > budget) throw new Error('BACKUP_CLOUD_BUDGET_EXCEEDED');
  }
  private async rotate(filename: string, beforeUpload = false) {
    const listed = await this.list(this.prefix);
    const owned = [
      ...new Set(
        listed
          .map((x: { name: string }) => (typeof x.name === 'string' ? x.name.replace(/\.manifest\.json$/, '') : ''))
          .filter((n: string) => validName.test(n)),
      ),
    ]
      .sort()
      .reverse() as string[];
    if (!beforeUpload && !owned.includes(filename)) throw new Error('BACKUP_UPLOAD_NOT_VERIFIED');
    const remove: string[] = [];
    const pending = new Set(this.options.pending?.());
    if (beforeUpload) pending.add(filename);
    else pending.delete(filename);
    // A previous attempt can leave a manifest without all its parts. Pending
    // uploads cannot displace any recovery point until verification succeeds.
    const published = owned.filter((name) => !pending.has(name));
    const keep = retainedBackups(published, Date.now(), filename);
    for (const name of pending) keep.add(name);
    // A delayed retry can run after every point has aged out. Always retain both
    // the latest recovery point and the archive whose verified upload we report.
    if (published[0]) keep.add(published[0]);
    if (owned.includes(filename)) keep.add(filename);
    const obsolete = owned.filter((n) => !keep.has(n));
    const entries = new Set(listed.map((row) => row.name));
    // For older installations the queue can already have dropped a failed
    // archive. Check the surviving manifests before pruning their fallbacks.
    if (obsolete.length) {
      for (const name of published) {
        if (!keep.has(name) || name === filename || !entries.has(name + '.manifest.json')) continue;
        try {
          const manifest = await this.readManifest(name);
          const sizes = new Map(
            (await this.list(this.prefix + '/' + name + '.parts')).map((part) => [
              name + '.parts/' + part.name,
              Number(part.metadata?.size),
            ]),
          );
          if (manifest.parts.every((part) => sizes.get(part.name) === part.size)) continue;
        } catch {
          // Unreadable recovery points cannot justify pruning a fallback.
        }
        obsolete.length = 0;
        break;
      }
    }
    const removeParts = async (folder: string) => {
      const prefix = this.prefix + '/' + folder;
      for (const part of await this.list(prefix))
        if (typeof part.name === 'string' && /^\d{4}\.part$/.test(part.name)) remove.push(prefix + '/' + part.name);
    };
    for (const name of obsolete) {
      if (entries.has(name + '.manifest.json')) {
        await removeParts(name + '.parts');
        remove.push(`${this.prefix}/${name}.manifest.json`);
      } else remove.push(`${this.prefix}/${name}`);
    }
    // Uploads are serialized per installation. Only collect abandoned parts
    // outside the full retention window, never a queued or published archive.
    for (const folder of entries) {
      if (typeof folder !== 'string' || !folder.endsWith('.parts')) continue;
      const name = folder.slice(0, -6);
      const at = backupTimestamp(name);
      if (
        at === null ||
        at > Date.now() - 30 * 86400000 ||
        name === filename ||
        pending.has(name) ||
        entries.has(name) ||
        entries.has(name + '.manifest.json')
      )
        continue;
      await removeParts(folder);
    }
    await this.removeObjects(remove);
  }
  private async readManifest(filename: string) {
    const manifest = JSON.parse(
      (
        await this.bytes(
          (await this.call(`object/authenticated/${this.bucket}/${this.prefix}/${filename}.manifest.json`))!,
          manifestLimit,
        )
      ).toString(),
    ) as Manifest;
    if (
      manifest.format !== 'stream-panel-chunks-v1' ||
      manifest.filename !== filename ||
      !Number.isSafeInteger(manifest.size) ||
      manifest.size <= singleLimit ||
      manifest.size > BACKUP_STREAM_MAX_SIZE ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Array.isArray(manifest.parts) ||
      manifest.parts.length !== Math.ceil(manifest.size / CLOUD_PART_SIZE)
    )
      throw new Error('BACKUP_INVALID');
    for (const [index, part] of manifest.parts.entries()) {
      if (
        part.name !== partName(filename, index) ||
        part.size !== Math.min(CLOUD_PART_SIZE, manifest.size - index * CLOUD_PART_SIZE) ||
        !/^[a-f0-9]{64}$/.test(part.sha256)
      )
        throw new Error('BACKUP_INVALID');
    }
    return manifest;
  }
  async downloadFile(filename: string, destination: string) {
    if (!validName.test(filename)) throw new Error('BACKUP_NOT_FOUND');
    await this.ready();
    const direct = await this.call(
      `object/authenticated/${this.bucket}/${this.prefix}/${filename}`,
      'GET',
      undefined,
      'application/json',
      true,
    );
    const file = await open(destination, 'wx', 0o600);
    try {
      if (direct) await file.writeFile(await this.bytes(direct, singleLimit));
      else {
        const manifest = await this.readManifest(filename);
        const digest = createHash('sha256');
        for (const part of manifest.parts) {
          const bytes = await this.bytes(
            (await this.call(`object/authenticated/${this.bucket}/${this.prefix}/${part.name}`))!,
            part.size,
          );
          if (bytes.length !== part.size || hash(bytes) !== part.sha256) throw new Error('BACKUP_UPLOAD_VERIFY_FAILED');
          await file.writeFile(bytes);
          digest.update(bytes);
        }
        if (digest.digest('hex') !== manifest.sha256) throw new Error('BACKUP_UPLOAD_VERIFY_FAILED');
      }
      await file.sync();
    } catch (error) {
      await rm(destination, { force: true });
      throw error;
    } finally {
      await file.close();
    }
  }
}
