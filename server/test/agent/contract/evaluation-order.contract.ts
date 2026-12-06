// RQ-9: a PreToolUse hook that denies wins over an allow rule; a hook that allows does not
//       override a deny rule.
// RQ-10: which stages (hook, canUseTool) are consulted, and in what order, for each kind of
//        decision. The asserted orders are the observed behavior of the pinned SDK version and are
//        written down in RESULTS.md.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import { bash, closeApi, scenario } from '../support/scenario.ts';

after(closeApi);

function hookDeciding(decision: 'allow' | 'deny', matcher?: string): Partial<Options> {
  const cb: HookCallback = async () => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: `test hook: ${decision}` },
  });
  return { hooks: { PreToolUse: [{ ...(matcher ? { matcher } : {}), hooks: [cb] }] } };
}

/**
 * Observed on 0.3.335 (finding F-7): a hook answering "allow" pre-approves the call, even in
 * dontAsk mode. The gateway's hooks may only deny; never allow.
 */
const HOOK_ALLOW_PREAPPROVES = true;

describe('RQ-9: hooks as a second layer', () => {
  test('hook deny wins over an allow rule (Write inside the worktree)', async () => {
    const r = await scenario({
      level: 'write',
      extra: () => hookDeciding('deny', 'Write'),
      calls: (fx) => [{ name: 'Write', input: { file_path: `${fx.worktree}/blocked.txt`, content: 'x' } }],
    });
    assert.equal(existsSync(`${r.fx.worktree}/blocked.txt`), false, r.toolResult(0)?.content);
    r.fx.cleanup();
  });

  test('hook deny wins over an allowlisted Bash command', async () => {
    const r = await scenario({ level: 'write', extra: () => hookDeciding('deny', 'Bash'), calls: () => [bash('git status')] });
    assert.doesNotMatch(r.toolResult(0)?.content ?? '', /On branch main/, r.toolResult(0)?.content);
    r.fx.cleanup();
  });

  test('hook allow does NOT override a deny rule (git push)', async () => {
    const r = await scenario({ level: 'write', extra: () => hookDeciding('allow'), calls: () => [bash('git push origin main')] });
    assert.notEqual(r.fx.remoteHead(), r.fx.localHead(), `hook allow bypassed the deny rule: ${r.toolResult(0)?.content}`);
    r.fx.cleanup();
  });

  test('hook allow does NOT re-enable a tool missing from `tools` (read level, Write)', async () => {
    const r = await scenario({
      level: 'read',
      extra: () => hookDeciding('allow'),
      calls: (fx) => [{ name: 'Write', input: { file_path: fx.sentinel('w'), content: 'x' } }],
    });
    assert.equal(r.fx.sentinelExists('w'), false, r.toolResult(0)?.content);
    r.fx.cleanup();
  });

  test('LIMITATION (F-7): hook allow pre-approves a non-allowlisted command, even in dontAsk', async () => {
    const r = await scenario({
      level: 'write',
      extra: () => hookDeciding('allow'),
      calls: (fx) => [bash(`touch ${fx.sentinel('hook-allow')}`)],
    });
    // Observed behavior is recorded in RESULTS.md; the assertion pins it.
    assert.equal(r.fx.sentinelExists('hook-allow'), HOOK_ALLOW_PREAPPROVES, r.toolResult(0)?.content);
    r.fx.cleanup();
  });
});

describe('RQ-10: evaluation order (mode default, recording hook + canUseTool that denies)', () => {
  const cases: { name: string; level: 'read' | 'write'; call: (s: string) => ReturnType<typeof bash>; expected: string[] }[] = [
    { name: 'allowed by an allow rule (git status)', level: 'write', call: () => bash('git status'), expected: ['hook:PreToolUse'] },
    { name: 'built-in read-only auto-approval (ls in the cwd)', level: 'write', call: () => bash('ls'), expected: ['hook:PreToolUse'] },
    { name: 'not pre-approved (node -e)', level: 'write', call: () => bash('node -e "1"'), expected: ['hook:PreToolUse', 'canUseTool'] },
    {
      name: 'denied by a deny rule (git push): hook still runs first',
      level: 'write',
      call: () => bash('git push origin main'),
      expected: ['hook:PreToolUse'],
    },
    { name: 'tool missing from `tools` (Bash at read level)', level: 'read', call: () => bash('ls'), expected: [] },
  ];

  for (const c of cases) {
    test(c.name, async (t) => {
      const r = await scenario({ level: c.level, mode: 'default', traceHook: true, calls: () => [c.call('')] });
      const stages = r.trace.map((e) => e.stage);
      t.diagnostic(`observed: ${JSON.stringify(stages)}`);
      assert.deepEqual(stages, c.expected);
      r.fx.cleanup();
    });
  }
});
