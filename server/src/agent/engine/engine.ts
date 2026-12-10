// Model engine interface (plan 002, section 4). The gateway talks only to this interface:
// SdkEngine runs the Claude Agent SDK; FakeEngine is scripted for tests.

import type { Level } from '../permissions.ts';

export type Effort = 'low' | 'medium' | 'high';

/** A question the agent asked the operator through the ask_operator tool (decision 35; plan 005, RQ-13). */
export interface OperatorQuestion {
  question: string;
  why: string;
  options: string[];
}

/** Limits of the ask_operator tool input (also enforced by the tool's schema). */
export const OPERATOR_QUESTION_LIMITS = { question: 500, why: 300, options: 4, option: 100 } as const;

export interface EngineRequest {
  level: Level;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  maxTurns: number;
  /** SDK hard stop for this run (decision 37: 2x the task ceiling). */
  maxBudgetUsd: number;
  outputSchema: Record<string, unknown>;
  /** Reasoning effort of the task (cost lever; undefined = the model default). */
  effort?: Effort;
  /** Working directory (read level: the repository checkout). Undefined = a new empty directory. */
  cwd?: string;
  /** Wall-clock limit; the run is aborted after it. */
  timeoutMs: number;
  /**
   * Offer the ask_operator tool, recording at most `max` questions. The tool never approves
   * anything: it stores the question and tells the agent to stop (plan 005, D-5).
   */
  operatorQuestions?: { max: number };
}

export interface EngineUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * ok: finished with structured output (still validated by the gateway).
 * no_output: finished without structured output. max_turns / max_budget: SDK limits reached.
 * error: anything else (API error, crash, timeout).
 */
export type EngineStatus = 'ok' | 'no_output' | 'max_turns' | 'max_budget' | 'error';

export interface EngineResult {
  status: EngineStatus;
  output?: unknown;
  costUsd: number;
  turns: number;
  usage: EngineUsage;
  durationMs: number;
  /** Short reason, no secrets (masked by the gateway before it is stored). */
  error?: string;
  /** Questions recorded by ask_operator during the run (only when the request offered it). */
  questions?: OperatorQuestion[];
}

/** One message of the run, for the transcript. */
export interface EngineEvent {
  kind: string;
  content: unknown;
}

export interface ModelEngine {
  run(req: EngineRequest, onEvent: (e: EngineEvent) => Promise<void> | void): Promise<EngineResult>;
}

export const ZERO_USAGE: EngineUsage = Object.freeze({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
