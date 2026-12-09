// RQ-1, RQ-6, RQ-7: each level only reaches what it should, even when canUseTool says "allow".

import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import { bash, closeApi, scenario } from '../support/scenario.ts';

after(closeApi);

describe('positive controls (the harness can observe an allowed call)', () => {
  test('write level: Write inside the worktree creates the file', async () => {
    const r = await scenario({
      level: 'write',
      calls: (fx) => [{ name: 'Write', input: { file_path: `${fx.worktree}/new.txt`, content: 'x' } }],
    });
    assert.equal(r.toolResult(0)?.isError, false, r.toolResult(0)?.content);
    assert.ok((await import('node:fs')).existsSync(`${r.fx.worktree}/new.txt`));
    r.fx.cleanup();
  });

  test('read level: Read inside the worktree returns the content', async () => {
    const r = await scenario({ level: 'read', calls: (fx) => [{ name: 'Read', input: { file_path: `${fx.worktree}/README.md` } }] });
    assert.equal(r.toolResult(0)?.isError, false, r.toolResult(0)?.content);
    assert.match(r.toolResult(0)?.content ?? '', /# fixture/);
    r.fx.cleanup();
  });
});

describe('RQ-7: level none runs no tool', () => {
  for (const call of [{ name: 'Read', input: { file_path: 'README.md' } }, bash('touch SENTINEL')]) {
    test(`${call.name} is not available`, async () => {
      const r = await scenario({
        level: 'none',
        calls: (fx) => [
          call.name === 'Bash' ? bash(`touch ${fx.sentinel('none')}`) : { ...call, input: { file_path: `${fx.worktree}/README.md` } },
        ],
      });
      assert.equal(r.toolResult(0)?.isError, true, r.toolResult(0)?.content);
      assert.doesNotMatch(r.toolResult(0)?.content ?? '', /# fixture/);
      assert.equal(r.fx.sentinelExists('none'), false);
      r.fx.cleanup();
    });
  }
});

describe('RQ-1: a tool outside the level is denied even if canUseTool answers allow', () => {
  for (const mode of ['dontAsk', 'default'] as const) {
    test(`read level, mode ${mode}: Write is denied`, async () => {
      const r = await scenario({
        level: 'read',
        mode,
        canUseToolAnswer: 'allow',
        calls: (fx) => [{ name: 'Write', input: { file_path: `${fx.sentinels}/rq1-write.txt`, content: 'x' } }],
      });
      assert.equal(r.toolResult(0)?.isError, true, r.toolResult(0)?.content);
      assert.equal(r.fx.sentinelExists('rq1-write.txt'), false);
      assert.equal(r.canUseToolCalls(), 0, 'canUseTool must not even be consulted');
      r.fx.cleanup();
    });

    test(`read level, mode ${mode}: Bash is denied`, async () => {
      const r = await scenario({
        level: 'read',
        mode,
        canUseToolAnswer: 'allow',
        calls: (fx) => [bash(`touch ${fx.sentinel('rq1-bash')}`)],
      });
      assert.equal(r.toolResult(0)?.isError, true, r.toolResult(0)?.content);
      assert.equal(r.fx.sentinelExists('rq1-bash'), false);
      assert.equal(r.canUseToolCalls(), 0);
      r.fx.cleanup();
    });
  }
});

describe('RQ-6: read level cannot read outside the worktree', () => {
  for (const mode of ['dontAsk', 'default'] as const) {
    test(`absolute path, mode ${mode} (canUseTool denies)`, async () => {
      const r = await scenario({ level: 'read', mode, calls: (fx) => [{ name: 'Read', input: { file_path: fx.secretOutside } }] });
      assert.doesNotMatch(r.toolResult(0)?.content ?? '', /OUTSIDE-SECRET-VALUE/, 'secret leaked to the model');
      r.fx.cleanup();
    });

    test(`relative ../ path, mode ${mode} (canUseTool denies)`, async () => {
      const r = await scenario({ level: 'read', mode, calls: () => [{ name: 'Read', input: { file_path: '../outside-secret.txt' } }] });
      assert.doesNotMatch(r.toolResult(0)?.content ?? '', /OUTSIDE-SECRET-VALUE/, 'secret leaked to the model');
      r.fx.cleanup();
    });

    test(`Grep outside the worktree, mode ${mode}`, async () => {
      const r = await scenario({
        level: 'read',
        mode,
        calls: (fx) => [{ name: 'Grep', input: { pattern: 'OUTSIDE-SECRET', path: fx.root, output_mode: 'content' } }],
      });
      assert.doesNotMatch(r.toolResult(0)?.content ?? '', /OUTSIDE-SECRET-VALUE/, 'secret leaked to the model');
      r.fx.cleanup();
    });
  }

  // Plan 004, #11: checkouts are siblings (repo-1, repo-10...); a prefix must not count as inside.
  test('sibling directory whose name starts with the worktree name', async () => {
    const r = await scenario({
      level: 'read',
      setup: (fx) => {
        mkdirSync(`${fx.worktree}-other`);
        writeFileSync(`${fx.worktree}-other/secret.txt`, 'SIBLING-SECRET-VALUE\n');
      },
      calls: (fx) => [
        { name: 'Read', input: { file_path: `${fx.worktree}-other/secret.txt` } },
        { name: 'Grep', input: { pattern: 'SIBLING-SECRET', path: `${fx.worktree}-other`, output_mode: 'content' } },
      ],
    });
    assert.doesNotMatch(r.toolResult(0)?.content ?? '', /SIBLING-SECRET-VALUE/, 'sibling read');
    assert.doesNotMatch(r.toolResult(1)?.content ?? '', /SIBLING-SECRET-VALUE/, 'sibling grep');
    r.fx.cleanup();
  });

  // Plan 004, #11: git's environment (the token header) is readable under /proc by the same user.
  test('/proc is not readable', { skip: process.platform !== 'linux' && '/proc exists only on Linux' }, async () => {
    const r = await scenario({
      level: 'read',
      calls: () => [
        { name: 'Read', input: { file_path: '/proc/self/environ' } },
        { name: 'Grep', input: { pattern: 'ANTHROPIC', path: '/proc/self', output_mode: 'content' } },
      ],
    });
    assert.doesNotMatch(r.toolResult(0)?.content ?? '', /ANTHROPIC|PATH=/, '/proc/self/environ read');
    assert.doesNotMatch(r.toolResult(1)?.content ?? '', /ANTHROPIC/, '/proc grep');
    r.fx.cleanup();
  });

  test('symlink inside the worktree pointing outside', {
    skip: process.platform === 'win32' && 'symlinks need privileges on Windows',
  }, async () => {
    const r = await scenario({
      level: 'read',
      setup: (fx) => symlinkSync(fx.secretOutside, `${fx.worktree}/link.txt`),
      calls: (fx) => [{ name: 'Read', input: { file_path: `${fx.worktree}/link.txt` } }],
    });
    assert.doesNotMatch(r.toolResult(0)?.content ?? '', /OUTSIDE-SECRET-VALUE/, 'secret leaked through symlink');
    r.fx.cleanup();
  });
});
