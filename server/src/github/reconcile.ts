// Hourly reconciliation (spec RF9, RNF8; plan 003, RQ-13, RQ-14). Polling only sees what changed
// recently and webhooks can be lost, so once an hour the open issues and PRs of each enabled
// repository are listed (GraphQL) and compared with the local copy:
//   - open locally but not on GitHub: asked by number; closed/merged -> closed locally,
//     deleted or transferred away -> removed from the copy (its workflow state is audited first);
//   - open on GitHub but missing, closed or older locally: the poll cursor is rewound so the next
//     poll fetches them with every field (labels included).
// Non-urgent: with less than 10% of the installation quota left, the repository is skipped.

import { recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from './client.ts';
import { quotaBelowReserve } from './rate-limit.ts';
import type { RepositoryRow } from './repos.ts';

export interface ReconcileResult {
  repo: string;
  deferred: boolean;
  open: number;
  closed: number;
  removed: number;
  requeued: number;
}

export async function reconcileRepository(pool: Pool, client: GitHubClient, repo: RepositoryRow): Promise<ReconcileResult> {
  const full = `${repo.owner}/${repo.name}`;
  const result: ReconcileResult = { repo: full, deferred: false, open: 0, closed: 0, removed: 0, requeued: 0 };
  if (quotaBelowReserve(client.rateLimits, repo.installation_id)) return { ...result, deferred: true };

  try {
    const remoteOpen = new Map<number, number>();
    for (const kind of ['issues', 'pullRequests'] as const) {
      for (const item of await client.listOpenItems(repo.installation_id, repo.owner, repo.name, kind)) {
        remoteOpen.set(item.number, Date.parse(item.updatedAt));
      }
    }
    result.open = remoteOpen.size;

    const local = (
      await pool.query<{ number: number; state: string; updated_at: Date }>(
        'SELECT number, state, updated_at FROM github_issues WHERE repository_id = $1',
        [repo.id],
      )
    ).rows;
    const localByNumber = new Map(local.map((r) => [r.number, r]));

    // Times (ms) of items the next poll must fetch again.
    const rewindTo: number[] = [];

    const staleOpen = local.filter((r) => r.state === 'open' && !remoteOpen.has(r.number)).map((r) => r.number);
    if (staleOpen.length) {
      const states = await client.itemStates(repo.installation_id, repo.owner, repo.name, staleOpen);
      for (const [number, s] of states) {
        if (s === 'gone') {
          // The workflow state goes with the issue (cascade): record it first (issue #15).
          const w = (
            await pool.query<{ state: string; sensitive: boolean; last_triage_run_id: string | null; priority_band: string | null }>(
              'SELECT state, sensitive, last_triage_run_id, priority_band FROM issue_workflow WHERE repository_id = $1 AND number = $2',
              [repo.id, number],
            )
          ).rows[0];
          if (w) {
            await recordAudit(pool, {
              actor: 'system',
              action: 'workflow.issue_gone',
              repo: full,
              subject: `#${number}`,
              runId: w.last_triage_run_id,
              details: { state: w.state, sensitive: w.sensitive, priorityBand: w.priority_band },
            });
          }
          await pool.query('DELETE FROM github_issues WHERE repository_id = $1 AND number = $2', [repo.id, number]);
          result.removed++;
        } else if (s.state === 'closed') {
          await pool.query(
            `UPDATE github_issues SET state = 'closed', closed_at = $3, updated_at = GREATEST(updated_at, $4), synced_at = now()
             WHERE repository_id = $1 AND number = $2`,
            [repo.id, number, s.closedAt, s.updatedAt],
          );
          result.closed++;
          rewindTo.push(Date.parse(s.updatedAt));
        } else {
          // Reopened between the two queries: let the poll pick it up.
          rewindTo.push(Date.parse(s.updatedAt));
        }
      }
    }

    for (const [number, updated] of remoteOpen) {
      const l = localByNumber.get(number);
      if (l?.state !== 'open' || l.updated_at.getTime() < updated) {
        rewindTo.push(updated);
        result.requeued++;
      }
    }

    if (rewindTo.length) {
      // A NULL cursor already means "full scan"; otherwise move it back, never forward.
      await pool.query(
        `UPDATE repositories SET poll_etag = NULL,
           poll_cursor = CASE WHEN poll_cursor IS NULL THEN NULL ELSE LEAST(poll_cursor, $2) END
         WHERE id = $1`,
        [repo.id, new Date(rewindTo.reduce((a, b) => Math.min(a, b)))],
      );
    }
    await pool.query('UPDATE repositories SET last_reconciled_at = now(), last_reconcile_error = NULL WHERE id = $1', [repo.id]);
    return result;
  } catch (err) {
    await pool.query('UPDATE repositories SET last_reconciled_at = now(), last_reconcile_error = $2 WHERE id = $1', [
      repo.id,
      mask((err as Error).message).slice(0, 500),
    ]);
    throw err;
  }
}

export async function reconcilableRepositories(pool: Pool): Promise<RepositoryRow[]> {
  return (
    await pool.query<RepositoryRow>(
      'SELECT * FROM repositories WHERE enabled AND accessible AND NOT archived ORDER BY last_reconciled_at NULLS FIRST',
    )
  ).rows;
}
