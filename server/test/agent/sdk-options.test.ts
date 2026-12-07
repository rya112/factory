// RQ-4, RQ-8: the SDK options the gateway runs with. The snapshot in sdk-options.snapshot.json is
// reviewed by hand: any change to a permission-relevant option fails here and must be updated in
// the same PR, where the reviewer sees it (plan 002, section 6).
// Update: FACTORY_UPDATE_SNAPSHOT=1 node --test test/agent/sdk-options.test.ts

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TASKS } from '../../src/agent/catalog/index.ts';
import { buildEnv, buildSdkOptions, DENY_MESSAGE, denyAll, PASS_THROUGH_ENV } from '../../src/agent/engine/sdk-engine.ts';
import { SAFETY_CEILING_FACTOR } from '../../src/agent/gateway.ts';
import type { Level } from '../../src/agent/permissions.ts';

const SNAPSHOT = fileURLToPath(new URL('./sdk-options.snapshot.json', import.meta.url));
const LEVELS: Level[] = ['none', 'read', 'write'];

function options(level: Level) {
  return buildSdkOptions({
    level,
    model: 'claude-haiku-5-5',
    systemPrompt: 'S',
    maxTurns: 7,
    maxBudgetUsd: 0.5,
    outputSchema: { type: 'object' },
    cwd: '/work',
    home: '/home/run',
    apiKey: 'sk-ant-test-key-000000000000',
  });
}

/** The permission-relevant part of the options, as plain JSON. */
function snapshotOf(level: Level) {
  const o = options(level);
  return {
    tools: o.tools,
    allowedTools: o.allowedTools,
    disallowedTools: o.disallowedTools,
    permissionMode: o.permissionMode,
    settingSources: o.settingSources,
    strictMcpConfig: o.strictMcpConfig,
    persistSession: o.persistSession,
    mcpServers: o.mcpServers,
    hooks: o.hooks ?? null,
    sandbox: o.sandbox ?? null,
    // Host pass-through keys vary by machine (Windows/Linux) and are checked separately.
    envKeys: Object.keys(o.env ?? {})
      .filter((k) => !PASS_THROUGH_ENV.includes(k) && k !== 'CLAUDE_CODE_GIT_BASH_PATH')
      .sort(),
    optionKeys: Object.keys(o).sort(),
  };
}

describe('RQ-4: SDK options come only from the level profile', () => {
  test('snapshot of the permission-relevant options (reviewed)', () => {
    const current = Object.fromEntries(LEVELS.map((l) => [l, snapshotOf(l)]));
    if (process.env.FACTORY_UPDATE_SNAPSHOT === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(current, null, 2)}\n`);
    assert.deepEqual(current, JSON.parse(readFileSync(SNAPSHOT, 'utf8')));
  });

  for (const level of LEVELS) {
    test(`${level}: fixed safety settings`, async () => {
      const o = options(level);
      assert.equal(o.permissionMode, 'dontAsk');
      assert.deepEqual(o.settingSources, []);
      assert.equal(o.strictMcpConfig, true);
      assert.equal(o.persistSession, false);
      assert.equal(o.canUseTool, denyAll);
      assert.equal(o.hooks, undefined, 'no hooks: a hook answering allow pre-approves calls (F-7)');
      assert.equal(o.sandbox, undefined, 'no SDK sandbox (F-9)');
      assert.ok(
        !(o.allowedTools ?? []).some((t) => ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'].includes(t)),
        'bare tool names (F-1, F-2)',
      );
      assert.deepEqual(o.outputFormat, { type: 'json_schema', schema: { type: 'object' } });
      assert.equal(o.maxTurns, 7);
      assert.equal(o.maxBudgetUsd, 0.5);
    });
  }

  test('canUseTool denies everything, whatever the tool', async () => {
    for (const tool of ['Bash', 'Write', 'mcp__github__get_issue', 'StructuredOutput']) {
      assert.deepEqual(await denyAll(), { behavior: 'deny', message: DENY_MESSAGE }, tool);
    }
  });

  test('lists are copies: mutating one run does not change the next', () => {
    const a = options('write');
    a.disallowedTools?.splice(0);
    assert.ok((options('write').disallowedTools ?? []).length > 0);
  });
});

describe('RQ-4: environment built from scratch', () => {
  const host = {
    PATH: '/usr/bin',
    DATABASE_URL: 'postgres://u:p@db/x',
    SESSION_SECRET: 'x'.repeat(40),
    GITHUB_TOKEN: 'secret',
    ANTHROPIC_BASE_URL: 'http://evil',
    ANTHROPIC_API_KEY: 'host-key',
    HOME: '/root',
    NODE_OPTIONS: '--require /tmp/evil.js',
  };
  const env = buildEnv({ home: '/home/run', apiKey: 'run-key' }, host);

  test('only PATH-like basics pass through; host secrets and settings never do', () => {
    assert.equal(env.PATH, '/usr/bin');
    for (const k of ['DATABASE_URL', 'SESSION_SECRET', 'GITHUB_TOKEN', 'ANTHROPIC_BASE_URL', 'NODE_OPTIONS'])
      assert.equal(env[k], undefined, k);
  });

  test('private HOME and config dir, key from the gateway', () => {
    assert.equal(env.HOME, '/home/run');
    assert.equal(env.CLAUDE_CONFIG_DIR, join('/home/run', '.claude'));
    assert.equal(env.ANTHROPIC_API_KEY, 'run-key');
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  });
});

describe('RQ-8: safety ceiling', () => {
  test('the gateway passes 2x the task ceiling as maxBudgetUsd (decision 37)', () => {
    assert.equal(SAFETY_CEILING_FACTOR, 2);
    assert.ok(TASKS.diagnostic.ceilingUsd * SAFETY_CEILING_FACTOR <= 0.1, 'smoke run cap (RQ-16)');
  });
});
