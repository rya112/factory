// Plans and questions to the operator from the command line, until the interface exists
// (plan 005, RQ-9, RQ-14, RQ-21; #31).
//   npm run plans -- list [owner/name]           live plans, what each waits for, and how to move it on
//   npm run plans -- show owner/name#N           every plan version of an issue, rounds and questions
//   npm run plans -- start owner/name#N          plan a ready issue now (or continue one after the answers or a review)
//   npm run plans -- questions [owner/name]      pending questions of the plan task
//   npm run plans -- answer <id> "<text>"        answer a question (once); the plan continues
//   npm run plans -- abandon owner/name#N        stop a plan without pull request: back to ready
// In Docker: docker compose run --rm worker node server/src/cli/plans.ts <command>

import { loadAgentConfig } from '../agent/config.ts';
import { createGateway } from '../agent/runtime.ts';
import { loadConfig } from '../config/config.ts';
import { assertSchemaCurrent } from '../db/migrator.ts';
import { createPool, type Pool } from '../db/pool.ts';
import { GitHubClient } from '../github/client.ts';
import { loadGitHubConfig } from '../github/config.ts';
import { findRepository, RepositoryError, type RepositoryRow } from '../github/repos.ts';
import { listPlans, type PlanDeps, type PlanRunResult, planIssue, plansOfIssue, requestPlan } from '../workflow/plan.ts';
import { abandonPlan } from '../workflow/plan-publish.ts';
import { answerQuestion, pendingQuestions, questionsOfPlan } from '../workflow/questions.ts';
import { workflowState } from '../workflow/transition.ts';
import { printable } from './printable.ts';

const USAGE = `usage: plans list [owner/name]
       plans show <owner/name#N>
       plans start <owner/name#N>
       plans questions [owner/name]
       plans answer <id> "<text>"
       plans abandon <owner/name#N>`;

function parseIssueRef(ref: string | undefined): { repo: string; number: number } {
  const m = /^([^#\s]+)#(\d{1,10})$/.exec(ref ?? '');
  if (!m) throw new RepositoryError('issue must be written as owner/name#N');
  return { repo: m[1] as string, number: Number(m[2]) };
}

export interface PlansCliDeps {
  pool: Pool;
  client: GitHubClient;
  plan: () => PlanDeps;
  print: (line: string) => void;
}

export function describePlanRun(n: number, r: PlanRunResult): string {
  switch (r.status) {
    case 'skipped':
      return `#${n}: skipped (${r.reason})`;
    case 'failed':
      return `#${n}: failed (${r.runStatus}: ${printable(r.error, 300)}); nothing was published${r.runId ? ` (run ${r.runId})` : ''}`;
    case 'published':
      return `#${n}: plan published in PR #${r.prNumber} (US$ ${r.costUsd.toFixed(4)}, run ${r.runId}); merge it to approve`;
    case 'asked':
      return `#${n}: the plan waits for the operator: questions ${r.questions.join(', ')} (US$ ${r.costUsd.toFixed(4)}); see plans questions`;
    case 'cancelled':
      return `#${n}: plan written but not published (${r.reason}); run ${r.runId}`;
    case 'revised':
      return `#${n}: plan revised in PR #${r.prNumber}, review round ${r.round} (US$ ${r.costUsd.toFixed(4)}, run ${r.runId})`;
  }
}

export async function runPlansCli(deps: PlansCliDeps, args: string[]): Promise<void> {
  const [cmd, target, ...rest] = args;
  const { pool, client, print } = deps;
  const repoOf = async (ref: string): Promise<RepositoryRow> => {
    const row = await findRepository(pool, ref);
    if (!row.enabled) throw new RepositoryError(`${row.owner}/${row.name} is not enabled (repos enable ${row.owner}/${row.name})`);
    return row;
  };
  switch (cmd) {
    case 'start': {
      const { repo, number } = parseIssueRef(target);
      const row = await repoOf(repo);
      if ((await workflowState(pool, row.id, number)) === 'ready') await requestPlan(pool, row, number, 'operator');
      print(describePlanRun(number, await planIssue(deps.plan(), { repo: row, number, trigger: 'manual', actor: 'operator' })));
      return;
    }
    case 'list': {
      const row = target ? await findRepository(pool, target) : undefined;
      const plans = await listPlans(pool, row?.id);
      if (!plans.length) print('No plans in progress.');
      for (const p of plans) {
        const pr = p.plan.pr_number ? `PR #${p.plan.pr_number}` : 'no PR';
        const flag = p.plan.needs_human ? ` NEEDS YOU (${p.plan.needs_human_reason})` : '';
        print(
          `${p.repo}#${p.number} v${p.plan.version} ${p.plan.state}, ${pr}, rounds ${p.plan.rounds}, issue ${p.issueState ?? '?'}${flag}: ${printable(p.title ?? '', 80)}`,
        );
        print(`  branch ${p.plan.branch}`);
        print(`  next: ${p.next}`);
      }
      return;
    }
    case 'show': {
      const { repo, number } = parseIssueRef(target);
      const row = await findRepository(pool, repo);
      const versions = await plansOfIssue(pool, row.id, number);
      print(`${row.owner}/${row.name}#${number}: issue ${await workflowState(pool, row.id, number)}`);
      if (!versions.length) print('  no plans');
      for (const v of versions) {
        print(
          `v${v.version} ${v.state}${v.needs_human ? ` NEEDS YOU (${v.needs_human_reason})` : ''}: branch ${v.branch}, ${v.pr_number ? `PR #${v.pr_number}` : 'no PR'}`,
        );
        print(
          `  review rounds ${v.rounds}, question rounds ${v.question_rounds}, gate failures ${v.gate_failures}, round failures ${v.revision_failures}`,
        );
        if (v.revision_review_id) print(`  review round requested by review ${v.revision_review_id}`);
        if (v.merge_commit_sha)
          print(`  merged as ${v.merge_commit_sha.slice(0, 12)}${v.merged_by ? ` by ${printable(v.merged_by, 40)}` : ''}`);
        for (const q of await questionsOfPlan(pool, v.id)) {
          print(`  [${q.id}] round ${q.round} ${q.state}: ${printable(q.question, 200)}`);
          if (q.answer) print(`    answer: ${printable(q.answer, 200)}`);
        }
      }
      return;
    }
    case 'questions': {
      const row = target ? await findRepository(pool, target) : undefined;
      const qs = await pendingQuestions(pool, row?.id);
      if (!qs.length) print('No questions waiting for the operator.');
      for (const q of qs) {
        print(`[${q.id}] ${q.repo}#${q.number} round ${q.round}, answer by ${q.deadline_at.toISOString()}`);
        print(`  ${printable(q.question, 500)}`);
        print(`  why: ${printable(q.why, 300)}`);
        if (q.options.length) print(`  options: ${q.options.map((o) => printable(o, 100)).join(' | ')}`);
      }
      return;
    }
    case 'answer': {
      const id = Number(target);
      const text = rest.join(' ');
      if (!Number.isSafeInteger(id) || !text.trim()) throw new RepositoryError(USAGE);
      const r = await answerQuestion(pool, id, text, 'operator');
      print(
        `question ${id} answered${r.planReady ? `; the plan of #${r.question.number} continues in the next minute (or now: plans start owner/name#${r.question.number})` : '; other questions of this plan still wait'}`,
      );
      return;
    }
    case 'abandon': {
      const { repo, number } = parseIssueRef(target);
      const t = await abandonPlan(pool, client, await repoOf(repo), number, 'by the operator');
      print(`#${number}: ${t.status === 'done' ? 'plan abandoned, now ready' : `cancelled (${t.reason})`}`);
      return;
    }
    default:
      throw new RepositoryError(USAGE);
  }
}

if (import.meta.main) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: 4, applicationName: 'factory-cli' });
  try {
    await assertSchemaCurrent(pool);
    const github = loadGitHubConfig();
    if (!github.app) throw new RepositoryError('the GitHub App is not configured (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE)');
    const client = new GitHubClient({ app: github.app });
    const plan = (): PlanDeps => ({
      pool,
      client,
      gateway: createGateway(pool, loadAgentConfig()),
      checkout: { root: github.checkout.dir, maxBytes: github.checkout.maxBytes },
    });
    await runPlansCli({ pool, client, plan, print: (l) => console.log(l) }, process.argv.slice(2));
  } catch (err) {
    console.error(`plans: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
