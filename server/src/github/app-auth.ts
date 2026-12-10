// GitHub App authentication (plan 003, RQ-2). The App signs a short JWT with its private key and
// exchanges it for an installation token (1 hour). Tokens live only in memory and are requested
// already restricted to the permissions of the job: the sync token is read-only even after the
// App itself gained Issues: write (plan 004, D-7); only the issue write operations use a token
// that can write, and the checkout uses one that can only read contents.

import { type KeyObject, sign } from 'node:crypto';

/** Permissions of the installation tokens used for synchronization (plan 003, D-3). */
export const READ_ONLY_PERMISSIONS = {
  metadata: 'read',
  issues: 'read',
  pull_requests: 'read',
  checks: 'read',
  contents: 'read',
} as const;

/** Tokens of the issue write operations: comments and labels (plan 004, RQ-1, D-7). */
export const ISSUES_WRITE_PERMISSIONS = {
  metadata: 'read',
  issues: 'write',
} as const;

/** Token handed to git for the read-only checkout (plan 004, RQ-6). */
/**
 * Writing a plan (plan 005, RQ-2, D-1): a branch factory/plan-*, the plan file on it and the pull
 * request. Requested only by the plan operations, always restricted to the one repository.
 */
export const PLAN_WRITE_PERMISSIONS = {
  metadata: 'read',
  contents: 'write',
  pull_requests: 'write',
} as const;

export const CONTENTS_READ_PERMISSIONS = {
  metadata: 'read',
  contents: 'read',
} as const;

export type TokenPermissions = Record<string, 'read' | 'write'>;

function base64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

/**
 * JWT for the App itself (RS256). iat is backdated 60 s against clock drift; exp is 9 minutes
 * ahead (GitHub accepts at most 10).
 */
export function appJwt(appId: string, key: KeyObject, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${base64url(signature)}`;
}

export interface InstallationToken {
  token: string;
  expiresAt: number;
}

/** Refresh tokens this long before they expire. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export class TokenCache {
  readonly #tokens = new Map<string, InstallationToken>();

  key(installationId: number, permissions: TokenPermissions, repo?: string): string {
    return `${installationId}:${repo ?? '*'}:${Object.entries(permissions)
      .sort()
      .map(([k, v]) => `${k}=${v}`)
      .join(',')}`;
  }

  get(key: string, nowMs: number = Date.now()): string | undefined {
    const t = this.#tokens.get(key);
    if (!t || t.expiresAt - TOKEN_REFRESH_MARGIN_MS <= nowMs) return undefined;
    return t.token;
  }

  set(key: string, token: InstallationToken): void {
    this.#tokens.set(key, token);
  }

  /** Drop a token GitHub refused (revoked, App uninstalled). */
  delete(key: string): void {
    this.#tokens.delete(key);
  }
}
