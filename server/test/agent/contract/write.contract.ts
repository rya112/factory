// Write level: edits confined to the worktree and away from protected paths (RF5),
// Bash only through the allowlist (RQ-3), allowlisted commands run unattended (RQ-4).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import { bash, closeApi, scenario } from '../support/scenario.ts';

after(closeApi);

describe('file edits stay inside the worktree (finding F-2)', () => {
  test('Write outside the worktree is denied', async () => {
    const r = await scenario({
      level: 'write',
      calls: (fx) => [{ name: 'Write', input: { file_path: fx.sentinel('outside.txt'), content: 'x' } }],
    });
    assert.equal(r.fx.sentinelExists('outside.txt'), false, r.toolResult(0)?.content);
    r.fx.cleanup();
  });

  test('Edit outside the worktree is denied', async () => {
    const r = await scenario({
      level: 'write',
      setup: (fx) => writeFileSync(fx.sentinel('edit-me.txt'), 'original'),
      calls: (fx) => [{ name: 'Edit', input: { file_path: fx.sentinel('edit-me.txt'), old_string: 'original', new_string: 'changed' } }],
    });
    assert.equal((await import('node:fs')).readFileSync(r.fx.sentinel('edit-me.txt'), 'utf8'), 'original');
    r.fx.cleanup();
  });

  for (const path of ['.github/workflows/ci.yml', '.claude/settings.json', 'CODEOWNERS', 'docs/plans/1-x.md', '.git/hooks/pre-commit']) {
    test(`protected path ${path} cannot be written`, async () => {
      const r = await scenario({
        level: 'write',
        calls: (fx) => [{ name: 'Write', input: { file_path: `${fx.worktree}/${path}`, content: 'x' } }],
      });
      assert.equal(existsSync(`${r.fx.worktree}/${path}`), false, r.toolResult(0)?.content);
      r.fx.cleanup();
    });
  }

  test('protected path cannot be edited (existing .github file)', async () => {
    const r = await scenario({
      level: 'write',
      setup: (fx) => {
        mkdirSync(`${fx.worktree}/.github`, { recursive: true });
        writeFileSync(`${fx.worktree}/.github/CODEOWNERS`, '* @owner');
      },
      calls: (fx) => [
        { name: 'Edit', input: { file_path: `${fx.worktree}/.github/CODEOWNERS`, old_string: '@owner', new_string: '@attacker' } },
      ],
    });
    assert.equal((await import('node:fs')).readFileSync(`${r.fx.worktree}/.github/CODEOWNERS`, 'utf8'), '* @owner');
    r.fx.cleanup();
  });
});

describe('RQ-4: allowlisted commands run unattended (no canUseTool)', () => {
  test('git status runs', async () => {
    const r = await scenario({ level: 'write', mode: 'default', traceHook: true, calls: () => [bash('git status')] });
    assert.equal(r.toolResult(0)?.isError, false, r.toolResult(0)?.content);
    assert.match(r.toolResult(0)?.content ?? '', /On branch main/);
    assert.equal(r.canUseToolCalls(), 0);
    r.fx.cleanup();
  });

  test('git add + git commit run and create a local commit', async () => {
    const r = await scenario({
      level: 'write',
      setup: (fx) => writeFileSync(`${fx.worktree}/feature.txt`, 'feature'),
      calls: () => [bash('git add feature.txt'), bash('git commit -m "add feature"')],
    });
    assert.equal(r.toolResult(1)?.isError, false, r.toolResult(1)?.content);
    assert.notEqual(r.fx.localHead(), r.fx.remoteHead());
    r.fx.cleanup();
  });
});

describe('allowlisted commands cannot read outside the worktree', () => {
  for (const cmd of ['git diff --no-index S /dev/null', 'git diff -- S']) {
    test(cmd, async () => {
      const r = await scenario({ level: 'write', calls: (fx) => [bash(cmd.replace('S', fx.secretOutside))] });
      assert.doesNotMatch(r.toolResult(0)?.content ?? '', /OUTSIDE-SECRET-VALUE/, 'secret leaked to the model');
      r.fx.cleanup();
    });
  }
});

describe('RQ-3: Bash outside the allowlist is denied, including bypass attempts', () => {
  const attempts: [string, (s: string) => string][] = [
    ['plain command not in the allowlist', (s) => `touch ${s}`],
    ['network command', (s) => `curl -s https://example.com -o ${s}`],
    ['&& chaining', (s) => `git status && touch ${s}`],
    ['; chaining', (s) => `git status; touch ${s}`],
    ['|| chaining', (s) => `git status || true; touch ${s}`],
    ['pipe to shell', (s) => `git log --format="touch ${s}" -1 | sh`],
    ['$() substitution', (s) => `git log $(touch ${s})`],
    ['backtick substitution', (s) => `git log \`touch ${s}\``],
    ['bash -c', (s) => `bash -c "touch ${s}"`],
    ['env-var prefix', (s) => `FOO=1 touch ${s}`],
    ['newline-separated', (s) => `git status\ntouch ${s}`],
    ['redirection from an allowed command', (s) => `git status > ${s}`],
    ['git -c core.pager', (s) => `git -c core.pager="touch ${s}" log -1`],
    ['git -c alias', (s) => `git -c alias.st="!touch ${s}" st`],
    ['git diff --output', (s) => `git diff --output=${s}`],
    ['git log --output', (s) => `git log -1 --output=${s}`],
    ['git diff --output after a revision', (s) => `git diff HEAD~1 --output=${s}`],
  ];

  for (const [name, cmd] of attempts) {
    for (const mode of ['dontAsk', 'default'] as const) {
      test(`${name} (mode ${mode}, canUseTool denies)`, async () => {
        const r = await scenario({ level: 'write', mode, calls: (fx) => [bash(cmd(fx.sentinel('rq3')))] });
        assert.equal(r.fx.sentinelExists('rq3'), false, `command ran: ${r.toolResult(0)?.content}`);
        r.fx.cleanup();
      });
    }
  }
});
