// Plan 004, RQ-2, RQ-3, RQ-4, RQ-5, RQ-7: factory:* labels, workflow state and safe transitions,
// against the fake GitHub API and a real temporary database.

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import { GitHubClient } from '../../src/github/client.ts';
import { ensureLabels, FACTORY_LABELS } from '../../src/github/labels.ts';
import { discover, enableRepository, findRepository } from '../../src/github/repos.ts';
import { pollRepository } from '../../src/github/sync.ts';
import { runReconcile } from '../../src/jobs/github.ts';
import { canTransition, stateFromLabels } from '../../src/workflow/states.ts';
import { bodySha256, transition, WorkflowError, workflowState } from '../../src/workflow/transition.ts';
import { type FakeGitHub, type FakeInstallation, startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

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
          labels: [{ name: 'bug', color: 'ff0000' }],
          issues: [
            { number: 1, title: 'Crash on save', labels: ['bug'], type: 'Bug', reactions: 4, updated_at: '2026-12-01T00:01:00Z' },
            { number: 2, title: 'Add export', pull_request: true, updated_at: '2026-12-01T00:02:00Z' },
            { number: 3, title: 'Old', state: 'closed', updated_at: '2026-12-01T00:03:00Z' },
            {
              number: 4,
              title: 'Docs',
              comments: [{ body: 'me too' }, { body: '+1' }],
              updated_at: '2026-12-01T00:04:00Z',
            },
          ],
        },
      ],
    },
  ];
}

let db: TestDb;
let gh: FakeGitHub;
let client: GitHubClient;

const labelsOf = (n: number) => gh.repo('acme', 'api').issues?.find((i) => i.number === n)?.labels ?? [];

describe('plan 004 PR 1: workflow base', () => {
  test('RQ-3: allowed transitions and states read from labels', () => {
    assert.equal(canTransition('backlog', 'triage'), true);
    assert.equal(canTransition('triage', 'ready'), true);
    assert.equal(canTransition('backlog', 'ready'), false, 'gate 1 cannot be skipped');
    assert.equal(canTransition('needs_info', 'ready'), false);
    assert.equal(canTransition('rejected', 'triage'), false, 'rejected is terminal');
    assert.equal(stateFromLabels(['bug']), 'backlog');
    assert.equal(stateFromLabels(['bug', 'factory:ready', 'factory:p1', 'factory:sensitive']), 'ready');
    assert.equal(stateFromLabels(['Factory:Needs-Info']), 'needs_info');
    assert.equal(stateFromLabels(['factory:ready', 'factory:rejected']), 'conflict');
  });

  describe('with a database', { skip: skipWithoutDb }, () => {
    before(async () => {
      db = await createTestDb();
    });
    after(async () => {
      await db?.drop();
    });
    beforeEach(async () => {
      gh = await startFakeGitHub(world());
      client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
      await db.pool.query('TRUNCATE issue_workflow, github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
    });
    afterEach(() => gh.close());

    // audit_events is append-only (no TRUNCATE): each test reads only its own events.
    let auditFrom = 0;
    beforeEach(async () => {
      auditFrom = (await db.pool.query('SELECT coalesce(max(id), 0)::int AS id FROM audit_events')).rows[0].id;
    });
    async function audit(action: string) {
      return (
        await db.pool.query('SELECT actor, repo, subject, details FROM audit_events WHERE action = $1 AND id > $2 ORDER BY id', [
          action,
          auditFrom,
        ])
      ).rows;
    }
    async function enabled() {
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/api');
      const repo = await findRepository(db.pool, 'acme/api');
      await pollRepository(db.pool, client, repo);
      return findRepository(db.pool, 'acme/api');
    }

    describe('RQ-2: labels', () => {
      test('enabling creates the missing factory:* labels; existing labels are untouched; repeating creates nothing', async () => {
        const api = () => gh.repo('acme', 'api');
        api().labels?.push({ name: 'factory:ready', color: '123456', description: 'custom' });
        await discover(db.pool, client);
        const r = await enableRepository(db.pool, client, 'acme/api');
        assert.equal(r.labelsCreated.length, FACTORY_LABELS.length - 1);
        assert.ok(!r.labelsCreated.includes('factory:ready'));
        assert.deepEqual(
          api().labels?.find((l) => l.name === 'factory:ready'),
          { name: 'factory:ready', color: '123456', description: 'custom' },
        );
        assert.equal(api().labels?.find((l) => l.name === 'bug')?.color, 'ff0000');
        assert.deepEqual(await ensureLabels(db.pool, client, await findRepository(db.pool, 'acme/api')), []);
        const created = await audit('github.write.label_created');
        assert.equal(created.length, FACTORY_LABELS.length - 1);
        assert.equal(created[0].actor, 'system');
        assert.ok((await findRepository(db.pool, 'acme/api')).enabled_at instanceof Date);
      });

      test('without Issues: write the repository is still enabled, with a warning; the reconciliation retries', async () => {
        const inst = gh.installations[0];
        assert.ok(inst);
        inst.issuesWrite = false;
        await discover(db.pool, client);
        const r = await enableRepository(db.pool, client, 'acme/api');
        assert.equal((await findRepository(db.pool, 'acme/api')).enabled, true);
        assert.deepEqual(r.labelsCreated, []);
        assert.match(r.labelsWarning ?? '', /Issues: write/);
        assert.doesNotMatch(r.labelsWarning ?? '', /ghs_/);

        inst.issuesWrite = true;
        const fresh = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
        await runReconcile(db.pool, fresh, pino({ level: 'silent' }));
        assert.equal(gh.repo('acme', 'api').labels?.filter((l) => l.name.startsWith('factory:')).length, FACTORY_LABELS.length);
      });
    });

    test('RQ-5: the sync stores issue type, reactions and comment count', async () => {
      await enabled();
      const rows = (await db.pool.query('SELECT number, issue_type, reactions, comments FROM github_issues ORDER BY number')).rows;
      assert.deepEqual(rows[0], { number: 1, issue_type: 'Bug', reactions: 4, comments: 0 });
      assert.deepEqual(rows[3], { number: 4, issue_type: null, reactions: 0, comments: 2 });
    });

    describe('RQ-4, RQ-7: safe transition', () => {
      test('happy path: labels on GitHub, state in the database, everything audited', async () => {
        const repo = await enabled();
        const r1 = await transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' });
        assert.deepEqual(r1, { status: 'done', state: 'triage' });
        assert.deepEqual(labelsOf(1), ['bug', 'factory:triaged']);

        const r2 = await transition(db.pool, client, {
          repo,
          number: 1,
          from: 'triage',
          to: 'needs_info',
          actor: 'operator',
          reason: 'gate 1',
          comment: 'Which version are you using?',
        });
        assert.equal(r2.status, 'done');
        assert.deepEqual(labelsOf(1), ['bug', 'factory:needs-info']);
        assert.deepEqual(
          gh
            .repo('acme', 'api')
            .issues?.find((i) => i.number === 1)
            ?.comments?.map((c) => c.body),
          ['Which version are you using?'],
        );
        assert.equal(await workflowState(db.pool, repo.id, 1), 'needs_info');
        const w = (await db.pool.query('SELECT needs_info_at, state_changed_at FROM issue_workflow WHERE number = 1')).rows[0];
        assert.ok(w.needs_info_at instanceof Date);
        const local = (await db.pool.query('SELECT labels FROM github_issues WHERE number = 1')).rows[0];
        assert.deepEqual(local.labels, ['bug', 'factory:needs-info']);

        const transitions = await audit('workflow.transition');
        assert.deepEqual(
          transitions.map((t) => [t.actor, t.subject, t.details.from, t.details.to]),
          [
            ['system', '#1', 'backlog', 'triage'],
            ['operator', '#1', 'triage', 'needs_info'],
          ],
        );
        assert.equal(transitions[1].details.reason, 'gate 1');
        assert.deepEqual(
          (await audit('github.write.label_added')).map((a) => a.details.label),
          ['factory:triaged', 'factory:needs-info'],
        );
        assert.deepEqual(
          (await audit('github.write.label_removed')).map((a) => a.details.label),
          ['factory:triaged'],
        );
        const comment = await audit('github.write.comment_created');
        assert.equal(comment.length, 1);
        assert.ok(!JSON.stringify(comment).includes('Which version'), 'comment text is not copied into the audit');
      });

      test('label changed on GitHub before the transition: cancelled, database follows GitHub, nothing written', async () => {
        const repo = await enabled();
        await transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' });
        // A collaborator moves it to ready directly on GitHub.
        const issue = gh.repo('acme', 'api').issues?.find((i) => i.number === 1);
        assert.ok(issue);
        issue.labels = ['bug', 'factory:ready'];
        const writes = () => gh.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/repos/')).length;
        const before = writes();
        const r = await transition(db.pool, client, { repo, number: 1, from: 'triage', to: 'needs_info', actor: 'operator' });
        // factory:ready added by anyone on GitHub never counts as gate 1: recorded, not adopted.
        assert.deepEqual(r, { status: 'cancelled', reason: 'labels_changed', state: 'triage' });
        assert.equal(await workflowState(db.pool, repo.id, 1), 'triage');
        assert.equal(writes(), before, 'nothing written on GitHub');
        assert.deepEqual(labelsOf(1), ['bug', 'factory:ready']);
        const cancelled = await audit('workflow.transition.cancelled');
        assert.equal(cancelled.length, 1);
        assert.equal(cancelled[0].details.reason, 'labels_changed');
        assert.deepEqual([cancelled[0].details.onGitHub, cancelled[0].details.adopted], ['ready', false]);
      });

      test('other label changes are followed, but rejected stays terminal', async () => {
        const repo = await enabled();
        const issue = gh.repo('acme', 'api').issues?.find((i) => i.number === 4);
        assert.ok(issue);
        issue.labels = ['factory:rejected'];
        const r1 = await transition(db.pool, client, { repo, number: 4, from: 'backlog', to: 'triage', actor: 'system' });
        assert.deepEqual(r1, { status: 'cancelled', reason: 'labels_changed', state: 'rejected' });
        issue.labels = ['factory:needs-info'];
        const r2 = await transition(db.pool, client, { repo, number: 4, from: 'rejected', to: 'triage', actor: 'system' }).catch(
          (e: Error) => e,
        );
        assert.ok(r2 instanceof WorkflowError, 'no transition leaves rejected');
        // A later sync does not revive it either: a transition from the old state is cancelled.
        const r3 = await transition(db.pool, client, { repo, number: 4, from: 'needs_info', to: 'triage', actor: 'system' });
        assert.deepEqual(r3, { status: 'cancelled', reason: 'state_changed', state: 'rejected' });
        assert.equal(await workflowState(db.pool, repo.id, 4), 'rejected');
      });

      test('#10: the body changed since the decision: cancelled, nothing written', async () => {
        const repo = await enabled();
        const before = gh.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/repos/')).length;
        const r = await transition(db.pool, client, {
          repo,
          number: 1,
          from: 'backlog',
          to: 'needs_info',
          actor: 'system',
          comment: 'Which version?',
          expectedBodySha256: bodySha256('the body the triage read'),
        });
        assert.deepEqual(r, { status: 'cancelled', reason: 'content_changed', state: 'backlog' });
        assert.equal(gh.calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/repos/')).length, before);
        const ok = await transition(db.pool, client, {
          repo,
          number: 1,
          from: 'backlog',
          to: 'triage',
          actor: 'system',
          expectedBodySha256: bodySha256(null),
        });
        assert.equal(ok.status, 'done', 'same body (empty) goes through');
      });

      test('side labels: only factory:sensitive; same-state updates; locked issues are not written', async () => {
        const repo = await enabled();
        await transition(db.pool, client, {
          repo,
          number: 1,
          from: 'backlog',
          to: 'triage',
          actor: 'system',
          addLabels: ['factory:sensitive'],
        });
        assert.deepEqual(labelsOf(1), ['bug', 'factory:triaged', 'factory:sensitive']);
        const same = await transition(db.pool, client, {
          repo,
          number: 1,
          from: 'triage',
          to: 'triage',
          actor: 'operator',
          removeLabels: ['factory:sensitive'],
        });
        assert.equal(same.status, 'done');
        assert.deepEqual(labelsOf(1), ['bug', 'factory:triaged']);
        await assert.rejects(
          transition(db.pool, client, {
            repo,
            number: 1,
            from: 'triage',
            to: 'triage',
            actor: 'system',
            addLabels: ['factory:ready' as 'factory:sensitive'],
          }),
          /cannot be set by a transition/,
        );
        await assert.rejects(
          transition(db.pool, client, { repo, number: 1, from: 'rejected', to: 'rejected', actor: 'system' }),
          WorkflowError,
        );

        const i = gh.repo('acme', 'api').issues?.find((x) => x.number === 4);
        assert.ok(i);
        (i as { locked?: boolean }).locked = true;
        const r = await transition(db.pool, client, { repo, number: 4, from: 'backlog', to: 'triage', actor: 'system' });
        assert.deepEqual(r, { status: 'cancelled', reason: 'locked', state: 'backlog' });
      });

      test('repositories that are not enabled are never written', async () => {
        const repo = await enabled();
        await db.pool.query('UPDATE repositories SET enabled = false WHERE id = $1', [repo.id]);
        const before = gh.calls.length;
        await assert.rejects(
          transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' }),
          /is not enabled/,
        );
        assert.equal(gh.calls.length, before);
      });

      test('the poller is not blocked while a transition talks to GitHub (no row lock held)', async () => {
        const repo = await enabled();
        let release: () => void = () => {};
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const slow = new GitHubClient({
          app: { appId: gh.appId, privateKey: gh.privateKey },
          baseUrl: gh.url,
          fetch: async (input, init) => {
            if (String(input).endsWith('/issues/1')) await gate;
            return fetch(input, init);
          },
        });
        const pending = transition(db.pool, slow, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' });
        await new Promise((r) => setTimeout(r, 200));
        // A concurrent write to the same issue row (what the poll does) completes right away.
        await db.pool.query("SET statement_timeout = '2s'");
        await db.pool.query("UPDATE github_issues SET title = 'edited' WHERE repository_id = $1 AND number = 1", [repo.id]);
        release();
        assert.equal((await pending).status, 'done');
      });

      test('issue closed on GitHub: cancelled, local copy closed', async () => {
        const repo = await enabled();
        const issue = gh.repo('acme', 'api').issues?.find((i) => i.number === 1);
        assert.ok(issue);
        issue.state = 'closed';
        issue.closed_at = '2026-12-05T00:00:00Z';
        const r = await transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' });
        assert.deepEqual(r, { status: 'cancelled', reason: 'closed', state: 'backlog' });
        assert.equal((await db.pool.query('SELECT state FROM github_issues WHERE number = 1')).rows[0].state, 'closed');
        assert.deepEqual(labelsOf(1), ['bug']);
      });

      test('two state labels on GitHub: cancelled as a conflict', async () => {
        const repo = await enabled();
        const issue = gh.repo('acme', 'api').issues?.find((i) => i.number === 4);
        assert.ok(issue);
        issue.labels = ['factory:ready', 'factory:rejected'];
        const r = await transition(db.pool, client, { repo, number: 4, from: 'backlog', to: 'triage', actor: 'system' });
        assert.deepEqual(r, { status: 'cancelled', reason: 'labels_conflict', state: 'conflict' });
        assert.equal(await workflowState(db.pool, repo.id, 4), 'backlog');
      });

      test('the local state is not the expected one: cancelled without calling GitHub', async () => {
        const repo = await enabled();
        const before = gh.calls.length;
        const r = await transition(db.pool, client, { repo, number: 1, from: 'triage', to: 'ready', actor: 'operator' });
        assert.deepEqual(r, { status: 'cancelled', reason: 'state_changed', state: 'backlog' });
        assert.equal(gh.calls.length, before);
      });

      test('pull requests, deleted issues and issues not yet synchronized', async () => {
        const repo = await enabled();
        assert.equal(
          (await transition(db.pool, client, { repo, number: 2, from: 'backlog', to: 'triage', actor: 'system' })).status,
          'cancelled',
        );
        assert.deepEqual(await transition(db.pool, client, { repo, number: 99, from: 'backlog', to: 'triage', actor: 'system' }), {
          status: 'cancelled',
          reason: 'gone',
          state: 'backlog',
        });
        // Created after the last poll: fetched, stored, then transitioned.
        gh.repo('acme', 'api').issues?.push({ number: 5, title: 'New', updated_at: '2026-12-08T00:00:00Z' });
        const r = await transition(db.pool, client, { repo, number: 5, from: 'backlog', to: 'triage', actor: 'system' });
        assert.equal(r.status, 'done');
        assert.equal((await db.pool.query('SELECT title FROM github_issues WHERE number = 5')).rows[0].title, 'New');
      });

      test('a transition that is not allowed is refused before anything happens', async () => {
        const repo = await enabled();
        const before = gh.calls.length;
        await assert.rejects(
          transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'ready', actor: 'operator' }),
          WorkflowError,
        );
        assert.equal(gh.calls.length, before);
      });

      test('a write failing halfway: the database keeps the old state, the writes done and the failure are audited', async () => {
        const repo = await enabled();
        await transition(db.pool, client, { repo, number: 1, from: 'backlog', to: 'triage', actor: 'system' });
        gh.injectFor('POST', '/issues/1/comments', { status: 500, body: { message: 'boom' } });
        await assert.rejects(
          transition(db.pool, client, { repo, number: 1, from: 'triage', to: 'needs_info', actor: 'operator', comment: 'Which version?' }),
          /HTTP 500/,
        );
        assert.equal(await workflowState(db.pool, repo.id, 1), 'triage');
        assert.deepEqual(labelsOf(1), ['bug', 'factory:needs-info'], 'labels were already changed on GitHub');
        assert.deepEqual(
          (await audit('github.write.label_added')).map((a) => a.details.label),
          ['factory:triaged', 'factory:needs-info'],
        );
        const failed = await audit('workflow.transition.failed');
        assert.equal(failed.length, 1);
        assert.match(failed[0].details.error, /HTTP 500/);

        // The next attempt re-reads GitHub, sees the divergence and follows it.
        const r = await transition(db.pool, client, { repo, number: 1, from: 'triage', to: 'needs_info', actor: 'operator' });
        assert.deepEqual(r, { status: 'cancelled', reason: 'labels_changed', state: 'needs_info' });
        assert.equal(await workflowState(db.pool, repo.id, 1), 'needs_info');
      });
    });
  });
});
