// Production wiring of the gateway (plan 002, D-5: it runs in the worker). AI is enabled only when
// ANTHROPIC_API_KEY is set; otherwise every run is refused with not_configured (RQ-14).

import type { Pool } from '../db/pool.ts';
import type { AgentConfig } from './config.ts';
import { SdkEngine } from './engine/sdk-engine.ts';
import { AgentGateway, type ProductionGateway } from './gateway.ts';
import { PgLedger } from './pg-ledger.ts';

export function createGateway(pool: Pool, config: AgentConfig): ProductionGateway {
  return new AgentGateway({
    engine: config.apiKey ? new SdkEngine({ apiKey: config.apiKey }) : undefined,
    ledger: new PgLedger(pool, config.budget),
  });
}
