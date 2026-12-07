// Agent configuration (spec RNF1, RNF3; plan 002, RQ-14). Lives here, not in src/config/, because
// ANTHROPIC_API_KEY may only be read inside server/src/agent/ (guardrail test). Same rules as
// src/config/config.ts: validated, error messages name the variable, never the value.
//
// The key is optional: without it the app and the worker start normally and the gateway answers
// every run with `not_configured`.

import { ConfigError } from '../config/config.ts';

export interface AgentConfig {
  /** Anthropic API key; undefined = AI disabled (gateway refuses with not_configured). */
  apiKey: string | undefined;
}

type Env = Record<string, string | undefined>;

export function loadAgentConfig(env: Env = process.env): AgentConfig {
  const problems: string[] = [];
  const raw = env.ANTHROPIC_API_KEY;
  let apiKey: string | undefined;
  if (raw !== undefined && raw !== '') {
    if (raw !== raw.trim() || /\s/.test(raw)) problems.push('ANTHROPIC_API_KEY must not contain whitespace');
    else if (raw.length < 20) problems.push('ANTHROPIC_API_KEY is too short to be an API key');
    else apiKey = raw;
  }
  if (problems.length) throw new ConfigError(problems);
  return { apiKey };
}
