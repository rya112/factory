// The only GitHub API client of the Factory (plan 003, RQ-3, D-1). It exposes a CLOSED list of
// operations, each with a fixed method and path; there is no generic request function. In this
// stage every operation is a read, except the token exchange and GraphQL, which GitHub requires
// as POSTs. GraphQL only sends the fixed read queries of GRAPHQL_QUERIES (no mutation). A test
// walks OPERATIONS and fails on any other write.

import { appJwt, READ_ONLY_PERMISSIONS, TokenCache, type TokenPermissions } from './app-auth.ts';
import type { GitHubAppConfig } from './config.ts';
import { MAX_RETRIES, RateLimits, rateLimitWait } from './rate-limit.ts';

export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const USER_AGENT = 'factory-github-app';
export const PER_PAGE = 100;

type Auth = 'app' | 'installation';

/** The closed list. Path parameters are {name}; every value is validated and URL-encoded. */
export const OPERATIONS = {
  listInstallations: { method: 'GET', path: '/app/installations', auth: 'app' },
  createInstallationToken: { method: 'POST', path: '/app/installations/{installation_id}/access_tokens', auth: 'app' },
  listInstallationRepos: { method: 'GET', path: '/installation/repositories', auth: 'installation' },
  getRepository: { method: 'GET', path: '/repos/{owner}/{repo}', auth: 'installation' },
  getBranch: { method: 'GET', path: '/repos/{owner}/{repo}/branches/{branch}', auth: 'installation' },
  getBranchRules: { method: 'GET', path: '/repos/{owner}/{repo}/rules/branches/{branch}', auth: 'installation' },
  listIssues: { method: 'GET', path: '/repos/{owner}/{repo}/issues', auth: 'installation' },
  graphql: { method: 'POST', path: '/graphql', auth: 'installation' },
} as const satisfies Record<string, { method: 'GET' | 'POST'; path: string; auth: Auth }>;

export type OperationName = keyof typeof OPERATIONS;

export class GitHubError extends Error {
  readonly status: number;
  readonly operation: OperationName;
  constructor(operation: OperationName, status: number, detail: string) {
    super(`GitHub ${operation} failed: HTTP ${status}${detail ? ` (${detail})` : ''}`);
    this.name = 'GitHubError';
    this.status = status;
    this.operation = operation;
  }
}

// --- response shapes (only the fields the Factory uses) -----------------------------------------

export interface Installation {
  id: number;
  account: { login: string; type: string } | null;
  suspended_at: string | null;
}

export interface Repository {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  private: boolean;
  default_branch: string;
  archived: boolean;
}

export interface Branch {
  name: string;
  protected: boolean;
}

export interface BranchRule {
  type: string;
}

export interface Issue {
  id: number;
  node_id: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  body: string | null;
  labels: ({ name?: string } | string)[];
  user: { login: string; type: string } | null;
  author_association: string;
  pull_request?: unknown;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

/** State of one issue or PR as seen by the reconciliation; 'gone' = deleted or transferred away. */
export type ItemState = { state: 'open' | 'closed'; updatedAt: string; closedAt: string | null } | 'gone';

export interface OpenItem {
  number: number;
  updatedAt: string;
}

// --- GraphQL: fixed read-only queries (plan 003, RQ-13) -------------------------------------------

const OPEN_PAGE = 'pageInfo { hasNextPage endCursor } nodes { number updatedAt }';

export const GRAPHQL_QUERIES = {
  openIssues: `query OpenIssues($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { items: issues(states: OPEN, first: 100, after: $after) { ${OPEN_PAGE} } }
}`,
  openPullRequests: `query OpenPullRequests($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { items: pullRequests(states: OPEN, first: 100, after: $after) { ${OPEN_PAGE} } }
}`,
} as const;

/** Most items checked in one itemStates query. */
export const ITEM_STATES_BATCH = 50;

/**
 * Query for the state of specific issues/PRs by number. Built only from validated integers; the
 * aliases are n<number>. Read-only like the fixed queries.
 */
export function itemStatesQuery(numbers: number[]): string {
  if (numbers.length === 0 || numbers.length > ITEM_STATES_BATCH) throw new Error('itemStatesQuery: 1 to 50 numbers');
  const fields = numbers.map((n) => {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('itemStatesQuery: invalid issue number');
    return `n${n}: issueOrPullRequest(number: ${n}) { ... on Issue { state updatedAt closedAt repository { databaseId } } ... on PullRequest { state updatedAt closedAt repository { databaseId } } }`;
  });
  return `query ItemStates($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    ${fields.join('\n    ')}
  }
}`;
}

interface GraphQLError {
  type?: string;
  path?: (string | number)[];
  message?: string;
}

export type Conditional<T> = { status: 304 } | { status: 200; data: T; etag: string | undefined; hasNext: boolean };

// --- client ----------------------------------------------------------------------------------------

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9_./-]{1,250}$/;

function fill(path: string, params: Record<string, string | number>): string {
  return path.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`missing path parameter ${name}`);
    const s = String(v);
    const ok =
      name === 'branch'
        ? BRANCH.test(s) && !s.includes('..')
        : name === 'installation_id'
          ? /^\d+$/.test(s)
          : SEGMENT.test(s) && s !== '.' && s !== '..';
    if (!ok) throw new Error(`invalid path parameter ${name}`);
    return encodeURIComponent(s).replace(/%2F/g, '/');
  });
}

export interface ClientOptions {
  app: GitHubAppConfig;
  /** Tests only (fake API). */
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface CallOptions {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  installationId?: number;
  permissions?: TokenPermissions;
  etag?: string;
}

export class GitHubClient {
  readonly rateLimits = new RateLimits();
  readonly #app: GitHubAppConfig;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #tokens = new TokenCache();

  constructor(o: ClientOptions) {
    this.#app = o.app;
    this.#base = (o.baseUrl ?? GITHUB_API).replace(/\/$/, '');
    this.#fetch = o.fetch ?? globalThis.fetch;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#now = o.now ?? Date.now;
  }

  // --- operations (the public surface) ---

  async listInstallations(): Promise<Installation[]> {
    return this.#paginate<Installation>('listInstallations', {}, (d) => d as Installation[]);
  }

  async listInstallationRepos(installationId: number): Promise<Repository[]> {
    return this.#paginate<Repository>(
      'listInstallationRepos',
      { installationId },
      (d) => (d as { repositories: Repository[] }).repositories,
    );
  }

  async getRepository(installationId: number, owner: string, repo: string): Promise<Repository> {
    return (await this.#call('getRepository', { installationId, params: { owner, repo } })).data as Repository;
  }

  async getBranch(installationId: number, owner: string, repo: string, branch: string): Promise<Branch> {
    return (await this.#call('getBranch', { installationId, params: { owner, repo, branch } })).data as Branch;
  }

  async getBranchRules(installationId: number, owner: string, repo: string, branch: string): Promise<BranchRule[]> {
    return (await this.#call('getBranchRules', { installationId, params: { owner, repo, branch }, query: { per_page: PER_PAGE } }))
      .data as BranchRule[];
  }

  /** One page of issues and PRs, most recently updated first. Page 1 accepts an ETag (304 = unchanged, no quota). */
  async listIssues(installationId: number, owner: string, repo: string, page: number, etag?: string): Promise<Conditional<Issue[]>> {
    const r = await this.#call('listIssues', {
      installationId,
      params: { owner, repo },
      query: { state: 'all', sort: 'updated', direction: 'desc', per_page: PER_PAGE, page },
      ...(etag ? { etag } : {}),
    });
    if (r.status === 304) return { status: 304 };
    return { status: 200, data: r.data as Issue[], etag: r.etag, hasNext: hasNext(r.link) };
  }

  /** Numbers and updatedAt of every open issue or PR (GraphQL, 100 per page). */
  async listOpenItems(installationId: number, owner: string, repo: string, kind: 'issues' | 'pullRequests'): Promise<OpenItem[]> {
    const query = kind === 'issues' ? GRAPHQL_QUERIES.openIssues : GRAPHQL_QUERIES.openPullRequests;
    const out: OpenItem[] = [];
    let after: string | null = null;
    for (let page = 0; page < 100; page++) {
      const data = (await this.#graphql(installationId, query, { owner, name: repo, after })) as {
        repository: { items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: OpenItem[] } } | null;
      };
      if (!data.repository) throw new GitHubError('graphql', 200, 'repository not found');
      out.push(...data.repository.items.nodes);
      if (!data.repository.items.pageInfo.hasNextPage) break;
      after = data.repository.items.pageInfo.endCursor;
    }
    return out;
  }

  /** Current state of specific issues/PRs. A number that no longer resolves in this repository is 'gone'. */
  async itemStates(installationId: number, owner: string, repo: string, numbers: number[]): Promise<Map<number, ItemState>> {
    const out = new Map<number, ItemState>();
    for (let i = 0; i < numbers.length; i += ITEM_STATES_BATCH) {
      const batch = numbers.slice(i, i + ITEM_STATES_BATCH);
      type Node = { state: string; updatedAt: string; closedAt: string | null; repository: { databaseId: number } } | null;
      const data = (await this.#graphql(installationId, itemStatesQuery(batch), { owner, name: repo }, (e) => {
        // Deleted or transferred items answer NOT_FOUND on their own alias; anything else is an error.
        return e.type === 'NOT_FOUND' && e.path?.length === 2 && e.path[0] === 'repository';
      })) as { repository: ({ databaseId: number } & Record<string, Node | number>) | null };
      const r = data.repository;
      if (!r) throw new GitHubError('graphql', 200, 'repository not found');
      for (const n of batch) {
        const node = r[`n${n}`] as Node | undefined;
        if (!node || node.repository.databaseId !== r.databaseId) out.set(n, 'gone');
        else out.set(n, { state: node.state === 'OPEN' ? 'open' : 'closed', updatedAt: node.updatedAt, closedAt: node.closedAt });
      }
    }
    return out;
  }

  // --- internals ---

  async #graphql(
    installationId: number,
    query: string,
    variables: Record<string, unknown>,
    tolerated: (e: GraphQLError) => boolean = () => false,
  ): Promise<unknown> {
    if (!/^query /.test(query)) throw new Error('only GraphQL queries are allowed');
    const r = await this.#call('graphql', { installationId, body: { query, variables } });
    const body = r.data as { data?: unknown; errors?: GraphQLError[] };
    const errors = (body.errors ?? []).filter((e) => !tolerated(e));
    if (errors.length) throw new GitHubError('graphql', r.status, (errors[0]?.type ?? errors[0]?.message ?? 'error').slice(0, 200));
    return body.data;
  }

  async #paginate<T>(op: OperationName, o: { installationId?: number }, pick: (d: unknown) => T[]): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const r = await this.#call(op, { ...o, query: { per_page: PER_PAGE, page } });
      const items = pick(r.data);
      out.push(...items);
      if (!hasNext(r.link)) break;
    }
    return out;
  }

  async #installationToken(installationId: number, permissions: TokenPermissions): Promise<string> {
    const key = this.#tokens.key(installationId, permissions);
    const cached = this.#tokens.get(key, this.#now());
    if (cached) return cached;
    const r = await this.#call('createInstallationToken', { params: { installation_id: installationId }, body: { permissions } });
    const data = r.data as { token: string; expires_at: string };
    this.#tokens.set(key, { token: data.token, expiresAt: Date.parse(data.expires_at) });
    return data.token;
  }

  async #call(
    op: OperationName,
    o: CallOptions,
  ): Promise<{ status: number; data: unknown; etag: string | undefined; link: string | null }> {
    const def = OPERATIONS[op];
    const url = new URL(this.#base + fill(def.path, o.params ?? {}));
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const permissions = o.permissions ?? READ_ONLY_PERMISSIONS;
    const scope = def.auth === 'app' ? 'app' : `installation:${o.installationId}`;

    for (let attempt = 0; ; attempt++) {
      let auth: string;
      if (def.auth === 'app') {
        auth = `Bearer ${appJwt(this.#app.appId, this.#app.privateKey, this.#now())}`;
      } else {
        if (o.installationId === undefined) throw new Error(`${op} needs an installation`);
        auth = `token ${await this.#installationToken(o.installationId, permissions)}`;
      }
      const headers: Record<string, string> = {
        accept: 'application/vnd.github+json',
        authorization: auth,
        'user-agent': USER_AGENT,
        'x-github-api-version': API_VERSION,
      };
      if (o.etag) headers['if-none-match'] = o.etag;
      if (o.body !== undefined) headers['content-type'] = 'application/json';

      const res = await this.#fetch(url, {
        method: def.method,
        headers,
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
        redirect: 'error',
      });
      // REST and GraphQL have separate quotas; GitHub names the one used in x-ratelimit-resource.
      const resource = res.headers.get('x-ratelimit-resource');
      this.rateLimits.record(resource && resource !== 'core' ? `${scope}:${resource}` : scope, res.headers, this.#now());

      if (res.status === 304) return { status: 304, data: undefined, etag: o.etag, link: null };
      const text = await res.text();
      if (res.ok) {
        return {
          status: res.status,
          data: text ? JSON.parse(text) : undefined,
          etag: res.headers.get('etag') ?? undefined,
          link: res.headers.get('link'),
        };
      }

      const wait = rateLimitWait(res.status, res.headers, text, attempt, this.#now());
      if (wait !== undefined && attempt < MAX_RETRIES) {
        await this.#sleep(wait);
        continue;
      }
      if (res.status === 401 && def.auth === 'installation' && o.installationId !== undefined) {
        this.#tokens.delete(this.#tokens.key(o.installationId, permissions));
      }
      throw new GitHubError(op, res.status, errorDetail(text, wait !== undefined));
    }
  }
}

function hasNext(link: string | null): boolean {
  return !!link && /<[^>]+>;\s*rel="next"/.test(link);
}

/** Short reason from GitHub's error body; never echoes headers or tokens. */
function errorDetail(text: string, rateLimited: boolean): string {
  if (rateLimited) return 'rate limited, retries exhausted';
  try {
    const m = (JSON.parse(text) as { message?: unknown }).message;
    return typeof m === 'string' ? m.slice(0, 200) : '';
  } catch {
    return '';
  }
}
