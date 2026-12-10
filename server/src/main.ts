// App entry point: API + web interface. Refuses to start on invalid configuration or on a
// database with pending migrations (spec RNF1, RNF6).

import { loadConfig } from './config/config.ts';
import { assertSchemaCurrent } from './db/migrator.ts';
import { createPool } from './db/pool.ts';
import { loadGitHubLoginConfig, loadGitHubWebhookConfig } from './github/config.ts';
import { buildApp } from './http/app.ts';

async function start(): Promise<void> {
  const config = loadConfig();
  const githubWebhook = loadGitHubWebhookConfig();
  const githubLogin = loadGitHubLoginConfig(config.allowedOrigins);
  const pool = createPool(config.databaseUrl, { applicationName: 'factory-app' });
  await assertSchemaCurrent(pool);
  const { app } = await buildApp({ config, pool, githubWebhook, githubLogin });
  app.log.info(
    {
      githubWebhook: githubWebhook ? 'enabled' : 'disabled (GITHUB_WEBHOOK_SECRET not set)',
      login: githubLogin
        ? `enabled (callback ${githubLogin.callbackUrl})`
        : 'disabled (GITHUB_APP_CLIENT_ID not set): every private route answers 401',
    },
    'app configured',
  );

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.port, host: config.host });
}

start().catch((err: Error) => {
  // Config and migration errors carry no secret values; print the message only.
  console.error(`factory: failed to start: ${err.message}`);
  process.exit(1);
});
