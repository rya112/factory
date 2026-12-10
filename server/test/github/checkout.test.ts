// Plan 004, RQ-6: read-only checkout with real git against a local repository (no network), and
// the GitHub API fake for the size and the token.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CONTENTS_READ_PERMISSIONS } from '../../src/github/app-auth.ts';
import {
  CheckoutBusyError,
  CheckoutError,
  CLEANUP_MIN_AGE_MS,
  checkoutDir,
  cleanupCheckouts,
  type GitRunner,
  gitEnv,
  runGit,
  syncCheckout,
  withCheckout,
} from '../../src/github/checkout.ts';
import { GitHubClient } from '../../src/github/client.ts';
import type { RepositoryRow } from '../../src/github/repos.ts';
import { createTestDb, skipWithoutDb, type TestDb } from '../support/test-db.ts';
import { type FakeGitHub, startFakeGitHub } from './support/fake-github.ts';

const tmp = mkdtempSync(join(tmpdir(), 'factory-checkout-test-'));
const origin = join(tmp, 'origin.git');
const work = join(tmp, 'work');
const root = join(tmp, 'checkouts');

/** Plain git for building the fixture (normal configuration, author set). */
function git(args: string[], cwd = work): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function commitFile(path: string, content: string): string {
  writeFileSync(join(work, path), content);
  git(['add', path]);
  git(['commit', '-q', '-m', `update ${path}`]);
  git(['push', '-q', 'origin', 'main']);
  return git(['rev-parse', 'HEAD']).trim();
}

const repo = { id: 7, installation_id: 11, owner: 'acme', name: 'api' } as RepositoryRow;
let gh: FakeGitHub;
let client: GitHubClient;
const MB = 1024 * 1024;
const local = { root, maxBytes: 50 * MB, remoteUrl: () => pathToFileURL(origin).href, allowFileProtocol: true };

describe('plan 004 RQ-6: read-only checkout', () => {
  before(async () => {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    mkdirSync(work);
    git(['init', '-q', '-b', 'main']);
    git(['remote', 'add', 'origin', origin]);
    writeFileSync(join(work, 'README.md'), 'hello\n');
    git(['add', 'README.md']);
    // A symlink pointing outside the repository, committed without touching the file system.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, input: '/etc/passwd', encoding: 'utf8' }).trim();
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},escape`]);
    git(['commit', '-q', '-m', 'init']);
    git(['push', '-q', 'origin', 'main']);
    gh = await startFakeGitHub([{ id: 11, account: 'acme', repos: [{ id: 1, owner: 'acme', name: 'api', size: 10 }] }]);
    client = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url, sleep: async () => {} });
  });
  after(async () => {
    await gh?.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    gh.repo('acme', 'api').size = 10;
    gh.repo('acme', 'api').default_branch = 'main';
  });

  test('clones the default branch, shallow, and updates it on the next sync', async () => {
    const r1 = await syncCheckout(client, repo, local);
    assert.equal(r1.status, 'ok');
    assert.ok(r1.status === 'ok');
    assert.equal(r1.dir, checkoutDir(root, repo));
    assert.equal(readFileSync(join(r1.dir, 'README.md'), 'utf8'), 'hello\n');
    assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: r1.dir, encoding: 'utf8' }).trim(), 'true');

    const head = commitFile('src.txt', 'v2\n');
    const r2 = await syncCheckout(client, repo, local);
    assert.ok(r2.status === 'ok');
    assert.equal(r2.commit, head);
    assert.equal(readFileSync(join(r2.dir, 'src.txt'), 'utf8'), 'v2\n');
  });

  test('a symlink in the repository is checked out as a plain file (no escape from the directory)', async () => {
    const r = await syncCheckout(client, repo, local);
    assert.ok(r.status === 'ok');
    const st = lstatSync(join(r.dir, 'escape'));
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(readFileSync(join(r.dir, 'escape'), 'utf8'), '/etc/passwd');
  });

  test('hooks never run, even if someone planted them in the checkout', async () => {
    const r = await syncCheckout(client, repo, local);
    assert.ok(r.status === 'ok');
    const marker = join(tmp, 'hook-ran');
    const hook = `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\n`;
    // No template: the clone has no hooks directory at all (init.templateDir is empty).
    assert.equal(existsSync(join(r.dir, '.git', 'hooks')), false);
    mkdirSync(join(r.dir, '.git', 'hooks'));
    for (const name of ['reference-transaction', 'post-checkout', 'post-merge', 'post-index-change']) {
      writeFileSync(join(r.dir, '.git', 'hooks', name), hook, { mode: 0o755 });
    }
    commitFile('again.txt', 'x\n');
    assert.equal((await syncCheckout(client, repo, local)).status, 'ok');
    assert.equal(existsSync(marker), false, 'a hook ran during the sync');
    // Control: the same hooks do run under a normal git configuration.
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: r.dir });
    assert.equal(existsSync(marker), true, 'control: the planted hook should run without the Factory settings');
    rmSync(marker);
  });

  test('the token reaches git only through the environment, never in arguments or the URL', async () => {
    const seen: { args: string[]; env: Record<string, string> }[] = [];
    const recording: GitRunner = async (args, o) => {
      seen.push({ args, env: o.env });
      return runGit(args, o);
    };
    gh.tokenRequests.length = 0;
    const fresh = new GitHubClient({ app: { appId: gh.appId, privateKey: gh.privateKey }, baseUrl: gh.url });
    await syncCheckout(fresh, repo, { ...local, git: recording });
    assert.deepEqual(gh.tokenRequests.at(-1)?.permissions, CONTENTS_READ_PERMISSIONS);
    assert.ok(seen.length > 0);
    for (const s of seen) {
      assert.ok(!s.args.some((a) => /ghs_/.test(a)), 'token in arguments');
      assert.ok(!Object.values(s.env).some((v) => /ghs_/.test(v)), 'raw token in the environment');
    }

    // With the real https remote, the token goes in an extraheader for github.com only.
    const env = gitEnv('ghs_abc', 'https://github.com/acme/api.git');
    const i = Object.entries(env)
      .find(([, v]) => v === 'http.https://github.com/.extraheader')?.[0]
      .replace('KEY', 'VALUE');
    assert.ok(i);
    assert.equal(env[i], `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_abc').toString('base64')}`);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    const config = Object.fromEntries(
      Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, n) => [env[`GIT_CONFIG_KEY_${n}`], env[`GIT_CONFIG_VALUE_${n}`]]),
    );
    assert.equal(config['core.hooksPath'], '/dev/null');
    assert.equal(config['core.symlinks'], 'false');
    assert.equal(config['protocol.allow'], 'never');
    assert.equal(config['protocol.file.allow'], undefined);
    assert.equal(config['gc.auto'], '0', 'no background gc after fetch');
    assert.equal(config['maintenance.auto'], 'false');
    assert.equal(env.ANTHROPIC_API_KEY, undefined, 'the worker environment is not inherited');

    // Nothing of the credential is persisted in the checkout.
    const persisted = readFileSync(join(checkoutDir(root, repo), '.git', 'config'), 'utf8');
    assert.doesNotMatch(persisted, /extraheader|AUTHORIZATION|ghs_/i);
  });

  test('git errors never carry the token', async () => {
    // https to a closed local port: git fails after receiving the header configuration.
    const r = syncCheckout(client, repo, {
      root,
      maxBytes: 50 * MB,
      remoteUrl: () => 'https://127.0.0.1:9/acme/api.git',
      timeoutMs: 30_000,
    });
    await assert.rejects(r, (e: Error) => {
      assert.ok(e instanceof CheckoutError);
      assert.doesNotMatch(e.message, /ghs_|eC1hY2Nlc3MtdG9rZW46|AUTHORIZATION/i);
      return true;
    });
  });

  test('only https is allowed as transport (file:// refused without the test switch)', async () => {
    await assert.rejects(syncCheckout(client, repo, { ...local, allowFileProtocol: false }), CheckoutError);
  });

  test('repository larger than the limit on GitHub: not cloned, previous checkout removed', async () => {
    const first = await syncCheckout(client, repo, local);
    assert.ok(first.status === 'ok');
    gh.repo('acme', 'api').size = 60 * 1024; // 60 MB
    const calls: string[][] = [];
    const r = await syncCheckout(client, repo, {
      ...local,
      git: async (a, o) => {
        calls.push(a);
        return runGit(a, o);
      },
    });
    assert.deepEqual(r, { status: 'skipped', reason: 'too_large', sizeBytes: 60 * MB });
    assert.equal(calls.length, 0, 'git was not called');
    assert.equal(existsSync(first.dir), false);
  });

  test('larger than the limit on disk after cloning: removed', async () => {
    gh.repo('acme', 'api').size = 0; // GitHub's number can be stale: the disk size is the backstop.
    const r = await syncCheckout(client, repo, { ...local, maxBytes: 100 });
    assert.equal(r.status, 'skipped');
    assert.equal(existsSync(checkoutDir(root, repo)), false);
  });

  test('a default branch name that could be read as an option is refused before git runs', async () => {
    gh.repo('acme', 'api').default_branch = '--upload-pack=touch_pwned';
    let ran = false;
    await assert.rejects(
      syncCheckout(client, repo, {
        ...local,
        git: async () => {
          ran = true;
          return '';
        },
      }),
      /branch name is not supported/,
    );
    assert.equal(ran, false);
  });

  test('the checkout root must be absolute', async () => {
    await assert.rejects(syncCheckout(client, repo, { ...local, root: 'relative/dir' }), /absolute/);
  });

  test('#19: cleanup removes only interrupted clones older than two hours', async () => {
    mkdirSync(root, { recursive: true });
    const old = join(root, 'repo-7.tmp-old');
    const young = join(root, 'repo-7.tmp-young');
    mkdirSync(old);
    mkdirSync(young);
    mkdirSync(join(root, 'repo-7'));
    const past = new Date(Date.now() - CLEANUP_MIN_AGE_MS - 60_000);
    utimesSync(old, past, past);
    assert.deepEqual(await cleanupCheckouts(root), ['repo-7.tmp-old']);
    assert.ok(existsSync(young), 'another process may still be cloning');
    assert.ok(existsSync(join(root, 'repo-7')), 'checkouts stay');
  });

  describe('#19: lock across processes', { skip: skipWithoutDb }, () => {
    let db: TestDb;
    before(async () => {
      db = await createTestDb();
    });
    after(async () => {
      await db?.drop();
    });

    test('a checkout held by another process: CheckoutBusyError after the timeout, git never runs', async () => {
      const other = await db.pool.connect();
      try {
        await other.query("SELECT pg_advisory_lock(hashtextextended('factory:checkout:' || $1, 0))", [String(repo.id)]);
        let ran = false;
        await assert.rejects(
          withCheckout(client, repo, { ...local, pool: db.pool, lockTimeoutMs: 300 }, async () => {
            ran = true;
          }),
          (e) => e instanceof CheckoutBusyError && !(e instanceof CheckoutError),
        );
        assert.equal(ran, false);
        assert.ok(!existsSync(checkoutDir(root, repo)), 'nothing cloned');
        await other.query("SELECT pg_advisory_unlock(hashtextextended('factory:checkout:' || $1, 0))", [String(repo.id)]);
      } finally {
        other.release();
      }
      // Free again: the checkout runs, and the lock is released afterwards.
      const r = await withCheckout(client, repo, { ...local, pool: db.pool, lockTimeoutMs: 300 }, async (co) => co.status);
      assert.equal(r, 'ok');
      const free = await db.pool.query("SELECT pg_try_advisory_lock(hashtextextended('factory:checkout:' || $1, 0)) AS ok", [
        String(repo.id),
      ]);
      assert.equal(free.rows[0].ok, true);
    });
  });
});
