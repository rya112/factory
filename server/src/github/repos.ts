// Installations and repositories (spec RF1; plan 003, RQ-5, RQ-9, RQ-10, D-4, D-6).
// Discovery records what the App can reach, always disabled; the operator enables repositories
// one by one. Enabling checks how the default branch is protected.

import { recordAudit } from '../agent/audit.ts';
import type { Pool } from '../db/pool.ts';
import { type GitHubClient, GitHubError, type Repository } from './client.ts';
import { ensureLabels } from './labels.ts';

export type Protection = 'pull_request' | 'protected_unverified' | 'none';

export interface RepositoryRow {
  id: number;
  installation_id: number;
  owner: string;
  name: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
  accessible: boolean;
  enabled: boolean;
  enabled_at: Date | null;
  default_branch_protection: Protection | null;
  poll_etag: string | null;
  poll_cursor: Date | null;
  last_polled_at: Date | null;
  last_poll_error: string | null;
}

export class RepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryError';
  }
}

const FULL_NAME = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

export function parseFullName(fullName: string): { owner: string; name: string } {
  const m = FULL_NAME.exec(fullName.trim());
  if (!m) throw new RepositoryError('repository must be written as owner/name');
  return { owner: m[1] as string, name: m[2] as string };
}

export interface DiscoveryResult {
  installations: number;
  repositories: number;
  added: string[];
  lostAccess: string[];
}

export async function discover(pool: Pool, client: GitHubClient): Promise<DiscoveryResult> {
  const installations = await client.listInstallations();
  const result: DiscoveryResult = { installations: installations.length, repositories: 0, added: [], lostAccess: [] };
  const seenInstallations: number[] = [];

  for (const inst of installations) {
    seenInstallations.push(inst.id);
    const ins = await pool.query<{ inserted: boolean }>(
      `INSERT INTO github_installations (id, account_login, account_type, suspended, active)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (id) DO UPDATE SET account_login = EXCLUDED.account_login, account_type = EXCLUDED.account_type,
         suspended = EXCLUDED.suspended, active = true, updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [inst.id, inst.account?.login ?? 'unknown', inst.account?.type ?? 'unknown', inst.suspended_at !== null],
    );
    if (ins.rows[0]?.inserted) {
      await recordAudit(pool, {
        actor: 'system',
        action: 'github.installation.added',
        details: { installationId: inst.id, account: inst.account?.login },
      });
    }
    if (inst.suspended_at !== null) continue;

    const repos = await client.listInstallationRepos(inst.id);
    result.repositories += repos.length;
    for (const repo of repos) {
      if (await upsertRepository(pool, inst.id, repo)) result.added.push(repo.full_name);
    }
    const lost = await pool.query<{ owner: string; name: string }>(
      `UPDATE repositories SET accessible = false
       WHERE installation_id = $1 AND accessible AND NOT (github_id = ANY($2::bigint[]))
       RETURNING owner, name`,
      [inst.id, repos.map((r) => r.id)],
    );
    for (const r of lost.rows) {
      result.lostAccess.push(`${r.owner}/${r.name}`);
      await recordAudit(pool, { actor: 'system', action: 'github.repository.access_lost', repo: `${r.owner}/${r.name}` });
    }
  }

  // Installations that disappeared (App uninstalled): their repositories stop syncing.
  const gone = await pool.query<{ id: string }>(
    'UPDATE github_installations SET active = false, updated_at = now() WHERE active AND NOT (id = ANY($1::bigint[])) RETURNING id',
    [seenInstallations],
  );
  for (const g of gone.rows) {
    const lost = await pool.query<{ owner: string; name: string }>(
      'UPDATE repositories SET accessible = false WHERE installation_id = $1 AND accessible RETURNING owner, name',
      [g.id],
    );
    result.lostAccess.push(...lost.rows.map((r) => `${r.owner}/${r.name}`));
    await recordAudit(pool, { actor: 'system', action: 'github.installation.removed', details: { installationId: Number(g.id) } });
  }
  return result;
}

/** Returns true when the repository is new. */
async function upsertRepository(pool: Pool, installationId: number, repo: Repository): Promise<boolean> {
  const r = await pool.query<{ inserted: boolean }>(
    `INSERT INTO repositories (github_id, installation_id, owner, name, default_branch, private, archived, accessible)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true)
     ON CONFLICT (github_id) DO UPDATE SET installation_id = EXCLUDED.installation_id, owner = EXCLUDED.owner,
       name = EXCLUDED.name, default_branch = EXCLUDED.default_branch, private = EXCLUDED.private,
       archived = EXCLUDED.archived, accessible = true
     RETURNING (xmax = 0) AS inserted`,
    [repo.id, installationId, repo.owner.login, repo.name, repo.default_branch, repo.private, repo.archived],
  );
  return r.rows[0]?.inserted === true;
}

export async function findRepository(pool: Pool, fullName: string): Promise<RepositoryRow> {
  const { owner, name } = parseFullName(fullName);
  const r = await pool.query<RepositoryRow>('SELECT * FROM repositories WHERE lower(owner) = lower($1) AND lower(name) = lower($2)', [
    owner,
    name,
  ]);
  const row = r.rows[0];
  if (!row) throw new RepositoryError(`${owner}/${name} is not reachable by the GitHub App (install the App on it, then run discover)`);
  return row;
}

/** How the default branch is protected (D-6). Rules endpoint covers rulesets; classic protection only shows as a flag. */
export async function checkProtection(
  client: GitHubClient,
  installationId: number,
  owner: string,
  name: string,
  branch: string,
): Promise<Protection> {
  // GitHub answers 403 when rulesets are unavailable (private repository on the Free plan).
  // Treat that as "no ruleset": the result can only be weaker protection, never stronger (fail closed).
  const rules = await client.getBranchRules(installationId, owner, name, branch).catch((e: unknown) => {
    if (e instanceof GitHubError && e.status === 403) return [];
    throw e;
  });
  if (rules.some((r) => r.type === 'pull_request')) return 'pull_request';
  const b = await client.getBranch(installationId, owner, name, branch);
  return b.protected ? 'protected_unverified' : 'none';
}

export interface EnableResult {
  repo: string;
  protection: Protection;
  /** Human-readable warning when the default branch does not require pull requests. */
  warning?: string;
  /** factory:* labels created now (plan 004, RQ-2). */
  labelsCreated: string[];
  /** Why the labels could not be checked (e.g. the App lacks Issues: write); retried hourly. */
  labelsWarning?: string;
}

export async function enableRepository(pool: Pool, client: GitHubClient, fullName: string): Promise<EnableResult> {
  const row = await findRepository(pool, fullName);
  const repo = `${row.owner}/${row.name}`;
  if (!row.accessible) throw new RepositoryError(`${repo} is no longer reachable by the GitHub App`);
  if (row.archived) throw new RepositoryError(`${repo} is archived`);

  const fresh = await client.getRepository(row.installation_id, row.owner, row.name);
  const protection = await checkProtection(client, row.installation_id, row.owner, row.name, fresh.default_branch);
  await pool.query(
    `UPDATE repositories SET enabled = true, enabled_at = now(), default_branch = $2, default_branch_protection = $3,
       protection_checked_at = now()
     WHERE id = $1`,
    [row.id, fresh.default_branch, protection],
  );
  await recordAudit(pool, {
    actor: 'operator',
    action: 'github.repository.enabled',
    repo,
    details: { defaultBranch: fresh.default_branch, protection },
  });
  const warning =
    protection === 'pull_request'
      ? undefined
      : protection === 'protected_unverified'
        ? `the default branch "${fresh.default_branch}" uses classic branch protection, which the App cannot inspect. Use a ruleset that requires pull requests (without the App in the bypass list): the Factory will refuse to open plan PRs here until it can verify it.`
        : `the default branch "${fresh.default_branch}" does not require pull requests. Add a ruleset that requires them (without the App in the bypass list): the Factory will refuse to open plan PRs here until then.`;
  // Labels are needed only when the Factory writes; failing here (e.g. Issues: write not accepted
  // yet) does not block the read-only sync, and the hourly reconciliation tries again.
  let labelsCreated: string[] = [];
  let labelsWarning: string | undefined;
  try {
    labelsCreated = await ensureLabels(pool, client, row);
  } catch (e) {
    labelsWarning = `the factory:* labels could not be created (${(e as Error).message}). Check that the GitHub App has Issues: write and that the owner accepted it; the Factory retries every hour.`;
  }
  return { repo, protection, ...(warning ? { warning } : {}), labelsCreated, ...(labelsWarning ? { labelsWarning } : {}) };
}

export async function disableRepository(pool: Pool, fullName: string): Promise<string> {
  const row = await findRepository(pool, fullName);
  const repo = `${row.owner}/${row.name}`;
  await pool.query('UPDATE repositories SET enabled = false WHERE id = $1', [row.id]);
  await recordAudit(pool, { actor: 'operator', action: 'github.repository.disabled', repo });
  return repo;
}

export async function listRepositories(pool: Pool): Promise<RepositoryRow[]> {
  return (await pool.query<RepositoryRow>('SELECT * FROM repositories ORDER BY lower(owner), lower(name)')).rows;
}
