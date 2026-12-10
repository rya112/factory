// Manual proof of the triage against the real API (plan 004, RQ-16). Not in CI.
//   npm run triage:smoke -- owner/name#N [--runs 2]
// Always a dry run: the task runs for real (cost recorded in agent_runs, ceiling US$ 0.40 per
// run), nothing is published on GitHub and nothing changes in issue_workflow. With --runs 2 the
// second run shows whether the prompt cache is used (cache read tokens > 0).

import { loadAgentConfig } from '../agent/config.ts';
import { createGateway } from '../agent/runtime.ts';
import { loadConfig } from '../config/config.ts';
import { assertSchemaCurrent } from '../db/migrator.ts';
import { createPool } from '../db/pool.ts';
import { GitHubClient } from '../github/client.ts';
import { loadGitHubConfig } from '../github/config.ts';
import { findRepository, RepositoryError } from '../github/repos.ts';
import { triageIssue } from '../workflow/triage.ts';
import { printable } from './printable.ts';

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: 3, applicationName: 'factory-triage-smoke' });
  try {
    await assertSchemaCurrent(pool);
    const [ref, ...rest] = process.argv.slice(2);
    const m = /^([^#\s]+)#(\d{1,10})$/.exec(ref ?? '');
    if (!m) throw new RepositoryError('usage: triage:smoke -- owner/name#N [--runs 2]');
    const i = rest.indexOf('--runs');
    const runs = i >= 0 ? Number(rest[i + 1]) : 1;
    if (!Number.isInteger(runs) || runs < 1 || runs > 3) throw new RepositoryError('--runs must be 1, 2 or 3');

    const agent = loadAgentConfig();
    if (!agent.apiKey) throw new RepositoryError('the Anthropic API key is not configured (see .env.example)');
    const github = loadGitHubConfig();
    if (!github.app) throw new RepositoryError('the GitHub App is not configured');
    const client = new GitHubClient({ app: github.app });
    const repo = await findRepository(pool, m[1] as string);
    const deps = {
      pool,
      client,
      gateway: createGateway(pool, agent),
      checkout: { root: github.checkout.dir, maxBytes: github.checkout.maxBytes },
    };

    for (let n = 1; n <= runs; n++) {
      const r = await triageIssue(deps, { repo, number: Number(m[2]), trigger: 'manual', actor: 'operator', publish: false });
      console.log(`--- run ${n}: ${r.status}`);
      if (r.status === 'skipped') {
        console.log(`skipped: ${r.reason}`);
        break;
      }
      const usage = (
        await pool.query(
          'SELECT status, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, turns, duration_ms FROM agent_runs WHERE id = $1',
          [r.runId],
        )
      ).rows[0];
      console.log(JSON.stringify({ runId: r.runId, ...usage }));
      if (r.status === 'failed') {
        console.log(`failed: ${printable(r.error, 300)}`);
        break;
      }
      console.log(JSON.stringify({ to: r.to, sensitive: r.sensitive, sensitiveReasons: r.sensitiveReasons, output: r.output }, null, 2));
      console.log(
        r.comment
          ? `comment that would be published:\n${r.comment}`
          : `no comment${r.commentBlocked ? ` (blocked: ${r.commentBlocked})` : ''}`,
      );
    }
  } catch (err) {
    console.error(`triage:smoke: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
