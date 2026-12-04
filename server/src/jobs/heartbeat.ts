// system.heartbeat: proves the queue end to end (plan 001, RQ-11). Runs every minute.

import type { Pool } from '../db/pool.ts';

export const HEARTBEAT_QUEUE = 'system.heartbeat';
export const HEARTBEAT_CRON = '* * * * *';

export async function runHeartbeat(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO system_heartbeat (id, last_run_at, runs) VALUES (1, now(), 1)
     ON CONFLICT (id) DO UPDATE SET last_run_at = now(), runs = system_heartbeat.runs + 1`,
  );
}
