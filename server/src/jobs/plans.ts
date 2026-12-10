// workflow.plans (plan 005, RQ-5, RQ-18): every few minutes, gate 2 for the enabled repositories
// with an open plan pull request. Reads a PR only when the poll saw it change (or hourly), so it
// costs little quota while plans wait for review.

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { checkPlanReviews } from '../workflow/plan-gate.ts';

export const PLANS_QUEUE = 'workflow.plans';
export const PLANS_CRON = '*/5 * * * *';

/** `owner` = FACTORY_OWNER, the only login whose merge approves a plan by itself. */
export async function runPlanGate(pool: Pool, client: GitHubClient, owner: string | undefined, log: pino.Logger): Promise<number> {
  const repos = (
    await pool.query<RepositoryRow>(
      `SELECT r.* FROM repositories r
        WHERE r.enabled AND r.accessible AND NOT r.archived
          AND EXISTS (SELECT 1 FROM plans p WHERE p.repository_id = r.id AND p.state = 'open')
        ORDER BY r.id`,
    )
  ).rows;
  let changed = 0;
  for (const repo of repos) {
    const where = { repo: `${repo.owner}/${repo.name}` };
    try {
      for (const o of await checkPlanReviews(pool, client, repo, { owner })) {
        if (o.result === 'open') continue;
        if (o.result === 'approved' || o.result === 'closed' || o.result === 'announced' || o.result === 'revision_requested') changed++;
        const level = o.result === 'error' || o.result === 'needs_human' || o.result === 'pending' ? 'warn' : 'info';
        log[level]({ ...where, ...o }, 'plan gate');
      }
    } catch (err) {
      log.warn({ ...where, err: (err as Error).message }, 'plan gate error');
    }
  }
  return changed;
}
