// Plan 003, RQ-2, RQ-3, RQ-4 and plan 004, RQ-1: GitHub client against the fake API (no network,
// no database).

import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import {
  appJwt,
  CONTENTS_READ_PERMISSIONS,
  ISSUES_WRITE_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
  TOKEN_REFRESH_MARGIN_MS,
} from '../../src/github/app-auth.ts';
import { GitHubClient, GitHubError, GRAPHQL_QUERIES, itemStatesQuery, OPERATIONS } from '../../src/github/client.ts';
import { MAX_RETRIES, quotaBelowReserve } from '../../src/github/rate-limit.ts';
import { type FakeGitHub, type FakeIssue, startFakeGitHub, testKeys } from './support/fake-github.ts';

function issues(n: number, start = Date.parse('2026-12-01T00:00:00Z')): FakeIssue[] {
  return Array.from({ length: n }, (_, i) => ({
    number: i + 1,
    title: `Issue ${i + 1}`,
    updated_at: new Date(start + i * 60_000).toISOString(),
  }));
}

let gh: FakeGitHub;
const sleeps: number[] = [];

function client(now?: () => number) {
  return new GitHubClient({
    app: { appId: gh.appId, privateKey: gh.privateKey },
    baseUrl: gh.url,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(now ? { now } : {}),
  });
}

describe('GitHub client', () => {
  before(async () => {
    gh = await startFakeGitHub([
      {
        id: 11,
        account: 'acme',
        repos: [
          { id: 1, owner: 'acme', name: 'api', rules: ['pull_request'], issues: issues(250) },
          { id: 2, owner: 'acme', name: 'web', protectedBranch: true },
        ],
      },
      { id: 12, account: 'old', suspended: true, repos: [] },
    ]);
  });
  after(() => gh.close());

  describe('RQ-2: authentication', () => {
    test('App JWT is RS256, verifiable with the public key, valid for at most 10 minutes', () => {
      const now = Date.parse('2026-12-07T12:00:00Z');
      const jwt = appJwt('99', testKeys().privateKey, now);
      const [h, p, s] = jwt.split('.') as [string, string, string];
      assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), testKeys().publicKey, Buffer.from(s, 'base64url')));
      assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
      assert.equal(payload.iss, '99');
      assert.equal(payload.iat, now / 1000 - 60);
      assert.ok(payload.exp - payload.iat <= 600);
    });

    test('installation tokens are requested read-only and reused while valid', async () => {
      const c = client();
      gh.tokenRequests.length = 0;
      await c.getRepository(11, 'acme', 'api');
      await c.getRepository(11, 'acme', 'web');
      assert.equal(gh.tokenRequests.length, 1, 'token reused');
      assert.deepEqual(gh.tokenRequests[0]?.permissions, READ_ONLY_PERMISSIONS);
      assert.ok(Object.values(READ_ONLY_PERMISSIONS).every((v) => v === 'read'));
    });

    test('a token close to expiry is renewed', async () => {
      let t = Date.now();
      const c = client(() => t);
      gh.tokenRequests.length = 0;
      await c.getRepository(11, 'acme', 'api');
      t += 3600_000 - TOKEN_REFRESH_MARGIN_MS + 1000;
      await c.getRepository(11, 'acme', 'api');
      assert.equal(gh.tokenRequests.length, 2);
    });

    test('errors never carry the token or the JWT', async () => {
      const c = client();
      await assert.rejects(c.getRepository(11, 'acme', 'missing'), (e: Error) => {
        assert.ok(e instanceof GitHubError && e.status === 404);
        assert.doesNotMatch(e.message, /ghs_|Bearer|eyJ/);
        return true;
      });
    });
  });

  describe('RQ-3: closed list of operations', () => {
    test('the only writes are issue comments/labels and plan branch/file/PR, each marked with its kind; plus token exchange and read-only GraphQL', () => {
      const nonGet = Object.entries(OPERATIONS)
        .filter(([, d]) => d.method !== 'GET')
        .map(([n]) => n);
      assert.deepEqual(nonGet.sort(), [
        'addIssueLabels',
        'createBranchRef',
        'createInstallationToken',
        'createIssueComment',
        'createLabel',
        'createPullRequest',
        'graphql',
        'putFileContents',
        'removeIssueLabel',
      ]);
      const kind = (k: string) =>
        Object.entries(OPERATIONS)
          .filter(([, d]) => 'write' in d && d.write === k)
          .map(([n]) => n)
          .sort();
      assert.deepEqual(kind('issues'), ['addIssueLabels', 'createIssueComment', 'createLabel', 'removeIssueLabel']);
      assert.deepEqual(kind('plan'), ['createBranchRef', 'createPullRequest', 'putFileContents']);
      for (const name of kind('issues')) {
        const d = OPERATIONS[name as keyof typeof OPERATIONS];
        assert.match(d.path, /^\/repos\/\{owner\}\/\{repo\}\/(labels|issues\/\{issue_number\}\/(comments|labels(\/\{label\})?))$/, name);
      }
      assert.deepEqual(
        kind('plan').map((n) => `${OPERATIONS[n as keyof typeof OPERATIONS].method} ${OPERATIONS[n as keyof typeof OPERATIONS].path}`),
        ['POST /repos/{owner}/{repo}/git/refs', 'POST /repos/{owner}/{repo}/pulls', 'PUT /repos/{owner}/{repo}/contents/{plan_path}'],
      );
      // Nothing that closes, edits or deletes an issue or a PR, merges, updates or deletes a ref, or
      // touches branch protection; PUT only for the plan file.
      for (const [name, d] of Object.entries(OPERATIONS)) {
        assert.doesNotMatch(d.path, /merge|git\/refs\/|protection|\/update-branch|\/dispatches|\/actions/, name);
        assert.notEqual(d.method as string, 'PATCH', name);
        if (d.method === 'PUT') assert.equal(name, 'putFileContents');
        if (d.method === 'DELETE') assert.equal(name, 'removeIssueLabel');
        if (/contents|pulls|git\//.test(d.path)) assert.ok(d.method === 'GET' || ('write' in d && d.write === 'plan'), name);
      }
    });

    test('GraphQL sends only fixed queries, never a mutation or subscription', () => {
      const all = [...Object.values(GRAPHQL_QUERIES), itemStatesQuery([1, 2, 99])];
      for (const q of all) {
        assert.match(q, /^query \w+\(/);
        assert.doesNotMatch(q, /\b(mutation|subscription)\b/i);
      }
      assert.throws(() => itemStatesQuery([1.5]));
      assert.throws(() => itemStatesQuery([0]));
      assert.throws(() => itemStatesQuery([]));
      assert.throws(() => itemStatesQuery(Array.from({ length: 51 }, (_, i) => i + 1)));
    });

    test('the client has no generic request method', () => {
      const methods = Object.getOwnPropertyNames(GitHubClient.prototype).filter((m) => m !== 'constructor');
      assert.deepEqual(methods.sort(), [
        'addIssueLabels',
        'contentsReadToken',
        'createBranchRef',
        'createIssueComment',
        'createLabel',
        'createPullRequest',
        'getBranch',
        'getBranchRules',
        'getCollaboratorPermission',
        'getFileContents',
        'getIssue',
        'getPullRequest',
        'getRepository',
        'itemStates',
        'listInstallationRepos',
        'listInstallations',
        'listIssueComments',
        'listIssues',
        'listOpenItems',
        'listPullRequestFiles',
        'listPullRequestReviews',
        'listRepoLabels',
        'listReviewComments',
        'openIssueBlocks',
        'putFileContents',
        'removeIssueLabel',
      ]);
    });

    test('path parameters cannot escape their segment', async () => {
      const c = client();
      for (const [owner, repo] of [
        ['acme', '../../app/installations'],
        ['acme/x', 'api'],
        ['..', 'api'],
        ['acme', 'api?x=1'],
      ] as const) {
        await assert.rejects(c.getRepository(11, owner, repo), /invalid path parameter/, `${owner}/${repo}`);
      }
      await assert.rejects(c.getBranch(11, 'acme', 'api', '../../../x'), /invalid path parameter/);
    });
  });

  describe('plan 004, RQ-1: issue reads and writes', () => {
    afterEach(() => {
      gh.repo('acme', 'api').issues = issues(250);
      gh.repo('acme', 'api').labels = [];
    });

    test('writes use a token with exactly issues: write + metadata: read; reads keep the read-only token', async () => {
      const c = client();
      gh.tokenRequests.length = 0;
      await c.getIssue(11, 'acme', 'api', 1);
      await c.addIssueLabels(11, 'acme', 'api', 1, ['factory:triaged']);
      await c.removeIssueLabel(11, 'acme', 'api', 1, 'factory:triaged');
      await c.createIssueComment(11, 'acme', 'api', 1, 'hello');
      await c.createLabel(11, 'acme', 'api', { name: 'factory:ready', color: '0e8a16', description: 'x' });
      await c.listIssues(11, 'acme', 'api', 1);
      assert.deepEqual(
        gh.tokenRequests.map((t) => [t.permissions, t.repositories]),
        [
          [READ_ONLY_PERMISSIONS, undefined],
          [ISSUES_WRITE_PERMISSIONS, ['api']],
        ],
        'one read-only token, one write token restricted to the repository, both reused',
      );
      assert.deepEqual(ISSUES_WRITE_PERMISSIONS, { metadata: 'read', issues: 'write' });
      // Another repository gets its own write token, never the first one.
      await assert.rejects(c.addIssueLabels(11, 'acme', 'web', 1, ['factory:triaged']), /HTTP 404/);
      assert.deepEqual(gh.tokenRequests.at(-1)?.repositories, ['web']);
    });

    test('the checkout token can only read contents', async () => {
      gh.tokenRequests.length = 0;
      const token = await client().contentsReadToken(11, 'api');
      assert.match(token, /^ghs_/);
      assert.deepEqual(gh.tokenRequests[0]?.permissions, CONTENTS_READ_PERMISSIONS);
      assert.deepEqual(gh.tokenRequests[0]?.repositories, ['api']);
      assert.deepEqual(CONTENTS_READ_PERMISSIONS, { metadata: 'read', contents: 'read' });
    });

    test('labels and comments round-trip; removing a label the issue lacks is not an error', async () => {
      const c = client();
      await c.addIssueLabels(11, 'acme', 'api', 2, ['factory:triaged']);
      assert.deepEqual(
        (await c.getIssue(11, 'acme', 'api', 2)).labels.map((l) => (typeof l === 'string' ? l : l.name)),
        ['factory:triaged'],
      );
      assert.equal(await c.removeIssueLabel(11, 'acme', 'api', 2, 'factory:triaged'), true);
      assert.equal(await c.removeIssueLabel(11, 'acme', 'api', 2, 'factory:triaged'), false);
      const posted = await c.createIssueComment(11, 'acme', 'api', 2, 'Which version?');
      assert.ok(posted.id > 0);
      const comments = await c.listIssueComments(11, 'acme', 'api', 2);
      assert.deepEqual(
        comments.map((x) => x.body),
        ['Which version?'],
      );
    });

    test('creating a label that exists is not an error and does not change it', async () => {
      const api = gh.repo('acme', 'api');
      api.labels = [{ name: 'factory:ready', color: '123456', description: 'mine' }];
      const created = await client().createLabel(11, 'acme', 'api', { name: 'factory:ready', color: '0e8a16', description: 'x' });
      assert.equal(created, false);
      assert.deepEqual(api.labels, [{ name: 'factory:ready', color: '123456', description: 'mine' }]);
      assert.deepEqual(
        (await client().listRepoLabels(11, 'acme', 'api')).map((l) => l.name),
        ['factory:ready'],
      );
    });

    test('only factory:* labels can be written', async () => {
      const c = client();
      const before = gh.calls.length;
      await assert.rejects(c.addIssueLabels(11, 'acme', 'api', 1, ['bug']), /only factory:\* labels/);
      await assert.rejects(c.addIssueLabels(11, 'acme', 'api', 1, ['factory:ok', 'wontfix']), /only factory:\* labels/);
      await assert.rejects(c.addIssueLabels(11, 'acme', 'api', 1, []), /between 1 and 10/);
      await assert.rejects(c.removeIssueLabel(11, 'acme', 'api', 1, 'bug'), /invalid path parameter label/);
      await assert.rejects(c.removeIssueLabel(11, 'acme', 'api', 1, 'factory:../../x'), /invalid path parameter label/);
      await assert.rejects(c.createLabel(11, 'acme', 'api', { name: 'security', color: 'ffffff', description: '' }), /only factory/);
      await assert.rejects(c.createLabel(11, 'acme', 'api', { name: 'factory:x', color: 'red', description: '' }), /color/);
      await assert.rejects(c.createIssueComment(11, 'acme', 'api', 1, '   '), /1 to 65536/);
      await assert.rejects(c.createIssueComment(11, 'acme', 'api', 1, 'x'.repeat(65_537)), /1 to 65536/);
      await assert.rejects(c.getIssue(11, 'acme', 'api', 0), /invalid path parameter issue_number/);
      await assert.rejects(c.getIssue(11, 'acme', 'api', 1.5), /invalid path parameter issue_number/);
      assert.equal(gh.calls.length, before, 'nothing reached GitHub');
    });

    test('without Issues: write granted, writes fail and reads keep working', async () => {
      const inst = gh.installations[0];
      assert.ok(inst);
      inst.issuesWrite = false;
      try {
        const c = client();
        await assert.rejects(c.addIssueLabels(11, 'acme', 'api', 1, ['factory:triaged']), /HTTP 422/);
        assert.equal((await c.getIssue(11, 'acme', 'api', 1)).number, 1);
      } finally {
        inst.issuesWrite = undefined;
      }
    });
  });

  describe('RQ-6: conditional requests and pagination', () => {
    test('page 1 with the ETag answers 304 and spends no quota', async () => {
      const c = client();
      const first = await c.listIssues(11, 'acme', 'api', 1);
      assert.equal(first.status, 200);
      assert.ok(first.status === 200 && first.etag && first.hasNext);
      const before = gh.quota.remaining;
      const second = await c.listIssues(11, 'acme', 'api', 1, first.status === 200 ? first.etag : undefined);
      assert.equal(second.status, 304);
      assert.equal(gh.quota.remaining, before);
      assert.equal(gh.calls.at(-1)?.status, 304);
    });

    test('pages are sorted by most recent update; the last page has no next', async () => {
      const c = client();
      const p1 = await c.listIssues(11, 'acme', 'api', 1);
      const p3 = await c.listIssues(11, 'acme', 'api', 3);
      assert.ok(p1.status === 200 && p3.status === 200);
      assert.equal(p1.data[0]?.number, 250);
      assert.equal(p3.data.length, 50);
      assert.equal(p3.hasNext, false);
    });

    test('installations and repositories are listed', async () => {
      const c = client();
      const inst = await c.listInstallations();
      assert.deepEqual(
        inst.map((i) => [i.id, i.suspended_at !== null]),
        [
          [11, false],
          [12, true],
        ],
      );
      assert.deepEqual(
        (await c.listInstallationRepos(11)).map((r) => r.full_name),
        ['acme/api', 'acme/web'],
      );
      assert.equal(c.rateLimits.get('installation:11')?.limit, 5000);
    });
  });

  describe('RQ-13: GraphQL reads', () => {
    afterEach(() => {
      gh.repo('acme', 'api').issues = issues(250);
      gh.graphqlQuota.remaining = gh.graphqlQuota.limit;
    });

    test('open issues and PRs are listed separately, across pages', async () => {
      const api = gh.repo('acme', 'api');
      api.issues = [
        ...Array.from({ length: 130 }, (_, i) => ({ number: i + 1, title: `i${i + 1}`, updated_at: '2026-12-01T00:00:00Z' })),
        { number: 500, title: 'pr', pull_request: true, updated_at: '2026-12-01T00:00:00Z' },
        { number: 501, title: 'closed', state: 'closed' as const, updated_at: '2026-12-01T00:00:00Z' },
      ];
      const c = client();
      const issues = await c.listOpenItems(11, 'acme', 'api', 'issues');
      assert.equal(issues.length, 130);
      assert.deepEqual(
        (await c.listOpenItems(11, 'acme', 'api', 'pullRequests')).map((i) => i.number),
        [500],
      );
      assert.equal(gh.calls.filter((x) => x.path === '/graphql').length, 3);
    });

    test('item states: closed, merged, open and gone (deleted or transferred)', async () => {
      const api = gh.repo('acme', 'api');
      api.issues = [
        { number: 1, title: 'a', state: 'closed', closed_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' },
        { number: 2, title: 'b', pull_request: true, state: 'closed', merged: true, updated_at: '2026-12-02T00:00:00Z' },
        { number: 3, title: 'c', updated_at: '2026-12-02T00:00:00Z' },
      ];
      const states = await client().itemStates(11, 'acme', 'api', [1, 2, 3, 4]);
      assert.deepEqual(states.get(1), { state: 'closed', updatedAt: '2026-12-02T00:00:00Z', closedAt: '2026-12-02T00:00:00Z' });
      assert.equal((states.get(2) as { state: string }).state, 'closed');
      assert.equal((states.get(3) as { state: string }).state, 'open');
      assert.equal(states.get(4), 'gone');
    });

    test('a repository the installation cannot see is an error, never "everything gone"', async () => {
      await assert.rejects(client().itemStates(11, 'acme', 'nope', [1]), GitHubError);
    });

    test('GraphQL quota is tracked apart from REST, and both count for the reserve', async () => {
      const c = client();
      await c.getRepository(11, 'acme', 'api');
      await c.listOpenItems(11, 'acme', 'api', 'issues');
      assert.ok(c.rateLimits.get('installation:11'));
      assert.ok(c.rateLimits.get('installation:11:graphql'));
      assert.equal(quotaBelowReserve(c.rateLimits, 11), false);
      gh.graphqlQuota.remaining = 400; // 8% of 5000
      await c.listOpenItems(11, 'acme', 'api', 'issues');
      assert.equal(quotaBelowReserve(c.rateLimits, 11), true);
      assert.equal(c.rateLimits.get('installation:11')?.remaining !== undefined, true);
    });
  });

  describe('RQ-4: rate limits', () => {
    test('429 with Retry-After: waits and retries', async () => {
      const c = client();
      await c.getRepository(11, 'acme', 'api'); // token cached
      sleeps.length = 0;
      gh.inject({ status: 429, headers: { 'retry-after': '2' } });
      const r = await c.getRepository(11, 'acme', 'api');
      assert.equal(r.full_name, 'acme/api');
      assert.deepEqual(sleeps, [2000]);
    });

    test('403 secondary rate limit: exponential backoff', async () => {
      const c = client();
      await c.getRepository(11, 'acme', 'api');
      sleeps.length = 0;
      gh.inject(
        { status: 403, body: { message: 'You have exceeded a secondary rate limit.' } },
        { status: 403, body: { message: 'secondary rate limit' } },
      );
      await c.getRepository(11, 'acme', 'api');
      assert.deepEqual(sleeps, [1000, 2000]);
    });

    test('retries are bounded: the call fails instead of looping', async () => {
      const c = client();
      await c.getRepository(11, 'acme', 'api');
      sleeps.length = 0;
      gh.inject(...Array.from({ length: MAX_RETRIES + 1 }, () => ({ status: 429, headers: { 'retry-after': '1' } })));
      await assert.rejects(c.getRepository(11, 'acme', 'api'), /rate limited, retries exhausted/);
      assert.equal(sleeps.length, MAX_RETRIES);
    });

    test('a plain 403 (no permission) is not retried', async () => {
      const c = client();
      await c.getRepository(11, 'acme', 'api');
      sleeps.length = 0;
      gh.inject({ status: 403, body: { message: 'Resource not accessible by integration' } });
      await assert.rejects(c.getRepository(11, 'acme', 'api'), /HTTP 403 \(Resource not accessible by integration\)/);
      assert.equal(sleeps.length, 0);
    });
  });
});
