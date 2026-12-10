// Issue triage and gate 1 from the command line, until the interface exists (plan 004, RQ-9, RQ-14, D-3, D-4).
//   npm run issues -- list owner/name
//   npm run issues -- triage owner/name#N [--dry-run]
//   npm run issues -- triage-backlog owner/name --limit N [--dry-run]
//   npm run issues -- ready owner/name#N [--no-plan]
//   npm run issues -- needs-info owner/name#N "<text>"
//   npm run issues -- reject owner/name#N
//   npm run issues -- unmark-sensitive owner/name#N
//   npm run issues -- prioritize owner/name [--confirm]
//   npm run issues -- queue owner/name
//   npm run issues -- plan-approve owner/name#N
// In Docker: docker compose run --rm worker node server/src/cli/issues.ts <command>

import { loadAgentConfig } from '../agent/config.ts';
import { createGateway } from '../agent/runtime.ts';
import { loadConfig } from '../config/config.ts';
import { assertSchemaCurrent } from '../db/migrator.ts';
import { createPool, type Pool } from '../db/pool.ts';
import { GitHubClient } from '../github/client.ts';
import { loadGitHubConfig } from '../github/config.ts';
import { findRepository, RepositoryError, type RepositoryRow } from '../github/repos.ts';
import { askForInfo, markReady, reject, unmarkSensitive } from '../workflow/gate.ts';
import { confirmPlanGate } from '../workflow/plan-gate.ts';
import { CRITERIA, latestQueue, type PrioritizeResult, prioritizeRepository, type RankedIssue } from '../workflow/priority.ts';
import type { TransitionResult } from '../workflow/transition.ts';
import { backlogIssues, type TriageDeps, type TriageResult, triageIssue } from '../workflow/triage.ts';
import { printable } from './printable.ts';

const USAGE = `usage: issues list <owner/name>
       issues triage <owner/name#N> [--dry-run]
       issues triage-backlog <owner/name> --limit <N> [--dry-run]
       issues ready <owner/name#N> [--no-plan]
       issues reject | unmark-sensitive <owner/name#N>
       issues needs-info <owner/name#N> "<text>"
       issues prioritize <owner/name> [--confirm]
       issues queue <owner/name>
       issues plan-approve <owner/name#N>`;

/** Most issues one triage-backlog call may triage (each one is a paid AI run). */
export const MAX_BACKLOG_LIMIT = 50;

function parseIssueRef(ref: string | undefined): { repo: string; number: number } {
  const m = /^([^#\s]+)#(\d{1,10})$/.exec(ref ?? '');
  if (!m) throw new RepositoryError('issue must be written as owner/name#N');
  return { repo: m[1] as string, number: Number(m[2]) };
}

export interface CliDeps {
  pool: Pool;
  client: GitHubClient;
  triage: () => TriageDeps;
  print: (line: string) => void;
}

function describeTransition(t: TransitionResult): string {
  return t.status === 'done' ? `now ${t.state}` : `cancelled (${t.reason}; state on record: ${t.state})`;
}

function describeTriage(n: number, r: TriageResult): string[] {
  if (r.status === 'skipped') return [`#${n}: skipped (${r.reason})`];
  if (r.status === 'failed') return [`#${n}: failed (${r.runStatus}: ${printable(r.error, 300)}); nothing was published`];
  const lines = [
    `#${n}: ${r.status === 'dry_run' ? 'dry run, would go to' : r.status === 'done' ? 'triaged, now' : 'triaged, but the transition was cancelled; would go to'} ${r.to} (US$ ${r.costUsd.toFixed(4)}, run ${r.runId})`,
    `  type ${r.output.issueType}${r.output.typeWasInferred ? ' (inferred)' : ''}, effort ${r.output.effort}, severity ${r.output.severity ?? '-'}, sensitive ${r.sensitive ? `yes (${printable(r.sensitiveReasons.join('; '))})` : 'no'}`,
    `  summary: ${printable(r.output.summary)}`,
  ];
  if (r.status === 'cancelled' && r.transition?.status === 'cancelled') lines.push(`  cancelled: ${r.transition.reason}`);
  if (r.commentBlocked) lines.push(`  comment not published: ${r.commentBlocked}`);
  if (r.comment)
    lines.push(
      r.status === 'dry_run' ? '  comment that would be published:' : '  comment published:',
      ...r.comment.split('\n').map((l) => `    ${l}`),
    );
  return lines;
}

function describeRanked(i: RankedIssue): string[] {
  const head = i.rank === null ? 'blocked' : `${i.rank}.`;
  const lines = [
    `${head.padEnd(8)} #${String(i.number).padEnd(6)} ${i.band.toUpperCase()} ${String(i.score).padStart(3)}${i.stalled ? ' STALLED' : ''}  ${printable(i.title, 70)}`,
  ];
  if (i.blockedReasons.length) lines.push(`           ${i.blockedReasons.join('; ')}`);
  lines.push(
    `           ${CRITERIA.map((k) => {
      const c = i.components[k];
      return `${k} ${c.points}/${c.max} (${c.reason})`;
    }).join(' · ')}`,
  );
  return lines;
}

function describePrioritization(r: PrioritizeResult): string[] {
  if (r.status === 'deferred') return [`deferred: ${r.reason}`];
  const lines = [
    `run ${r.runId}: ${r.issues.length} issues, ${r.issues.filter((i) => i.rank === null).length} blocked, blocking from ${r.blockingSource}`,
    r.mode === 'applied'
      ? `bands applied: ${r.labelsChanged} label change(s)${r.labelsPending ? `, ${r.labelsPending} pending` : ''}`
      : `suggestion only (${r.suggestedBecause === 'first_run' ? 'first run of this repository' : 'auto-reorder is off'}): nothing written on GitHub; apply with --confirm`,
  ];
  for (const e of r.errors) lines.push(`  error ${e}`);
  for (const i of r.issues) lines.push(...describeRanked(i));
  return lines;
}

export async function runIssuesCli(deps: CliDeps, args: string[]): Promise<void> {
  const [cmd, target, ...rest] = args;
  const dryRun = rest.includes('--dry-run');
  const { pool, client, print } = deps;
  const repoOf = async (ref: string): Promise<RepositoryRow> => {
    const row = await findRepository(pool, ref);
    if (!row.enabled) throw new RepositoryError(`${row.owner}/${row.name} is not enabled (repos enable ${row.owner}/${row.name})`);
    return row;
  };

  switch (cmd) {
    case 'list': {
      if (!target) throw new RepositoryError(USAGE);
      const repo = await findRepository(pool, target);
      const rows = (
        await pool.query<{ number: number; title: string; state: string; sensitive: boolean; effort: string | null; triage_count: number }>(
          `SELECT gi.number, gi.title, coalesce(w.state, 'backlog') AS state, coalesce(w.sensitive, false) AS sensitive,
             w.effort, coalesce(w.triage_count, 0) AS triage_count
           FROM github_issues gi LEFT JOIN issue_workflow w ON w.repository_id = gi.repository_id AND w.number = gi.number
           WHERE gi.repository_id = $1 AND gi.state = 'open' AND NOT gi.is_pull_request
           ORDER BY gi.number`,
          [repo.id],
        )
      ).rows;
      if (!rows.length) print('No open issues synchronized yet.');
      for (const r of rows) {
        print(
          `#${String(r.number).padEnd(6)} ${r.state.padEnd(10)} ${r.sensitive ? 'sensitive ' : '          '}effort=${r.effort ?? '-'} triages=${r.triage_count}  ${printable(r.title, 80)}`,
        );
      }
      return;
    }
    case 'triage': {
      const { repo, number } = parseIssueRef(target);
      const r = await triageIssue(deps.triage(), {
        repo: await repoOf(repo),
        number,
        trigger: 'manual',
        actor: 'operator',
        publish: !dryRun,
      });
      for (const l of describeTriage(number, r)) print(l);
      return;
    }
    case 'triage-backlog': {
      if (!target) throw new RepositoryError(USAGE);
      const i = rest.indexOf('--limit');
      const limit = Number(rest[i + 1]);
      if (i < 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_BACKLOG_LIMIT) {
        throw new RepositoryError(`--limit must be an integer from 1 to ${MAX_BACKLOG_LIMIT} (each issue is one paid AI run)`);
      }
      const repo = await repoOf(target);
      const numbers = await backlogIssues(pool, repo.id, limit);
      if (!numbers.length) print('No untriaged open issues.');
      for (const n of numbers) {
        const r = await triageIssue(deps.triage(), { repo, number: n, trigger: 'manual', actor: 'operator', publish: !dryRun });
        for (const l of describeTriage(n, r)) print(l);
        if (r.status === 'failed' && r.runStatus === 'budget_exceeded') {
          print('Budget exceeded: stopping.');
          return;
        }
      }
      return;
    }
    case 'ready':
    case 'reject':
    case 'unmark-sensitive': {
      const { repo, number } = parseIssueRef(target);
      const row = await repoOf(repo);
      if (cmd === 'ready') {
        const plan = !rest.includes('--no-plan');
        const t = await markReady(pool, client, row, number, { plan });
        print(
          `#${number}: ${describeTransition(t)}${t.status === 'done' ? (plan ? '; queued for its plan' : '; no plan requested (plans start owner/name#N)') : ''}`,
        );
        return;
      }
      const fn = cmd === 'reject' ? reject : unmarkSensitive;
      print(`#${number}: ${describeTransition(await fn(pool, client, row, number))}`);
      return;
    }
    case 'needs-info': {
      const { repo, number } = parseIssueRef(target);
      const text = rest.filter((a) => a !== '--dry-run').join(' ');
      if (!text.trim()) throw new RepositoryError('needs-info needs the text to publish, in quotes');
      print(`#${number}: ${describeTransition(await askForInfo(pool, client, await repoOf(repo), number, text))}`);
      return;
    }
    case 'prioritize': {
      if (!target) throw new RepositoryError(USAGE);
      const repo = await repoOf(target);
      const confirm = rest.includes('--confirm');
      const r = await prioritizeRepository(pool, client, repo, { trigger: 'manual', actor: 'operator', confirm });
      for (const l of describePrioritization(r)) print(l);
      return;
    }
    case 'queue': {
      if (!target) throw new RepositoryError(USAGE);
      const repo = await findRepository(pool, target);
      const q = await latestQueue(pool, repo.id);
      if (!q.run) {
        print('Not prioritized yet (issues prioritize owner/name).');
        return;
      }
      print(`run ${q.run.id} (${q.run.mode}) at ${q.run.started_at.toISOString()}, blocking from ${q.run.blocking_source}`);
      for (const i of q.rows) for (const l of describeRanked(i)) print(l);
      return;
    }
    case 'plan-approve': {
      // Gate 2 by the operator: a plan PR merged by someone else, or one the gate stopped retrying.
      const { repo, number } = parseIssueRef(target);
      const o = await confirmPlanGate(pool, client, await repoOf(repo), number);
      print(`#${number} (PR #${o.pr}): ${o.result}${'reason' in o ? ` (${printable(o.reason, 300)})` : ''}`);
      return;
    }
    default:
      throw new RepositoryError(USAGE);
  }
}

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: 3, applicationName: 'factory-cli' });
  try {
    await assertSchemaCurrent(pool);
    const github = loadGitHubConfig();
    if (!github.app) throw new RepositoryError('the GitHub App is not configured (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE)');
    const client = new GitHubClient({ app: github.app });
    const triage = (): TriageDeps => ({
      pool,
      client,
      gateway: createGateway(pool, loadAgentConfig()),
      checkout: { root: github.checkout.dir, maxBytes: github.checkout.maxBytes },
    });
    await runIssuesCli({ pool, client, triage, print: (l) => console.log(l) }, process.argv.slice(2));
  } catch (err) {
    console.error(`issues: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
