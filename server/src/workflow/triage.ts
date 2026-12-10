// Triage of one issue (spec RF3, section 4; plan 004, RQ-8 to RQ-15, D-3, D-8, D-9).
//
//   1. take the issue's lease (one triage per issue at a time, worker or command line);
//   2. read the issue and its recent comments on GitHub now (the body is never stored);
//   3. run the `triage` task in the read-only checkout, under the checkout lock (no sync while
//      the agent reads); without a checkout, in an empty directory and saying so;
//   4. build the Needs Info comment from the short output fields (never the model's text);
//   5. apply it through the safe transition, which cancels if the issue changed meanwhile
//      (labels, state, or the body the triage read);
//   6. store the result. Sensitivity = deterministic rules OR the AI; never cleared here.
// A refused or failed run changes nothing on GitHub and leaves the state as it was.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Actor, recordAudit } from '../agent/audit.ts';
import type { TaskData } from '../agent/catalog/index.ts';
import { TASKS } from '../agent/catalog/index.ts';
import type { RunOutcome } from '../agent/gateway.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import { CheckoutError, type CheckoutOptions, withCheckout } from '../github/checkout.ts';
import type { GitHubClient, Issue, IssueComment } from '../github/client.ts';
import { LABELS } from '../github/labels.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { labelNames, upsertIssue } from '../github/sync.ts';
import { buildNeedsInfoComment, CommentError } from './comment.ts';
import { sensitivityRules } from './sensitivity.ts';
import { TRIAGE_STATES, type WorkflowState } from './states.ts';
import { bodySha256, type TransitionResult, transition, WorkflowError } from './transition.ts';

/** What a triage run sends and expects (catalog entry `triage`). */
export type TriageData = TaskData<'triage'>;
export interface TriageOutput {
  issueType: 'Bug' | 'Feature' | 'Task';
  typeWasInferred: boolean;
  ready: boolean;
  missing: { field: string; question: string }[];
  duplicateOf: number | null;
  possiblyFixedBy: string | null;
  effort: 'S' | 'M' | 'L';
  areas: string[];
  severity: 'critical' | 'high' | 'medium' | 'low' | null;
  sensitive: boolean;
  sensitiveReasons: string[];
  summary: string;
}

/** The gateway, as far as the triage needs it (tests pass a gateway with FakeEngine). */
export interface TriageGateway {
  run(input: { task: 'triage'; data: TriageData; repo?: string; subject?: string; workdir?: string }): Promise<RunOutcome>;
}

export interface TriageDeps {
  pool: Pool;
  client: GitHubClient;
  gateway: TriageGateway;
  checkout: CheckoutOptions;
}

export type TriageTrigger = 'new_issue' | 'author_answered' | 'manual';

export interface TriageRequest {
  repo: RepositoryRow;
  number: number;
  trigger: TriageTrigger;
  actor: Actor;
  /** false = dry run: the task runs, nothing is published or stored except the run itself. */
  publish: boolean;
}

export type TriageResult =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; runId: string; runStatus: string; error: string }
  | {
      status: 'done' | 'dry_run' | 'cancelled';
      runId: string;
      costUsd: number;
      to: WorkflowState;
      comment: string | null;
      commentBlocked?: string;
      sensitive: boolean;
      sensitiveReasons: string[];
      output: TriageOutput;
      transition?: TransitionResult;
    };

// --- limits of the data sent (plan 004, RQ-10; cost lever "entrada enxuta") ----------------------

export const LIMITS = {
  body: 12_000,
  comment: 2_000,
  comments: 10,
  commentsTotal: 8_000,
  knownIssues: 300,
  knownIssueDays: 180,
} as const;

/** Lease of one triage; well above the slowest run (the gateway stops a run at 20 minutes, plus checkout and GitHub). */
const LEASE_MINUTES = 45;
/** Automatic triages per repository in 24 hours (each one is a paid run). */
export const MAX_AUTO_TRIAGES_PER_DAY = 30;
/** Who can answer a question in Needs Info, besides the issue author. */
const ANSWERING_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
/** Automatic re-triages after an answer in Needs Info (D-9). */
export const MAX_AUTO_TRIAGES = 3;
/** A failing issue is retried automatically at most this many times. */
export const MAX_TRIAGE_FAILURES = 3;

export const DEFINITION_OF_READY = `All types: a clear title; not a duplicate; the scope fits one pull request, or the issue is split into sub-issues.
Bug: steps to reproduce; expected result and actual result; version or environment; severity.
Feature: the problem or motivation; verifiable acceptance criteria (Given/When/Then); what is out of scope.
Task: the objective; a definition of done.`;

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... cut at ${max} characters]`;
}

/** The Factory's own comments carry a hidden marker; bots never count as the author's answer. */
export function isHumanComment(c: IssueComment): boolean {
  return c.user?.type === 'User' && !(c.body ?? '').includes('<!-- factory:');
}

/** An answer in Needs Info: a human comment by the issue author or by someone with access to the repository. */
export function isAnswer(c: IssueComment, issueAuthor: string | undefined): boolean {
  if (!isHumanComment(c)) return false;
  return (issueAuthor !== undefined && c.user?.login === issueAuthor) || ANSWERING_ASSOCIATIONS.has(c.author_association);
}

export function formatComments(comments: readonly IssueComment[]): string {
  const recent = comments.slice(-LIMITS.comments);
  const parts: string[] = [];
  let total = 0;
  for (const c of recent.reverse()) {
    const who = c.user ? `${c.user.login}${c.user.type === 'Bot' ? ' (bot)' : ''}` : 'unknown';
    const part = `--- ${who}, ${c.created_at}\n${cut(c.body ?? '', LIMITS.comment)}`;
    if (total + part.length > LIMITS.commentsTotal) break;
    parts.unshift(part);
    total += part.length;
  }
  if (comments.length > parts.length) parts.unshift(`[${comments.length - parts.length} older comments not shown]`);
  return parts.length ? parts.join('\n\n') : '(no comments)';
}

export async function knownIssues(pool: Pool, repositoryId: number, number: number): Promise<{ text: string; numbers: Set<number> }> {
  const r = await pool.query<{ number: number; state: string; title: string }>(
    `SELECT number, state, title FROM github_issues
     WHERE repository_id = $1 AND number <> $2 AND NOT is_pull_request
       AND (state = 'open' OR closed_at > now() - make_interval(days => $3))
     ORDER BY updated_at DESC LIMIT $4`,
    [repositoryId, number, LIMITS.knownIssueDays, LIMITS.knownIssues],
  );
  return {
    text: r.rows.length
      ? r.rows.map((i) => `#${i.number} [${i.state}] ${i.title.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')
      : '(none)',
    numbers: new Set(r.rows.map((i) => i.number)),
  };
}

export function triageData(issue: Issue, comments: readonly IssueComment[], known: string, code: string): TriageData {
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
    definition_of_ready: DEFINITION_OF_READY,
    known_issues: known,
    code,
  };
}

/** Relative paths only: anything absolute or with `..` is dropped. */
export function cleanAreas(areas: readonly string[]): string[] {
  const out: string[] = [];
  for (const a of areas) {
    const p = a.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p || p.startsWith('/') || /^[a-z]:/i.test(p) || p.split('/').includes('..')) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, 20);
}

const NATIVE_TYPES = new Set(['Bug', 'Feature', 'Task']);

// --- lease -----------------------------------------------------------------------------------------

/** Returns the lease token, or null when another triage of the issue holds a live lease. */
async function takeLease(pool: Pool, repo: RepositoryRow, number: number): Promise<string | null> {
  await pool.query('INSERT INTO issue_workflow (repository_id, number) VALUES ($1, $2) ON CONFLICT DO NOTHING', [repo.id, number]);
  const r = await pool.query<{ token: string }>(
    `UPDATE issue_workflow SET triage_lease_until = now() + make_interval(mins => $3), triage_lease_token = gen_random_uuid(),
       last_triage_attempt_at = now()
     WHERE repository_id = $1 AND number = $2 AND (triage_lease_until IS NULL OR triage_lease_until < now())
     RETURNING triage_lease_token AS token`,
    [repo.id, number, LEASE_MINUTES],
  );
  return r.rows[0]?.token ?? null;
}

/** Releases only our own lease; a failure counts towards MAX_TRIAGE_FAILURES, a success resets it. */
async function releaseLease(pool: Pool, repo: RepositoryRow, number: number, token: string, failed: boolean): Promise<void> {
  await pool.query(
    `UPDATE issue_workflow SET triage_lease_until = NULL, triage_lease_token = NULL,
       triage_failures = CASE WHEN $4 THEN triage_failures + 1 ELSE 0 END, updated_at = now()
     WHERE repository_id = $1 AND number = $2 AND triage_lease_token = $3`,
    [repo.id, number, token, failed],
  );
}

/** Records an attempt that ended before the lease, so the automatic trigger does not retry it every minute. */
async function markAttempt(pool: Pool, repo: RepositoryRow, number: number): Promise<void> {
  // Only issues the Factory already stored (the candidates come from there).
  await pool.query(
    `INSERT INTO issue_workflow (repository_id, number, last_triage_attempt_at)
     SELECT $1, $2, now() WHERE EXISTS (SELECT 1 FROM github_issues WHERE repository_id = $1 AND number = $2)
     ON CONFLICT (repository_id, number) DO UPDATE SET last_triage_attempt_at = now()`,
    [repo.id, number],
  );
}

// --- the triage ---------------------------------------------------------------------------------

export async function triageIssue(deps: TriageDeps, req: TriageRequest): Promise<TriageResult> {
  const { pool, client } = deps;
  const { repo, number } = req;
  const full = `${repo.owner}/${repo.name}`;
  const subject = `#${number}`;

  const fresh = await pool.query<{ ok: boolean }>('SELECT enabled AND accessible AND NOT archived AS ok FROM repositories WHERE id = $1', [
    repo.id,
  ]);
  if (!fresh.rows[0]?.ok) throw new WorkflowError(`${full} is not enabled`);

  let issue: Issue;
  try {
    issue = await client.getIssue(repo.installation_id, repo.owner, repo.name, number);
  } catch (e) {
    await markAttempt(pool, repo, number).catch(() => {});
    throw e;
  }
  // Stored first, so a closed issue or a pull request stops being a candidate.
  await upsertIssue(pool, repo.id, issue);
  if (issue.pull_request !== undefined) return { status: 'skipped', reason: 'pull request' };
  if (issue.state !== 'open') return { status: 'skipped', reason: 'closed' };
  if (issue.locked) {
    await markAttempt(pool, repo, number);
    return { status: 'skipped', reason: 'locked' };
  }

  const lease = await takeLease(pool, repo, number);
  if (!lease) return { status: 'skipped', reason: 'another triage of this issue is running' };
  let failed = false;
  try {
    const row = (
      await pool.query<{ state: WorkflowState; sensitive: boolean; needs_info_at: Date | null; auto_triage_count: number }>(
        'SELECT state, sensitive, needs_info_at, auto_triage_count FROM issue_workflow WHERE repository_id = $1 AND number = $2',
        [repo.id, number],
      )
    ).rows[0];
    const from = row?.state ?? 'backlog';
    if (!TRIAGE_STATES.includes(from)) return { status: 'skipped', reason: `the issue is ${from}` };

    const comments = await client.listIssueComments(repo.installation_id, repo.owner, repo.name, number);
    if (req.trigger === 'author_answered') {
      if (from !== 'needs_info') return { status: 'skipped', reason: 'not in needs_info' };
      if ((row?.auto_triage_count ?? 0) >= MAX_AUTO_TRIAGES) return { status: 'skipped', reason: 'automatic re-triage limit reached' };
      const since = row?.needs_info_at?.getTime() ?? 0;
      if (!comments.some((c) => isAnswer(c, issue.user?.login) && Date.parse(c.created_at) > since)) {
        return { status: 'skipped', reason: 'no new answer from the author or a collaborator' };
      }
    }

    const known = await knownIssues(pool, repo.id, number);
    const run = async (workdir: string, code: string) =>
      deps.gateway.run({ task: 'triage', data: triageData(issue, comments, known.text, code), repo: full, subject, workdir });
    const runWithoutCode = async (reason: string) => {
      const empty = await mkdtemp(join(tmpdir(), 'factory-triage-'));
      try {
        return await run(empty, `not available (${reason}). Do not use tools: judge from the text only.`);
      } finally {
        await rm(empty, { recursive: true, force: true });
      }
    };

    let outcome: RunOutcome;
    try {
      outcome = await withCheckout(client, repo, { ...deps.checkout, pool }, (co) =>
        co.status === 'ok'
          ? run(co.dir, `available: the default branch "${co.branch}" (commit ${co.commit}) is checked out in your working directory.`)
          : runWithoutCode('the repository is larger than the checkout limit'),
      );
    } catch (e) {
      if (!(e instanceof CheckoutError)) throw e;
      outcome = await runWithoutCode('the checkout failed');
    }

    // Every run that may have reached the model counts towards the re-triage limit, whatever happens
    // next (a failed run or a cancelled transition must not allow unlimited paid runs).
    if (req.trigger === 'author_answered' && outcome.status !== 'budget_exceeded' && outcome.status !== 'not_configured') {
      await pool.query('UPDATE issue_workflow SET auto_triage_count = auto_triage_count + 1 WHERE repository_id = $1 AND number = $2', [
        repo.id,
        number,
      ]);
    }

    if (outcome.status !== 'ok') {
      failed = outcome.status !== 'budget_exceeded' && outcome.status !== 'not_configured';
      await recordAudit(pool, {
        actor: 'system',
        action: 'workflow.triage.failed',
        repo: full,
        subject,
        runId: outcome.runId,
        details: { status: outcome.status, error: outcome.error ?? null, trigger: req.trigger },
      });
      return { status: 'failed', runId: outcome.runId, runStatus: outcome.status, error: outcome.error ?? outcome.status };
    }

    const output = outcome.output as TriageOutput;
    const duplicateOf = output.duplicateOf && known.numbers.has(output.duplicateOf) ? output.duplicateOf : null;
    const areas = cleanAreas(output.areas);
    const rules = sensitivityRules({
      labels: labelNames(issue.labels),
      issueType: issue.type?.name ?? null,
      title: issue.title,
      body: issue.body ?? '',
      // Every comment but the Factory's own (its questions are not a report).
      comments: comments.map((c) => c.body ?? '').filter((b) => !b.includes('<!-- factory:')),
      areas,
    });
    const sensitive = rules.sensitive || output.sensitive || row?.sensitive === true;
    const sensitiveReasons = [...rules.reasons, ...(output.sensitive ? output.sensitiveReasons.map((r) => `AI: ${r}`) : [])]
      .map((r) => mask(r).replace(/\s+/g, ' ').slice(0, 200))
      .slice(0, 10);

    const needsInfo = !output.ready || output.missing.length > 0 || duplicateOf !== null;
    let comment: string | null = null;
    let commentBlocked: string | undefined;
    if (needsInfo) {
      try {
        comment = buildNeedsInfoComment({ runId: outcome.runId, missing: output.missing, duplicateOf });
      } catch (e) {
        if (!(e instanceof CommentError)) throw e;
        // Nothing safe to ask: the issue waits for the operator at gate 1 instead.
        commentBlocked = e.message;
      }
    }
    const to: WorkflowState = comment ? 'needs_info' : 'triage';
    const base = {
      runId: outcome.runId,
      costUsd: outcome.costUsd,
      to,
      comment,
      ...(commentBlocked ? { commentBlocked } : {}),
      sensitive,
      sensitiveReasons,
      output: { ...output, duplicateOf, areas },
    };
    if (!req.publish) return { status: 'dry_run', ...base };

    if (commentBlocked) {
      await recordAudit(pool, {
        actor: 'system',
        action: 'workflow.comment.blocked',
        repo: full,
        subject,
        runId: outcome.runId,
        details: { reason: commentBlocked },
      });
    }
    const labelsNow = labelNames(issue.labels).map((l) => l.toLowerCase());
    const t = await transition(pool, client, {
      repo,
      number,
      from,
      to,
      actor: req.actor,
      runId: outcome.runId,
      reason: `triage (${req.trigger})`,
      expectedBodySha256: bodySha256(issue.body),
      ...(comment ? { comment } : {}),
      ...(sensitive && !labelsNow.includes(LABELS.sensitive) ? { addLabels: [LABELS.sensitive] } : {}),
    });
    if (t.status !== 'done') {
      // Counts as a failure: a transition that keeps being cancelled stops being retried automatically.
      failed = true;
      return { status: 'cancelled', ...base, transition: t };
    }

    const typeSource = issue.type?.name && NATIVE_TYPES.has(issue.type.name) ? 'github' : output.typeWasInferred ? 'inferred' : 'label';
    const sources = [...(rules.sensitive ? ['rule'] : []), ...(output.sensitive ? ['ai'] : [])];
    await pool.query(
      `UPDATE issue_workflow SET issue_type = $3, issue_type_source = $4,
         sensitive = sensitive OR $5,
         sensitive_sources = ARRAY(SELECT DISTINCT unnest(sensitive_sources || $6::text[]) ORDER BY 1),
         sensitive_reasons = (ARRAY(SELECT DISTINCT unnest(sensitive_reasons || $7::text[]) ORDER BY 1))[1:10],
         effort = $8, areas = $9, severity = $10, missing_fields = $11, duplicate_of = $12,
         last_triage_run_id = $13, last_triage_prompt_version = $14, last_triaged_at = now(),
         triage_count = triage_count + 1,
         triage_summary = $15, possibly_fixed_by = $16, updated_at = now()
       WHERE repository_id = $1 AND number = $2`,
      [
        repo.id,
        number,
        output.issueType,
        typeSource,
        sensitive,
        sources,
        sensitiveReasons,
        output.effort,
        areas,
        output.issueType === 'Bug' ? output.severity : null,
        output.missing.map((m) => m.field.slice(0, 60)),
        duplicateOf,
        outcome.runId,
        TASKS.triage.promptVersion,
        mask(output.summary).slice(0, 500),
        output.possiblyFixedBy ? mask(output.possiblyFixedBy).slice(0, 200) : null,
      ],
    );
    await recordAudit(pool, {
      actor: 'system',
      action: 'workflow.triage.done',
      repo: full,
      subject,
      runId: outcome.runId,
      details: { trigger: req.trigger, to, sensitive, costUsd: outcome.costUsd, commentId: t.commentId ?? null },
    });
    return { status: 'done', ...base, transition: t };
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    await releaseLease(pool, repo, number, lease, failed);
  }
}

// --- automatic triggers (RQ-9, D-3, D-9) -----------------------------------------------------------

export interface TriageCandidate {
  repositoryId: number;
  number: number;
  trigger: 'new_issue' | 'author_answered';
}

/**
 * Issues the worker should triage now:
 *   - new_issue: open issues (not PRs, not from bots) created after the repository was enabled,
 *     never triaged, not failing repeatedly;
 *   - author_answered: issues in Needs Info updated after the question, under the re-triage
 *     limit, not looked at since that update (the job checks the comments themselves).
 */
export async function triageCandidates(pool: Pool, limit: number): Promise<TriageCandidate[]> {
  const r = await pool.query<{ repository_id: string; number: number; trigger: TriageCandidate['trigger'] }>(
    `SELECT gi.repository_id, gi.number,
       CASE WHEN w.state = 'needs_info' THEN 'author_answered' ELSE 'new_issue' END AS trigger
     FROM github_issues gi
     JOIN repositories r ON r.id = gi.repository_id
     LEFT JOIN issue_workflow w ON w.repository_id = gi.repository_id AND w.number = gi.number
     WHERE r.enabled AND r.accessible AND NOT r.archived
       AND gi.state = 'open' AND NOT gi.is_pull_request
       AND (w.triage_lease_until IS NULL OR w.triage_lease_until < now())
       -- Daily cap per repository: triage runs that reached the model in 24 hours (manual ones too).
       AND (SELECT count(*) FROM agent_runs ar
            WHERE ar.task = 'triage' AND ar.repo = r.owner || '/' || r.name AND ar.started_at > now() - interval '24 hours'
              AND ar.status NOT IN ('budget_exceeded', 'not_configured', 'invalid_input', 'unknown_task', 'write_level_unavailable')
           ) < $4
       AND (
         (gi.created_at > r.enabled_at AND coalesce(gi.author_type, '') <> 'Bot'
           AND (w.repository_id IS NULL
             OR (w.state = 'backlog' AND w.triage_count = 0 AND w.triage_failures < $2
                 AND (w.last_triage_attempt_at IS NULL OR w.last_triage_attempt_at < now() - interval '1 hour'))))
         OR (w.state = 'needs_info' AND w.auto_triage_count < $3 AND w.triage_failures < $2
             AND gi.updated_at > w.needs_info_at
             AND (w.last_triage_attempt_at IS NULL OR w.last_triage_attempt_at < gi.updated_at))
       )
     ORDER BY gi.created_at
     LIMIT $1`,
    [limit, MAX_TRIAGE_FAILURES, MAX_AUTO_TRIAGES, MAX_AUTO_TRIAGES_PER_DAY],
  );
  return r.rows.map((x) => ({ repositoryId: Number(x.repository_id), number: x.number, trigger: x.trigger }));
}

/** Open issues never triaged that are older than the repository's enablement (D-3: only on demand). */
export async function backlogIssues(pool: Pool, repositoryId: number, limit: number): Promise<number[]> {
  const r = await pool.query<{ number: number }>(
    `SELECT gi.number FROM github_issues gi
     LEFT JOIN issue_workflow w ON w.repository_id = gi.repository_id AND w.number = gi.number
     WHERE gi.repository_id = $1 AND gi.state = 'open' AND NOT gi.is_pull_request
       AND (w.repository_id IS NULL OR (w.state = 'backlog' AND w.triage_count = 0))
     ORDER BY gi.created_at
     LIMIT $2`,
    [repositoryId, limit],
  );
  return r.rows.map((x) => x.number);
}
