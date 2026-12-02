// Cheap production smoke check. No copy, migration, warm-up, or full history calculation.
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
const dir = process.env.STREAM_PANEL_DATA_DIR;
if (!dir) throw Error('DATA_DIRECTORY_REQUIRED');
const db = new Database(join(dir, 'data.sqlite'), { readonly: true, fileMustExist: true });
db.pragma('busy_timeout=5000');
try {
  const schemas = db.prepare('SELECT profile,version FROM sp_profile_schema ORDER BY profile').all();
  for (const profile of ['ruslan', 'gulnaz']) {
    if (!schemas.some((row) => row.profile === profile && row.version > 0)) throw Error('ANALYTICS_SCHEMA_MISSING');
    const active = !!db
      .prepare(`SELECT 1 FROM p_${profile}_sessions WHERE ended_at_ms IS NULL LIMIT 1`)
      .get();
    if (active) {
      console.log(JSON.stringify({ analyticsQuick: true, profile, active, skipped: true }));
      continue;
    }
    const latest = db
      .prepare(`SELECT payload FROM p_${profile}_analytics_reports ORDER BY updated_at_ms DESC LIMIT 1`)
      .get();
    let cachedReportValid = false;
    if (latest) {
      try {
        const report = JSON.parse(gunzipSync(latest.payload, { maxOutputLength: 16 * 1024 * 1024 }).toString());
        cachedReportValid = !!report.summary && !report.preparing;
      } catch {
        // Derived cache corruption is repaired by normal reads; never rebuild all history on deploy.
      }
    }
    console.log(JSON.stringify({ analyticsQuick: true, profile, active, cachedReportValid }));
  }
} finally {
  db.close();
}
