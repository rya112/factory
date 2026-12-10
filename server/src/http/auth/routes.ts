// Login, logout and the current operator (spec RF8, RNF1; plan 006, RQ-1 to RQ-4).
//
//   GET  /auth/login     public: a new OAuth state and PKCE verifier, then GitHub's authorize page
//   GET  /auth/callback  public: state checked (cookie = query = stored, single use, 10 minutes),
//                        code exchanged, the GitHub user read and the user token dropped; only
//                        FACTORY_OWNER, with the id pinned at the first login (D-2), gets a session
//   POST /auth/logout    private: ends the session
//   GET  /api/me         private: who is logged in
// Failed logins are recorded; 5 in 15 minutes from one address -> 429 on both public routes.

import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { recordAudit } from '../../agent/audit.ts';
import type { Pool } from '../../db/pool.ts';
import type { GitHubLoginConfig } from '../../github/config.ts';
import { type GitHubUserAuth, UserAuthError } from '../../github/user-auth.ts';
import {
  cookie,
  cookieNames,
  createSession,
  deleteSession,
  newToken,
  type Operator,
  readCookie,
  SESSION_MAX_MS,
  sessionOperator,
  tokenHash,
} from './session.ts';

export const LOGIN_FAILURE_LIMIT = 5;
export const LOGIN_FAILURE_WINDOW_MINUTES = 15;
export const OAUTH_STATE_TTL_SECONDS = 600;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the request guard on private routes (plan 006, RQ-3). */
    operator?: Operator;
  }
}

export interface AuthOptions {
  pool: Pool;
  /** FACTORY_OWNER. */
  owner: string;
  /** Undefined = login not configured: /auth/login answers 503 and nobody gets a session. */
  login: GitHubLoginConfig | undefined;
  userAuth: GitHubUserAuth | undefined;
}

/** For the request guard: the operator of the request's session cookie, if any. */
export function sessionAuthenticator(o: AuthOptions): (req: FastifyRequest) => Promise<boolean> {
  const names = cookieNames(o.login?.secure ?? false);
  return async (req) => {
    if (!o.login) return false;
    const operator = await sessionOperator(o.pool, readCookie(req.headers.cookie, names.session), o.owner);
    if (!operator) return false;
    req.operator = operator;
    return true;
  };
}

type Failure = 'state_invalid' | 'exchange_failed' | 'not_owner' | 'identity_changed' | 'not_a_user';

const FAILURE_STATUS: Record<Failure, number> = {
  state_invalid: 400,
  exchange_failed: 502,
  not_owner: 403,
  identity_changed: 403,
  not_a_user: 403,
};

const FAILURE_TEXT: Record<Failure, string> = {
  state_invalid: 'The login expired or was started elsewhere. Sign in again.',
  exchange_failed: 'GitHub did not complete the login. Try again.',
  not_owner: 'This GitHub account cannot use this Factory.',
  identity_changed: 'This GitHub account cannot use this Factory.',
  not_a_user: 'This GitHub account cannot use this Factory.',
};

function text(reply: FastifyReply, status: number, body: string): FastifyReply {
  return reply.code(status).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(body);
}

async function tooManyFailures(pool: Pool, ip: string): Promise<boolean> {
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM login_failures WHERE ip = $1 AND at > now() - make_interval(mins => $2)`,
    [ip, LOGIN_FAILURE_WINDOW_MINUTES],
  );
  return (r.rows[0]?.n ?? 0) >= LOGIN_FAILURE_LIMIT;
}

/** D-2: pins the account at the first login; the same login with another id is refused. */
async function pinIdentity(pool: Pool, user: { id: number; login: string }): Promise<boolean> {
  const login = user.login.toLowerCase();
  const byLogin = (await pool.query<{ github_id: string }>('SELECT github_id FROM operator_identity WHERE login = $1', [login])).rows[0];
  if (byLogin) return Number(byLogin.github_id) === user.id;
  // A known account under a new login (the owner renamed it and updated FACTORY_OWNER), or a first login.
  await pool.query(
    `INSERT INTO operator_identity (github_id, login) VALUES ($1, $2)
     ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, updated_at = now()`,
    [user.id, login],
  );
  return true;
}

export function registerAuth(app: FastifyInstance, o: AuthOptions): void {
  const { pool } = o;
  const secure = o.login?.secure ?? false;
  const names = cookieNames(secure);

  const fail = async (req: FastifyRequest, reply: FastifyReply, reason: Failure, login?: string) => {
    await pool.query('INSERT INTO login_failures (ip, login, reason) VALUES ($1, $2, $3)', [req.ip, login ?? null, reason]);
    await recordAudit(pool, { actor: 'system', action: 'auth.login_refused', details: { reason, login: login ?? null, ip: req.ip } });
    req.log.warn({ reason }, 'login refused');
    return text(reply, FAILURE_STATUS[reason], FAILURE_TEXT[reason]);
  };

  app.get('/auth/login', { config: { public: true } }, async (req, reply) => {
    if (!o.login || !o.userAuth) return text(reply, 503, 'Login is not configured (see the README: GitHub App client ID and secret).');
    if (await tooManyFailures(pool, req.ip)) return text(reply, 429, 'Too many failed logins. Try again later.');
    const state = newToken();
    const verifier = newToken();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    await pool.query('INSERT INTO oauth_states (state_hash, verifier) VALUES ($1, $2)', [tokenHash(state), verifier]);
    return reply
      .header('cache-control', 'no-store')
      .header('set-cookie', cookie(names.oauth, state, { secure, maxAgeSeconds: OAUTH_STATE_TTL_SECONDS, sameSite: 'Lax' }))
      .redirect(o.userAuth.authorizeUrl(state, challenge), 302);
  });

  app.get('/auth/callback', { config: { public: true } }, async (req, reply) => {
    if (!o.login || !o.userAuth) return text(reply, 503, 'Login is not configured.');
    if (await tooManyFailures(pool, req.ip)) return text(reply, 429, 'Too many failed logins. Try again later.');
    reply.header('set-cookie', cookie(names.oauth, '', { secure, maxAgeSeconds: 0, sameSite: 'Lax' }));
    const q = req.query as Record<string, unknown>;
    const state = typeof q.state === 'string' ? q.state : '';
    const code = typeof q.code === 'string' ? q.code : '';
    const fromCookie = readCookie(req.headers.cookie, names.oauth);
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || fromCookie !== state || !code) return fail(req, reply, 'state_invalid');
    const stored = (
      await pool.query<{ verifier: string }>(
        `DELETE FROM oauth_states WHERE state_hash = $1 AND created_at > now() - make_interval(secs => $2) RETURNING verifier`,
        [tokenHash(state), OAUTH_STATE_TTL_SECONDS],
      )
    ).rows[0];
    if (!stored) return fail(req, reply, 'state_invalid');

    let user: Awaited<ReturnType<GitHubUserAuth['userFromCode']>>;
    try {
      user = await o.userAuth.userFromCode(code, stored.verifier);
    } catch (e) {
      if (!(e instanceof UserAuthError)) req.log.warn({ err: (e as Error).message.slice(0, 200) }, 'GitHub login error');
      return fail(req, reply, 'exchange_failed');
    }
    if (user.type !== 'User') return fail(req, reply, 'not_a_user', user.login);
    if (user.login.toLowerCase() !== o.owner.toLowerCase()) return fail(req, reply, 'not_owner', user.login);
    if (!(await pinIdentity(pool, user))) return fail(req, reply, 'identity_changed', user.login);

    const session = await createSession(pool, user.id);
    await recordAudit(pool, {
      actor: 'operator',
      action: 'auth.login',
      details: { login: user.login.toLowerCase(), githubId: user.id, ip: req.ip },
    });
    return (
      reply
        .header('cache-control', 'no-store')
        // Appended to the cookie that clears the OAuth state (set above).
        .header('set-cookie', cookie(names.session, session.token, { secure, maxAgeSeconds: SESSION_MAX_MS / 1000, sameSite: 'Strict' }))
        .redirect('/', 302)
    );
  });

  app.post('/auth/logout', async (req, reply) => {
    await deleteSession(pool, readCookie(req.headers.cookie, names.session));
    await recordAudit(pool, { actor: 'operator', action: 'auth.logout', details: { login: req.operator?.login ?? null } });
    return reply
      .code(204)
      .header('cache-control', 'no-store')
      .header('set-cookie', cookie(names.session, '', { secure, maxAgeSeconds: 0, sameSite: 'Strict' }))
      .send();
  });

  app.get('/api/me', async (req, reply) => {
    const op = req.operator as Operator;
    return reply
      .header('cache-control', 'no-store')
      .send({ login: op.login, githubId: op.githubId, expiresAt: op.expiresAt.toISOString() });
  });
}
