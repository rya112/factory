// Builds the HTTP app. Used by main.ts and by the tests (app.inject, no network).
//
// Route visibility: every route is private (401) unless it sets `config: { public: true }`,
// and every public route must be listed in PUBLIC_ROUTES (a test walks all registered routes).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Config } from '../config/config.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubLoginConfig, GitHubWebhookConfig } from '../github/config.ts';
import { GitHubUserAuth, type UserAuthOptions } from '../github/user-auth.ts';
import { loggerOptions } from '../log/redaction.ts';
import { type AuthOptions, registerAuth, sessionAuthenticator } from './auth/routes.ts';
import { registerGitHubWebhook } from './routes/github-webhook.ts';
import { registerHealth } from './routes/health.ts';
import { inlineScripts, registerSecurityHeaders, scriptHash } from './security/headers.ts';
import { registerRequestGuard, SIGNED_WEBHOOK_PATH } from './security/request-guard.ts';

/** "METHOD url" of every route allowed to set config.public. HEAD mirrors of GET are implied. */
export const PUBLIC_ROUTES = new Set(['GET /healthz', 'GET /*', `POST ${SIGNED_WEBHOOK_PATH}`, 'GET /auth/login', 'GET /auth/callback']);

export interface BuildOptions {
  config: Config;
  pool: Pool;
  /** GitHub webhook secret; undefined = the webhook route is not registered (plan 003, RQ-11). */
  githubWebhook?: GitHubWebhookConfig | undefined;
  /** Login through the GitHub App (plan 006); undefined = nobody can log in, every private route is 401. */
  githubLogin?: GitHubLoginConfig | undefined;
  /** Tests only: fake github.com and API for the login. */
  userAuth?: UserAuthOptions;
  /** Overrides the logger (tests capture log lines through a stream). */
  logger?: FastifyServerOptions['logger'];
}

export interface BuiltApp {
  app: FastifyInstance;
  /** "METHOD url" of every registered route with config.public === true. */
  publicRoutes: () => string[];
}

/** Requests per minute per client address, for every route (spec RNF8: 120/min; routes may set a lower limit). */
export const RATE_LIMIT_PER_MINUTE = 120;

const ASSET = /^\/assets\/[A-Za-z0-9._-]+$/;

export async function buildApp(opts: BuildOptions): Promise<BuiltApp> {
  const { config, pool } = opts;
  const app = Fastify({
    logger: opts.logger ?? loggerOptions(config.logLevel),
    trustProxy: false,
    bodyLimit: 1024 * 1024,
    disableRequestLogging: false,
    return503OnClosing: true,
  });

  const publics: string[] = [];
  app.addHook('onRoute', (route) => {
    if (route.config?.signedWebhook === true && !(route.url === SIGNED_WEBHOOK_PATH && [route.method].flat().every((m) => m === 'POST'))) {
      throw new Error(`signedWebhook is only allowed on POST ${SIGNED_WEBHOOK_PATH} (got ${String(route.method)} ${route.url})`);
    }
    if (route.config?.public === true) {
      for (const m of [route.method].flat()) publics.push(`${m} ${route.url}`);
    }
  });

  // Web interface (built by Vite). Missing build = API only (tests, development).
  const indexPath = join(config.webDist, 'index.html');
  const hasWeb = existsSync(indexPath);
  const indexHtml = hasWeb ? readFileSync(indexPath, 'utf8') : '';
  const hashes = inlineScripts(indexHtml).map(scriptHash);

  const auth: AuthOptions = {
    pool,
    owner: config.owner,
    login: opts.githubLogin,
    userAuth: opts.githubLogin ? new GitHubUserAuth(opts.githubLogin, opts.userAuth) : undefined,
  };
  registerRequestGuard(app, {
    allowedHosts: config.allowedHosts,
    allowedOrigins: config.allowedOrigins,
    authenticate: sessionAuthenticator(auth),
  });
  registerSecurityHeaders(app, hashes);
  // After the guard: refused requests never consume the budget. In-memory store (single instance).
  await app.register(fastifyRateLimit, { global: true, max: RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' });
  registerHealth(app, pool);
  registerAuth(app, auth);
  if (opts.githubWebhook) await registerGitHubWebhook(app, pool, opts.githubWebhook);

  // Unknown API paths are private like everything else (401 before 404).
  app.all('/api/*', async (_req, reply) => reply.code(404).send({ error: 'not_found' }));

  if (hasWeb) {
    await app.register(fastifyStatic, { root: config.webDist, serve: false, dotfiles: 'deny', index: false });
    // SPA: real files under /assets/, everything else gets index.html (client-side routing).
    app.get('/*', { config: { public: true } }, async (req, reply) => {
      const path = req.url.split('?')[0] ?? '/';
      if (ASSET.test(path)) {
        return reply.header('cache-control', 'public, max-age=31536000, immutable').sendFile(path.slice(1));
      }
      return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(indexHtml);
    });
  }

  return { app, publicRoutes: () => [...publics] };
}
