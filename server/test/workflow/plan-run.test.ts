// Plan 005, PR 2 (RQ-8 to RQ-15): the plan run end to end with the real gateway and ledger
// (FakeEngine instead of the SDK), the fake GitHub API, real git and a database. Covers the trigger
// at gate 1, publishing, questions to the operator (answer, resume, reminder, expiry) and failures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { BudgetLimits } from '../../src/agent/config.ts';
import type { EngineRequest, OperatorQuestion } from '../../src/agent/engine/engine.ts';
import { FakeEngine, type FakeOutcome } from '../../src/agent/engine/fake-engine.ts';
import { AgentGateway } from '../../src/agent/gateway.ts';
import { PgLedger } from '../../src/agent/pg-ledger.ts';
import { runPlansCli } from '../../src/cli/plans.ts';
import { GitHubClient } from '../../src/github/client.ts';
import { discover, enableRepository, findRepository } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { markReady } from '../../src/workflow/gate.ts';
import {
  listPlans,
  MAX_PLAN_FAILURES,
  type PlanDeps,
  type PlanTrigger,
  planCandidates,
  planIssue,
  planTaskFor,
  setPlanLanguage,
} from '../../src/workflow/plan.ts';
import { checkPlanReviews } from '../../src/workflow/plan-gate.ts';
import { MAX_REVIEW_ROUNDS } from '../../src/workflow/plan-publish.ts';
import { answerQuestion, MAX_QUESTION_ROUNDS, pendingQuestions, processDueQuestions } from '../../src/workflow/questions.ts';
import { WorkflowError, workflowState } from '../../src/workflow/transition.ts';
import { type FakeGitHub, type FakeIssue, startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';
import { planOutput } from './support/plan-output.ts';

const tmp = mkdtempSync(join(tmpdir(), 'factory-plan-test-'));
const origin = join(tmp, 'origin.git');
const root = join(tmp, 'checkouts');
const LIMITS: BudgetLimits = { repoDailyUsd: 50, globalMonthlyUsd: 500, timeZone: 'UTC' };

const QUESTION: OperatorQuestion = {
  question: 'Should the export include hidden columns?',
  why: 'Changes the query.',
  options: ['yes', 'no'],
};
const waiting = () => planOutput({ status: 'waiting_for_operator' });

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;
let engine: FakeEngine;
let script: (req: EngineRequest) => FakeOutcome;
let auditFrom = 0;

function deps(): PlanDeps {
  engine = new FakeEngine((req) => script(req));
  return {
    pool: db.pool,
    client,
    gateway: new AgentGateway({ engine, ledger: new PgLedger(db.pool, LIMITS) }),
    checkout: { root, maxBytes: 50 * 1024 * 1024, remoteUrl: () => pathToFileURL(origin).href, allowFileProtocol: true },
  };
}

const repo = () => findRepository(db.pool, 'acme/api');
const issue = (n: number) => gh.repo('acme', 'api').issues?.find((i) => i.number === n) as FakeIssue;
const writes = () => gh.calls.filter((c) => c.method !== 'GET' && /git\/refs|contents|pulls|comments/.test(c.path));
const row = async (n: number) => (await db.pool.query('SELECT * FROM issue_workflow WHERE number = $1', [n])).rows[0];
const plans = async () => (await db.pool.query('SELECT * FROM plans ORDER BY id')).rows;
async function audit(action: string) {
  return (await db.pool.query('SELECT details FROM audit_events WHERE action = $1 AND id > $2 ORDER BY id', [action, auditFrom])).rows.map(
    (r) => r.details,
  );
}
const plan = async (n = 1, trigger: PlanTrigger = 'requested') =>
  planIssue(deps(), { repo: await repo(), number: n, trigger, actor: 'system' });

describe('plan 005 PR 2: the plan run', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const work = join(tmp, 'work');
    mkdirSync(work);
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { cwd: work });
    g('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'report.ts'), 'export const report = 1;\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    g('push', '-q', origin, 'main');
  });
  after(async () => {
    await db?.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function setup(rules: string[] = ['pull_request']) {
    script = () => ({ output: planOutput() });
    gh = await startFakeGitHub([
      {
        id: 11,
        account: 'acme',
        repos: [
          {
            id: 1,
            owner: 'acme',
            name: 'api',
            size: 10,
            rules,
            issues: [
              {
                number: 1,
                title: 'Export reports as CSV',
                body: 'Users want CSV.',
                labels: ['factory:ready'],
                updated_at: '2026-12-01T00:01:00Z',
              },
              { number: 2, title: 'Dark mode', labels: ['factory:triaged'], updated_at: '2026-12-01T00:02:00Z' },
              { number: 3, title: 'Second ready', labels: ['factory:ready'], updated_at: '2026-12-01T00:03:00Z' },
            ],
          },
        ],
      },
    ]);
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
    await db.pool.query(
      'TRUNCATE operator_questions, plans, issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE',
    );
    await db.pool.query("UPDATE agent_runs SET started_at = started_at - interval '2 days'");
    auditFrom = (await db.pool.query('SELECT coalesce(max(id), 0)::int AS id FROM audit_events')).rows[0].id;
    await discover(db.pool, client);
    await enableRepository(db.pool, client, 'acme/api');
    await pollRepository(db.pool, client, await repo());
    await db.pool.query(
      `INSERT INTO issue_workflow (repository_id, number, state, effort, plan_requested_at) VALUES
         (1, 1, 'ready', 'M', now()), (1, 2, 'triage', 'S', NULL), (1, 3, 'ready', 'S', now())`,
    );
  }
  beforeEach(() => setup());
  afterEach(() => gh?.close());

  test('D-4: the larger model for effort L or sensitive issues', () => {
    assert.equal(planTaskFor('M', false), 'plan');
    assert.equal(planTaskFor(null, false), 'plan');
    assert.equal(planTaskFor('L', false), 'plan_large');
    assert.equal(planTaskFor('S', true), 'plan_large');
  });

  test('RQ-9: gate 1 asks for a plan, unless --no-plan', async () => {
    await db.pool.query(`UPDATE issue_workflow SET plan_requested_at = NULL WHERE number IN (1, 3)`);
    await markReady(db.pool, client, await repo(), 2, { plan: false });
    assert.equal((await row(2)).plan_requested_at, null);
    await db.pool.query(`UPDATE issue_workflow SET state = 'triage' WHERE number = 2`);
    issue(2).labels = ['factory:triaged'];
    await markReady(db.pool, client, await repo(), 2);
    assert.ok((await row(2)).plan_requested_at);
    assert.equal((await audit('workflow.plan.requested')).length, 1);
    assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 2, trigger: 'requested' }]);
  });

  test('RQ-8, RQ-10: a plan is built by the Factory and published; the run was read-only in the checkout', async () => {
    const r = await plan();
    assert.equal(r.status, 'published', JSON.stringify(r));
    const req = engine.requests[0];
    assert.equal(req?.level, 'read');
    assert.ok(req?.operatorQuestions, 'ask_operator offered in the first round');
    assert.match(req?.userPrompt ?? '', /<data name="code">\navailable: the default branch "main"/);
    assert.match(req?.userPrompt ?? '', /Users want CSV\./);
    assert.equal(await workflowState(db.pool, 1, 1), 'plan_review');
    const [p] = await plans();
    assert.equal(p.state, 'open');
    assert.equal(p.lease_token, null, 'lease released');
    const file = gh.calls.find((c) => c.method === 'PUT' && /contents\/docs\/plans\/1-export-reports-as-csv\.md/.test(c.path));
    assert.ok(file, 'plan file written');
    const w = await row(1);
    assert.equal(w.plan_failures, 0);
    assert.equal(w.plan_requested_at, null);
    assert.equal((await audit('workflow.plan.done'))[0]?.task, 'plan');
  });

  test('RQ-3: without a pull request rule no AI runs and nothing is written', async () => {
    gh.close();
    await setup([]);
    await assert.rejects(plan(), (e) => e instanceof WorkflowError);
    assert.equal(engine?.requests.length ?? 0, 0);
    assert.equal(writes().length, 0);
    assert.deepEqual(await planCandidates(db.pool, 5), [], 'not a candidate either');
  });

  test('RQ-11 to RQ-13: questions -> comment and wait; answer -> resume with the answers -> published', async () => {
    script = () => ({ output: waiting(), questions: [QUESTION] });
    const r = await plan();
    assert.equal(r.status, 'asked', JSON.stringify(r));
    assert.equal(await workflowState(db.pool, 1, 1), 'planning');
    const [p] = await plans();
    assert.equal(p.state, 'waiting_operator');
    assert.equal(p.question_rounds, 1);
    const comment = issue(1).comments?.at(-1)?.body ?? '';
    assert.match(comment, /hidden columns/);
    const pending = await pendingQuestions(db.pool);
    assert.equal(pending.length, 1);
    assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 3, trigger: 'requested' }], 'waiting: not a candidate');
    assert.equal((await plan(1, 'manual')).status, 'skipped');

    const a = await answerQuestion(db.pool, pending[0]?.id as number, 'No, only visible ones.');
    assert.ok(a.planReady);
    await assert.rejects(answerQuestion(db.pool, pending[0]?.id as number, 'again'), /answered; it cannot be answered/);
    // The answered plan comes first in its repository (the 10-minute backoff counts from the last attempt).
    await db.pool.query(`UPDATE issue_workflow SET last_plan_attempt_at = now() - interval '11 minutes' WHERE number = 1`);
    assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 1, trigger: 'answered' }]);

    script = () => ({ output: planOutput() });
    const r2 = await plan(1, 'answered');
    assert.equal(r2.status, 'published', JSON.stringify(r2));
    assert.match(engine.requests[0]?.userPrompt ?? '', /Operator's answer: No, only visible ones\./);
    assert.equal(await workflowState(db.pool, 1, 1), 'plan_review');
  });

  test('RQ-12: after the last round ask_operator is no longer offered', async () => {
    script = () => ({ output: waiting(), questions: [QUESTION] });
    await plan();
    await db.pool.query(`UPDATE plans SET state = 'drafting', question_rounds = $1`, [MAX_QUESTION_ROUNDS]);
    await db.pool.query(`UPDATE operator_questions SET state = 'answered', answer = 'x', answered_at = now()`);
    script = () => ({ output: planOutput() });
    await plan(1, 'answered');
    assert.equal(engine.requests[0]?.operatorQuestions, undefined);
  });

  test('RQ-13: reminder at 24 hours, once; expiry at 48 hours -> needs_info with a comment, plan closed', async () => {
    script = () => ({ output: waiting(), questions: [QUESTION] });
    await plan();
    await db.pool.query(`UPDATE operator_questions SET remind_at = now() - interval '1 minute'`);
    let due = await processDueQuestions(db.pool, client);
    assert.equal(due.reminded.length, 1);
    assert.equal(due.expired.length, 0);
    due = await processDueQuestions(db.pool, client);
    assert.equal(due.reminded.length, 0, 'once');

    await db.pool.query(`UPDATE operator_questions SET deadline_at = now() - interval '1 minute'`);
    due = await processDueQuestions(db.pool, client);
    assert.equal(due.expired.length, 1);
    assert.equal(await workflowState(db.pool, 1, 1), 'needs_info');
    assert.ok(issue(1).labels?.includes('factory:needs-info'));
    assert.equal((await db.pool.query(`SELECT state FROM operator_questions`)).rows[0].state, 'expired');
    assert.notEqual((await plans())[0].state, 'waiting_operator');
    await assert.rejects(answerQuestion(db.pool, 1, 'late'), /expired/);
  });

  test('RQ-14: a failed run publishes nothing, keeps ready and counts the failure; 3 failures stop the trigger', async () => {
    script = () => ({ status: 'error', error: 'model exploded' });
    for (let i = 1; i <= MAX_PLAN_FAILURES; i++) {
      const r = await plan();
      assert.equal(r.status, 'failed');
      assert.equal((await row(1)).plan_failures, i);
    }
    assert.equal(await workflowState(db.pool, 1, 1), 'ready');
    assert.equal(writes().length, 0);
    assert.ok(
      (await plans()).every((p) => p.state !== 'drafting'),
      'reserved rows closed',
    );
    assert.equal((await audit('workflow.plan.failed')).length, MAX_PLAN_FAILURES);
    await db.pool.query(`UPDATE issue_workflow SET last_plan_attempt_at = now() - interval '2 hours'`);
    assert.deepEqual(
      (await planCandidates(db.pool, 5)).map((c) => c.number),
      [3],
    );
  });

  test('RQ-14: a document the Factory refuses to build is a failure, and nothing is published', async () => {
    script = () => ({ output: planOutput({ requirements: [] }) });
    const r = await plan();
    assert.equal(r.status, 'failed');
    assert.equal(r.status === 'failed' && r.runStatus, 'document_blocked');
    assert.equal(writes().length, 0);
    assert.equal(await workflowState(db.pool, 1, 1), 'ready');
  });

  test('cannot_plan: no automatic retry', async () => {
    script = () => ({ output: planOutput({ status: 'cannot_plan', cannotPlanReason: 'The issue contradicts itself.' }) });
    const r = await plan();
    assert.equal(r.status === 'failed' && r.runStatus, 'cannot_plan');
    assert.equal((await row(1)).plan_failures, MAX_PLAN_FAILURES);
    assert.equal(writes().length, 0);
  });

  test('a plan in pt-BR when the repository says so; plan_large for effort L', async () => {
    await setPlanLanguage(db.pool, 1, 'pt-BR');
    await db.pool.query(`UPDATE issue_workflow SET effort = 'L' WHERE number = 1`);
    const r = await plan();
    assert.equal(r.status, 'published');
    assert.match(engine.requests[0]?.userPrompt ?? '', /Brazilian Portuguese/);
    assert.equal((await audit('workflow.plan.done'))[0]?.task, 'plan_large');
  });

  test('candidates: one per repository, never while another plan of the repository holds a lease', async () => {
    assert.equal((await planCandidates(db.pool, 5)).length, 1);
    await db.pool.query(
      `INSERT INTO plans (repository_id, number, version, state, branch, path, lease_until)
       VALUES (1, 3, 1, 'drafting', 'factory/plan-3-second-ready', 'docs/plans/3-second-ready.md', now() + interval '5 minutes')`,
    );
    assert.deepEqual(await planCandidates(db.pool, 5), []);
  });

  test('CLI: start, questions, answer and abandon', async () => {
    const lines: string[] = [];
    const cli = (...args: string[]) => runPlansCli({ pool: db.pool, client, plan: deps, print: (l) => lines.push(l) }, args);
    await assert.rejects(cli('start', 'acme/api'), /owner\/name#N/);
    await assert.rejects(cli('nope'), /usage: plans/);

    script = () => ({ output: waiting(), questions: [QUESTION] });
    await cli('start', 'acme/api#1');
    assert.match(lines.at(-1) ?? '', /#1: the plan waits for the operator: questions 1/);
    await cli('questions', 'acme/api');
    assert.ok(lines.some((l) => /^\[1\] acme\/api#1 round 1/.test(l)));
    assert.ok(lines.some((l) => /options: yes \| no/.test(l)));
    await assert.rejects(cli('answer', '1'), /usage: plans/);
    await cli('answer', '1', 'Only', 'visible');
    assert.match(lines.at(-1) ?? '', /question 1 answered; the plan of #1 continues/);
    assert.equal((await db.pool.query('SELECT answer FROM operator_questions WHERE id = 1')).rows[0].answer, 'Only visible');

    await cli('abandon', 'acme/api#1');
    assert.match(lines.at(-1) ?? '', /#1: plan abandoned, now ready/);
    assert.equal(await workflowState(db.pool, 1, 1), 'ready');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM operator_questions WHERE state = $1', ['pending'])).rows[0].n, 0);

    // A manual start resets the failure limit.
    await db.pool.query('UPDATE issue_workflow SET plan_failures = $1 WHERE number = 1', [MAX_PLAN_FAILURES]);
    script = () => ({ output: planOutput() });
    await cli('start', 'acme/api#1');
    assert.match(lines.at(-1) ?? '', /#1: plan published in PR #\d+/);
  });

  describe('PR 3: review rounds of gate 2 (RQ-18 to RQ-20, #30)', () => {
    const OWNER = 'alice';
    const PATH = 'docs/plans/1-export-reports-as-csv.md';
    const BRANCH = 'factory/plan-1-export-reports-as-csv';
    const fakeRepo = () => gh.repo('acme', 'api');
    const pull = () => fakeRepo().pulls?.find((p) => p.head === BRANCH) as NonNullable<ReturnType<typeof fakeRepo>['pulls']>[number];
    const planRow = async () => (await db.pool.query('SELECT * FROM plans WHERE number = 1 ORDER BY id DESC LIMIT 1')).rows[0];
    let reviewId = 100;

    async function published() {
      const r = await plan();
      assert.equal(r.status, 'published', JSON.stringify(r));
      return r as Extract<typeof r, { status: 'published' }>;
    }
    /** Gate 2 as the job runs it, forcing a read of the open PR. */
    async function gate() {
      await db.pool.query('UPDATE plans SET pr_checked_at = NULL');
      return (await checkPlanReviews(db.pool, client, await repo(), { owner: OWNER })).map((o) => o.result);
    }
    function review(o: { state?: string; body?: string; association?: string; bot?: boolean; commit?: string } = {}) {
      const id = ++reviewId;
      const p = pull();
      p.reviews = [
        ...(p.reviews ?? []),
        {
          id,
          state: o.state ?? 'CHANGES_REQUESTED',
          body: o.body ?? 'Please also export the totals row.',
          author_association: o.association ?? 'COLLABORATOR',
          user: o.bot ? { login: 'ci[bot]', type: 'Bot' } : { login: 'bob', type: 'User' },
          ...(o.commit ? { commit_id: o.commit } : {}),
        },
      ];
      return id;
    }
    /** A commit on the plan branch made outside the Factory. */
    function humanCommit(path: string, content: string) {
      const r = fakeRepo();
      r.files ??= {};
      r.files[BRANCH] = { ...(r.files[BRANCH] ?? {}), [path]: { content, sha: 'e'.repeat(40) } };
      r.branches ??= {};
      r.branches[BRANCH] = 'f'.repeat(40);
    }

    test('RQ-18: changes requested by a collaborator -> a round in the same PR, with the plan and the review as data', async () => {
      const pub = await published();
      const before = await planRow();
      const id = review();
      pull().reviewComments = [{ id: 1, review: id, path: PATH, line: 3, body: 'Totals at the bottom.' }];
      // The poll sees the PR changed: gate 2 reads it.
      const pr = issue(pub.prNumber);
      pr.updated_at = new Date(Date.now() + 1000).toISOString();
      await pollRepository(db.pool, client, await repo());
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, await repo(), { owner: OWNER })).map((o) => o.result),
        ['revision_requested'],
      );
      assert.equal((await planRow()).revision_review_id, String(id));
      assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 1, trigger: 'revision' }]);

      script = () => ({ output: planOutput({ summary: 'Add CSV export with a totals row.' }) });
      const r = await plan(1, 'revision');
      assert.equal(r.status, 'revised', JSON.stringify(r));
      const req = engine.requests[0];
      assert.equal(req?.operatorQuestions, undefined, 'no questions in a review round');
      const prompt = req?.userPrompt ?? '';
      assert.match(prompt, /<data name="review">\nReview by bob \(COLLABORATOR\), changes requested:\nPlease also export the totals row\./);
      assert.match(prompt, /- docs\/plans\/1-export-reports-as-csv\.md:3: Totals at the bottom\./);
      assert.match(prompt, /<data name="current_plan">\n# Plan for #1/);
      assert.match(prompt, /<data name="round">\n1 of 3/);

      const after = await planRow();
      assert.equal(after.state, 'open');
      assert.equal(after.rounds, 1);
      assert.equal(after.pr_number, before.pr_number, 'same PR');
      assert.notEqual(after.blob_sha, before.blob_sha);
      assert.equal(after.revision_review_id, null);
      assert.equal(Number(after.last_review_id), id);
      assert.match(fakeRepo().files?.[BRANCH]?.[PATH]?.content ?? '', /review round 1[\s\S]*totals row/);
      assert.equal(await workflowState(db.pool, 1, 1), 'plan_review');
      const comment = issue(1).comments?.at(-1)?.body ?? '';
      assert.match(comment, new RegExp(`#${pub.prNumber} was revised after the review, round 1 of 3`));
      assert.ok(!JSON.stringify(gh.calls.filter((c) => c.method !== 'GET')).includes('totals row.'), 'the review is never published back');
      // The same review never starts another round.
      assert.deepEqual(await gate(), ['open']);
    });

    test('RQ-20: bots, non-collaborators and reviews of an older version are ignored', async () => {
      await published();
      review({ bot: true });
      review({ association: 'CONTRIBUTOR' });
      review({ commit: 'a'.repeat(40) });
      review({ state: 'COMMENTED' });
      review({ state: 'APPROVED' });
      assert.deepEqual(await gate(), ['open']);
      assert.deepEqual(
        (await audit('workflow.plan.review_ignored')).map((d) => d.reason),
        ['bot', 'untrusted', 'stale'],
      );
      assert.equal((await planRow()).revision_review_id, null);
      assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 3, trigger: 'requested' }]);
    });

    test('RQ-19: after the last round, a new request leaves the plan to a human; plans list says so', async () => {
      await published();
      await db.pool.query('UPDATE plans SET rounds = $1', [MAX_REVIEW_ROUNDS]);
      review();
      assert.deepEqual(await gate(), ['needs_human']);
      const p = await planRow();
      assert.equal(p.needs_human_reason, 'max_rounds');
      assert.equal(p.state, 'open');
      const [listed] = await listPlans(db.pool, 1);
      assert.equal(listed?.plan.needs_human, true);
      assert.match(listed?.next ?? '', /no review rounds left/);
      assert.deepEqual(await planCandidates(db.pool, 5), [{ repositoryId: 1, number: 3, trigger: 'requested' }]);
    });

    test('#30: a file besides the plan in the open PR -> needs_human before anyone merges', async () => {
      await published();
      humanCommit('src/backdoor.ts', 'export {};');
      assert.deepEqual(await gate(), ['needs_human']);
      assert.equal((await planRow()).needs_human_reason, 'unexpected_files');
      assert.equal((await audit('workflow.plan.needs_human'))[0]?.open, true);
    });

    test('R-5, #30: a human edit of the plan is recorded once; a review over it is left to a human', async () => {
      await published();
      humanCommit(PATH, '# edited by a human\n');
      assert.deepEqual(await gate(), ['open']);
      assert.deepEqual(await gate(), ['open']);
      assert.equal((await audit('workflow.plan.edited_in_pr')).length, 1);
      review();
      assert.deepEqual(await gate(), ['needs_human']);
      assert.equal((await planRow()).needs_human_reason, 'edited_in_pr');
      assert.equal(engine?.requests.length ?? 0, 1, 'no round ran');
    });

    test('R-5: a human edit between the request and the round cancels it; nothing is overwritten', async () => {
      await published();
      review();
      assert.deepEqual(await gate(), ['revision_requested']);
      humanCommit(PATH, '# edited by a human\n');
      const r = await plan(1, 'revision');
      assert.equal(r.status, 'skipped', JSON.stringify(r));
      assert.equal(engine.requests.length, 0, 'no model run over a human edit');
      assert.equal(fakeRepo().files?.[BRANCH]?.[PATH]?.content, '# edited by a human\n');
      const p = await planRow();
      assert.equal(p.needs_human_reason, 'edited_in_pr');
      assert.equal(p.rounds, 0);
    });

    test('R-5: a human edit while the round runs: the commit is refused, nothing is overwritten', async () => {
      await published();
      review();
      assert.deepEqual(await gate(), ['revision_requested']);
      script = () => {
        humanCommit(PATH, '# edited during the run\n');
        return { output: planOutput() };
      };
      const r = await plan(1, 'revision');
      assert.equal(r.status, 'cancelled', JSON.stringify(r));
      assert.equal(fakeRepo().files?.[BRANCH]?.[PATH]?.content, '# edited during the run\n');
      const p = await planRow();
      assert.equal(p.needs_human_reason, 'edited_in_pr');
      assert.equal(p.rounds, 0);
      assert.equal((await audit('workflow.plan.revision_blocked'))[0]?.reason, 'edited_in_pr');
    });

    test('a round that keeps failing, or cannot be planned, is left to a human', async () => {
      await published();
      review();
      await gate();
      script = () => ({ status: 'error', error: 'model exploded' });
      for (let i = 1; i <= MAX_PLAN_FAILURES; i++) {
        await db.pool.query('UPDATE plans SET last_revision_attempt_at = NULL');
        assert.equal((await plan(1, 'revision')).status, 'failed');
      }
      const p = await planRow();
      assert.equal(p.needs_human_reason, 'revision_failed');
      assert.equal(p.rounds, 0);
      assert.equal(await workflowState(db.pool, 1, 1), 'plan_review', 'the PR stays for the human');

      await db.pool.query('UPDATE plans SET needs_human = false, needs_human_reason = NULL, revision_failures = 0');
      review();
      await gate();
      script = () => ({ output: planOutput({ status: 'cannot_plan', cannotPlanReason: 'The review contradicts the issue.' }) });
      assert.equal((await plan(1, 'revision')).status, 'failed');
      assert.equal((await planRow()).needs_human_reason, 'revision_failed');
    });

    test('CLI: plans list and show', async () => {
      const lines: string[] = [];
      const cli = (...args: string[]) => runPlansCli({ pool: db.pool, client, plan: deps, print: (l) => lines.push(l) }, args);
      await cli('list');
      assert.deepEqual(lines, ['No plans in progress.']);
      const pub = await published();
      review();
      await gate();
      lines.length = 0;
      await cli('list', 'acme/api');
      assert.match(
        lines[0] ?? '',
        new RegExp(`^acme/api#1 v1 open, PR #${pub.prNumber}, rounds 0, issue plan_review: Export reports as CSV`),
      );
      assert.equal(lines[1], `  branch ${BRANCH}`);
      assert.equal(lines[2], '  next: review round 1 of 3 queued');
      lines.length = 0;
      await cli('show', 'acme/api#1');
      assert.equal(lines[0], 'acme/api#1: issue plan_review');
      assert.match(lines[1] ?? '', new RegExp(`^v1 open: branch ${BRANCH}, PR #${pub.prNumber}`));
      assert.ok(lines.some((l) => /review round requested by review \d+/.test(l)));
    });
  });
});
