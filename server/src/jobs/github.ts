// GitHub jobs (plan 003): discovery of installations/repositories (hourly and at startup, RQ-5),
// polling of enabled repositories (checked every minute; each repository is polled when its
// interval has passed, RQ-6), webhook deliveries (every minute, RQ-11) and the hourly
// reconciliation (RQ-13), which waits while the quota is below the reserve (RQ-14).

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import { reconcilableRepositories, reconcileRepository } from '../github/reconcile.ts';
import { discover } from '../github/repos.ts';
import { dueRepositories, pollRepository } from '../github/sync.ts';
import { processDeliveries } from '../github/webhook.ts';

export const GITHUB_DISCOVER_QUEUE = 'github.discover';
export const GITHUB_DISCOVER_CRON = '7 * * * *';
export const GITHUB_POLL_QUEUE = 'github.poll';
export const GITHUB_POLL_CRON = '* * * * *';
export const GITHUB_WEBHOOK_QUEUE = 'github.webhook';
export const GITHUB_WEBHOOK_CRON = '* * * * *';
export const GITHUB_RECONCILE_QUEUE = 'github.reconcile';
export const GITHUB_RECONCILE_CRON = '37 * * * *';

export async function runDiscover(pool: Pool, client: GitHubClient, log: pino.Logger): Promise<void> {
  const r = await discover(pool, client);
  log.info({ installations: r.installations, repositories: r.repositories, added: r.added, lostAccess: r.lostAccess }, 'github discovery');
}

export async function runPoll(pool: Pool, client: GitHubClient, intervalSeconds: number, log: pino.Logger): Promise<void> {
  for (const repo of await dueRepositories(pool, intervalSeconds)) {
    try {
      const r = await pollRepository(pool, client, repo);
      if (r.changed) log.info(r, 'github poll');
      else log.debug(r, 'github poll: not modified');
    } catch (err) {
      // One repository failing does not stop the others; the error is stored on the repository.
      log.warn({ repo: `${repo.owner}/${repo.name}`, err: (err as Error).message }, 'github poll failed');
    }
  }
}

export async function runWebhookDeliveries(pool: Pool, client: GitHubClient, log: pino.Logger): Promise<void> {
  const r = await processDeliveries(pool, client, log);
  if (r.deliveries) log.info(r, 'github webhook deliveries');
}

export async function runReconcile(pool: Pool, client: GitHubClient, log: pino.Logger): Promise<void> {
  for (const repo of await reconcilableRepositories(pool)) {
    try {
      const r = await reconcileRepository(pool, client, repo);
      if (r.deferred) log.warn({ repo: r.repo }, 'github reconcile deferred: installation quota below the reserve');
      else log.info(r, 'github reconcile');
    } catch (err) {
      log.warn({ repo: `${repo.owner}/${repo.name}`, err: (err as Error).message }, 'github reconcile failed');
    }
  }
}
