// workflow.plan (plan 005, RQ-9, RQ-14, D-7): every minute,
//   1. reminders and expiry of the questions to the operator (24 and 48 hours);
//   2. plans of ready issues queued at gate 1, and plans whose questions were answered, by the
//      order of the prioritization, one per repository per call, under the budget and the quota.
// A singleton queue whose jobs expire only after PLAN_EXPIRE_SECONDS: a plan run can take
// 20 minutes (the gateway's limit) plus checkout and GitHub.

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import { quotaBelowReserve } from '../github/rate-limit.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { type PlanDeps, planCandidates, planIssue } from '../workflow/plan.ts';
import { processDueQuestions } from '../workflow/questions.ts';

export const PLAN_QUEUE = 'workflow.plan';
export const PLAN_CRON = '* * * * *';
/** Plans run per job at most (each one can take many minutes). */
export const PLAN_BATCH = 2;
/** Longest a job may stay active: PLAN_BATCH runs of up to 20 minutes, plus checkout and GitHub. */
export const PLAN_EXPIRE_SECONDS = 2 * 60 * 60;

export interface PlanJobDeps {
  pool: Pool;
  client: GitHubClient;
  /** Undefined without the Anthropic API key: only the questions are processed. */
  plan: PlanDeps | undefined;
  log: pino.Logger;
}

export async function runPlanJob(deps: PlanJobDeps): Promise<number> {
  const { pool, client, log } = deps;
  const due = await processDueQuestions(pool, client);
  for (const q of due.reminded) {
    log.warn(
      { repo: q.repo, issue: q.number, question: q.id, deadline: q.deadline_at.toISOString() },
      'question to the operator waiting for 24 hours',
    );
  }
  for (const e of due.expired) {
    log.warn({ ...e, transition: e.transition?.status }, 'no answer from the operator: planning stopped');
  }
  if (!deps.plan) return 0;

  let done = 0;
  for (const c of await planCandidates(pool, PLAN_BATCH)) {
    const repo = (await pool.query<RepositoryRow>('SELECT * FROM repositories WHERE id = $1', [c.repositoryId])).rows[0];
    if (!repo) continue;
    const where = { repo: `${repo.owner}/${repo.name}`, issue: c.number, trigger: c.trigger };
    if (quotaBelowReserve(client.rateLimits, repo.installation_id)) {
      log.warn(where, 'plan deferred: installation quota below the reserve');
      continue;
    }
    try {
      const r = await planIssue(deps.plan, { repo, number: c.number, trigger: c.trigger, actor: 'system' });
      if (r.status === 'skipped') log.debug({ ...where, reason: r.reason }, 'plan skipped');
      else if (r.status === 'failed') log.warn({ ...where, runId: r.runId, status: r.runStatus }, 'plan failed');
      else {
        done++;
        log.info({ ...where, ...r }, 'plan');
      }
    } catch (err) {
      log.warn({ ...where, err: (err as Error).message }, 'plan error');
    }
  }
  return done;
}
