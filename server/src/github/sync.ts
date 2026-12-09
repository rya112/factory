// Polling of enabled repositories (spec RF9, RNF8; plan 003, RQ-6, RQ-7, RQ-8).
//
// Page 1 of "issues, most recently updated first" is requested with If-None-Match: 304 means
// nothing changed and costs no quota. On 200 the pages are walked only until items older than the
// cursor appear. Issues and PRs are upserted with minimal fields; bodies are hashed, not stored.

import { createHash } from 'node:crypto';
import type { Queryable } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient, Issue } from './client.ts';
import type { RepositoryRow } from './repos.ts';

/** Safety bound for one poll (100 pages = 10,000 issues); the rest continues next time. */
export const MAX_PAGES_PER_POLL = 100;

export interface PollResult {
  repo: string;
  changed: boolean;
  upserted: number;
  pages: number;
}

export function labelNames(labels: Issue['labels']): string[] {
  return labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean);
}

/** Stores the minimal copy of one issue or PR (also used by the workflow after re-reading an issue). */
export async function upsertIssue(db: Queryable, repositoryId: number, i: Issue): Promise<void> {
  await db.query(
    `INSERT INTO github_issues (repository_id, number, github_id, node_id, is_pull_request, title, state, labels,
       author_login, author_type, author_association, body_sha256, created_at, updated_at, closed_at,
       issue_type, reactions, comments, synced_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now())
     ON CONFLICT (repository_id, number) DO UPDATE SET github_id = EXCLUDED.github_id, node_id = EXCLUDED.node_id,
       is_pull_request = EXCLUDED.is_pull_request, title = EXCLUDED.title, state = EXCLUDED.state, labels = EXCLUDED.labels,
       author_login = EXCLUDED.author_login, author_type = EXCLUDED.author_type, author_association = EXCLUDED.author_association,
       body_sha256 = EXCLUDED.body_sha256, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at,
       closed_at = EXCLUDED.closed_at, issue_type = EXCLUDED.issue_type, reactions = EXCLUDED.reactions,
       comments = EXCLUDED.comments, synced_at = now()`,
    [
      repositoryId,
      i.number,
      i.id,
      i.node_id,
      i.pull_request !== undefined,
      i.title,
      i.state,
      labelNames(i.labels),
      i.user?.login ?? null,
      i.user?.type ?? null,
      i.author_association,
      createHash('sha256')
        .update(i.body ?? '')
        .digest('hex'),
      i.created_at,
      i.updated_at,
      i.closed_at,
      i.type?.name ?? null,
      i.reactions?.total_count ?? 0,
      i.comments ?? 0,
    ],
  );
}

export async function pollRepository(pool: Pool, client: GitHubClient, repo: RepositoryRow): Promise<PollResult> {
  const full = `${repo.owner}/${repo.name}`;
  const cursor = repo.poll_cursor ? repo.poll_cursor.getTime() : 0;
  let newest = cursor;
  let etag: string | undefined;
  let upserted = 0;
  let pages = 0;

  try {
    for (let page = 1; page <= MAX_PAGES_PER_POLL; page++) {
      const r = await client.listIssues(
        repo.installation_id,
        repo.owner,
        repo.name,
        page,
        page === 1 ? (repo.poll_etag ?? undefined) : undefined,
      );
      pages++;
      if (r.status === 304) {
        await pool.query('UPDATE repositories SET last_polled_at = now(), last_poll_error = NULL WHERE id = $1', [repo.id]);
        return { repo: full, changed: false, upserted: 0, pages };
      }
      if (page === 1) etag = r.etag;
      let reachedCursor = false;
      for (const issue of r.data) {
        const updated = Date.parse(issue.updated_at);
        if (updated < cursor) {
          reachedCursor = true;
          break;
        }
        await upsertIssue(pool, repo.id, issue);
        upserted++;
        if (updated > newest) newest = updated;
      }
      if (reachedCursor || !r.hasNext) break;
    }
  } catch (err) {
    await pool.query('UPDATE repositories SET last_polled_at = now(), last_poll_error = $2 WHERE id = $1', [
      repo.id,
      mask((err as Error).message).slice(0, 500),
    ]);
    throw err;
  }

  await pool.query(
    'UPDATE repositories SET poll_etag = $2, poll_cursor = $3, last_polled_at = now(), last_poll_error = NULL WHERE id = $1',
    [repo.id, etag ?? null, newest ? new Date(newest) : null],
  );
  return { repo: full, changed: true, upserted, pages };
}

/** Enabled, reachable repositories whose last poll is older than the interval. */
export async function dueRepositories(pool: Pool, intervalSeconds: number): Promise<RepositoryRow[]> {
  const r = await pool.query<RepositoryRow>(
    `SELECT * FROM repositories
     WHERE enabled AND accessible AND NOT archived
       AND (last_polled_at IS NULL OR last_polled_at <= now() - make_interval(secs => $1))
     ORDER BY last_polled_at NULLS FIRST`,
    [intervalSeconds - 5],
  );
  return r.rows;
}
