// Request guard (spec RNF1; plan 001, section 6.1). One onRequest hook, checks in a fixed
// order; the first failing check ends the request before any route handler runs:
//   1. Host not in the allowlist            -> 421 (DNS rebinding)
//   2. credential-like query parameter       -> 400 (credentials never travel in URLs)
//   3. Origin present and not allowed        -> 403 (includes "null")
//      Origin absent on a state-changing method -> 403 (CSRF)
//   4. route not explicitly public           -> 401 (closed by default)
//
// The server only serves its own origin: it never emits Access-Control-Allow-Origin, so an
// unknown origin is never reflected.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { pathOnly } from '../../log/redaction.ts';

export interface GuardOptions {
  allowedHosts: string[];
  allowedOrigins: string[];
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Route reachable without authentication. Must be listed in PUBLIC_ROUTES. */
    public?: boolean;
  }
}

/** Query parameter names treated as credentials (lower-case). OAuth `code`/`state` are not here on purpose. */
export const CREDENTIAL_QUERY_PARAMS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'session',
  'sessionid',
  'session_id',
  'api_key',
  'apikey',
  'key',
  'password',
  'passwd',
  'secret',
  'auth',
  'authorization',
  'jwt',
]);

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type RefusalReason = 'host_not_allowed' | 'credential_in_query' | 'origin_not_allowed' | 'origin_missing' | 'unauthenticated';

const STATUS: Record<RefusalReason, number> = {
  host_not_allowed: 421,
  credential_in_query: 400,
  origin_not_allowed: 403,
  origin_missing: 403,
  unauthenticated: 401,
};

function queryKeys(url: string): string[] {
  const i = url.indexOf('?');
  if (i === -1) return [];
  return [...new URLSearchParams(url.slice(i + 1)).keys()].map((k) => k.toLowerCase());
}

export function check(req: FastifyRequest, opts: GuardOptions): RefusalReason | undefined {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!opts.allowedHosts.includes(host)) return 'host_not_allowed';

  if (queryKeys(req.url).some((k) => CREDENTIAL_QUERY_PARAMS.has(k))) return 'credential_in_query';

  const origin = req.headers.origin;
  if (origin !== undefined && !opts.allowedOrigins.includes(origin)) return 'origin_not_allowed';
  if (origin === undefined && STATE_CHANGING.has(req.method)) return 'origin_missing';

  if (req.routeOptions.config?.public !== true) return 'unauthenticated';
  return undefined;
}

async function refuse(req: FastifyRequest, reply: FastifyReply, reason: RefusalReason): Promise<void> {
  req.log.warn({ reason, method: req.method, url: pathOnly(req.url) }, 'request refused');
  await reply.code(STATUS[reason]).header('cache-control', 'no-store').send({ error: reason });
}

export function registerRequestGuard(app: FastifyInstance, opts: GuardOptions): void {
  app.addHook('onRequest', async (req, reply) => {
    const reason = check(req, opts);
    if (reason) await refuse(req, reply, reason);
  });
}
