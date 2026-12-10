// The ONLY module that writes plans to GitHub (plan 005, RQ-2, RQ-3, RQ-7, D-2): a branch
// factory/plan-<N>-<slug> created from the default branch, the file docs/plans/<N>-<slug>.md on
// it, and a pull request back to the default branch. Nothing here merges, deletes a branch or
// writes anywhere else; the client validates branch and path again before each request, and the
// guardrail test fails if another file calls these operations.
//
// Writes are refused unless the default branch requires a pull request (ruleset), so the plan
// can only reach it through a human merge (gate 2).

import { recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import { type GitHubClient, GitHubError, MAX_PLAN_BYTES } from '../github/client.ts';
import { checkProtection, type RepositoryRow } from '../github/repos.ts';
import { buildPlanOpenedComment, buildPlanPullRequest, buildPlanRevisedComment } from './comment.ts';
import { assertWritable, type TransitionResult, transition, WorkflowError, workflowState } from './transition.ts';

export type PlanState = 'drafting' | 'waiting_operator' | 'open' | 'approved' | 'closed' | 'superseded';

export interface PlanRow {
  id: number;
  repository_id: number;
  number: number;
  version: number;
  state: PlanState;
  branch: string;
  path: string;
  pr_number: number | null;
  pr_url: string | null;
  base_branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  blob_sha: string | null;
  rounds: number;
  needs_human: boolean;
  needs_human_reason: string | null;
  gate_failures: number;
  lease_until: Date | null;
  lease_token: string | null;
  question_rounds: number;
  merge_commit_sha: string | null;
  approved_blob_sha: string | null;
  merged_by: string | null;
  pr_checked_at: Date | null;
  last_review_id: string | null;
  seen_head_sha: string | null;
  revision_review_id: string | null;
  revision_requested_at: Date | null;
  revision_failures: number;
}

/** Slug of the branch and file: 3 to 40 of [a-z0-9-], from the issue title (ASCII only). */
export function planSlug(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return s.length >= 3 ? s : 'plan';
}

/**
 * Branch and file of a plan version. Later versions get their own branch (-v2, -v3...): the
 * Factory never deletes branches, so the branch of a closed plan PR may still exist. The file
 * keeps its name: an unmerged plan never reached the default branch.
 */
export function planNames(number: number, title: string, version = 1): { branch: string; path: string } {
  if (!Number.isSafeInteger(number) || number < 1) throw new WorkflowError('invalid issue number');
  if (!Number.isSafeInteger(version) || version < 1) throw new WorkflowError('invalid plan version');
  const slug = planSlug(title);
  const suffix = version > 1 ? `-v${version}` : '';
  const branchSlug = `${slug.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`;
  return { branch: `factory/plan-${number}-${branchSlug}`, path: `docs/plans/${number}-${slug}.md` };
}

export async function livePlan(pool: Pick<Pool, 'query'>, repositoryId: number, number: number): Promise<PlanRow | undefined> {
  const r = await pool.query<PlanRow>(
    `SELECT * FROM plans WHERE repository_id = $1 AND number = $2 AND state IN ('drafting', 'waiting_operator', 'open')`,
    [repositoryId, number],
  );
  return r.rows[0];
}

/** RQ-3: plans only where the default branch requires a pull request. Recorded when refused. */
export async function assertPlanWritable(pool: Pool, client: GitHubClient, repo: RepositoryRow, number: number): Promise<void> {
  const full = await assertWritable(pool, repo, number);
  const protection = await checkProtection(client, repo.installation_id, repo.owner, repo.name, repo.default_branch);
  if (protection !== repo.default_branch_protection) {
    await pool.query('UPDATE repositories SET default_branch_protection = $2 WHERE id = $1', [repo.id, protection]);
  }
  if (protection !== 'pull_request') {
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.blocked',
      repo: full,
      subject: `#${number}`,
      details: { reason: 'default_branch_without_pull_request_rule', protection },
    });
    throw new WorkflowError(`${full}: the default branch has no ruleset requiring a pull request; the Factory does not write plans there`);
  }
}

/**
 * Reserves a plan for a ready issue: a new plan row in drafting (with the branch and path fixed
 * here, from the issue number and title), held by a lease while the plan task runs. The issue stays
 * in ready, and nothing is written on GitHub, until the run produced a plan or a question
 * (enterPlanning). Refused without a pull request rule on the default branch (RQ-3).
 */
export async function reservePlan(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  opts: { leaseMinutes?: number } = {},
): Promise<PlanRow> {
  const from = await workflowState(pool, repo.id, number);
  if (from !== 'ready') throw new WorkflowError(`a plan starts only from ready (the issue is ${from})`);
  await assertPlanWritable(pool, client, repo, number);
  const existing = await livePlan(pool, repo.id, number);
  if (existing) throw new WorkflowError(`#${number} already has a plan in progress`);

  const issue = await pool.query<{ title: string }>('SELECT title FROM github_issues WHERE repository_id = $1 AND number = $2', [
    repo.id,
    number,
  ]);
  if (!issue.rows[0]) throw new WorkflowError(`#${number} is not known yet (run the poll first)`);
  const version =
    ((
      await pool.query<{ v: number }>('SELECT coalesce(max(version), 0)::int AS v FROM plans WHERE repository_id = $1 AND number = $2', [
        repo.id,
        number,
      ])
    ).rows[0]?.v ?? 0) + 1;
  const { branch, path } = planNames(number, issue.rows[0].title, version);

  // Earlier versions keep their rows (history); the unique indexes refuse a second live plan, so
  // two runs reserving the same issue at once cannot both go on.
  try {
    return (
      await pool.query<PlanRow>(
        `INSERT INTO plans (repository_id, number, version, branch, path, base_branch, lease_until, lease_token)
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int > 0 THEN now() + make_interval(mins => $7::int) END,
                 CASE WHEN $7::int > 0 THEN gen_random_uuid() END)
         RETURNING *`,
        [repo.id, number, version, branch, path, repo.default_branch, opts.leaseMinutes ?? 0],
      )
    ).rows[0] as PlanRow;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new WorkflowError(`#${number} already has a plan in progress`);
    throw e;
  }
}

/** Closes a plan row that never reached a pull request (nothing on GitHub to undo). */
export async function closePlanRow(pool: Pick<Pool, 'query'>, planId: number): Promise<void> {
  await pool.query(
    `UPDATE plans SET state = 'closed', closed_at = now(), lease_until = NULL, lease_token = NULL, updated_at = now()
      WHERE id = $1 AND state IN ('drafting', 'waiting_operator')`,
    [planId],
  );
  await cancelQuestions(pool, planId);
}

/** Questions of a closed plan no longer wait for an answer. */
async function cancelQuestions(pool: Pick<Pool, 'query'>, planId: number): Promise<void> {
  await pool.query(`UPDATE operator_questions SET state = 'cancelled' WHERE plan_id = $1 AND state = 'pending'`, [planId]);
}

/**
 * ready -> planning for a reserved plan. If the transition is cancelled or fails, the row is
 * closed, so a new start is never blocked by a plan that never began.
 */
export async function enterPlanning(pool: Pool, client: GitHubClient, repo: RepositoryRow, plan: PlanRow): Promise<TransitionResult> {
  const number = plan.number;
  let t: TransitionResult;
  try {
    t = await transition(pool, client, { repo, number, from: 'ready', to: 'planning', actor: 'system', reason: 'plan started' });
  } catch (e) {
    await closePlanRow(pool, plan.id);
    throw e;
  }
  if (t.status !== 'done') {
    await closePlanRow(pool, plan.id);
    throw new WorkflowError(`#${number}: the plan was not started (${t.reason})`);
  }
  await recordAudit(pool, {
    actor: 'system',
    action: 'workflow.plan.started',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${number}`,
    details: { planId: plan.id, version: plan.version, branch: plan.branch, path: plan.path },
  });
  return t;
}

/** Starts a plan at once: reservePlan + enterPlanning (ready -> planning). */
export async function startPlan(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
): Promise<{ plan: PlanRow; transition: TransitionResult }> {
  const plan = await reservePlan(pool, client, repo, number);
  const t = await enterPlanning(pool, client, repo, plan);
  return { plan, transition: t };
}

/** Gives up a plan that has no pull request yet: planning -> ready, plan closed. */
export async function abandonPlan(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  reason: string,
): Promise<TransitionResult> {
  const first = await livePlan(pool, repo.id, number);
  if (!first || first.state === 'open') throw new WorkflowError(`#${number} has no plan in progress without a pull request`);
  // Under the plan lock: a publish running at the same time either finished (PR open, refused
  // here) or has not started.
  return withPlanLock(pool, first.id, async () => {
    const plan = await livePlan(pool, repo.id, number);
    if (!plan || plan.id !== first.id || plan.state === 'open') {
      throw new WorkflowError(`#${number} has no plan in progress without a pull request`);
    }
    const t = await transition(pool, client, {
      repo,
      number,
      from: 'planning',
      to: 'ready',
      actor: 'system',
      reason: `plan abandoned: ${reason}`,
    });
    if (t.status === 'done') {
      await pool.query(`UPDATE plans SET state = 'closed', closed_at = now(), updated_at = now() WHERE id = $1`, [plan.id]);
      await cancelQuestions(pool, plan.id);
    }
    return t;
  });
}

/** Same lock for every write of one plan; a single-bigint key, apart from the issue locks (two ints). */
async function withPlanLock<T>(pool: Pool, planId: number, fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query(`SELECT pg_advisory_lock(hashtextextended('factory:plan:' || $1::text, 0))`, [planId]);
    return await fn();
  } finally {
    await c.query(`SELECT pg_advisory_unlock(hashtextextended('factory:plan:' || $1::text, 0))`, [planId]).catch(() => {});
    c.release();
  }
}

/** Head commit of a branch, or null when it does not exist. */
async function branchHead(client: GitHubClient, repo: RepositoryRow, branch: string): Promise<string | null> {
  try {
    return (await client.getBranch(repo.installation_id, repo.owner, repo.name, branch)).commit?.sha ?? null;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

export type PublishResult =
  | { status: 'published'; prNumber: number; prUrl: string; transition: TransitionResult }
  | { status: 'cancelled'; reason: string };

/**
 * Publishes a plan document: branch, file, pull request, then planning -> plan_review with a
 * Factory-built comment. The document must already be built by the Factory (D-3); this function
 * only commits it. Safe to call again after a failure: each step checks what is already there
 * and refuses anything it did not write itself.
 */
export async function publishPlan(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  document: string,
  opts: { runId?: string } = {},
): Promise<PublishResult> {
  if (document.trim() === '' || Buffer.byteLength(document) > MAX_PLAN_BYTES)
    throw new WorkflowError('the plan document is empty or too large');
  await assertPlanWritable(pool, client, repo, number);
  const first = await livePlan(pool, repo.id, number);
  if (!first) throw new WorkflowError(`#${number} has no plan in progress`);
  const full = `${repo.owner}/${repo.name}`;
  const audit = (action: string, details: Record<string, unknown>) =>
    recordAudit(pool, { actor: 'system', action, repo: full, subject: `#${number}`, runId: opts.runId ?? null, details });

  const opened = await withPlanLock(pool, first.id, async () => {
    const plan = await livePlan(pool, repo.id, number);
    if (!plan || plan.id !== first.id) return { status: 'cancelled' as const, reason: 'the plan changed' };
    if (plan.state === 'open') return { status: 'cancelled' as const, reason: 'the plan pull request is already open' };
    const state = await workflowState(pool, repo.id, number);
    if (state !== 'planning') return { status: 'cancelled' as const, reason: `the issue is ${state}` };
    const issue = await pool.query<{ title: string }>('SELECT title FROM github_issues WHERE repository_id = $1 AND number = $2', [
      repo.id,
      number,
    ]);
    const base = plan.base_branch ?? repo.default_branch;
    if (base !== repo.default_branch) return { status: 'cancelled' as const, reason: 'the default branch changed' };

    try {
      // 1. Branch: created once, from the head of the default branch when the plan is first published.
      let baseSha = plan.base_sha;
      if (!baseSha) {
        const sha = (await client.getBranch(repo.installation_id, repo.owner, repo.name, base)).commit?.sha;
        if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new WorkflowError('could not read the head of the default branch');
        await pool.query('UPDATE plans SET base_sha = $2, updated_at = now() WHERE id = $1', [plan.id, sha]);
        baseSha = sha;
      }
      const expected = plan.head_sha ?? baseSha;
      const current = await branchHead(client, repo, plan.branch);
      if (current === null && plan.head_sha === null) {
        await client.createBranchRef(repo.installation_id, repo.owner, repo.name, plan.branch, baseSha);
        await audit('github.write.branch_created', { planId: plan.id, branch: plan.branch, sha: baseSha });
      } else if (current !== expected) {
        // A branch the Factory did not leave exactly like this (someone else's, moved or deleted) is never written.
        await audit('workflow.plan.blocked', {
          planId: plan.id,
          reason: current === null ? 'branch_deleted' : 'branch_not_ours',
          branch: plan.branch,
        });
        throw new WorkflowError(`branch ${plan.branch} exists or changed outside the Factory; the plan is not written`);
      }

      // 2. File: one commit on the plan branch. Updating needs the blob the Factory wrote last.
      const message = `docs: plan for #${number}`;
      const put = await client.putFileContents(repo.installation_id, repo.owner, repo.name, {
        path: plan.path,
        branch: plan.branch,
        content: document,
        message,
        ...(plan.blob_sha ? { sha: plan.blob_sha } : {}),
      });
      await pool.query(
        'UPDATE plans SET head_sha = $2, blob_sha = $3, last_run_id = coalesce($4, last_run_id), updated_at = now() WHERE id = $1',
        [plan.id, put.commitSha, put.blobSha, opts.runId ?? null],
      );
      await audit('github.write.file_committed', {
        planId: plan.id,
        path: plan.path,
        commit: put.commitSha,
        bytes: Buffer.byteLength(document),
      });

      // 3. Pull request, with a title and body built here.
      const pr = buildPlanPullRequest(number, issue.rows[0]?.title ?? '');
      const created = await client.createPullRequest(repo.installation_id, repo.owner, repo.name, {
        head: plan.branch,
        base,
        title: pr.title,
        body: pr.body,
      });
      await pool.query(`UPDATE plans SET state = 'open', pr_number = $2, pr_url = $3, updated_at = now() WHERE id = $1`, [
        plan.id,
        created.number,
        created.html_url,
      ]);
      await audit('github.write.pull_request_created', { planId: plan.id, pr: created.number, url: created.html_url });
      return { status: 'opened' as const, prNumber: created.number, prUrl: created.html_url };
    } catch (e) {
      await audit('workflow.plan.publish_failed', { planId: plan.id, error: mask((e as Error).message).slice(0, 500) }).catch(() => {});
      throw e;
    }
  });
  if (opened.status === 'cancelled') return opened;

  // 4. The issue: planning -> plan_review (the issue lock is taken by transition(), after the plan lock was released).
  const t = await announcePlanReview(pool, client, repo, number, opened.prNumber);
  return { status: 'published', prNumber: opened.prNumber, prUrl: opened.prUrl, transition: t };
}

/** planning -> plan_review with the comment pointing to the PR. Also used by gate 2 to finish an interrupted publish. */
export async function announcePlanReview(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  prNumber: number,
): Promise<TransitionResult> {
  return transition(pool, client, {
    repo,
    number,
    from: 'planning',
    to: 'plan_review',
    actor: 'system',
    reason: `plan pull request #${prNumber} opened`,
    comment: buildPlanOpenedComment(prNumber),
  });
}

/** Review rounds the Factory does on one plan pull request (RQ-19). */
export const MAX_REVIEW_ROUNDS = 3;

export type RevisionResult =
  | { status: 'revised'; prNumber: number; round: number; commit: string; transition: TransitionResult }
  | { status: 'cancelled'; reason: string; editedInPr?: boolean };

/**
 * A review round (RQ-18): commits the new version of the plan to the same branch and pull request,
 * then comments on the issue (same-state transition). Refused when the branch or the plan file
 * changed since the Factory's last commit (a human edit is never overwritten, R-5), when the
 * pull request is no longer open, or after the last round.
 */
export async function publishRevision(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  number: number,
  document: string,
  opts: { runId: string; reviewId: string },
): Promise<RevisionResult> {
  if (document.trim() === '' || Buffer.byteLength(document) > MAX_PLAN_BYTES)
    throw new WorkflowError('the plan document is empty or too large');
  await assertPlanWritable(pool, client, repo, number);
  const first = await livePlan(pool, repo.id, number);
  if (first?.state !== 'open') throw new WorkflowError(`#${number} has no plan pull request open`);
  const full = `${repo.owner}/${repo.name}`;
  const audit = (action: string, details: Record<string, unknown>) =>
    recordAudit(pool, { actor: 'system', action, repo: full, subject: `#${number}`, runId: opts.runId, details });

  const done = await withPlanLock(
    pool,
    first.id,
    async (): Promise<RevisionResult | { status: 'committed'; pr: number; round: number; commit: string }> => {
      const plan = await livePlan(pool, repo.id, number);
      if (!plan || plan.id !== first.id || plan.state !== 'open') return { status: 'cancelled', reason: 'the plan changed' };
      if (plan.needs_human) return { status: 'cancelled', reason: 'the plan waits for the operator' };
      if (plan.revision_review_id !== opts.reviewId) return { status: 'cancelled', reason: 'no round requested by this review' };
      if (plan.rounds >= MAX_REVIEW_ROUNDS) return { status: 'cancelled', reason: 'no review rounds left' };
      const state = await workflowState(pool, repo.id, number);
      if (state !== 'plan_review') return { status: 'cancelled', reason: `the issue is ${state}` };
      const prNumber = plan.pr_number as number;
      if (!plan.head_sha || !plan.blob_sha) return { status: 'cancelled', reason: 'the plan was never committed' };

      const pr = await client.getPullRequest(repo.installation_id, repo.owner, repo.name, prNumber);
      if (pr.state !== 'open') return { status: 'cancelled', reason: 'the plan pull request is not open' };
      if (pr.head.ref !== plan.branch || pr.base.ref !== plan.base_branch)
        return { status: 'cancelled', reason: 'the pull request changed' };
      // Only over the Factory's own last commit and blob: anything else is a human edit.
      const head = await branchHead(client, repo, plan.branch);
      const file =
        head === plan.head_sha ? await client.getFileContents(repo.installation_id, repo.owner, repo.name, plan.path, plan.branch) : null;
      if (head !== plan.head_sha || file?.sha !== plan.blob_sha) {
        await audit('workflow.plan.revision_blocked', { planId: plan.id, pr: prNumber, reason: 'edited_in_pr', head });
        return { status: 'cancelled', reason: 'the plan branch changed outside the Factory', editedInPr: true };
      }

      const round = plan.rounds + 1;
      try {
        const put = await client.putFileContents(repo.installation_id, repo.owner, repo.name, {
          path: plan.path,
          branch: plan.branch,
          content: document,
          message: `docs: plan for #${number}, review round ${round}`,
          sha: plan.blob_sha,
        });
        await pool.query(
          `UPDATE plans SET head_sha = $2, blob_sha = $3, seen_head_sha = $2, last_run_id = $4, rounds = $5,
           last_review_id = GREATEST(coalesce(last_review_id, 0), $6::bigint), revision_review_id = NULL,
           revision_requested_at = NULL, revision_failures = 0, updated_at = now()
         WHERE id = $1`,
          [plan.id, put.commitSha, put.blobSha, opts.runId, round, opts.reviewId],
        );
        await audit('github.write.file_committed', {
          planId: plan.id,
          path: plan.path,
          commit: put.commitSha,
          bytes: Buffer.byteLength(document),
          round,
          review: opts.reviewId,
        });
        return { status: 'committed', pr: prNumber, round, commit: put.commitSha };
      } catch (e) {
        if (e instanceof GitHubError && e.status === 409) {
          await audit('workflow.plan.revision_blocked', { planId: plan.id, pr: prNumber, reason: 'edited_in_pr', status: 409 });
          return { status: 'cancelled', reason: 'the plan file changed outside the Factory', editedInPr: true };
        }
        await audit('workflow.plan.publish_failed', { planId: plan.id, round, error: mask((e as Error).message).slice(0, 500) }).catch(
          () => {},
        );
        throw e;
      }
    },
  );
  if (done.status !== 'committed') return done;

  // The issue keeps plan_review; the comment says a new version is in the pull request.
  const t = await transition(pool, client, {
    repo,
    number,
    from: 'plan_review',
    to: 'plan_review',
    actor: 'system',
    reason: `plan pull request #${done.pr} revised, review round ${done.round}`,
    comment: buildPlanRevisedComment(done.pr, done.round, MAX_REVIEW_ROUNDS),
  });
  return { status: 'revised', prNumber: done.pr, round: done.round, commit: done.commit, transition: t };
}
