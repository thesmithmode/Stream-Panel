import Database from 'better-sqlite3';
import { mkdir, writeFile, rm, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { PROFILES } from '../../../packages/core/src/profiles.js';
import { BACKUP_BLOB_MAX_SIZE, openBackup, validateSnapshot } from './backup-format.js';
import { openBackupFile } from './backup-stream.js';

const profiles = PROFILES;

export async function restoreBackup(blob: Buffer, key: Buffer, destination: string) {
  // Restore only into a new directory. Operator stops the service and selects it.
  await mkdir(destination, { mode: 0o700 });
  try {
    const payload = openBackup(blob, key),
      length = payload.readUInt32BE(0);
    const metadata = JSON.parse(payload.subarray(4, 4 + length).toString()) as {
      version: number;
      profiles: Record<string, unknown>;
    };
    if (metadata.version !== 1) throw new Error('UNSUPPORTED_BACKUP');
    const database = join(destination, 'data.sqlite');
    await writeFile(database, payload.subarray(4 + length), { mode: 0o600, flag: 'wx' });
    const db = new Database(database, { readonly: true });
    try {
      validateSnapshot(db);
    } finally {
      db.close();
    }
    for (const profile of profiles)
      if (metadata.profiles[profile]) {
        const dir = join(destination, 'profiles', profile);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, 'secrets.json'), JSON.stringify(metadata.profiles[profile]), {
          mode: 0o600,
          flag: 'wx',
        });
      }
    // A stolen old session must not regain access after a disaster restore.
    const sessions = new Database(database);
    try {
      sessions.exec('DELETE FROM sp_auth_sessions');
    } finally {
      sessions.close();
    }
  } catch (e) {
    await rm(destination, { recursive: true, force: true });
    throw e;
  }
}

export async function restoreBackupFile(input: string, key: Buffer, destination: string) {
  const source = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let format: string;
  try {
    const header = Buffer.alloc(5);
    await source.read(header, 0, 5, 0);
    format = header.toString();
    if (format === 'SPBK1') {
      if ((await source.stat()).size > BACKUP_BLOB_MAX_SIZE) throw new Error('BACKUP_SIZE_LIMIT');
      return await restoreBackup(await source.readFile(), key, destination);
    }
  } finally {
    await source.close();
  }
  if (format !== 'SPBK2') throw new Error('BACKUP_INVALID');
  await mkdir(destination, { mode: 0o700 });
  try {
    const staging = join(destination, 'payload.tmp');
    await openBackupFile(input, staging, key);
    const handle = await open(staging, 'r');
    let metadata: { version: number; profiles: Record<string, unknown> }, length: number;
    try {
      const size = (await handle.stat()).size,
        header = Buffer.alloc(4);
      if ((await handle.read(header, 0, 4, 0)).bytesRead !== 4) throw new Error('BACKUP_INVALID');
      length = header.readUInt32BE();
      if (length > 1024 * 1024 || length > size - 4) throw new Error('BACKUP_INVALID');
      const content = Buffer.alloc(length);
      if ((await handle.read(content, 0, length, 4)).bytesRead !== length) throw new Error('BACKUP_INVALID');
      try {
        metadata = JSON.parse(content.toString());
      } catch {
        throw new Error('BACKUP_INVALID');
      }
      if (!metadata || metadata.version !== 1 || !metadata.profiles || typeof metadata.profiles !== 'object')
        throw new Error('UNSUPPORTED_BACKUP');
    } finally {
      await handle.close();
    }
    const database = join(destination, 'data.sqlite');
    await pipeline(
      createReadStream(staging, { start: 4 + length }),
      createWriteStream(database, { flags: 'wx', mode: 0o600 }),
    );
    const db = new Database(database, { readonly: true });
    try {
      validateSnapshot(db);
    } finally {
      db.close();
    }
    for (const profile of profiles)
      if (metadata.profiles[profile]) {
        const directory = join(destination, 'profiles', profile);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(join(directory, 'secrets.json'), JSON.stringify(metadata.profiles[profile]), {
          mode: 0o600,
          flag: 'wx',
        });
      }
    const sessions = new Database(database);
    try {
      sessions.exec('DELETE FROM sp_auth_sessions');
    } finally {
      sessions.close();
    }
    await rm(staging);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}
