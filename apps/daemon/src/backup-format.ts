import Database from 'better-sqlite3';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { CURRENT_SCHEMA_VERSION } from '../../../packages/core/src/schema.js';

const magic = Buffer.from('SPBK1');
const maxPayloadSize = 64 * 1024 * 1024;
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
  if (payload.length > maxPayloadSize) throw new Error('BACKUP_SIZE_LIMIT');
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
    maxOutputLength: maxPayloadSize,
  });
}
