import Database from 'better-sqlite3';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { PROFILES } from '../../../packages/core/src/profiles.js';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { CURRENT_SCHEMA_VERSION } from '../../../packages/core/src/schema.js';

const magic = Buffer.from('SPBK1');
export const BACKUP_PAYLOAD_MAX_SIZE = 64 * 1024 * 1024;
export const BACKUP_BLOB_MAX_SIZE = 48 * 1024 * 1024;

export function validateSnapshot(db: Database.Database): void {
  if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length)
    throw new Error('BACKUP_INTEGRITY_FAILED');
  const versions = [db.pragma('user_version', { simple: true })];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sp_profile_schema'").get())
    versions.push(
      ...(db.prepare('SELECT version FROM sp_profile_schema').all() as { version: number }[]).map((row) => row.version),
    );
  if (
    versions.some(
      (version) => !Number.isInteger(version) || Number(version) < 0 || Number(version) > CURRENT_SCHEMA_VERSION,
    )
  )
    throw new Error('UNSUPPORTED_SCHEMA_VERSION');
}

export function sealBackup(payload: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error('INVALID_BACKUP_KEY');
  if (payload.length > BACKUP_PAYLOAD_MAX_SIZE) throw new Error('BACKUP_SIZE_LIMIT');
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  const compressed = gzipSync(payload);
  return Buffer.concat([magic, iv, cipher.update(compressed), cipher.final(), cipher.getAuthTag()]);
}

export function openBackup(blob: Buffer, key: Buffer): Buffer {
  if (key.length !== 32 || blob.length < 33 || !blob.subarray(0, 5).equals(magic)) throw new Error('INVALID_BACKUP');
  const cipher = createDecipheriv('aes-256-gcm', key, blob.subarray(5, 17));
  cipher.setAuthTag(blob.subarray(-16));
  return gunzipSync(Buffer.concat([cipher.update(blob.subarray(17, -16)), cipher.final()]), {
    maxOutputLength: BACKUP_PAYLOAD_MAX_SIZE,
  });
}

// Only materialized reports and reduction trees, never raw facts or revision counters.
// Keep per-stream facts to limit the time needed to rebuild reports after a restore.
const derived = [
  'analytics_report_fold_roots',
  'analytics_report_people',
  'analytics_report_clock',
  'analytics_reports',
  'analytics_fold_roots',
  'analytics_fold_clock',
  'analytics_fold_edges',
  'analytics_fold_nodes',
  'analytics_stream_cache',
];

function compact(path: string) {
  const db = new Database(path, { fileMustExist: true });
  try {
    validateSnapshot(db);
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    let changed = false;
    try {
      db.transaction(() => {
        for (const prefix of ['', ...PROFILES.map((profile) => 'p_' + profile + '_')])
          for (const name of derived) {
            const table = prefix + name;
            if (exists.get(table)) changed = db.prepare('DELETE FROM ' + table).run().changes > 0 || changed;
          }
      })();
      if (changed || Number(db.pragma('freelist_count', { simple: true })) > 256) {
        changed = true;
        db.exec('VACUUM');
      }
    } catch {
      // Optimization must not prevent a verified backup, e.g. if VACUUM runs out of disk.
      console.warn('BACKUP_COMPACTION_SKIPPED');
    }
    if (changed) validateSnapshot(db);
  } finally {
    db.close();
  }
}

/** VACUUM is synchronous SQLite work; keep it off the collector event loop. */
export function compactBackupSnapshot(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup-format.js', import.meta.url), {
      workerData: { path, backupSnapshot: true },
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
    let failure: Error | undefined,
      completed = false;
    worker.on('message', (message: string) => {
      if (message === 'ok') completed = true;
      else failure = new Error(message);
    });
    worker.once('error', (error) => {
      failure = error;
    });
    worker.once('exit', (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || !completed) reject(new Error('BACKUP_COMPACTION_FAILED'));
      else resolve();
    });
  });
}

if (!isMainThread && workerData?.backupSnapshot === true) {
  try {
    compact(String(workerData.path));
    parentPort!.postMessage('ok');
  } catch (error) {
    parentPort!.postMessage(error instanceof Error ? error.message : 'BACKUP_COMPACTION_FAILED');
  }
}
