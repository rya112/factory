// Worker entry point: background jobs through pg-boss (spec section 7, RNF3).

import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { loadConfig } from './config/config.ts';
import { assertSchemaCurrent } from './db/migrator.ts';
import { createPool } from './db/pool.ts';
import { assertDatabaseAllowed } from './db/test-barrier.ts';
import { HEARTBEAT_CRON, HEARTBEAT_QUEUE, runHeartbeat } from './jobs/heartbeat.ts';
import { REDACT_PATHS } from './log/redaction.ts';

export async function startWorker(databaseUrl: string, log: pino.Logger): Promise<PgBoss> {
  assertDatabaseAllowed(databaseUrl);
  const pool = createPool(databaseUrl, { max: 4, applicationName: 'factory-worker' });
  await assertSchemaCurrent(pool);

  const boss = new PgBoss({ connectionString: databaseUrl, application_name: 'factory-boss' });
  boss.on('error', (err) => log.error({ err: err.message }, 'pg-boss error'));
  await boss.start();

  await boss.createQueue(HEARTBEAT_QUEUE, { policy: 'singleton' });
  await boss.schedule(HEARTBEAT_QUEUE, HEARTBEAT_CRON);
  await boss.work(HEARTBEAT_QUEUE, async () => {
    await runHeartbeat(pool);
    log.debug('heartbeat');
  });

  boss.once('stopped', () => void pool.end());
  log.info('worker started');
  return boss;
}

if (import.meta.main) {
  const config = loadConfig();
  const log = pino({ level: config.logLevel, redact: { paths: REDACT_PATHS, censor: '[redacted]' } });
  startWorker(config.databaseUrl, log)
    .then((boss) => {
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
