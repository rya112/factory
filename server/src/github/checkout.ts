// Read-only local checkout of the default branch of an enabled repository (plan 004, RQ-6, D-2):
// the triage agent reads code there with Read/Grep/Glob, confined to the directory.
//
// Safety rules:
// - shallow (--depth 1), default branch only, no tags, no submodules, no LFS;
// - the token can only read contents, and reaches git through GIT_CONFIG_* environment variables
//   (an http.extraheader), never in the URL, in arguments or in a file; nothing is persisted;
// - system and global git configuration are ignored; hooks are disabled (core.hooksPath=/dev/null);
// - symlinks are checked out as plain files (core.symlinks=false): a link to /run/factory-secrets
//   or /etc must not let the agent read outside the repository;
// - only https is allowed as transport;
// - repositories larger than the limit are not cloned (the triage runs without code);
// - one process at a time per repository (plan 005, RQ-16, #19): a Postgres advisory lock is held
//   while the agent reads, so the worker and the command line never refresh a checkout under each
//   other; the in-process lock still orders the jobs of one process.

import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { mask } from '../agent/masking.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from './client.ts';
import type { RepositoryRow } from './repos.ts';

export interface GitRunOptions {
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
}

/** Runs git with the given arguments; resolves with stdout. Replaceable in tests. */
export type GitRunner = (args: string[], o: GitRunOptions) => Promise<string>;

const execFileAsync = promisify(execFile);

export const runGit: GitRunner = async (args, o) => {
  const r = await execFileAsync('git', args, {
    ...(o.cwd ? { cwd: o.cwd } : {}),
    env: o.env,
    timeout: o.timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return r.stdout;
};

export interface CheckoutOptions {
  /** Absolute directory holding one checkout per repository (a volume of the worker). */
  root: string;
  /** Largest repository accepted, in bytes (GitHub size before cloning, disk size after). */
  maxBytes: number;
  git?: GitRunner;
  /** Tests only: where the repository is fetched from, and permission to use file:// URLs. */
  remoteUrl?: (owner: string, name: string) => string;
  allowFileProtocol?: boolean;
  timeoutMs?: number;
  /** Database of the Factory: with it, a checkout is also locked across processes (#19). */
  pool?: Pool;
  /** Longest wait for another process to release the repository (default CHECKOUT_LOCK_TIMEOUT_MS). */
  lockTimeoutMs?: number;
}

/** Above the longest run (the gateway stops one at 20 minutes) plus the git operations. */
export const CHECKOUT_LOCK_TIMEOUT_MS = 30 * 60 * 1000;
const LOCK_POLL_MS = 1000;

/** Another process held the repository's checkout longer than the timeout. */
export class CheckoutBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckoutBusyError';
  }
}

/**
 * Session advisory lock per repository on one connection, held while `fn` runs. A single-bigint key
 * (hash of a fixed prefix and the repository id), apart from the issue and plan locks.
 */
async function withProcessLock<T>(o: CheckoutOptions, repo: Pick<RepositoryRow, 'id'>, fn: () => Promise<T>): Promise<T> {
  if (!o.pool) return fn();
  const c = await o.pool.connect();
  const key = `factory:checkout:${repo.id}`;
  try {
    const deadline = Date.now() + (o.lockTimeoutMs ?? CHECKOUT_LOCK_TIMEOUT_MS);
    for (;;) {
      const r = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [key]);
      if (r.rows[0]?.ok) break;
      if (Date.now() >= deadline) throw new CheckoutBusyError('the checkout of this repository is in use by another process');
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    try {
      return await fn();
    } finally {
      await c.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => {});
    }
  } finally {
    c.release();
  }
}

export type CheckoutResult =
  | { status: 'ok'; dir: string; commit: string; branch: string }
  | { status: 'skipped'; reason: 'too_large'; sizeBytes: number };

export class CheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckoutError';
  }
}

export const DEFAULT_GIT_TIMEOUT_MS = 5 * 60 * 1000;

const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,249}$/;

function validBranch(b: string): boolean {
  return BRANCH.test(b) && !b.includes('..') && !b.endsWith('.lock') && !b.endsWith('/') && !b.includes('//');
}

/** Environment for git: nothing inherited except what is needed to run the binary. */
export function gitEnv(token: string, remote: string, allowFileProtocol = false): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  const config: [string, string][] = [
    ['core.hooksPath', '/dev/null'],
    ['core.symlinks', 'false'],
    ['core.fsmonitor', 'false'],
    ['core.autocrlf', 'false'],
    ['credential.helper', ''],
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    ['submodule.recurse', 'false'],
    ['fetch.recurseSubmodules', 'false'],
    ['transfer.fsckObjects', 'true'],
    ['advice.detachedHead', 'false'],
    ['http.followRedirects', 'false'],
    // No background gc/maintenance: no git process may outlive the sync (or touch files the agent reads).
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
    ['fetch.writeCommitGraph', 'false'],
    ['init.templateDir', ''],
  ];
  if (allowFileProtocol) config.push(['protocol.file.allow', 'always']);
  const url = new URL(remote);
  if (url.protocol === 'https:') {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    config.push([`http.${url.origin}/.extraheader`, `AUTHORIZATION: basic ${basic}`]);
  }
  config.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return {
    ...env,
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
}

/** Error text without the token, its base64 form, or anything that looks like a credential. */
function sanitize(err: unknown, token: string): string {
  const e = err as { stderr?: string; message?: string; killed?: boolean };
  if (e.killed) return 'git timed out';
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const text = (e.stderr || e.message || 'git failed').split(token).join('[redacted]').split(basic).join('[redacted]');
  // Keep only git's own lines (fatal/error/warning), never the command line.
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(fatal|error|warning):/.test(l));
  return mask(lines.join(' ') || 'git failed').slice(0, 300);
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    // A file can vanish between the listing and the stat; it no longer takes space.
    total += await lstat(join(entry.parentPath, entry.name)).then(
      (st) => st.size,
      () => 0,
    );
  }
  return total;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

// One git operation per repository at a time (the worker runs jobs concurrently).
const locks = new Map<string, Promise<unknown>>();

export function checkoutDir(root: string, repo: Pick<RepositoryRow, 'id'>): string {
  return join(root, `repo-${repo.id}`);
}

function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(dir) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  locks.set(dir, run);
  return run.finally(() => {
    if (locks.get(dir) === run) locks.delete(dir);
  });
}

export async function syncCheckout(client: GitHubClient, repo: RepositoryRow, o: CheckoutOptions): Promise<CheckoutResult> {
  if (!isAbsolute(o.root)) throw new CheckoutError('checkout root must be an absolute path');
  const dir = checkoutDir(o.root, repo);
  return withLock(dir, () => withProcessLock(o, repo, () => doSync(client, repo, o, dir)));
}

/**
 * Syncs the checkout and runs `fn` while still holding the repository lock (plan 004, #11): no
 * other sync can reset or clean the directory while the agent reads it.
 */
export async function withCheckout<T>(
  client: GitHubClient,
  repo: RepositoryRow,
  o: CheckoutOptions,
  fn: (checkout: CheckoutResult) => Promise<T>,
): Promise<T> {
  if (!isAbsolute(o.root)) throw new CheckoutError('checkout root must be an absolute path');
  const dir = checkoutDir(o.root, repo);
  return withLock(dir, () => withProcessLock(o, repo, async () => fn(await doSync(client, repo, o, dir))));
}

/** Clones younger than this may belong to another process still cloning (the command line, #19). */
export const CLEANUP_MIN_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * Removes leftovers of clones interrupted by a restart (`repo-<id>.tmp-*`), only when older than
 * CLEANUP_MIN_AGE_MS. Called at worker start.
 */
export async function cleanupCheckouts(root: string, now = Date.now()): Promise<string[]> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const name of entries) {
    if (/^repo-\d+\.tmp-/.test(name)) {
      const age = await stat(join(root, name)).then(
        (s) => now - s.mtimeMs,
        () => 0,
      );
      if (age < CLEANUP_MIN_AGE_MS) continue;
      await rm(join(root, name), { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}

async function doSync(client: GitHubClient, repo: RepositoryRow, o: CheckoutOptions, dir: string): Promise<CheckoutResult> {
  const git = o.git ?? runGit;
  const timeoutMs = o.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  const info = await client.getRepository(repo.installation_id, repo.owner, repo.name);
  const branch = info.default_branch;
  if (!validBranch(branch)) throw new CheckoutError('the default branch name is not supported for checkout');
  const remoteSize = (info.size ?? 0) * 1024;
  if (remoteSize > o.maxBytes) {
    await rm(dir, { recursive: true, force: true });
    return { status: 'skipped', reason: 'too_large', sizeBytes: remoteSize };
  }

  const remote = o.remoteUrl ? o.remoteUrl(repo.owner, repo.name) : `https://github.com/${repo.owner}/${repo.name}.git`;
  const token = await client.contentsReadToken(repo.installation_id, repo.name);
  const env = gitEnv(token, remote, o.allowFileProtocol);
  const g = async (args: string[], cwd?: string) => {
    try {
      return await git(args, { env, timeoutMs, ...(cwd ? { cwd } : {}) });
    } catch (err) {
      throw new CheckoutError(`${args[0]} failed: ${sanitize(err, token)}`);
    }
  };

  await mkdir(o.root, { recursive: true });
  if (await exists(join(dir, '.git'))) {
    await g(['remote', 'set-url', 'origin', remote], dir);
    await g(['fetch', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--prune', 'origin', `refs/heads/${branch}`], dir);
    await g(['reset', '--hard', '--quiet', 'FETCH_HEAD'], dir);
    await g(['clean', '-ffdx', '--quiet'], dir);
  } else {
    const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
    await rm(dir, { recursive: true, force: true });
    try {
      await g([
        'clone',
        '--depth',
        '1',
        '--single-branch',
        '--branch',
        branch,
        '--no-tags',
        '--no-recurse-submodules',
        '--quiet',
        '--',
        remote,
        tmp,
      ]);
      await rename(tmp, dir);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  const size = await dirSize(dir);
  if (size > o.maxBytes) {
    await rm(dir, { recursive: true, force: true });
    return { status: 'skipped', reason: 'too_large', sizeBytes: size };
  }
  const commit = (await g(['rev-parse', 'HEAD'], dir)).trim();
  return { status: 'ok', dir, commit, branch };
}
