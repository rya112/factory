// The only place in the code that calls the Claude Agent SDK's query() (plan 002, RQ-4, RQ-15).
//
// buildSdkOptions() derives every option from the task level's permission profile and fixed safety
// settings (spec RNF1, decisions 33-34, 37). Callers cannot add options: the gateway passes only
// the fields of EngineRequest. The contract tests (test/agent/contract/) run against this function.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSdkMcpServer,
  type McpServerConfig,
  type Options,
  type PermissionResult,
  query,
  type SDKResultMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ASK_OPERATOR_TOOL, OPERATOR_MCP_SERVER, permissionProfile } from '../permissions.ts';
import {
  type EngineEvent,
  type EngineRequest,
  type EngineResult,
  type ModelEngine,
  type OperatorQuestion,
  OPERATOR_QUESTION_LIMITS as Q,
  ZERO_USAGE,
} from './engine.ts';

/** Environment variables passed through to the SDK process; everything else is dropped (RNF1). */
export const PASS_THROUGH_ENV = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'TZ'];

export const CLIENT_APP = 'factory/0.0.0';

export const DENY_MESSAGE = 'Not permitted: the tools of this task are fixed by its level.';

/** canUseTool of every task: never approves (decision 34, finding F-5). */
export async function denyAll(): Promise<PermissionResult> {
  return { behavior: 'deny', message: DENY_MESSAGE };
}

export interface SdkOptionsInput extends Omit<EngineRequest, 'userPrompt' | 'timeoutMs' | 'cwd' | 'outputSchema' | 'operatorQuestions'> {
  cwd: string;
  /** Private HOME for this run (CLAUDE_CONFIG_DIR inside it). */
  home: string;
  apiKey: string;
  outputSchema?: Record<string, unknown>;
  /** Only for tests (fake API). Production always talks to the default endpoint. */
  apiBaseUrl?: string;
  /** MCP servers of the task (GitHub read-only MCP from stage 3; fake MCP in tests). */
  mcpServers?: Record<string, McpServerConfig>;
  /** The in-process ask_operator server (askOperatorServer), only for tasks that declare it. */
  askOperator?: McpServerConfig;
  stderr?: (data: string) => void;
  abortController?: AbortController;
}

/** Environment built from scratch: nothing from the host leaks in except PATH-like basics. */
export function buildEnv(input: Pick<SdkOptionsInput, 'home' | 'apiKey' | 'apiBaseUrl'>, host: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const k of PASS_THROUGH_ENV) if (host[k]) env[k] = host[k] as string;
  // On Windows the SDK needs Git Bash for the Bash tool (development machines only).
  if (host.CLAUDE_CODE_GIT_BASH_PATH) env.CLAUDE_CODE_GIT_BASH_PATH = host.CLAUDE_CODE_GIT_BASH_PATH;
  Object.assign(env, {
    HOME: input.home,
    USERPROFILE: input.home,
    CLAUDE_CONFIG_DIR: join(input.home, '.claude'),
    ANTHROPIC_API_KEY: input.apiKey,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
  });
  if (input.apiBaseUrl) env.ANTHROPIC_BASE_URL = input.apiBaseUrl;
  return env;
}

export function askOperatorDescription(max: number): string {
  return `Ask the human operator one question you cannot answer from the issue, the code or the data you were given, when the answer changes the plan. Use it only for decisions that belong to the operator (scope, trade-offs, product behavior), never for things you can find in the repository. The question is recorded; after asking, stop working and return the structured output with status "waiting_for_operator". At most ${max} questions per run.`;
}

/** The tool's handler: records the question if under the limit, and always tells the agent to stop. */
export function recordOperatorQuestion(
  sink: OperatorQuestion[],
  max: number,
  args: OperatorQuestion,
): { content: { type: 'text'; text: string }[]; isError?: boolean } {
  if (sink.length >= max) {
    return {
      content: [{ type: 'text', text: 'Question limit reached; nothing recorded. Stop and return the structured output now.' }],
      isError: true,
    };
  }
  sink.push({ question: args.question, why: args.why, options: [...args.options] });
  return {
    content: [
      {
        type: 'text',
        text: `Question ${sink.length} recorded for the operator. Do not continue the plan: ask any other essential question now, then return the structured output with status "waiting_for_operator".`,
      },
    ],
  };
}

/**
 * In-process MCP server with the single ask_operator tool (plan 005, RQ-13, D-5). The handler only
 * records the question in `sink` and answers that the agent must stop: it approves nothing, runs
 * nothing and reaches no network or file.
 */
export function askOperatorServer(sink: OperatorQuestion[], max: number): McpServerConfig {
  const ask = tool(
    'ask_operator',
    askOperatorDescription(max),
    {
      question: z.string().min(1).max(Q.question),
      why: z.string().min(1).max(Q.why),
      options: z.array(z.string().min(1).max(Q.option)).max(Q.options),
    },
    async (args) => recordOperatorQuestion(sink, max, args),
  );
  return createSdkMcpServer({ name: OPERATOR_MCP_SERVER, version: '1.0.0', tools: [ask] });
}

export function buildSdkOptions(input: SdkOptionsInput): Options {
  const profile = permissionProfile(input.level);
  return {
    // Permissions: only from the level profile (copies, so nobody mutates the shared lists), plus
    // the exact ask_operator tool name when the task declares it.
    tools: [...(profile.tools as string[])],
    allowedTools: [...(profile.allowedTools ?? []), ...(input.askOperator ? [ASK_OPERATOR_TOOL] : [])],
    disallowedTools: [...(profile.disallowedTools ?? [])],
    permissionMode: 'dontAsk',
    canUseTool: denyAll,
    // No configuration from the repository or the machine (finding F-6).
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: { ...(input.mcpServers ?? {}), ...(input.askOperator ? { [OPERATOR_MCP_SERVER]: input.askOperator } : {}) },
    persistSession: false,
    env: buildEnv(input),
    cwd: input.cwd,
    model: input.model,
    systemPrompt: input.systemPrompt,
    maxTurns: input.maxTurns,
    maxBudgetUsd: input.maxBudgetUsd,
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.outputSchema ? { outputFormat: { type: 'json_schema' as const, schema: input.outputSchema } } : {}),
    ...(input.stderr ? { stderr: input.stderr } : {}),
    ...(input.abortController ? { abortController: input.abortController } : {}),
  };
}

const STDERR_TAIL = 2000;

export class SdkEngine implements ModelEngine {
  readonly #apiKey: string;
  readonly #apiBaseUrl: string | undefined;

  /** apiBaseUrl: tests only (fake API); production always uses the default endpoint. */
  constructor(opts: { apiKey: string; apiBaseUrl?: string }) {
    this.#apiKey = opts.apiKey;
    this.#apiBaseUrl = opts.apiBaseUrl;
  }

  async run(req: EngineRequest, onEvent: (e: EngineEvent) => Promise<void> | void): Promise<EngineResult> {
    const started = Date.now();
    const home = mkdtempSync(join(tmpdir(), 'factory-agent-'));
    const cwd = req.cwd ?? join(home, 'work');
    if (!req.cwd) mkdirSync(cwd);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), req.timeoutMs);
    let stderr = '';
    let result: SDKResultMessage | undefined;
    const questions: OperatorQuestion[] = [];
    const withQuestions = (r: EngineResult): EngineResult => (req.operatorQuestions ? { ...r, questions } : r);

    try {
      const { operatorQuestions, ...rest } = req;
      const options = buildSdkOptions({
        ...rest,
        ...(operatorQuestions ? { askOperator: askOperatorServer(questions, operatorQuestions.max) } : {}),
        cwd,
        home,
        apiKey: this.#apiKey,
        ...(this.#apiBaseUrl ? { apiBaseUrl: this.#apiBaseUrl } : {}),
        abortController: abort,
        stderr: (d) => {
          stderr = (stderr + d).slice(-STDERR_TAIL);
        },
      });
      for await (const m of query({ prompt: req.userPrompt, options })) {
        await onEvent({ kind: m.type, content: m });
        if (m.type === 'result') result = m;
      }
    } catch (err) {
      // The SDK throws after yielding an error result (e.g. max turns): the result says what happened.
      if (result && !abort.signal.aborted) return withQuestions(fromResult(result, started));
      const reason = abort.signal.aborted ? 'timeout' : `sdk error: ${(err as Error).message}`;
      return withQuestions(failure(reason, started, result, stderr));
    } finally {
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }

    if (!result) return withQuestions(failure('no result message', started, undefined, stderr));
    return withQuestions(fromResult(result, started));
  }
}

function usageOf(r: SDKResultMessage | undefined) {
  if (!r) return { ...ZERO_USAGE };
  const totals = { ...ZERO_USAGE };
  for (const u of Object.values(r.modelUsage ?? {})) {
    totals.inputTokens += u.inputTokens;
    totals.outputTokens += u.outputTokens;
    totals.cacheReadTokens += u.cacheReadInputTokens;
    totals.cacheCreationTokens += u.cacheCreationInputTokens;
  }
  return totals;
}

function fromResult(r: SDKResultMessage, started: number): EngineResult {
  const base = { costUsd: r.total_cost_usd ?? 0, turns: r.num_turns ?? 0, usage: usageOf(r), durationMs: Date.now() - started };
  switch (r.subtype) {
    case 'success':
      return r.structured_output === undefined ? { ...base, status: 'no_output' } : { ...base, status: 'ok', output: r.structured_output };
    case 'error_max_turns':
      return { ...base, status: 'max_turns', error: 'max turns reached' };
    case 'error_max_budget_usd':
      return { ...base, status: 'max_budget', error: 'max_budget_usd reached' };
    case 'error_max_structured_output_retries':
      return { ...base, status: 'no_output', error: 'structured output retries exhausted' };
    default:
      return { ...base, status: 'error', error: (r.errors ?? []).join('; ').slice(0, 500) || r.subtype };
  }
}

function failure(reason: string, started: number, r: SDKResultMessage | undefined, stderr: string): EngineResult {
  const tail = stderr.trim() ? ` | stderr: ${stderr.trim().slice(-500)}` : '';
  return {
    status: 'error',
    costUsd: r?.total_cost_usd ?? 0,
    turns: r?.num_turns ?? 0,
    usage: usageOf(r),
    durationMs: Date.now() - started,
    error: `${reason}${tail}`.slice(0, 1000),
  };
}
