// GitHub jobs (plan 003, RQ-5, RQ-6): discovery of installations/repositories (hourly and at
// startup) and polling of enabled repositories (checked every minute; each repository is polled
// when its interval has passed).

import type pino from 'pino';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import { discover } from '../github/repos.ts';
import { dueRepositories, pollRepository } from '../github/sync.ts';

export const GITHUB_DISCOVER_QUEUE = 'github.discover';
export const GITHUB_DISCOVER_CRON = '7 * * * *';
export const GITHUB_POLL_QUEUE = 'github.poll';
export const GITHUB_POLL_CRON = '* * * * *';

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
