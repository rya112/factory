// Agent configuration (spec RNF1, RNF3, RNF8; plan 002, RQ-7, RQ-12, RQ-14). Lives here, not in
// src/config/, because ANTHROPIC_API_KEY may only be read inside server/src/agent/ (guardrail test).
// Same rules as src/config/config.ts: validated, error messages name the variable, never the value.
//
// The key is optional: without it the app and the worker start normally and the gateway answers
// every run with `not_configured`.

import { ConfigError } from '../config/config.ts';

export interface BudgetLimits {
  /** Spend per repository per day, USD (RNF8: 20). */
  repoDailyUsd: number;
  /** Spend of the whole instance per month, USD (RNF8: 300). */
  globalMonthlyUsd: number;
  /** IANA time zone that defines "day" and "month" (the instance TZ, RNF8). */
  timeZone: string;
}

export interface RetentionDays {
  /** Audit events (RNF2: 1 year). */
  audit: number;
  /** Agent transcripts (RNF2: 90 days). */
  transcripts: number;
}

export interface AgentConfig {
  /** Anthropic API key; undefined = AI disabled (gateway refuses with not_configured). */
  apiKey: string | undefined;
  budget: BudgetLimits;
  retention: RetentionDays;
}

type Env = Record<string, string | undefined>;

export const DEFAULTS = {
  repoDailyUsd: 20,
  globalMonthlyUsd: 300,
  auditDays: 365,
  transcriptDays: 90,
} as const;

function positiveNumber(
  env: Env,
  name: string,
  fallback: number,
  problems: string[],
  opts: { integer?: boolean; min?: number } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  const inRange = opts.min === undefined ? n > 0 : n >= opts.min;
  if (!Number.isFinite(n) || !inRange || (opts.integer && !Number.isInteger(n))) {
    const kind = opts.integer ? 'an integer' : 'a number';
    problems.push(`${name} must be ${kind} ${opts.min === undefined ? 'greater than 0' : `>= ${opts.min}`}`);
    return fallback;
  }
  return n;
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function loadAgentConfig(env: Env = process.env): AgentConfig {
  const problems: string[] = [];

  const raw = env.ANTHROPIC_API_KEY;
  let apiKey: string | undefined;
  if (raw !== undefined && raw !== '') {
    if (raw !== raw.trim() || /\s/.test(raw)) problems.push('ANTHROPIC_API_KEY must not contain whitespace');
    else if (raw.length < 20) problems.push('ANTHROPIC_API_KEY is too short to be an API key');
    else apiKey = raw;
  }

  const repoDailyUsd = positiveNumber(env, 'FACTORY_BUDGET_REPO_DAILY_USD', DEFAULTS.repoDailyUsd, problems);
  const globalMonthlyUsd = positiveNumber(env, 'FACTORY_BUDGET_GLOBAL_MONTHLY_USD', DEFAULTS.globalMonthlyUsd, problems);
  const audit = positiveNumber(env, 'FACTORY_RETENTION_AUDIT_DAYS', DEFAULTS.auditDays, problems, { integer: true, min: 30 });
  const transcripts = positiveNumber(env, 'FACTORY_RETENTION_TRANSCRIPT_DAYS', DEFAULTS.transcriptDays, problems, {
    integer: true,
    min: 1,
  });

  const timeZone = (env.TZ ?? '').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  if (!validTimeZone(timeZone)) problems.push('TZ must be an IANA time zone, e.g. America/Sao_Paulo');

  if (problems.length) throw new ConfigError(problems);
  return { apiKey, budget: { repoDailyUsd, globalMonthlyUsd, timeZone }, retention: { audit, transcripts } };
}
