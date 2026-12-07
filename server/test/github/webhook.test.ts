// Plan 003, RQ-11 and RQ-12: the optional GitHub webhook. HMAC over the raw body before any write,
// deduplication, the request-guard exception limited to this route, and the worker side that
// turns deliveries into polls and discoveries. app.inject (no network) + a real temporary database.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import pino from 'pino';
import type { Config } from '../../src/config/config.ts';
import { GitHubClient } from '../../src/github/client.ts';
import { loadGitHubWebhookConfig } from '../../src/github/config.ts';
import { discover, enableRepository } from '../../src/github/repos.ts';
import { GITHUB_WEBHOOK_PATH, normalize, processDeliveries, verifySignature } from '../../src/github/webhook.ts';
import { buildApp } from '../../src/http/app.ts';
import { SIGNED_WEBHOOK_PATH } from '../../src/http/security/request-guard.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';
import { type FakeGitHub, startFakeGitHub } from './support/fake-github.ts';

const SECRET = 'webhook-secret-for-tests-only-0123456789';
const HOST = 'localhost:8080';
const ORIGIN = 'http://localhost:8080';
const silent = pino({ level: 'silent' });

const sign = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('webhook signature and normalization (no database)', () => {
  test('the path constant is the one the request guard exempts', () => {
    assert.equal(GITHUB_WEBHOOK_PATH, SIGNED_WEBHOOK_PATH);
  });

  test('valid signature passes; wrong secret, other body, malformed or missing header fail', () => {
    const body = Buffer.from('{"action":"opened"}');
    assert.equal(verifySignature(SECRET, body, sign(body.toString())), true);
    assert.equal(verifySignature(SECRET, body, sign(body.toString(), 'another-secret-another-secret')), false);
    assert.equal(verifySignature(SECRET, Buffer.from('{"action":"closed"}'), sign(body.toString())), false);
    assert.equal(verifySignature(SECRET, body, sign(body.toString()).replace('sha256=', 'sha1=')), false);
    assert.equal(verifySignature(SECRET, body, `${sign(body.toString())}00`), false);
    assert.equal(verifySignature(SECRET, body, undefined), false);
  });

  test('only metadata survives normalization (no titles, bodies or comments)', () => {
    const d = normalize('abc-1', 'issues', {
      action: 'opened',
      installation: { id: 11 },
      repository: { id: 1, full_name: 'acme/api' },
      issue: { title: 'secret title', body: 'secret body' },
    });
    assert.deepEqual(d, { deliveryId: 'abc-1', event: 'issues', action: 'opened', installationId: 11, repositoryGithubId: 1 });
    assert.deepEqual(normalize('x', 'ping', 'not an object'), {
      deliveryId: 'x',
      event: 'ping',
      action: null,
      installationId: null,
      repositoryGithubId: null,
    });
    assert.equal(normalize('x', 'issues', { action: 'DROP TABLE', repository: { id: -1 } }).action, null);
  });

  test('config: unset = disabled; short or padded secret refused without echoing it', () => {
    assert.equal(loadGitHubWebhookConfig({}), undefined);
    assert.deepEqual(loadGitHubWebhookConfig({ GITHUB_WEBHOOK_SECRET: SECRET }), { secret: SECRET });
    for (const bad of ['short-secret', ` ${SECRET}`]) {
      assert.throws(
        () => loadGitHubWebhookConfig({ GITHUB_WEBHOOK_SECRET: bad }),
        (e: Error) => /GITHUB_WEBHOOK_SECRET/.test(e.message) && !e.message.includes(bad.trim()),
      );
    }
  });
});

describe('webhook route and processing', { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let appWithout: FastifyInstance;
  let gh: FakeGitHub;
  let client: GitHubClient;

  const config = (): Config => ({
    env: 'test',
    port: 8080,
    host: '127.0.0.1',
    databaseUrl: db.url,
    owner: 'octocat',
    allowedHosts: [HOST],
    allowedOrigins: [ORIGIN],
    sessionSecret: 'x'.repeat(32),
    webDist: '/nonexistent',
    logLevel: 'silent',
  });

  before(async () => {
    db = await createTestDb();
    app = (await buildApp({ config: config(), pool: db.pool, githubWebhook: { secret: SECRET }, logger: false })).app;
    appWithout = (await buildApp({ config: config(), pool: db.pool, logger: false })).app;
  });
  after(async () => {
    await app?.close();
    await appWithout?.close();
    await gh?.close();
    await db?.drop();
  });
  beforeEach(async () => {
    await db.pool.query('TRUNCATE github_webhook_deliveries, github_issues, repositories, github_installations RESTART IDENTITY CASCADE');
  });

  let seq = 0;
  function delivery(
    event: string,
    payload: unknown,
    o: { signature?: string | null; id?: string; headers?: Record<string, string> } = {},
  ): InjectOptions {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      host: HOST,
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': o.id ?? `00000000-0000-0000-0000-${String(++seq).padStart(12, '0')}`,
      ...o.headers,
    };
    if (o.signature !== null) headers['x-hub-signature-256'] = o.signature ?? sign(body);
    return { method: 'POST', url: GITHUB_WEBHOOK_PATH, headers, payload: body };
  }

  async function count(): Promise<number> {
    return Number((await db.pool.query('SELECT count(*) FROM github_webhook_deliveries')).rows[0].count);
  }

  const issueEvent = { action: 'opened', installation: { id: 11 }, repository: { id: 1 }, issue: { title: 'secret title' } };

  test('RQ-11: signed delivery -> 202, only metadata stored', async () => {
    const res = await app.inject(delivery('issues', issueEvent, { id: 'delivery-1' }));
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json(), { status: 'accepted' });
    const rows = (await db.pool.query('SELECT * FROM github_webhook_deliveries')).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(
      {
        id: rows[0].delivery_id,
        event: rows[0].event,
        action: rows[0].action,
        inst: rows[0].installation_id,
        repo: rows[0].repository_github_id,
      },
      { id: 'delivery-1', event: 'issues', action: 'opened', inst: '11', repo: '1' },
    );
    assert.doesNotMatch(JSON.stringify(rows), /secret title/);
  });

  test('RQ-11: redelivery of the same id -> 202 duplicate, stored once', async () => {
    await app.inject(delivery('issues', issueEvent, { id: 'same' }));
    const res = await app.inject(delivery('issues', issueEvent, { id: 'same' }));
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json(), { status: 'duplicate' });
    assert.equal(await count(), 1);
  });

  for (const [name, signature] of [
    ['missing signature', null],
    ['wrong secret', sign(JSON.stringify(issueEvent), 'not-the-secret-not-the-secret')],
    ['signature of another body', sign('{}')],
    ['malformed header', 'sha256=zz'],
  ] as const) {
    test(`RQ-11: ${name} -> 401, nothing stored`, async () => {
      const res = await app.inject(delivery('issues', issueEvent, { signature }));
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), { error: 'invalid_signature' });
      assert.equal(await count(), 0);
    });
  }

  test('RQ-11: signed but invalid delivery id or event -> 400, nothing stored', async () => {
    assert.equal((await app.inject(delivery('issues', issueEvent, { id: "1'; DROP TABLE x;--" }))).statusCode, 400);
    assert.equal((await app.inject(delivery('Issues!', issueEvent))).statusCode, 400);
    assert.equal(await count(), 0);
  });

  test('RQ-11: non-JSON content type is refused before anything is stored', async () => {
    const opts = delivery('issues', issueEvent);
    const res = await app.inject({
      ...opts,
      headers: { ...(opts.headers as Record<string, string>), 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(res.statusCode, 415);
    assert.equal(await count(), 0);
  });

  test('RQ-11: body over 1 MB -> 413', async () => {
    const res = await app.inject(delivery('issues', { pad: 'x'.repeat(1024 * 1024) }));
    assert.equal(res.statusCode, 413);
    assert.equal(await count(), 0);
  });

  test('RQ-12: the exception is only for this route; other POSTs without Origin stay 403', async () => {
    for (const url of ['/api/anything', '/webhooks/github/', '/webhooks/other', '/healthz']) {
      const res = await app.inject({ method: 'POST', url, headers: { host: HOST, 'content-type': 'application/json' }, payload: '{}' });
      assert.equal(res.statusCode, 403, url);
      assert.deepEqual(res.json(), { error: 'origin_missing' }, url);
    }
  });

  test('RQ-12: Host allowlist and a foreign Origin still apply to the webhook', async () => {
    const wrongHost = delivery('issues', issueEvent, { headers: { host: 'evil.example' } });
    assert.equal((await app.inject(wrongHost)).statusCode, 421);
    const foreign = delivery('issues', issueEvent, { headers: { origin: 'https://evil.example' } });
    assert.equal((await app.inject(foreign)).statusCode, 403);
    assert.equal(await count(), 0);
  });

  test('RQ-12: the signedWebhook flag is refused on any other route', async () => {
    const built = await buildApp({ config: config(), pool: db.pool, logger: false });
    assert.throws(
      () => built.app.post('/api/x', { config: { public: true, signedWebhook: true } }, async () => ({})),
      /signedWebhook is only allowed/,
    );
    await built.app.close();
  });

  test('RQ-11: without GITHUB_WEBHOOK_SECRET the route does not exist', async () => {
    const res = await appWithout.inject(delivery('issues', issueEvent));
    assert.equal(res.statusCode, 403);
    assert.equal(await count(), 0);
  });

  describe('worker side', () => {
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
              issues: [{ number: 1, title: 'One', updated_at: '2026-12-01T00:00:00Z' }],
            },
            { id: 2, owner: 'acme', name: 'web' },
          ],
        },
      ]);
      client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
      await discover(db.pool, client);
      await enableRepository(db.pool, client, 'acme/api');
    });

    async function results() {
      return (
        await db.pool.query(
          'SELECT event, result, processed_at IS NOT NULL AS done FROM github_webhook_deliveries ORDER BY received_at, event',
        )
      ).rows;
    }

    test('issue events of an enabled repository become one poll; others are ignored', async () => {
      await app.inject(delivery('issues', issueEvent));
      await app.inject(delivery('label', { ...issueEvent, action: 'created' }));
      await app.inject(delivery('issues', { ...issueEvent, repository: { id: 2 } })); // not enabled
      await app.inject(delivery('ping', { zen: 'hi' }));
      const r = await processDeliveries(db.pool, client, silent);
      assert.deepEqual(r.polled, ['acme/api']);
      assert.equal(r.ignored, 2);
      assert.equal(r.discovered, false);
      assert.ok((await results()).every((x) => x.done));
      assert.equal(Number((await db.pool.query('SELECT count(*) FROM github_issues')).rows[0].count), 1);
      assert.equal(gh.calls.filter((c) => c.path === '/repos/acme/api/issues').length, 1, 'two deliveries, one poll');
    });

    test('installation events trigger a discovery', async () => {
      gh.installations[0]?.repos.push({ id: 3, owner: 'acme', name: 'docs' });
      await app.inject(delivery('installation_repositories', { action: 'added', installation: { id: 11 } }));
      const r = await processDeliveries(db.pool, client, silent);
      assert.equal(r.discovered, true);
      assert.equal(Number((await db.pool.query("SELECT count(*) FROM repositories WHERE name = 'docs'")).rows[0].count), 1);
    });

    test('a failed poll leaves the delivery pending; old pending deliveries expire', async () => {
      await app.inject(delivery('issues', issueEvent));
      gh.inject({ status: 500 });
      const r = await processDeliveries(db.pool, client, silent);
      assert.deepEqual(r.polled, []);
      assert.deepEqual(
        (await results()).map((x) => x.done),
        [false],
      );

      await db.pool.query("UPDATE github_webhook_deliveries SET received_at = now() - interval '2 hours'");
      await processDeliveries(db.pool, client, silent);
      assert.deepEqual(
        (await results()).map((x) => x.result),
        ['expired'],
      );
    });
  });
});
