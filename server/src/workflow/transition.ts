// Safe state transition (spec section 4; plan 004, RQ-4, RQ-7). Collaborators can change labels or
// close the issue directly on GitHub, so every transition:
//   0. refuses repositories that are not enabled;
//   1. locks the issue locally (one transition at a time per issue, advisory lock);
//   2. checks that the local state is the one the caller expects;
//   3. re-reads the issue on GitHub (no ETag) and stores what it sees;
//   4. cancels if the issue is closed, gone, a PR, or its factory:* state labels are not the
//      expected ones; the local state then follows GitHub, except that a label never stands in
//      for gate 1 (factory:ready) and rejected stays terminal;
//   5. only then writes: adds the new label, removes the old one, publishes the comment if any.
// Every GitHub write is audited at once (autocommit), so a later failure cannot erase the record
// of what was already written. The priority band label (setPriorityBand, at the end) follows the
// same rules but never touches the state.

import { createHash } from 'node:crypto';
import type pg from 'pg';
import { type Actor, recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import { type GitHubClient, GitHubError, type Issue } from '../github/client.ts';
import { LABELS } from '../github/labels.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { labelNames, upsertIssue } from '../github/sync.ts';
import {
  BAND_LABEL,
  BANDS,
  type Band,
  bandLabelsOf,
  canTransition,
  PLAN_STATES,
  STATE_LABEL,
  stateFromLabels,
  type WorkflowState,
} from './states.ts';

/** Pre-gate states a label set by anyone on GitHub may move the issue to (never a gate decision). */
const ADOPTABLE: readonly (WorkflowState | 'conflict')[] = ['backlog', 'triage', 'needs_info'];

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowError';
  }
}

export interface TransitionRequest {
  repo: RepositoryRow;
  number: number;
  /** State the caller believes the issue is in; anything else cancels the transition. */
  from: WorkflowState;
  to: WorkflowState;
  actor: Actor;
  runId?: string | null;
  /** Short reason kept in the audit trail. */
  reason?: string;
  /** Final text of a comment to publish after the labels (already built and sanitized by the caller). */
  comment?: string;
  /**
   * SHA-256 of the issue body the caller based its decision on (e.g. the triage). If the body on
   * GitHub differs now, the transition is cancelled (content_changed) and nothing is published.
   */
  expectedBodySha256?: string;
  /** Labels to add or remove besides the state label: only factory:sensitive. */
  addLabels?: readonly SideLabel[];
  removeLabels?: readonly SideLabel[];
}

/** Labels a transition may set besides the state label. */
export const SIDE_LABELS = [LABELS.sensitive] as const;
export type SideLabel = (typeof SIDE_LABELS)[number];

export function bodySha256(body: string | null | undefined): string {
  return createHash('sha256')
    .update(body ?? '')
    .digest('hex');
}

export type CancelReason =
  | 'state_changed'
  | 'gone'
  | 'pull_request'
  | 'closed'
  | 'locked'
  | 'labels_changed'
  | 'labels_conflict'
  | 'content_changed';

export type TransitionResult =
  | { status: 'done'; state: WorkflowState; commentId?: number }
  | { status: 'cancelled'; reason: CancelReason; state: WorkflowState | 'conflict' };

/** Current workflow state of an issue (backlog when the Factory never touched it). */
export async function workflowState(pool: Pool, repositoryId: number, number: number): Promise<WorkflowState> {
  const r = await pool.query<{ state: WorkflowState }>('SELECT state FROM issue_workflow WHERE repository_id = $1 AND number = $2', [
    repositoryId,
    number,
  ]);
  return r.rows[0]?.state ?? 'backlog';
}

export async function transition(pool: Pool, client: GitHubClient, req: TransitionRequest): Promise<TransitionResult> {
  const { repo, number, from, to } = req;
  // from === to: same state, only side labels and/or a comment (e.g. a new triage of a triaged issue).
  if (from === to ? from === 'rejected' : !canTransition(from, to)) {
    throw new WorkflowError(`transition ${from} -> ${to} is not allowed`);
  }
  for (const l of [...(req.addLabels ?? []), ...(req.removeLabels ?? [])]) {
    if (!(SIDE_LABELS as readonly string[]).includes(l)) throw new WorkflowError(`label ${l} cannot be set by a transition`);
  }
  const full = await assertWritable(pool, repo, number);
  const subject = `#${number}`;
  const base = { repo: full, subject, runId: req.runId ?? null };

  // The local copy must exist for the foreign key; fetch it if the poll has not yet.
  const known = await pool.query('SELECT 1 FROM github_issues WHERE repository_id = $1 AND number = $2', [repo.id, number]);
  if (!known.rowCount) {
    const first = await readIssue(client, repo, number);
    if (first === 'gone') return { status: 'cancelled', reason: 'gone', state: from };
    await upsertIssue(pool, repo.id, first);
  }

  let wrote = false;
  return withIssueLock(pool, repo, number, async (c) => {
    try {
      const current =
        (
          await c.query<{ state: WorkflowState }>('SELECT state FROM issue_workflow WHERE repository_id = $1 AND number = $2', [
            repo.id,
            number,
          ])
        ).rows[0]?.state ?? 'backlog';

      const cancel = async (reason: CancelReason, state: WorkflowState | 'conflict', details: Record<string, unknown> = {}) => {
        await recordAudit(c, {
          ...base,
          actor: req.actor,
          action: 'workflow.transition.cancelled',
          details: { from, to, reason, current: state, ...details },
        });
        return { status: 'cancelled' as const, reason, state };
      };

      if (current !== from) return await cancel('state_changed', current);

      const issue = await readIssue(client, repo, number);
      if (issue === 'gone') return await cancel('gone', current);
      await upsertIssue(c, repo.id, issue);
      if (issue.pull_request !== undefined) return await cancel('pull_request', current);
      if (issue.state !== 'open') return await cancel('closed', current);
      if (issue.locked) return await cancel('locked', current);
      if (req.expectedBodySha256 !== undefined && bodySha256(issue.body) !== req.expectedBodySha256) {
        return await cancel('content_changed', current);
      }

      const labels = labelNames(issue.labels);
      const onGitHub = stateFromLabels(labels);
      if (onGitHub === 'conflict') return await cancel('labels_conflict', 'conflict', { labels });
      if (onGitHub !== from) {
        // GitHub wins, except where a label would stand in for a human decision: anyone with triage
        // permission can add factory:ready (gate 1) or factory:planning / plan-review / plan-approved
        // (gate 2 is only the merge of the plan PR), so those are never adopted (plan 005, RQ-6).
        // rejected only stops work, so it is followed from any state; the pre-gate states are not
        // followed once the issue has a plan. rejected stays terminal. Other divergences are only
        // recorded, for the operator to resolve.
        const adopt =
          current !== 'rejected' && (onGitHub === 'rejected' || (ADOPTABLE.includes(onGitHub) && !PLAN_STATES.includes(current)));
        if (adopt) await setState(c, repo.id, number, onGitHub);
        return await cancel('labels_changed', adopt ? onGitHub : current, { labels, onGitHub, adopted: adopt });
      }

      // Writes: add first, then remove, so a failure in between never leaves the issue without a state.
      const add = from === to ? null : STATE_LABEL[to];
      const remove = from === to ? null : STATE_LABEL[from];
      const lowerNow = labels.map((l) => l.toLowerCase());
      const sideAdd = (req.addLabels ?? []).filter((l) => !lowerNow.includes(l));
      const sideRemove = (req.removeLabels ?? []).filter((l) => lowerNow.includes(l));
      const writeAudit = (action: string, details: Record<string, unknown>) =>
        recordAudit(c, { ...base, actor: req.actor, action, details });
      const toAdd = [...(add ? [add] : []), ...sideAdd];
      if (toAdd.length) {
        wrote = true;
        await client.addIssueLabels(repo.installation_id, repo.owner, repo.name, number, toAdd);
        for (const label of toAdd) await writeAudit('github.write.label_added', { label });
      }
      for (const label of [...(remove ? [remove] : []), ...sideRemove]) {
        wrote = true;
        if (await client.removeIssueLabel(repo.installation_id, repo.owner, repo.name, number, label)) {
          await writeAudit('github.write.label_removed', { label });
        }
      }
      let commentId: number | undefined;
      if (req.comment !== undefined) {
        wrote = true;
        const posted = await client.createIssueComment(repo.installation_id, repo.owner, repo.name, number, req.comment);
        commentId = posted.id;
        await writeAudit('github.write.comment_created', { commentId: posted.id, url: posted.html_url, length: req.comment.length });
      }

      const dropped = new Set<string>([...(remove ? [remove] : []), ...sideRemove]);
      const newLabels = [...labels.filter((l) => !dropped.has(l.toLowerCase())), ...toAdd.filter((l) => !lowerNow.includes(l))];
      await c.query('BEGIN');
      try {
        await c.query('UPDATE github_issues SET labels = $3, synced_at = now() WHERE repository_id = $1 AND number = $2', [
          repo.id,
          number,
          newLabels,
        ]);
        // A new question restarts the wait: only answers after it count (one answer, one re-triage).
        await setState(c, repo.id, number, to, to === 'needs_info' && commentId !== undefined);
        await recordAudit(c, {
          ...base,
          actor: req.actor,
          action: 'workflow.transition',
          details: {
            from,
            to,
            ...(req.reason ? { reason: req.reason } : {}),
            ...(commentId ? { commentId } : {}),
            ...(sideAdd.length ? { added: sideAdd } : {}),
            ...(sideRemove.length ? { removed: sideRemove } : {}),
          },
        });
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
      return { status: 'done', state: to, ...(commentId ? { commentId } : {}) };
    } catch (err) {
      if (wrote) {
        // Part of the change may be on GitHub already: the next transition re-reads it and cancels if it diverged.
        await recordAudit(c, {
          ...base,
          actor: req.actor,
          action: 'workflow.transition.failed',
          details: { from, to, error: mask((err as Error).message).slice(0, 500) },
        }).catch(() => {});
      }
      throw err;
    }
  });
}

/** The Factory writes only to repositories the operator enabled and the App can still reach. */
export async function assertWritable(pool: Pool, repo: RepositoryRow, number: number): Promise<string> {
  if (!Number.isSafeInteger(number) || number < 1) throw new WorkflowError('invalid issue number');
  const full = `${repo.owner}/${repo.name}`;
  const fresh = await pool.query<{ ok: boolean }>('SELECT enabled AND accessible AND NOT archived AS ok FROM repositories WHERE id = $1', [
    repo.id,
  ]);
  if (!fresh.rows[0]?.ok) throw new WorkflowError(`${full} is not enabled`);
  return full;
}

/**
 * One write per issue at a time (state transitions and priority bands alike): a session advisory
 * lock on a single connection, with no transaction and no row lock held across the HTTP calls (the
 * poller is never blocked). Each statement commits on its own, so audit events of writes already
 * made survive any failure.
 */
async function withIssueLock<T>(pool: Pool, repo: RepositoryRow, number: number, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1::int, $2::int)', [repo.id, number]);
    return await fn(c);
  } finally {
    await c.query('SELECT pg_advisory_unlock($1::int, $2::int)', [repo.id, number]).catch(() => {});
    c.release();
  }
}

async function readIssue(client: GitHubClient, repo: RepositoryRow, number: number): Promise<Issue | 'gone'> {
  try {
    return await client.getIssue(repo.installation_id, repo.owner, repo.name, number);
  } catch (e) {
    // 404: deleted or never existed; 410: deleted. A transferred issue answers 301, which the
    // client refuses to follow: that is an error, never a write somewhere else.
    if (e instanceof GitHubError && (e.status === 404 || e.status === 410)) return 'gone';
    throw e;
  }
}

async function setState(
  db: Pick<Pool, 'query'>,
  repositoryId: number,
  number: number,
  state: WorkflowState,
  askedAgain = false,
): Promise<void> {
  await db.query(
    `INSERT INTO issue_workflow (repository_id, number, state, needs_info_at)
     VALUES ($1, $2, $3, CASE WHEN $3 = 'needs_info' THEN now() END)
     ON CONFLICT (repository_id, number) DO UPDATE SET state = EXCLUDED.state,
       needs_info_at = CASE WHEN EXCLUDED.state = 'needs_info' AND (issue_workflow.state <> 'needs_info' OR $4) THEN now()
                            ELSE issue_workflow.needs_info_at END,
       state_changed_at = CASE WHEN issue_workflow.state <> EXCLUDED.state THEN now() ELSE issue_workflow.state_changed_at END,
       updated_at = now()`,
    [repositoryId, number, state, askedAgain],
  );
}

// --- priority band (plan 004, PR 3, RQ-19, RQ-23) ---------------------------------------------------

export type BandResult =
  | { status: 'done'; added: boolean; removed: string[] }
  | { status: 'unchanged' }
  | { status: 'cancelled'; reason: 'gone' | 'pull_request' | 'closed' | 'locked' | 'rejected' };

/**
 * Writes the priority band of an issue: adds factory:pN and removes any other band label. Like a
 * transition, it runs under the issue lock and re-reads the issue on GitHub first; it never
 * changes the workflow state (RQ-23) and writes nothing when the band on GitHub is already right.
 */
export async function setPriorityBand(
  pool: Pool,
  client: GitHubClient,
  req: { repo: RepositoryRow; number: number; band: Band; actor: Actor; runId?: number },
): Promise<BandResult> {
  const { repo, number, band } = req;
  if (!BANDS.includes(band)) throw new WorkflowError('invalid band');
  const full = await assertWritable(pool, repo, number);
  const base = { repo: full, subject: `#${number}`, actor: req.actor };
  const details = req.runId !== undefined ? { priorityRun: req.runId } : {};

  return withIssueLock(pool, repo, number, async (c) => {
    const state = (
      await c.query<{ state: WorkflowState }>('SELECT state FROM issue_workflow WHERE repository_id = $1 AND number = $2', [
        repo.id,
        number,
      ])
    ).rows[0]?.state;
    if (state === 'rejected') return { status: 'cancelled', reason: 'rejected' };

    const issue = await readIssue(client, repo, number);
    if (issue === 'gone') return { status: 'cancelled', reason: 'gone' };
    await upsertIssue(c, repo.id, issue);
    if (issue.pull_request !== undefined) return { status: 'cancelled', reason: 'pull_request' };
    if (issue.state !== 'open') return { status: 'cancelled', reason: 'closed' };
    if (issue.locked) return { status: 'cancelled', reason: 'locked' };

    const labels = labelNames(issue.labels);
    const want = BAND_LABEL[band];
    const present = bandLabelsOf(labels);
    const toRemove = present.filter((l) => l.toLowerCase() !== want);
    const add = !present.some((l) => l.toLowerCase() === want);
    if (!add && !toRemove.length) {
      await setBand(c, repo.id, number, band);
      return { status: 'unchanged' };
    }
    // Add first, then remove: a failure in between leaves two bands, never none; the next run fixes it.
    if (add) {
      await client.addIssueLabels(repo.installation_id, repo.owner, repo.name, number, [want]);
      await recordAudit(c, { ...base, action: 'github.write.label_added', details: { label: want, ...details } });
    }
    const removed: string[] = [];
    for (const label of toRemove) {
      if (await client.removeIssueLabel(repo.installation_id, repo.owner, repo.name, number, label.toLowerCase())) {
        removed.push(label.toLowerCase());
        await recordAudit(c, { ...base, action: 'github.write.label_removed', details: { label: label.toLowerCase(), ...details } });
      }
    }
    const dropped = new Set(toRemove.map((l) => l.toLowerCase()));
    const newLabels = [...labels.filter((l) => !dropped.has(l.toLowerCase())), ...(add ? [want] : [])];
    await c.query('UPDATE github_issues SET labels = $3, synced_at = now() WHERE repository_id = $1 AND number = $2', [
      repo.id,
      number,
      newLabels,
    ]);
    await setBand(c, repo.id, number, band);
    return { status: 'done', added: add, removed };
  });
}

async function setBand(db: Pick<Pool, 'query'>, repositoryId: number, number: number, band: Band): Promise<void> {
  await db.query(
    `INSERT INTO issue_workflow (repository_id, number, priority_band) VALUES ($1, $2, $3)
     ON CONFLICT (repository_id, number) DO UPDATE SET priority_band = EXCLUDED.priority_band, updated_at = now()`,
    [repositoryId, number, band],
  );
}
