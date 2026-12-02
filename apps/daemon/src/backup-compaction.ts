import Database from 'better-sqlite3';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { validateSnapshot } from './backup-format.js';
import { PROFILES } from '../../../packages/core/src/profiles.js';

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
    db.transaction(() => {
      for (const prefix of ['', ...PROFILES.map((profile) => 'p_' + profile + '_')])
        for (const name of derived) {
          const table = prefix + name;
          if (exists.get(table)) changed = db.prepare('DELETE FROM ' + table).run().changes > 0 || changed;
        }
    })();
    if (changed) db.exec('VACUUM');
    validateSnapshot(db);
  } finally {
    db.close();
  }
}

/** VACUUM is synchronous SQLite work; keep it off the collector event loop. */
export function compactBackupSnapshot(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup-compaction.js', import.meta.url), {
      workerData: { path },
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
    let failure: Error | undefined;
    worker.on('message', (message: string) => {
      if (message !== 'ok') failure = new Error(message);
    });
    worker.once('error', (error) => {
      failure = error;
    });
    worker.once('exit', (code) => {
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('BACKUP_COMPACTION_FAILED'));
      else resolve();
    });
  });
}

if (!isMainThread) {
  try {
    compact(String(workerData.path));
    parentPort!.postMessage('ok');
  } catch (error) {
    parentPort!.postMessage(error instanceof Error ? error.message : 'BACKUP_COMPACTION_FAILED');
  }
}
