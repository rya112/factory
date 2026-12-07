// agent.stale-runs (plan 002, RQ-9): runs still 'running' long after the gateway's own timeout
// (the worker died mid-run) are marked 'abandoned'. They keep counting their reserved ceiling in
// the budget and are never restarted automatically (spec RF5).

import { recordAudit } from '../agent/audit.ts';
import { RUN_TIMEOUT_MS } from '../agent/gateway.ts';
import type { Pool } from '../db/pool.ts';

export const STALE_RUNS_QUEUE = 'agent.stale-runs';
export const STALE_RUNS_CRON = '*/5 * * * *';
/** A run older than the gateway timeout plus this margin cannot still be alive. */
export const STALE_AFTER_MS = RUN_TIMEOUT_MS + 10 * 60 * 1000;

export async function markStaleRuns(pool: Pool, staleAfterMs: number = STALE_AFTER_MS): Promise<string[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ id: string; task: string; repo: string | null; subject: string | null }>(
      `UPDATE agent_runs SET status = 'abandoned', finished_at = now(), error = 'abandoned: still running after the maximum run time'
       WHERE status = 'running' AND started_at < now() - make_interval(secs => $1::double precision / 1000)
       RETURNING id, task, repo, subject`,
      [staleAfterMs],
    );
    for (const run of r.rows) {
      await recordAudit(c, {
        actor: 'system',
        action: 'agent.run.abandoned',
        repo: run.repo,
        subject: run.subject,
        runId: run.id,
        details: { task: run.task, staleAfterMs },
      });
    }
    await c.query('COMMIT');
    return r.rows.map((x) => x.id);
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
