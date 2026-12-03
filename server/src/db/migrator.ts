// Explicit SQL migrations (spec RNF6; plan 001, RQ-8).
// - Files NNNN_name.sql in db/migrations, applied in order, one transaction each.
// - A checksum is stored per migration; an applied migration that changed on disk is an error.
// - Only `npm run migrate` applies migrations; the app refuses to start while any is pending.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from './pool.ts';

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const LOCK_ID = 7_244_001; // advisory lock: one migrator at a time

export interface Migration {
  id: string;
  file: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const seen = new Set<string>();
  return files.map((file) => {
    const m = FILE.exec(file);
    if (!m) throw new MigrationError(`invalid migration file name: ${file} (expected NNNN_name.sql)`);
    const id = m[1] as string;
    if (seen.has(id)) throw new MigrationError(`duplicate migration number: ${id}`);
    seen.add(id);
    const sql = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    return { id, file, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

async function ensureTable(pool: Pool): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    file text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

async function applied(pool: Pool): Promise<Map<string, { file: string; checksum: string }>> {
  const r = await pool.query<{ id: string; file: string; checksum: string }>(
    'SELECT id, file, checksum FROM schema_migrations ORDER BY id',
  );
  return new Map(r.rows.map((row) => [row.id, { file: row.file, checksum: row.checksum }]));
}

export interface MigrationStatus {
  pending: Migration[];
  /** Applied migrations whose file changed (or disappeared) since they ran. */
  drifted: string[];
}

export async function migrationStatus(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const all = loadMigrations(dir);
  const exists = await pool.query<{ t: string | null }>("SELECT to_regclass('schema_migrations')::text AS t");
  if (!exists.rows[0]?.t) return { pending: all, drifted: [] };
  const done = await applied(pool);
  const byId = new Map(all.map((m) => [m.id, m]));
  const drifted: string[] = [];
  for (const [id, row] of done) {
    const m = byId.get(id);
    if (!m || m.checksum !== row.checksum) drifted.push(row.file);
  }
  return { pending: all.filter((m) => !done.has(m.id)), drifted };
}

/** Applies pending migrations. Returns the files applied. */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await ensureTable(pool);
    const status = await migrationStatus(pool, dir);
    if (status.drifted.length) throw new MigrationError(`applied migrations changed on disk: ${status.drifted.join(', ')}`);
    const done: string[] = [];
    for (const m of status.pending) {
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id, file, checksum) VALUES ($1, $2, $3)', [m.id, m.file, m.checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new MigrationError(`migration ${m.file} failed: ${(err as Error).message}`);
      }
      done.push(m.file);
    }
    return done;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}

/** Called by the app and the worker on startup: refuse to run on an outdated or drifted schema. */
export async function assertSchemaCurrent(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<void> {
  const s = await migrationStatus(pool, dir);
  if (s.drifted.length) throw new MigrationError(`applied migrations changed on disk: ${s.drifted.join(', ')}`);
  if (s.pending.length) {
    throw new MigrationError(`pending migrations: ${s.pending.map((m) => m.file).join(', ')}. Run "npm run migrate" first.`);
  }
}
