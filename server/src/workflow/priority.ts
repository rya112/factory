// Daily prioritization (spec RF2, RNF8; plan 004, PR 3, RQ-17 to RQ-23). Computed in code, without
// AI (D-1): every criterion is a number from data the Factory already has (labels, type, reactions,
// comments, dates, and the effort, severity and sensitivity stored by the triage), and the reason
// of each one is stored with the score. GitHub only gets the band (factory:p0..p3), and only when
// it changes. Prioritization never changes the workflow state nor skips a gate (RQ-23).

import type { Actor } from '../agent/audit.ts';
import { recordAudit } from '../agent/audit.ts';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { BlockingSource, GitHubClient } from '../github/client.ts';
import { quotaBelowReserve } from '../github/rate-limit.ts';
import type { RepositoryRow } from '../github/repos.ts';
import { BAND_LABEL, type Band, bandLabelsOf } from './states.ts';
import { setPriorityBand, WorkflowError } from './transition.ts';

/** Weights of the spec (RNF8): they add up to 100. */
export const WEIGHTS = { severity: 30, impact: 25, age: 15, risk: 15, effort: 15 } as const;
export type Criterion = keyof typeof WEIGHTS;
/** Criteria in the order of the spec (jsonb does not keep key order). */
export const CRITERIA = Object.keys(WEIGHTS) as Criterion[];

/** Lowest score of each band (RNF8). */
const BAND_FLOORS: readonly [Band, number][] = [
  ['p0', 80],
  ['p1', 60],
  ['p2', 35],
  ['p3', 0],
];

/** Days without an update after which an issue of each band is "stalled" (RNF8). */
export const STALLED_DAYS: Readonly<Record<Band, number>> = { p0: 2, p1: 7, p2: 30, p3: 90 };

/** Local hour (instance TZ) from which the daily run happens (RNF8: 06:00). */
export const PRIORITY_HOUR = 6;

/** Age that earns the full age points. */
const FULL_AGE_DAYS = 180;
/** An issue touching this many code areas is riskier to leave alone. */
const WIDE_AREAS = 5;

const DAY_MS = 86_400_000;

export interface PriorityInput {
  labels: readonly string[];
  /** Native issue type name on GitHub. */
  nativeType: string | null;
  /** Type, severity, effort and sensitivity stored by the triage (null when never triaged). */
  triagedType: 'Bug' | 'Feature' | 'Task' | null;
  severity: 'critical' | 'high' | 'medium' | 'low' | null;
  effort: 'S' | 'M' | 'L' | null;
  sensitive: boolean;
  areas: readonly string[];
  reactions: number;
  comments: number;
  createdAt: Date;
}

export interface Component {
  points: number;
  max: number;
  reason: string;
}

export interface Score {
  score: number;
  band: Band;
  components: Record<Criterion, Component>;
}

const SEVERITY_POINTS = { critical: 30, high: 24, medium: 18, low: 10 } as const;
const EFFORT_POINTS = { S: 15, M: 9, L: 3 } as const;
const SECURITY_LABELS = new Set(['security', 'factory:sensitive']);

function typeOf(i: PriorityInput): 'Bug' | 'Feature' | 'Task' | null {
  if (i.triagedType) return i.triagedType;
  if (i.nativeType === 'Bug' || i.nativeType === 'Feature' || i.nativeType === 'Task') return i.nativeType;
  const labels = i.labels.map((l) => l.toLowerCase());
  if (labels.includes('bug')) return 'Bug';
  if (labels.some((l) => l === 'enhancement' || l === 'feature')) return 'Feature';
  if (labels.some((l) => l === 'task' || l === 'chore')) return 'Task';
  return null;
}

export function bandOf(score: number): Band {
  for (const [band, floor] of BAND_FLOORS) if (score >= floor) return band;
  return 'p3';
}

export function scoreIssue(i: PriorityInput, now: Date): Score {
  const labels = i.labels.map((l) => l.toLowerCase());
  const security = labels.includes('security') || /secur|vulnerab/i.test(i.nativeType ?? '');
  const type = typeOf(i);

  let severity: Component;
  if (security) severity = { points: 30, max: 30, reason: 'security issue' };
  else if (type === 'Bug' && i.severity) severity = { points: SEVERITY_POINTS[i.severity], max: 30, reason: `bug, severity ${i.severity}` };
  else if (type === 'Bug') severity = { points: 18, max: 30, reason: 'bug, severity unknown' };
  else if (type === 'Feature') severity = { points: 12, max: 30, reason: 'feature' };
  else if (type === 'Task') severity = { points: 8, max: 30, reason: 'task' };
  else severity = { points: 15, max: 30, reason: 'type unknown (neutral)' };

  const engagement = Math.max(0, i.reactions) + Math.max(0, i.comments);
  const impact = {
    points: Math.min(25, Math.round(5 * Math.log2(1 + engagement))),
    max: 25,
    reason: `${i.reactions} reaction${i.reactions === 1 ? '' : 's'}, ${i.comments} comment${i.comments === 1 ? '' : 's'}`,
  };

  const days = Math.max(0, Math.floor((now.getTime() - i.createdAt.getTime()) / DAY_MS));
  const age = {
    points: Math.min(15, Math.round((15 * days) / FULL_AGE_DAYS)),
    max: 15,
    reason: `open for ${days} day${days === 1 ? '' : 's'}`,
  };

  let risk: Component;
  if (i.sensitive || labels.some((l) => SECURITY_LABELS.has(l))) risk = { points: 15, max: 15, reason: 'sensitive' };
  else if (i.areas.length >= WIDE_AREAS) risk = { points: 8, max: 15, reason: `touches ${i.areas.length} code areas` };
  else risk = { points: 0, max: 15, reason: 'not sensitive' };

  const effort = i.effort
    ? { points: EFFORT_POINTS[i.effort], max: 15, reason: `effort ${i.effort}` }
    : { points: 8, max: 15, reason: 'effort unknown (neutral)' };

  const components = { severity, impact, age, risk, effort };
  const score = Math.max(
    0,
    Math.min(
      100,
      Object.values(components).reduce((s, c) => s + c.points, 0),
    ),
  );
  return { score, band: bandOf(score), components };
}

export function isStalled(band: Band, updatedAt: Date, now: Date): boolean {
  return now.getTime() - updatedAt.getTime() > STALLED_DAYS[band] * DAY_MS;
}

/** Date (YYYY-MM-DD) and hour in a time zone. */
export function localDay(now: Date, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

// --- the run ---------------------------------------------------------------------------------------

export interface PrioritizeOptions {
  trigger: 'daily' | 'manual';
  actor: Actor;
  /** Apply the bands even with auto_reorder off (the operator confirms the suggestion). */
  confirm?: boolean;
  now?: Date;
}

export interface RankedIssue {
  number: number;
  title: string;
  score: number;
  band: Band;
  rank: number | null;
  blockedReasons: string[];
  stalled: boolean;
  components: Record<Criterion, Component>;
}

export type PrioritizeResult =
  | { status: 'deferred'; reason: string }
  | {
      status: 'done';
      runId: number;
      mode: 'applied' | 'suggested';
      /** Why the run only suggested: auto-reorder off, or the first run of the repository (never applied before). */
      suggestedBecause: 'auto_reorder_off' | 'first_run' | null;
      blockingSource: BlockingSource;
      issues: RankedIssue[];
      labelsChanged: number;
      labelsPending: number;
      /** Band changes not written because the quota fell below the reserve: the day is not done yet. */
      labelsDeferredByQuota: number;
      errors: string[];
    };

interface IssueRow {
  number: number;
  title: string;
  labels: string[];
  native_type: string | null;
  reactions: number;
  comments: number;
  created_at: Date;
  updated_at: Date;
  issue_type: PriorityInput['triagedType'];
  severity: PriorityInput['severity'];
  effort: PriorityInput['effort'];
  sensitive: boolean | null;
  areas: string[] | null;
}

export async function autoReorder(pool: Pool, repositoryId: number): Promise<boolean> {
  const r = await pool.query<{ auto_reorder: boolean }>('SELECT auto_reorder FROM repository_settings WHERE repository_id = $1', [
    repositoryId,
  ]);
  return r.rows[0]?.auto_reorder ?? true;
}

export async function prioritizeRepository(
  pool: Pool,
  client: GitHubClient,
  repo: RepositoryRow,
  opts: PrioritizeOptions,
): Promise<PrioritizeResult> {
  const now = opts.now ?? new Date();
  const full = `${repo.owner}/${repo.name}`;
  const fresh = await pool.query<{ ok: boolean }>('SELECT enabled AND accessible AND NOT archived AS ok FROM repositories WHERE id = $1', [
    repo.id,
  ]);
  if (!fresh.rows[0]?.ok) throw new WorkflowError(`${full} is not enabled`);
  // Not urgent (RF9): waits while the installation quota is below the reserve.
  if (quotaBelowReserve(client.rateLimits, repo.installation_id))
    return { status: 'deferred', reason: 'installation quota below the reserve' };

  // The first run of a repository writes a band on most open issues at once: it is only a
  // suggestion until the operator confirms it, like a run with auto-reorder off.
  const auto = await autoReorder(pool, repo.id);
  const appliedBefore = (await pool.query("SELECT 1 FROM priority_runs WHERE repository_id = $1 AND mode = 'applied' LIMIT 1", [repo.id]))
    .rowCount;
  const suggestedBecause = opts.confirm ? null : !auto ? 'auto_reorder_off' : !appliedBefore ? 'first_run' : null;
  const mode = suggestedBecause ? 'suggested' : 'applied';
  const blocks = await client.openIssueBlocks(repo.installation_id, repo.owner, repo.name);
  const blockedBy = new Map<number, string[]>();
  for (const b of blocks.items) {
    const reasons = [
      ...(b.openBlockers ? [`blocked by ${b.openBlockers} open issue${b.openBlockers === 1 ? '' : 's'}`] : []),
      ...(b.openSubIssues ? [`waits for ${b.openSubIssues} open sub-issue${b.openSubIssues === 1 ? '' : 's'}`] : []),
    ];
    if (reasons.length) blockedBy.set(b.number, reasons);
  }

  // The queue: open issues in backlog, triage, needs_info and ready (rejected stays out).
  const rows = (
    await pool.query<IssueRow>(
      `SELECT gi.number, gi.title, gi.labels, gi.issue_type AS native_type, gi.reactions, gi.comments, gi.created_at, gi.updated_at,
         w.issue_type, w.severity, w.effort, w.sensitive, w.areas
       FROM github_issues gi
       LEFT JOIN issue_workflow w ON w.repository_id = gi.repository_id AND w.number = gi.number
       WHERE gi.repository_id = $1 AND gi.state = 'open' AND NOT gi.is_pull_request AND coalesce(w.state, 'backlog') <> 'rejected'
       ORDER BY gi.number`,
      [repo.id],
    )
  ).rows;

  const scored = rows.map((r) => {
    const s = scoreIssue(
      {
        labels: r.labels,
        nativeType: r.native_type,
        triagedType: r.issue_type,
        severity: r.severity,
        effort: r.effort,
        sensitive: r.sensitive === true,
        areas: r.areas ?? [],
        reactions: r.reactions,
        comments: r.comments,
        createdAt: r.created_at,
      },
      now,
    );
    return { row: r, ...s, blockedReasons: blockedBy.get(r.number) ?? [], stalled: isStalled(s.band, r.updated_at, now) };
  });
  // Blocked issues stay out of the order (RF2: a blocked issue does not rise).
  const ordered = scored
    .filter((s) => !s.blockedReasons.length)
    .sort((a, b) => b.score - a.score || a.row.created_at.getTime() - b.row.created_at.getTime() || a.row.number - b.row.number);
  const rankOf = new Map(ordered.map((s, i) => [s.row.number, i + 1]));
  const issues: RankedIssue[] = [...ordered, ...scored.filter((s) => s.blockedReasons.length)].map((s) => ({
    number: s.row.number,
    title: s.row.title,
    score: s.score,
    band: s.band,
    rank: rankOf.get(s.row.number) ?? null,
    blockedReasons: s.blockedReasons,
    stalled: s.stalled,
    components: s.components,
  }));

  const runId = (
    await pool.query<{ id: string }>(
      'INSERT INTO priority_runs (repository_id, trigger, mode, blocking_source) VALUES ($1, $2, $3, $4) RETURNING id',
      [repo.id, opts.trigger, mode, blocks.source],
    )
  ).rows[0]?.id;
  const run = Number(runId);
  if (issues.length) {
    await pool.query(
      `INSERT INTO priority_scores (run_id, repository_id, number, score, band, rank, blocked, blocked_reasons, stalled, components)
       SELECT $1, $2, x.number, x.score, x.band, x.rank, x.blocked, x.blocked_reasons, x.stalled, x.components
       FROM jsonb_to_recordset($3::jsonb) AS x(number int, score smallint, band text, rank int, blocked boolean,
         blocked_reasons text[], stalled boolean, components jsonb)`,
      [
        run,
        repo.id,
        JSON.stringify(
          issues.map((i) => ({
            number: i.number,
            score: i.score,
            band: i.band,
            rank: i.rank,
            blocked: i.blockedReasons.length > 0,
            blocked_reasons: i.blockedReasons,
            stalled: i.stalled,
            components: i.components,
          })),
        ),
      ],
    );
  }

  let labelsChanged = 0;
  let labelsPending = 0;
  let labelsDeferredByQuota = 0;
  const errors: string[] = [];
  if (mode === 'applied') {
    // Bands: only for issues in the order, and only where the label on GitHub differs (RQ-19).
    // Blocked issues keep the band they have.
    const labelsOf = new Map(rows.map((r) => [r.number, r.labels]));
    const bandOk = (i: RankedIssue) => {
      const present = bandLabelsOf(labelsOf.get(i.number) ?? []).map((l) => l.toLowerCase());
      return present.length === 1 && present[0] === BAND_LABEL[i.band];
    };
    // priority_band mirrors the label: recorded here when GitHub already shows the right band,
    // and by setPriorityBand when it writes one.
    await pool.query(
      `INSERT INTO issue_workflow (repository_id, number, priority_score, priority_rank, priority_blocked, priority_stalled,
         priority_band, prioritized_at)
       SELECT $1, x.number, x.score, x.rank, x.blocked, x.stalled, CASE WHEN x.band_ok THEN x.band END, now()
       FROM jsonb_to_recordset($2::jsonb) AS x(number int, score smallint, rank int, blocked boolean, stalled boolean,
         band text, band_ok boolean)
       ON CONFLICT (repository_id, number) DO UPDATE SET priority_score = EXCLUDED.priority_score,
         priority_rank = EXCLUDED.priority_rank, priority_blocked = EXCLUDED.priority_blocked,
         priority_stalled = EXCLUDED.priority_stalled,
         priority_band = coalesce(EXCLUDED.priority_band, issue_workflow.priority_band),
         prioritized_at = EXCLUDED.prioritized_at, updated_at = now()`,
      [
        repo.id,
        JSON.stringify(
          issues.map((i) => ({
            number: i.number,
            score: i.score,
            rank: i.rank,
            blocked: i.blockedReasons.length > 0,
            stalled: i.stalled,
            band: i.band,
            band_ok: i.rank !== null && bandOk(i),
          })),
        ),
      ],
    );
    // Issues that left the queue (rejected, closed) keep no rank or score of an old run.
    await pool.query(
      `UPDATE issue_workflow SET priority_score = NULL, priority_rank = NULL, priority_blocked = false, priority_stalled = false,
         updated_at = now()
       WHERE repository_id = $1 AND NOT (number = ANY($2::int[])) AND (priority_score IS NOT NULL OR priority_rank IS NOT NULL)`,
      [repo.id, issues.map((i) => i.number)],
    );
    for (const i of issues) {
      if (i.rank === null || bandOk(i)) continue;
      if (quotaBelowReserve(client.rateLimits, repo.installation_id)) {
        labelsPending++;
        labelsDeferredByQuota++;
        continue;
      }
      try {
        const r = await setPriorityBand(pool, client, { repo, number: i.number, band: i.band, actor: opts.actor, runId: run });
        if (r.status === 'done') labelsChanged++;
        else if (r.status === 'cancelled') labelsPending++;
      } catch (e) {
        labelsPending++;
        if (errors.length < 5) errors.push(`#${i.number}: ${mask((e as Error).message).slice(0, 200)}`);
      }
    }
  }

  const blocked = issues.filter((i) => i.rank === null).length;
  const stalled = issues.filter((i) => i.stalled).length;
  await pool.query(
    `UPDATE priority_runs SET issues = $2, blocked = $3, stalled = $4, labels_changed = $5, labels_pending = $6, finished_at = now()
     WHERE id = $1`,
    [run, issues.length, blocked, stalled, labelsChanged, labelsPending],
  );
  await recordAudit(pool, {
    actor: opts.actor,
    action: 'workflow.prioritized',
    repo: full,
    details: {
      priorityRun: run,
      trigger: opts.trigger,
      mode,
      ...(suggestedBecause ? { suggestedBecause } : {}),
      blockingSource: blocks.source,
      issues: issues.length,
      blocked,
      stalled,
      labelsChanged,
      labelsPending,
    },
  });
  return {
    status: 'done',
    runId: run,
    mode,
    suggestedBecause,
    blockingSource: blocks.source,
    issues,
    labelsChanged,
    labelsPending,
    labelsDeferredByQuota,
    errors,
  };
}

// --- daily schedule (RQ-20) ------------------------------------------------------------------------

/** Repositories whose daily run is due: from 06:00 in the instance TZ, once per local day. */
export async function dueForPrioritization(pool: Pool, now: Date, timeZone: string): Promise<{ repos: RepositoryRow[]; day: string }> {
  const { date, hour } = localDay(now, timeZone);
  if (hour < PRIORITY_HOUR) return { repos: [], day: date };
  const r = await pool.query<RepositoryRow>(
    `SELECT * FROM repositories WHERE enabled AND accessible AND NOT archived
       AND (last_prioritized_on IS NULL OR last_prioritized_on < $1::date)
     ORDER BY id`,
    [date],
  );
  return { repos: r.rows, day: date };
}

export async function markPrioritized(pool: Pool, repositoryId: number, day: string): Promise<void> {
  await pool.query('UPDATE repositories SET last_prioritized_on = $2::date WHERE id = $1', [repositoryId, day]);
}

export async function setAutoReorder(pool: Pool, repositoryId: number, on: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO repository_settings (repository_id, auto_reorder) VALUES ($1, $2)
     ON CONFLICT (repository_id) DO UPDATE SET auto_reorder = EXCLUDED.auto_reorder, updated_at = now()`,
    [repositoryId, on],
  );
}

/** The latest run of a repository with its order (for `issues queue`). */
export async function latestQueue(
  pool: Pool,
  repositoryId: number,
): Promise<{ run: { id: number; mode: string; started_at: Date; blocking_source: string } | null; rows: RankedIssue[] }> {
  const run = (
    await pool.query<{ id: string; mode: string; started_at: Date; blocking_source: string }>(
      'SELECT id, mode, started_at, blocking_source FROM priority_runs WHERE repository_id = $1 ORDER BY id DESC LIMIT 1',
      [repositoryId],
    )
  ).rows[0];
  if (!run) return { run: null, rows: [] };
  const rows = (
    await pool.query<{
      number: number;
      title: string | null;
      score: number;
      band: Band;
      rank: number | null;
      blocked_reasons: string[];
      stalled: boolean;
      components: Record<Criterion, Component>;
    }>(
      `SELECT ps.number, gi.title, ps.score, ps.band, ps.rank, ps.blocked_reasons, ps.stalled, ps.components
       FROM priority_scores ps LEFT JOIN github_issues gi ON gi.repository_id = ps.repository_id AND gi.number = ps.number
       WHERE ps.run_id = $1 ORDER BY ps.rank NULLS LAST, ps.score DESC, ps.number`,
      [run.id],
    )
  ).rows;
  return {
    run: { ...run, id: Number(run.id) },
    rows: rows.map((r) => ({
      number: r.number,
      title: r.title ?? '',
      score: r.score,
      band: r.band,
      rank: r.rank,
      blockedReasons: r.blocked_reasons,
      stalled: r.stalled,
      components: r.components,
    })),
  };
}
