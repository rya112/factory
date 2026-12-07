// Local fake of the subset of the GitHub API the Factory uses (plan 003, section 6). It verifies
// the App JWT with the public key, issues installation tokens, answers conditional requests with
// 304 (without spending quota), paginates with Link headers, and can inject failures (429, 403).
// Any endpoint outside the closed list answers 404. GraphQL understands only the fixed queries of
// the client (open issues, open PRs, item states), with its own quota like the real API.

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
  pull_request?: boolean;
  /** PR merged (GraphQL state MERGED). */
  merged?: boolean;
  updated_at: string;
  created_at?: string;
  closed_at?: string | null;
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
  issues?: FakeIssue[];
}

export interface FakeInstallation {
  id: number;
  account: string;
  suspended?: boolean;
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
}

export interface FakeGitHub {
  url: string;
  appId: string;
  privateKey: KeyObject;
  installations: FakeInstallation[];
  calls: RecordedCall[];
  /** Permissions requested for each installation token. */
  tokenRequests: { installationId: number; permissions: unknown }[];
  quota: { limit: number; remaining: number };
  graphqlQuota: { limit: number; remaining: number };
  /** Next responses to force, in order (consumed one per request). */
  inject(...responses: Injected[]): void;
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
  };
}

export async function startFakeGitHub(installations: FakeInstallation[] = []): Promise<FakeGitHub> {
  const { privateKey, publicKey } = testKeys();
  const appId = '424242';
  const tokens = new Map<string, number>(); // token -> installation id
  const injected: Injected[] = [];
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
    const record = (status: number) => calls.push({ method: req.method ?? '', path, query, authorization: auth, ifNoneMatch, status });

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
      if (!installations.some((i) => i.id === id && !i.suspended)) return send(404, { message: 'Not Found' });
      tokenRequests.push({ installationId: id, permissions: bodyText ? JSON.parse(bodyText).permissions : undefined });
      const token = `ghs_${String(++tokenSeq).padStart(36, '0')}`;
      tokens.set(token, id);
      return send(201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }

    // --- installation endpoints ---
    const tm = /^token (\S+)$/.exec(auth ?? '');
    const instId = tm ? tokens.get(tm[1] as string) : undefined;
    const inst = installations.find((i) => i.id === instId);
    if (!inst) return send(401, { message: 'Bad credentials' });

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
