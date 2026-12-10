// Gate 2 (plan 005, RQ-5, RQ-6): the operator approves a plan by merging its pull request; closing
// it without merge discards the plan. Detected here, only by reading the PR the Factory itself
// opened (number, head branch and base recorded in `plans`); a label on the issue never counts.
//
// A merge is taken as approval only when:
//   - the PR still goes from the plan branch to the branch it was opened against;
//   - it changes nothing but the plan file (nobody slipped code into the plan branch);
//   - it was merged by FACTORY_OWNER (single operator). A merge by anyone else waits for the
//     operator to confirm it (`issues plan-approve`).
// Otherwise the plan is marked needs_human, with the reason, and the gate stops looking at it.
// Merged -> plan_approved, recording the merge commit and the plan file as merged (the operator
// may have edited it in the PR). Closed -> ready. The issue comments are built by comment.ts.

import { recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient, PullRequest } from '../github/client.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { buildPlanApprovedComment, buildPlanClosedComment } from './comment.ts';
import { announcePlanReview, type PlanRow } from './plan-publish.ts';
import { type TransitionResult, transition, WorkflowError, workflowState } from './transition.ts';

export type NeedsHumanReason = 'merged_by_other' | 'unexpected_files' | 'pr_mismatch' | 'plan_file_missing' | 'gate_failures';

export type GateOutcome =
  | { number: number; pr: number; result: 'open' | 'approved' | 'closed' | 'announced' }
  | { number: number; pr: number; result: 'pending' | 'error'; reason: string }
  | { number: number; pr: number; result: 'needs_human'; reason: NeedsHumanReason };

/** Failures (errors or cancelled transitions) in a row before the gate stops retrying a plan. */
export const MAX_GATE_FAILURES = 5;

const SHA = /^[0-9a-f]{40}$/;

export interface GateOptions {
  /** FACTORY_OWNER: the only login whose merge approves a plan. Undefined = no merge approves by itself. */
  owner: string | undefined;
  /** Read every open plan PR, not only those the poll saw closed. */
  all?: boolean;
}

/**
 * Checks the open plan PRs of a repository. A PR is read only when the poll saw it closed (or never
 * saw it), or when the issue still waits for the plan_review transition. Plans waiting for the
 * operator (needs_human) are skipped.
 */
export async function checkPlanReviews(pool: Pool, client: GitHubClient, repo: RepositoryRow, opts: GateOptions): Promise<GateOutcome[]> {
  const plans = (
    await pool.query<PlanRow & { pr_state: string | null; issue_state: string | null }>(
      `SELECT p.*, gi.state AS pr_state, w.state AS issue_state
         FROM plans p
         LEFT JOIN github_issues gi ON gi.repository_id = p.repository_id AND gi.number = p.pr_number
         LEFT JOIN issue_workflow w ON w.repository_id = p.repository_id AND w.number = p.number
        WHERE p.repository_id = $1 AND p.state = 'open' AND NOT p.needs_human
        ORDER BY p.id`,
      [repo.id],
    )
  ).rows;
  const out: GateOutcome[] = [];
  for (const plan of plans) {
    const o = await guarded(pool, repo, plan, async () => {
      const pr = plan.pr_number as number;
      if (plan.issue_state === 'planning') {
        // The publish stopped after opening the PR: finish it.
        const t = await announcePlanReview(pool, client, repo, plan.number, pr);
        if (t.status !== 'done') return pending(plan, t);
        // Gate 2 is checked in the same run only if the poll already saw the PR closed.
        if (!opts.all && plan.pr_state !== 'closed') return { number: plan.number, pr, result: 'announced' as const };
      }
      if (!opts.all && plan.pr_state === 'open') return { number: plan.number, pr, result: 'open' as const };
      return checkOne(pool, client, repo, plan, { owner: opts.owner, confirmedByOperator: false });
    });
    out.push(o);
  }
  return out;
}

/**
 * `issues plan-approve owner/name#N`: the operator runs gate 2 for one plan again, after looking at
 * why it waits. It accepts a merge by someone other than FACTORY_OWNER (the operator vouches for
 * it) and retries after failures; every other check still applies.
 */
export async function confirmPlanGate(pool: Pool, client: GitHubClient, repo: RepositoryRow, number: number): Promise<GateOutcome> {
  const plan = (
    await pool.query<PlanRow>(`SELECT * FROM plans WHERE repository_id = $1 AND number = $2 AND state = 'open'`, [repo.id, number])
  ).rows[0];
  if (!plan) throw new WorkflowError(`#${number} has no plan pull request open`);
  await pool.query('UPDATE plans SET needs_human = false, needs_human_reason = NULL, gate_failures = 0, updated_at = now() WHERE id = $1', [
    plan.id,
  ]);
  await recordAudit(pool, {
    actor: 'operator',
    action: 'workflow.plan.gate_confirmed',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${number}`,
    details: { planId: plan.id, pr: plan.pr_number, previousReason: plan.needs_human_reason },
  });
  return guarded(pool, repo, plan, async () => {
    if ((await workflowState(pool, repo.id, number)) === 'planning') {
      const t = await announcePlanReview(pool, client, repo, number, plan.pr_number as number);
      if (t.status !== 'done') return pending(plan, t);
    }
    return checkOne(pool, client, repo, plan, { owner: undefined, confirmedByOperator: true });
  });
}

/** Runs one check; errors and cancelled transitions count as failures, and enough of them stop the retries. */
async function guarded(pool: Pool, repo: RepositoryRow, plan: PlanRow, fn: () => Promise<GateOutcome>): Promise<GateOutcome> {
  const pr = plan.pr_number as number;
  let o: GateOutcome;
  try {
    o = await fn();
  } catch (err) {
    o = { number: plan.number, pr, result: 'error', reason: mask((err as Error).message).slice(0, 300) };
  }
  if (o.result !== 'error' && o.result !== 'pending') {
    if (o.result !== 'needs_human') await pool.query('UPDATE plans SET gate_failures = 0 WHERE id = $1 AND gate_failures > 0', [plan.id]);
    return o;
  }
  const failures = (
    await pool.query<{ gate_failures: number }>(
      'UPDATE plans SET gate_failures = gate_failures + 1 WHERE id = $1 RETURNING gate_failures',
      [plan.id],
    )
  ).rows[0]?.gate_failures;
  await recordAudit(pool, {
    actor: 'system',
    action: 'workflow.plan.gate_failed',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${plan.number}`,
    details: { planId: plan.id, pr, result: o.result, reason: o.reason, failures },
  }).catch(() => {});
  if ((failures ?? 0) >= MAX_GATE_FAILURES) return needsHuman(pool, repo, plan, 'gate_failures', { lastReason: o.reason });
  return o;
}

function pending(plan: PlanRow, t: TransitionResult): GateOutcome {
  return { number: plan.number, pr: plan.pr_number as number, result: 'pending', reason: t.status === 'cancelled' ? t.reason : 'not done' };
}

async function needsHuman(
  pool: Pool,
  repo: RepositoryRow,
  plan: PlanRow,
  reason: NeedsHumanReason,
  details: Record<string, unknown> = {},
): Promise<GateOutcome> {
  await pool.query('UPDATE plans SET needs_human = true, needs_human_reason = $2, updated_at = now() WHERE id = $1', [plan.id, reason]);
  await recordAudit(pool, {
    actor: 'system',
    action: 'workflow.plan.needs_human',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${plan.number}`,
    details: { planId: plan.id, pr: plan.pr_number, reason, ...details },
  });
  return { number: plan.number, pr: plan.pr_number as number, result: 'needs_human', reason };
}

async function checkOne(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  plan: PlanRow,
  who: { owner: string | undefined; confirmedByOperator: boolean },
): Promise<GateOutcome> {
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
    return needsHuman(pool, repo, plan, 'pr_mismatch', { head: pr.head.ref, base: pr.base.ref });
  }

  const state = await workflowState(pool, repo.id, plan.number);
  if (pr.merged) {
    const merge = pr.merge_commit_sha;
    if (!merge || !SHA.test(merge)) throw new Error('merged pull request without a merge commit');
    // Nothing but the plan file: code pushed to the plan branch is never approved as a plan.
    const files = await client.listPullRequestFiles(repo.installation_id, repo.owner, repo.name, prNumber);
    const onlyPlan = files.length === 1 && files[0]?.filename === plan.path && ['added', 'modified'].includes(files[0]?.status ?? '');
    if (!onlyPlan) {
      return needsHuman(pool, repo, plan, 'unexpected_files', {
        files: files.slice(0, 20).map((f) => ({ name: f.filename.slice(0, 200), status: f.status })),
        total: files.length,
      });
    }
    // Single operator: only FACTORY_OWNER's merge approves by itself.
    const mergedBy = pr.merged_by?.login ?? null;
    const byOwner = !!who.owner && !!mergedBy && mergedBy.toLowerCase() === who.owner.toLowerCase();
    if (!byOwner && !who.confirmedByOperator) return needsHuman(pool, repo, plan, 'merged_by_other', { mergedBy });
    // The plan as approved: the file at the merge commit.
    const file = await client.getFileContents(repo.installation_id, repo.owner, repo.name, plan.path, merge);
    if (!file) return needsHuman(pool, repo, plan, 'plan_file_missing', { merge });
    if (state === 'plan_review') {
      const t = await transition(pool, client, {
        repo,
        number: plan.number,
        from: 'plan_review',
        to: 'plan_approved',
        actor: who.confirmedByOperator ? 'operator' : 'system',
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
      [plan.id, merge, file.sha, mergedBy],
    );
    await audit('workflow.plan.approved', {
      merge,
      blob: file.sha,
      editedInPr: file.sha !== plan.blob_sha,
      mergedBy,
      confirmedByOperator: who.confirmedByOperator,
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
