// RQ-11: the worker starts pg-boss, schedules system.heartbeat, and a job run writes to the database.
// RQ-3..5 (database part): refused requests write nothing.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pino from 'pino';
import { loadAgentConfig } from '../src/agent/config.ts';
import { loadGitHubConfig } from '../src/github/config.ts';
import { buildApp } from '../src/http/app.ts';
import { GITHUB_DISCOVER_QUEUE, GITHUB_POLL_QUEUE } from '../src/jobs/github.ts';
import { HEARTBEAT_QUEUE } from '../src/jobs/heartbeat.ts';
import { RETENTION_QUEUE } from '../src/jobs/retention.ts';
import { STALE_RUNS_QUEUE } from '../src/jobs/stale-runs.ts';
import { TRIAGE_QUEUE } from '../src/jobs/triage.ts';
import { startWorker } from '../src/worker.ts';
import { startFakeGitHub } from './github/support/fake-github.ts';
import { createTestDb, skipWithoutDb } from './support/test-db.ts';

describe('RQ-11: worker and queue', { skip: skipWithoutDb }, () => {
  test('a heartbeat job sent to the queue is processed and recorded', async () => {
    const db = await createTestDb();
    const { boss } = await startWorker(db.url, pino({ level: 'silent' }), { agent: loadAgentConfig({}), github: loadGitHubConfig({}) });
    try {
      const schedules = await boss.getSchedules();
      assert.ok(
        schedules.some((s) => s.name === HEARTBEAT_QUEUE),
        'heartbeat is scheduled',
      );
      for (const q of [STALE_RUNS_QUEUE, RETENTION_QUEUE]) {
        assert.ok(
          schedules.some((s) => s.name === q),
          `${q} is scheduled (plan 002, RQ-9, RQ-12)`,
        );
      }

      await boss.send(HEARTBEAT_QUEUE, {});
      const deadline = Date.now() + 20_000;
      let runs = 0;
      while (Date.now() < deadline) {
        const r = await db.pool.query<{ runs: string }>('SELECT runs FROM system_heartbeat WHERE id = 1');
        runs = Number(r.rows[0]?.runs ?? 0);
        if (runs > 0) break;
        await new Promise((res) => setTimeout(res, 250));
      }
      assert.ok(runs >= 1, 'heartbeat was not recorded');
    } finally {
      await boss.stop({ graceful: false });
      await db.drop();
    }
  });
});

describe('plan 003: worker with the GitHub App configured', { skip: skipWithoutDb }, () => {
  test('discovery runs at startup and the GitHub jobs are scheduled', async () => {
    const db = await createTestDb();
    const gh = await startFakeGitHub([{ id: 7, account: 'acme', repos: [{ id: 70, owner: 'acme', name: 'api' }] }]);
    const { boss, github } = await startWorker(db.url, pino({ level: 'silent' }), {
      agent: loadAgentConfig({}),
      github: {
        app: { appId: gh.appId, privateKey: gh.privateKey },
        pollSeconds: 120,
        checkout: { dir: '/var/lib/factory/checkouts', maxBytes: 1 },
      },
      githubBaseUrl: gh.url,
    });
    try {
      assert.ok(github);
      const schedules = await boss.getSchedules();
      for (const q of [GITHUB_DISCOVER_QUEUE, GITHUB_POLL_QUEUE])
        assert.ok(
          schedules.some((s) => s.name === q),
          `${q} scheduled`,
        );
      // Plan 004: the triage needs the AI key too; without it the job is not scheduled.
      assert.ok(!schedules.some((s) => s.name === TRIAGE_QUEUE), 'triage scheduled without an API key');
      const deadline = Date.now() + 20_000;
      let repos = 0;
      while (Date.now() < deadline && repos === 0) {
        repos = (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM repositories')).rows[0]?.n ?? 0;
        if (!repos) await new Promise((res) => setTimeout(res, 250));
      }
      assert.equal(repos, 1, 'discovery did not run at startup');
    } finally {
      await boss.stop({ graceful: false });
      await gh.close();
      await db.drop();
    }
  });
});

describe('refused requests write nothing', { skip: skipWithoutDb }, () => {
  test('row counts are unchanged after a batch of refused requests', async () => {
    const db = await createTestDb();
    const config = {
      env: 'test' as const,
      port: 8080,
      host: '127.0.0.1',
      databaseUrl: db.url,
      owner: 'octocat',
      allowedHosts: ['localhost:8080'],
      allowedOrigins: ['http://localhost:8080'],
      sessionSecret: 'x'.repeat(32),
      webDist: '/nonexistent',
      logLevel: 'silent' as const,
    };
    const { app } = await buildApp({ config, pool: db.pool });
    const counts = async () =>
      (
        await db.pool.query<{ t: string; n: string }>(
          `SELECT c.relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text AS n
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY 1`,
        )
      ).rows;
    try {
      const before = await counts();
      const h = { host: 'localhost:8080' };
      await app.inject({ method: 'GET', url: '/api/x', headers: { host: 'evil.example' } });
      await app.inject({ method: 'POST', url: '/api/x', headers: h, payload: { a: 1 } });
      await app.inject({ method: 'POST', url: '/api/x', headers: { ...h, origin: 'https://evil.example' }, payload: { a: 1 } });
      await app.inject({ method: 'POST', url: '/api/x?token=x', headers: { ...h, origin: 'http://localhost:8080' }, payload: { a: 1 } });
      await app.inject({ method: 'DELETE', url: '/api/x', headers: { ...h, origin: 'http://localhost:8080' } });
      assert.deepEqual(await counts(), before);
    } finally {
      await app.close();
      await db.drop();
    }
  });
});
