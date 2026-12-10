// workflow.prioritize (plan 004, RQ-20, RQ-22): every hour, prioritizes the enabled repositories
// whose daily run is due (from 06:00 in the instance TZ, once per local day). The day is recorded
// only after the run, so a restart never repeats it and a run deferred by the quota (or failed)
// is tried again the next hour.

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import { dueForPrioritization, markPrioritized, prioritizeRepository } from '../workflow/priority.ts';

export const PRIORITIZE_QUEUE = 'workflow.prioritize';
export const PRIORITIZE_CRON = '12 * * * *';
/** Longest a run may stay active (many band changes in a large repository); above pg-boss's 15-minute default. */
export const PRIORITIZE_EXPIRE_SECONDS = 60 * 60;

export interface PrioritizeJobDeps {
  pool: Pool;
  client: GitHubClient;
  timeZone: string;
  log: pino.Logger;
  now?: () => Date;
}

export async function runPrioritize(deps: PrioritizeJobDeps): Promise<number> {
  const { pool, client, log } = deps;
  const now = deps.now?.() ?? new Date();
  const { repos, day } = await dueForPrioritization(pool, now, deps.timeZone);
  let done = 0;
  for (const repo of repos) {
    const where = { repo: `${repo.owner}/${repo.name}` };
    try {
      const r = await prioritizeRepository(pool, client, repo, { trigger: 'daily', actor: 'system', now });
      if (r.status === 'deferred') {
        log.warn({ ...where, reason: r.reason }, 'prioritization deferred');
        continue;
      }
      // Bands left out by the quota: the day is not done, the next hour tries again.
      if (r.labelsDeferredByQuota === 0) await markPrioritized(pool, repo.id, day);
      done++;
      const stalled = r.issues.filter((i) => i.stalled).map((i) => ({ issue: i.number, band: i.band }));
      log.info(
        {
          ...where,
          runId: r.runId,
          mode: r.mode,
          ...(r.suggestedBecause ? { suggestedBecause: r.suggestedBecause } : {}),
          issues: r.issues.length,
          blocking: r.blockingSource,
          labelsChanged: r.labelsChanged,
          labelsPending: r.labelsPending,
        },
        'prioritized',
      );
      // RQ-22: the stalled alert (shown in the interface in stage 6).
      if (stalled.length) log.warn({ ...where, stalled }, 'stalled issues');
      if (r.errors.length) log.warn({ ...where, errors: r.errors }, 'prioritization: some bands were not written');
    } catch (err) {
      log.warn({ ...where, err: (err as Error).message }, 'prioritization error');
    }
  }
  return done;
}
