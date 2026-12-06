// Manual proof against the real Anthropic API (plan 002, RQ-16). Not part of CI; spends real
// money, capped by the diagnostic task: ceiling US$ 0.05, SDK hard stop 2x = US$ 0.10.
// Run: npm run agent:smoke   (needs ANTHROPIC_API_KEY in the environment)

import { randomBytes } from 'node:crypto';
import { TASKS } from './catalog/index.ts';
import { loadAgentConfig } from './config.ts';
import { SdkEngine } from './engine/sdk-engine.ts';
import { AgentGateway, SAFETY_CEILING_FACTOR } from './gateway.ts';
import { MemoryLedger } from './ledger.ts';

const { apiKey } = loadAgentConfig();
if (!apiKey) {
  console.error('ANTHROPIC_API_KEY is not set.');
  process.exit(2);
}

const ledger = new MemoryLedger();
const gateway = new AgentGateway({ engine: new SdkEngine({ apiKey }), ledger });
const token = `factory-smoke-${randomBytes(4).toString('hex')}`;

const r = await gateway.run({ task: 'diagnostic', data: { token } });
const run = ledger.get(r.runId);
const echoed = (r.output as { echo?: string } | undefined)?.echo === token;

console.log(
  JSON.stringify(
    {
      runId: r.runId,
      status: r.status,
      echoed,
      costUsd: r.costUsd,
      capUsd: TASKS.diagnostic.ceilingUsd * SAFETY_CEILING_FACTOR,
      model: run.identity.model,
      turns: run.result?.turns,
      usage: run.result?.usage,
      durationMs: run.result?.durationMs,
      transcriptEvents: run.events.length,
      ...(r.error ? { error: r.error } : {}),
    },
    null,
    2,
  ),
);
process.exit(r.status === 'ok' && echoed ? 0 : 1);
