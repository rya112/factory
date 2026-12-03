import { fileURLToPath } from 'node:url';

// Configuration comes only from environment variables (spec RNF3). Anything missing or invalid
// stops the process before it opens a port or a connection (fail-closed, RNF1). Error messages
// name the variable and the rule, never the value: values may be secrets.

export interface Config {
  env: 'production' | 'development' | 'test';
  port: number;
  host: string;
  databaseUrl: string;
  /** GitHub login of the single operator allowed into the interface (spec RF8, decision 23). */
  owner: string;
  /** Exact Host header values accepted (hostname or hostname:port), lower-case. */
  allowedHosts: string[];
  /** Exact origins accepted for CORS and CSRF, e.g. http://localhost:8080. */
  allowedOrigins: string[];
  sessionSecret: string;
  /** Directory with the built web interface (web/dist). */
  webDist: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;

const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/;
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function validOrigin(o: string): boolean {
  if (o === 'null' || o.includes('*')) return false;
  try {
    const u = new URL(o);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === o;
  } catch {
    return false;
  }
}

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const nodeEnv = env.NODE_ENV ?? 'production';
  if (nodeEnv !== 'production' && nodeEnv !== 'development' && nodeEnv !== 'test') {
    problems.push('NODE_ENV must be production, development or test');
  }

  const port = Number(env.PORT ?? '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT must be an integer between 1 and 65535');

  const databaseUrl = env.DATABASE_URL ?? '';
  if (!databaseUrl) {
    problems.push('DATABASE_URL is required');
  } else {
    try {
      const u = new URL(databaseUrl);
      if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') problems.push('DATABASE_URL must be a postgres:// URL');
      if (u.pathname.length <= 1) problems.push('DATABASE_URL must name a database');
    } catch {
      problems.push('DATABASE_URL is not a valid URL');
    }
  }

  const owner = (env.FACTORY_OWNER ?? '').trim();
  if (!owner) problems.push('FACTORY_OWNER is required (GitHub login of the operator)');
  else if (!GITHUB_LOGIN.test(owner)) problems.push('FACTORY_OWNER is not a valid GitHub login');

  const allowedHosts = list(env.ALLOWED_HOSTS).map((h) => h.toLowerCase());
  if (allowedHosts.length === 0) problems.push('ALLOWED_HOSTS is required (comma-separated, e.g. localhost:8080)');
  else if (!allowedHosts.every((h) => HOST.test(h))) problems.push('ALLOWED_HOSTS has an invalid entry (wildcards are not allowed)');

  const allowedOrigins = list(env.ALLOWED_ORIGINS);
  if (allowedOrigins.length === 0) problems.push('ALLOWED_ORIGINS is required (comma-separated, e.g. http://localhost:8080)');
  else if (!allowedOrigins.every(validOrigin))
    problems.push('ALLOWED_ORIGINS has an invalid entry ("*", "null" and paths are not allowed)');

  const sessionSecret = env.SESSION_SECRET ?? '';
  if (Buffer.byteLength(sessionSecret, 'utf8') < 32) problems.push('SESSION_SECRET must be at least 32 bytes');

  const logLevel = (env.LOG_LEVEL ?? 'info') as Config['logLevel'];
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  if (problems.length) throw new ConfigError(problems);

  return {
    env: nodeEnv as Config['env'],
    port,
    host: env.HOST ?? '0.0.0.0',
    databaseUrl,
    owner,
    allowedHosts,
    allowedOrigins,
    sessionSecret,
    webDist: env.WEB_DIST ?? fileURLToPath(new URL('../../../web/dist/', import.meta.url)),
    logLevel,
  };
}
