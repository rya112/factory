// Plan 003, RQ-13 and RQ-14: hourly reconciliation and the quota reserve, against the fake GitHub
// API and a real temporary database.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import { GitHubClient } from '../../src/github/client.ts';
import { reconcileRepository } from '../../src/github/reconcile.ts';
import { discover, enableRepository, findRepository } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { runPoll, runReconcile } from '../../src/jobs/github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';
import { type FakeGitHub, startFakeGitHub } from './support/fake-github.ts';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const silent = pino({ level: 'silent' });

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;

describe('GitHub reconciliation', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await gh?.close();
    await db?.drop();
  });

  beforeEach(async () => {
    await gh?.close();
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
              { number: 1, title: 'Crash', labels: ['bug'], updated_at: at(1) },
              { number: 2, title: 'Feature PR', pull_request: true, updated_at: at(2) },
              { number: 3, title: 'Will be deleted', updated_at: at(3) },
              { number: 4, title: 'Stays open', updated_at: at(4) },
              { number: 5, title: 'Already closed', state: 'closed', updated_at: at(5) },
            ],
          },
        ],
      },
    ]);
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
    await db.pool.query('TRUNCATE issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
    await discover(db.pool, client);
    await enableRepository(db.pool, client, 'acme/api');
    await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
  });

  async function rows() {
    return (await db.pool.query('SELECT number, state, labels FROM github_issues ORDER BY number')).rows as {
      number: number;
      state: string;
      labels: string[];
    }[];
  }

  test('RQ-13: closed, merged and deleted items missed by polling are corrected', async () => {
    const api = gh.repo('acme', 'api');
    // Changes that polling did not see (no updated_at change reached the Factory).
    const [i1, i2] = api.issues ?? [];
    Object.assign(i1 ?? {}, { state: 'closed', closed_at: at(1) });
    Object.assign(i2 ?? {}, { state: 'closed', merged: true });
    api.issues = (api.issues ?? []).filter((i) => i.number !== 3);

    const r = await reconcileRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
    assert.deepEqual(
      { closed: r.closed, removed: r.removed, deferred: r.deferred, open: r.open },
      {
        closed: 2,
        removed: 1,
        deferred: false,
        open: 1,
      },
    );
    assert.deepEqual(
      (await rows()).map((x) => [x.number, x.state]),
      [
        [1, 'closed'],
        [2, 'closed'],
        [4, 'open'],
        [5, 'closed'],
      ],
    );
    const repo = (await db.pool.query('SELECT last_reconciled_at, last_reconcile_error FROM repositories')).rows[0];
    assert.ok(repo.last_reconciled_at);
    assert.equal(repo.last_reconcile_error, null);
  });

  test('RQ-13: open items missing or stale locally are fetched again by the next poll', async () => {
    const api = gh.repo('acme', 'api');
    // An issue created and a label changed, both older than the poll cursor (e.g. lost while down).
    api.issues?.push({ number: 6, title: 'Missed', updated_at: at(0) });
    const i4 = api.issues?.find((i) => i.number === 4);
    Object.assign(i4 ?? {}, { labels: ['p1'], updated_at: at(4.5) });
    // A newer item keeps the poll cursor ahead of the missed ones.
    api.issues?.push({ number: 7, title: 'Newest', updated_at: at(10) });
    await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
    await db.pool.query('DELETE FROM github_issues WHERE number IN (4, 6)');
    await db.pool.query(
      "INSERT INTO github_issues (repository_id, number, github_id, node_id, is_pull_request, title, state, body_sha256, created_at, updated_at) SELECT id, 4, 1, 'x', false, 'Stays open', 'open', '', $1, $1 FROM repositories",
      [at(4)],
    );

    const r = await reconcileRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
    assert.equal(r.requeued, 2);
    const repo = (await db.pool.query('SELECT poll_etag, poll_cursor FROM repositories')).rows[0];
    assert.equal(repo.poll_etag, null);
    assert.equal(repo.poll_cursor.toISOString(), at(0));

    await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
    const byNumber = new Map((await rows()).map((x) => [x.number, x]));
    assert.ok(byNumber.has(6), 'missed issue fetched');
    assert.deepEqual(byNumber.get(4)?.labels, ['p1'], 'stale labels refreshed');
  });

  test('RQ-13: nothing changed = no writes besides the timestamp, poll cursor untouched', async () => {
    const before = (await db.pool.query('SELECT poll_etag, poll_cursor FROM repositories')).rows[0];
    const r = await reconcileRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
    assert.deepEqual([r.closed, r.removed, r.requeued], [0, 0, 0]);
    const now = (await db.pool.query('SELECT poll_etag, poll_cursor FROM repositories')).rows[0];
    assert.deepEqual(now, before);
  });

  test('RQ-13: a failure is stored on the repository (masked) and nothing is removed', async () => {
    gh.inject({ status: 502, body: { message: 'bad gateway ghs_000000000000000000000000000000000001' } });
    await assert.rejects(reconcileRepository(db.pool, client, await findRepository(db.pool, 'acme/api')));
    const repo = (await db.pool.query('SELECT last_reconcile_error FROM repositories')).rows[0];
    assert.match(repo.last_reconcile_error, /502/);
    assert.doesNotMatch(repo.last_reconcile_error, /ghs_0/);
    assert.equal((await rows()).length, 5);
  });

  test('#15: an issue gone from GitHub takes its workflow state with it, recorded in the audit first', async () => {
    const repo = await findRepository(db.pool, 'acme/api');
    await db.pool.query(
      `INSERT INTO issue_workflow (repository_id, number, state, sensitive, priority_band) VALUES ($1, 3, 'needs_info', true, 'p1')`,
      [repo.id],
    );
    const api = gh.repo('acme', 'api');
    api.issues = (api.issues ?? []).filter((i) => i.number !== 3);
    const before = (await db.pool.query('SELECT coalesce(max(id), 0) AS id FROM audit_events')).rows[0].id;
    assert.equal((await reconcileRepository(db.pool, client, repo)).removed, 1);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM issue_workflow WHERE number = 3')).rows[0].n, 0);
    const audit = (
      await db.pool.query("SELECT subject, details FROM audit_events WHERE id > $1 AND action = 'workflow.issue_gone'", [before])
    ).rows;
    assert.deepEqual(audit, [{ subject: '#3', details: { state: 'needs_info', sensitive: true, priorityBand: 'p1' } }]);
  });

  test('RQ-14: below 10% of the quota the reconciliation waits, polling goes on', async () => {
    gh.quota.remaining = 400; // 8% of 5000
    gh.repo('acme', 'api').issues?.push({ number: 8, title: 'New', updated_at: at(20) });
    await db.pool.query('UPDATE repositories SET last_polled_at = NULL');
    await runPoll(db.pool, client, 120, silent); // learns the quota, still polls
    assert.ok(
      (await rows()).some((x) => x.number === 8),
      'poll still runs',
    );

    const graphqlBefore = gh.calls.filter((c) => c.path === '/graphql').length;
    await runReconcile(db.pool, client, silent);
    assert.equal(gh.calls.filter((c) => c.path === '/graphql').length, graphqlBefore, 'no reconciliation calls');
    const repo = (await db.pool.query('SELECT last_reconciled_at FROM repositories')).rows[0];
    assert.equal(repo.last_reconciled_at, null);

    gh.quota.remaining = 4000;
    await client.getRepository(11, 'acme', 'api'); // quota recovered
    await runReconcile(db.pool, client, silent);
    assert.ok((await db.pool.query('SELECT last_reconciled_at FROM repositories')).rows[0].last_reconciled_at);
  });
});
