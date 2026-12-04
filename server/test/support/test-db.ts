// Temporary database per test file (spec RNF6; plan 001, section 6.3).
// TEST_ADMIN_DATABASE_URL points at a maintenance database (e.g. postgres://u:p@localhost/postgres);
// a database factory_test_<random> is created, migrated, and dropped at the end.
// Without TEST_ADMIN_DATABASE_URL the database tests are skipped, unless FACTORY_REQUIRE_DB=1
// (set in CI), where a missing database is an error.

import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../../src/db/migrator.ts';
import { createPool, type Pool } from '../../src/db/pool.ts';
import { TEST_DB_PREFIX } from '../../src/db/test-barrier.ts';

process.env.NODE_ENV = 'test';

const admin = process.env.TEST_ADMIN_DATABASE_URL;

if (!admin && process.env.FACTORY_REQUIRE_DB === '1') {
  throw new Error('FACTORY_REQUIRE_DB=1 but TEST_ADMIN_DATABASE_URL is not set');
}

/** `skip` option for node:test: database tests run only when a database is available. */
export const skipWithoutDb: string | false = admin ? false : 'no TEST_ADMIN_DATABASE_URL (database tests run in CI)';

export interface TestDb {
  url: string;
  pool: Pool;
  drop: () => Promise<void>;
}

async function adminQuery(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

export async function createTestDb(opts: { migrate?: boolean } = {}): Promise<TestDb> {
  if (!admin) throw new Error('TEST_ADMIN_DATABASE_URL is not set');
  const name = `${TEST_DB_PREFIX}${randomBytes(6).toString('hex')}`;
  await adminQuery(`CREATE DATABASE ${name}`);
  const u = new URL(admin);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pool = createPool(url, { max: 4, applicationName: 'factory-test' });
  if (opts.migrate !== false) await migrate(pool);
  return {
    url,
    pool,
    drop: async () => {
      await pool.end();
      await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}
