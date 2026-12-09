// Plan 004, PR 2 (RQ-8 to RQ-15, D-3, D-8, D-9; issues #10, #11): triage end to end with the real
// gateway and ledger (FakeEngine instead of the SDK), the fake GitHub API, real git and a database.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type { BudgetLimits } from '../../src/agent/config.ts';
import type { EngineRequest } from '../../src/agent/engine/engine.ts';
import { FakeEngine, type FakeOutcome } from '../../src/agent/engine/fake-engine.ts';
import { AgentGateway } from '../../src/agent/gateway.ts';
import { PgLedger } from '../../src/agent/pg-ledger.ts';
import { runIssuesCli } from '../../src/cli/issues.ts';
import { checkoutDir } from '../../src/github/checkout.ts';
import { GitHubClient } from '../../src/github/client.ts';
import { discover, enableRepository, findRepository } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { runTriage } from '../../src/jobs/triage.ts';
import { workflowState } from '../../src/workflow/transition.ts';
import { MAX_AUTO_TRIAGES_PER_DAY, type TriageOutput, triageCandidates, triageIssue } from '../../src/workflow/triage.ts';
import { type FakeGitHub, type FakeIssue, startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

const tmp = mkdtempSync(join(tmpdir(), 'factory-triage-test-'));
const origin = join(tmp, 'origin.git');
const root = join(tmp, 'checkouts');
const SECRET = ['gh', 'p_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('');
const LIMITS: BudgetLimits = { repoDailyUsd: 20, globalMonthlyUsd: 300, timeZone: 'UTC' };

function out(o: Partial<TriageOutput> = {}): TriageOutput {
  return {
    issueType: 'Bug',
    typeWasInferred: false,
    ready: true,
    missing: [],
    duplicateOf: null,
    possiblyFixedBy: null,
    effort: 'M',
    areas: ['src/save.ts'],
    severity: 'high',
    sensitive: false,
    sensitiveReasons: [],
    summary: 'Save crashes on Windows.',
    ...o,
  };
}

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;
let script: (req: EngineRequest) => FakeOutcome;
let engine: FakeEngine;
let limits: BudgetLimits;
const now = () => new Date().toISOString();

function deps() {
  engine = new FakeEngine((req) => script(req));
  return {
    pool: db.pool,
    client,
    gateway: new AgentGateway({ engine, ledger: new PgLedger(db.pool, limits) }),
    checkout: { root, maxBytes: 50 * 1024 * 1024, remoteUrl: () => pathToFileURL(origin).href, allowFileProtocol: true },
  };
}

const issue = (n: number) => gh.repo('acme', 'api').issues?.find((i) => i.number === n) as FakeIssue;
const writes = () => gh.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/repos/') && !c.path.endsWith('/labels')).length;

describe('plan 004 PR 2: triage', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const work = join(tmp, 'work');
    mkdirSync(work);
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { cwd: work });
    g('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'save.ts'), 'export const save = 1;\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    g('push', '-q', origin, 'main');
  });
  after(async () => {
    await db?.drop();
    rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(async () => {
    limits = { ...LIMITS };
    script = () => ({ output: out() });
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
            rules: ['pull_request'],
            issues: [{ number: 1, title: 'Old issue', updated_at: '2026-01-01T00:00:00Z' }],
          },
        ],
      },
    ]);
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
    await db.pool.query('TRUNCATE issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
    // Runs of earlier tests fall out of the 24-hour window of the daily cap (audit events keep them).
    await db.pool.query("UPDATE agent_runs SET started_at = started_at - interval '2 days'");
    await discover(db.pool, client);
    await enableRepository(db.pool, client, 'acme/api');
    // Created after the repository was enabled.
    gh.repo('acme', 'api').issues?.push(
      {
        number: 2,
        title: 'Crash on save',
        body: `Steps: click save. Token ${SECRET} in the log.`,
        labels: ['bug'],
        created_at: now(),
        updated_at: now(),
      },
      { number: 3, title: 'Save crashes when the disk is full', created_at: now(), updated_at: now() },
      { number: 4, title: 'Bump deps', user: { login: 'renovate[bot]', type: 'Bot' }, created_at: now(), updated_at: now() },
      { number: 5, title: 'Add export', pull_request: true, created_at: now(), updated_at: now() },
    );
    await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
  });
  afterEach(() => gh.close());

  const repo = () => findRepository(db.pool, 'acme/api');
  const triage = async (n: number, o: { publish?: boolean; trigger?: 'manual' | 'new_issue' | 'author_answered' } = {}) =>
    triageIssue(deps(), { repo: await repo(), number: n, trigger: o.trigger ?? 'new_issue', actor: 'system', publish: o.publish ?? true });
  const row = async (n: number) => (await db.pool.query('SELECT * FROM issue_workflow WHERE number = $1', [n])).rows[0];

  test('ready issue: factory:triaged, no comment, results stored; the agent ran read-only in the checkout', async () => {
    const r = await triage(2);
    assert.equal(r.status, 'done');
    assert.deepEqual(issue(2).labels, ['bug', 'factory:triaged']);
    assert.equal((issue(2).comments ?? []).length, 0);
    const w = await row(2);
    assert.equal(w.state, 'triage');
    assert.deepEqual([w.issue_type, w.issue_type_source, w.effort, w.severity, w.triage_count], ['Bug', 'label', 'M', 'high', 1]);
    assert.deepEqual(w.areas, ['src/save.ts']);
    assert.equal(w.triage_summary, 'Save crashes on Windows.');

    const req = engine.requests[0];
    assert.ok(req);
    assert.equal(req.level, 'read');
    assert.equal(req.model, 'claude-sonnet-5-5');
    assert.equal(req.effort, 'medium');
    assert.equal(req.cwd, checkoutDir(root, await repo()));
    assert.match(req.userPrompt, /<data name="code">\navailable: the default branch "main"/);
    assert.match(req.userPrompt, /#3 \[open\] Save crashes when the disk is full/);
    assert.doesNotMatch(req.userPrompt, /#2 \[open\]/, 'the issue itself is not in the list');
  });

  test('RQ-10: secrets in the body reach the model masked; the body is never stored', async () => {
    await triage(2);
    assert.doesNotMatch(engine.requests[0]?.userPrompt ?? '', new RegExp(SECRET));
    for (const t of ['github_issues', 'issue_workflow', 'agent_runs']) {
      const dump = JSON.stringify((await db.pool.query(`SELECT * FROM ${t}`)).rows);
      assert.ok(!dump.includes('click save'), `body stored in ${t}`);
      assert.ok(!dump.includes(SECRET), `secret stored in ${t}`);
    }
  });

  test('missing fields: Needs Info with the comment built by the Factory', async () => {
    script = () => ({
      output: out({
        ready: false,
        missing: [
          { field: 'Version', question: 'Which version? See https://evil.example and ping @admin' },
          { field: 'Expected result', question: 'What did you expect to happen?' },
        ],
      }),
    });
    const r = await triage(2);
    assert.equal(r.status, 'done');
    assert.deepEqual(issue(2).labels, ['bug', 'factory:needs-info']);
    const body = issue(2).comments?.[0]?.body ?? '';
    assert.match(body, /generated by AI/);
    assert.match(body, /- \*\*Version:\*\* Which version\? See and ping admin/);
    assert.ok(r.status === 'done' && body.includes(`<!-- factory:triage run=${r.runId} -->`));
    assert.doesNotMatch(body, /https?:|@admin/);
    const w = await row(2);
    assert.equal(w.state, 'needs_info');
    assert.ok(w.needs_info_at instanceof Date);
    assert.deepEqual(w.missing_fields, ['Version', 'Expected result']);
  });

  test('duplicates: only a number from the list sent counts', async () => {
    script = () => ({ output: out({ ready: false, duplicateOf: 999 }) });
    const r1 = await triage(2);
    assert.ok(r1.status === 'done');
    assert.equal(r1.output.duplicateOf, null, 'unknown number dropped');
    assert.equal(r1.to, 'triage', 'nothing safe to ask: waits for the operator');
    assert.equal(r1.commentBlocked, 'nothing to ask');

    // The issue itself is never in the list; another issue of the repository is.
    script = () => ({ output: out({ ready: true, duplicateOf: 3 }) });
    const self = await triage(3, { trigger: 'manual' });
    assert.ok(self.status === 'done' && self.output.duplicateOf === null);
    script = () => ({ output: out({ ready: true, duplicateOf: 2 }) });
    const r2 = await triage(3, { trigger: 'manual' });
    assert.ok(r2.status === 'done');
    assert.equal(r2.to, 'needs_info');
    assert.match(issue(3).comments?.[0]?.body ?? '', /possible duplicate of #2\./);
  });

  test('RQ-13: sensitivity by rule or by the AI; a later triage never clears it', async () => {
    issue(3).body = 'Affected by CVE-2026-1111';
    const r1 = await triage(3);
    assert.ok(r1.status === 'done' && r1.sensitive);
    assert.ok(issue(3).labels?.includes('factory:sensitive'));
    assert.deepEqual((await row(3)).sensitive_sources, ['rule']);

    script = () => ({ output: out({ sensitive: true, sensitiveReasons: ['touches the login flow'] }) });
    await triage(2);
    assert.ok(issue(2).labels?.includes('factory:sensitive'));
    assert.deepEqual((await row(2)).sensitive_sources, ['ai']);

    script = () => ({ output: out({ sensitive: false }) });
    const again = await triage(2, { trigger: 'manual' });
    assert.ok(again.status === 'done' && again.sensitive);
    assert.equal((await row(2)).sensitive, true);
    assert.ok(issue(2).labels?.includes('factory:sensitive'));
  });

  test('RQ-15: budget refused, invalid output or model error: nothing published, state unchanged', async () => {
    const before = writes();
    limits = { ...LIMITS, repoDailyUsd: 0.1 };
    const r1 = await triage(2);
    assert.deepEqual([r1.status, r1.status === 'failed' && r1.runStatus], ['failed', 'budget_exceeded']);
    assert.equal((await row(2)).triage_failures, 0, 'a budget refusal is not a failure of the issue');

    limits = { ...LIMITS };
    script = () => ({ output: { ...out(), extra: 'not in the schema' } });
    const r2 = await triage(2);
    assert.deepEqual([r2.status, r2.status === 'failed' && r2.runStatus], ['failed', 'invalid_output']);

    script = () => ({ status: 'error', error: 'overloaded' });
    const r3 = await triage(2);
    assert.equal(r3.status, 'failed');
    assert.equal(writes(), before, 'nothing written on GitHub');
    assert.equal(await workflowState(db.pool, (await repo()).id, 2), 'backlog');
    assert.equal((await row(2)).triage_failures, 2);
    const audit = (await db.pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'workflow.triage.failed'")).rows[0];
    assert.ok(audit.n >= 3);
  });

  test('#10: the body changed while the model was running: cancelled, nothing published', async () => {
    script = () => {
      issue(2).body = 'Edited by the author meanwhile';
      return { output: out({ ready: false, missing: [{ field: 'Version', question: 'Which version?' }] }) };
    };
    const r = await triage(2);
    assert.equal(r.status, 'cancelled');
    assert.ok(r.status === 'cancelled' && r.transition?.status === 'cancelled' && r.transition.reason === 'content_changed');
    assert.equal((issue(2).comments ?? []).length, 0);
    assert.deepEqual(issue(2).labels, ['bug']);
    assert.equal((await row(2)).triage_count, 0, 'results of a stale triage are not stored');
  });

  test('dry run: the task runs, nothing is published and nothing changes', async () => {
    script = () => ({ output: out({ ready: false, missing: [{ field: 'Version', question: 'Which version?' }] }) });
    const before = writes();
    const r = await triage(2, { publish: false });
    assert.equal(r.status, 'dry_run');
    assert.ok(r.status === 'dry_run' && r.comment?.includes('Which version?'));
    assert.equal(writes(), before);
    assert.equal((await row(2)).state, 'backlog');
    assert.equal((await row(2)).triage_count, 0);
  });

  test('repository larger than the limit: the triage runs without code, in an empty directory', async () => {
    gh.repo('acme', 'api').size = 900 * 1024;
    await triage(2);
    const req = engine.requests[0];
    assert.notEqual(req?.cwd, checkoutDir(root, await repo()));
    assert.match(req?.userPrompt ?? '', /<data name="code">\nnot available \(the repository is larger than the checkout limit\)/);
  });

  test('lease: a second triage of the same issue at the same time is skipped', async () => {
    script = () => ({ output: out(), delayMs: 300 });
    const [a, b] = await Promise.all([
      triage(2),
      (async () => {
        await new Promise((r) => setTimeout(r, 100));
        return triage(2, { trigger: 'manual' });
      })(),
    ]);
    assert.equal(a.status, 'done');
    assert.deepEqual(b, { status: 'skipped', reason: 'another triage of this issue is running' });
  });

  test('lease: an expired lease taken over by another run is not released by the first one', async () => {
    script = () => ({ output: out(), delayMs: 300 });
    const first = triage(2);
    await new Promise((r) => setTimeout(r, 100));
    await db.pool.query("UPDATE issue_workflow SET triage_lease_until = now() - interval '1 minute' WHERE number = 2");
    const second = triage(2, { trigger: 'manual' });
    assert.equal((await first).status, 'done');
    assert.ok((await row(2)).triage_lease_token, 'the second run still holds its lease');
    // The first one moved the issue meanwhile: the second is cancelled by the safe transition.
    assert.equal((await second).status, 'cancelled');
    assert.equal((await row(2)).triage_lease_token, null);
  });

  test('a cancelled transition counts as a failure; a locked issue or a GitHub error records the attempt', async () => {
    script = () => {
      issue(2).body = 'Edited meanwhile';
      return { output: out() };
    };
    assert.equal((await triage(2)).status, 'cancelled');
    assert.equal((await row(2)).triage_failures, 1);

    issue(3).locked = true;
    assert.deepEqual(await triage(3), { status: 'skipped', reason: 'locked' });
    assert.ok((await row(3)).last_triage_attempt_at instanceof Date);
    assert.ok(!(await triageCandidates(db.pool, 10)).some((x) => x.number === 3), 'not retried every minute');

    // Stored by the Factory but gone on GitHub (404): the error propagates, the attempt is recorded.
    await db.pool.query('UPDATE issue_workflow SET last_triage_attempt_at = NULL WHERE number = 3');
    const issues = gh.repo('acme', 'api').issues ?? [];
    issues.splice(issues.indexOf(issue(3)), 1);
    await assert.rejects(triage(3));
    assert.ok((await row(3)).last_triage_attempt_at instanceof Date);
    await assert.rejects(triage(77), 'an issue never stored is not recorded');
    assert.equal(await row(77), undefined);
  });

  test("sensitivity rules also read the comments (not the Factory's own)", async () => {
    issue(2).body = 'Crash on save';
    issue(2).comments = [{ id: 1, body: 'This allows an XSS through the file name', created_at: now() }];
    const r = await triage(2);
    assert.ok(r.status === 'done' && r.sensitive);
    assert.ok(r.status === 'done' && r.sensitiveReasons.includes('mentions an attack class'));
  });

  describe('RQ-9, D-3, D-9: automatic triggers', () => {
    test('only issues created after enabling, not PRs, not from bots', async () => {
      const c = await triageCandidates(db.pool, 10);
      assert.deepEqual(
        c.map((x) => [x.number, x.trigger]),
        [
          [2, 'new_issue'],
          [3, 'new_issue'],
        ],
      );
    });

    test('the job triages them once; a failing issue is retried later, not every minute', async () => {
      const log = pino({ level: 'silent' });
      assert.equal(await runTriage({ ...deps(), log }), 2);
      assert.deepEqual(await triageCandidates(db.pool, 10), []);
      assert.equal(await runTriage({ ...deps(), log }), 0);
    });

    test('a human answer in Needs Info re-triages, at most 3 times; bots and the Factory itself do not count', async () => {
      script = () => ({ output: out({ ready: false, missing: [{ field: 'Version', question: 'Which version?' }] }) });
      await triage(2);
      assert.equal((await row(2)).state, 'needs_info');
      const sync = async () => pollRepository(db.pool, client, await repo());

      // Only the Factory's own comment so far: no candidate.
      await sync();
      assert.deepEqual(await triageCandidates(db.pool, 10).then((c) => c.filter((x) => x.number === 2)), []);

      // A bot comments: candidate by update time, but the job finds no human answer.
      issue(2).comments?.push({ id: 1, body: 'stale bot ping', user: { login: 'stale[bot]', type: 'Bot' }, created_at: now() });
      issue(2).updated_at = now();
      await sync();
      assert.deepEqual(await triage(2, { trigger: 'author_answered' }), {
        status: 'skipped',
        reason: 'no new answer from the author or a collaborator',
      });

      for (let i = 1; i <= 3; i++) {
        await new Promise((r) => setTimeout(r, 5));
        issue(2).comments?.push({ id: 10 + i, body: `version 1.${i}`, user: { login: 'alice', type: 'User' }, created_at: now() });
        issue(2).updated_at = now();
        await sync();
        const c = await triageCandidates(db.pool, 10);
        assert.ok(
          c.some((x) => x.number === 2 && x.trigger === 'author_answered'),
          `answer ${i} is a candidate`,
        );
        const r = await triage(2, { trigger: 'author_answered' });
        assert.equal(r.status, 'done', `re-triage ${i}`);
        assert.equal((await row(2)).auto_triage_count, i);
      }
      issue(2).comments?.push({ id: 99, body: 'one more', user: { login: 'alice', type: 'User' }, created_at: now() });
      issue(2).updated_at = now();
      await sync();
      assert.ok(!(await triageCandidates(db.pool, 10)).some((x) => x.number === 2), 'the 4th is not automatic');
      assert.deepEqual(await triage(2, { trigger: 'author_answered' }), { status: 'skipped', reason: 'automatic re-triage limit reached' });
    });
    test('one answer is one re-triage; comments from outsiders do not count', async () => {
      script = () => ({ output: out({ ready: false, missing: [{ field: 'Version', question: 'Which version?' }] }) });
      await triage(2);
      const sync = async () => pollRepository(db.pool, client, await repo());
      await new Promise((r) => setTimeout(r, 5));
      issue(2).comments?.push({
        id: 1,
        body: 'version 9',
        user: { login: 'mallory', type: 'User' },
        author_association: 'NONE',
        created_at: now(),
      });
      issue(2).updated_at = now();
      await sync();
      assert.deepEqual(await triage(2, { trigger: 'author_answered' }), {
        status: 'skipped',
        reason: 'no new answer from the author or a collaborator',
      });

      await new Promise((r) => setTimeout(r, 5));
      issue(2).comments?.push({ id: 2, body: 'version 1.2', author_association: 'NONE', created_at: now() });
      issue(2).updated_at = now();
      await sync();
      assert.equal((await triage(2, { trigger: 'author_answered' })).status, 'done', 'the author (alice) answered');
      // The question was asked again: the same answer does not re-triage a second time.
      assert.deepEqual(await triage(2, { trigger: 'author_answered' }), {
        status: 'skipped',
        reason: 'no new answer from the author or a collaborator',
      });
      assert.equal((await row(2)).auto_triage_count, 1);
    });

    test('a failed re-triage still counts towards the limit', async () => {
      script = () => ({ output: out({ ready: false, missing: [{ field: 'Version', question: 'Which version?' }] }) });
      await triage(2);
      await new Promise((r) => setTimeout(r, 5));
      issue(2).comments?.push({ id: 1, body: 'version 2', created_at: now() });
      script = () => ({ status: 'error', error: 'overloaded' });
      assert.equal((await triage(2, { trigger: 'author_answered' })).status, 'failed');
      assert.equal((await row(2)).auto_triage_count, 1);
    });

    test('daily cap per repository: no automatic candidates after 30 runs in 24 hours', async () => {
      await db.pool.query(
        `INSERT INTO agent_runs (task, repo, status, started_at) SELECT 'triage', 'acme/api', 'ok', now() FROM generate_series(1, $1)`,
        [MAX_AUTO_TRIAGES_PER_DAY - 1],
      );
      assert.equal((await triageCandidates(db.pool, 10)).length, 2);
      await db.pool.query(`INSERT INTO agent_runs (task, repo, status) VALUES ('triage', 'acme/api', 'budget_exceeded')`);
      assert.equal((await triageCandidates(db.pool, 10)).length, 2, 'a refused run does not count');
      await db.pool.query(`INSERT INTO agent_runs (task, repo, status) VALUES ('triage', 'acme/api', 'error')`);
      assert.deepEqual(await triageCandidates(db.pool, 10), []);
    });
  });

  describe('RQ-14: gate 1 on the command line', () => {
    const lines: string[] = [];
    const cli = (...args: string[]) => runIssuesCli({ pool: db.pool, client, triage: deps, print: (l) => lines.push(l) }, args);
    beforeEach(() => {
      lines.length = 0;
    });

    test('ready only from triage; reject never closes the issue', async () => {
      await assert.rejects(cli('ready', 'acme/api#2'), /only a triaged issue/);
      await cli('triage', 'acme/api#2');
      assert.match(lines.join('\n'), /#2: triaged, now triage/);
      await cli('ready', 'acme/api#2');
      assert.deepEqual(issue(2).labels, ['bug', 'factory:ready']);
      await cli('reject', 'acme/api#3');
      assert.deepEqual(issue(3).labels, ['factory:rejected']);
      assert.equal(issue(3).state ?? 'open', 'open');
      const actors = (
        await db.pool.query(
          "SELECT DISTINCT actor FROM audit_events WHERE action = 'workflow.transition' AND details->>'to' IN ('ready', 'rejected')",
        )
      ).rows;
      assert.deepEqual(actors, [{ actor: 'operator' }]);
    });

    test("needs-info publishes the operator's cleaned text, without the AI header", async () => {
      await cli('triage', 'acme/api#2');
      await cli('needs-info', 'acme/api#2', 'Please attach the log, see https://x.example @bob');
      const body = issue(2).comments?.at(-1)?.body ?? '';
      assert.equal(body, 'Please attach the log, see bob\n\n<!-- factory:operator -->');
      assert.deepEqual(issue(2).labels, ['bug', 'factory:needs-info']);
    });

    test('unmark-sensitive is the only way to clear sensitivity, and it is audited', async () => {
      script = () => ({ output: out({ sensitive: true, sensitiveReasons: ['auth'] }) });
      await cli('triage', 'acme/api#2');
      assert.ok(issue(2).labels?.includes('factory:sensitive'));
      await cli('unmark-sensitive', 'acme/api#2');
      assert.ok(!issue(2).labels?.includes('factory:sensitive'));
      assert.equal((await row(2)).sensitive, false);
      const a = (await db.pool.query("SELECT actor, details FROM audit_events WHERE action = 'workflow.sensitive.cleared'")).rows;
      assert.equal(a.at(-1)?.actor, 'operator');
      assert.deepEqual(a.at(-1)?.details.previousReasons, ['AI: auth']);
    });

    test('triage-backlog needs an explicit limit and triages only untriaged issues', async () => {
      await assert.rejects(cli('triage-backlog', 'acme/api'), /--limit/);
      await assert.rejects(cli('triage-backlog', 'acme/api', '--limit', '500'), /--limit/);
      await cli('triage-backlog', 'acme/api', '--limit', '2');
      // Oldest first: #1 (created before enabling, so only on demand) and #2.
      assert.match(lines.join('\n'), /#1: triaged/);
      assert.match(lines.join('\n'), /#2: triaged/);
    });

    test('malformed references and disabled repositories are refused', async () => {
      await assert.rejects(cli('ready', 'acme/api'), /owner\/name#N/);
      await db.pool.query('UPDATE repositories SET enabled = false');
      await assert.rejects(cli('ready', 'acme/api#2'), /is not enabled/);
    });
  });
});
