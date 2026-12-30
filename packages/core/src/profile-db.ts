import Database from 'better-sqlite3';
import { CURRENT_SCHEMA_VERSION, schemaMigrations } from './schema.js';

// Only trusted schema identifiers are rewritten. Bound data and SQL string
// literals are never rewritten. Each profile has its own tables, indexes,
// foreign keys and migration version inside the same physical SQLite file.
const identifiers = new Set(
  [
    ...schemaMigrations
      .join('\n')
      .matchAll(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF NOT EXISTS\s+)?(\w+)/gi),
  ].map((m) => m[1]!),
);
/** The physical connection behind a profile view; shared `sp_*` tables are reached through it. */
export const rawConnection = Symbol('rawConnection');
export function openProfileDatabase(path: string, profile?: string): Database.Database {
  if (profile !== undefined && !/^[a-z][a-z0-9_]{0,31}$/.test(profile)) throw new Error('INVALID_PROFILE');
  const db = new Database(path);
  if (profile === undefined) return db;
  db.pragma('busy_timeout = 5000');
  db.exec('CREATE TABLE IF NOT EXISTS sp_profile_schema (profile TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT');
  return profileView(db, profile);
}
/** Profile-scoped view over an existing connection, so cross-profile work stays in one transaction. */
export function profileView(db: Database.Database, profile: string): Database.Database {
  const prefix = `p_${profile}_`;
  const rewrite = (sql: string) =>
    sql.replace(/'(?:''|[^'])*'|\b[a-z_][a-z0-9_]*\b/gi, (token) =>
      identifiers.has(token.toLowerCase()) ? prefix + token : token,
    );
  return new Proxy(db, {
    get(target, property) {
      if (property === rawConnection) return target;
      if (property === 'prepare') return (sql: string) => target.prepare(rewrite(sql));
      if (property === 'exec')
        return (sql: string) => {
          let version: number | undefined;
          const clean = sql.replace(/PRAGMA\s+user_version\s*=\s*(\d+)\s*;/gi, (_, n: string) => {
            version = Number(n);
            return '';
          });
          target.exec(rewrite(clean));
          if (version !== undefined)
            target
              .prepare(
                'INSERT INTO sp_profile_schema VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET version=excluded.version',
              )
              .run(profile, version);
          return target;
        };
      if (property === 'pragma')
        return (sql: string, options?: Database.PragmaOptions) => {
          if (sql.trim() === 'user_version') {
            const row = target.prepare('SELECT version FROM sp_profile_schema WHERE profile=?').get(profile) as
              { version: number } | undefined;
            const version = row?.version ?? 0;
            return options?.simple ? version : [{ user_version: version }];
          }
          return target.pragma(sql, options);
        };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// SQLite online backup API, not copying a live WAL database file.
export async function backupProfileDatabase(db: Database.Database, path: string, profile?: string): Promise<void> {
  await db.backup(path);
  const snapshot = new Database(path, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    if (
      snapshot.pragma('integrity_check', { simple: true }) !== 'ok' ||
      (snapshot.pragma('foreign_key_check') as unknown[]).length ||
      (profile
        ? (
            snapshot.prepare('SELECT version FROM sp_profile_schema WHERE profile=?').get(profile) as
              { version: number } | undefined
          )?.version
        : snapshot.pragma('user_version', { simple: true })) !== CURRENT_SCHEMA_VERSION
    )
      throw new Error('BACKUP_VALIDATION_FAILED');
  } finally {
    snapshot.close();
  }
}
