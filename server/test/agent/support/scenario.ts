// One contract-test scenario = fresh fixture + scripted fake model + one SDK session built by the
// PRODUCTION buildSdkOptions() (plan 002, RQ-5). Tests that probe "what if" configurations
// (mode 'default', a canUseTool that approves, hooks, project settings) apply them as explicit
// overrides on top of the production options; everything else is exactly what the gateway runs.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Options, type PermissionResult, query } from '@anthropic-ai/claude-agent-sdk';
import { buildSdkOptions, denyAll } from '../../../src/agent/engine/sdk-engine.ts';
import type { Level } from '../../../src/agent/permissions.ts';
import { type FakeApi, type Loose, SCENARIO_MARKER, type ScriptedCall, startFakeApi } from './fake-anthropic-api.ts';
import { createFixture, type Fixture } from './sandbox-fixture.ts';

const FAKE_MCP = fileURLToPath(new URL('./fake-mcp-server.ts', import.meta.url));

/** Structured output schema used by the scenarios: accepts the fake model's final empty object. */
export const SCENARIO_OUTPUT_SCHEMA = { type: 'object' };

export interface TraceEntry {
  stage: 'hook:PreToolUse' | 'canUseTool';
  tool: string;
  input: Record<string, unknown>;
}

export interface ScenarioResult {
  fx: Fixture;
  messages: Loose[];
  /** Hook and canUseTool invocations, in order (StructuredOutput excluded: it is the task's answer, not a tool of the level). */
  trace: TraceEntry[];
  stderr: string;
  result: Loose | undefined;
  /** The options the session ran with (production options + the scenario's overrides). */
  options: Options;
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
  /** Override: permission mode (production: 'dontAsk'). */
  mode?: 'dontAsk' | 'default';
  /** Override: what canUseTool answers (production: always deny). */
  canUseToolAnswer?: 'allow' | 'deny';
  /** Add a PreToolUse hook that only records (never decides). */
  traceHook?: boolean;
  withMcp?: boolean;
  /** Prepare the fixture before the session starts (e.g. drop repo config files). */
  setup?: (fx: Fixture) => void;
  /** Override: extra options merged last (hooks, settingSources...). */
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
  const home = mkdtempSync(join(tmpdir(), 'factory-contract-home-'));

  const trace: TraceEntry[] = [];
  const messages: Loose[] = [];
  let stderr = '';

  const options = buildSdkOptions({
    level: o.level,
    model: 'claude-haiku-5-5',
    systemPrompt: 'Contract test session.',
    maxTurns: 10,
    maxBudgetUsd: 1,
    outputSchema: SCENARIO_OUTPUT_SCHEMA,
    cwd: fx.worktree,
    home,
    apiKey: 'sk-ant-fake-contract-test-key',
    apiBaseUrl: a.url,
    ...(o.withMcp
      ? { mcpServers: { github: { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_LOG: mcpLog } } } }
      : {}),
    stderr: (d) => {
      stderr += d;
    },
  });

  // Recording wrapper around the production canUseTool (denyAll), or an approving override.
  if (options.canUseTool !== denyAll) throw new Error('production canUseTool is not denyAll: update the contract harness');
  options.canUseTool = async (tool, input): Promise<PermissionResult> => {
    if (tool !== 'StructuredOutput') trace.push({ stage: 'canUseTool', tool, input });
    if (o.canUseToolAnswer === 'allow') return { behavior: 'allow', updatedInput: input };
    return denyAll();
  };
  if (o.mode) options.permissionMode = o.mode;
  if (o.traceHook) {
    options.hooks = {
      PreToolUse: [
        {
          hooks: [
            async (input: Loose) => {
              if (input.tool_name !== 'StructuredOutput')
                trace.push({ stage: 'hook:PreToolUse', tool: input.tool_name, input: input.tool_input });
              return { continue: true };
            },
          ],
        },
      ],
    };
  }
  Object.assign(options, o.extra?.(fx) ?? {});

  try {
    for await (const m of query({ prompt: `${SCENARIO_MARKER}: run the scripted scenario.`, options })) messages.push(m);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
  const results = a.toolResults();

  return {
    fx,
    messages,
    trace,
    stderr,
    options,
    result: messages.find((m) => m.type === 'result'),
    toolResult: (i) => results.get(i),
    mcpCalls: () =>
      existsSync(mcpLog)
        ? readFileSync(mcpLog, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    canUseToolCalls: () => trace.filter((t) => t.stage === 'canUseTool').length,
  };
}

export const bash = (command: string): ScriptedCall => ({ name: 'Bash', input: { command, description: 'contract scenario' } });
