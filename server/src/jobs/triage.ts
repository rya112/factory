// workflow.triage (plan 004, RQ-9, D-3, D-9): every minute, triages the issues whose automatic
// trigger fired (new issue after the repository was enabled; the author answered in Needs Info).
// A few per run, one at a time. The queue is a singleton and its jobs expire only after
// TRIAGE_EXPIRE_SECONDS (pg-boss would otherwise expire an active job after 15 minutes and start the
// next one while it still runs). It is not urgent: a repository whose installation quota is below
// the reserve waits.

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { CheckoutOptions } from '../github/checkout.ts';
import type { GitHubClient } from '../github/client.ts';
import { quotaBelowReserve } from '../github/rate-limit.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { type TriageGateway, triageCandidates, triageIssue } from '../workflow/triage.ts';

export const TRIAGE_QUEUE = 'workflow.triage';
export const TRIAGE_CRON = '* * * * *';
/** Issues triaged per run at most (each run can take minutes). */
export const TRIAGE_BATCH = 5;
/**
 * Longest a run may stay active: TRIAGE_BATCH runs of up to 20 minutes (the gateway's limit), plus
 * checkout and GitHub. Must stay above the worst case, or two runs overlap.
 */
export const TRIAGE_EXPIRE_SECONDS = 2 * 60 * 60;

export interface TriageJobDeps {
  pool: Pool;
  client: GitHubClient;
  gateway: TriageGateway;
  checkout: CheckoutOptions;
  log: pino.Logger;
}

export async function runTriage(deps: TriageJobDeps): Promise<number> {
  const { pool, client, log } = deps;
  let done = 0;
  for (const c of await triageCandidates(pool, TRIAGE_BATCH)) {
    const repo = (await pool.query<RepositoryRow>('SELECT * FROM repositories WHERE id = $1', [c.repositoryId])).rows[0];
    if (!repo) continue;
    const where = { repo: `${repo.owner}/${repo.name}`, issue: c.number, trigger: c.trigger };
    if (quotaBelowReserve(client.rateLimits, repo.installation_id)) {
      log.warn(where, 'triage deferred: installation quota below the reserve');
      continue;
    }
    try {
      const r = await triageIssue(deps, { repo, number: c.number, trigger: c.trigger, actor: 'system', publish: true });
      if (r.status === 'skipped') log.debug({ ...where, reason: r.reason }, 'triage skipped');
      else if (r.status === 'failed') log.warn({ ...where, runId: r.runId, status: r.runStatus }, 'triage failed');
      else {
        done++;
        log.info({ ...where, status: r.status, to: r.to, runId: r.runId, costUsd: r.costUsd }, 'triage');
      }
    } catch (err) {
      log.warn({ ...where, err: (err as Error).message }, 'triage error');
    }
  }
  return done;
}
