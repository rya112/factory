// The plan of one ready issue (plan 005, RQ-8 to RQ-15, D-3 to D-7).
//
//   1. reserve: a plan row in drafting with a lease (the issue stays in ready; nothing on GitHub);
//      or resume a plan in drafting after the operator answered its questions;
//   2. read the issue and its recent comments on GitHub now, the triage result, the earlier
//      questions and answers, and the repository's plan language;
//   3. run the `plan` task (or `plan_large`, for effort L or sensitive issues) in the read-only
//      checkout, under the checkout lock across processes;
//   4. by the result:
//      - a plan: build and sanitize the document (plan-document.ts), ready -> planning, then
//        publish (branch, file, PR; plan-publish.ts), planning -> plan_review;
//      - questions (ask_operator): record them, ready -> planning, comment on the issue, wait;
//      - anything else (refused run, model error, invalid output, blocked document, cannot_plan):
//        nothing is published, the failure is counted (3 = manual only) and the issue stays in ready.
// The checkout is released before anything is written on GitHub.
//
// Review rounds (PR 3, RQ-18): a plan in plan_review whose pull request got "changes requested"
// (gate 2 records the review) runs the task again with the current plan, the review and its line
// comments as data, without questions; the new version is committed to the same pull request
// (plan-publish.ts). A round that cannot be done leaves the plan to a human (needs_human).

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Actor, recordAudit } from '../agent/audit.ts';
import { TASKS, type TaskData } from '../agent/catalog/index.ts';
import type { OperatorQuestion } from '../agent/engine/engine.ts';
import type { RunOutcome } from '../agent/gateway.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import { CheckoutError, type CheckoutOptions, withCheckout } from '../github/checkout.ts';
import type { GitHubClient, Issue, IssueComment } from '../github/client.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { labelNames, upsertIssue } from '../github/sync.ts';
import { buildPlanDocument, PlanDocumentError, type PlanLanguage, type PlanOutput } from './plan-document.ts';
import { needsHuman } from './plan-gate.ts';
import {
  abandonPlan,
  assertPlanWritable,
  closePlanRow,
  enterPlanning,
  livePlan,
  MAX_REVIEW_ROUNDS,
  type PlanRow,
  publishPlan,
  publishRevision,
  reservePlan,
} from './plan-publish.ts';
import { askOperator, formatAnswers, MAX_QUESTION_ROUNDS, questionsOfPlan } from './questions.ts';
import { assertWritable, WorkflowError, workflowState } from './transition.ts';
import { formatComments, knownIssues, LIMITS } from './triage.ts';

export type PlanTaskId = 'plan' | 'plan_large';
export type PlanData = TaskData<'plan'>;

/** The gateway, as far as the plan needs it (tests pass a gateway with FakeEngine). */
export interface PlanGateway {
  run(input: {
    task: PlanTaskId;
    data: PlanData;
    repo?: string;
    subject?: string;
    workdir?: string;
    allowQuestions?: boolean;
  }): Promise<RunOutcome>;
}

export interface PlanDeps {
  pool: Pool;
  client: GitHubClient;
  gateway: PlanGateway;
  checkout: CheckoutOptions;
}

export type PlanTrigger = 'requested' | 'answered' | 'revision' | 'manual';

export interface PlanRequest {
  repo: RepositoryRow;
  number: number;
  trigger: PlanTrigger;
  actor: Actor;
}

export type PlanRunResult =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; runId: string | null; runStatus: string; error: string; costUsd: number }
  | { status: 'published'; runId: string; costUsd: number; prNumber: number; prUrl: string }
  | { status: 'asked'; runId: string; costUsd: number; questions: number[] }
  | { status: 'revised'; runId: string; costUsd: number; prNumber: number; round: number }
  | { status: 'cancelled'; runId: string; costUsd: number; reason: string };

/** A failing issue is retried automatically at most this many times. */
export const MAX_PLAN_FAILURES = 3;
/** Lease of one plan run: above the gateway's 20 minutes plus checkout and GitHub. */
export const PLAN_LEASE_MINUTES = 45;

/** D-4: the stronger model for large or sensitive issues. */
export function planTaskFor(effort: string | null, sensitive: boolean): PlanTaskId {
  return effort === 'L' || sensitive ? 'plan_large' : 'plan';
}

interface TriageRecord {
  issue_type: string | null;
  effort: string | null;
  severity: string | null;
  sensitive: boolean;
  sensitive_reasons: string[];
  areas: string[];
  triage_summary: string | null;
}

async function triageRecord(pool: Pool, repositoryId: number, number: number): Promise<TriageRecord | undefined> {
  return (
    await pool.query<TriageRecord>(
      `SELECT issue_type, effort, severity, sensitive, sensitive_reasons, areas, triage_summary
         FROM issue_workflow WHERE repository_id = $1 AND number = $2`,
      [repositoryId, number],
    )
  ).rows[0];
}

export async function planLanguage(pool: Pick<Pool, 'query'>, repositoryId: number): Promise<PlanLanguage> {
  const r = await pool.query<{ plan_language: PlanLanguage }>('SELECT plan_language FROM repository_settings WHERE repository_id = $1', [
    repositoryId,
  ]);
  return r.rows[0]?.plan_language ?? 'en';
}

export async function setPlanLanguage(pool: Pick<Pool, 'query'>, repositoryId: number, language: PlanLanguage): Promise<void> {
  await pool.query(
    `INSERT INTO repository_settings (repository_id, plan_language) VALUES ($1, $2)
     ON CONFLICT (repository_id) DO UPDATE SET plan_language = EXCLUDED.plan_language, updated_at = now()`,
    [repositoryId, language],
  );
}

/** Limits of the revision data (RQ-18): the current plan, the review and its line comments. */
export const REVISION_LIMITS = { plan: 60_000, review: 4000, comment: 1000, comments: 30 } as const;

/** Data of a review round; absent for a first draft. */
export interface RevisionData {
  currentPlan: string;
  review: string;
  round: number;
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... cut at ${max} characters]`;
}

export function planData(
  issue: Issue,
  comments: readonly IssueComment[],
  triage: TriageRecord | undefined,
  known: string,
  answers: string,
  language: PlanLanguage,
  code: string,
  revision?: RevisionData,
): PlanData {
  return {
    issue: JSON.stringify({
      number: issue.number,
      title: issue.title,
      author: issue.user ? { login: issue.user.login, type: issue.user.type, association: issue.author_association } : null,
      labels: labelNames(issue.labels),
      issueType: issue.type?.name ?? null,
      createdAt: issue.created_at,
    }),
    body: cut(issue.body ?? '', LIMITS.body) || '(empty)',
    comments: formatComments(comments),
    triage: triage
      ? JSON.stringify({
          type: triage.issue_type,
          effort: triage.effort,
          severity: triage.severity,
          sensitive: triage.sensitive,
          sensitiveReasons: triage.sensitive_reasons,
          areas: triage.areas,
          summary: triage.triage_summary,
        })
      : '(no triage recorded)',
    known_issues: known,
    operator_answers: answers,
    language: language === 'pt-BR' ? 'Brazilian Portuguese (pt-BR)' : 'English',
    code,
    current_plan: revision ? cut(revision.currentPlan, REVISION_LIMITS.plan) : '(none: this is the first version)',
    review: revision ? revision.review : '(none)',
    round: revision ? `${revision.round} of ${MAX_REVIEW_ROUNDS}` : '(none: first version)',
  };
}

// --- lease ---------------------------------------------------------------------------------------

async function takePlanLease(pool: Pool, planId: number): Promise<string | null> {
  const r = await pool.query<{ token: string }>(
    `UPDATE plans SET lease_until = now() + make_interval(mins => $2), lease_token = gen_random_uuid(), updated_at = now()
      WHERE id = $1 AND state IN ('drafting', 'open') AND (lease_until IS NULL OR lease_until < now())
      RETURNING lease_token AS token`,
    [planId, PLAN_LEASE_MINUTES],
  );
  return r.rows[0]?.token ?? null;
}

async function releasePlanLease(pool: Pool, planId: number, token: string): Promise<void> {
  await pool.query('UPDATE plans SET lease_until = NULL, lease_token = NULL WHERE id = $1 AND lease_token = $2', [planId, token]);
}

async function countAttempt(pool: Pool, repo: RepositoryRow, number: number, failed: boolean): Promise<void> {
  await pool.query(
    `UPDATE issue_workflow SET last_plan_attempt_at = now(),
       plan_failures = CASE WHEN $3 THEN plan_failures + 1 ELSE plan_failures END, updated_at = now()
     WHERE repository_id = $1 AND number = $2`,
    [repo.id, number, failed],
  );
}

// --- the run -------------------------------------------------------------------------------------

interface Prepared {
  task: PlanTaskId;
  known: Set<number>;
  language: PlanLanguage;
  build: (code: string) => PlanData;
}

async function prepare(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  issue: Issue,
  plan: PlanRow | undefined,
  revision?: RevisionData,
): Promise<Prepared> {
  const comments = await client.listIssueComments(repo.installation_id, repo.owner, repo.name, issue.number);
  const triage = await triageRecord(pool, repo.id, issue.number);
  const known = await knownIssues(pool, repo.id, issue.number);
  const answers = plan ? formatAnswers(await questionsOfPlan(pool, plan.id)) : '(none)';
  const language = await planLanguage(pool, repo.id);
  return {
    task: planTaskFor(triage?.effort ?? null, triage?.sensitive === true),
    known: known.numbers,
    language,
    build: (code) => planData(issue, comments, triage, known.text, answers, language, code, revision),
  };
}

/** Runs the task in the checkout (released before returning); without one, in an empty directory. */
async function runTask(deps: PlanDeps, repo: RepositoryRow, number: number, p: Prepared, allowQuestions: boolean): Promise<RunOutcome> {
  const full = `${repo.owner}/${repo.name}`;
  const run = (workdir: string, code: string) =>
    deps.gateway.run({ task: p.task, data: p.build(code), repo: full, subject: `#${number}`, workdir, allowQuestions });
  const runWithoutCode = async (reason: string) => {
    const empty = await mkdtemp(join(tmpdir(), 'factory-plan-'));
    try {
      return await run(empty, `not available (${reason}). Do not use tools: plan from the text only, and say so in the risks.`);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  };
  try {
    return await withCheckout(deps.client, repo, { ...deps.checkout, pool: deps.pool }, (co) =>
      co.status === 'ok'
        ? run(co.dir, `available: the default branch "${co.branch}" (commit ${co.commit}) is checked out in your working directory.`)
        : runWithoutCode('the repository is larger than the checkout limit'),
    );
  } catch (e) {
    if (!(e instanceof CheckoutError)) throw e;
    return runWithoutCode('the checkout failed');
  }
}

/** The plan of one issue: from ready (a new plan) or from planning with a plan in drafting (after answers). */
export async function planIssue(deps: PlanDeps, req: PlanRequest): Promise<PlanRunResult> {
  const { pool, client } = deps;
  const { repo, number } = req;
  const full = `${repo.owner}/${repo.name}`;
  const subject = `#${number}`;
  await assertWritable(pool, repo, number);

  const issue = await client.getIssue(repo.installation_id, repo.owner, repo.name, number);
  await upsertIssue(pool, repo.id, issue);
  if (issue.pull_request !== undefined) return { status: 'skipped', reason: 'pull request' };
  if (issue.state !== 'open') return { status: 'skipped', reason: 'closed' };
  if (issue.locked) return { status: 'skipped', reason: 'locked' };

  // 1. Reserve a new plan, or resume the one in drafting.
  const state = await workflowState(pool, repo.id, number);
  const existing = await livePlan(pool, repo.id, number);
  let plan: PlanRow;
  let fresh: boolean;
  let token: string | null;
  if (state === 'ready' && !existing) {
    try {
      plan = await reservePlan(pool, client, repo, number, { leaseMinutes: PLAN_LEASE_MINUTES });
    } catch (e) {
      if (e instanceof WorkflowError && /already has a plan/.test(e.message))
        return { status: 'skipped', reason: 'another plan run of this issue' };
      throw e;
    }
    fresh = true;
    token = plan.lease_token;
  } else if (state === 'planning' && existing?.state === 'drafting') {
    await assertPlanWritable(pool, client, repo, number);
    plan = existing;
    fresh = false;
    token = await takePlanLease(pool, plan.id);
    if (!token) return { status: 'skipped', reason: 'another plan run of this issue' };
  } else if (state === 'plan_review' && existing?.state === 'open' && existing.revision_review_id && !existing.needs_human) {
    return revisePlan(deps, req, issue, existing);
  } else {
    return {
      status: 'skipped',
      reason:
        existing?.state === 'waiting_operator'
          ? 'waiting for the operator'
          : existing
            ? `the plan is ${existing.state}`
            : `the issue is ${state}`,
    };
  }

  let failed = false; // counted towards MAX_PLAN_FAILURES
  let runFailed = false; // the run produced neither a plan nor a question
  let keepRow = !fresh;
  const fail = async (runId: string | null, runStatus: string, error: string, costUsd: number, counted = true): Promise<PlanRunResult> => {
    failed = counted;
    runFailed = true;
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.failed',
      repo: full,
      subject,
      runId,
      details: { planId: plan.id, status: runStatus, error: mask(error).slice(0, 500), trigger: req.trigger },
    });
    return { status: 'failed', runId, runStatus, error: mask(error).slice(0, 500), costUsd };
  };
  try {
    // 2 and 3. Data and the task, in the checkout (released before any write).
    const p = await prepare(pool, client, repo, issue, fresh ? undefined : plan);
    const allowQuestions = plan.question_rounds < MAX_QUESTION_ROUNDS;
    const outcome = await runTask(deps, repo, number, p, allowQuestions);

    if (outcome.status !== 'ok') {
      const counted = outcome.status !== 'budget_exceeded' && outcome.status !== 'not_configured';
      return await fail(outcome.runId, outcome.status, outcome.error ?? outcome.status, outcome.costUsd, counted);
    }
    const output = outcome.output as PlanOutput;
    const questions: OperatorQuestion[] = outcome.questions ?? [];

    // 4a. Questions to the operator.
    if (output.status === 'waiting_for_operator' || (questions.length > 0 && output.status !== 'plan')) {
      if (!questions.length)
        return await fail(outcome.runId, 'no_question', 'the run waits for the operator but asked nothing', outcome.costUsd);
      if (fresh) await enterPlanning(pool, client, repo, plan);
      keepRow = true;
      const asked = await askOperator(pool, client, repo, plan, outcome.runId, questions);
      await pool.query('UPDATE issue_workflow SET plan_failures = 0, plan_requested_at = NULL WHERE repository_id = $1 AND number = $2', [
        repo.id,
        number,
      ]);
      return { status: 'asked', runId: outcome.runId, costUsd: outcome.costUsd, questions: asked.ids };
    }
    if (output.status === 'cannot_plan') {
      // The model says it cannot be planned: no automatic retry; the operator decides.
      await pool.query('UPDATE issue_workflow SET plan_failures = $3 WHERE repository_id = $1 AND number = $2', [
        repo.id,
        number,
        MAX_PLAN_FAILURES,
      ]);
      return await fail(
        outcome.runId,
        'cannot_plan',
        output.cannotPlanReason || 'the task could not plan this issue',
        outcome.costUsd,
        false,
      );
    }

    // 4b. The plan: document built here, then published.
    let document: string;
    try {
      document = buildPlanDocument(output, {
        number,
        issueTitle: issue.title,
        runId: outcome.runId,
        taskId: p.task,
        promptVersion: TASKS[p.task].promptVersion,
        version: plan.version,
        language: p.language,
        knownIssues: p.known,
      });
    } catch (e) {
      if (!(e instanceof PlanDocumentError)) throw e;
      return await fail(outcome.runId, 'document_blocked', e.message, outcome.costUsd);
    }
    if (fresh) await enterPlanning(pool, client, repo, plan);
    keepRow = true;
    const published = await publishPlan(pool, client, repo, number, document, { runId: outcome.runId });
    if (published.status !== 'published')
      return { status: 'cancelled', runId: outcome.runId, costUsd: outcome.costUsd, reason: published.reason };
    await pool.query('UPDATE issue_workflow SET plan_failures = 0, plan_requested_at = NULL WHERE repository_id = $1 AND number = $2', [
      repo.id,
      number,
    ]);
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.done',
      repo: full,
      subject,
      runId: outcome.runId,
      details: { planId: plan.id, pr: published.prNumber, task: p.task, costUsd: outcome.costUsd, trigger: req.trigger },
    });
    return { status: 'published', runId: outcome.runId, costUsd: outcome.costUsd, prNumber: published.prNumber, prUrl: published.prUrl };
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    await countAttempt(pool, repo, number, failed).catch(() => {});
    if (!keepRow) await closePlanRow(pool, plan.id).catch(() => {});
    else if (token) await releasePlanLease(pool, plan.id, token).catch(() => {});
    // A resumed plan that keeps failing goes back to ready (RQ-15), keeping its history.
    if ((failed || runFailed) && !fresh) {
      const f = (
        await pool
          .query<{ n: number }>('SELECT plan_failures AS n FROM issue_workflow WHERE repository_id = $1 AND number = $2', [repo.id, number])
          .catch(() => ({ rows: [] as { n: number }[] }))
      ).rows[0]?.n;
      if ((f ?? 0) >= MAX_PLAN_FAILURES) await abandonPlan(pool, client, repo, number, 'the plan task kept failing').catch(() => {});
    }
  }
}

// --- review rounds (RQ-18 to RQ-20) -------------------------------------------------------------

/** The review that asked for the round and its line comments, as data (masked by the gateway). */
async function reviewText(client: GitHubClient, repo: RepositoryRow, prNumber: number, reviewId: string): Promise<string | null> {
  const id = Number(reviewId);
  const review = (await client.listPullRequestReviews(repo.installation_id, repo.owner, repo.name, prNumber)).find((r) => r.id === id);
  if (!review) return null;
  const comments = (await client.listReviewComments(repo.installation_id, repo.owner, repo.name, prNumber))
    .filter((c) => c.pull_request_review_id === id)
    .slice(0, REVISION_LIMITS.comments);
  const lines = [
    `Review by ${review.user?.login ?? 'unknown'} (${review.author_association}), changes requested:`,
    cut(review.body ?? '', REVISION_LIMITS.review) || '(no text)',
  ];
  if (comments.length) {
    lines.push('', 'Line comments:');
    for (const c of comments) lines.push(`- ${c.path}${c.line ? `:${c.line}` : ''}: ${cut(c.body, REVISION_LIMITS.comment)}`);
  }
  return lines.join('\n');
}

async function revisePlan(deps: PlanDeps, req: PlanRequest, issue: Issue, plan: PlanRow): Promise<PlanRunResult> {
  const { pool, client } = deps;
  const { repo, number } = req;
  const full = `${repo.owner}/${repo.name}`;
  const reviewId = plan.revision_review_id as string;
  const prNumber = plan.pr_number as number;
  const round = plan.rounds + 1;
  if (round > MAX_REVIEW_ROUNDS) return { status: 'skipped', reason: 'no review rounds left' };
  if (plan.revision_failures >= MAX_PLAN_FAILURES) return { status: 'skipped', reason: 'the review round kept failing' };
  await assertPlanWritable(pool, client, repo, number);
  const token = await takePlanLease(pool, plan.id);
  if (!token) return { status: 'skipped', reason: 'another plan run of this issue' };

  const fail = async (
    runId: string | null,
    runStatus: string,
    error: string,
    costUsd: number,
    o: { counted?: boolean; final?: boolean } = {},
  ): Promise<PlanRunResult> => {
    const counted = o.counted ?? true;
    const n = (
      await pool.query<{ n: number }>(
        `UPDATE plans SET revision_failures = revision_failures + $2, last_revision_attempt_at = now() WHERE id = $1
         RETURNING revision_failures AS n`,
        [plan.id, counted ? 1 : 0],
      )
    ).rows[0]?.n;
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.failed',
      repo: full,
      subject: `#${number}`,
      runId,
      details: { planId: plan.id, status: runStatus, error: mask(error).slice(0, 500), trigger: req.trigger, round },
    });
    if (o.final || (n ?? 0) >= MAX_PLAN_FAILURES) await needsHuman(pool, repo, plan, 'revision_failed', { status: runStatus, round });
    return { status: 'failed', runId, runStatus, error: mask(error).slice(0, 500), costUsd };
  };

  try {
    // The current plan, only as the Factory last wrote it: another blob is a human edit (R-5).
    const current = await client.getFileContents(repo.installation_id, repo.owner, repo.name, plan.path, plan.branch);
    if (!current || current.sha !== plan.blob_sha) {
      await needsHuman(pool, repo, plan, 'edited_in_pr', { review: reviewId, round, missing: !current });
      return { status: 'skipped', reason: 'the plan file changed outside the Factory' };
    }
    const review = await reviewText(client, repo, prNumber, reviewId);
    if (!review) return await fail(null, 'review_missing', 'the review is no longer on the pull request', 0, { final: true });

    const p = await prepare(pool, client, repo, issue, plan, { currentPlan: current.content, review, round });
    const outcome = await runTask(deps, repo, number, p, false);
    if (outcome.status !== 'ok') {
      const counted = outcome.status !== 'budget_exceeded' && outcome.status !== 'not_configured';
      return await fail(outcome.runId, outcome.status, outcome.error ?? outcome.status, outcome.costUsd, { counted });
    }
    const output = outcome.output as PlanOutput;
    if (output.status === 'cannot_plan') {
      return await fail(outcome.runId, 'cannot_plan', output.cannotPlanReason || 'the task could not revise this plan', outcome.costUsd, {
        final: true,
      });
    }
    if (output.status !== 'plan') return await fail(outcome.runId, 'no_plan', 'the revision returned no plan', outcome.costUsd);

    let document: string;
    try {
      document = buildPlanDocument(output, {
        number,
        issueTitle: issue.title,
        runId: outcome.runId,
        taskId: p.task,
        promptVersion: TASKS[p.task].promptVersion,
        version: plan.version,
        round,
        language: p.language,
        knownIssues: p.known,
      });
    } catch (e) {
      if (!(e instanceof PlanDocumentError)) throw e;
      return await fail(outcome.runId, 'document_blocked', e.message, outcome.costUsd);
    }
    const r = await publishRevision(pool, client, repo, number, document, { runId: outcome.runId, reviewId });
    if (r.status !== 'revised') {
      if (r.editedInPr) await needsHuman(pool, repo, plan, 'edited_in_pr', { review: reviewId, round });
      return { status: 'cancelled', runId: outcome.runId, costUsd: outcome.costUsd, reason: r.reason };
    }
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.revised',
      repo: full,
      subject: `#${number}`,
      runId: outcome.runId,
      details: { planId: plan.id, pr: prNumber, round, review: reviewId, task: p.task, costUsd: outcome.costUsd },
    });
    return { status: 'revised', runId: outcome.runId, costUsd: outcome.costUsd, prNumber, round };
  } finally {
    await releasePlanLease(pool, plan.id, token).catch(() => {});
  }
}

// --- dry run (plan:smoke) ------------------------------------------------------------------------

export type PlanDryRun =
  | { status: 'failed'; runId: string; runStatus: string; error: string; costUsd: number }
  | { status: 'plan'; runId: string; costUsd: number; task: PlanTaskId; document: string }
  | { status: 'blocked'; runId: string; costUsd: number; task: PlanTaskId; reason: string }
  | {
      status: 'questions' | 'cannot_plan';
      runId: string;
      costUsd: number;
      task: PlanTaskId;
      questions: OperatorQuestion[];
      reason?: string;
    };

/** Runs the plan task on a real issue without publishing or storing anything but the run itself. */
export async function planDryRun(deps: PlanDeps, repo: RepositoryRow, number: number): Promise<PlanDryRun> {
  const issue = await deps.client.getIssue(repo.installation_id, repo.owner, repo.name, number);
  if (issue.pull_request !== undefined) throw new WorkflowError(`#${number} is a pull request`);
  const p = await prepare(deps.pool, deps.client, repo, issue, undefined);
  const outcome = await runTask(deps, repo, number, p, true);
  if (outcome.status !== 'ok') {
    return {
      status: 'failed',
      runId: outcome.runId,
      runStatus: outcome.status,
      error: outcome.error ?? outcome.status,
      costUsd: outcome.costUsd,
    };
  }
  const output = outcome.output as PlanOutput;
  const base = { runId: outcome.runId, costUsd: outcome.costUsd, task: p.task };
  if (output.status !== 'plan') {
    return {
      status: output.status === 'cannot_plan' ? 'cannot_plan' : 'questions',
      ...base,
      questions: outcome.questions ?? [],
      ...(output.cannotPlanReason ? { reason: output.cannotPlanReason } : {}),
    };
  }
  try {
    const document = buildPlanDocument(output, {
      number,
      issueTitle: issue.title,
      runId: outcome.runId,
      taskId: p.task,
      promptVersion: TASKS[p.task].promptVersion,
      version: 1,
      language: p.language,
      knownIssues: p.known,
    });
    return { status: 'plan', ...base, document };
  } catch (e) {
    if (!(e instanceof PlanDocumentError)) throw e;
    return { status: 'blocked', ...base, reason: e.message };
  }
}

// --- automatic trigger (RQ-9, D-7) ---------------------------------------------------------------

export interface PlanCandidate {
  repositoryId: number;
  number: number;
  trigger: 'requested' | 'answered' | 'revision';
}

/**
 * Issues the plan job should work on now, by the order of the prioritization:
 *   - requested: ready, with a plan requested at gate 1 (or by `plans start`), no live plan, under
 *     the failure limit and not attempted in the last hour, in a repository whose default branch
 *     requires a pull request;
 *   - answered: in planning with a plan back in drafting after the operator's answers;
 *   - revision: in plan_review with a review round requested at gate 2, under the round and
 *     failure limits and not attempted in the last 10 minutes.
 * Answers and rounds come first (a human is waiting); at most one per repository per call.
 */
export async function planCandidates(pool: Pool, limit: number): Promise<PlanCandidate[]> {
  const r = await pool.query<{ repository_id: string; number: number; trigger: PlanCandidate['trigger'] }>(
    `SELECT DISTINCT ON (c.repository_id) c.repository_id, c.number, c.trigger FROM (
       SELECT w.repository_id, w.number, 'requested' AS trigger, w.priority_rank, w.plan_requested_at AS since
         FROM issue_workflow w
         JOIN github_issues gi ON gi.repository_id = w.repository_id AND gi.number = w.number
        WHERE w.state = 'ready' AND w.plan_requested_at IS NOT NULL AND w.plan_failures < $2
          AND gi.state = 'open' AND NOT gi.is_pull_request
          AND (w.last_plan_attempt_at IS NULL OR w.last_plan_attempt_at < now() - interval '1 hour')
          AND NOT EXISTS (SELECT 1 FROM plans p WHERE p.repository_id = w.repository_id AND p.number = w.number
                           AND p.state IN ('drafting', 'waiting_operator', 'open'))
       UNION ALL
       SELECT p.repository_id, p.number, 'revision', w.priority_rank, p.revision_requested_at
         FROM plans p
         JOIN issue_workflow w ON w.repository_id = p.repository_id AND w.number = p.number
        WHERE p.state = 'open' AND p.revision_review_id IS NOT NULL AND NOT p.needs_human AND w.state = 'plan_review'
          AND p.revision_failures < $2 AND p.rounds < $3
          AND (p.lease_until IS NULL OR p.lease_until < now())
          AND (p.last_revision_attempt_at IS NULL OR p.last_revision_attempt_at < now() - interval '10 minutes')
       UNION ALL
       SELECT p.repository_id, p.number, 'answered', w.priority_rank, p.updated_at
         FROM plans p
         JOIN issue_workflow w ON w.repository_id = p.repository_id AND w.number = p.number
        WHERE p.state = 'drafting' AND w.state = 'planning' AND w.plan_failures < $2
          AND (p.lease_until IS NULL OR p.lease_until < now())
          AND (w.last_plan_attempt_at IS NULL OR w.last_plan_attempt_at < now() - interval '10 minutes')
     ) c
     JOIN repositories r ON r.id = c.repository_id
     WHERE r.enabled AND r.accessible AND NOT r.archived AND r.default_branch_protection = 'pull_request'
       -- One plan run per repository at a time.
       AND NOT EXISTS (SELECT 1 FROM plans l WHERE l.repository_id = c.repository_id AND l.lease_until > now())
     ORDER BY c.repository_id, (c.trigger = 'requested'), c.priority_rank NULLS LAST, c.since
     LIMIT $1`,
    [limit, MAX_PLAN_FAILURES, MAX_REVIEW_ROUNDS],
  );
  return r.rows.map((x) => ({ repositoryId: Number(x.repository_id), number: x.number, trigger: x.trigger }));
}

/** Gate 1 or `plans start`: asks for a plan of a ready issue (the job runs it). */
export async function requestPlan(pool: Pool, repo: RepositoryRow, number: number, actor: Actor): Promise<void> {
  const r = await pool.query(
    `UPDATE issue_workflow SET plan_requested_at = now(), plan_failures = 0, last_plan_attempt_at = NULL, updated_at = now()
      WHERE repository_id = $1 AND number = $2 AND state = 'ready'`,
    [repo.id, number],
  );
  if (!r.rowCount) throw new WorkflowError(`#${number} is not ready`);
  await recordAudit(pool, {
    actor,
    action: 'workflow.plan.requested',
    repo: `${repo.owner}/${repo.name}`,
    subject: `#${number}`,
    details: {},
  });
}

// --- overview (RQ-21, #31) -------------------------------------------------------------------------

export interface PlanOverview {
  repo: string;
  number: number;
  title: string | null;
  issueState: string | null;
  planFailures: number;
  plan: PlanRow;
  pendingQuestions: number;
  /** What moves the plan on, in one line. */
  next: string;
}

const NEXT_FOR_REASON: Record<string, string> = {
  merged_by_other: 'check the merge, then: issues plan-approve {ref}',
  unexpected_files: 'the pull request changes files besides the plan: remove them, or close the pull request',
  pr_mismatch: 'the pull request no longer goes from the plan branch to the default branch: close it',
  plan_file_missing: 'the merged plan file was not found: check the merge, then issues plan-approve {ref}',
  gate_failures: 'gate 2 kept failing: issues plan-approve {ref}',
  max_rounds: 'no review rounds left: edit the plan in the pull request and merge it, or close it',
  edited_in_pr: 'the plan was edited in the pull request: merge it, or close it for a new plan',
  revision_failed: 'the review round failed: edit the plan in the pull request and merge it, or close it',
};

function nextStep(ref: string, plan: PlanRow, issueState: string | null, failures: number, pending: number): string {
  if (plan.needs_human) return (NEXT_FOR_REASON[plan.needs_human_reason ?? ''] ?? 'issues plan-approve {ref}').replace('{ref}', ref);
  if (plan.state === 'waiting_operator') return pending ? `answer the questions: plans questions` : 'waiting for the job';
  if (plan.state === 'drafting')
    return failures >= MAX_PLAN_FAILURES ? `failed ${failures} times: plans start ${ref}` : 'the plan job runs it';
  if (plan.revision_review_id) return `review round ${plan.rounds + 1} of ${MAX_REVIEW_ROUNDS} queued`;
  if (issueState === 'planning') return 'publishing: gate 2 finishes it';
  return `review pull request #${plan.pr_number}: merge to approve, close to discard`;
}

/** Live plans (drafting, waiting for the operator, pull request open), oldest first. */
export async function listPlans(pool: Pool, repositoryId?: number): Promise<PlanOverview[]> {
  const rows = (
    await pool.query<
      PlanRow & { repo: string; title: string | null; issue_state: string | null; plan_failures: number | null; pending: number }
    >(
      `SELECT p.*, r.owner || '/' || r.name AS repo, gi.title, w.state AS issue_state, w.plan_failures,
              (SELECT count(*)::int FROM operator_questions q WHERE q.plan_id = p.id AND q.state = 'pending') AS pending
         FROM plans p
         JOIN repositories r ON r.id = p.repository_id
         LEFT JOIN github_issues gi ON gi.repository_id = p.repository_id AND gi.number = p.number
         LEFT JOIN issue_workflow w ON w.repository_id = p.repository_id AND w.number = p.number
        WHERE p.state IN ('drafting', 'waiting_operator', 'open') AND ($1::bigint IS NULL OR p.repository_id = $1)
        ORDER BY p.needs_human DESC, p.created_at, p.id`,
      [repositoryId ?? null],
    )
  ).rows;
  return rows.map(({ repo, title, issue_state, plan_failures, pending, ...plan }) => ({
    repo,
    number: plan.number,
    title,
    issueState: issue_state,
    planFailures: plan_failures ?? 0,
    plan: { ...plan, id: Number(plan.id) } as PlanRow,
    pendingQuestions: pending,
    next: nextStep(`${repo}#${plan.number}`, plan as PlanRow, issue_state, plan_failures ?? 0, pending),
  }));
}

/** Every plan version of one issue, newest first. */
export async function plansOfIssue(pool: Pool, repositoryId: number, number: number): Promise<PlanRow[]> {
  return (
    await pool.query<PlanRow>('SELECT * FROM plans WHERE repository_id = $1 AND number = $2 ORDER BY version DESC', [repositoryId, number])
  ).rows.map((p) => ({ ...p, id: Number(p.id) }));
}
