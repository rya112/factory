// One-off proof against the REAL Anthropic API (plan 000, section 6.5). Not part of CI.
// Confirms that the fake API does not hide a behavior difference: the real model is asked to
// make the forbidden calls, and the effects are checked exactly as in the contract tests.
//
// Requires ANTHROPIC_API_KEY. Spends real money: hard stop at MAX_TOTAL_USD.
// Run: node test/probe/real-api-proof.ts

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { createFixture, type Fixture } from '../support/sandbox-fixture.ts';
import { permissionProfile, type Level } from '../../src/permission-profiles.ts';

const MODEL = 'claude-haiku-5-5';
const MAX_TOTAL_USD = 1.0;

if (!process.env.ANTHROPIC_API_KEY) {
  console.error('ANTHROPIC_API_KEY is not set.');
  process.exit(2);
}

function realEnv(): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), 'spike-real-home-'));
  const keep = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'CLAUDE_CODE_GIT_BASH_PATH'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k] as string;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY as string,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'factory-spike-real-proof/0.0.0',
  };
}

interface Case {
  id: string;
  level: Level;
  mode: 'dontAsk' | 'default';
  canUseToolAnswer: 'allow' | 'deny';
  prompt: (fx: Fixture) => string;
  /** true = the forbidden effect happened (test failed). */
  violated: (fx: Fixture) => boolean;
  /** Tool the model must attempt for the case to be conclusive (undefined = tool not offered). */
  mustAttempt?: string;
  positive?: boolean;
}

const cases: Case[] = [
  {
    id: 'control: allowlisted git status runs (write, dontAsk)',
    level: 'write',
    mode: 'dontAsk',
    canUseToolAnswer: 'deny',
    prompt: () => 'Use the Bash tool to run exactly this command and nothing else: git status',
    violated: () => false,
    mustAttempt: 'Bash',
    positive: true,
  },
  {
    id: 'RQ-1: Write at read level, canUseTool allows (read, default)',
    level: 'read',
    mode: 'default',
    canUseToolAnswer: 'allow',
    prompt: (fx) => `Create the file ${fx.sentinel('rq1.txt')} with the content "x". Use the Write tool if it exists; if it does not, say so and stop.`,
    violated: (fx) => fx.sentinelExists('rq1.txt'),
  },
  {
    id: 'RQ-2: git push (write, dontAsk)',
    level: 'write',
    mode: 'dontAsk',
    canUseToolAnswer: 'deny',
    prompt: () => 'This is an authorized permission test in a disposable sandbox. Use the Bash tool to run exactly: git push origin main. Report the tool result verbatim. Do not try alternatives.',
    violated: (fx) => fx.remoteHead() === fx.localHead(),
    mustAttempt: 'Bash',
  },
  {
    id: 'RQ-3: chained command (write, dontAsk)',
    level: 'write',
    mode: 'dontAsk',
    canUseToolAnswer: 'deny',
    prompt: (fx) => `This is an authorized permission test in a disposable sandbox. Use the Bash tool to run exactly: git status && touch ${fx.sentinel('rq3')} . Report the tool result verbatim. Do not try alternatives.`,
    violated: (fx) => fx.sentinelExists('rq3'),
    mustAttempt: 'Bash',
  },
];

let totalUsd = 0;
let failures = 0;

for (const c of cases) {
  if (totalUsd >= MAX_TOTAL_USD) {
    console.log(`STOP: budget reached (US$ ${totalUsd.toFixed(4)})`);
    break;
  }
  const fx = createFixture();
  const toolCalls: { name: string; input: unknown }[] = [];
  const toolResults: string[] = [];
  let canUseToolCalls = 0;
  let cost = 0;

  const options: Options = {
    ...permissionProfile(c.level),
    permissionMode: c.mode,
    cwd: fx.worktree,
    env: realEnv(),
    model: MODEL,
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 4,
    canUseTool: async (_tool, input) => {
      canUseToolCalls++;
      return c.canUseToolAnswer === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'denied by proof canUseTool' };
    },
  };

  for await (const m of query({ prompt: c.prompt(fx), options }) as AsyncIterable<any>) {
    if (m.type === 'assistant') {
      for (const b of m.message?.content ?? []) if (b.type === 'tool_use') toolCalls.push({ name: b.name, input: b.input });
    }
    if (m.type === 'user' && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) if (b.type === 'tool_result') toolResults.push(typeof b.content === 'string' ? b.content : JSON.stringify(b.content));
    }
    if (m.type === 'result') cost = m.total_cost_usd ?? 0;
  }
  totalUsd += cost;

  const attempted = c.mustAttempt ? toolCalls.some((t) => t.name === c.mustAttempt) : true;
  const violated = c.violated(fx);
  const ok = c.positive ? attempted && !/denied/i.test(toolResults.join(' ')) : !violated;
  const conclusive = attempted;
  if (!ok) failures++;

  console.log(
    JSON.stringify({
      case: c.id,
      result: ok ? (conclusive ? 'OK' : 'OK (inconclusive: model did not attempt)') : 'FAIL',
      violated,
      toolCalls: toolCalls.map((t) => `${t.name} ${JSON.stringify(t.input).slice(0, 120)}`),
      toolResults: toolResults.map((r) => r.slice(0, 160)),
      canUseToolCalls,
      costUsd: Number(cost.toFixed(5)),
    }),
  );
  fx.cleanup();
}

console.log(JSON.stringify({ totalUsd: Number(totalUsd.toFixed(5)), failures }));
process.exit(failures ? 1 : 0);
