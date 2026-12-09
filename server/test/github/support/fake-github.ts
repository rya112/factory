// Local fake of the subset of the GitHub API the Factory uses (plan 003, section 6). It verifies
// the App JWT with the public key, issues installation tokens, answers conditional requests with
// 304 (without spending quota), paginates with Link headers, and can inject failures (429, 403).
// Any endpoint outside the closed list answers 404. GraphQL understands only the fixed queries of
// the client (open issues, open PRs, item states, issue blocking), with its own quota like the real API.
// Issue writes (comments, labels) need a token with issues: write, and the installation must have
// granted that permission (plan 004, RQ-1).

import { createHash, generateKeyPairSync, type KeyObject, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeIssue {
  number: number;
  title: string;
  state?: 'open' | 'closed';
  body?: string | null;
  labels?: string[];
  user?: { login: string; type: string };
  author_association?: string;
  locked?: boolean;
  pull_request?: boolean;
  /** Open issues blocking this one (native dependencies, GraphQL issueDependenciesSummary.blockedBy). */
  openBlockers?: number;
  /** Sub-issues (GraphQL subIssuesSummary). */
  subIssues?: { total: number; completed: number };
  /** PR merged (GraphQL state MERGED). */
  merged?: boolean;
  updated_at: string;
  created_at?: string;
  closed_at?: string | null;
  type?: string;
  reactions?: number;
  comments?: FakeComment[];
}

export interface FakeComment {
  id?: number;
  body: string;
  user?: { login: string; type: string };
  author_association?: string;
  created_at?: string;
}

export interface FakeLabel {
  name: string;
  color?: string;
  description?: string | null;
}

export interface FakeRepo {
  id: number;
  owner: string;
  name: string;
  private?: boolean;
  archived?: boolean;
  default_branch?: string;
  /** Rule types on the default branch, e.g. ['pull_request']. */
  rules?: string[];
  /** Rulesets unavailable (private repository on the Free plan): the rules endpoint answers 403. */
  rulesUnavailable?: boolean;
  /** Classic protection flag of the default branch. */
  protectedBranch?: boolean;
  /** Size in KB, as reported by GET /repos. */
  size?: number;
  issues?: FakeIssue[];
  labels?: FakeLabel[];
  /** GraphQL fields this API knows (default: both): simulates an API without the feature. */
  blockingFields?: { dependencies: boolean; subIssues: boolean };
}

export interface FakeInstallation {
  id: number;
  account: string;
  suspended?: boolean;
  /** false = the owner did not accept Issues: write (token requests asking for it fail with 422). */
  issuesWrite?: boolean;
  repos: FakeRepo[];
}

export interface Injected {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface RecordedCall {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
  ifNoneMatch: string | undefined;
  status: number;
  body: unknown;
}

export interface FakeGitHub {
  url: string;
  appId: string;
  privateKey: KeyObject;
  installations: FakeInstallation[];
  calls: RecordedCall[];
  /** Permissions requested for each installation token. */
  tokenRequests: { installationId: number; permissions: unknown; repositories?: string[] }[];
  quota: { limit: number; remaining: number };
  graphqlQuota: { limit: number; remaining: number };
  /** Next responses to force, in order (consumed one per request). */
  inject(...responses: Injected[]): void;
  /** Forces one response on the first request matching method and path suffix. */
  injectFor(method: string, pathSuffix: string, response: Injected): void;
  repo(owner: string, name: string): FakeRepo;
  close(): Promise<void>;
}

const PER_PAGE_MAX = 100;

let keys: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
/** One RSA key pair per process (generation is slow). */
export function testKeys() {
  keys ??= generateKeyPairSync('rsa', { modulusLength: 2048 });
  return keys;
}

function verifyJwt(auth: string | undefined, appId: string, publicKey: KeyObject): boolean {
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? '');
  if (!m) return false;
  const [, h, p, s] = m as unknown as [string, string, string, string];
  if (!verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))) return false;
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss: string; exp: number; iat: number };
  const now = Math.floor(Date.now() / 1000);
  return payload.iss === appId && payload.exp > now && payload.exp - payload.iat <= 600;
}

function issueJson(repo: FakeRepo, i: FakeIssue) {
  return {
    id: repo.id * 100_000 + i.number,
    node_id: `I_${repo.id}_${i.number}`,
    number: i.number,
    title: i.title,
    state: i.state ?? 'open',
    body: i.body ?? null,
    labels: (i.labels ?? []).map((name) => ({ name })),
    type: i.type ? { name: i.type } : null,
    reactions: { total_count: i.reactions ?? 0 },
    locked: i.locked ?? false,
    comments: (i.comments ?? []).length,
    user: i.user ?? { login: 'alice', type: 'User' },
    author_association: i.author_association ?? 'MEMBER',
    ...(i.pull_request ? { pull_request: { url: 'x' } } : {}),
    created_at: i.created_at ?? i.updated_at,
    updated_at: i.updated_at,
    closed_at: i.closed_at ?? null,
  };
}

function repoJson(r: FakeRepo) {
  return {
    id: r.id,
    name: r.name,
    full_name: `${r.owner}/${r.name}`,
    owner: { login: r.owner },
    private: r.private ?? true,
    default_branch: r.default_branch ?? 'main',
    archived: r.archived ?? false,
    size: r.size ?? 100,
  };
}

function commentJson(c: FakeComment) {
  const at = c.created_at ?? '2026-12-01T00:00:00Z';
  return {
    id: c.id,
    body: c.body,
    user: c.user ?? { login: 'alice', type: 'User' },
    author_association: c.author_association ?? 'MEMBER',
    created_at: at,
    updated_at: at,
    html_url: `https://github.com/x/y/issues/1#issuecomment-${c.id}`,
  };
}

const labelJson = (l: FakeLabel) => ({ name: l.name, color: l.color ?? 'ededed', description: l.description ?? null });

export async function startFakeGitHub(installations: FakeInstallation[] = []): Promise<FakeGitHub> {
  const { privateKey, publicKey } = testKeys();
  const appId = '424242';
  const tokens = new Map<string, { installationId: number; permissions: Record<string, string>; repositories?: string[] }>();
  let commentSeq = 1000;
  const injected: Injected[] = [];
  const targeted: { method: string; pathSuffix: string; response: Injected }[] = [];
  const calls: RecordedCall[] = [];
  const tokenRequests: FakeGitHub['tokenRequests'] = [];
  const quota = { limit: 5000, remaining: 5000 };
  const graphqlQuota = { limit: 5000, remaining: 5000 };
  let tokenSeq = 0;
  let base = '';

  const findRepo = (owner: string, name: string) => {
    for (const inst of installations) {
      const r = inst.repos.find((x) => x.owner === owner && x.name === name);
      if (r) return { inst, r };
    }
    return undefined;
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    const auth = req.headers.authorization;
    const ifNoneMatch = req.headers['if-none-match'] as string | undefined;
    let parsedBody: unknown;
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : undefined;
    } catch {
      parsedBody = bodyText;
    }
    const record = (status: number) =>
      calls.push({ method: req.method ?? '', path, query, authorization: auth, ifNoneMatch, status, body: parsedBody });

    const isGraphql = path === '/graphql';
    const send = (status: number, body: unknown, headers: Record<string, string> = {}, spendQuota = true) => {
      const q = isGraphql ? graphqlQuota : quota;
      if (spendQuota && status !== 304) q.remaining = Math.max(0, q.remaining - 1);
      record(status);
      res.writeHead(status, {
        'content-type': 'application/json',
        'x-ratelimit-limit': String(q.limit),
        'x-ratelimit-remaining': String(q.remaining),
        'x-ratelimit-resource': isGraphql ? 'graphql' : 'core',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
        ...headers,
      });
      res.end(status === 304 || body === undefined ? undefined : JSON.stringify(body));
    };

    const t = targeted.findIndex((x) => x.method === req.method && path.endsWith(x.pathSuffix));
    if (t >= 0) {
      const [hit] = targeted.splice(t, 1);
      if (hit) return send(hit.response.status, hit.response.body ?? { message: 'injected' }, hit.response.headers ?? {});
    }
    const forced = injected.shift();
    if (forced) return send(forced.status, forced.body ?? { message: 'injected' }, forced.headers ?? {});

    const page = Math.max(1, Number(query.page ?? 1));
    const perPage = Math.min(PER_PAGE_MAX, Number(query.per_page ?? 30));
    const paginate = <T>(items: T[]) => {
      const slice = items.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (page * perPage < items.length) {
        const next = new URL(url.toString().replace('http://fake', base));
        next.searchParams.set('page', String(page + 1));
        headers.link = `<${next}>; rel="next"`;
      }
      return { slice, headers };
    };

    // --- App (JWT) endpoints ---
    if (path === '/app/installations' && req.method === 'GET') {
      if (!verifyJwt(auth, appId, publicKey)) return send(401, { message: 'bad JWT' });
      const { slice, headers } = paginate(
        installations.map((i) => ({
          id: i.id,
          account: { login: i.account, type: 'User' },
          suspended_at: i.suspended ? '2026-01-01T00:00:00Z' : null,
        })),
      );
      return send(200, slice, headers);
    }
    const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (tokenMatch && req.method === 'POST') {
      if (!verifyJwt(auth, appId, publicKey)) return send(401, { message: 'bad JWT' });
      const id = Number(tokenMatch[1]);
      const target = installations.find((i) => i.id === id && !i.suspended);
      if (!target) return send(404, { message: 'Not Found' });
      const reqBody = bodyText ? JSON.parse(bodyText) : {};
      const permissions = reqBody.permissions ?? {};
      const repositories: string[] | undefined = reqBody.repositories;
      tokenRequests.push({ installationId: id, permissions, ...(repositories ? { repositories } : {}) });
      if (permissions.issues === 'write' && target.issuesWrite === false) {
        return send(422, { message: 'The permissions requested are not granted to this installation.' });
      }
      const token = `ghs_${String(++tokenSeq).padStart(36, '0')}`;
      tokens.set(token, { installationId: id, permissions, ...(repositories ? { repositories } : {}) });
      return send(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }

    // --- installation endpoints ---
    const tm = /^token (\S+)$/.exec(auth ?? '');
    const tokenInfo = tm ? tokens.get(tm[1] as string) : undefined;
    const inst = installations.find((i) => i.id === tokenInfo?.installationId);
    if (!inst || !tokenInfo) return send(401, { message: 'Bad credentials' });
    const canWriteIssues = tokenInfo.permissions.issues === 'write';

    if (path === '/installation/repositories' && req.method === 'GET') {
      const { slice, headers } = paginate(inst.repos.map(repoJson));
      return send(200, { total_count: inst.repos.length, repositories: slice }, headers);
    }

    if (isGraphql && req.method === 'POST') {
      const { query: q, variables: v } = JSON.parse(bodyText) as { query: string; variables: Record<string, unknown> };
      if (!/^query /.test(q)) return send(200, { errors: [{ type: 'FORBIDDEN', message: 'fake: only queries' }] });
      const found = findRepo(String(v.owner), String(v.name));
      if (!found || found.inst.id !== inst.id) {
        return send(200, { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'] }] });
      }
      const r = found.r;
      const issues = r.issues ?? [];
      if (/items: (issues|pullRequests)\(states: OPEN/.test(q)) {
        const wantPrs = q.includes('items: pullRequests');
        const open = issues
          .filter((i) => (i.state ?? 'open') === 'open' && !!i.pull_request === wantPrs)
          .sort((a, b) => a.number - b.number);
        const start = v.after ? Number(v.after) : 0;
        const slice = open.slice(start, start + 100);
        const end = start + slice.length;
        return send(200, {
          data: {
            repository: {
              items: {
                pageInfo: { hasNextPage: end < open.length, endCursor: String(end) },
                nodes: slice.map((i) => ({ number: i.number, updatedAt: i.updated_at })),
              },
            },
          },
        });
      }
      if (/blocks: issues\(states: OPEN/.test(q)) {
        const fields = r.blockingFields ?? { dependencies: true, subIssues: true };
        const missing =
          (q.includes('issueDependenciesSummary') && !fields.dependencies) || (q.includes('subIssuesSummary') && !fields.subIssues);
        if (missing) {
          return send(200, { errors: [{ message: "Field doesn't exist on type 'Issue'", extensions: { code: 'undefinedField' } }] });
        }
        const open = issues.filter((i) => (i.state ?? 'open') === 'open' && !i.pull_request).sort((a, b) => a.number - b.number);
        const start = v.after ? Number(v.after) : 0;
        const slice = open.slice(start, start + 100);
        const end = start + slice.length;
        return send(200, {
          data: {
            repository: {
              blocks: {
                pageInfo: { hasNextPage: end < open.length, endCursor: String(end) },
                nodes: slice.map((i) => ({
                  number: i.number,
                  subIssuesSummary: i.subIssues ?? { total: 0, completed: 0 },
                  ...(q.includes('issueDependenciesSummary') ? { issueDependenciesSummary: { blockedBy: i.openBlockers ?? 0 } } : {}),
                })),
              },
            },
          },
        });
      }
      if (q.startsWith('query ItemStates')) {
        const repository: Record<string, unknown> = { databaseId: r.id };
        const errors: unknown[] = [];
        for (const m of q.matchAll(/n(\d+): issueOrPullRequest\(number: (\d+)\)/g)) {
          const i = issues.find((x) => x.number === Number(m[2]));
          if (!i) {
            repository[`n${m[1]}`] = null;
            errors.push({ type: 'NOT_FOUND', path: ['repository', `n${m[1]}`], message: 'not found' });
            continue;
          }
          const state = (i.state ?? 'open') === 'open' ? 'OPEN' : i.merged ? 'MERGED' : 'CLOSED';
          repository[`n${m[1]}`] = { state, updatedAt: i.updated_at, closedAt: i.closed_at ?? null, repository: { databaseId: r.id } };
        }
        return send(200, { data: { repository }, ...(errors.length ? { errors } : {}) });
      }
      return send(200, { errors: [{ type: 'UNKNOWN', message: 'fake: query outside the fixed list' }] });
    }

    const rm = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
    // A token restricted to some repositories does not see the others (GitHub answers 404).
    if (rm && tokenInfo.repositories && !tokenInfo.repositories.includes(decodeURIComponent(rm[2] as string))) {
      return send(404, { message: 'Not Found' });
    }
    if (rm && req.method !== 'GET') {
      const found = findRepo(decodeURIComponent(rm[1] as string), decodeURIComponent(rm[2] as string));
      if (!found || found.inst.id !== inst.id) return send(404, { message: 'Not Found' });
      if (!canWriteIssues) return send(403, { message: 'Resource not accessible by integration' });
      const r = found.r;
      const rest = rm[3] ?? '';
      const body = (parsedBody ?? {}) as Record<string, unknown>;
      const touch = (i: FakeIssue) => {
        i.updated_at = new Date().toISOString();
      };
      if (rest === '/labels' && req.method === 'POST') {
        r.labels ??= [];
        const name = String(body.name);
        if (r.labels.some((l) => l.name.toLowerCase() === name.toLowerCase()))
          return send(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        const label = { name, color: String(body.color), description: (body.description as string) ?? null };
        r.labels.push(label);
        return send(201, labelJson(label));
      }
      const im = /^\/issues\/(\d+)(\/.*)$/.exec(rest);
      const issue = im ? (r.issues ?? []).find((i) => i.number === Number(im[1])) : undefined;
      if (!im || !issue) return send(404, { message: 'Not Found' });
      const sub = im[2] as string;
      if (sub === '/comments' && req.method === 'POST') {
        const c: FakeComment = {
          id: ++commentSeq,
          body: String(body.body),
          user: { login: 'factory-test[bot]', type: 'Bot' },
          created_at: new Date().toISOString(),
        };
        issue.comments = [...(issue.comments ?? []), c];
        touch(issue);
        return send(201, commentJson(c));
      }
      if (sub === '/labels' && req.method === 'POST') {
        const names = body.labels as string[];
        r.labels ??= [];
        for (const n of names) {
          if (!r.labels.some((l) => l.name.toLowerCase() === n.toLowerCase())) r.labels.push({ name: n });
          if (!(issue.labels ?? []).includes(n)) issue.labels = [...(issue.labels ?? []), n];
        }
        touch(issue);
        return send(
          200,
          (issue.labels ?? []).map((name) => labelJson({ name })),
        );
      }
      const lm = /^\/labels\/([^/]+)$/.exec(sub);
      if (lm && req.method === 'DELETE') {
        const name = decodeURIComponent(lm[1] as string);
        if (!(issue.labels ?? []).includes(name)) return send(404, { message: 'Label does not exist' });
        issue.labels = (issue.labels ?? []).filter((l) => l !== name);
        touch(issue);
        return send(
          200,
          issue.labels.map((n) => labelJson({ name: n })),
        );
      }
      return send(404, { message: 'Not Found (fake GitHub: endpoint outside the closed list)' });
    }
    if (rm && req.method === 'GET') {
      const found = findRepo(decodeURIComponent(rm[1] as string), decodeURIComponent(rm[2] as string));
      if (!found || found.inst.id !== inst.id) return send(404, { message: 'Not Found' });
      const r = found.r;
      const rest = rm[3] ?? '';
      const branch = r.default_branch ?? 'main';
      if (rest === '') return send(200, repoJson(r));
      if (rest === `/branches/${branch}`) return send(200, { name: branch, protected: r.protectedBranch ?? false });
      if (rest === `/rules/branches/${branch}` && r.rulesUnavailable)
        return send(403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' });
      if (rest === `/rules/branches/${branch}`)
        return send(
          200,
          (r.rules ?? []).map((type) => ({ type, ruleset_id: 1 })),
        );
      if (rest === '/labels') {
        const { slice, headers } = paginate((r.labels ?? []).map(labelJson));
        return send(200, slice, headers);
      }
      const im = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
      if (im) {
        const issue = (r.issues ?? []).find((i) => i.number === Number(im[1]));
        if (!issue) return send(404, { message: 'Not Found' });
        if (!im[2]) return send(200, issueJson(r, issue));
        const since = query.since ? Date.parse(query.since) : 0;
        const list = (issue.comments ?? []).filter((c) => Date.parse(c.created_at ?? '2026-12-01T00:00:00Z') >= since).map(commentJson);
        const { slice, headers } = paginate(list);
        return send(200, slice, headers);
      }
      if (rest === '/issues') {
        const sorted = [...(r.issues ?? [])].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
        const { slice, headers } = paginate(sorted.map((i) => issueJson(r, i)));
        const etag = `"${createHash('sha256').update(JSON.stringify(slice)).digest('hex').slice(0, 32)}"`;
        if (ifNoneMatch && ifNoneMatch === etag) return send(304, undefined, { etag }, false);
        return send(200, slice, { ...headers, etag });
      }
    }
    return send(404, { message: 'Not Found (fake GitHub: endpoint outside the closed list)' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: base,
    appId,
    privateKey,
    installations,
    calls,
    tokenRequests,
    quota,
    graphqlQuota,
    inject: (...r) => injected.push(...r),
    injectFor: (method, pathSuffix, response) => targeted.push({ method, pathSuffix, response }),
    repo(owner, name) {
      const f = findRepo(owner, name);
      if (!f) throw new Error(`fake: no repo ${owner}/${name}`);
      return f.r;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
