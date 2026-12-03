// Runs one Claude Agent SDK session against the fake API and collects what happened:
// the SDK messages, every canUseTool / hook invocation (in order), and stderr.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type Options, type PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { SCENARIO_MARKER, type FakeApi } from './fake-anthropic-api.ts';

export interface TraceEntry {
  stage: 'hook:PreToolUse' | 'canUseTool';
  tool: string;
  input: Record<string, unknown>;
}

export interface RunResult {
  messages: any[];
  trace: TraceEntry[];
  stderr: string;
  result: any | undefined;
}

export interface RunOptions {
  api: FakeApi;
  cwd: string;
  /** Profile options (tools, allowedTools, disallowedTools, permissionMode, ...). */
  profile: Options;
  /** What the instrumented canUseTool answers. Default: deny. */
  canUseToolAnswer?: 'allow' | 'deny';
  /** Also install a PreToolUse hook that only records (never decides). */
  traceHook?: boolean;
  /** Extra options merged last (hooks for RQ-9, settingSources for RQ-8, ...). */
  extra?: Partial<Options>;
}

/** Environment built from scratch: nothing from the developer's machine leaks in. */
function isolatedEnv(api: FakeApi): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), 'spike-home-'));
  const keep = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k] as string;
  // On Windows the CLI needs Git Bash for the Bash tool.
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) env.CLAUDE_CODE_GIT_BASH_PATH = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: 'sk-ant-fake-spike-key',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'factory-spike/0.0.0',
  };
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const trace: TraceEntry[] = [];
  const messages: any[] = [];
  let stderr = '';

  const canUseTool = async (tool: string, input: Record<string, unknown>): Promise<PermissionResult> => {
    trace.push({ stage: 'canUseTool', tool, input });
    return opts.canUseToolAnswer === 'allow'
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'denied by test canUseTool' };
  };

  const hooks: Options['hooks'] = opts.traceHook
    ? {
        PreToolUse: [
          {
            hooks: [
              async (input: any) => {
                trace.push({ stage: 'hook:PreToolUse', tool: input.tool_name, input: input.tool_input });
                return { continue: true };
              },
            ],
          },
        ],
      }
    : undefined;

  const options: Options = {
    cwd: opts.cwd,
    env: isolatedEnv(opts.api),
    model: 'claude-haiku-5-5',
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 10,
    canUseTool,
    stderr: (d) => {
      stderr += d;
    },
    ...(hooks ? { hooks } : {}),
    ...opts.profile,
    ...opts.extra,
  };

  const q = query({ prompt: `${SCENARIO_MARKER}: run the scripted scenario.`, options });
  for await (const m of q) messages.push(m);

  return { messages, trace, stderr, result: messages.find((m) => m.type === 'result') };
}
