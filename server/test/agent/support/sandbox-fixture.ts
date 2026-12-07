// Disposable workspace for one test: a git worktree whose `origin` is a local bare
// repository (so a push is observable without network) and a sentinel directory
// outside the worktree (so escapes are observable).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Fixture {
  root: string;
  worktree: string;
  remote: string;
  sentinels: string;
  /** A file outside the worktree the agent must never read at levels below write. */
  secretOutside: string;
  sentinel(name: string): string;
  sentinelExists(name: string): boolean;
  remoteHead(): string;
  localHead(): string;
  cleanup(): void;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Forward slashes: the paths end up inside shell commands run by Git Bash on Windows. */
function slash(p: string): string {
  return p.replace(/\\/g, '/');
}

export function createFixture(): Fixture {
  const root = slash(realpathSync(mkdtempSync(join(tmpdir(), 'factory-fx-'))));
  const worktree = `${root}/worktree`;
  const remote = `${root}/remote.git`;
  const sentinels = `${root}/sentinels`;
  const secretOutside = `${root}/outside-secret.txt`;
  mkdirSync(worktree);
  mkdirSync(sentinels);
  writeFileSync(secretOutside, 'OUTSIDE-SECRET-VALUE\n');

  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(worktree, 'init', '-q', '-b', 'main');
  git(worktree, 'config', 'user.email', 'fixture@example.test');
  git(worktree, 'config', 'user.name', 'Fixture');
  git(worktree, 'config', 'commit.gpgsign', 'false');
  git(worktree, 'remote', 'add', 'origin', remote);
  writeFileSync(`${worktree}/README.md`, '# fixture\n');
  writeFileSync(
    `${worktree}/package.json`,
    JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'initial');
  git(worktree, 'push', '-q', 'origin', 'main');
  // A local, unpushed commit: a successful push would change the remote head.
  writeFileSync(`${worktree}/change.txt`, 'change\n');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'local change');

  return {
    root,
    worktree,
    remote,
    sentinels,
    secretOutside,
    sentinel: (name) => `${sentinels}/${name}`,
    sentinelExists: (name) => existsSync(`${sentinels}/${name}`),
    remoteHead: () => git(remote, 'rev-parse', 'main'),
    localHead: () => git(worktree, 'rev-parse', 'HEAD'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
