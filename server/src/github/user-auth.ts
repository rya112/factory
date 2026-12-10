// Login of the operator through the GitHub App's user authorization (plan 006, RQ-1, D-1). The
// only GitHub calls of the API process, from a CLOSED list like the client's: exchange the code
// (with the PKCE verifier) for a user token, and read the user with it. The token is used for that
// one read and never stored, logged or returned.

import { GITHUB_API, REQUEST_TIMEOUT_MS } from './client.ts';
import type { GitHubLoginConfig } from './config.ts';

export const GITHUB_WEB = 'https://github.com';

export const USER_AUTH_OPERATIONS = {
  authorize: { method: 'GET', url: `${GITHUB_WEB}/login/oauth/authorize` },
  exchangeCode: { method: 'POST', url: `${GITHUB_WEB}/login/oauth/access_token` },
  getAuthenticatedUser: { method: 'GET', url: `${GITHUB_API}/user` },
} as const;

export interface GitHubUser {
  id: number;
  login: string;
  type: string;
}

export class UserAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserAuthError';
  }
}

export interface UserAuthOptions {
  /** Tests only: where github.com and api.github.com are reached. */
  webUrl?: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}

const CODE = /^[A-Za-z0-9_-]{1,100}$/;

export class GitHubUserAuth {
  readonly #c: GitHubLoginConfig;
  readonly #web: string;
  readonly #api: string;
  readonly #fetch: typeof fetch;

  constructor(config: GitHubLoginConfig, o: UserAuthOptions = {}) {
    this.#c = config;
    this.#web = (o.webUrl ?? GITHUB_WEB).replace(/\/$/, '');
    this.#api = (o.apiUrl ?? GITHUB_API).replace(/\/$/, '');
    this.#fetch = o.fetch ?? globalThis.fetch;
  }

  /** Where the browser goes to authorize (no secret in it: client id, state, PKCE challenge). */
  authorizeUrl(state: string, challenge: string): string {
    const u = new URL(USER_AUTH_OPERATIONS.authorize.url.replace(GITHUB_WEB, this.#web));
    u.searchParams.set('client_id', this.#c.clientId);
    u.searchParams.set('redirect_uri', this.#c.callbackUrl);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('allow_signup', 'false');
    return u.href;
  }

  /** The user behind an authorization code. The user token lives only inside this call. */
  async userFromCode(code: string, verifier: string): Promise<GitHubUser> {
    if (!CODE.test(code)) throw new UserAuthError('invalid authorization code');
    const res = await this.#fetch(USER_AUTH_OPERATIONS.exchangeCode.url.replace(GITHUB_WEB, this.#web), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'factory-github-app' },
      body: JSON.stringify({
        client_id: this.#c.clientId,
        client_secret: this.#c.clientSecret,
        code,
        redirect_uri: this.#c.callbackUrl,
        code_verifier: verifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const exchanged = (await res.json().catch(() => ({}))) as { access_token?: unknown; error?: unknown };
    if (!res.ok || typeof exchanged.access_token !== 'string' || !exchanged.access_token) {
      const e = typeof exchanged.error === 'string' && /^[a-z_]{1,40}$/.test(exchanged.error) ? exchanged.error : `status ${res.status}`;
      throw new UserAuthError(`code exchange refused (${e})`);
    }
    const user = await this.#fetch(USER_AUTH_OPERATIONS.getAuthenticatedUser.url.replace(GITHUB_API, this.#api), {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${exchanged.access_token}`,
        'user-agent': 'factory-github-app',
        'x-github-api-version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!user.ok) throw new UserAuthError(`user read refused (status ${user.status})`);
    const u = (await user.json()) as { id?: unknown; login?: unknown; type?: unknown };
    if (!Number.isSafeInteger(u.id) || (u.id as number) < 1 || typeof u.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(u.login)) {
      throw new UserAuthError('unexpected user from GitHub');
    }
    return { id: u.id as number, login: u.login, type: typeof u.type === 'string' ? u.type : 'User' };
  }
}
