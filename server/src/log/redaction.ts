// Logger options shared by the app and the worker (spec RNF1, RNF3): JSON lines, secrets
// redacted, URLs logged without query strings.

import type { FastifyServerOptions } from 'fastify';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.token',
  '*.secret',
  '*.password',
  '*.apiKey',
  '*.api_key',
  '*.sessionSecret',
  '*.databaseUrl',
  '*.env',
];

/** Path only: query strings may carry credentials and are never logged. */
export function pathOnly(url: string | undefined): string {
  if (!url) return '';
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

export function loggerOptions(level: string): FastifyServerOptions['logger'] {
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    serializers: {
      req(req: { method: string; url: string; headers: { host?: string; origin?: string } }) {
        return { method: req.method, url: pathOnly(req.url), host: req.headers.host, origin: req.headers.origin };
      },
    },
  };
}
