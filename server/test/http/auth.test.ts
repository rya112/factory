// Plan 006, PR 1 (RQ-1 to RQ-7): login through the GitHub App, sessions, login limits and the
// operator's permission. app.inject() against a real temporary database; github.com and the API
// are a stubbed fetch for the login, and the fake GitHub API for the permission.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../../src/config/config.ts';
import { ConfigError } from '../../src/config/config.ts';
import { GitHubClient } from '../../src/github/client.ts';
import { type GitHubLoginConfig, loadGitHubLoginConfig } from '../../src/github/config.ts';
import { operatorRole, refreshOperatorPermissions, roleAtLeast } from '../../src/github/operator-permission.ts';
import { discover, enableRepository } from '../../src/github/repos.ts';
import { buildApp } from '../../src/http/app.ts';
import { LOGIN_FAILURE_LIMIT } from '../../src/http/auth/routes.ts';
import { loggerOptions } from '../../src/log/redaction.ts';
import { startFakeGitHub } from '../github/support/fake-github.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';

const HOST = 'localhost:8080';
const ORIGIN = 'http://localhost:8080';
const OWNER = 'Octocat';
const OWNER_ID = 583231;
// Fake user token, built at run time (not a secret; the format of a GitHub user token).
const USER_TOKEN = ['ghu', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const SECRET = 'c'.repeat(40);

const config = (owner = OWNER): Config => ({
  env: 'test',
  port: 8080,
  host: '127.0.0.1',
  databaseUrl: 'postgres://u:p@localhost/factory_test_x',
  owner,
  allowedHosts: [HOST],
  allowedOrigins: [ORIGIN],
  sessionSecret: 'x'.repeat(32),
  webDist: '/nonexistent',
  logLevel: 'info',
});

const login = (secure = false): GitHubLoginConfig => ({
  clientId: 'Iv23liFakeClientId',
  clientSecret: SECRET,
  publicUrl: secure ? 'https://factory.example' : ORIGIN,
  callbackUrl: `${secure ? 'https://factory.example' : ORIGIN}/auth/callback`,
  secure,
});

describe('plan 006 PR 1: login configuration (RQ-6)', () => {
  const read = (files: Record<string, string>) => (p: string) => {
    const f = files[p];
    if (f === undefined) throw new Error('ENOENT');
    return f;
  };
  test('unset = no login; set = validated, secret only from a file, PUBLIC_URL among the origins', () => {
    assert.equal(loadGitHubLoginConfig([ORIGIN], {}), undefined);
    const ok = loadGitHubLoginConfig(
      [ORIGIN],
      { GITHUB_APP_CLIENT_ID: 'Iv23liFakeClientId', GITHUB_APP_CLIENT_SECRET_FILE: '/s', PUBLIC_URL: `${ORIGIN}/` },
      read({ '/s': `${SECRET}\n` }),
    );
    assert.deepEqual(ok, login());
    const bad = (env: Record<string, string>, files: Record<string, string> = { '/s': SECRET }) => {
      try {
        loadGitHubLoginConfig([ORIGIN], env, read(files));
        return '';
      } catch (e) {
        assert.ok(e instanceof ConfigError);
        assert.ok(!e.message.includes(SECRET), 'never the value');
        return e.message;
      }
    };
    assert.match(bad({ GITHUB_APP_CLIENT_ID: 'Iv23liFakeClientId', PUBLIC_URL: ORIGIN }), /GITHUB_APP_CLIENT_SECRET_FILE is required/);
    assert.match(bad({ GITHUB_APP_CLIENT_ID: 'nope', GITHUB_APP_CLIENT_SECRET_FILE: '/s', PUBLIC_URL: ORIGIN }), /Client ID/);
    assert.match(
      bad({ GITHUB_APP_CLIENT_ID: 'Iv23liFakeClientId', GITHUB_APP_CLIENT_SECRET_FILE: '/x', PUBLIC_URL: ORIGIN }),
      /cannot be read/,
    );
    assert.match(
      bad({ GITHUB_APP_CLIENT_ID: 'Iv23liFakeClientId', GITHUB_APP_CLIENT_SECRET_FILE: '/s', PUBLIC_URL: 'http://evil.example' }),
      /PUBLIC_URL must be one of ALLOWED_ORIGINS/,
    );
    assert.match(
      bad({ GITHUB_APP_CLIENT_ID: 'Iv23liFakeClientId', GITHUB_APP_CLIENT_SECRET_FILE: '/s', PUBLIC_URL: ORIGIN }, { '/s': 'short' }),
      /client secret/,
    );
  });

  test('roles are ordered', () => {
    assert.ok(roleAtLeast('admin', 'maintain'));
    assert.ok(roleAtLeast('write', 'triage'));
    assert.ok(!roleAtLeast('read', 'triage'));
    assert.ok(!roleAtLeast('triage', 'maintain'));
  });
});

describe('plan 006 PR 1: login, sessions and permission', { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let user: { id: number; login: string; type: string };
  let exchanges: Record<string, unknown>[];
  const logLines: string[] = [];

  /** github.com and api.github.com for the login. */
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/login/oauth/access_token')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      exchanges.push(body);
      if (body.code === 'bad') return Response.json({ error: 'bad_verification_code' });
      return Response.json({ access_token: USER_TOKEN, token_type: 'bearer' });
    }
    if (url.endsWith('/user')) {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== `Bearer ${USER_TOKEN}`) return new Response('{}', { status: 401 });
      return Response.json(user);
    }
    return new Response('not found', { status: 404 });
  };

  async function build(o: { login?: GitHubLoginConfig | undefined; owner?: string } = {}) {
    await app?.close();
    const sink = new Writable({
      write(chunk, _e, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    const built = await buildApp({
      config: config(o.owner),
      pool: db.pool,
      githubLogin: 'login' in o ? o.login : login(),
      userAuth: { fetch: fakeFetch, webUrl: 'https://github.test', apiUrl: 'https://api.github.test' },
      logger: { ...(loggerOptions('info') as object), stream: sink } as never,
    });
    app = built.app;
    return app;
  }

  const headers = (extra: Record<string, string> = {}) => ({ host: HOST, ...extra });
  const setCookies = (r: { headers: Record<string, unknown> }) => [r.headers['set-cookie'] ?? []].flat().map(String);
  const cookieValue = (r: { headers: Record<string, unknown> }, name: string) =>
    setCookies(r)
      .find((c) => c.startsWith(`${name}=`))
      ?.split(';')[0]
      ?.slice(name.length + 1);

  /** Starts a login; returns the state, its cookie and the PKCE challenge. */
  async function start(ip = '10.0.0.1') {
    const r = await app.inject({ method: 'GET', url: '/auth/login', headers: headers(), remoteAddress: ip });
    assert.equal(r.statusCode, 302, r.body);
    const to = new URL(String(r.headers.location));
    return { to, state: to.searchParams.get('state') as string, challenge: to.searchParams.get('code_challenge') as string, r };
  }
  async function callback(state: string, cookieState: string | undefined, code = 'good', ip = '10.0.0.1') {
    return app.inject({
      method: 'GET',
      url: `/auth/callback?code=${code}&state=${state}`,
      headers: headers(cookieState ? { cookie: `factory_oauth=${cookieState}` } : {}),
      remoteAddress: ip,
    });
  }
  async function signIn(ip = '10.0.0.1') {
    const s = await start(ip);
    const r = await callback(s.state, s.state, 'good', ip);
    assert.equal(r.statusCode, 302, r.body);
    const session = cookieValue(r, 'factory_session');
    assert.ok(session);
    return { session: session as string, r, start: s };
  }
  const me = (session: string | undefined) =>
    app.inject({ method: 'GET', url: '/api/me', headers: headers(session ? { cookie: `factory_session=${session}` } : {}) });

  before(async () => {
    db = await createTestDb();
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });
  beforeEach(async () => {
    user = { id: OWNER_ID, login: 'octocat', type: 'User' };
    exchanges = [];
    logLines.length = 0;
    await db.pool.query('TRUNCATE sessions, oauth_states, login_failures, operator_identity, operator_permissions CASCADE');
    await build();
  });
  afterEach(async () => {
    await app?.close();
  });

  test('RQ-1: not configured -> /auth/login 503 and every private route 401', async () => {
    await build({ login: undefined });
    assert.equal((await app.inject({ method: 'GET', url: '/auth/login', headers: headers() })).statusCode, 503);
    assert.equal((await me(undefined)).statusCode, 401);
  });

  test('RQ-1: login goes to GitHub with client id, callback, single-use state and a PKCE S256 challenge', async () => {
    const { to, state, challenge, r } = await start();
    assert.equal(to.origin + to.pathname, 'https://github.test/login/oauth/authorize');
    assert.equal(to.searchParams.get('client_id'), 'Iv23liFakeClientId');
    assert.equal(to.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!to.href.includes(SECRET), 'no secret in the URL');
    const c = setCookies(r).find((x) => x.startsWith('factory_oauth='));
    assert.match(c ?? '', /HttpOnly/);
    assert.match(c ?? '', /SameSite=Lax/);
    assert.match(c ?? '', /Max-Age=600/);
    // Only the hash of the state is stored.
    const stored = (await db.pool.query('SELECT state_hash, verifier FROM oauth_states')).rows;
    assert.equal(stored.length, 1);
    assert.ok(!JSON.stringify(stored).includes(state));
    assert.equal(createHash('sha256').update(stored[0].verifier).digest('base64url'), challenge);
  });

  test('RQ-1, RQ-3: the owner gets a Strict HttpOnly session; only its hash is stored; the user token is dropped', async () => {
    const { session, r, start: s } = await signIn();
    assert.equal(r.headers.location, '/');
    const c = setCookies(r).find((x) => x.startsWith('factory_session='));
    assert.match(c ?? '', /HttpOnly/);
    assert.match(c ?? '', /SameSite=Strict/);
    assert.match(c ?? '', /Path=\//);
    assert.doesNotMatch(c ?? '', /Secure/, 'plain http on localhost');
    assert.equal(
      exchanges[0]?.code_verifier && createHash('sha256').update(String(exchanges[0].code_verifier)).digest('base64url'),
      s.challenge,
    );
    assert.equal(exchanges[0]?.client_secret, SECRET);

    const m = await me(session);
    assert.equal(m.statusCode, 200);
    const body = m.json() as { login: string; githubId: number; expiresAt: string };
    assert.equal(body.login, 'octocat');
    assert.equal(body.githubId, OWNER_ID);
    assert.ok(Date.parse(body.expiresAt) > Date.now() + 6 * 24 * 3600 * 1000);
    assert.equal(m.headers['cache-control'], 'no-store');

    const everything = JSON.stringify([
      (await db.pool.query('SELECT * FROM sessions')).rows,
      (await db.pool.query("SELECT * FROM audit_events WHERE action LIKE 'auth.%'")).rows,
      (await db.pool.query('SELECT * FROM operator_identity')).rows,
    ]);
    assert.ok(!everything.includes(session), 'session id never stored');
    assert.ok(!everything.includes(USER_TOKEN), 'user token never stored');
    assert.ok(!logLines.join('').includes(USER_TOKEN), 'user token never logged');
    assert.ok(!logLines.join('').includes(session), 'session never logged');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM oauth_states')).rows[0].n, 0, 'state used once');
    // A new login gets a new session id.
    assert.notEqual((await signIn()).session, session);
  });

  test('RQ-1: state missing, mismatched, reused or expired -> 400, nothing granted, failure recorded', async () => {
    const s = await start();
    assert.equal((await callback(s.state, undefined)).statusCode, 400, 'no cookie');
    const t = await start();
    assert.equal((await callback(t.state, 'x'.repeat(43))).statusCode, 400, 'cookie differs');
    const u = await start();
    assert.equal((await callback(u.state, u.state)).statusCode, 302);
    assert.equal((await callback(u.state, u.state)).statusCode, 400, 'reused');
    const v = await start();
    await db.pool.query("UPDATE oauth_states SET created_at = now() - interval '11 minutes'");
    assert.equal((await callback(v.state, v.state)).statusCode, 400, 'expired');
    const failures = (await db.pool.query('SELECT reason FROM login_failures ORDER BY id')).rows.map((r) => r.reason);
    assert.deepEqual(failures, ['state_invalid', 'state_invalid', 'state_invalid', 'state_invalid']);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 1);
  });

  test('RQ-1, RQ-7: another GitHub account -> 403; GitHub refusing the code -> 502; no session', async () => {
    user = { id: 1, login: 'mallory', type: 'User' };
    let s = await start();
    let r = await callback(s.state, s.state);
    assert.equal(r.statusCode, 403);
    assert.equal(cookieValue(r, 'factory_session'), undefined);
    user = { id: 2, login: 'octocat', type: 'Organization' };
    s = await start();
    assert.equal((await callback(s.state, s.state)).statusCode, 403);
    s = await start();
    r = await callback(s.state, s.state, 'bad');
    assert.equal(r.statusCode, 502);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
    const refused = (await db.pool.query("SELECT details FROM audit_events WHERE action = 'auth.login_refused' ORDER BY id DESC LIMIT 3"))
      .rows;
    assert.deepEqual(refused.map((x) => x.details.reason).sort(), ['exchange_failed', 'not_a_user', 'not_owner']);
  });

  test('D-2: the id is pinned at the first login; the same login with another id is refused', async () => {
    await signIn();
    user = { id: 999, login: 'OctoCat', type: 'User' };
    const s = await start();
    const r = await callback(s.state, s.state);
    assert.equal(r.statusCode, 403);
    assert.equal((await db.pool.query('SELECT reason FROM login_failures ORDER BY id DESC LIMIT 1')).rows[0].reason, 'identity_changed');
    // The owner renamed the account and updated FACTORY_OWNER: same id, new login.
    await build({ owner: 'octo-new' });
    user = { id: OWNER_ID, login: 'octo-new', type: 'User' };
    const n = await signIn();
    assert.equal((await me(n.session)).json().login, 'octo-new');
  });

  test('RQ-4: 5 failed logins in 15 minutes from one address -> 429; another address still works', async () => {
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
      const s = await start('10.0.0.9');
      assert.equal((await callback(s.state, undefined, 'good', '10.0.0.9')).statusCode, 400);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/auth/login', headers: headers(), remoteAddress: '10.0.0.9' })).statusCode, 429);
    assert.equal((await callback('x'.repeat(43), 'x'.repeat(43), 'good', '10.0.0.9')).statusCode, 429);
    await signIn('10.0.0.2');
    await db.pool.query("UPDATE login_failures SET at = now() - interval '16 minutes'");
    assert.equal((await app.inject({ method: 'GET', url: '/auth/login', headers: headers(), remoteAddress: '10.0.0.9' })).statusCode, 302);
  });

  test('RQ-3: logout needs Origin (CSRF) and ends the session; idle, expired and other-owner sessions are 401', async () => {
    const { session } = await signIn();
    const cookie = `factory_session=${session}`;
    assert.equal((await app.inject({ method: 'POST', url: '/auth/logout', headers: headers({ cookie }) })).statusCode, 403, 'no Origin');
    assert.equal(
      (await app.inject({ method: 'POST', url: '/auth/logout', headers: headers({ cookie, origin: 'http://evil.example' }) })).statusCode,
      403,
    );
    const out = await app.inject({ method: 'POST', url: '/auth/logout', headers: headers({ cookie, origin: ORIGIN }) });
    assert.equal(out.statusCode, 204);
    assert.match(setCookies(out).join(), /factory_session=; .*Max-Age=0/);
    assert.equal((await me(session)).statusCode, 401);

    const idle = (await signIn()).session;
    await db.pool.query("UPDATE sessions SET last_seen_at = now() - interval '13 hours'");
    assert.equal((await me(idle)).statusCode, 401);
    const old = (await signIn()).session;
    await db.pool.query("UPDATE sessions SET expires_at = now() - interval '1 second', created_at = now() - interval '8 days'");
    assert.equal((await me(old)).statusCode, 401);
    const fine = (await signIn()).session;
    assert.equal((await me(fine)).statusCode, 200);
    await build({ owner: 'someone-else' });
    assert.equal((await me(fine)).statusCode, 401, 'FACTORY_OWNER changed');
    assert.equal((await me('garbage')).statusCode, 401);
  });

  test('RQ-7: a session never opens the guard: wrong Host, credential in the query and foreign Origin are still refused', async () => {
    const { session } = await signIn();
    const cookie = `factory_session=${session}`;
    assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: { host: 'evil.example', cookie } })).statusCode, 421);
    assert.equal((await app.inject({ method: 'GET', url: '/api/me?token=x', headers: headers({ cookie }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: headers({ cookie, origin: 'null' }) })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: headers({ cookie, origin: ORIGIN }) })).statusCode, 200);
  });

  test('RQ-3: over HTTPS the cookies are Secure with the __Host- prefix', async () => {
    await build({ login: login(true) });
    const s = await start();
    const c = setCookies(s.r).find((x) => x.startsWith('__Host-factory_oauth='));
    assert.match(c ?? '', /; Secure/);
    const r = await app.inject({
      method: 'GET',
      url: `/auth/callback?code=good&state=${s.state}`,
      headers: headers({ cookie: `__Host-factory_oauth=${s.state}` }),
    });
    assert.equal(r.statusCode, 302);
    const sc = setCookies(r).find((x) => x.startsWith('__Host-factory_session='));
    assert.match(sc ?? '', /; Secure/);
    assert.match(sc ?? '', /SameSite=Strict/);
  });

  test('RQ-5: the worker stores the real permission; stale or missing counts as read', async () => {
    const gh = await startFakeGitHub([
      {
        id: 11,
        account: 'acme',
        repos: [
          { id: 1, owner: 'acme', name: 'api', collaborators: { octocat: 'triage' } },
          { id: 2, owner: 'acme', name: 'web', collaborators: { octocat: 'maintain' } },
          { id: 3, owner: 'acme', name: 'ops' },
        ],
      },
    ]);
    try {
      const client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
      await db.pool.query('TRUNCATE repositories, github_installations RESTART IDENTITY CASCADE');
      await discover(db.pool, client);
      for (const n of ['api', 'web', 'ops']) await enableRepository(db.pool, client, `acme/${n}`);
      const ids = Object.fromEntries(
        (await db.pool.query<{ id: string; name: string }>('SELECT id, name FROM repositories')).rows.map((r) => [r.name, Number(r.id)]),
      ) as Record<string, number>;
      assert.equal(await operatorRole(db.pool, ids.api as number), 'read', 'never refreshed');
      const r = await refreshOperatorPermissions(db.pool, client, OWNER);
      assert.equal(r.refreshed, 3);
      assert.equal(await operatorRole(db.pool, ids.api as number), 'triage');
      assert.equal(await operatorRole(db.pool, ids.web as number), 'maintain');
      assert.equal(await operatorRole(db.pool, ids.ops as number), 'none', 'no access');
      // Recent values are not read again.
      const calls = gh.calls.length;
      assert.equal((await refreshOperatorPermissions(db.pool, client, OWNER)).refreshed, 0);
      assert.equal(gh.calls.length, calls);
      // Older than 5 minutes: read only, until refreshed.
      await db.pool.query("UPDATE operator_permissions SET checked_at = now() - interval '6 minutes'");
      assert.equal(await operatorRole(db.pool, ids.web as number), 'read');
      // GitHub failing: the old value ages out (closed).
      // Enough failures for every retry of the client, on each repository.
      for (let i = 0; i < 30; i++) gh.injectFor('GET', '/collaborators/Octocat/permission', { status: 500, body: { message: 'boom' } });
      const failed = await refreshOperatorPermissions(db.pool, client, OWNER);
      assert.ok(failed.failed.length >= 1);
      assert.equal(await operatorRole(db.pool, ids.web as number), 'read');
    } finally {
      await gh.close();
    }
  });
});
