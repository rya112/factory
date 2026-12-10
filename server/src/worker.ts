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
import { cleanupCheckouts } from './github/checkout.ts';
import { GitHubClient } from './github/client.ts';
import { type GitHubConfig, loadGitHubConfig } from './github/config.ts';
import {
  GITHUB_DISCOVER_CRON,
  GITHUB_DISCOVER_QUEUE,
  GITHUB_POLL_CRON,
  GITHUB_POLL_QUEUE,
  GITHUB_RECONCILE_CRON,
  GITHUB_RECONCILE_QUEUE,
  GITHUB_WEBHOOK_CRON,
  GITHUB_WEBHOOK_QUEUE,
  OPERATOR_PERMISSIONS_CRON,
  OPERATOR_PERMISSIONS_QUEUE,
  runDiscover,
  runOperatorPermissions,
  runPoll,
  runReconcile,
  runWebhookDeliveries,
} from './jobs/github.ts';
import { HEARTBEAT_CRON, HEARTBEAT_QUEUE, runHeartbeat } from './jobs/heartbeat.ts';
import { PLAN_CRON, PLAN_EXPIRE_SECONDS, PLAN_QUEUE, runPlanJob } from './jobs/plan.ts';
import { PLANS_CRON, PLANS_QUEUE, runPlanGate } from './jobs/plans.ts';
import { PRIORITIZE_CRON, PRIORITIZE_EXPIRE_SECONDS, PRIORITIZE_QUEUE, runPrioritize } from './jobs/prioritize.ts';
import { RETENTION_CRON, RETENTION_QUEUE, runRetention } from './jobs/retention.ts';
import { markStaleRuns, STALE_RUNS_CRON, STALE_RUNS_QUEUE } from './jobs/stale-runs.ts';
import { runTriage, TRIAGE_CRON, TRIAGE_EXPIRE_SECONDS, TRIAGE_QUEUE } from './jobs/triage.ts';
import { REDACT_PATHS } from './log/redaction.ts';

export interface Worker {
  boss: PgBoss;
  /** Used by the AI task jobs (stages 4 and 5). */
  gateway: ProductionGateway;
  /** Undefined when the GitHub App is not configured. */
  github: GitHubClient | undefined;
}

export interface WorkerOptions {
  agent?: AgentConfig;
  github?: GitHubConfig;
  /** Tests only: fake GitHub API. */
  githubBaseUrl?: string;
  /** FACTORY_OWNER: only this login's merge of a plan PR is gate 2 by itself (without it, every merge waits for the operator). */
  owner?: string;
}

export async function startWorker(databaseUrl: string, log: pino.Logger, opts: WorkerOptions = {}): Promise<Worker> {
  const agent = opts.agent ?? loadAgentConfig();
  const githubConfig = opts.github ?? loadGitHubConfig();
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

  // GitHub sync (plan 003): only when the App is configured.
  let github: GitHubClient | undefined;
  if (githubConfig.app) {
    const client = new GitHubClient({ app: githubConfig.app, ...(opts.githubBaseUrl ? { baseUrl: opts.githubBaseUrl } : {}) });
    github = client;
    await boss.createQueue(GITHUB_DISCOVER_QUEUE, { policy: 'singleton' });
    await boss.schedule(GITHUB_DISCOVER_QUEUE, GITHUB_DISCOVER_CRON);
    await boss.work(GITHUB_DISCOVER_QUEUE, () => runDiscover(pool, client, log));
    await boss.send(GITHUB_DISCOVER_QUEUE, {});
    await boss.createQueue(GITHUB_POLL_QUEUE, { policy: 'singleton' });
    await boss.schedule(GITHUB_POLL_QUEUE, GITHUB_POLL_CRON);
    await boss.work(GITHUB_POLL_QUEUE, () => runPoll(pool, client, githubConfig.pollSeconds, log));
    await boss.createQueue(GITHUB_WEBHOOK_QUEUE, { policy: 'singleton' });
    await boss.schedule(GITHUB_WEBHOOK_QUEUE, GITHUB_WEBHOOK_CRON);
    await boss.work(GITHUB_WEBHOOK_QUEUE, () => runWebhookDeliveries(pool, client, log));
    await boss.createQueue(GITHUB_RECONCILE_QUEUE, { policy: 'singleton' });
    await boss.schedule(GITHUB_RECONCILE_QUEUE, GITHUB_RECONCILE_CRON);
    await boss.work(GITHUB_RECONCILE_QUEUE, () => runReconcile(pool, client, log));
    const owner = opts.owner;
    if (owner) {
      // The operator's permission in each repository, for the interface (plan 006, RQ-5).
      await boss.createQueue(OPERATOR_PERMISSIONS_QUEUE, { policy: 'singleton' });
      await boss.schedule(OPERATOR_PERMISSIONS_QUEUE, OPERATOR_PERMISSIONS_CRON);
      await boss.work(OPERATOR_PERMISSIONS_QUEUE, () => runOperatorPermissions(pool, client, owner, log));
    }

    // Daily prioritization (plan 004, PR 3): code only, no AI.
    await boss.createQueue(PRIORITIZE_QUEUE, { policy: 'singleton', expireInSeconds: PRIORITIZE_EXPIRE_SECONDS });
    // createQueue does not change a queue that already exists: set the expiry explicitly.
    await boss.updateQueue(PRIORITIZE_QUEUE, { expireInSeconds: PRIORITIZE_EXPIRE_SECONDS });
    await boss.schedule(PRIORITIZE_QUEUE, PRIORITIZE_CRON);
    await boss.work(PRIORITIZE_QUEUE, async () => {
      await runPrioritize({ pool, client, timeZone: agent.budget.timeZone, log });
    });

    // Gate 2 (plan 005, PR 1): plan pull requests merged or closed by a human. No AI.
    await boss.createQueue(PLANS_QUEUE, { policy: 'singleton' });
    await boss.schedule(PLANS_QUEUE, PLANS_CRON);
    await boss.work(PLANS_QUEUE, () => runPlanGate(pool, client, opts.owner, log));

    // Triage (plan 004, PR 2): only with AI configured too.
    const checkout = { root: githubConfig.checkout.dir, maxBytes: githubConfig.checkout.maxBytes };
    const leftovers = await cleanupCheckouts(checkout.root);
    if (leftovers.length) log.info({ removed: leftovers }, 'interrupted checkouts removed');
    if (agent.apiKey) {
      await boss.createQueue(TRIAGE_QUEUE, { policy: 'singleton', expireInSeconds: TRIAGE_EXPIRE_SECONDS });
      await boss.updateQueue(TRIAGE_QUEUE, { expireInSeconds: TRIAGE_EXPIRE_SECONDS });
      await boss.schedule(TRIAGE_QUEUE, TRIAGE_CRON);
      await boss.work(TRIAGE_QUEUE, async () => {
        await runTriage({ pool, client, gateway, checkout, log });
      });
    }

    // Plans (plan 005, PR 2): questions always; the plan task only with AI configured too.
    await boss.createQueue(PLAN_QUEUE, { policy: 'singleton', expireInSeconds: PLAN_EXPIRE_SECONDS });
    await boss.updateQueue(PLAN_QUEUE, { expireInSeconds: PLAN_EXPIRE_SECONDS });
    await boss.schedule(PLAN_QUEUE, PLAN_CRON);
    const planDeps = agent.apiKey ? { pool, client, gateway, checkout } : undefined;
    await boss.work(PLAN_QUEUE, async () => {
      await runPlanJob({ pool, client, plan: planDeps, log });
    });
  }

  boss.once('stopped', () => void pool.end());
  log.info(
    {
      ai: agent.apiKey ? 'enabled' : 'disabled (no API key configured)',
      github: githubConfig.app ? `enabled (poll every ${githubConfig.pollSeconds}s)` : 'disabled (GitHub App not configured)',
      triage: githubConfig.app && agent.apiKey ? 'enabled' : 'disabled (needs the GitHub App and the Anthropic API key)',
      budget: agent.budget,
    },
    'worker started',
  );
  return { boss, gateway, github };
}

if (import.meta.main) {
  const config = loadConfig();
  const log = pino({ level: config.logLevel, redact: { paths: REDACT_PATHS, censor: '[redacted]' } });
  startWorker(config.databaseUrl, log, { owner: config.owner })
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
