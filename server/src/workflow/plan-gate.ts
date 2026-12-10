// Gate 2 (plan 005, RQ-5, RQ-6): the human approves a plan by merging its pull request; closing it
// without merge discards the plan. Detected here, only by reading the PR the Factory itself opened
// (number, head branch and base recorded in `plans`); a label on the issue never counts.
// Merged -> plan_approved, recording the merge commit and the plan file as approved (a human may
// have edited it in the PR). Closed -> ready. The issue comments are built by comment.ts.

import { recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient, PullRequest } from '../github/client.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { buildPlanApprovedComment, buildPlanClosedComment } from './comment.ts';
import { announcePlanReview, type PlanRow } from './plan-publish.ts';
import { type TransitionResult, transition, workflowState } from './transition.ts';

export type GateOutcome =
  | { number: number; pr: number; result: 'open' | 'approved' | 'closed' | 'announced' }
  | { number: number; pr: number; result: 'pending' | 'mismatch' | 'error'; reason: string };

const SHA = /^[0-9a-f]{40}$/;

/**
 * Checks the open plan PRs of a repository. A PR is read only when the poll saw it closed (or never
 * saw it), or when the issue still waits for the plan_review transition; `all` reads every one.
 */
export async function checkPlanReviews(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  opts: { all?: boolean } = {},
): Promise<GateOutcome[]> {
  const plans = (
    await pool.query<PlanRow & { pr_state: string | null; issue_state: string | null }>(
      `SELECT p.*, gi.state AS pr_state, w.state AS issue_state
         FROM plans p
         LEFT JOIN github_issues gi ON gi.repository_id = p.repository_id AND gi.number = p.pr_number
         LEFT JOIN issue_workflow w ON w.repository_id = p.repository_id AND w.number = p.number
        WHERE p.repository_id = $1 AND p.state = 'open'
        ORDER BY p.id`,
      [repo.id],
    )
  ).rows;
  const out: GateOutcome[] = [];
  for (const plan of plans) {
    const pr = plan.pr_number as number;
    try {
      if (plan.issue_state === 'planning') {
        // The publish stopped after opening the PR: finish it.
        const t = await announcePlanReview(pool, client, repo, plan.number, pr);
        out.push(t.status === 'done' ? { number: plan.number, pr, result: 'announced' } : pending(plan, t));
        if (t.status !== 'done') continue;
      }
      if (!opts.all && plan.pr_state === 'open') {
        out.push({ number: plan.number, pr, result: 'open' });
        continue;
      }
      out.push(await checkOne(pool, client, repo, plan));
    } catch (err) {
      const reason = mask((err as Error).message).slice(0, 300);
      await recordAudit(pool, {
        actor: 'system',
        action: 'workflow.plan.gate_failed',
        repo: `${repo.owner}/${repo.name}`,
        subject: `#${plan.number}`,
        details: { planId: plan.id, pr, error: reason },
      }).catch(() => {});
      out.push({ number: plan.number, pr, result: 'error', reason });
    }
  }
  return out;
}

function pending(plan: PlanRow, t: TransitionResult): GateOutcome {
  return { number: plan.number, pr: plan.pr_number as number, result: 'pending', reason: t.status === 'cancelled' ? t.reason : 'not done' };
}

async function checkOne(pool: Pool, client: GitHubClient, repo: RepositoryRow, plan: PlanRow): Promise<GateOutcome> {
  const prNumber = plan.pr_number as number;
  const full = `${repo.owner}/${repo.name}`;
  const audit = (action: string, details: Record<string, unknown>) =>
    recordAudit(pool, {
      actor: 'system',
      action,
      repo: full,
      subject: `#${plan.number}`,
      details: { planId: plan.id, pr: prNumber, ...details },
    });

  const pr: PullRequest = await client.getPullRequest(repo.installation_id, repo.owner, repo.name, prNumber);
  if (pr.state === 'open') return { number: plan.number, pr: prNumber, result: 'open' };

  // Only the PR the Factory opened, from the plan branch to the branch it was opened against.
  if (pr.number !== prNumber || pr.head.ref !== plan.branch || pr.base.ref !== plan.base_branch) {
    await pool.query('UPDATE plans SET needs_human = true, updated_at = now() WHERE id = $1', [plan.id]);
    await audit('workflow.plan.mismatch', { head: pr.head.ref, base: pr.base.ref });
    return { number: plan.number, pr: prNumber, result: 'mismatch', reason: 'the pull request is not the plan the Factory opened' };
  }

  const state = await workflowState(pool, repo.id, plan.number);
  if (pr.merged) {
    const merge = pr.merge_commit_sha;
    if (!merge || !SHA.test(merge)) throw new Error('merged pull request without a merge commit');
    // The plan as approved: the file at the merge commit (null if the merge removed it).
    const file = await client.getFileContents(repo.installation_id, repo.owner, repo.name, plan.path, merge);
    if (!file) {
      await pool.query('UPDATE plans SET needs_human = true, updated_at = now() WHERE id = $1', [plan.id]);
      await audit('workflow.plan.mismatch', { reason: 'plan_file_missing_at_merge', merge });
      return { number: plan.number, pr: prNumber, result: 'mismatch', reason: 'the merged pull request has no plan file' };
    }
    if (state === 'plan_review') {
      const t = await transition(pool, client, {
        repo,
        number: plan.number,
        from: 'plan_review',
        to: 'plan_approved',
        actor: 'system',
        reason: `gate 2: plan pull request #${prNumber} merged`,
        comment: buildPlanApprovedComment(prNumber, merge),
      });
      if (t.status !== 'done') return pending(plan, t);
    } else if (state !== 'plan_approved') {
      await audit('workflow.plan.orphan', { state, merged: true });
    }
    await pool.query(
      `UPDATE plans SET state = 'approved', merge_commit_sha = $2, approved_blob_sha = $3, merged_by = $4, closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [plan.id, merge, file.sha, pr.merged_by?.login ?? null],
    );
    await audit('workflow.plan.approved', {
      merge,
      blob: file.sha,
      editedByHuman: file.sha !== plan.blob_sha,
      mergedBy: pr.merged_by?.login ?? null,
    });
    return { number: plan.number, pr: prNumber, result: 'approved' };
  }

  if (state === 'plan_review') {
    const t = await transition(pool, client, {
      repo,
      number: plan.number,
      from: 'plan_review',
      to: 'ready',
      actor: 'system',
      reason: `plan pull request #${prNumber} closed without merge`,
      comment: buildPlanClosedComment(prNumber),
    });
    if (t.status !== 'done') return pending(plan, t);
  } else if (state !== 'ready') {
    await audit('workflow.plan.orphan', { state, merged: false });
  }
  await pool.query(`UPDATE plans SET state = 'closed', closed_at = now(), updated_at = now() WHERE id = $1`, [plan.id]);
  await audit('workflow.plan.closed', {});
  return { number: plan.number, pr: prNumber, result: 'closed' };
}
