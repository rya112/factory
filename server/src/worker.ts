// Worker entry point: background jobs through pg-boss (spec section 7, RNF3). The AgentGateway
// lives here (plan 002, D-5): AI runs take minutes, the app only enqueues.

import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { type AgentConfig, loadAgentConfig } from './agent/config.ts';
import type { ProductionGateway } from './agent/gateway.ts';
import { createGateway } from './agent/runtime.ts';
import { loadConfig } from './config/config.ts';
import { assertSchemaCurrent } from './db/migrator.ts';
import { createPool } from './db/pool.ts';
import { assertDatabaseAllowed } from './db/test-barrier.ts';
import { HEARTBEAT_CRON, HEARTBEAT_QUEUE, runHeartbeat } from './jobs/heartbeat.ts';
import { RETENTION_CRON, RETENTION_QUEUE, runRetention } from './jobs/retention.ts';
import { markStaleRuns, STALE_RUNS_CRON, STALE_RUNS_QUEUE } from './jobs/stale-runs.ts';
import { REDACT_PATHS } from './log/redaction.ts';

export interface Worker {
  boss: PgBoss;
  /** Used by the AI task jobs (stages 4 and 5). */
  gateway: ProductionGateway;
}

export async function startWorker(databaseUrl: string, log: pino.Logger, agent: AgentConfig = loadAgentConfig()): Promise<Worker> {
  assertDatabaseAllowed(databaseUrl);
  const pool = createPool(databaseUrl, { max: 4, applicationName: 'factory-worker' });
  await assertSchemaCurrent(pool);
  const gateway = createGateway(pool, agent);

  const boss = new PgBoss({ connectionString: databaseUrl, application_name: 'factory-boss' });
  boss.on('error', (err) => log.error({ err: err.message }, 'pg-boss error'));
  await boss.start();

  await boss.createQueue(HEARTBEAT_QUEUE, { policy: 'singleton' });
  await boss.schedule(HEARTBEAT_QUEUE, HEARTBEAT_CRON);
  await boss.work(HEARTBEAT_QUEUE, async () => {
    await runHeartbeat(pool);
    log.debug('heartbeat');
  });

  await boss.createQueue(STALE_RUNS_QUEUE, { policy: 'singleton' });
  await boss.schedule(STALE_RUNS_QUEUE, STALE_RUNS_CRON);
  await boss.work(STALE_RUNS_QUEUE, async () => {
    const ids = await markStaleRuns(pool);
    if (ids.length) log.warn({ runs: ids }, 'agent runs marked abandoned');
  });

  await boss.createQueue(RETENTION_QUEUE, { policy: 'singleton' });
  await boss.schedule(RETENTION_QUEUE, RETENTION_CRON, null, { tz: agent.budget.timeZone });
  await boss.work(RETENTION_QUEUE, async () => {
    const purged = await runRetention(pool, agent.retention);
    log.info({ purged }, 'retention');
  });

  boss.once('stopped', () => void pool.end());
  log.info({ ai: agent.apiKey ? 'enabled' : 'disabled (no API key configured)', budget: agent.budget }, 'worker started');
  return { boss, gateway };
}

if (import.meta.main) {
  const config = loadConfig();
  const log = pino({ level: config.logLevel, redact: { paths: REDACT_PATHS, censor: '[redacted]' } });
  startWorker(config.databaseUrl, log)
    .then(({ boss }) => {
      const stop = async () => {
        await boss.stop({ graceful: true });
        process.exit(0);
      };
      process.once('SIGTERM', () => void stop());
      process.once('SIGINT', () => void stop());
    })
    .catch((err: Error) => {
      console.error(`factory worker: failed to start: ${err.message}`);
      process.exit(1);
    });
}
