// Gate 1 by the operator (spec section 4; plan 004, RQ-14, D-4). Until the interface exists
// (stage 6), the operator decides through the command line. Every decision goes through the safe
// transition (re-read on GitHub first) with actor `operator`.

import { recordAudit } from '../agent/audit.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import { LABELS } from '../github/labels.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { buildOperatorComment } from './comment.ts';
import { requestPlan } from './plan.ts';
import type { WorkflowState } from './states.ts';
import { type TransitionResult, transition, WorkflowError, workflowState } from './transition.ts';

/**
 * `ready`: only an issue the triage already looked at (state triage). Unless `plan` is false
 * (`ready --no-plan`), the issue is queued for its plan (plan 005, D-7).
 */
export async function markReady(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  opts: { plan?: boolean } = {},
): Promise<TransitionResult> {
  const from = await workflowState(pool, repo.id, number);
  if (from !== 'triage') throw new WorkflowError(`only a triaged issue can be marked ready (it is ${from})`);
  const t = await transition(pool, client, { repo, number, from, to: 'ready', actor: 'operator', reason: 'gate 1: ready' });
  if (t.status === 'done' && opts.plan !== false) await requestPlan(pool, repo, number, 'operator');
  return t;
}

/** `needs-info "<text>"`: publishes the operator's text (cleaned, without the AI header). */
export async function askForInfo(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  text: string,
): Promise<TransitionResult> {
  const comment = buildOperatorComment(text);
  const from = await workflowState(pool, repo.id, number);
  if (from === 'rejected') throw new WorkflowError('the issue is rejected');
  const to: WorkflowState = 'needs_info';
  return transition(pool, client, { repo, number, from, to, actor: 'operator', reason: 'gate 1: needs info', comment });
}

/** `reject`: factory:rejected. The issue is never closed; a human closes it if they want. */
export async function reject(pool: Pool, client: GitHubClient, repo: RepositoryRow, number: number): Promise<TransitionResult> {
  const from = await workflowState(pool, repo.id, number);
  if (from === 'rejected') throw new WorkflowError('the issue is already rejected');
  return transition(pool, client, { repo, number, from, to: 'rejected', actor: 'operator', reason: 'gate 1: rejected' });
}

/** `unmark-sensitive`: the only way to clear sensitivity (decision 17), audited. */
export async function unmarkSensitive(pool: Pool, client: GitHubClient, repo: RepositoryRow, number: number): Promise<TransitionResult> {
  const from = await workflowState(pool, repo.id, number);
  if (from === 'rejected') throw new WorkflowError('the issue is rejected');
  const t = await transition(pool, client, {
    repo,
    number,
    from,
    to: from,
    actor: 'operator',
    reason: 'gate 1: not sensitive',
    removeLabels: [LABELS.sensitive],
  });
  if (t.status !== 'done') return t;
  const before = await pool.query<{ sensitive_reasons: string[] }>(
    'SELECT sensitive_reasons FROM issue_workflow WHERE repository_id = $1 AND number = $2',
    [repo.id, number],
  );
  await pool.query(
    `UPDATE issue_workflow SET sensitive = false, sensitive_sources = '{}', sensitive_reasons = '{}', updated_at = now()
     WHERE repository_id = $1 AND number = $2`,
    [repo.id, number],
  );
  await recordAudit(pool, {
    actor: 'operator',
    action: 'workflow.sensitive.cleared',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${number}`,
    details: { previousReasons: before.rows[0]?.sensitive_reasons ?? [] },
  });
  return t;
}
