// Plan 003, RQ-2, RQ-3, RQ-4: GitHub client against the fake API (no network, no database).

import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { appJwt, READ_ONLY_PERMISSIONS, TOKEN_REFRESH_MARGIN_MS } from '../../src/github/app-auth.ts';
import { GitHubClient, GitHubError, OPERATIONS } from '../../src/github/client.ts';
import { MAX_RETRIES } from '../../src/github/rate-limit.ts';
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
    test('every operation is a GET, except the token exchange', () => {
      const writes = Object.entries(OPERATIONS)
        .filter(([, d]) => d.method !== 'GET')
        .map(([n]) => n);
      assert.deepEqual(writes, ['createInstallationToken']);
    });

    test('the client has no generic request method', () => {
      const methods = Object.getOwnPropertyNames(GitHubClient.prototype).filter((m) => m !== 'constructor');
      assert.deepEqual(methods.sort(), [
        'getBranch',
        'getBranchRules',
        'getRepository',
        'listInstallationRepos',
        'listInstallations',
        'listIssues',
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
