// The only GitHub API client of the Factory (plan 003, RQ-3, D-1). It exposes a CLOSED list of
// operations, each with a fixed method and path; there is no generic request function. Besides
// the token exchange and GraphQL (POSTs that only read), the only writes are comments and
// factory:* labels on issues (plan 004, RQ-1), marked `write` and sent with a token restricted to
// issues: write + metadata: read. Nothing closes, edits or deletes an issue, and nothing touches
// code or branches. GraphQL only sends the fixed read queries of GRAPHQL_QUERIES (no mutation).
// A test walks OPERATIONS and fails on any other write.

import {
  appJwt,
  CONTENTS_READ_PERMISSIONS,
  ISSUES_WRITE_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
  TokenCache,
  type TokenPermissions,
} from './app-auth.ts';
import type { GitHubAppConfig } from './config.ts';
import { MAX_RETRIES, RateLimits, rateLimitWait } from './rate-limit.ts';

export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const USER_AGENT = 'factory-github-app';
export const PER_PAGE = 100;

type Auth = 'app' | 'installation';

/** Labels the Factory may add, remove or create: only its own prefix (plan 004, RQ-1). */
export const FACTORY_LABEL = /^factory:[a-z0-9-]{1,40}$/;
/** GitHub refuses longer comments. */
export const MAX_COMMENT_LENGTH = 65_536;
/** No request waits longer than this for GitHub (rate-limit waits are separate and bounded). */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Safety bound for paginated lists of comments and labels. */
const MAX_LIST_PAGES = 10;

/**
 * The closed list. Path parameters are {name}; every value is validated and URL-encoded.
 * `write: true` = changes something on GitHub; sent with ISSUES_WRITE_PERMISSIONS.
 */
export const OPERATIONS = {
  listInstallations: { method: 'GET', path: '/app/installations', auth: 'app' },
  createInstallationToken: { method: 'POST', path: '/app/installations/{installation_id}/access_tokens', auth: 'app' },
  listInstallationRepos: { method: 'GET', path: '/installation/repositories', auth: 'installation' },
  getRepository: { method: 'GET', path: '/repos/{owner}/{repo}', auth: 'installation' },
  getBranch: { method: 'GET', path: '/repos/{owner}/{repo}/branches/{branch}', auth: 'installation' },
  getBranchRules: { method: 'GET', path: '/repos/{owner}/{repo}/rules/branches/{branch}', auth: 'installation' },
  listIssues: { method: 'GET', path: '/repos/{owner}/{repo}/issues', auth: 'installation' },
  getIssue: { method: 'GET', path: '/repos/{owner}/{repo}/issues/{issue_number}', auth: 'installation' },
  listIssueComments: { method: 'GET', path: '/repos/{owner}/{repo}/issues/{issue_number}/comments', auth: 'installation' },
  listRepoLabels: { method: 'GET', path: '/repos/{owner}/{repo}/labels', auth: 'installation' },
  graphql: { method: 'POST', path: '/graphql', auth: 'installation' },
  createIssueComment: {
    method: 'POST',
    path: '/repos/{owner}/{repo}/issues/{issue_number}/comments',
    auth: 'installation',
    write: true,
  },
  addIssueLabels: { method: 'POST', path: '/repos/{owner}/{repo}/issues/{issue_number}/labels', auth: 'installation', write: true },
  removeIssueLabel: {
    method: 'DELETE',
    path: '/repos/{owner}/{repo}/issues/{issue_number}/labels/{label}',
    auth: 'installation',
    write: true,
  },
  createLabel: { method: 'POST', path: '/repos/{owner}/{repo}/labels', auth: 'installation', write: true },
} as const satisfies Record<string, { method: 'GET' | 'POST' | 'DELETE'; path: string; auth: Auth; write?: true }>;

export type OperationName = keyof typeof OPERATIONS;

export class GitHubError extends Error {
  readonly status: number;
  readonly operation: OperationName;
  /** First validation error code GitHub sent (e.g. already_exists), when any. */
  readonly detail: string | undefined;
  constructor(operation: OperationName, status: number, detail: string, code?: string) {
    super(`GitHub ${operation} failed: HTTP ${status}${detail ? ` (${detail})` : ''}`);
    this.name = 'GitHubError';
    this.status = status;
    this.operation = operation;
    this.detail = code;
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
  /** Size of the repository on GitHub, in KB (history included). */
  size?: number;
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
  /** Conversation locked: the Factory does not write there. */
  locked?: boolean;
  /** Native issue type (Bug/Feature/Task...), when the repository uses them. */
  type?: { name: string } | null;
  reactions?: { total_count: number };
  /** Number of comments. */
  comments?: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface IssueComment {
  id: number;
  body: string | null;
  user: { login: string; type: string } | null;
  author_association: string;
  created_at: string;
  updated_at: string;
}

export interface Label {
  name: string;
  color: string;
  description: string | null;
}

/** State of one issue or PR as seen by the reconciliation; 'gone' = deleted or transferred away. */
export type ItemState = { state: 'open' | 'closed'; updatedAt: string; closedAt: string | null } | 'gone';

export interface OpenItem {
  number: number;
  updatedAt: string;
}

// --- GraphQL: fixed read-only queries (plan 003, RQ-13) -------------------------------------------

const OPEN_PAGE = 'pageInfo { hasNextPage endCursor } nodes { number updatedAt }';

const BLOCKS_PAGE = 'pageInfo { hasNextPage endCursor } nodes { number subIssuesSummary { total completed }';

export const GRAPHQL_QUERIES = {
  openIssues: `query OpenIssues($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { items: issues(states: OPEN, first: 100, after: $after) { ${OPEN_PAGE} } }
}`,
  openPullRequests: `query OpenPullRequests($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { items: pullRequests(states: OPEN, first: 100, after: $after) { ${OPEN_PAGE} } }
}`,
  // Blocking of open issues for the prioritization (plan 004, RQ-18): open native dependencies
  // (issueDependenciesSummary.blockedBy counts the open blockers) and open sub-issues.
  openIssueBlocks: `query OpenIssueBlocks($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { blocks: issues(states: OPEN, first: 100, after: $after) { ${BLOCKS_PAGE} issueDependenciesSummary { blockedBy } } } }
}`,
  // Fallback when the API has no native dependencies: sub-issues only.
  openIssueSubIssues: `query OpenIssueSubIssues($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) { blocks: issues(states: OPEN, first: 100, after: $after) { ${BLOCKS_PAGE} } } }
}`,
} as const;

/** Where the blocking information came from (detected at run time, never presumed). */
export type BlockingSource = 'dependencies_and_sub_issues' | 'sub_issues' | 'none';

export interface IssueBlocks {
  number: number;
  /** Open issues this one is blocked by (native dependencies); 0 when the source lacks them. */
  openBlockers: number;
  /** Open sub-issues: the issue waits for them. */
  openSubIssues: number;
}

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
  extensions?: { code?: string };
}

export type Conditional<T> = { status: 304 } | { status: 200; data: T; etag: string | undefined; hasNext: boolean };

// --- client ----------------------------------------------------------------------------------------

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9_./-]{1,250}$/;
const ISSUE_NUMBER = /^[1-9]\d{0,9}$/;

function validParam(name: string, s: string): boolean {
  switch (name) {
    case 'branch':
      return BRANCH.test(s) && !s.includes('..');
    case 'installation_id':
      return /^\d+$/.test(s);
    case 'issue_number':
      return ISSUE_NUMBER.test(s);
    case 'label':
      return FACTORY_LABEL.test(s);
    default:
      return SEGMENT.test(s) && s !== '.' && s !== '..';
  }
}

function fill(path: string, params: Record<string, string | number>): string {
  return path.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`missing path parameter ${name}`);
    const s = String(v);
    if (!validParam(name, s)) throw new Error(`invalid path parameter ${name}`);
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
  etag?: string;
}

function assertFactoryLabels(labels: readonly string[]): void {
  if (labels.length === 0 || labels.length > 10) throw new Error('between 1 and 10 labels at a time');
  for (const l of labels) if (!FACTORY_LABEL.test(l)) throw new Error('only factory:* labels can be written');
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

  /** One issue (or PR) read fresh, without ETag: used before every state transition (plan 004, RQ-4). */
  async getIssue(installationId: number, owner: string, repo: string, number: number): Promise<Issue> {
    return (await this.#call('getIssue', { installationId, params: { owner, repo, issue_number: number } })).data as Issue;
  }

  /** Comments of an issue, oldest first; `since` (ISO time) keeps only those updated after it. */
  async listIssueComments(installationId: number, owner: string, repo: string, number: number, since?: string): Promise<IssueComment[]> {
    return this.#paginate<IssueComment>(
      'listIssueComments',
      { installationId, params: { owner, repo, issue_number: number }, query: since ? { since } : {} },
      (d) => d as IssueComment[],
      MAX_LIST_PAGES,
    );
  }

  async listRepoLabels(installationId: number, owner: string, repo: string): Promise<Label[]> {
    return this.#paginate<Label>('listRepoLabels', { installationId, params: { owner, repo } }, (d) => d as Label[], MAX_LIST_PAGES);
  }

  /** Publishes a comment. The text must already be the final, sanitized text (plan 004, D-8). */
  async createIssueComment(
    installationId: number,
    owner: string,
    repo: string,
    number: number,
    body: string,
  ): Promise<{ id: number; html_url: string }> {
    if (body.trim() === '' || body.length > MAX_COMMENT_LENGTH) throw new Error('comment must have 1 to 65536 characters');
    const r = await this.#call('createIssueComment', { installationId, params: { owner, repo, issue_number: number }, body: { body } });
    const d = r.data as { id: number; html_url: string };
    return { id: d.id, html_url: d.html_url };
  }

  /** Adds factory:* labels (labels already on the issue stay). */
  async addIssueLabels(installationId: number, owner: string, repo: string, number: number, labels: readonly string[]): Promise<void> {
    assertFactoryLabels(labels);
    await this.#call('addIssueLabels', { installationId, params: { owner, repo, issue_number: number }, body: { labels } });
  }

  /** Removes one factory:* label. False when the issue did not have it (404). */
  async removeIssueLabel(installationId: number, owner: string, repo: string, number: number, label: string): Promise<boolean> {
    try {
      await this.#call('removeIssueLabel', { installationId, params: { owner, repo, issue_number: number, label } });
      return true;
    } catch (e) {
      if (e instanceof GitHubError && e.operation === 'removeIssueLabel' && e.status === 404) return false;
      throw e;
    }
  }

  /** Creates a factory:* label. False when it already exists (422): an existing label is never changed. */
  async createLabel(installationId: number, owner: string, repo: string, label: Label): Promise<boolean> {
    assertFactoryLabels([label.name]);
    if (!/^[0-9a-f]{6}$/.test(label.color)) throw new Error('label color must be 6 hex digits');
    if ((label.description ?? '').length > 100) throw new Error('label description must have at most 100 characters');
    try {
      await this.#call('createLabel', {
        installationId,
        params: { owner, repo },
        body: { name: label.name, color: label.color, description: label.description ?? '' },
      });
      return true;
    } catch (e) {
      // Only the label request itself: a 422 from the token exchange (permission not granted) is an error.
      if (e instanceof GitHubError && e.operation === 'createLabel' && e.status === 422 && e.detail === 'already_exists') return false;
      throw e;
    }
  }

  /**
   * Installation token that can only read contents, for `git` (plan 004, RQ-6). The caller passes
   * it to git through the environment, never in a URL or argument, and does not keep it.
   */
  async contentsReadToken(installationId: number, repo: string): Promise<string> {
    return this.#installationToken(installationId, CONTENTS_READ_PERMISSIONS, repo);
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

  /**
   * Blocking of every open issue. The features are detected at run time: a field the API does not
   * know falls back to the next query, and with none of them the criterion is skipped ('none').
   */
  async openIssueBlocks(installationId: number, owner: string, repo: string): Promise<{ source: BlockingSource; items: IssueBlocks[] }> {
    const attempts = [
      ['dependencies_and_sub_issues', GRAPHQL_QUERIES.openIssueBlocks],
      ['sub_issues', GRAPHQL_QUERIES.openIssueSubIssues],
    ] as const;
    for (const [source, query] of attempts) {
      try {
        return { source, items: await this.#openIssueBlocks(installationId, owner, repo, query) };
      } catch (e) {
        if (!(e instanceof GitHubError && e.detail === 'undefined_field')) throw e;
      }
    }
    return { source: 'none', items: [] };
  }

  async #openIssueBlocks(installationId: number, owner: string, repo: string, query: string): Promise<IssueBlocks[]> {
    type Node = {
      number: number;
      subIssuesSummary: { total: number; completed: number } | null;
      issueDependenciesSummary?: { blockedBy: number } | null;
    };
    const out: IssueBlocks[] = [];
    let after: string | null = null;
    for (let page = 0; page < 100; page++) {
      const data = (await this.#graphql(installationId, query, { owner, name: repo, after })) as {
        repository: { blocks: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } } | null;
      };
      if (!data.repository) throw new GitHubError('graphql', 200, 'repository not found');
      for (const n of data.repository.blocks.nodes) {
        const sub = n.subIssuesSummary;
        out.push({
          number: n.number,
          openBlockers: Math.max(0, n.issueDependenciesSummary?.blockedBy ?? 0),
          openSubIssues: sub ? Math.max(0, sub.total - sub.completed) : 0,
        });
      }
      if (!data.repository.blocks.pageInfo.hasNextPage) break;
      after = data.repository.blocks.pageInfo.endCursor;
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
    // A field this API does not have (a feature not available here): callers may fall back.
    if (errors.some((e) => e.extensions?.code === 'undefinedField'))
      throw new GitHubError('graphql', r.status, 'undefined field', 'undefined_field');
    if (errors.length) throw new GitHubError('graphql', r.status, (errors[0]?.type ?? errors[0]?.message ?? 'error').slice(0, 200));
    return body.data;
  }

  async #paginate<T>(
    op: OperationName,
    o: { installationId?: number; params?: CallOptions['params']; query?: CallOptions['query'] },
    pick: (d: unknown) => T[],
    maxPages = 100,
  ): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const r = await this.#call(op, { ...o, query: { ...o.query, per_page: PER_PAGE, page } });
      const items = pick(r.data);
      out.push(...items);
      if (!hasNext(r.link)) break;
    }
    return out;
  }

  /** `repo` restricts the token to that one repository (write and checkout tokens, plan 004). */
  async #installationToken(installationId: number, permissions: TokenPermissions, repo?: string): Promise<string> {
    const key = this.#tokens.key(installationId, permissions, repo);
    const cached = this.#tokens.get(key, this.#now());
    if (cached) return cached;
    const r = await this.#call('createInstallationToken', {
      params: { installation_id: installationId },
      body: { permissions, ...(repo ? { repositories: [repo] } : {}) },
    });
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

    const write = 'write' in def && def.write;
    const permissions: TokenPermissions = write ? ISSUES_WRITE_PERMISSIONS : READ_ONLY_PERMISSIONS;
    // Write tokens can reach only the repository being written (installation tokens otherwise cover every repository).
    const tokenRepo = write ? String(o.params?.repo ?? '') : undefined;
    if (write && !tokenRepo) throw new Error(`${op} needs a repository`);
    const scope = def.auth === 'app' ? 'app' : `installation:${o.installationId}`;

    for (let attempt = 0; ; attempt++) {
      let auth: string;
      if (def.auth === 'app') {
        auth = `Bearer ${appJwt(this.#app.appId, this.#app.privateKey, this.#now())}`;
      } else {
        if (o.installationId === undefined) throw new Error(`${op} needs an installation`);
        auth = `token ${await this.#installationToken(o.installationId, permissions, tokenRepo)}`;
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
        this.#tokens.delete(this.#tokens.key(o.installationId, permissions, tokenRepo));
      }
      throw new GitHubError(op, res.status, errorDetail(text, wait !== undefined), errorCode(text));
    }
  }
}

function hasNext(link: string | null): boolean {
  return !!link && /<[^>]+>;\s*rel="next"/.test(link);
}

/** First validation error code of GitHub's error body (e.g. already_exists). */
function errorCode(text: string): string | undefined {
  try {
    const c = (JSON.parse(text) as { errors?: { code?: unknown }[] }).errors?.[0]?.code;
    return typeof c === 'string' && /^[a-z_]{1,40}$/.test(c) ? c : undefined;
  } catch {
    return undefined;
  }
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
