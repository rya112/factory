// Questions of the plan task to the operator (plan 005, RQ-13, RQ-14, D-5, D-6). The agent asks
// through the ask_operator tool, which only records the question and ends the run. The question
// waits here; the issue stays in planning (plan waiting_operator) with a comment built by the
// Factory. The operator answers from the command line (one answer per question); when every
// question of the round is answered, the plan goes back to drafting and the plan job runs the task
// again with the questions and answers as data. Reminder at 24 hours; at 48 hours without an
// answer, planning stops: planning -> needs_info, plan closed (fail closed).

import { type Actor, recordAudit } from '../agent/audit.ts';
import type { OperatorQuestion } from '../agent/engine/engine.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from '../github/client.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { buildPlanQuestionsComment, buildPlanQuestionsExpiredComment } from './comment.ts';
import { closePlanRow, type PlanRow } from './plan-publish.ts';
import { type TransitionResult, transition, WorkflowError, workflowState } from './transition.ts';

/** Rounds of questions per plan (each round is one run that asked). */
export const MAX_QUESTION_ROUNDS = 3;
export const REMIND_AFTER_HOURS = 24;
export const ANSWER_DEADLINE_HOURS = 48;
export const MAX_ANSWER_CHARS = 4000;

export interface QuestionRow {
  id: number;
  plan_id: number;
  repository_id: number;
  number: number;
  run_id: string | null;
  round: number;
  question: string;
  why: string;
  options: string[];
  state: 'pending' | 'answered' | 'expired' | 'cancelled';
  asked_at: Date;
  remind_at: Date;
  deadline_at: Date;
  reminded_at: Date | null;
  answered_at: Date | null;
  answer: string | null;
}

/**
 * Records the questions of one run and moves the plan to waiting_operator, then comments on the
 * issue (same-state transition, so the comment goes through the safe path). The plan must be
 * live and the issue in planning.
 */
export async function askOperator(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  plan: PlanRow,
  runId: string,
  questions: readonly OperatorQuestion[],
): Promise<{ ids: number[]; transition: TransitionResult }> {
  if (!questions.length) throw new WorkflowError('no questions to record');
  const round = plan.question_rounds + 1;
  if (round > MAX_QUESTION_ROUNDS) throw new WorkflowError('question rounds exhausted');
  const ids: number[] = [];
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (const q of questions.slice(0, 3)) {
      const r = await c.query<{ id: number }>(
        `INSERT INTO operator_questions (plan_id, repository_id, number, run_id, round, question, why, options, remind_at, deadline_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(hours => $9), now() + make_interval(hours => $10))
         RETURNING id`,
        [
          plan.id,
          repo.id,
          plan.number,
          runId,
          round,
          q.question.slice(0, 500),
          q.why.slice(0, 300),
          q.options.slice(0, 4).map((o) => o.slice(0, 100)),
          REMIND_AFTER_HOURS,
          ANSWER_DEADLINE_HOURS,
        ],
      );
      ids.push(Number(r.rows[0]?.id));
    }
    await c.query(
      `UPDATE plans SET state = 'waiting_operator', question_rounds = $2, last_run_id = $3, updated_at = now()
        WHERE id = $1 AND state = 'drafting'`,
      [plan.id, round, runId],
    );
    await recordAudit(c, {
      actor: 'agent',
      action: 'workflow.plan.questions_asked',
      repo: `${repo.owner}/${repo.name}`,
      subject: `#${plan.number}`,
      runId,
      details: { planId: plan.id, round, questions: ids },
    });
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  const t = await transition(pool, client, {
    repo,
    number: plan.number,
    from: 'planning',
    to: 'planning',
    actor: 'system',
    runId,
    reason: `plan: ${ids.length} question(s) to the operator`,
    comment: buildPlanQuestionsComment(questions.map((q) => q.question)),
  });
  return { ids, transition: t };
}

/** bigint columns arrive as strings from pg: the ids are numbers here. */
function qrow<T extends QuestionRow>(r: T): T {
  return { ...r, id: Number(r.id), plan_id: Number(r.plan_id), repository_id: Number(r.repository_id) };
}

export async function pendingQuestions(pool: Pool, repositoryId?: number): Promise<(QuestionRow & { repo: string })[]> {
  return (
    await pool.query<QuestionRow & { repo: string }>(
      `SELECT q.*, r.owner || '/' || r.name AS repo FROM operator_questions q JOIN repositories r ON r.id = q.repository_id
        WHERE q.state = 'pending' AND ($1::bigint IS NULL OR q.repository_id = $1)
        ORDER BY q.deadline_at, q.id`,
      [repositoryId ?? null],
    )
  ).rows.map(qrow);
}

/** Questions and answers of a plan, for the next run (data, never instructions). */
export async function questionsOfPlan(pool: Pick<Pool, 'query'>, planId: number): Promise<QuestionRow[]> {
  return (await pool.query<QuestionRow>('SELECT * FROM operator_questions WHERE plan_id = $1 ORDER BY id', [planId])).rows.map(qrow);
}

export function formatAnswers(rows: readonly QuestionRow[]): string {
  if (!rows.length) return '(none)';
  return rows
    .map((q) =>
      [
        `--- question ${q.id} (round ${q.round})`,
        `Question: ${q.question}`,
        `Why: ${q.why}`,
        ...(q.options.length ? [`Options suggested: ${q.options.join(' | ')}`] : []),
        q.state === 'answered' ? `Operator's answer: ${q.answer}` : `No answer (${q.state}).`,
      ].join('\n'),
    )
    .join('\n\n');
}

/**
 * `plans answer <id> "<text>"`: the operator's answer, once. When the round has no pending question
 * left, the plan goes back to drafting and the plan job runs it again.
 */
export async function answerQuestion(
  pool: Pool,
  id: number,
  text: string,
  actor: Actor = 'operator',
): Promise<{ question: QuestionRow; planReady: boolean }> {
  const answer = text.trim();
  if (!answer) throw new WorkflowError('the answer is empty');
  if (answer.length > MAX_ANSWER_CHARS) throw new WorkflowError(`the answer is too long (${MAX_ANSWER_CHARS} characters at most)`);
  if (!Number.isSafeInteger(id) || id < 1) throw new WorkflowError('invalid question id');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const q = (
      await c.query<QuestionRow & { repo: string }>(
        `SELECT q.*, r.owner || '/' || r.name AS repo FROM operator_questions q JOIN repositories r ON r.id = q.repository_id
          WHERE q.id = $1 FOR UPDATE OF q`,
        [id],
      )
    ).rows[0];
    if (!q) throw new WorkflowError(`question ${id} does not exist`);
    if (q.state !== 'pending') throw new WorkflowError(`question ${id} is ${q.state}; it cannot be answered`);
    const updated = (
      await c.query<QuestionRow>(
        `UPDATE operator_questions SET state = 'answered', answer = $2, answered_at = now() WHERE id = $1 RETURNING *`,
        [id, answer],
      )
    ).rows.map(qrow)[0] as QuestionRow;
    const left = (
      await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM operator_questions WHERE plan_id = $1 AND state = 'pending'`, [
        q.plan_id,
      ])
    ).rows[0]?.n;
    let planReady = false;
    if (left === 0) {
      const r = await c.query(`UPDATE plans SET state = 'drafting', updated_at = now() WHERE id = $1 AND state = 'waiting_operator'`, [
        q.plan_id,
      ]);
      planReady = (r.rowCount ?? 0) > 0;
    }
    await recordAudit(c, {
      actor,
      action: 'workflow.plan.question_answered',
      repo: q.repo,
      subject: `#${q.number}`,
      details: { question: id, planId: q.plan_id, length: answer.length, planReady },
    });
    await c.query('COMMIT');
    return { question: updated, planReady };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export interface DueResult {
  reminded: (QuestionRow & { repo: string })[];
  expired: { repo: string; number: number; planId: number; transition?: TransitionResult; error?: string }[];
}

/**
 * Reminders (once, at 24 hours: log and audit) and expiry (at 48 hours: the pending questions of
 * the plan expire, planning -> needs_info with a Factory comment, plan closed).
 */
export async function processDueQuestions(pool: Pool, client: GitHubClient): Promise<DueResult> {
  const reminded = (
    await pool.query<QuestionRow & { repo: string }>(
      `UPDATE operator_questions q SET reminded_at = now() FROM repositories r
        WHERE r.id = q.repository_id AND q.state = 'pending' AND q.reminded_at IS NULL AND q.remind_at <= now() AND q.deadline_at > now()
        RETURNING q.*, r.owner || '/' || r.name AS repo`,
    )
  ).rows.map(qrow);
  for (const q of reminded) {
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.question_reminder',
      repo: q.repo,
      subject: `#${q.number}`,
      details: { question: q.id, deadline: q.deadline_at.toISOString() },
    });
  }

  const expiredPlans = (
    await pool.query<{ plan_id: number; repository_id: number; number: number }>(
      `SELECT DISTINCT plan_id::int AS plan_id, repository_id::int AS repository_id, number FROM operator_questions WHERE state = 'pending' AND deadline_at <= now()`,
    )
  ).rows;
  const expired: DueResult['expired'] = [];
  for (const e of expiredPlans) {
    const repo = (await pool.query<RepositoryRow>('SELECT * FROM repositories WHERE id = $1', [e.repository_id])).rows[0];
    if (!repo) continue;
    const full = `${repo.owner}/${repo.name}`;
    await pool.query(`UPDATE operator_questions SET state = 'expired' WHERE plan_id = $1 AND state = 'pending'`, [e.plan_id]);
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.plan.questions_expired',
      repo: full,
      subject: `#${e.number}`,
      details: { planId: e.plan_id },
    });
    const entry: DueResult['expired'][number] = { repo: full, number: e.number, planId: e.plan_id };
    let stopped = false;
    try {
      const state = await workflowState(pool, repo.id, e.number);
      if (state === 'planning') {
        entry.transition = await transition(pool, client, {
          repo,
          number: e.number,
          from: 'planning',
          to: 'needs_info',
          actor: 'system',
          reason: 'plan: no answer from the operator in time',
          comment: buildPlanQuestionsExpiredComment(),
        });
        stopped = entry.transition.status === 'done';
      } else {
        stopped = true;
      }
    } catch (err) {
      entry.error = (err as Error).message.slice(0, 300);
    }
    if (stopped) {
      await closePlanRow(pool, e.plan_id);
    } else {
      // The issue could not leave planning (labels changed, GitHub failing): the plan stays waiting,
      // with its questions expired, for the operator (`plans abandon owner/name#N`).
      await recordAudit(pool, {
        actor: 'system',
        action: 'workflow.plan.expiry_failed',
        repo: full,
        subject: `#${e.number}`,
        details: {
          planId: e.plan_id,
          reason: entry.error ?? (entry.transition?.status === 'cancelled' ? entry.transition.reason : 'unknown'),
        },
      });
    }
    expired.push(entry);
  }
  return { reminded, expired };
}
