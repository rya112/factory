// Plan 005, RQ-2: the plan operations of the GitHub client against the fake API (no database).
// Only factory/plan-* branches, only docs/plans/*.md files, PRs only from a plan branch; tokens with
// contents + pull_requests write, restricted to the repository.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PLAN_WRITE_PERMISSIONS, READ_ONLY_PERMISSIONS } from '../../src/github/app-auth.ts';
import { GitHubClient, GitHubError, PLAN_BRANCH, PLAN_PATH } from '../../src/github/client.ts';
import { DEFAULT_HEAD, type FakeGitHub, startFakeGitHub } from './support/fake-github.ts';

let gh: FakeGitHub;
const client = () => new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });

describe('plan 005 RQ-2: plan operations of the client', () => {
  before(async () => {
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
            issues: [{ number: 7, title: 'Export', updated_at: '2026-12-01T00:00:00Z' }],
          },
          { id: 2, owner: 'acme', name: 'web' },
        ],
      },
      { id: 12, account: 'stingy', planWrite: false, repos: [{ id: 3, owner: 'stingy', name: 'app' }] },
    ]);
  });
  after(() => gh.close());

  test('branch and path patterns', () => {
    for (const ok of ['factory/plan-7-export', 'factory/plan-12-add-csv-export-v2']) assert.match(ok, PLAN_BRANCH);
    for (const bad of [
      'main',
      'factory/plan-0-x1y',
      'factory/plan-7-ab',
      'factory/plan-7-Export',
      'factory/plan-7-export-',
      'factory/plan-7-../main',
      'factory/plan-7-export/x',
      'refs/heads/factory/plan-7-export',
      `factory/plan-7-${'a'.repeat(41)}`,
    ]) {
      assert.doesNotMatch(bad, PLAN_BRANCH, bad);
    }
    assert.match('docs/plans/7-export.md', PLAN_PATH);
    for (const bad of [
      'docs/plans/7-export.txt',
      'docs/plans/../x.md',
      '.github/workflows/ci.yml',
      'docs/plans/x/7-export.md',
      'README.md',
    ]) {
      assert.doesNotMatch(bad, PLAN_PATH, bad);
    }
  });

  test('writes outside factory/plan-* or docs/plans are refused before any request', async () => {
    const c = client();
    const before = gh.calls.length;
    await assert.rejects(c.createBranchRef(11, 'acme', 'api', 'main', DEFAULT_HEAD), /only factory\/plan-/);
    await assert.rejects(c.createBranchRef(11, 'acme', 'api', 'factory/plan-7-export', 'HEAD'), /invalid commit sha/);
    const file = { path: 'docs/plans/7-export.md', branch: 'factory/plan-7-export', content: '# Plan', message: 'docs: plan for #7' };
    await assert.rejects(c.putFileContents(11, 'acme', 'api', { ...file, branch: 'main' }), /only factory\/plan-/);
    await assert.rejects(c.putFileContents(11, 'acme', 'api', { ...file, path: '.github/workflows/ci.yml' }), /docs\/plans/);
    await assert.rejects(c.putFileContents(11, 'acme', 'api', { ...file, content: ' ' }), /1 byte/);
    await assert.rejects(c.putFileContents(11, 'acme', 'api', { ...file, content: 'x'.repeat(200_001) }), /200 KB/);
    await assert.rejects(c.putFileContents(11, 'acme', 'api', { ...file, message: 'two\nlines' }), /one printable/);
    const pr = { head: 'factory/plan-7-export', base: 'main', title: 'Plan for #7', body: 'body' };
    await assert.rejects(c.createPullRequest(11, 'acme', 'api', { ...pr, head: 'feature' }), /only factory\/plan-/);
    await assert.rejects(c.createPullRequest(11, 'acme', 'api', { ...pr, base: 'factory/plan-7-export' }), /invalid base/);
    await assert.rejects(c.createPullRequest(11, 'acme', 'api', { ...pr, title: 'a\nb' }), /one line/);
    await assert.rejects(c.getFileContents(11, 'acme', 'api', 'src/secret.ts', 'main'), /invalid path parameter/);
    assert.equal(gh.calls.length, before, 'no request was sent');
  });

  test('branch, file, PR and reads: plan tokens have contents + pull_requests write, restricted to the repository', async () => {
    const c = client();
    gh.tokenRequests.length = 0;
    const main = await c.getBranch(11, 'acme', 'api', 'main');
    assert.equal(main.commit?.sha, DEFAULT_HEAD);
    await c.createBranchRef(11, 'acme', 'api', 'factory/plan-7-export', DEFAULT_HEAD);
    const put = await c.putFileContents(11, 'acme', 'api', {
      path: 'docs/plans/7-export.md',
      branch: 'factory/plan-7-export',
      content: '# Plan\n\nÇ ok\n',
      message: 'docs: plan for #7',
    });
    assert.match(put.blobSha, /^[0-9a-f]{40}$/);
    const read = await c.getFileContents(11, 'acme', 'api', 'docs/plans/7-export.md', 'factory/plan-7-export');
    assert.deepEqual(read, { sha: put.blobSha, content: '# Plan\n\nÇ ok\n' });
    assert.equal(await c.getFileContents(11, 'acme', 'api', 'docs/plans/7-export.md', 'main'), null, '404 = not there');

    // An update without the current blob is refused by GitHub (409): a human edit is never overwritten.
    await assert.rejects(
      c.putFileContents(11, 'acme', 'api', {
        path: 'docs/plans/7-export.md',
        branch: 'factory/plan-7-export',
        content: 'v2',
        message: 'm',
        sha: 'b'.repeat(40),
      }),
      (e) => e instanceof GitHubError && e.status === 409,
    );

    const pr = await c.createPullRequest(11, 'acme', 'api', {
      head: 'factory/plan-7-export',
      base: 'main',
      title: 'Plan for #7',
      body: 'Plan for issue #7.',
    });
    const got = await c.getPullRequest(11, 'acme', 'api', pr.number);
    assert.equal(got.state, 'open');
    assert.equal(got.head.ref, 'factory/plan-7-export');
    assert.equal(got.base.ref, 'main');
    gh.repo('acme', 'api').pulls?.[0]?.reviews?.push({ id: 1, state: 'COMMENTED', body: 'x' });
    assert.deepEqual(await c.listPullRequestReviews(11, 'acme', 'api', pr.number), []);
    assert.deepEqual(await c.listReviewComments(11, 'acme', 'api', pr.number), []);
    const body = gh.calls.find((x) => x.method === 'POST' && x.path.endsWith('/pulls'))?.body as Record<string, unknown>;
    assert.equal(body.maintainer_can_modify, false);
    assert.equal(body.draft, undefined);

    const plan = gh.tokenRequests.filter((t) => JSON.stringify(t.permissions) === JSON.stringify(PLAN_WRITE_PERMISSIONS));
    assert.ok(plan.length >= 1);
    for (const t of plan) assert.deepEqual(t.repositories, ['api']);
    assert.deepEqual(PLAN_WRITE_PERMISSIONS, { metadata: 'read', contents: 'write', pull_requests: 'write' });
    assert.ok(
      !('issues' in PLAN_WRITE_PERMISSIONS) && !('workflows' in PLAN_WRITE_PERMISSIONS) && !('administration' in PLAN_WRITE_PERMISSIONS),
    );
    // Reads keep the read-only token.
    assert.ok(gh.tokenRequests.some((t) => JSON.stringify(t.permissions) === JSON.stringify(READ_ONLY_PERMISSIONS)));
  });

  test('an installation that did not grant the plan permissions answers 422 and nothing is written', async () => {
    const c = client();
    await assert.rejects(
      c.createBranchRef(12, 'stingy', 'app', 'factory/plan-1-thing', DEFAULT_HEAD),
      (e) => e instanceof GitHubError && e.status === 422,
    );
  });
});
