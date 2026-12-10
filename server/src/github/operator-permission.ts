// The operator's real permission in each repository (spec RF8; plan 006, RQ-5, D-4). The worker
// reads it with an installation token (only the worker has the App key) and stores it; the API
// reads the stored value. A value older than PERMISSION_MAX_AGE_MS, or missing, counts as read:
// the operator can always look, never act on stale data.

import type { Pool } from '../db/pool.ts';
import { type GitHubClient, REPO_ROLES, type RepoRole } from './client.ts';
import type { RepositoryRow } from './repos.ts';

/** Spec RNF8: the operator's permission is cached for 5 minutes. */
export const PERMISSION_MAX_AGE_MS = 5 * 60 * 1000;
/** The worker refreshes a little before the cache expires. */
export const PERMISSION_REFRESH_MS = 4 * 60 * 1000;

export function roleAtLeast(role: RepoRole, need: RepoRole): boolean {
  return REPO_ROLES.indexOf(role) >= REPO_ROLES.indexOf(need);
}

/** Refreshes the stored permission of every enabled repository read more than 4 minutes ago. */
export async function refreshOperatorPermissions(
  pool: Pool,
  client: GitHubClient,
  owner: string,
): Promise<{ refreshed: number; failed: { repo: string; error: string }[] }> {
  const repos = (
    await pool.query<RepositoryRow>(
      `SELECT r.* FROM repositories r LEFT JOIN operator_permissions p ON p.repository_id = r.id
        WHERE r.enabled AND r.accessible AND (p.checked_at IS NULL OR p.checked_at < now() - make_interval(secs => $1))
        ORDER BY r.id`,
      [PERMISSION_REFRESH_MS / 1000],
    )
  ).rows;
  let refreshed = 0;
  const failed: { repo: string; error: string }[] = [];
  for (const repo of repos) {
    try {
      const role = await client.getCollaboratorPermission(repo.installation_id, repo.owner, repo.name, owner);
      await pool.query(
        `INSERT INTO operator_permissions (repository_id, permission, checked_at) VALUES ($1, $2, now())
         ON CONFLICT (repository_id) DO UPDATE SET permission = EXCLUDED.permission, checked_at = EXCLUDED.checked_at`,
        [repo.id, role],
      );
      refreshed++;
    } catch (e) {
      // The old value ages out and counts as read (closed).
      failed.push({ repo: `${repo.owner}/${repo.name}`, error: (e as Error).message.slice(0, 200) });
    }
  }
  return { refreshed, failed };
}

/** The operator's role in a repository, as the API may use it now. */
export async function operatorRole(pool: Pick<Pool, 'query'>, repositoryId: number): Promise<RepoRole> {
  const r = await pool.query<{ permission: RepoRole; fresh: boolean }>(
    `SELECT permission, checked_at > now() - make_interval(secs => $2) AS fresh FROM operator_permissions WHERE repository_id = $1`,
    [repositoryId, PERMISSION_MAX_AGE_MS / 1000],
  );
  const row = r.rows[0];
  if (!row?.fresh) return 'read';
  // Never more than read from a stale or unknown value; 'none' stays 'none'.
  return row.permission;
}
