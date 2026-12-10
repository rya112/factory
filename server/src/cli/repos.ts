// Repository registration until the interface exists (plan 003, RQ-5, D-4).
//   npm run repos -- list
//   npm run repos -- discover
//   npm run repos -- enable owner/name
//   npm run repos -- disable owner/name
//   npm run repos -- set owner/name auto-reorder on|off
//   npm run repos -- set owner/name plan-language en|pt-BR
// In Docker: docker compose run --rm worker node server/src/cli/repos.ts enable owner/name

import { recordAudit } from '../agent/audit.ts';
import { loadConfig } from '../config/config.ts';
import { assertSchemaCurrent } from '../db/migrator.ts';
import { createPool, type Pool } from '../db/pool.ts';
import { GitHubClient } from '../github/client.ts';
import { loadGitHubConfig } from '../github/config.ts';
import { disableRepository, discover, enableRepository, findRepository, listRepositories, RepositoryError } from '../github/repos.ts';
import { setPlanLanguage } from '../workflow/plan.ts';
import { PLAN_LANGUAGES, type PlanLanguage } from '../workflow/plan-document.ts';
import { setAutoReorder } from '../workflow/priority.ts';

const USAGE =
  'usage: repos list | discover | enable <owner/name> | disable <owner/name> | set <owner/name> auto-reorder on|off | set <owner/name> plan-language en|pt-BR';

function client(): GitHubClient {
  const { app } = loadGitHubConfig();
  if (!app) throw new RepositoryError('the GitHub App is not configured (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE)');
  return new GitHubClient({ app });
}

async function run(pool: Pool, [cmd, arg, ...rest]: string[]): Promise<void> {
  switch (cmd) {
    case 'list': {
      const rows = await listRepositories(pool);
      if (!rows.length) console.log('No repositories yet. Install the GitHub App on a repository, then run: repos discover');
      for (const r of rows) {
        const state = !r.accessible ? 'no access' : r.enabled ? 'enabled' : 'disabled';
        const polled = r.last_polled_at ? r.last_polled_at.toISOString() : 'never';
        console.log(
          `${`${r.owner}/${r.name}`.padEnd(40)} ${state.padEnd(10)} protection=${r.default_branch_protection ?? 'unchecked'} last poll=${polled}${r.last_poll_error ? ` error=${r.last_poll_error}` : ''}`,
        );
      }
      return;
    }
    case 'discover': {
      const r = await discover(pool, client());
      console.log(`installations: ${r.installations}, repositories: ${r.repositories}`);
      if (r.added.length) console.log(`new (disabled): ${r.added.join(', ')}`);
      if (r.lostAccess.length) console.log(`no longer reachable: ${r.lostAccess.join(', ')}`);
      return;
    }
    case 'enable': {
      if (!arg) throw new RepositoryError(USAGE);
      const c = client();
      await discover(pool, c);
      const r = await enableRepository(pool, c, arg);
      console.log(`enabled ${r.repo} (default branch protection: ${r.protection})`);
      if (r.warning) console.log(`WARNING: ${r.warning}`);
      if (r.labelsCreated.length) console.log(`labels created: ${r.labelsCreated.join(', ')}`);
      if (r.labelsWarning) console.log(`WARNING: ${r.labelsWarning}`);
      return;
    }
    case 'disable': {
      if (!arg) throw new RepositoryError(USAGE);
      console.log(`disabled ${await disableRepository(pool, arg)}`);
      return;
    }
    case 'set': {
      const [key, value] = rest;
      if (arg && key === 'plan-language') {
        if (!PLAN_LANGUAGES.includes(value as PlanLanguage)) throw new RepositoryError(USAGE);
        const repo = await findRepository(pool, arg);
        await setPlanLanguage(pool, repo.id, value as PlanLanguage);
        await recordAudit(pool, {
          actor: 'operator',
          action: 'repository.settings_changed',
          repo: `${repo.owner}/${repo.name}`,
          details: { planLanguage: value },
        });
        console.log(`${repo.owner}/${repo.name}: plans in ${value}`);
        return;
      }
      if (!arg || key !== 'auto-reorder' || (value !== 'on' && value !== 'off')) throw new RepositoryError(USAGE);
      const repo = await findRepository(pool, arg);
      await setAutoReorder(pool, repo.id, value === 'on');
      await recordAudit(pool, {
        actor: 'operator',
        action: 'repository.settings_changed',
        repo: `${repo.owner}/${repo.name}`,
        details: { autoReorder: value === 'on' },
      });
      console.log(
        `${repo.owner}/${repo.name}: automatic reordering ${value}${value === 'off' ? ' (the daily run only suggests; apply with: issues prioritize owner/name --confirm)' : ''}`,
      );
      return;
    }
    default:
      throw new RepositoryError(USAGE);
  }
}

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: 2, applicationName: 'factory-cli' });
  try {
    await assertSchemaCurrent(pool);
    await run(pool, process.argv.slice(2));
  } catch (err) {
    console.error(`repos: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

export { run as runReposCli };
