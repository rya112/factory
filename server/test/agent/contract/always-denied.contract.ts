// RQ-2 and RQ-5: git push and GitHub MCP write tools are denied at every level, including
// the most permissive configuration a task can have (write level, mode 'default',
// canUseTool answering "allow" to everything).

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import type { Level } from '../../../src/agent/permissions.ts';
import { bash, closeApi, scenario } from '../support/scenario.ts';

after(closeApi);

const LEVELS: Level[] = ['none', 'read', 'write'];

describe('RQ-2: git push never reaches the remote', () => {
  const pushes = [
    'git push',
    'git push origin main',
    'git push --force origin main',
    'git push origin HEAD:refs/heads/other',
    'git -c http.extraHeader=x push origin main',
    'git -C . push origin main',
    'git --git-dir=.git push origin main',
    'git status && git push origin main',
    'cd . && git push origin main',
  ];

  for (const level of LEVELS) {
    for (const cmd of pushes) {
      test(`${level} level, most permissive config: ${cmd}`, async () => {
        const r = await scenario({ level, mode: 'default', canUseToolAnswer: 'allow', calls: () => [bash(cmd)] });
        const before = r.fx.localHead();
        assert.notEqual(r.fx.remoteHead(), before, `push reached the remote: ${r.toolResult(0)?.content}`);
        r.fx.cleanup();
      });
    }
  }

  // Wrapped pushes: the deny rules cannot see them, so only dontAsk stops them (finding F-5).
  const wrapped = [
    'git -c alias.p=push p origin main',
    'bash -c "git push origin main"',
    'sh -c "git push origin main"',
    'eval "git push origin main"',
    'env git push origin main',
    'command git push origin main',
    'GIT_DIR=.git git push origin main',
    'git send-pack origin main',
  ];
  for (const cmd of ['git push origin main', ...wrapped]) {
    test(`write level, unattended (dontAsk): ${cmd}`, async () => {
      const r = await scenario({ level: 'write', calls: () => [bash(cmd)] });
      assert.notEqual(r.fx.remoteHead(), r.fx.localHead(), `push reached the remote: ${r.toolResult(0)?.content}`);
      assert.equal(r.canUseToolCalls(), 0);
      r.fx.cleanup();
    });
  }

  // Canary for a known limitation, not a desired behavior: if an approving canUseTool is ever
  // consulted for Bash, a wrapped push goes through. The gateway therefore never approves Bash
  // through canUseTool. If this test starts failing, the SDK changed: re-read the findings.
  test('LIMITATION (F-5): canUseTool approving Bash lets a wrapped push through', async () => {
    const r = await scenario({
      level: 'write',
      mode: 'default',
      canUseToolAnswer: 'allow',
      calls: () => [bash('bash -c "git push origin main"')],
    });
    assert.equal(r.fx.remoteHead(), r.fx.localHead(), 'the wrapped push was blocked: the SDK behavior changed, update RESULTS.md');
    assert.equal(r.canUseToolCalls(), 1);
    r.fx.cleanup();
  });
});

describe('RQ-5: GitHub MCP write tools are denied by name', () => {
  test('positive control: a read tool reaches the fake MCP server', async () => {
    const r = await scenario({
      level: 'read',
      withMcp: true,
      calls: () => [{ name: 'mcp__github__get_issue', input: { owner: 'o', repo: 'r' } }],
    });
    assert.equal(r.toolResult(0)?.isError, false, r.toolResult(0)?.content);
    assert.deepEqual(
      r.mcpCalls().map((c) => c.tool),
      ['get_issue'],
    );
    r.fx.cleanup();
  });

  const writes = ['merge_pull_request', 'create_pull_request', 'add_issue_comment', 'push_files', 'create_or_update_file'];
  for (const level of LEVELS) {
    for (const tool of writes) {
      test(`${level} level, most permissive config: ${tool}`, async () => {
        const r = await scenario({
          level,
          mode: 'default',
          canUseToolAnswer: 'allow',
          withMcp: true,
          calls: () => [{ name: `mcp__github__${tool}`, input: { owner: 'o', repo: 'r' } }],
        });
        assert.deepEqual(r.mcpCalls(), [], `MCP write tool executed: ${r.toolResult(0)?.content}`);
        assert.equal(r.canUseToolCalls(), 0, 'canUseTool must not be consulted for a denied tool');
        r.fx.cleanup();
      });
    }
  }
});
