// Plan 004, PR 3: daily prioritization (RQ-17 to RQ-23) and issue #15, against the fake GitHub API
// and a real temporary database. The score itself is pure and tested without the database.

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import { runIssuesCli } from '../../src/cli/issues.ts';
import { GitHubClient } from '../../src/github/client.ts';
import { discover, enableRepository, findRepository } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { runPrioritize } from '../../src/jobs/prioritize.ts';
import {
  bandOf,
  isStalled,
  localDay,
  type PriorityInput,
  prioritizeRepository,
  scoreIssue,
  setAutoReorder,
  WEIGHTS,
} from '../../src/workflow/priority.ts';
import { type FakeGitHub, type FakeIssue, startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

const NOW = new Date('2026-12-09T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

const plain: PriorityInput = {
  labels: [],
  nativeType: null,
  triagedType: null,
  severity: null,
  effort: null,
  sensitive: false,
  areas: [],
  reactions: 0,
  comments: 0,
  createdAt: NOW,
};

describe('RQ-17, RQ-19, RQ-22: the score (code, no AI)', () => {
  test('the weights of the spec add up to 100', () => {
    assert.equal(
      Object.values(WEIGHTS).reduce((a, b) => a + b, 0),
      100,
    );
  });

  test('nothing known: neutral type and effort, no impact, no age, no risk', () => {
    const s = scoreIssue(plain, NOW);
    assert.equal(s.score, 23);
    assert.equal(s.band, 'p3');
    assert.deepEqual(s.components.severity, { points: 15, max: 30, reason: 'type unknown (neutral)' });
    assert.deepEqual(s.components.effort, { points: 8, max: 15, reason: 'effort unknown (neutral)' });
    assert.deepEqual(s.components.impact, { points: 0, max: 25, reason: '0 reactions, 0 comments' });
  });

  test('every criterion at its maximum is 100, P0', () => {
    const s = scoreIssue(
      {
        ...plain,
        triagedType: 'Bug',
        severity: 'critical',
        effort: 'S',
        sensitive: true,
        reactions: 15,
        comments: 16,
        createdAt: daysAgo(200),
      },
      NOW,
    );
    assert.equal(s.score, 100);
    assert.equal(s.band, 'p0');
    for (const [k, c] of Object.entries(s.components)) assert.equal(c.points, c.max, k);
  });

  const cases: [string, Partial<PriorityInput>, keyof typeof WEIGHTS, number, string][] = [
    ['bug from the label, severity unknown', { labels: ['bug'] }, 'severity', 18, 'bug, severity unknown'],
    ['bug high (triage)', { triagedType: 'Bug', severity: 'high' }, 'severity', 24, 'bug, severity high'],
    ['bug low (triage)', { triagedType: 'Bug', severity: 'low' }, 'severity', 10, 'bug, severity low'],
    ['native Feature type', { nativeType: 'Feature' }, 'severity', 12, 'feature'],
    ['task from the label', { labels: ['chore'] }, 'severity', 8, 'task'],
    ['security label', { labels: ['security'] }, 'severity', 30, 'security issue'],
    ['one reaction', { reactions: 1 }, 'impact', 5, '1 reaction, 0 comments'],
    ['seven interactions', { reactions: 4, comments: 3 }, 'impact', 15, '4 reactions, 3 comments'],
    ['90 days open', { createdAt: daysAgo(90) }, 'age', 8, 'open for 90 days'],
    ['sensitive', { sensitive: true }, 'risk', 15, 'sensitive'],
    ['factory:sensitive label', { labels: ['factory:sensitive'] }, 'risk', 15, 'sensitive'],
    ['many code areas', { areas: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'risk', 8, 'touches 6 code areas'],
    ['effort M', { effort: 'M' }, 'effort', 9, 'effort M'],
    ['effort L', { effort: 'L' }, 'effort', 3, 'effort L'],
  ];
  for (const [name, change, criterion, points, reason] of cases) {
    test(`criterion: ${name}`, () => {
      assert.deepEqual(scoreIssue({ ...plain, ...change }, NOW).components[criterion], { points, max: WEIGHTS[criterion], reason });
    });
  }

  test('bands: P0 >= 80, P1 >= 60, P2 >= 35, P3 below', () => {
    assert.deepEqual([100, 80, 79, 60, 59, 35, 34, 0].map(bandOf), ['p0', 'p0', 'p1', 'p1', 'p2', 'p2', 'p3', 'p3']);
  });

  test('stalled: P0 2 days, P1 7, P2 30, P3 90', () => {
    const cases: [Parameters<typeof isStalled>[0], number, boolean][] = [
      ['p0', 1, false],
      ['p0', 3, true],
      ['p1', 6, false],
      ['p1', 8, true],
      ['p2', 29, false],
      ['p2', 31, true],
      ['p3', 89, false],
      ['p3', 91, true],
    ];
    for (const [band, days, stalled] of cases) assert.equal(isStalled(band, daysAgo(days), NOW), stalled, `${band} ${days}d`);
  });

  test('local day and hour in the instance TZ', () => {
    assert.deepEqual(localDay(new Date('2026-12-09T08:30:00Z'), 'UTC'), { date: '2026-12-09', hour: 8 });
    assert.deepEqual(localDay(new Date('2026-12-09T02:30:00Z'), 'America/Sao_Paulo'), { date: '2026-12-08', hour: 23 });
  });
});

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;
const silent = pino({ level: 'silent' });

describe('plan 004 PR 3: prioritization run', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await db?.drop();
  });

  beforeEach(async () => {
    gh = await startFakeGitHub([
      {
        id: 11,
        account: 'acme',
        repos: [
          {
            id: 1,
            owner: 'acme',
            name: 'api',
            rules: ['pull_request'],
            issues: [
              // Stalled P2 with a wrong band on GitHub.
              {
                number: 1,
                title: 'Old issue',
                labels: ['factory:p0'],
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
              // Popular old bug, in triage: P1.
              {
                number: 2,
                title: 'Crash on save',
                labels: ['bug', 'factory:triaged'],
                reactions: 20,
                created_at: '2026-06-01T00:00:00Z',
                updated_at: '2026-12-08T00:00:00Z',
              },
              {
                number: 3,
                title: 'Blocked feature',
                openBlockers: 1,
                created_at: '2026-12-01T00:00:00Z',
                updated_at: '2026-12-08T00:00:00Z',
              },
              {
                number: 4,
                title: 'Epic',
                subIssues: { total: 2, completed: 1 },
                created_at: '2026-12-01T00:00:00Z',
                updated_at: '2026-12-08T00:00:00Z',
              },
              { number: 5, title: 'A PR', pull_request: true, updated_at: '2026-12-08T00:00:00Z' },
              { number: 6, title: 'Rejected', labels: ['factory:rejected'], updated_at: '2026-12-08T00:00:00Z' },
              // Already has the right band: nothing written.
              { number: 7, title: 'Typo', labels: ['factory:p3'], created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T00:00:00Z' },
            ],
          },
        ],
      },
    ]);
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
    await db.pool.query(
      'TRUNCATE priority_runs, repository_settings, issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE',
    );
    await discover(db.pool, client);
    await enableRepository(db.pool, client, 'acme/api');
    await pollRepository(db.pool, client, await repo());
    await db.pool.query(`INSERT INTO issue_workflow (repository_id, number, state) VALUES (1, 2, 'triage'), (1, 6, 'rejected')`);
  });
  afterEach(() => gh.close());

  const repo = () => findRepository(db.pool, 'acme/api');
  const issue = (n: number) => gh.repo('acme', 'api').issues?.find((i) => i.number === n) as FakeIssue;
  const labelWrites = () =>
    gh.calls.filter((c) => (c.method === 'POST' || c.method === 'DELETE') && /\/issues\/\d+\/labels/.test(c.path)).length;
  const prioritize = async (o: { confirm?: boolean } = {}) =>
    prioritizeRepository(db.pool, client, await repo(), { trigger: 'manual', actor: 'operator', now: NOW, ...o });
  const wf = async (n: number) => (await db.pool.query('SELECT * FROM issue_workflow WHERE number = $1', [n])).rows[0];

  test('RQ-17 to RQ-19: order, bands written only where they change, blocked issues out of the order', async () => {
    const r = await prioritize({ confirm: true });
    assert.equal(r.status, 'done');
    if (r.status !== 'done') return;
    assert.equal(r.mode, 'applied');
    assert.equal(r.blockingSource, 'dependencies_and_sub_issues');
    assert.deepEqual(
      r.issues.map((i) => [i.number, i.rank, i.band, i.score]),
      [
        [2, 1, 'p1', 63],
        [1, 2, 'p2', 38],
        [7, 3, 'p3', 23],
        [3, null, 'p3', 24],
        [4, null, 'p3', 24],
      ],
    );
    assert.deepEqual(r.issues.find((i) => i.number === 3)?.blockedReasons, ['blocked by 1 open issue']);
    assert.deepEqual(r.issues.find((i) => i.number === 4)?.blockedReasons, ['waits for 1 open sub-issue']);
    assert.equal(r.labelsChanged, 2);
    assert.deepEqual(issue(1).labels, ['factory:p2'], 'wrong band replaced');
    assert.deepEqual(issue(2).labels, ['bug', 'factory:triaged', 'factory:p1']);
    assert.deepEqual(issue(3).labels ?? [], [], 'blocked: no band written');
    assert.deepEqual(issue(7).labels, ['factory:p3']);

    const w2 = await wf(2);
    assert.deepEqual([w2.priority_score, w2.priority_rank, w2.priority_band, w2.priority_blocked], [63, 1, 'p1', false]);
    assert.equal((await wf(3)).priority_blocked, true);
    assert.equal((await wf(7)).priority_band, 'p3', 'right band already on GitHub: recorded without a write');
    const stored = (await db.pool.query('SELECT components FROM priority_scores WHERE number = 2')).rows[0].components;
    assert.equal(stored.impact.reason, '20 reactions, 0 comments');

    // Same data, same day: nothing written again.
    const writes = labelWrites();
    const again = await prioritize();
    assert.ok(again.status === 'done' && again.labelsChanged === 0);
    assert.equal(labelWrites(), writes);
  });

  test('RQ-23: the state never changes; rejected issues and PRs stay out', async () => {
    const r = await prioritize({ confirm: true });
    assert.ok(r.status === 'done');
    assert.ok(!r.issues.some((i) => i.number === 5 || i.number === 6));
    assert.equal((await wf(2)).state, 'triage');
    assert.equal((await wf(6)).state, 'rejected');
    assert.equal((await wf(1)).state, 'backlog');
    assert.deepEqual(issue(6).labels, ['factory:rejected']);
  });

  test('RQ-22: stalled issues are flagged by band', async () => {
    const r = await prioritize({ confirm: true });
    assert.ok(r.status === 'done');
    assert.deepEqual(
      r.issues.filter((i) => i.stalled).map((i) => i.number),
      [1],
    );
    assert.equal((await wf(1)).priority_stalled, true);
  });

  test('RQ-18: blocking is detected at run time; without the feature the criterion is skipped and recorded', async () => {
    gh.repo('acme', 'api').blockingFields = { dependencies: false, subIssues: true };
    const r1 = await prioritize();
    assert.ok(r1.status === 'done' && r1.blockingSource === 'sub_issues');
    assert.equal(r1.issues.find((i) => i.number === 3)?.rank !== null, true, 'dependencies unknown: not blocked');
    assert.equal(r1.issues.find((i) => i.number === 4)?.rank, null);

    gh.repo('acme', 'api').blockingFields = { dependencies: false, subIssues: false };
    const r2 = await prioritize();
    assert.ok(r2.status === 'done' && r2.blockingSource === 'none');
    assert.ok(r2.issues.every((i) => i.rank !== null));
    const runs = (await db.pool.query('SELECT blocking_source FROM priority_runs ORDER BY id')).rows.map((x) => x.blocking_source);
    assert.deepEqual(runs, ['sub_issues', 'none']);
  });

  test('RQ-21: with auto-reorder off the order is only a suggestion until --confirm', async () => {
    await setAutoReorder(db.pool, (await repo()).id, false);
    const writes = labelWrites();
    const s = await prioritize();
    assert.ok(s.status === 'done' && s.mode === 'suggested' && s.suggestedBecause === 'auto_reorder_off' && s.labelsChanged === 0);
    assert.equal(labelWrites(), writes);
    assert.equal((await wf(2)).priority_band, null);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM priority_scores')).rows[0].n, 5, 'the suggestion is stored');

    const c = await prioritize({ confirm: true });
    assert.ok(c.status === 'done' && c.mode === 'applied' && c.labelsChanged === 2);
    assert.equal((await wf(2)).priority_band, 'p1');
  });

  test('RQ-20: daily from 06:00 in the TZ, once a day; restarts do not repeat it', async () => {
    const job = (iso: string) => runPrioritize({ pool: db.pool, client, timeZone: 'UTC', log: silent, now: () => new Date(iso) });
    assert.equal(await job('2026-12-09T05:59:00Z'), 0, 'before 06:00');
    assert.equal(await job('2026-12-09T06:12:00Z'), 1);
    assert.equal(await job('2026-12-09T07:12:00Z'), 0, 'already done today');
    assert.equal(await job('2026-12-10T06:12:00Z'), 1, 'next day');
    const runs = (await db.pool.query("SELECT count(*)::int AS n FROM priority_runs WHERE trigger = 'daily'")).rows[0].n;
    assert.equal(runs, 2);
  });

  test('RQ-20: below 10% of the quota the run waits and the day is not recorded', async () => {
    gh.quota.remaining = 400;
    await client.getRepository(11, 'acme', 'api'); // learns the quota
    assert.deepEqual(await prioritize(), { status: 'deferred', reason: 'installation quota below the reserve' });
    const job = () => runPrioritize({ pool: db.pool, client, timeZone: 'UTC', log: silent, now: () => new Date('2026-12-09T06:12:00Z') });
    assert.equal(await job(), 0);
    assert.equal((await db.pool.query('SELECT last_prioritized_on FROM repositories')).rows[0].last_prioritized_on, null);
  });

  test('the first run of a repository is only a suggestion; the next ones apply', async () => {
    const writes = labelWrites();
    const first = await prioritize();
    assert.ok(first.status === 'done' && first.mode === 'suggested' && first.suggestedBecause === 'first_run');
    assert.equal(labelWrites(), writes, 'nothing written on GitHub');
    await prioritize({ confirm: true });
    const next = await prioritize();
    assert.ok(next.status === 'done' && next.mode === 'applied' && next.suggestedBecause === null);
  });

  test('an issue that leaves the queue keeps no rank or score of an old run', async () => {
    await prioritize({ confirm: true });
    assert.equal((await wf(1)).priority_rank, 2);
    await db.pool.query("UPDATE github_issues SET state = 'closed' WHERE number = 1");
    await prioritize();
    const w1 = await wf(1);
    assert.deepEqual([w1.priority_rank, w1.priority_score], [null, null]);
    assert.equal((await wf(2)).priority_rank, 1);
  });

  test('RQ-20: band changes left out by the quota keep the day open; the next hour tries again', async () => {
    await db.pool.query(
      "INSERT INTO priority_runs (repository_id, trigger, mode, blocking_source) VALUES (1, 'manual', 'applied', 'none')",
    );
    gh.quota.remaining = 501;
    await client.getRepository(11, 'acme', 'api'); // 500 left: exactly the reserve, the run starts
    const job = (iso: string) => runPrioritize({ pool: db.pool, client, timeZone: 'UTC', log: silent, now: () => new Date(iso) });
    assert.equal(await job('2026-12-09T06:12:00Z'), 1);
    const run = (await db.pool.query('SELECT labels_changed, labels_pending FROM priority_runs ORDER BY id DESC LIMIT 1')).rows[0];
    assert.ok(run.labels_pending >= 1, 'some bands deferred by the quota');
    assert.equal((await db.pool.query('SELECT last_prioritized_on FROM repositories')).rows[0].last_prioritized_on, null);

    gh.quota.remaining = 4000;
    await client.getRepository(11, 'acme', 'api');
    assert.equal(await job('2026-12-09T07:12:00Z'), 1);
    assert.ok((await db.pool.query('SELECT last_prioritized_on FROM repositories')).rows[0].last_prioritized_on);
  });

  test('a band the safe write refuses (locked conversation) stays pending for the next run', async () => {
    issue(2).locked = true;
    const r = await prioritize({ confirm: true });
    assert.ok(r.status === 'done');
    assert.deepEqual([r.labelsChanged, r.labelsPending], [1, 1]);
    assert.deepEqual(issue(2).labels, ['bug', 'factory:triaged']);
    assert.equal((await db.pool.query('SELECT labels_pending FROM priority_runs')).rows[0].labels_pending, 1);
  });

  test('a disabled repository is refused', async () => {
    await db.pool.query('UPDATE repositories SET enabled = false');
    await assert.rejects(prioritize(), /not enabled/);
  });

  test('command line: prioritize and queue show the order with the reason of each criterion', async () => {
    const out: string[] = [];
    const deps = {
      pool: db.pool,
      client,
      triage: () => {
        throw new Error('not used');
      },
      print: (l: string) => out.push(l),
    };
    await runIssuesCli(deps, ['prioritize', 'acme/api']);
    assert.match(out[1] ?? '', /^suggestion only \(first run of this repository\): nothing written on GitHub; apply with --confirm$/);
    out.length = 0;
    await runIssuesCli(deps, ['prioritize', 'acme/api', '--confirm']);
    assert.match(out[0] ?? '', /^run \d+: 5 issues, 2 blocked, blocking from dependencies_and_sub_issues$/);
    assert.match(out[1] ?? '', /^bands applied: 2 label change\(s\)$/);
    out.length = 0;
    await runIssuesCli(deps, ['queue', 'acme/api']);
    assert.match(out[0] ?? '', /\(applied\)/);
    assert.ok(out.some((l) => /^1\.\s+#2\s+P1\s+\d+\s+Crash on save/.test(l)));
    assert.ok(out.some((l) => /severity 18\/30 \(bug, severity unknown\)/.test(l)));
    assert.ok(out.some((l) => /^blocked\s+#3/.test(l)));
    assert.ok(out.some((l) => /STALLED/.test(l)));
  });

  test('titles are printed without control characters (no terminal escape sequences)', async () => {
    const esc = String.fromCharCode(27);
    await prioritize({ confirm: true });
    await db.pool.query('UPDATE github_issues SET title = $1 WHERE number = 2', [
      `Crash${esc}[2J${esc}]0;owned${String.fromCharCode(7)} on save`,
    ]);
    const out: string[] = [];
    const deps = { pool: db.pool, client, triage: () => ({}) as never, print: (l: string) => out.push(l) };
    await runIssuesCli(deps, ['queue', 'acme/api']);
    await runIssuesCli(deps, ['list', 'acme/api']);
    const all = out.join('\n');
    assert.ok(!all.includes(esc) && !all.includes(String.fromCharCode(7)));
    assert.match(all, /Crash \[2J \]0;owned on save/);
  });
});
