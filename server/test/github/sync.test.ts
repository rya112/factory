// Plan 003, RQ-5 to RQ-10: discovery, registration with the protection check, and polling,
// against the fake GitHub API and a real temporary database.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import { GitHubClient } from '../../src/github/client.ts';
import { disableRepository, discover, enableRepository, findRepository, RepositoryError } from '../../src/github/repos.ts';
import { dueRepositories, pollRepository } from '../../src/github/sync.ts';
import { runPoll } from '../../src/jobs/github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';
import { type FakeGitHub, type FakeInstallation, startFakeGitHub } from './support/fake-github.ts';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function world(): FakeInstallation[] {
  return [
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
            { number: 1, title: 'Crash on save', body: 'Steps: secret body text', labels: ['bug'], updated_at: at(1) },
            { number: 2, title: 'Add export', pull_request: true, updated_at: at(2), user: { login: 'dev', type: 'User' } },
            { number: 3, title: 'Bump deps', user: { login: 'dependabot[bot]', type: 'Bot' }, updated_at: at(3) },
          ],
        },
        { id: 2, owner: 'acme', name: 'web', protectedBranch: true },
        { id: 3, owner: 'acme', name: 'docs' },
        { id: 4, owner: 'acme', name: 'old', archived: true },
      ],
    },
  ];
}

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;

describe('GitHub sync', { skip: skipWithoutDb }, () => {
  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await db?.drop();
  });

  beforeEach(async () => {
    await gh?.close();
    gh = await startFakeGitHub(world());
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
    await db.pool.query('TRUNCATE github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
  });
  after(() => gh?.close());

  async function audit(action: string) {
    return (await db.pool.query('SELECT repo, actor, details FROM audit_events WHERE action = $1 ORDER BY id', [action])).rows;
  }

  describe('RQ-5: discovery and registration', () => {
    test('discovery records installations and repositories, all disabled', async () => {
      const r = await discover(db.pool, client);
      assert.equal(r.installations, 1);
      assert.deepEqual(r.added.sort(), ['acme/api', 'acme/docs', 'acme/old', 'acme/web']);
      const rows = (await db.pool.query('SELECT owner, name, enabled, accessible FROM repositories ORDER BY name')).rows;
      assert.ok(rows.every((x) => x.enabled === false && x.accessible === true));
      assert.equal((await discover(db.pool, client)).added.length, 0, 'idempotent');
    });

    test('a repository removed from the installation loses access and stops syncing', async () => {
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/docs');
      gh.installations[0]?.repos.splice(2, 1);
      const r = await discover(db.pool, client);
      assert.deepEqual(r.lostAccess, ['acme/docs']);
      assert.equal((await findRepository(db.pool, 'acme/docs')).accessible, false);
      assert.ok(!(await dueRepositories(db.pool, 120)).some((x) => x.name === 'docs'));
      assert.equal((await audit('github.repository.access_lost')).length, 1);
    });

    test('uninstalling the App removes access to all its repositories', async () => {
      await discover(db.pool, client);
      gh.installations.length = 0;
      const r = await discover(db.pool, client);
      assert.equal(r.lostAccess.length, 4);
      assert.equal((await audit('github.installation.removed')).length, 1);
    });

    test('enable/disable change the state and are audited; names are case-insensitive', async () => {
      await discover(db.pool, client);
      const e = await enableRepository(db.pool, client, 'ACME/Api');
      assert.equal(e.repo, 'acme/api');
      assert.equal((await findRepository(db.pool, 'acme/api')).enabled, true);
      await disableRepository(db.pool, 'acme/api');
      assert.equal((await findRepository(db.pool, 'acme/api')).enabled, false);
      assert.deepEqual(
        (await audit('github.repository.enabled')).filter((a) => a.repo === 'acme/api').map((a) => [a.repo, a.actor, a.details.protection]),
        [['acme/api', 'operator', 'pull_request']],
      );
      assert.equal((await audit('github.repository.disabled')).filter((a) => a.repo === 'acme/api').length, 1);
    });

    test('unknown, archived or malformed repositories are refused', async () => {
      await discover(db.pool, client);
      await assert.rejects(enableRepository(db.pool, client, 'acme/nope'), RepositoryError);
      await assert.rejects(enableRepository(db.pool, client, 'acme/old'), /archived/);
      await assert.rejects(enableRepository(db.pool, client, 'not a repo'), /owner\/name/);
    });
  });

  describe('RQ-9: protection of the default branch', () => {
    test('ruleset requiring PRs: protected, no warning', async () => {
      await discover(db.pool, client);
      const r = await enableRepository(db.pool, client, 'acme/api');
      assert.equal(r.protection, 'pull_request');
      assert.equal(r.warning, undefined);
    });

    test('classic protection: unverified, warning', async () => {
      await discover(db.pool, client);
      const r = await enableRepository(db.pool, client, 'acme/web');
      assert.equal(r.protection, 'protected_unverified');
      assert.match(r.warning ?? '', /classic branch protection/);
    });

    test('no protection: warning, still enabled (reads are safe; stage 5 blocks writes)', async () => {
      await discover(db.pool, client);
      const r = await enableRepository(db.pool, client, 'acme/docs');
      assert.equal(r.protection, 'none');
      assert.match(r.warning ?? '', /does not require pull requests/);
      assert.equal((await findRepository(db.pool, 'acme/docs')).default_branch_protection, 'none');
    });

    test('rulesets unavailable (403, private repository on the Free plan): treated as no protection', async () => {
      await discover(db.pool, client);
      const docs = gh.installations[0]?.repos.find((x) => x.name === 'docs');
      assert.ok(docs);
      docs.rulesUnavailable = true;
      const r = await enableRepository(db.pool, client, 'acme/docs');
      assert.equal(r.protection, 'none');
      assert.match(r.warning ?? '', /does not require pull requests/);
      assert.equal((await findRepository(db.pool, 'acme/docs')).enabled, true);
    });
  });

  describe('RQ-6, RQ-7, RQ-8: polling', () => {
    async function ready() {
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/api');
      return findRepository(db.pool, 'acme/api');
    }

    test('first poll stores issues and PRs with minimal fields; bodies are hashed, not stored', async () => {
      const r = await pollRepository(db.pool, client, await ready());
      assert.deepEqual([r.changed, r.upserted], [true, 3]);
      const rows = (await db.pool.query('SELECT * FROM github_issues ORDER BY number')).rows;
      assert.deepEqual(
        rows.map((x) => [x.number, x.is_pull_request, x.state, x.labels]),
        [
          [1, false, 'open', ['bug']],
          [2, true, 'open', []],
          [3, false, 'open', []],
        ],
      );
      assert.equal(rows[0].body_sha256, createHash('sha256').update('Steps: secret body text').digest('hex'));
      const dump = JSON.stringify((await db.pool.query('SELECT * FROM github_issues')).rows);
      assert.ok(!dump.includes('secret body text'), 'issue body stored');
    });

    test('RQ-8: bot authors are marked', async () => {
      await pollRepository(db.pool, client, await ready());
      const bot = (await db.pool.query('SELECT author_login, author_type FROM github_issues WHERE number = 3')).rows[0];
      assert.deepEqual(bot, { author_login: 'dependabot[bot]', author_type: 'Bot' });
    });

    test('second poll: 304, nothing written, no quota spent', async () => {
      await pollRepository(db.pool, client, await ready());
      const quota = gh.quota.remaining;
      const r = await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
      assert.equal(r.changed, false);
      assert.equal(gh.quota.remaining, quota);
      assert.equal(gh.calls.at(-1)?.status, 304);
    });

    test('an edited issue is updated; the walk stops at the cursor', async () => {
      await pollRepository(db.pool, client, await ready());
      const issue = gh.repo('acme', 'api').issues?.[0];
      assert.ok(issue);
      issue.title = 'Crash on save (Windows)';
      issue.state = 'closed';
      issue.labels = ['bug', 'factory:triage'];
      issue.updated_at = at(10);
      const r = await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
      // The edited issue, plus the one exactly at the old cursor (re-read on purpose: ties at the boundary).
      assert.equal(r.upserted, 2, 'older items are not re-written');
      const row = (await db.pool.query('SELECT title, state, labels FROM github_issues WHERE number = 1')).rows[0];
      assert.deepEqual(row, { title: 'Crash on save (Windows)', state: 'closed', labels: ['bug', 'factory:triage'] });
      assert.equal((await findRepository(db.pool, 'acme/api')).poll_cursor?.toISOString(), at(10));
    });

    test('initial sync walks every page', async () => {
      const repo = gh.repo('acme', 'api');
      repo.issues = Array.from({ length: 230 }, (_, i) => ({ number: i + 1, title: `I${i + 1}`, updated_at: at(i) }));
      const r = await pollRepository(db.pool, client, await ready());
      assert.deepEqual([r.upserted, r.pages], [230, 3]);
      assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM github_issues')).rows[0].n, 230);
    });

    test('a failing poll stores the error (masked) and the job moves on to other repositories', async () => {
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/api');
      await enableRepository(db.pool, client, 'acme/web');
      gh.inject({ status: 500, body: { message: 'boom' } });
      await runPoll(db.pool, client, 120, pino({ level: 'silent' }));
      const rows = (
        await db.pool.query(
          'SELECT name, last_polled_at IS NOT NULL AS polled, last_poll_error FROM repositories WHERE enabled ORDER BY name',
        )
      ).rows;
      assert.equal(rows.length, 2);
      assert.ok(rows.every((x) => x.polled));
      assert.equal(rows.filter((x) => x.last_poll_error).length, 1);
    });

    test('only enabled repositories whose interval has passed are due', async () => {
      await ready();
      assert.deepEqual(
        (await dueRepositories(db.pool, 120)).map((r) => r.name),
        ['api'],
      );
      await pollRepository(db.pool, client, await findRepository(db.pool, 'acme/api'));
      assert.deepEqual(await dueRepositories(db.pool, 120), []);
    });
  });
});
