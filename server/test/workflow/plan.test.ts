// Plan 005, PR 1 (RQ-1, RQ-3 to RQ-7): plan states, publishing a plan (branch, file, PR) only where
// the default branch requires a PR, and gate 2 (merge = approved, close = back to ready), against
// the fake GitHub API and a real temporary database.

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import pino from 'pino';
import { GitHubClient } from '../../src/github/client.ts';
import { discover, enableRepository, findRepository, type RepositoryRow } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { runPlanGate } from '../../src/jobs/plans.ts';
import { buildPlanOpenedComment, buildPlanPullRequest } from '../../src/workflow/comment.ts';
import { checkPlanReviews, confirmPlanGate, MAX_GATE_FAILURES } from '../../src/workflow/plan-gate.ts';
import { abandonPlan, livePlan, planNames, planSlug, publishPlan, startPlan } from '../../src/workflow/plan-publish.ts';
import { canTransition, stateFromLabels } from '../../src/workflow/states.ts';
import { transition, WorkflowError, workflowState } from '../../src/workflow/transition.ts';
import { triageIssue } from '../../src/workflow/triage.ts';
import { DEFAULT_HEAD, type FakeGitHub, type FakeInstallation, startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

const OWNER = 'Alice'; // FACTORY_OWNER; the fake merges as 'alice' (logins compare case-insensitively)
const DOC = '# Plan for #1\n\n## Steps\n\n1. Do it.\n';

function world(rules: string[] = ['pull_request']): FakeInstallation[] {
  return [
    {
      id: 11,
      account: 'acme',
      repos: [
        {
          id: 1,
          owner: 'acme',
          name: 'api',
          rules,
          issues: [
            { number: 1, title: 'Crash on save!', labels: ['factory:ready'], updated_at: '2026-12-01T00:01:00Z' },
            { number: 2, title: 'Other', labels: ['factory:triaged'], updated_at: '2026-12-01T00:02:00Z' },
          ],
        },
      ],
    },
  ];
}

describe('plan 005 PR 1: plans and gate 2', () => {
  test('RQ-1: plan transitions', () => {
    assert.ok(canTransition('ready', 'planning'));
    assert.ok(canTransition('planning', 'plan_review'));
    assert.ok(canTransition('planning', 'needs_info'));
    assert.ok(canTransition('planning', 'ready'));
    assert.ok(canTransition('plan_review', 'plan_approved'));
    assert.ok(canTransition('plan_review', 'ready'));
    assert.ok(!canTransition('triage', 'planning'), 'gate 1 first');
    assert.ok(!canTransition('planning', 'plan_approved'), 'gate 2 needs a PR');
    assert.ok(!canTransition('ready', 'plan_review'));
    assert.ok(!canTransition('plan_approved', 'ready'), 'terminal in this stage');
    assert.equal(stateFromLabels(['factory:plan-review']), 'plan_review');
    assert.equal(stateFromLabels(['Factory:Plan-Approved']), 'plan_approved');
  });

  test('names: slug from the title, versioned branch, fixed path', () => {
    assert.equal(planSlug('Crash on save!'), 'crash-on-save');
    assert.equal(planSlug('Ação é já'), 'acao-e-ja');
    assert.equal(planSlug('!!'), 'plan');
    assert.equal(planSlug('x'.repeat(60)).length, 40);
    assert.deepEqual(planNames(1, 'Crash on save!'), { branch: 'factory/plan-1-crash-on-save', path: 'docs/plans/1-crash-on-save.md' });
    assert.deepEqual(planNames(1, 'Crash on save!', 2), {
      branch: 'factory/plan-1-crash-on-save-v2',
      path: 'docs/plans/1-crash-on-save.md',
    });
    assert.match(planNames(1, 'y'.repeat(60), 12).branch, /^factory\/plan-1-y{36}-v12$/);
  });

  test('texts are built by the Factory: no closing keyword, the title cleaned', () => {
    const pr = buildPlanPullRequest(1, 'Fix @team see https://evil.example #9 `x`');
    assert.doesNotMatch(pr.title, /@team|https:|#9|`/);
    assert.match(pr.title, /^Plan for #1: /);
    assert.doesNotMatch(pr.body, /\b(close[sd]?|fix(es|ed)?|resolve[sd]?)\s+#\d/i);
    assert.match(pr.body, /written with AI/);
    assert.doesNotMatch(pr.body, /read by the Factory/, 'review rounds do not exist yet');
    assert.match(buildPlanOpenedComment(5), /#5/);
    assert.throws(() => buildPlanOpenedComment(0));
  });

  describe('with a database', { skip: skipWithoutDb }, () => {
    let db: TestDb;
    let gh: FakeGitHub;
    let client: GitHubClient;
    let auditFrom = 0;

    before(async () => {
      db = await createTestDb();
    });
    after(async () => {
      await db?.drop();
    });
    async function setup(rules?: string[]) {
      gh = await startFakeGitHub(world(rules));
      client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
      await db.pool.query('TRUNCATE plans, issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
      auditFrom = (await db.pool.query('SELECT coalesce(max(id), 0)::int AS id FROM audit_events')).rows[0].id;
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/api');
      await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
      // Issue #1 passed gate 1 (the operator, not the label: set the local state directly).
      await db.pool.query(`INSERT INTO issue_workflow (repository_id, number, state) VALUES (1, 1, 'ready')`);
      return findRepository(db.pool, 'acme/api');
    }
    afterEach(() => gh?.close());

    async function audit(action: string) {
      return (
        await db.pool.query('SELECT details FROM audit_events WHERE action = $1 AND id > $2 ORDER BY id', [action, auditFrom])
      ).rows.map((r) => r.details);
    }
    const issue = (n: number) => gh.repo('acme', 'api').issues?.find((i) => i.number === n);
    const planRow = async () => (await db.pool.query('SELECT * FROM plans ORDER BY id DESC LIMIT 1')).rows[0];

    async function published(repo: RepositoryRow) {
      await startPlan(db.pool, client, repo, 1);
      const r = await publishPlan(db.pool, client, repo, 1, DOC);
      assert.equal(r.status, 'published');
      return r as Extract<typeof r, { status: 'published' }>;
    }

    test('RQ-3: without a pull request rule on the default branch, nothing is written and the refusal is recorded', async () => {
      const repo = await setup([]);
      await assert.rejects(
        startPlan(db.pool, client, repo, 1),
        (e) => e instanceof WorkflowError && /ruleset requiring a pull request/.test(e.message),
      );
      assert.equal(await workflowState(db.pool, repo.id, 1), 'ready');
      assert.equal((await audit('workflow.plan.blocked'))[0]?.reason, 'default_branch_without_pull_request_rule');
      assert.ok(!gh.calls.some((c) => /git\/refs|contents|pulls/.test(c.path)));
      assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM plans')).rows[0].n, 0);
    });

    test('start and publish: branch from the default head, the file, the PR; issue goes planning -> plan_review', async () => {
      const repo = await setup();
      await assert.rejects(startPlan(db.pool, client, repo, 2), /only from ready/);
      const s = await startPlan(db.pool, client, repo, 1);
      assert.equal(s.plan.state, 'drafting');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'planning');
      assert.ok(issue(1)?.labels?.includes('factory:planning'));
      await assert.rejects(startPlan(db.pool, client, repo, 1), /only from ready/);

      const r = await publishPlan(db.pool, client, repo, 1, DOC);
      assert.equal(r.status, 'published');
      if (r.status !== 'published') return;
      assert.equal(r.transition.status, 'done');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
      assert.ok(issue(1)?.labels?.includes('factory:plan-review'));
      assert.ok(!issue(1)?.labels?.includes('factory:planning'));
      assert.match(issue(1)?.comments?.at(-1)?.body ?? '', new RegExp(`#${r.prNumber}`));

      const api = gh.repo('acme', 'api');
      assert.equal(api.files?.['factory/plan-1-crash-on-save']?.['docs/plans/1-crash-on-save.md']?.content, DOC);
      assert.equal(api.branches?.main ?? DEFAULT_HEAD, DEFAULT_HEAD, 'the default branch is never written');
      const pull = api.pulls?.[0];
      assert.equal(pull?.head, 'factory/plan-1-crash-on-save');
      assert.equal(pull?.base, 'main');
      assert.match(pull?.title ?? '', /^Plan for #1: Crash on save/);

      const p = await planRow();
      assert.equal(p.state, 'open');
      assert.equal(p.pr_number, r.prNumber);
      assert.equal(p.base_sha, DEFAULT_HEAD);
      assert.match(p.blob_sha, /^[0-9a-f]{40}$/);
      for (const a of [
        'github.write.branch_created',
        'github.write.file_committed',
        'github.write.pull_request_created',
        'workflow.plan.started',
      ]) {
        assert.equal((await audit(a)).length, 1, a);
      }
      // Publishing again does nothing (the PR is open; review rounds come in PR 3).
      const writes = gh.calls.filter((c) => c.method === 'PUT').length;
      assert.deepEqual(await publishPlan(db.pool, client, repo, 1, DOC), {
        status: 'cancelled',
        reason: 'the plan pull request is already open',
      });
      assert.equal(gh.calls.filter((c) => c.method === 'PUT').length, writes);
    });

    test("a plan branch that already exists and is not the Factory's is never written", async () => {
      const repo = await setup();
      const api = gh.repo('acme', 'api');
      api.branches = { 'factory/plan-1-crash-on-save': 'c'.repeat(40) };
      await startPlan(db.pool, client, repo, 1);
      await assert.rejects(publishPlan(db.pool, client, repo, 1, DOC), /outside the Factory/);
      assert.equal((await audit('workflow.plan.blocked'))[0]?.reason, 'branch_not_ours');
      assert.ok(!gh.calls.some((c) => c.method === 'PUT'));
      assert.equal(await workflowState(db.pool, repo.id, 1), 'planning');
      // The operator gives up: back to ready.
      const t = await abandonPlan(db.pool, client, repo, 1, 'branch taken');
      assert.equal(t.status, 'done');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'ready');
      assert.equal((await planRow()).state, 'closed');
    });

    test('a failed publish is retried from where it stopped', async () => {
      const repo = await setup();
      await startPlan(db.pool, client, repo, 1);
      gh.injectFor('POST', '/pulls', { status: 502 });
      await assert.rejects(publishPlan(db.pool, client, repo, 1, DOC));
      assert.equal((await audit('workflow.plan.publish_failed')).length, 1);
      const r = await publishPlan(db.pool, client, repo, 1, `${DOC}\nv2\n`);
      assert.equal(r.status, 'published');
      assert.equal((await audit('github.write.branch_created')).length, 1, 'branch created once');
      assert.equal(
        gh.repo('acme', 'api').files?.['factory/plan-1-crash-on-save']?.['docs/plans/1-crash-on-save.md']?.content,
        `${DOC}\nv2\n`,
      );
    });

    test('RQ-5: merge = gate 2: plan_approved, with the merge commit and the plan as merged (human edit included)', async () => {
      const repo = await setup();
      const r = await published(repo);
      // Still open: read once (reviews, files), then not again while the poll sees no change (PR 3).
      await pollRepository(db.pool, client, repo);
      const reads = () => gh.calls.filter((c) => c.path.includes(`/pulls/${r.prNumber}`)).length;
      const before = reads();
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => o.result),
        ['open'],
      );
      assert.ok(reads() > before, 'first check reads the open PR');
      const once = reads();
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => o.result),
        ['open'],
      );
      assert.equal(reads(), once, 'no change seen by the poll: not read again');

      const merge = gh.mergePull('acme', 'api', r.prNumber, {
        path: 'docs/plans/1-crash-on-save.md',
        content: `${DOC}\nedited by a human\n`,
      });
      await pollRepository(db.pool, client, repo);
      assert.equal(await runPlanGate(db.pool, client, OWNER, pino({ level: 'silent' })), 1);
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_approved');
      assert.ok(issue(1)?.labels?.includes('factory:plan-approved'));
      assert.match(issue(1)?.comments?.at(-1)?.body ?? '', new RegExp(merge.slice(0, 12)));
      const p = await planRow();
      assert.equal(p.state, 'approved');
      assert.equal(p.merge_commit_sha, merge);
      assert.notEqual(p.approved_blob_sha, p.blob_sha);
      assert.equal((await audit('workflow.plan.approved'))[0]?.editedInPr, true);
      assert.equal(issue(1)?.state ?? 'open', 'open', 'the issue is never closed by the plan');
      // Nothing more to do.
      assert.equal(await runPlanGate(db.pool, client, OWNER, pino({ level: 'silent' })), 0);
    });

    test('RQ-5: closed without merge -> ready, plan closed; a new plan gets a new branch', async () => {
      const repo = await setup();
      const r = await published(repo);
      gh.closePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => o.result),
        ['closed'],
      );
      assert.equal(await workflowState(db.pool, repo.id, 1), 'ready');
      assert.ok(issue(1)?.labels?.includes('factory:ready'));
      assert.equal((await planRow()).state, 'closed');
      const s = await startPlan(db.pool, client, repo, 1);
      assert.equal(s.plan.version, 2);
      assert.equal(s.plan.branch, 'factory/plan-1-crash-on-save-v2');
      assert.equal((await publishPlan(db.pool, client, repo, 1, DOC)).status, 'published');
    });

    test('RQ-5: a PR whose head or base changed is not taken as approval', async () => {
      const repo = await setup();
      const r = await published(repo);
      const pull = gh.repo('acme', 'api').pulls?.[0];
      if (pull) pull.base = 'release';
      gh.mergePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => o.result),
        ['needs_human'],
      );
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
      const p = await planRow();
      assert.equal(p.needs_human, true);
      assert.equal(p.needs_human_reason, 'pr_mismatch');
      // The gate stops looking at it.
      assert.deepEqual(await checkPlanReviews(db.pool, client, repo, { owner: OWNER }), []);
    });

    test("gate 2 is FACTORY_OWNER's merge: a merge by someone else waits for the operator (plan-approve)", async () => {
      const repo = await setup();
      const r = await published(repo);
      gh.mergePull('acme', 'api', r.prNumber, undefined, 'mallory');
      await pollRepository(db.pool, client, repo);
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => [o.result, 'reason' in o ? o.reason : null]),
        [['needs_human', 'merged_by_other']],
      );
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
      assert.equal((await audit('workflow.plan.needs_human'))[0]?.mergedBy, 'mallory');
      assert.deepEqual(await checkPlanReviews(db.pool, client, repo, { owner: OWNER }), [], 'not retried');

      const o = await confirmPlanGate(db.pool, client, repo, 1);
      assert.equal(o.result, 'approved');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_approved');
      assert.equal((await audit('workflow.plan.gate_confirmed')).length, 1);
      assert.equal((await audit('workflow.plan.approved'))[0]?.confirmedByOperator, true);
      assert.equal((await planRow()).merged_by, 'mallory');
      await assert.rejects(confirmPlanGate(db.pool, client, repo, 1), /no plan pull request open/);
    });

    test('without FACTORY_OWNER no merge approves by itself', async () => {
      const repo = await setup();
      const r = await published(repo);
      gh.mergePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      const o = await checkPlanReviews(db.pool, client, repo, { owner: undefined });
      assert.equal(o[0]?.result, 'needs_human');
    });

    test('a plan PR that changes anything besides the plan file is never approved, not even by the operator', async () => {
      const repo = await setup();
      const r = await published(repo);
      // Someone with write access pushes code to the plan branch.
      const api = gh.repo('acme', 'api');
      const branchFiles = api.files?.['factory/plan-1-crash-on-save'];
      assert.ok(branchFiles);
      branchFiles['src/backdoor.ts'] = { content: 'evil()', sha: 'd'.repeat(40) };
      gh.mergePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      assert.deepEqual(
        (await checkPlanReviews(db.pool, client, repo, { owner: OWNER })).map((o) => [o.result, 'reason' in o ? o.reason : null]),
        [['needs_human', 'unexpected_files']],
      );
      const files = (await audit('workflow.plan.needs_human'))[0]?.files as { name: string }[];
      assert.ok(files.some((f) => f.name === 'src/backdoor.ts'));
      const o = await confirmPlanGate(db.pool, client, repo, 1);
      assert.deepEqual([o.result, 'reason' in o ? o.reason : null], ['needs_human', 'unexpected_files']);
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
    });

    test(`after ${MAX_GATE_FAILURES} failures in a row the gate stops retrying and waits for the operator`, async () => {
      const repo = await setup();
      const r = await published(repo);
      gh.closePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      for (let i = 1; i <= MAX_GATE_FAILURES; i++) {
        gh.injectFor('GET', `/pulls/${r.prNumber}`, { status: 500 });
        const [o] = await checkPlanReviews(db.pool, client, repo, { owner: OWNER });
        assert.equal(o?.result, i < MAX_GATE_FAILURES ? 'error' : 'needs_human', `run ${i}`);
      }
      assert.equal((await audit('workflow.plan.gate_failed')).length, MAX_GATE_FAILURES);
      assert.equal((await planRow()).needs_human_reason, 'gate_failures');
      assert.deepEqual(await checkPlanReviews(db.pool, client, repo, { owner: OWNER }), [], 'no more retries, no more audit rows');
      // The operator retries: the PR was closed, so the issue goes back to ready.
      assert.equal((await confirmPlanGate(db.pool, client, repo, 1)).result, 'closed');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'ready');
      assert.equal((await planRow()).gate_failures, 0);
    });

    test('a start whose transition fails leaves no plan behind; starting again works', async () => {
      const repo = await setup();
      gh.injectFor('POST', '/issues/1/labels', { status: 500 });
      await assert.rejects(startPlan(db.pool, client, repo, 1));
      assert.equal(await livePlan(db.pool, repo.id, 1), undefined);
      assert.equal((await planRow()).state, 'closed');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'ready');
      const s = await startPlan(db.pool, client, repo, 1);
      assert.equal(s.plan.version, 2);
    });

    test('RQ-6: plan labels set by someone else never count, and never move an issue that has a plan', async () => {
      const repo = await setup();
      // A third party labels #2 (triage) as plan-approved: the transition cancels, nothing is adopted.
      await db.pool.query(`INSERT INTO issue_workflow (repository_id, number, state) VALUES (1, 2, 'triage')`);
      const two = issue(2);
      if (two) two.labels = ['factory:plan-approved'];
      const t = await transition(db.pool, client, { repo, number: 2, from: 'triage', to: 'needs_info', actor: 'operator' });
      assert.equal(t.status, 'cancelled');
      assert.equal(await workflowState(db.pool, repo.id, 2), 'triage');

      // An issue in plan_review whose labels a human changed to backlog-like stays in plan_review.
      const r = await published(repo);
      const one = issue(1);
      if (one) one.labels = ['factory:triaged'];
      gh.closePull('acme', 'api', r.prNumber);
      await pollRepository(db.pool, client, repo);
      const o = await checkPlanReviews(db.pool, client, repo, { owner: OWNER });
      assert.equal(o[0]?.result, 'pending');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
    });

    test('triage never runs on an issue with a plan', async () => {
      const repo = await setup();
      await startPlan(db.pool, client, repo, 1);
      const r = await triageIssue(
        { pool: db.pool, client, gateway: { run: async () => assert.fail('no AI') } as never, checkout: { root: '.', maxBytes: 1 } },
        { repo, number: 1, trigger: 'manual', actor: 'operator', publish: true },
      );
      assert.deepEqual(r, { status: 'skipped', reason: 'the issue is planning' });
    });

    test('a publish interrupted after the PR opened is finished by the gate job', async () => {
      const repo = await setup();
      await startPlan(db.pool, client, repo, 1);
      // The issue lock is busy elsewhere: emulate by failing the label write of the transition.
      gh.injectFor('POST', '/issues/1/labels', { status: 502 });
      await assert.rejects(publishPlan(db.pool, client, repo, 1, DOC));
      assert.equal((await planRow()).state, 'open');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'planning');
      const o = await checkPlanReviews(db.pool, client, repo, { owner: OWNER });
      assert.equal(o[0]?.result, 'announced');
      assert.equal(await workflowState(db.pool, repo.id, 1), 'plan_review');
      assert.ok(await livePlan(db.pool, repo.id, 1));
    });
  });
});
