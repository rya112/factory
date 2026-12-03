// `npm run migrate`: the only way migrations are applied (spec RNF6).
// Outside test mode a pg_dump backup is taken first (skipped if the database is still empty).

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadMigrations, migrate, migrationStatus } from './migrator.ts';
import { createPool } from './pool.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = createPool(url, { max: 2, applicationName: 'factory-migrate' });
try {
  const status = await migrationStatus(pool);
  if (status.pending.length === 0 && status.drifted.length === 0) {
    console.log('migrate: nothing to apply');
  } else {
    const hasSchema = status.pending.length < loadMigrations().length;
    if (process.env.NODE_ENV !== 'test' && hasSchema && process.env.MIGRATE_SKIP_BACKUP !== '1') {
      const dir = process.env.BACKUP_DIR ?? '/backups';
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `pre-migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
      const r = spawnSync('pg_dump', ['--format=custom', `--file=${file}`, url], { stdio: ['ignore', 'inherit', 'inherit'] });
      if (r.status !== 0) {
        console.error('migrate: backup failed, nothing applied (set MIGRATE_SKIP_BACKUP=1 to skip at your own risk)');
        process.exit(1);
      }
      console.log(`migrate: backup written to ${file}`);
    }
    const applied = await migrate(pool);
    console.log(`migrate: applied ${applied.length} migration(s)${applied.length ? `: ${applied.join(', ')}` : ''}`);
  }
} catch (err) {
  console.error(`migrate: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
