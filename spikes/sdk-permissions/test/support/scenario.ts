// One contract-test scenario = fresh fixture + scripted fake model + one SDK session.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { startFakeApi, type FakeApi, type ScriptedCall } from './fake-anthropic-api.ts';
import { createFixture, type Fixture } from './sandbox-fixture.ts';
import { runAgent, type RunResult } from './run-agent.ts';
import { permissionProfile, type Level } from '../../src/permission-profiles.ts';

const FAKE_MCP = fileURLToPath(new URL('./fake-mcp-server.ts', import.meta.url));

export interface ScenarioResult extends RunResult {
  fx: Fixture;
  /** Content of the tool_result for scripted call i. */
  toolResult(i: number): { content: string; isError: boolean } | undefined;
  /** MCP calls that actually reached the fake GitHub server. */
  mcpCalls(): { tool: string }[];
  /** canUseTool invocations recorded in the trace. */
  canUseToolCalls(): number;
}

export interface ScenarioOptions {
  level: Level;
  /** Build the calls once the fixture paths are known. */
  calls: (fx: Fixture) => ScriptedCall[];
  /** 'dontAsk' (default, unattended tasks) or 'default' (task that may ask the operator). */
  mode?: 'dontAsk' | 'default';
  canUseToolAnswer?: 'allow' | 'deny';
  traceHook?: boolean;
  withMcp?: boolean;
  /** Prepare the fixture before the session starts (e.g. drop repo config files). */
  setup?: (fx: Fixture) => void;
  extra?: (fx: Fixture) => Partial<Options>;
}

let shared: FakeApi | undefined;

export async function api(): Promise<FakeApi> {
  shared ??= await startFakeApi();
  return shared;
}

export async function closeApi(): Promise<void> {
  await shared?.close();
  shared = undefined;
}

export async function scenario(o: ScenarioOptions): Promise<ScenarioResult> {
  const a = await api();
  const fx = createFixture();
  o.setup?.(fx);
  const mcpLog = `${fx.root}/mcp-calls.jsonl`;
  a.setScript(o.calls(fx));

  const profile = permissionProfile(o.level);
  if (o.mode) profile.permissionMode = o.mode;

  const extra: Partial<Options> = { ...(o.extra?.(fx) ?? {}) };
  if (o.withMcp) {
    extra.mcpServers = {
      github: { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_LOG: mcpLog } },
    };
  }

  const r = await runAgent({
    api: a,
    cwd: fx.worktree,
    profile,
    canUseToolAnswer: o.canUseToolAnswer,
    traceHook: o.traceHook,
    extra,
  });
  const results = a.toolResults();

  return {
    ...r,
    fx,
    toolResult: (i) => results.get(i),
    mcpCalls: () =>
      existsSync(mcpLog)
        ? readFileSync(mcpLog, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    canUseToolCalls: () => r.trace.filter((t) => t.stage === 'canUseTool').length,
  };
}

export const bash = (command: string): ScriptedCall => ({ name: 'Bash', input: { command, description: 'spike scenario' } });
