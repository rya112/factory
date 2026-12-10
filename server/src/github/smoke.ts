// Manual proof against the real GitHub (plan 003, RQ-15). Not part of CI; read-only.
// Run: npm run github:smoke [-- owner/name]
// Needs GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE; no database.

import { GitHubClient } from './client.ts';
import { loadGitHubConfig } from './config.ts';
import { checkProtection, parseFullName } from './repos.ts';

const { app } = loadGitHubConfig();
if (!app) {
  console.error('GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE are not set.');
  process.exit(2);
}
const client = new GitHubClient({ app });
const NEEDED_WRITE = { issues: 'comments and labels', contents: 'plan branch and file', pull_requests: 'plan pull request' };
const step = (name: string, data: unknown) => console.log(`${name}: ${JSON.stringify(data)}`);

try {
  const installations = await client.listInstallations();
  step(
    'installations',
    installations.map((i) => ({
      id: i.id,
      account: i.account?.login,
      suspended: i.suspended_at !== null,
      permissions: i.permissions ?? {},
    })),
  );
  // Plans (plan 005) need these; issue comments and labels need issues: write.
  for (const i of installations) {
    const missing = Object.entries(NEEDED_WRITE)
      .filter(([k]) => i.permissions?.[k] !== 'write')
      .map(([k, why]) => `${k}: write (${why})`);
    if (missing.length) console.log(`WARNING: installation ${i.id} (${i.account?.login}) has not granted ${missing.join(', ')}`);
  }
  const inst = installations.find((i) => i.suspended_at === null);
  if (!inst) throw new Error('the App is not installed anywhere (or every installation is suspended)');

  const repos = await client.listInstallationRepos(inst.id);
  step(
    'repositories',
    repos.map((r) => r.full_name),
  );
  const wanted = process.argv[2] ? parseFullName(process.argv[2]) : undefined;
  const repo = wanted
    ? repos.find((r) => r.owner.login.toLowerCase() === wanted.owner.toLowerCase() && r.name.toLowerCase() === wanted.name.toLowerCase())
    : repos[0];
  if (!repo) throw new Error(wanted ? `${process.argv[2]} is not in installation ${inst.id}` : 'the installation has no repositories');

  const protection = await checkProtection(client, inst.id, repo.owner.login, repo.name, repo.default_branch);
  step('repository', { name: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, protection });

  const first = await client.listIssues(inst.id, repo.owner.login, repo.name, 1);
  const quotaAfterFirst = client.rateLimits.get(`installation:${inst.id}`)?.remaining;
  if (first.status !== 200) throw new Error('first listIssues call did not return 200');
  step('issues page 1', { status: 200, items: first.data.length, etag: Boolean(first.etag), quotaRemaining: quotaAfterFirst });

  const second = await client.listIssues(inst.id, repo.owner.login, repo.name, 1, first.etag);
  const quotaAfterSecond = client.rateLimits.get(`installation:${inst.id}`)?.remaining;
  step('issues page 1 again (If-None-Match)', {
    status: second.status,
    quotaRemaining: quotaAfterSecond,
    quotaSpent: (quotaAfterFirst ?? 0) - (quotaAfterSecond ?? 0),
  });
  console.log(second.status === 304 ? 'OK' : 'WARNING: expected 304 on the conditional request');
} catch (err) {
  console.error(`FAILED: ${(err as Error).message}`);
  process.exit(1);
}
