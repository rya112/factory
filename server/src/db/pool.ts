// The only place that opens database connections. The test barrier runs first (RNF6).

import pg from 'pg';
import { assertDatabaseAllowed } from './test-barrier.ts';

export type Pool = pg.Pool;

export function createPool(databaseUrl: string, opts: { max?: number; applicationName?: string } = {}): Pool {
  assertDatabaseAllowed(databaseUrl);
  return new pg.Pool({
    connectionString: databaseUrl,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'factory',
  });
}
