// GitHub App configuration (spec RNF1, RNF3, RNF8; plan 003, RQ-1, RQ-2). Optional, like the
// Anthropic key: without it the app and the worker start and GitHub sync stays off. A value that
// is present but invalid stops the process. Messages name the variable, never the value.
//
// The private key is read from a file (Docker secret), never from an environment variable, and
// only by the worker.

import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ConfigError } from '../config/config.ts';

export interface GitHubAppConfig {
  appId: string;
  /** Parsed private key; the PEM text is not kept. */
  privateKey: KeyObject;
}

export interface GitHubConfig {
  /** Undefined = GitHub sync disabled. */
  app: GitHubAppConfig | undefined;
  /** Polling interval of each enabled repository, in seconds (RNF8: 120). */
  pollSeconds: number;
  /** Read-only checkouts of the default branches (plan 004, RQ-6). */
  checkout: { dir: string; maxBytes: number };
}

type Env = Record<string, string | undefined>;

export const DEFAULT_POLL_SECONDS = 120;
/** Volume of the worker (compose.yaml). */
export const DEFAULT_CHECKOUT_DIR = '/var/lib/factory/checkouts';
export const DEFAULT_CHECKOUT_MAX_MB = 500;

export function loadGitHubConfig(
  env: Env = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): GitHubConfig {
  const problems: string[] = [];
  const appId = (env.GITHUB_APP_ID ?? '').trim();
  const keyFile = (env.GITHUB_APP_PRIVATE_KEY_FILE ?? '').trim();

  let app: GitHubAppConfig | undefined;
  if (appId || keyFile) {
    if (!/^\d{1,12}$/.test(appId))
      problems.push('GITHUB_APP_ID must be the numeric App ID (set it together with GITHUB_APP_PRIVATE_KEY_FILE)');
    let privateKey: KeyObject | undefined;
    if (!keyFile) {
      problems.push('GITHUB_APP_PRIVATE_KEY_FILE is required when GITHUB_APP_ID is set');
    } else {
      let pem: string | undefined;
      try {
        pem = readFile(keyFile);
      } catch {
        problems.push('GITHUB_APP_PRIVATE_KEY_FILE cannot be read');
      }
      if (pem !== undefined) {
        try {
          privateKey = createPrivateKey(pem);
          if (privateKey.asymmetricKeyType !== 'rsa') {
            problems.push('GITHUB_APP_PRIVATE_KEY_FILE must contain the RSA private key downloaded from the App settings');
          }
        } catch {
          problems.push('GITHUB_APP_PRIVATE_KEY_FILE does not contain a valid PEM private key');
        }
      }
    }
    if (privateKey && problems.length === 0) app = { appId, privateKey };
  }

  let pollSeconds = DEFAULT_POLL_SECONDS;
  const rawPoll = env.GITHUB_POLL_SECONDS;
  if (rawPoll !== undefined && rawPoll.trim() !== '') {
    const n = Number(rawPoll);
    if (!Number.isInteger(n) || n < 30 || n > 3600) problems.push('GITHUB_POLL_SECONDS must be an integer between 30 and 3600');
    else pollSeconds = n;
  }

  const checkoutDir = (env.GITHUB_CHECKOUT_DIR ?? '').trim() || DEFAULT_CHECKOUT_DIR;
  if (!isAbsolute(checkoutDir) && !checkoutDir.startsWith('/')) problems.push('GITHUB_CHECKOUT_DIR must be an absolute path');
  let maxMb = DEFAULT_CHECKOUT_MAX_MB;
  const rawMax = env.GITHUB_CHECKOUT_MAX_MB;
  if (rawMax !== undefined && rawMax.trim() !== '') {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n < 10 || n > 20_000) problems.push('GITHUB_CHECKOUT_MAX_MB must be an integer between 10 and 20000');
    else maxMb = n;
  }

  if (problems.length) throw new ConfigError(problems);
  return { app, pollSeconds, checkout: { dir: checkoutDir, maxBytes: maxMb * 1024 * 1024 } };
}

export interface GitHubWebhookConfig {
  /** Shared secret of the App webhook (HMAC-SHA256 of the raw body). */
  secret: string;
}

/** Shortest accepted webhook secret (GitHub does not enforce one; a short secret is guessable). */
export const MIN_WEBHOOK_SECRET_LENGTH = 20;

/**
 * Webhook configuration, read by the API (plan 003, RQ-11). Separate from the App config on
 * purpose: the API never reads the private key. Unset = the webhook route does not exist.
 */
export function loadGitHubWebhookConfig(env: Env = process.env): GitHubWebhookConfig | undefined {
  const secret = env.GITHUB_WEBHOOK_SECRET ?? '';
  if (secret === '') return undefined;
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH || secret.trim() !== secret) {
    throw new ConfigError([`GITHUB_WEBHOOK_SECRET must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters, without surrounding spaces`]);
  }
  return { secret };
}

export interface GitHubLoginConfig {
  /** Client ID of the GitHub App (Iv...), for the user authorization flow (plan 006, D-1). */
  clientId: string;
  /** Client secret of the App, read from a file (Docker secret), never from the environment. */
  clientSecret: string;
  /** Public address of the interface, one of ALLOWED_ORIGINS (e.g. http://localhost:3000). */
  publicUrl: string;
  /** <publicUrl>/auth/callback: the callback URL registered in the App settings. */
  callbackUrl: string;
  /** HTTPS: cookies get Secure and the __Host- prefix. */
  secure: boolean;
}

/**
 * Login through the GitHub App (plan 006, RQ-1, RQ-6). Read by the API. Unset = nobody can log in
 * and every private route stays 401 (closed); present but invalid = the process does not start.
 */
export function loadGitHubLoginConfig(
  allowedOrigins: readonly string[],
  env: Env = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): GitHubLoginConfig | undefined {
  const clientId = (env.GITHUB_APP_CLIENT_ID ?? '').trim();
  const secretFile = (env.GITHUB_APP_CLIENT_SECRET_FILE ?? '').trim();
  const publicUrl = (env.PUBLIC_URL ?? '').trim().replace(/\/$/, '');
  if (!clientId && !secretFile) return undefined;
  const problems: string[] = [];
  if (!/^Iv[0-9A-Za-z.]{8,40}$/.test(clientId))
    problems.push('GITHUB_APP_CLIENT_ID must be the Client ID of the GitHub App (set it together with GITHUB_APP_CLIENT_SECRET_FILE)');
  let clientSecret = '';
  if (!secretFile) {
    problems.push('GITHUB_APP_CLIENT_SECRET_FILE is required when GITHUB_APP_CLIENT_ID is set');
  } else {
    try {
      clientSecret = readFile(secretFile).trim();
      if (!/^[0-9a-f]{40}$/.test(clientSecret)) problems.push('GITHUB_APP_CLIENT_SECRET_FILE must contain the client secret of the App');
    } catch {
      problems.push('GITHUB_APP_CLIENT_SECRET_FILE cannot be read');
    }
  }
  if (!publicUrl) problems.push('PUBLIC_URL is required for the login (the address of the interface)');
  else if (!allowedOrigins.includes(publicUrl)) problems.push('PUBLIC_URL must be one of ALLOWED_ORIGINS');
  if (problems.length) throw new ConfigError(problems);
  return { clientId, clientSecret, publicUrl, callbackUrl: `${publicUrl}/auth/callback`, secure: publicUrl.startsWith('https://') };
}
